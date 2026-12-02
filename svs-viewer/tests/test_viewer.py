"""python -m unittest discover -s svs-viewer/tests   (standard library only)"""
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)
import server  # noqa: E402


def snapshot(root):
    out = {}
    for d, _, fs in os.walk(root):
        for f in fs:
            p = os.path.join(d, f)
            st = os.stat(p)
            out[p] = (st.st_size, st.st_mtime_ns)
    return out


def wait_ready(idx, timeout=10):
    idx.ensure()
    t = time.time()
    while idx.status()["state"] == "building" and time.time() - t < timeout:
        time.sleep(0.02)
    return idx.status()["state"]


class ViewerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = os.path.join(cls.tmp.name, "ds")
        cls.cache = os.path.join(cls.tmp.name, "project", "runtime", "cache")
        subprocess.run([sys.executable, os.path.join(HERE, "make_sample_dataset.py"), "--out", cls.root],
                       check=True, capture_output=True)
        cls.before = snapshot(cls.root)
        server.Handler.ds = server.Dataset(cls.root, cls.cache)
        server.Handler.project_root = cls.tmp.name
        server.Handler.log_message = lambda *a: None
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        assert wait_ready(server.Handler.ds.summary) == "ready"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.tmp.cleanup()

    def get(self, path, headers=None):
        req = urllib.request.Request(self.base + path, headers=headers or {})
        return urllib.request.urlopen(req)

    def j(self, path):
        return json.load(self.get(path))

    # ---- listing
    def test_slice_version_matches_displayed_files(self):
        query = "?song=song_0001&stem=0_vocal"
        revision = self.j("/api/slice-version" + query)
        self.assertEqual(revision, self.j("/api/slice" + query)["revision"])
        self.assertTrue(all(revision.values()))

    def test_revision_tracks_file_updates_and_removal(self):
        with tempfile.TemporaryDirectory() as root:
            song = os.path.join(root, "song")
            os.mkdir(song)
            ds = server.Dataset(root, os.path.join(root, "cache"))
            for name in ("clip.json", "clip.flac", "clip.TextGrid"):
                with open(os.path.join(song, name), "wb") as f:
                    f.write(b"one")
            _, before = ds.current_files("song", "clip")
            with open(os.path.join(song, "clip.json"), "ab") as f:
                f.write(b"two")
            os.remove(os.path.join(song, "clip.TextGrid"))
            _, after = ds.current_files("song", "clip")
            self.assertNotEqual(before["json"], after["json"])
            self.assertEqual(before["audio"], after["audio"])
            self.assertIsNone(after["textgrid"])
            with open(os.path.join(song, "clip.TextGrid"), "wb") as f:
                f.write(b"restored")
            _, restored = ds.current_files("song", "clip")
            self.assertIsNotNone(restored["textgrid"])

    def test_song_pages(self):
        r = self.j("/api/songs?limit=2")
        self.assertEqual((r["total"], r["songs"]), (3, ["song_0001", "song_0002"]))
        r = self.j("/api/songs?limit=2&offset=2")
        self.assertEqual(r["songs"], ["song_0003"])
        self.assertEqual(self.j("/api/songs?q=0002")["songs"], ["song_0002"])

    def test_song_slices_exclude_metadata(self):
        s = self.j("/api/song?id=song_0003")
        self.assertEqual([x["stem"] for x in s["slices"]], ["2_vocal", "3_vocal"])  # 3_vocal: JSON without audio, kept
        self.assertIsNone(s["slices"][1]["audio"])
        self.assertEqual(s["other_files"], ["metadata.json"])
        s1 = {x["stem"]: x for x in self.j("/api/song?id=song_0001")["slices"]}
        self.assertNotIn("metadata", s1)
        self.assertEqual(s1["0_vocal"]["summary"], "matched")
        self.assertEqual(s1["2_vocal"]["summary"], "missing")

    def test_step_across_songs(self):
        self.assertEqual(self.j("/api/step?song=song_0001&stem=2_vocal&d=1")["to"], {"song": "song_0002", "stem": "0_vocal"})
        self.assertEqual(self.j("/api/step?song=song_0002&stem=0_vocal&d=-1")["to"], {"song": "song_0001", "stem": "2_vocal"})
        self.assertIsNone(self.j("/api/step?song=song_0003&stem=3_vocal&d=1")["to"])
        self.assertEqual(self.j("/api/step?song=&stem=&d=1")["to"], {"song": "song_0001", "stem": "0_vocal"})

    def test_uuid_song_order(self):
        ids = ["0a2baa1e-2c60-472d-84e6-a68fa49c0646", "0a002bc9-f1ea-40ec-a2be-c26d4068f73b",
               "00a27a5c-c960-4331-b77e-90a950062973", "song_10", "song_2"]
        self.assertEqual(sorted(ids, key=server.song_key),
                         ["00a27a5c-c960-4331-b77e-90a950062973", "0a002bc9-f1ea-40ec-a2be-c26d4068f73b",
                          "0a2baa1e-2c60-472d-84e6-a68fa49c0646", "song_2", "song_10"])

    # ---- matching annotations.json
    def test_match_by_song_and_stem(self):
        a = self.j("/api/slice?song=song_0001&stem=0_vocal")
        b = self.j("/api/slice?song=song_0002&stem=0_vocal")
        self.assertEqual(a["summary"]["state"], "matched")
        self.assertEqual(a["summary"]["entry"]["wav_fn"], "song_0001/0_vocal.flac")
        self.assertEqual(b["summary"]["entry"]["wav_fn"], "song_0002/0_vocal.flac")

    def test_same_item_name_in_other_song_is_not_used(self):
        # song_0003/2_vocal is in the summary with item_name "2_vocal"; song_0001/2_vocal is not
        r = self.j("/api/slice?song=song_0001&stem=2_vocal")
        self.assertEqual(r["json"]["item_name"], "2_vocal")
        self.assertEqual(r["summary"]["state"], "missing")
        self.assertNotIn("entry", r["summary"])

    def test_duplicate_wav_fn_is_ambiguous(self):
        r = self.j("/api/slice?song=song_0002&stem=1_vocal")
        self.assertEqual(r["summary"]["state"], "ambiguous")
        self.assertNotIn("entry", r["summary"])
        self.assertIsNotNone(r["json"])

    def test_unreadable_summary_is_unverifiable(self):
        ds = server.Dataset(self.root, os.path.join(self.tmp.name, "c2"))

        def denied():
            raise PermissionError(13, "Permission denied")
        ds.summary._open = denied
        self.assertEqual(wait_ready(ds.summary), "error")
        r = ds.summary.lookup("song_0001", "2_vocal")
        self.assertEqual(r["state"], "unverifiable")
        self.assertIn("Permission denied", r["reason"])
        self.assertIsNone(ds.summary.quick("song_0001", "2_vocal"))  # no "不在汇总" flag

    def test_no_summary_file_is_unverifiable(self):
        empty = os.path.join(self.tmp.name, "empty_ds")
        shutil.copytree(os.path.join(self.root, "song_0001"), os.path.join(empty, "song_0001"))
        ds = server.Dataset(empty, os.path.join(self.tmp.name, "c3"))
        self.assertEqual(ds.summary.lookup("song_0001", "0_vocal")["state"], "unverifiable")

    def test_entries_without_wav_fn_block_missing(self):
        d = os.path.join(self.tmp.name, "nowav")
        os.makedirs(d)
        with open(os.path.join(d, "annotations.json"), "w") as f:
            json.dump([{"item_name": "0_vocal", "word": ["SP"]}, {"wav_fn": "s/1_vocal.flac"}], f)
        ds = server.Dataset(d, os.path.join(self.tmp.name, "c4"))
        wait_ready(ds.summary)
        self.assertEqual(ds.summary.lookup("s", "0_vocal")["state"], "unverifiable")
        self.assertEqual(ds.summary.lookup("s", "1_vocal")["state"], "matched")

    def test_streaming_matches_json_load(self):
        for data in ([{"wav_fn": "a/0.flac", "word": ["来", "吧"], "x": float("nan")}, {"y": "中文" * 50}],
                     {"0_vocal": {"wav_fn": "b/0_vocal.flac", "w": "雪"}, "k": {"a": [1, 2]}}):
            raw = ("﻿" + json.dumps(data, ensure_ascii=False, indent=1)).encode()
            got = list(server.iter_summary(io.BytesIO(raw), len(raw), chunk=7))
            self.assertEqual(len(got), 2)
            for _, v, off, ln in got:
                self.assertEqual(json.dumps(server.loads(raw[off:off + ln].decode())), json.dumps(v))

    def test_index_cache_reused(self):
        ds = server.Dataset(self.root, self.cache)  # same cache dir as the server's
        ds.summary._open = lambda: (_ for _ in ()).throw(AssertionError("should come from cache"))
        self.assertEqual(wait_ready(ds.summary), "ready")
        self.assertEqual(ds.summary.quick("song_0001", "0_vocal"), "matched")

    # ---- files
    def test_raw_values_kept(self):
        d = self.j("/api/slice?song=song_0001&stem=2_vocal")["json"]
        sp_pitches = [p for p, w in zip(d["pitch"], d["pitch2word"]) if d["word"][w] == "SP"]
        self.assertIn(67, sp_pitches)  # nonzero pitch assigned to SP
        self.assertIn(0, d["pitch"])

    def test_textgrid_long_and_short(self):
        for song in ("song_0001", "song_0002"):  # long/UTF-8 and short/UTF-16
            tg = self.j(f"/api/slice?song={song}&stem=0_vocal")["textgrid"]
            self.assertEqual([t["name"] for t in tg["tiers"]], ["texts", "phones", "pitches"])
            self.assertEqual(tg["tiers"][0]["intervals"][0]["text"], "SP")

    def test_textgrid_points_and_escapes(self):
        text = ('File type = "ooTextFile"\nObject class = "TextGrid"\n\nxmin = 0\nxmax = 1\ntiers? <exists>\nsize = 1\n'
                'item []:\n  item [1]:\n    class = "TextTier"\n    name = "marks [x]"\n    xmin = 0\n    xmax = 1\n'
                '    points: size = 1\n    points [1]:\n      number = 0.5\n      mark = "say ""hi"""\n')
        tg = server.parse_textgrid(text)
        self.assertEqual(tg["tiers"][0]["name"], "marks [x]")
        self.assertEqual(tg["tiers"][0]["points"][0], {"time": 0.5, "mark": 'say "hi"'})

    def test_audio_range_and_sandbox(self):
        r = self.get("/data/song_0001/0_vocal.flac", {"Range": "bytes=0-3"})
        self.assertEqual(r.status, 206)
        self.assertEqual(r.read(), b"fLaC")
        for bad in ("/data/%2e%2e/%2e%2e/etc/passwd", "/data/song_0001/../../x.flac", "/api/song?id=..", "/api/song?id=a/b"):
            with self.assertRaises(urllib.error.HTTPError) as cm:
                self.get(bad)
            self.assertIn(cm.exception.code, (403, 404))

    def test_dataset_untouched(self):
        for p in ("/api/songs?refresh=1", "/api/song?id=song_0001", "/api/slice?song=song_0001&stem=1_vocal",
                  "/data/song_0001/1_vocal.flac"):
            self.get(p).read()
        self.assertEqual(snapshot(self.root), self.before)


if __name__ == "__main__":
    unittest.main()
