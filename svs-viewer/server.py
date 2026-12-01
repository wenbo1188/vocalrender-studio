#!/usr/bin/env python3
"""SVS 成品标注查看器 — local web server (Python standard library only).

    python svs-viewer/server.py --dataset-root /data/svs_batch_01
    # then open http://127.0.0.1:8765

Configuration (command line > environment variable > default):
  --dataset-root  SVS_DATASET_ROOT   dataset folder (annotations.json + <song_id>/<n>_vocal.{flac,json,TextGrid})
  --project-root  SVS_PROJECT_ROOT   where this tool keeps its run-time files (default: this folder)
  --host          SVS_HOST           default 127.0.0.1 (use 0.0.0.0 to reach it from another machine)
  --port          SVS_PORT           default 8765

The dataset is only ever opened for reading. Run-time files (the access log) go to
<PROJECT_ROOT>/runtime/, and the server refuses to start if that folder would be inside the dataset.
"""
import argparse
import json
import logging
import mimetypes
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")
AUDIO_EXT = (".flac", ".wav", ".mp3", ".ogg", ".m4a")
SLICE_EXT = AUDIO_EXT + (".json", ".textgrid")
SERVE_EXT = SLICE_EXT  # the only dataset files the server will ever return
SUMMARY_NAME = "annotations.json"

log = logging.getLogger("svs-viewer")


# ------------------------------------------------------------------ reading data
def read_json(path):
    with open(path, "rb") as f:
        raw = f.read()
    # keep NaN / Infinity readable by the browser: turn them into strings instead of failing
    return json.loads(raw.decode("utf-8-sig"), parse_constant=lambda c: c)


def decode_text(raw):
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        return raw.decode("utf-16")
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8")
    if raw[:200].count(b"\x00") > 20:  # UTF-16 without BOM
        return raw.decode("utf-16-le" if raw[1:2] == b"\x00" else "utf-16-be")
    for enc in ("utf-8", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            pass
    return raw.decode("utf-8", "replace")


_TG_TOKEN = re.compile(r'"((?:[^"]|"")*)"|\[[^\]\n]*\]|(<[A-Za-z]+>)|(-?\d+(?:\.\d*)?(?:[eE][-+]?\d+)?)|(!.*)')


def parse_textgrid(text):
    """Parse a Praat TextGrid in long or short text format into tiers of intervals / points."""
    toks = []
    for m in _TG_TOKEN.finditer(text):
        if m.group(1) is not None:
            toks.append(("s", m.group(1).replace('""', '"')))
        elif m.group(2):
            toks.append(("f", m.group(2)))
        elif m.group(3):
            toks.append(("n", float(m.group(3))))
        # bracket indices "[3]" and "!" comments are skipped
    pos = 0

    def take(kind):
        nonlocal pos
        while pos < len(toks) and toks[pos][0] != kind:
            pos += 1
        if pos >= len(toks):
            raise ValueError("TextGrid ended early")
        v = toks[pos][1]
        pos += 1
        return v

    take("s"), take("s")  # "ooTextFile", "TextGrid"
    gx0, gx1 = take("n"), take("n")
    if pos < len(toks) and toks[pos][0] == "f" and toks[pos][1] != "<exists>":
        return {"xmin": gx0, "xmax": gx1, "tiers": []}
    n_tiers = int(take("n"))
    tiers = []
    for _ in range(n_tiers):
        cls, name = take("s"), take("s")
        x0, x1, n = take("n"), take("n"), int(take("n"))
        tier = {"name": name, "class": cls, "xmin": x0, "xmax": x1}
        if cls == "IntervalTier":
            tier["intervals"] = [{"xmin": take("n"), "xmax": take("n"), "text": take("s")} for _ in range(n)]
        else:
            tier["points"] = [{"time": take("n"), "mark": take("s")} for _ in range(n)]
        tiers.append(tier)
    return {"xmin": gx0, "xmax": gx1, "tiers": tiers}


def norm_rel(p):
    p = str(p).replace("\\", "/").strip()
    while p.startswith("./"):
        p = p[2:]
    return p.lstrip("/")


class Dataset:
    """Read-only view of DATASET_ROOT. Folder listing is cached and refreshed on request."""

    def __init__(self, root):
        self.root = os.path.abspath(root)
        self.lock = threading.Lock()
        self._songs = None
        self._summary = None  # (mtime, size, items, by_wav, by_name, error)

    # -- files
    def path(self, rel):
        rel = norm_rel(unquote(rel))
        full = os.path.normpath(os.path.join(self.root, rel))
        if full != self.root and not full.startswith(self.root + os.sep):
            raise PermissionError("outside dataset root")
        return full

    def scan(self, force=False):
        with self.lock:
            if self._songs is not None and not force:
                return self._songs
            songs = {}
            for dirpath, dirnames, filenames in os.walk(self.root, followlinks=True):
                dirnames.sort()
                rel_dir = os.path.relpath(dirpath, self.root).replace(os.sep, "/")
                if rel_dir == ".":
                    continue  # files at the root are not slices (annotations.json lives there)
                slices = {}
                for fn in filenames:
                    stem, ext = os.path.splitext(fn)
                    ext = ext.lower()
                    if ext not in SLICE_EXT:
                        continue
                    s = slices.setdefault(stem, {"stem": stem, "audio": None, "json": None, "textgrid": None})
                    kind = "audio" if ext in AUDIO_EXT else ext[1:]
                    # several audio formats with one stem: prefer .flac
                    if kind != "audio" or not s["audio"] or ext == ".flac":
                        s[kind] = rel_dir + "/" + fn
                if slices:
                    songs[rel_dir] = sorted(slices.values(), key=lambda s: natural_key(s["stem"]))
            self._songs = songs
            return songs

    # -- annotations.json
    def summary(self):
        p = os.path.join(self.root, SUMMARY_NAME)
        try:
            st = os.stat(p)
        except OSError:
            return None
        with self.lock:
            if self._summary and self._summary[:2] == (st.st_mtime, st.st_size):
                return self._summary
            items, err = [], None
            try:
                data = read_json(p)
                if isinstance(data, list):
                    items = data
                elif isinstance(data, dict):
                    lists = [v for v in data.values() if isinstance(v, list) and v and isinstance(v[0], dict)]
                    if lists and len(lists) == 1 and not all(isinstance(v, dict) for v in data.values()):
                        items = lists[0]
                    else:
                        items = [dict(v, item_name=v.get("item_name", k)) for k, v in data.items() if isinstance(v, dict)]
            except Exception as e:  # noqa: BLE001
                err = f"{type(e).__name__}: {e}"
            by_wav, by_name = {}, {}
            for i, it in enumerate(items):
                if not isinstance(it, dict):
                    continue
                if it.get("wav_fn"):
                    by_wav.setdefault(os.path.splitext(norm_rel(it["wav_fn"]))[0], i)
                if it.get("item_name") is not None:
                    by_name.setdefault(str(it["item_name"]), i)
            self._summary = (st.st_mtime, st.st_size, items, by_wav, by_name, err)
            return self._summary

    def summary_entry(self, song, stem, item_name=None):
        s = self.summary()
        if not s:
            return None, None
        items, by_wav, by_name = s[2], s[3], s[4]
        i = by_wav.get(f"{song}/{stem}")
        how = "wav_fn"
        if i is None and item_name is not None:
            i, how = by_name.get(str(item_name)), "item_name"
        return (items[i], how) if i is not None else (None, None)


def natural_key(s):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


# ------------------------------------------------------------------ HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "svs-viewer/1.0"
    ds: Dataset = None
    project_root = None

    def log_message(self, fmt, *args):
        log.info("%s %s", self.address_string(), fmt % args)

    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/api/config":
                s = self.ds.summary()
                return self.send_json({
                    "dataset_root": self.ds.root, "project_root": self.project_root,
                    "summary": None if not s else {"items": len(s[2]), "error": s[5]},
                })
            if u.path == "/api/songs":
                songs = self.ds.scan(force=q.get("refresh") == "1")
                s = self.ds.summary()
                by_wav = s[3] if s else {}
                return self.send_json({"songs": [
                    {"id": sid, "slices": [dict(sl, in_summary=f"{sid}/{sl['stem']}" in by_wav) for sl in sls]}
                    for sid, sls in sorted(songs.items(), key=lambda kv: natural_key(kv[0]))
                ]})
            if u.path == "/api/slice":
                return self.send_json(self.slice_info(q.get("song", ""), q.get("stem", "")))
            if u.path.startswith("/data/"):
                return self.send_file(self.ds.path(u.path[len("/data/"):]), dataset=True)
            rel = u.path.lstrip("/") or "index.html"
            full = os.path.normpath(os.path.join(STATIC, rel))
            if not full.startswith(STATIC + os.sep):
                return self.send_error(404)
            return self.send_file(full)
        except PermissionError:
            return self.send_error(403)
        except FileNotFoundError:
            return self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:  # noqa: BLE001
            log.exception("error on %s", self.path)
            return self.send_json({"error": f"{type(e).__name__}: {e}"}, 500)

    def slice_info(self, song, stem):
        songs = self.ds.scan()
        sl = next((s for s in songs.get(song, []) if s["stem"] == stem), None)
        if sl is None:
            songs = self.ds.scan(force=True)
            sl = next((s for s in songs.get(song, []) if s["stem"] == stem), None)
        if sl is None:
            raise FileNotFoundError(f"{song}/{stem}")
        out = {"song": song, "stem": stem, "files": {k: sl[k] for k in ("audio", "json", "textgrid")},
               "json": None, "json_error": None, "textgrid": None, "textgrid_error": None,
               "summary": None, "summary_match": None, "summary_error": None}
        if sl["json"]:
            try:
                out["json"] = read_json(self.ds.path(sl["json"]))
            except Exception as e:  # noqa: BLE001
                out["json_error"] = f"{type(e).__name__}: {e}"
        if sl["textgrid"]:
            try:
                with open(self.ds.path(sl["textgrid"]), "rb") as f:
                    out["textgrid"] = parse_textgrid(decode_text(f.read()))
            except Exception as e:  # noqa: BLE001
                out["textgrid_error"] = f"{type(e).__name__}: {e}"
        s = self.ds.summary()
        if s and s[5]:
            out["summary_error"] = s[5]
        name = out["json"].get("item_name") if isinstance(out["json"], dict) else None
        out["summary"], out["summary_match"] = self.ds.summary_entry(song, stem, name)
        return out

    def send_file(self, full, dataset=False):
        if dataset and os.path.splitext(full)[1].lower() not in SERVE_EXT:
            raise PermissionError
        if not os.path.isfile(full):
            raise FileNotFoundError(full)
        size = os.path.getsize(full)
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if full.lower().endswith(".flac"):
            ctype = "audio/flac"
        start, end = 0, size - 1
        rng = self.headers.get("Range")
        m = re.match(r"bytes=(\d*)-(\d*)$", rng or "")
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
            else:
                start = max(0, size - int(m.group(2)))
            if start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            self.send_response(200)
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        with open(full, "rb") as f:  # read-only
            f.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = f.read(min(1 << 16, left))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dataset-root", default=os.environ.get("SVS_DATASET_ROOT"))
    ap.add_argument("--project-root", default=os.environ.get("SVS_PROJECT_ROOT", HERE))
    ap.add_argument("--host", default=os.environ.get("SVS_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("SVS_PORT", "8765")))
    a = ap.parse_args(argv)
    if not a.dataset_root:
        ap.error("请用 --dataset-root 或环境变量 SVS_DATASET_ROOT 指定数据根目录")
    root = os.path.abspath(a.dataset_root)
    if not os.path.isdir(root):
        ap.error(f"数据根目录不存在: {root}")
    project = os.path.abspath(a.project_root)
    runtime = os.path.join(project, "runtime")
    rr, rt = os.path.realpath(root), os.path.realpath(runtime)
    if rt == rr or rt.startswith(rr + os.sep):
        ap.error(f"PROJECT_ROOT 的运行目录 {runtime} 位于数据根目录内；源数据只读，请换一个 PROJECT_ROOT")
    os.makedirs(os.path.join(runtime, "logs"), exist_ok=True)
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(message)s",
        handlers=[logging.FileHandler(os.path.join(runtime, "logs", "viewer.log"), encoding="utf-8"),
                  logging.StreamHandler(sys.stderr)])
    Handler.ds = Dataset(root)
    Handler.project_root = project
    t0 = time.time()
    songs = Handler.ds.scan()
    n = sum(len(v) for v in songs.values())
    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    host = "127.0.0.1" if a.host in ("0.0.0.0", "") else a.host
    print(f"数据根目录  {root}  ({len(songs)} 首歌, {n} 条切片, 扫描 {time.time() - t0:.1f}s)")
    print(f"运行文件    {runtime}")
    print(f"打开        http://{host}:{a.port}/")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
