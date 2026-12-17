"""Song-aligned and clip-local ground truth editing for the SVS viewer."""
import hashlib
import json
import math
import os
import re
import threading
from pathlib import Path
from tempfile import NamedTemporaryFile

CLIP = re.compile(r"\d+_vocal(?:_noreverb)?")
WHOLE = "整曲"


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def beneath(root, *parts):
    path = root.joinpath(*parts)
    if root not in path.resolve().parents:
        raise PermissionError("Path outside project")
    return path


def version(path):
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except FileNotFoundError:
        return "new"


class Conflict(Exception):
    pass


class LabelProject:
    def __init__(self, dataset, music, output, qq_music=False):
        self.root = Path(dataset).resolve()
        self.music = Path(music).resolve()
        self.output = Path(output).resolve()
        self.qq = qq_music
        self.lock = threading.Lock()
        if not self.music.is_dir():
            raise ValueError("找不到原曲目录")
        if any(self.output == p or p in self.output.parents or self.output in p.parents
               for p in (self.root, self.music)):
            raise ValueError("GT 输出目录须与数据集和原曲目录分开")
        self.output.mkdir(parents=True, exist_ok=True)
        self.songs = {}
        self.refresh()

    def refresh(self):
        songs = {}
        for path in self.music.glob("*.wav" if self.qq else "*.mp3"):
            if path.is_symlink() or not path.is_file():
                continue
            song = path.stem
            if self.qq and not (self.root / song / "annotations.json").is_file():
                song = song.rsplit("_", 1)[0]
            if song in ("", ".", "..") or "/" in song or "\\" in song:
                continue
            folder = beneath(self.root, song)
            if not (folder / "metadata.json").is_file():
                continue
            if self.qq and not (folder / "annotations.json").is_file():
                continue
            if song in songs:
                raise ValueError(f"原曲名称重复：{song}")
            songs[song] = path
        self.songs = dict(sorted(songs.items()))

    def clips(self, song):
        if song not in self.songs:
            raise FileNotFoundError(song)
        if not self.qq:
            return [WHOLE]
        folder = beneath(self.root, song)
        return sorted((p.stem for p in folder.glob("*_vocal*.flac")
                       if CLIP.fullmatch(p.stem) and not p.is_symlink()),
                      key=lambda stem: (int(stem.split("_")[0]), stem))

    def step(self, song, stem, direction):
        ids = list(self.songs)
        i = ids.index(song) if song in ids else (0 if direction > 0 else len(ids) - 1)
        while 0 <= i < len(ids):
            key = ids[i]
            clips = self.clips(key)
            j = 0 if direction > 0 else len(clips) - 1
            if key == song and stem in clips:
                j = clips.index(stem) + direction
            if 0 <= j < len(clips):
                return {"song": key, "stem": clips[j]}
            i += direction
        return None

    def target(self, song, stem):
        if stem not in self.clips(song):
            raise FileNotFoundError(stem)
        if self.qq:
            return beneath(self.output, song, stem + ".json")
        return beneath(self.output, song + ".json")

    def seed(self, song, stem, metadata, rows):
        words, notes, clips = [], [], []
        for row in rows:
            key, _, name = row.get("item_name", "").partition("#")
            name = name or key
            if self.qq and name != stem:
                continue
            if not CLIP.fullmatch(name):
                raise ValueError("切片名称无效")
            segment = metadata["lyric"][int(name.split("_")[0])]
            start = segment["start"] / 1000
            end = start + segment["duration"] / 1000
            if not 0 <= start < end:
                raise ValueError("元数据中的切片时间无效")
            audio = row.get("wav_fn") if not self.qq else None
            audio = (audio or f"{song}/{name}.flac").replace("\\", "/")
            # Some manifests contain absolute paths from another machine.
            if audio.startswith("/") or ":" in audio or ".." in audio.split("/"):
                audio = f"{song}/{name}.flac"
            clips.append(dict(id=name, start=start, end=end, audio=audio))
            if len(row["word"]) != len(row["word_dur"]) or len(row["pitch"]) != len(row["pitch_dur"]):
                raise ValueError("预标注与时长数量不匹配")
            t = start
            for i, (label, dur) in enumerate(zip(row["word"], row["word_dur"])):
                if t < min(t + dur, end):
                    words.append(dict(start=t, end=min(t + dur, end), text=label,
                                      source=name, word_id=f"{name}:{i}"))
                t += dur
            t = start
            owners = row.get("pitch2word", [])
            for i, (pitch, dur) in enumerate(zip(row["pitch"], row["pitch_dur"])):
                if pitch > 0 and t < min(t + dur, end):
                    note = dict(start=t, end=min(t + dur, end), pitch=pitch, source=name)
                    if i < len(owners) and type(owners[i]) is int:
                        note["word_id"] = f"{name}:{owners[i]}"
                    notes.append(note)
                t += dur
        if not clips:
            raise ValueError("未找到匹配的预标注")
        for track in (words, notes, clips):
            track.sort(key=lambda item: item["start"])
        return dict(version=1, song=song, words=words, notes=notes, clips=clips,
                    reviewed=[], dataset=str(self.root))

    def load(self, song, stem, rows):
        target = self.target(song, stem)
        metadata = read(beneath(self.root, song, "metadata.json"))
        with self.lock:
            rev = version(target)
            saved = read(target) if rev != "new" else None
        if saved is not None:
            doc = saved
        else:
            doc = self.seed(song, stem, metadata, rows())
            if self.qq:
                clip = doc["clips"][0]
                start, end = clip["start"], clip["end"]
                legacy = beneath(self.output, song + ".json")
                source = read(legacy) if legacy.is_file() else doc
                doc.update(stem=stem, source_start=start,
                           clips=[dict(clip, start=0, end=end-start)])
                for track in ("words", "notes", "reviewed"):
                    selected = []
                    for item in source.get(track, []):
                        if item.get("source") not in (None, "", stem):
                            continue
                        lo, hi = max(start, item["start"]), min(end, item["end"])
                        if lo < hi:
                            selected.append(dict(item, start=lo-start, end=hi-start))
                    doc[track] = selected
        if doc.get("song") != song or (self.qq and doc.get("stem") != stem):
            raise ValueError("GT 与请求的歌曲或切片不匹配")
        doc["_revision"] = rev
        return doc, metadata.get("bpm")

    def save(self, song, stem, doc, rows):
        target = self.target(song, stem)
        if not isinstance(doc, dict) or doc.get("song") != song or doc.get("version") != 1:
            raise ValueError("GT 文件格式错误")
        if self.qq and doc.get("stem") != stem:
            raise ValueError("切片名称不匹配")
        expected = doc.pop("_revision", None)
        baseline, bpm = self.load(song, stem, rows)
        if bpm:
            doc["bpm"] = bpm
        for key in ("clips", "source_start", "dataset", "stem"):
            if key in baseline:
                doc[key] = baseline[key]
            else:
                doc.pop(key, None)
        validate(doc, song)
        if self.qq:
            limit = baseline["clips"][0]["end"] + .001
            if any(item["end"] > limit for k in ("words", "notes", "reviewed") for item in doc[k]):
                raise ValueError("标注超出切片时长")
        data = json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=False).encode()
        with self.lock:
            if expected != version(target):
                raise Conflict("其他窗口已修改此标注，请保留当前修改并重新加载核对")
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = NamedTemporaryFile(dir=target.parent, delete=False)
            try:
                with tmp:
                    tmp.write(data)
                os.replace(tmp.name, target)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
        return hashlib.sha256(data).hexdigest()


def validate(doc, song):
    if doc.get('song') != song or doc.get('version') != 1:
        raise ValueError('Invalid song or schema version')
    for track in ('words', 'notes', 'reviewed'):
        if not isinstance(doc.get(track), list):
            raise ValueError('Missing track')
        for item in doc[track]:
            if not isinstance(item, dict):
                raise ValueError('Invalid interval')
            a,b = item['start'],item['end']
            if type(a) not in (int, float) or type(b) not in (int, float):
                raise ValueError('Invalid time')
            if not (math.isfinite(a) and math.isfinite(b) and 0 <= a < b):
                raise ValueError('Invalid time interval')
            if track == 'words' and (not isinstance(item['text'],str) or not item['text'].strip()):
                raise ValueError('Missing label')
            if track == 'notes' and (type(item['pitch']) is not int or not 0 <= item['pitch'] <= 127):
                raise ValueError('MIDI pitch must be an integer from 0 to 127')
        doc[track].sort(key=lambda item: item['start'])
    # Keep one word index per note, in the exact order stored in the GT.
    words = doc['words']
    doc['pitch2word'] = []
    for note in doc['notes']:
        candidates = []
        for index, word in enumerate(words):
            overlap = min(note['end'], word['end']) - max(note['start'], word['start'])
            if overlap > 1e-6:
                linked = bool(note.get('word_id')) and note['word_id'] == word.get('word_id')
                candidates.append((linked, overlap, -index))
        doc['pitch2word'].append(-max(candidates)[2] if candidates else None)

    # Derive per-character notes on the server for reproducible exports.
    notes = sorted(doc['notes'], key=lambda n:n['start'])
    doc['word_notes'] = []
    for word in doc['words']:
        parts = []
        if word['text'] not in ('SP','AP','<SP>','<AP>'):
            for note in notes:
                if note['start'] >= word['end']:
                    break
                a,b = max(word['start'],note['start']),min(word['end'],note['end'])
                if b-a > 1e-6:
                    parts.append(dict(start=a,end=b,duration=b-a,pitch=note['pitch']))
        doc['word_notes'].append(parts)
