"""HTTP integration tests for the optional GT annotation workspace."""
import json
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


class LabelTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.dataset, self.music, self.output = base / "data", base / "music", base / "gt"
        song = self.song = "示例 歌曲"
        folder = self.dataset / song
        folder.mkdir(parents=True)
        self.music.mkdir()
        (self.music / (song + ".mp3")).write_bytes(b"song")
        (self.music / (song + "_123.wav")).write_bytes(b"original")
        (folder / "metadata.json").write_text(json.dumps({
            "bpm": 120, "lyric": [{"start": 1500, "duration": 1000}, {"start": 3300, "duration": 1000}]
        }))
        rows = []
        for stem in ("0_vocal", "1_vocal_noreverb"):
            (folder / (stem + ".flac")).write_bytes(b"clip")
            rows.append(dict(item_name=song + "#" + stem, wav_fn=song + "/" + stem + ".flac",
                             word=["呀", "SP"], word_dur=[.75, .25], pitch=[60, 62, 0],
                             pitch_dur=[.25, .50, .25], pitch2word=[0, 0, 1]))
        for directory in (folder, self.dataset):
            (directory / "annotations.json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf8")
        self.before = self.snapshot()

        class Handler(server.Handler):
            def log_message(self, *args):
                pass

        self.handler = Handler
        Handler.ds = server.Dataset(str(self.dataset), str(base / "cache"))
        Handler.project_root = str(base)
        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = "http://127.0.0.1:%d" % srv.server_port
        threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": .02}, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.url = "/label/api/slice?" + urlencode(dict(song=song, stem="0_vocal"))

    def snapshot(self):
        return {f: f.read_bytes() for d in (self.dataset, self.music) for f in d.rglob("*") if f.is_file()}

    def tearDown(self):
        self.assertEqual(self.before, self.snapshot())

    def enable(self, clip=False):
        self.handler.labels = server.LabelProject(self.dataset, self.music, self.output, clip)

    def request(self, doc=None, path=None):
        req = Request(self.base + (path or self.url))
        if doc is not None:
            req.method = "PUT"
            req.add_header("Content-Type", "application/json")
            req.data = json.dumps(doc).encode()
        with urlopen(req, timeout=5) as response:
            return json.load(response)

    def test_default_is_read_only(self):
        self.assertIsNone(self.request(path="/api/config")["label_mode"])
        for payload in (None, {}):
            with self.assertRaises(HTTPError) as err:
                self.request(payload)
            self.assertEqual(err.exception.code, 404)
        self.assertFalse(self.output.exists())

    def test_song_round_trip_and_conflict(self):
        self.enable()
        result = self.request()
        self.assertEqual(result["song_bpm"]["value"], 120)
        gt = result["gt"]
        self.assertEqual([n["start"] for n in gt["notes"]], [1.5, 1.75, 3.3, 3.55])
        gt["notes"][0]["pitch"] = 66
        gt["clips"] = []
        self.assertTrue(self.request(gt)["saved"])
        saved = self.request()["gt"]
        self.assertEqual(len(saved["clips"]), 2)
        self.assertEqual(saved["pitch2word"], [0, 0, 2, 2])
        self.assertEqual([n["pitch"] for n in saved["word_notes"][0]], [66, 62])
        with self.assertRaises(HTTPError) as err:
            self.request(gt)
        self.assertEqual(err.exception.code, 409)
        self.assertTrue(self.request(saved)["saved"])

    def test_local_times_and_legacy_fallback(self):
        self.enable()
        whole = self.request()["gt"]
        whole["notes"][0]["pitch"] = 70
        self.request(whole)
        self.enable(clip=True)
        gt = self.request()["gt"]
        self.assertEqual(gt["source_start"], 1.5)
        self.assertEqual([n["start"] for n in gt["notes"]], [0, .25])
        self.assertEqual(gt["notes"][0]["pitch"], 70)
        gt["notes"][0]["pitch"] = 65
        self.request(gt)
        self.assertEqual(self.request()["gt"]["notes"][0]["pitch"], 65)
        self.assertTrue((self.output / self.song / "0_vocal.json").exists())
        self.assertEqual(self.request(path=self.url.replace("0_vocal", "1_vocal_noreverb"))["gt"]["source_start"], 3.3)
        self.enable()
        self.assertEqual(self.request()["gt"]["notes"][0]["pitch"], 70)

    def test_invalid_changes_are_rejected(self):
        self.enable(clip=True)
        for field, value in [("pitch", 128), ("start", -1), ("end", 1.2), ("end", 0)]:
            gt = self.request()["gt"]
            gt["notes"][0][field] = value
            with self.assertRaises(HTTPError) as err:
                self.request(gt)
            self.assertEqual(err.exception.code, 400)
        self.assertFalse(list(self.output.iterdir()))
        with self.assertRaises(ValueError):
            server.LabelProject(self.dataset, self.music, self.dataset / "output")
