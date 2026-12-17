#!/usr/bin/env python3
"""SVS 成品标注查看器 — local web server (Python standard library only).

    python svs-viewer/server.py --dataset-root /data/svs_batch_01
    # then open http://127.0.0.1:8765

Configuration (command line > environment variable > default):
  --dataset-root  SVS_DATASET_ROOT   dataset folder (annotations.json + <song_id>/<n>_vocal.{flac,json,TextGrid})
  --project-root  SVS_PROJECT_ROOT   where this tool keeps its run-time files (default: this folder)
  --host          SVS_HOST           default 127.0.0.1 (use 0.0.0.0 to reach it from another machine)
  --port          SVS_PORT           default 8765

The dataset is only ever opened for reading. Run-time files (access log, annotations.json index cache)
go to <PROJECT_ROOT>/runtime/, and the server refuses to start if that folder would be inside the dataset.

Large batches: the song list is paged, a song's slices are listed when it is opened, and annotations.json
is indexed in the background the first time a slice needs it (streamed, entries are not kept in memory;
the index is cached under runtime/cache/ and reused while the file's size and mtime are unchanged).
"""
import argparse
import bisect
import codecs
import hashlib
import json
import logging
import mimetypes
import os
import re
import sys
import stat
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

from labels import WHOLE, Conflict, LabelProject, beneath, read

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")
AUDIO_EXT = (".flac", ".wav", ".mp3", ".ogg", ".m4a")
SLICE_EXT = AUDIO_EXT + (".json", ".textgrid")
SERVE_EXT = SLICE_EXT  # the only dataset files the server will ever return
SUMMARY_NAME = "annotations.json"
SLICE_KEYS = ("word", "word_dur", "ph", "ph_dur", "pitch", "pitch_dur")
INDEX_VERSION = 2

log = logging.getLogger("svs-viewer")


# ------------------------------------------------------------------ reading data
def loads(text):
    # keep NaN / Infinity readable by the browser: turn them into strings instead of failing
    return json.loads(text, parse_constant=lambda c: c)


def read_json(path):
    with open(path, "rb") as f:
        return loads(f.read().decode("utf-8-sig"))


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
    return re.sub(r"/+", "/", p).lstrip("/")


def wav_key(wav_fn):
    """'<song_id>/<stem>.flac' -> ('<song_id>', '<stem>')"""
    p = norm_rel(wav_fn)
    d, _, b = p.rpartition("/")
    return d, os.path.splitext(b)[0]


def natural_key(s):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


_HEXID = re.compile(r"[0-9a-fA-F]{6,}(?:-[0-9a-fA-F]+)*")


def song_key(s):
    """Hex IDs such as UUIDs sort as plain text (natural order would split them at every digit run)."""
    return (0, s.lower()) if _HEXID.fullmatch(s) else (1, natural_key(s))


def errstr(e):
    return f"{type(e).__name__}: {e.strerror if isinstance(e, OSError) and e.strerror else e}"


# ------------------------------------------------------------------ annotations.json streaming index
class _Stream:
    """Incrementally decoded text of a file; positions are indexes into .buf, which shifts on refill."""

    LIMIT = 256 << 20  # give up rather than buffer a huge malformed tail

    def __init__(self, f, size, progress, chunk):
        self.f, self.size, self.progress, self.chunk = f, size, progress, chunk
        self.dec = codecs.getincrementaldecoder("utf-8")()
        self.buf, self.cur, self.consumed, self.eof = "", 0, 0, False

    def more(self):
        """Read the next chunk. Returns how far existing positions shift left, or None at end of file."""
        if self.eof or len(self.buf) - self.cur > self.LIMIT:
            return None
        raw = self.f.read(self.chunk)
        self.eof = not raw
        shift = self.cur
        self.buf = self.buf[self.cur:] + self.dec.decode(raw, final=self.eof)
        self.cur = 0
        if self.progress:
            self.progress(self.consumed, self.size)
        return shift

    def skip_ws(self, pos):
        while True:
            pos = _WS.match(self.buf, pos).end()
            if pos < len(self.buf):
                return pos
            sh = self.more()
            if sh is None:
                return pos
            pos -= sh

    def decode(self, pos):
        while True:
            try:
                return _JD.raw_decode(self.buf, pos)
            except json.JSONDecodeError:
                sh = self.more()
                if sh is None:
                    raise
                pos -= sh

    def consume(self, to):
        self.consumed += len(self.buf[self.cur:to].encode("utf-8"))
        self.cur = to


_WS = re.compile(r"[ \t\r\n]*")
_JD = json.JSONDecoder(parse_constant=lambda c: c)


def iter_summary(f, size, progress=None, chunk=16 << 20):
    """Stream the top level of annotations.json without keeping entries in memory.

    Yields (key, entry, byte_offset, byte_length) per entry: key is the object key for a
    {item_name: {...}} file and None for a [...] file. Raises ValueError for other layouts.
    """
    s = _Stream(f, size, progress, chunk)
    s.more()
    if s.buf.startswith("\ufeff"):
        s.consume(1)
    pos = s.skip_ws(s.cur)
    if pos >= len(s.buf) or s.buf[pos] not in "[{":
        raise ValueError("annotations.json 顶层不是列表或对象")
    is_dict = s.buf[pos] == "{"
    s.consume(pos + 1)
    pos = s.cur
    while True:
        pos = s.skip_ws(pos)
        if pos >= len(s.buf):
            raise ValueError("annotations.json 意外结束")
        c = s.buf[pos]
        if c in "]}":
            return
        if c == ",":
            pos += 1
            continue
        key = None
        if is_dict:
            key, pos = s.decode(pos)
            pos = s.skip_ws(pos)
            if s.buf[pos:pos + 1] != ":":
                raise ValueError("annotations.json 格式错误（缺少冒号）")
            pos = s.skip_ws(pos + 1)
        s.consume(pos)
        start = s.consumed
        val, end = s.decode(s.cur)
        s.consume(end)
        pos = s.cur
        yield key, val, start, s.consumed - start


class SummaryIndex:
    """Where each annotations.json entry sits in the file, keyed by (song_id, stem) from wav_fn."""

    def __init__(self, path, cache_dir):
        self.path, self.cache_dir = path, cache_dir
        self.lock = threading.Lock()
        self.state, self.error, self.progress = "idle", None, 0.0
        self.stamp = None
        self.by_key = {}        # (song, stem) -> [(offset, length), ...]
        self.no_wav = 0         # entries without wav_fn: they can't be placed, so "missing" can't be confirmed
        self.items = 0
        self.mem = None         # entries kept in memory only for unusual layouts ({"items": [...]})
        self.started = None

    def _open(self):
        return open(self.path, "rb")  # read-only

    def status(self):
        with self.lock:
            return {"state": self.state, "error": self.error, "progress": round(self.progress, 3),
                    "items": self.items, "no_wav_fn": self.no_wav}

    def ensure(self):
        """Start (or restart, if the file changed) indexing in the background. Returns current state."""
        try:
            st = os.stat(self.path)
        except FileNotFoundError:
            with self.lock:
                self.state, self.error = "absent", None
            return "absent"
        except OSError as e:
            with self.lock:
                self.state, self.error = "error", errstr(e)
            return "error"
        stamp = (st.st_size, st.st_mtime_ns)
        with self.lock:
            if self.stamp == stamp and self.state in ("building", "ready", "error"):
                return self.state
            self.stamp, self.state, self.error, self.progress = stamp, "building", None, 0.0
        threading.Thread(target=self._build, args=(stamp,), daemon=True).start()
        return "building"

    def _cache_file(self):
        h = hashlib.sha1(os.path.abspath(self.path).encode()).hexdigest()[:16]
        return os.path.join(self.cache_dir, f"summary_index_{h}.json")

    def _build(self, stamp):
        t0 = time.time()
        by_key, no_wav, n, mem = {}, 0, 0, None
        try:
            cf = self._cache_file()
            try:
                with open(cf, encoding="utf-8") as fh:
                    c = json.load(fh)
                if c.get("version") == INDEX_VERSION and c.get("stamp") == list(stamp) and c.get("path") == self.path:
                    for s, st_, off, ln in c["keys"]:
                        by_key.setdefault((s, st_), []).append((off, ln))
                    self._done(stamp, by_key, c["no_wav"], c["items"], None)
                    log.info("annotations.json index loaded from cache (%d entries)", c["items"])
                    return
            except (OSError, ValueError, KeyError, TypeError):
                pass
            with self._open() as f:
                def prog(done, size):
                    with self.lock:
                        if self.stamp == stamp:
                            self.progress = done / size if size else 1.0
                try:
                    for key, val, off, ln in iter_summary(f, stamp[0], prog):
                        n += 1
                        if isinstance(val, dict) and val.get("wav_fn"):
                            by_key.setdefault(wav_key(val["wav_fn"]), []).append((off, ln))
                        elif isinstance(val, dict):
                            no_wav += 1
                        elif isinstance(val, list):
                            raise ValueError("nested list")
                except ValueError:
                    # unusual layout such as {"items": [...]}: load it whole and keep entries in memory
                    f.seek(0)
                    data = loads(f.read().decode("utf-8-sig"))
                    lists = [v for v in data.values() if isinstance(v, list)] if isinstance(data, dict) else []
                    if not lists:
                        raise
                    mem, by_key, no_wav, n = [], {}, 0, 0
                    for val in lists[0]:
                        n += 1
                        if isinstance(val, dict) and val.get("wav_fn"):
                            by_key.setdefault(wav_key(val["wav_fn"]), []).append((len(mem), -1))
                            mem.append(val)
                        else:
                            no_wav += 1
            if mem is None:
                try:
                    os.makedirs(self.cache_dir, exist_ok=True)
                    tmp = cf + ".tmp"
                    with open(tmp, "w", encoding="utf-8") as fh:
                        json.dump({"version": INDEX_VERSION, "path": self.path, "stamp": list(stamp), "items": n,
                                   "no_wav": no_wav,
                                   "keys": [[s, st_, o, ln] for (s, st_), v in by_key.items() for o, ln in v]},
                                  fh, ensure_ascii=False)
                    os.replace(tmp, cf)
                except OSError as e:
                    log.warning("could not write index cache: %s", e)
            self._done(stamp, by_key, no_wav, n, None, mem)
            log.info("annotations.json indexed: %d entries in %.1fs", n, time.time() - t0)
        except Exception as e:  # noqa: BLE001
            log.warning("annotations.json not readable: %s", errstr(e))
            self._done(stamp, {}, 0, 0, errstr(e))

    def _done(self, stamp, by_key, no_wav, n, err, mem=None):
        with self.lock:
            if self.stamp != stamp:
                return
            self.by_key, self.no_wav, self.items, self.mem = by_key, no_wav, n, mem
            self.state, self.error, self.progress = ("error", err, 0.0) if err else ("ready", None, 1.0)

    def quick(self, song, stem):
        """Status for the slice list (no file reads): matched / missing / ambiguous / None (unknown)."""
        with self.lock:
            if self.state != "ready":
                return None
            c = self.by_key.get((song, stem))
            if c:
                return "matched" if len(c) == 1 else "ambiguous"
            return None if self.no_wav else "missing"

    def lookup(self, song, stem):
        """-> dict(state, reason, entry). state: matched / missing / ambiguous / unverifiable."""
        st = self.ensure()
        if st == "absent":
            return {"state": "unverifiable", "reason": "数据根目录下没有 annotations.json"}
        with self.lock:
            st, err, prog = self.state, self.error, self.progress
            c = list(self.by_key.get((song, stem), [])) if st == "ready" else []
            no_wav, mem = self.no_wav, self.mem
        if st == "error":
            return {"state": "unverifiable", "reason": f"annotations.json 无法读取（{err}）"}
        if st != "ready":
            return {"state": "unverifiable", "reason": f"annotations.json 索引建立中（{prog:.0%}）", "pending": True}
        if len(c) > 1:
            return {"state": "ambiguous", "reason": f"annotations.json 里有 {len(c)} 条 wav_fn 指向 {song}/{stem}"}
        if not c:
            if no_wav:
                return {"state": "unverifiable",
                        "reason": f"annotations.json 里没有指向这条切片的 wav_fn，但有 {no_wav} 条没有 wav_fn 的条目，无法确认它不在汇总中"}
            return {"state": "missing", "reason": "annotations.json 里没有 wav_fn 指向这条切片"}
        off, ln = c[0]
        try:
            if ln < 0:
                entry = mem[off]
            else:
                with self._open() as f:
                    f.seek(off)
                    entry = loads(f.read(ln).decode("utf-8"))
        except Exception as e:  # noqa: BLE001
            return {"state": "unverifiable", "reason": f"annotations.json 条目读取失败（{errstr(e)}）"}
        return {"state": "matched", "reason": "按 wav_fn（歌曲 ID + 切片名）匹配", "entry": entry}


# ------------------------------------------------------------------ dataset
class Dataset:
    """Read-only view of DATASET_ROOT: songs are its sub-folders, listed lazily."""

    def __init__(self, root, cache_dir):
        self.root = os.path.realpath(root)
        self.lock = threading.Lock()
        self._ids = None
        self._slices = {}
        self._label_index = {}
        self._label_stamp = None
        self.summary = SummaryIndex(os.path.join(self.root, SUMMARY_NAME), cache_dir)

    def label_rows(self, song):
        # Group byte ranges by song once, even for batches with hundreds of MB of labels.
        with open(self.path(SUMMARY_NAME), "rb") as stream:
            st = os.fstat(stream.fileno())
            stamp = (st.st_ino, st.st_size, st.st_mtime_ns)
            with self.lock:
                if stamp != self._label_stamp:
                    index = {}
                    for _, row, offset, length in iter_summary(stream, st.st_size):
                        key, sep, _ = row["item_name"].partition("#")
                        if not sep:
                            key = wav_key(row["wav_fn"])[0]
                        index.setdefault(key, []).append((offset, length))
                    self._label_index, self._label_stamp = index, stamp
                ranges = self._label_index.get(song, [])
            rows = []
            for offset, length in ranges:
                stream.seek(offset)
                rows.append(json.loads(stream.read(length)))
            return rows

    def path(self, rel):
        rel = norm_rel(unquote(rel))
        full = os.path.realpath(os.path.join(self.root, rel))
        if full != self.root and not full.startswith(self.root + os.sep):
            raise PermissionError("outside dataset root")
        return full

    def song_ids(self, force=False):
        with self.lock:
            if self._ids is None or force:
                ids = []
                with os.scandir(self.root) as it:
                    for e in it:
                        try:
                            if e.is_dir():
                                ids.append(e.name)
                        except OSError:
                            pass
                ids.sort(key=song_key)
                self._ids = ids
                if force:
                    self._slices.clear()
            return self._ids

    def song(self, song_id, force=False):
        """Slices of one song, plus files that look like song-level data (e.g. metadata.json)."""
        if "/" in song_id or "\\" in song_id or song_id in ("", ".", ".."):
            raise FileNotFoundError(song_id)
        with self.lock:
            if not force and song_id in self._slices:
                return self._slices[song_id]
        d = self.path(song_id)
        groups = {}
        for fn in sorted(os.listdir(d)):
            stem, ext = os.path.splitext(fn)
            ext = ext.lower()
            if ext not in SLICE_EXT or not os.path.isfile(os.path.join(d, fn)):
                continue
            s = groups.setdefault(stem, {"stem": stem, "audio": None, "json": None, "textgrid": None})
            kind = "audio" if ext in AUDIO_EXT else ext[1:]
            # several audio formats with one stem: prefer .flac
            if kind != "audio" or not s["audio"] or ext == ".flac":
                s[kind] = song_id + "/" + fn
        slices, other = [], []
        for s in groups.values():
            if s["audio"] or s["textgrid"] or self._looks_like_slice_json(s["json"]):
                slices.append(s)
            else:
                other.append(s["json"].rsplit("/", 1)[1])
        slices.sort(key=lambda s: natural_key(s["stem"]))
        out = {"id": song_id, "slices": slices, "other_files": other}
        with self.lock:
            self._slices[song_id] = out
        return out

    def _looks_like_slice_json(self, rel):
        """A JSON with no audio/TextGrid next to it is listed as a slice only if it holds slice fields."""
        try:
            d = read_json(self.path(rel))
        except Exception:  # noqa: BLE001
            return os.path.basename(rel).lower() != "metadata.json"
        return isinstance(d, dict) and any(k in d for k in SLICE_KEYS)

    def current_files(self, song, stem):
        """Inspect just this song; stat only matching slice files."""
        if any(v in ("", ".", "..") or "/" in v or chr(92) in v for v in (song, stem)):
            raise FileNotFoundError("invalid slice")
        files = dict.fromkeys(("audio", "json", "textgrid"))
        revision = files.copy()
        try:
            with os.scandir(self.path(song)) as entries:
                matches = sorted((e for e in entries if e.name.startswith(stem + ".")), key=lambda e: e.name)
        except FileNotFoundError:
            matches = []
        for entry in matches:
            name, ext = os.path.splitext(entry.name)
            ext = ext.lower()
            if name != stem or ext not in SLICE_EXT:
                continue
            kind = "audio" if ext in AUDIO_EXT else ext[1:]
            if kind == "audio" and files[kind] and ext != ".flac":
                continue
            try:
                st = entry.stat()
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            files[kind] = song + "/" + entry.name
            revision[kind] = f"{entry.name}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}"
        return files, revision

    def step(self, song, stem, d):
        """Next / previous slice across songs (skips songs without slices)."""
        ids = self.song_ids()
        cur = self.song(song)["slices"] if song in ids else []
        stems = [s["stem"] for s in cur]
        if stem in stems:
            j = stems.index(stem) + d
            if 0 <= j < len(stems):
                return {"song": song, "stem": stems[j]}
        if song in ids:
            i = ids.index(song)
        elif not song:  # no current song: first / last slice of the batch
            i = -1 if d > 0 else len(ids)
        else:  # unknown / empty song: start from where it would sort
            i = bisect.bisect_left([song_key(x) for x in ids], song_key(song)) - (1 if d > 0 else 0)
        for _ in range(len(ids)):
            i += d
            if not 0 <= i < len(ids):
                return None
            sl = self.song(ids[i])["slices"]
            if sl:
                return {"song": ids[i], "stem": sl[0 if d > 0 else -1]["stem"]}
        return None


# ------------------------------------------------------------------ HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "svs-viewer/2.0"
    ds: Dataset = None
    project_root = None
    labels = None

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

    @property
    def label_mode(self):
        return ("clip" if self.labels.qq else "song") if self.labels else None

    def label_rows(self, song):
        if self.labels.qq:
            return read(beneath(self.labels.root, song, SUMMARY_NAME))
        return self.ds.label_rows(song)

    def label_get(self, path, query):
        project = self.labels
        if path in ("/label", "/label/"):
            return self.send_file(os.path.join(STATIC, "index.html"))
        if path == "/label/legacy" and not project.qq:
            return self.send_file(os.path.join(STATIC, "legacy.html"))
        if path == "/label/api/songs":
            if query.get("refresh") == "1":
                project.refresh()
            ids = list(project.songs)
            term = query.get("q", "").casefold()
            hits = [s for s in ids if term in s.casefold()]
            offset = max(0, int(query.get("offset", 0)))
            limit = max(1, min(1000, int(query.get("limit", 200))))
            return self.send_json(dict(total=len(ids), matched=len(hits), songs=hits[offset:offset + limit]))
        if path == "/label/api/step":
            target = project.step(query.get("song", ""), query.get("stem", ""),
                                  -1 if query.get("d") == "-1" else 1)
            return self.send_json({"to": target})
        if path.startswith("/label/music/"):
            key = unquote(path[len("/label/music/"):])
            if key not in project.songs:
                return self.send_error(404)
            return self.send_file(str(project.songs[key]))
        song = query.get("song", query.get("id"))
        if song not in project.songs:
            return self.send_error(404)
        if path == "/label/api/song":
            slices = [dict(stem=k, audio=True, json=True) for k in project.clips(song)]
            return self.send_json(dict(id=song, slices=slices, other_files=[]))
        if path != "/label/api/slice":
            return self.send_error(404)
        stem = query.get("stem") if project.qq else WHOLE
        if project.qq and stem in (None, "", WHOLE):
            stem = next(iter(project.clips(song)), None)
        gt, bpm = project.load(song, stem, lambda: self.label_rows(song))
        audio = (beneath(project.root, song, stem + ".flac") if project.qq else project.songs[song])
        return self.send_json(dict(gt=gt, qq_music=project.qq, qq_slice=project.qq,
                                   json=dict(item_name=stem if project.qq else song),
                                   files=dict(audio=audio.name, json="GT" if gt["_revision"] != "new" else "预标注"),
                                   revision=dict(audio=str(audio.stat().st_mtime_ns)),
                                   song_bpm=dict(value=bpm, source="metadata.json") if bpm else None))

    def do_PUT(self):
        if not self.labels or urlparse(self.path).path != "/label/api/slice":
            return self.send_error(404)
        if self.headers.get_content_type() != "application/json":
            return self.send_error(415)
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 10_000_000:
                return self.send_error(413)
            q = parse_qs(urlparse(self.path).query)
            song = q["song"][0]
            stem = q["stem"][0] if self.labels.qq else WHOLE
            doc = json.loads(self.rfile.read(size))
            revision = self.labels.save(song, stem, doc, lambda: self.label_rows(song))
            self.send_json(dict(saved=True, revision=revision))
        except Conflict as e:
            self.send_json({"error": str(e)}, 409)
        except (KeyError, ValueError, IndexError, TypeError, OverflowError) as e:
            self.send_json({"error": str(e)}, 400)
        except OSError as e:
            self.send_json({"error": errstr(e)}, 404 if isinstance(e, FileNotFoundError) else 500)

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/label" or u.path.startswith("/label/"):
                if not self.labels:
                    return self.send_error(404)
                return self.label_get(u.path, q)
            if u.path == "/api/config":
                return self.send_json({"dataset_root": self.ds.root, "project_root": self.project_root,
                                       "summary": self.ds.summary.status(), "label_mode": self.label_mode})
            if u.path == "/api/summary":
                self.ds.summary.ensure()
                return self.send_json(self.ds.summary.status())
            if u.path == "/api/songs":
                ids = self.ds.song_ids(force=q.get("refresh") == "1")
                qs = q.get("q", "").strip().lower()
                hit = [i for i in ids if qs in i.lower()] if qs else ids
                off, lim = int(q.get("offset", 0)), min(1000, int(q.get("limit", 200)))
                return self.send_json({"total": len(ids), "matched": len(hit), "offset": off, "songs": hit[off:off + lim]})
            if u.path == "/api/song":
                s = self.ds.song(q.get("id", ""), force=q.get("refresh") == "1")
                sm = self.ds.summary
                return self.send_json(dict(s, summary_state=sm.status()["state"], slices=[
                    dict(x, summary=sm.quick(s["id"], x["stem"])) for x in s["slices"]]))
            if u.path == "/api/step":
                return self.send_json({"to": self.ds.step(q.get("song", ""), q.get("stem", ""), -1 if q.get("d") == "-1" else 1)})
            if u.path == "/api/slice-version":
                _, revision = self.ds.current_files(q.get("song", ""), q.get("stem", ""))
                return self.send_json(revision)
            if u.path == "/api/slice":
                return self.send_json(self.slice_info(q.get("song", ""), q.get("stem", ""), q.get("only") == "summary"))
            if u.path.startswith("/data/"):
                return self.send_file(self.ds.path(u.path[len("/data/"):]), dataset=True)
            rel = u.path.lstrip("/") or "index.html"
            full = os.path.normpath(os.path.join(STATIC, rel))
            if not full.startswith(STATIC + os.sep):
                return self.send_error(404)
            return self.send_file(full)
        except (ValueError, KeyError, IndexError, TypeError) as e:
            return self.send_json({"error": str(e)}, 400)
        except PermissionError:
            return self.send_error(403)
        except (FileNotFoundError, NotADirectoryError):
            return self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:  # noqa: BLE001
            log.exception("error on %s", self.path)
            return self.send_json({"error": errstr(e)}, 500)

    def slice_info(self, song, stem, only_summary=False):
        sl, revision = self.ds.current_files(song, stem)
        if not any(sl.values()):
            raise FileNotFoundError(f"{song}/{stem}")
        out = {"song": song, "stem": stem, "summary": self.ds.summary.lookup(song, stem)}
        if only_summary:
            return out
        out.update({"files": sl, "revision": revision,
                    "json": None, "json_error": None, "textgrid": None, "textgrid_error": None})
        if sl["json"]:
            try:
                out["json"] = read_json(self.ds.path(sl["json"]))
            except Exception as e:  # noqa: BLE001
                out["json_error"] = errstr(e)
        if sl["textgrid"]:
            try:
                with open(self.ds.path(sl["textgrid"]), "rb") as f:
                    out["textgrid"] = parse_textgrid(decode_text(f.read()))
            except Exception as e:  # noqa: BLE001
                out["textgrid_error"] = errstr(e)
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
    ap.add_argument("--dataset-root", "--dataset", default=os.environ.get("SVS_DATASET_ROOT"))
    ap.add_argument("--project-root", default=os.environ.get("SVS_PROJECT_ROOT", HERE))
    ap.add_argument("--host", default=os.environ.get("SVS_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("SVS_PORT", "8765")))
    ap.add_argument("--music", help="原曲所在目录，配合 --output 开启人工标注")
    ap.add_argument("--output", help="独立的人工修订目录")
    ap.add_argument("--qq-music", action="store_true", help="按歌曲读取汇总，编辑单条人声切片")
    a = ap.parse_args(argv)
    if bool(a.music) != bool(a.output) or (a.qq_music and not a.music):
        ap.error("人工标注需要同时指定 --music 和 --output")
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
    Handler.ds = Dataset(root, os.path.join(runtime, "cache"))
    Handler.project_root = project
    try:
        Handler.labels = LabelProject(root, a.music, a.output, a.qq_music) if a.music else None
    except (ValueError, OSError) as e:
        ap.error(str(e))
    t0 = time.time()
    n = len(Handler.ds.song_ids())
    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    host = "127.0.0.1" if a.host in ("0.0.0.0", "") else a.host
    print(f"数据根目录  {root}  ({n} 个歌曲目录, 列出用时 {time.time() - t0:.1f}s)")
    print(f"运行文件    {runtime}")
    print(f"打开        http://{host}:{a.port}/")
    if Handler.labels:
        print(f"人工标注    http://{host}:{a.port}/label")
        print(f"修订目录    {Handler.labels.output}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
