#!/usr/bin/env python3
"""Build a small anonymous SVS dataset in the same layout as the real pipeline output.

Only for trying and testing the annotation viewer: the audio is a synthesized "voice"
(harmonics + breath noise) that follows the annotated notes, not real singing.
Python standard library only (writes FLAC itself, uncompressed VERBATIM frames).

    python svs-viewer/make_sample_dataset.py                    # -> <PROJECT_ROOT>/runtime/sample_dataset
    python svs-viewer/make_sample_dataset.py --out /tmp/svs_demo

Edge cases deliberately included (see SAMPLE_NOTES in the generated README.txt):
  * SP / AP words, pitch 0 on SP/AP, and pitch 0 on a sung word
  * a nonzero pitch assigned to SP through pitch2word
  * one word with several notes (melisma / 转音), one word with three phonemes
  * a phrase-final note whose audio keeps going after the annotation moved on to SP,
    and audio that is longer than the annotated total
  * layer totals that differ slightly (word_dur vs ph_dur vs pitch_dur)
  * the same slice name (0_vocal, 2_vocal) in several songs; item_name is just the slice name,
    so it repeats across songs (song_0001/2_vocal is not in annotations.json, song_0003/2_vocal is)
  * a slice without TextGrid, a slice missing from annotations.json, two annotations.json entries
    with the same wav_fn, an annotations.json entry that differs from the slice JSON
  * a song-level metadata.json in every song folder (not a slice), and a slice JSON without audio
  * TextGrid in long format (UTF-8) and short format (UTF-16), tier names other than "texts"
"""
import argparse
import hashlib
import json
import math
import os
import random
import struct

SR = 44100
NOTE_BEATS = {
    "<NOTE_32>": 0.125, "<NOTE_DOT_32>": 0.1875, "<NOTE_16>": 0.25, "<NOTE_DOT_16>": 0.375,
    "<NOTE_8>": 0.5, "<NOTE_DOT_8>": 0.75, "<NOTE_4>": 1.0, "<NOTE_DOT_4>": 1.5,
    "<NOTE_2>": 2.0, "<NOTE_DOT_2>": 3.0, "<NOTE_1>": 4.0, "<NOTE_DOT_1>": 6.0,
}
# pinyin-like phonemes for the characters used below
PHONES = {
    "晚": ["w", "an"], "风": ["f", "eng"], "吹": ["ch", "ui"], "过": ["g", "uo"], "旧": ["j", "iu"],
    "街": ["j", "ie"], "口": ["k", "ou"], "灯": ["d", "eng"], "火": ["h", "uo"], "亮": ["l", "iang"],
    "起": ["q", "i"], "来": ["l", "ai"], "吧": ["b", "a"], "唱": ["ch", "ang"], "首": ["sh", "ou"],
    "歌": ["g", "e"], "给": ["g", "ei"], "你": ["n", "i"], "听": ["t", "ing"], "啊": ["a"],
    "远": ["y", "van"], "方": ["f", "ang"], "的": ["d", "e"], "云": ["y", "vn"], "飘": ["p", "iao"],
    "雪": ["x", "v", "e"],  # three phonemes on purpose
}


# ---------------------------------------------------------------- FLAC writer
def _crc8(data):
    crc = 0
    for b in data:
        crc ^= b
        for _ in range(8):
            crc = ((crc << 1) ^ 0x07) & 0xFF if crc & 0x80 else (crc << 1) & 0xFF
    return crc


_CRC16 = []
for _i in range(256):
    _c = _i << 8
    for _ in range(8):
        _c = ((_c << 1) ^ 0x8005) & 0xFFFF if _c & 0x8000 else (_c << 1) & 0xFFFF
    _CRC16.append(_c)


def _crc16(data):
    crc = 0
    for b in data:
        crc = ((crc << 8) & 0xFFFF) ^ _CRC16[(crc >> 8) ^ b]
    return crc


def _utf8_num(n):
    if n < 0x80:
        return bytes([n])
    out, limit, nbytes = [], 0x3F, 1
    while n > limit or nbytes == 1:
        out.insert(0, 0x80 | (n & 0x3F))
        n >>= 6
        nbytes += 1
        limit >>= 1
        if n <= limit:
            break
    lead = (0xFF << (8 - nbytes)) & 0xFF
    return bytes([lead | n] + out)


def write_flac(path, samples, sr=SR):
    """Mono 16-bit FLAC with VERBATIM subframes (valid, just not compressed)."""
    block = 4096
    pcm = struct.pack("<%dh" % len(samples), *samples)
    md5 = hashlib.md5(pcm).digest()
    si = struct.pack(">HH", block, block) + b"\0\0\0" + b"\0\0\0"
    # 20 bits sample rate, 3 bits channels-1, 5 bits bps-1, 36 bits total samples
    v = (sr << 44) | (0 << 41) | (15 << 36) | len(samples)
    si += v.to_bytes(8, "big") + md5
    out = bytearray(b"fLaC" + bytes([0x80, 0, 0, 34]) + si)
    sr_code = {44100: 0b1001, 48000: 0b1010, 32000: 0b1000, 16000: 0b0101}[sr]
    for fn, start in enumerate(range(0, len(samples), block)):
        chunk = samples[start:start + block]
        hdr = bytes([0xFF, 0xF8, (0b0111 << 4) | sr_code, (0 << 4) | (0b100 << 1)])
        hdr += _utf8_num(fn) + struct.pack(">H", len(chunk) - 1)
        hdr += bytes([_crc8(hdr)])
        frame = hdr + b"\x02" + struct.pack(">%dh" % len(chunk), *chunk)
        out += frame + struct.pack(">H", _crc16(frame))
    with open(path, "wb") as f:
        f.write(out)


# ---------------------------------------------------------------- synthesis
def midi_hz(m):
    return 440.0 * 2 ** ((m - 69) / 12)


def synth(events, total, seed):
    """events: list of (start, dur, kind, midi) with kind in sing/breath/cons."""
    rnd = random.Random(seed)
    n = int(total * SR)
    buf = [0.0] * n
    for start, dur, kind, midi in events:
        i0, i1 = int(start * SR), min(n, int((start + dur) * SR))
        if i1 <= i0:
            continue
        if kind == "sing":
            f = midi_hz(midi)
            ph = 0.0
            L = i1 - i0
            att, rel = min(int(0.03 * SR), L // 4), min(int(0.05 * SR), L // 3)
            for k in range(L):
                t = k / SR
                vib = 1 + 0.006 * math.sin(2 * math.pi * 5.5 * t) * min(1, t / 0.25)
                ph += 2 * math.pi * f * vib / SR
                s = (math.sin(ph) + 0.5 * math.sin(2 * ph) + 0.3 * math.sin(3 * ph)
                     + 0.15 * math.sin(4 * ph) + 0.08 * math.sin(5 * ph))
                env = min(1, k / att if att else 1, (L - k) / rel if rel else 1)
                buf[i0 + k] += 0.18 * s * env
        else:  # breath / consonant noise
            amp = 0.05 if kind == "breath" else 0.08
            L = i1 - i0
            prev = 0.0
            for k in range(L):
                w = rnd.uniform(-1, 1)
                prev = 0.6 * prev + 0.4 * w if kind == "breath" else w
                env = math.sin(math.pi * k / L)
                buf[i0 + k] += amp * prev * env
    for i in range(n):  # low noise floor so silence is not digital zero
        buf[i] += rnd.uniform(-1, 1) * 0.0015
    return [max(-32768, min(32767, int(x * 32767))) for x in buf]


# ---------------------------------------------------------------- slices
def build(words, bpm, seed, *, sung_extend=None, audio_tail=0.0, pitch_dur_skew=0.0, no_audio=False):
    """words: list of (word, [(midi, note_label), ...]).  Returns (json_dict, events, total_audio)."""
    rnd = random.Random(seed)
    spb = 60.0 / bpm
    W, WD, PH, PHD, P2W, P, PD, PW, NOTE = [], [], [], [], [], [], [], [], []
    for wi, (w, notes) in enumerate(words):
        durs = [round(NOTE_BEATS[lab] * spb * rnd.uniform(0.93, 1.07), 4) for _, lab in notes]
        for (m, lab), d in zip(notes, durs):
            P.append(m), PD.append(d), PW.append(wi), NOTE.append(lab)
        wd = round(sum(durs), 4)
        W.append(w), WD.append(wd)
        phs = PHONES.get(w, [w])  # SP / AP stay as their own phoneme
        if len(phs) == 1:
            PH.append(phs[0]), PHD.append(wd), P2W.append(wi)
        else:
            cons = [round(min(0.07, wd * 0.18), 4)] * (len(phs) - 1)
            for p, d in zip(phs, cons + [round(wd - sum(cons), 4)]):
                PH.append(p), PHD.append(d), P2W.append(wi)
    if pitch_dur_skew:
        PD[-1] = round(PD[-1] + pitch_dur_skew, 4)
    data = {"word": W, "word_dur": WD, "ph": PH, "ph_dur": PHD, "ph2word": P2W,
            "pitch": P, "pitch_dur": PD, "pitch2word": PW, "note": NOTE}
    # audio events follow the notes (what the "singer" did)
    events, t = [], 0.0
    for i, (m, d, wi) in enumerate(zip(P, PD, PW)):
        w = W[wi]
        dd = d + (sung_extend if (sung_extend and i == sung_extend_index(P, PW, W)) else 0.0)
        if w == "AP":
            events.append((t + 0.05, max(0.05, d - 0.1), "breath", 0))
        elif w != "SP" and m > 0:
            first_note_of_word = i == 0 or PW[i - 1] != wi
            if first_note_of_word and len(PHONES.get(w, [w])) > 1:
                events.append((t, 0.06, "cons", 0))
            events.append((t, dd, "sing", m))
        t += d
    total = max(sum(WD), sum(PD)) + audio_tail
    return data, events, total


def sung_extend_index(P, PW, W):
    # last sung note before the final SP
    for i in range(len(P) - 1, -1, -1):
        if W[PW[i]] not in ("SP", "AP") and P[i] > 0:
            return i
    return -1


SLICES = [
    # song_id, stem, bpm, words, options
    ("song_0001", "0_vocal", 90, [
        ("SP", [(0, "<NOTE_8>")]),
        ("晚", [(64, "<NOTE_8>")]), ("风", [(67, "<NOTE_8>")]), ("吹", [(69, "<NOTE_4>")]),
        ("过", [(67, "<NOTE_8>")]), ("旧", [(64, "<NOTE_8>")]), ("街", [(62, "<NOTE_4>")]),
        ("口", [(60, "<NOTE_DOT_8>"), (62, "<NOTE_16>"), (60, "<NOTE_4>")]),  # melisma 3 notes
        ("SP", [(0, "<NOTE_4>")]),
    ], dict()),
    ("song_0001", "1_vocal", 90, [
        ("AP", [(0, "<NOTE_8>")]),
        ("灯", [(62, "<NOTE_8>")]), ("火", [(64, "<NOTE_8>")]), ("亮", [(67, "<NOTE_DOT_8>"), (69, "<NOTE_16>")]),
        ("起", [(67, "<NOTE_8>")]), ("来", [(64, "<NOTE_4>")]),
        # phrase-final drag: sung 0.7 s longer than annotated, the extra part falls into SP
        ("SP", [(0, "<NOTE_4>")]),
    ], dict(sung_extend=0.7, audio_tail=0.5)),
    ("song_0001", "2_vocal", 100, [
        ("SP", [(0, "<NOTE_16>")]),
        ("唱", [(65, "<NOTE_8>")]), ("首", [(67, "<NOTE_8>")]), ("歌", [(69, "<NOTE_8>"), (72, "<NOTE_8>"), (69, "<NOTE_8>")]),
        # nonzero pitch assigned to SP: kept as is
        ("SP", [(67, "<NOTE_8>")]),
        ("给", [(65, "<NOTE_8>")]), ("你", [(64, "<NOTE_8>")]), ("听", [(62, "<NOTE_4>")]),
        ("AP", [(0, "<NOTE_8>")]),
        ("啊", [(0, "<NOTE_8>")]),  # sung word with pitch 0 in the source annotation
        ("SP", [(0, "<NOTE_8>")]),
    ], dict(pitch_dur_skew=0.12)),
    ("song_0002", "0_vocal", 80, [
        ("SP", [(0, "<NOTE_8>")]),
        ("远", [(57, "<NOTE_8>")]), ("方", [(60, "<NOTE_8>")]), ("的", [(62, "<NOTE_16>")]),
        ("云", [(64, "<NOTE_DOT_8>"), (62, "<NOTE_16>"), (60, "<NOTE_8>"), (62, "<NOTE_8>")]),
        ("飘", [(60, "<NOTE_4>")]), ("雪", [(57, "<NOTE_DOT_4>")]),
        ("SP", [(0, "<NOTE_8>")]),
    ], dict()),
    ("song_0002", "1_vocal", 80, [
        ("SP", [(0, "<NOTE_8>")]),
        ("来", [(60, "<NOTE_8>")]), ("吧", [(62, "<NOTE_8>"), (64, "<NOTE_8>")]),
        ("SP", [(0, "<NOTE_8>")]),
    ], dict()),
    ("song_0003", "2_vocal", 90, [
        ("SP", [(0, "<NOTE_8>")]),
        ("听", [(67, "<NOTE_4>")]), ("雪", [(64, "<NOTE_8>"), (62, "<NOTE_8>")]),
        ("SP", [(0, "<NOTE_8>")]),
    ], dict()),
    ("song_0003", "3_vocal", 90, [  # JSON only: its audio and TextGrid are missing
        ("SP", [(0, "<NOTE_8>")]), ("来", [(62, "<NOTE_4>")]), ("SP", [(0, "<NOTE_8>")]),
    ], dict(no_audio=True)),
]


# ---------------------------------------------------------------- TextGrid
def tg_long(tiers, xmax):
    L = ['File type = "ooTextFile"', 'Object class = "TextGrid"', "", "xmin = 0", f"xmax = {xmax}",
         "tiers? <exists>", f"size = {len(tiers)}", "item []:"]
    for ti, (name, ivs) in enumerate(tiers, 1):
        L += [f"    item [{ti}]:", '        class = "IntervalTier"', f'        name = "{name}"',
              "        xmin = 0", f"        xmax = {xmax}", f"        intervals: size = {len(ivs)}"]
        for k, (a, b, lab) in enumerate(ivs, 1):
            L += [f"        intervals [{k}]:", f"            xmin = {a}", f"            xmax = {b}",
                  f'            text = "{lab}"']
    return "\n".join(L) + "\n"


def tg_short(tiers, xmax):
    L = ['File type = "ooTextFile"', 'Object class = "TextGrid"', "", "0", str(xmax), "<exists>", str(len(tiers))]
    for name, ivs in tiers:
        L += ['"IntervalTier"', f'"{name}"', "0", str(xmax), str(len(ivs))]
        for a, b, lab in ivs:
            L += [str(a), str(b), f'"{lab}"']
    return "\n".join(L) + "\n"


def intervals(labels, durs):
    out, t = [], 0.0
    for lab, d in zip(labels, durs):
        out.append((round(t, 4), round(t + d, 4), lab))
        t += d
    return out


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project-root", default=os.environ.get("SVS_PROJECT_ROOT", here))
    ap.add_argument("--out", help="dataset folder to create (default <PROJECT_ROOT>/runtime/sample_dataset)")
    a = ap.parse_args()
    out = os.path.abspath(a.out or os.path.join(a.project_root, "runtime", "sample_dataset"))
    os.makedirs(out, exist_ok=True)
    summary = []
    for n, (song, stem, bpm, words, opts) in enumerate(SLICES):
        d = os.path.join(out, song)
        os.makedirs(d, exist_ok=True)
        no_audio = opts.get("no_audio", False)
        data, events, total = build(words, bpm, seed=n, **opts)
        item = {"item_name": stem, **data}  # like the real data: the slice name only, repeats across songs
        with open(os.path.join(d, stem + ".json"), "w", encoding="utf-8") as f:
            json.dump(item, f, ensure_ascii=False, indent=1)
        with open(os.path.join(d, "metadata.json"), "w", encoding="utf-8") as f:  # song-level, not a slice
            json.dump({"song_id": song, "bpm": bpm, "singer": "anon"}, f, ensure_ascii=False)
        if no_audio:
            continue
        write_flac(os.path.join(d, stem + ".flac"), synth(events, total, seed=n))
        if not (song == "song_0002" and stem == "1_vocal"):  # this one has no TextGrid
            pitch_lab = [str(p) for p in data["pitch"]]
            tiers = [("texts", intervals(data["word"], data["word_dur"])),
                     ("phones", intervals(data["ph"], data["ph_dur"])),
                     ("pitches", intervals(pitch_lab, data["pitch_dur"]))]
            xmax = round(max(sum(data["word_dur"]), sum(data["ph_dur"]), sum(data["pitch_dur"])), 4)
            p = os.path.join(d, stem + ".TextGrid")
            if song == "song_0002":
                with open(p, "w", encoding="utf-16") as f:
                    f.write(tg_short(tiers, xmax))
            else:
                with open(p, "w", encoding="utf-8") as f:
                    f.write(tg_long(tiers, xmax))
        if not (song == "song_0001" and stem == "2_vocal"):  # this one is missing from the batch summary
            entry = {"item_name": item["item_name"], "wav_fn": f"{song}/{stem}.flac", **data}
            if song == "song_0002" and stem == "0_vocal":  # batch summary differs from the slice JSON
                entry["pitch"] = list(entry["pitch"])
                entry["pitch"][4] += 1
            summary.append(entry)
            if song == "song_0002" and stem == "1_vocal":  # two entries with the same wav_fn
                summary.append(dict(entry, pitch=[p + 12 if p else 0 for p in entry["pitch"]]))
    with open(os.path.join(out, "annotations.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)
    with open(os.path.join(out, "README.txt"), "w", encoding="utf-8") as f:
        f.write(__doc__)
    print(out)


if __name__ == "__main__":
    main()
