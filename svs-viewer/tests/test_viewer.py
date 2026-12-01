"""python -m unittest discover -s svs-viewer/tests   (standard library only)"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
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


class ViewerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = os.path.join(cls.tmp.name, "ds")
        subprocess.run([sys.executable, os.path.join(HERE, "make_sample_dataset.py"), "--out", cls.root],
                       check=True, capture_output=True)
        cls.before = snapshot(cls.root)
        server.Handler.ds = server.Dataset(cls.root)
        server.Handler.project_root = cls.tmp.name
        server.Handler.log_message = lambda *a: None
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.tmp.cleanup()

    def get(self, path, headers=None):
        req = urllib.request.Request(self.base + path, headers=headers or {})
        return urllib.request.urlopen(req)

    def test_songs_pairing(self):
        songs = json.load(self.get("/api/songs"))["songs"]
        ids = [s["id"] for s in songs]
        self.assertEqual(ids, ["song_0001", "song_0002"])
        s2 = {x["stem"]: x for x in songs[1]["slices"]}
        self.assertIsNone(s2["1_vocal"]["textgrid"])
        s1 = {x["stem"]: x for x in songs[0]["slices"]}
        self.assertFalse(s1["2_vocal"]["in_summary"])
        self.assertTrue(s1["0_vocal"]["in_summary"])

    def test_slice_same_stem_two_songs(self):
        a = json.load(self.get("/api/slice?song=song_0001&stem=0_vocal"))
        b = json.load(self.get("/api/slice?song=song_0002&stem=0_vocal"))
        self.assertNotEqual(a["json"]["word"], b["json"]["word"])
        self.assertEqual(a["summary"]["item_name"], a["json"]["item_name"])
        self.assertEqual(a["summary_match"], "wav_fn")

    def test_raw_values_kept(self):
        d = json.load(self.get("/api/slice?song=song_0001&stem=2_vocal"))["json"]
        sp_pitches = [p for p, w in zip(d["pitch"], d["pitch2word"]) if d["word"][w] == "SP"]
        self.assertIn(67, sp_pitches)  # nonzero pitch assigned to SP
        self.assertIn(0, d["pitch"])

    def test_textgrid_long_and_short(self):
        for song in ("song_0001", "song_0002"):  # long/UTF-8 and short/UTF-16
            tg = json.load(self.get(f"/api/slice?song={song}&stem=0_vocal"))["textgrid"]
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
        for bad in ("/data/%2e%2e/%2e%2e/etc/passwd", "/data/song_0001/../../x.flac"):
            with self.assertRaises(urllib.error.HTTPError) as cm:
                self.get(bad)
            self.assertIn(cm.exception.code, (403, 404))

    def test_dataset_untouched(self):
        for p in ("/api/songs?refresh=1", "/api/slice?song=song_0001&stem=1_vocal", "/data/song_0001/1_vocal.flac"):
            self.get(p).read()
        self.assertEqual(snapshot(self.root), self.before)


if __name__ == "__main__":
    unittest.main()
