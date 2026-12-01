/* SVS 标注查看器 — front end (no build step, no dependencies). */
'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (t, d = 3) => (Number.isFinite(t) ? t.toFixed(d) : '—');
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const pname = m => { const r = Math.round(m); return NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1) + (Math.abs(m - r) > 1e-6 ? (m > r ? '+' : '−') + Math.abs(m - r).toFixed(2) : ''); };
const hz = m => 440 * 2 ** ((m - 69) / 12);
const SPECIAL = new Set(['SP', 'AP']);
const LAB_W = 96;

const S = {
  songs: [], open: new Set(), cur: null, // cur = {song, stem}
  info: null, src: 'json', L: null, dur: 0, // L: layers built from the chosen source
  pps: 200, sel: null, hov: null, now: {},
  f0: null, f0For: null,
};

/* ============================================================ data loading */
async function api(path) {
  const r = await fetch(path);
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { throw new Error(`${r.status} ${t.slice(0, 200)}`); }
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}

async function init() {
  try {
    const c = await api('/api/config');
    $('#rootInfo').textContent = 'DATASET_ROOT = ' + c.dataset_root;
    $('#rootInfo').title = `DATASET_ROOT = ${c.dataset_root}\nPROJECT_ROOT = ${c.project_root}`;
  } catch (e) { $('#rootInfo').textContent = '无法连接服务：' + e.message; }
  await loadSongs();
  window.addEventListener('hashchange', fromHash);
  fromHash();
}

/* ---- song list: one page of song IDs at a time; a song's slices are fetched when it is opened */
const PAGE = 200;
S.page = { ids: [], total: 0, matched: 0, q: '' };
S.songCache = {};      // id -> {id, slices, other_files}
S.songLoading = {};
async function loadSongs(refresh, append) {
  const q = $('#search').value.trim();
  const off = append ? S.page.ids.length : 0;
  const j = await api(`/api/songs?offset=${off}&limit=${PAGE}&q=${encodeURIComponent(q)}${refresh ? '&refresh=1' : ''}`);
  if (refresh) S.songCache = {};
  S.page = { ids: append ? S.page.ids.concat(j.songs) : j.songs, total: j.total, matched: j.matched, q };
  renderSongs(); markCurrent();
}
function loadSong(id, force) {
  if (!force && S.songCache[id]) return Promise.resolve(S.songCache[id]);
  if (!force && S.songLoading[id]) return S.songLoading[id];
  const p = api(`/api/song?id=${encodeURIComponent(id)}`)
    .catch(e => ({ id, slices: [], other_files: [], error: e.message }))
    .then(j => { S.songCache[id] = j; delete S.songLoading[id]; return j; });
  S.songLoading[id] = p;
  return p;
}

function fromHash() {
  const m = location.hash.match(/^#\/(.+)\/([^/]+)$/);
  if (m) {
    const song = decodeURIComponent(m[1]), stem = decodeURIComponent(m[2]);
    if (!S.cur || S.cur.song !== song || S.cur.stem !== stem) openSlice(song, stem);
  } else if (!S.cur && S.page.ids.length) {
    api('/api/step?song=&stem=&d=1').then(j => { if (j.to) go(j.to.song, j.to.stem); });
  }
}
const go = (song, stem) => { location.hash = '#/' + encodeURIComponent(song) + '/' + encodeURIComponent(stem); };

const SUM_FLAG = {
  missing: ['不在汇总', 'annotations.json 里确认没有 wav_fn 指向这条切片'],
  ambiguous: ['汇总重复', 'annotations.json 里有多条 wav_fn 指向这条切片'],
};
function sliceRow(id, sl) {
  const on = S.cur && S.cur.song === id && S.cur.stem === sl.stem;
  const fl = [!sl.audio && ['无音频'], !sl.json && ['无JSON'], !sl.textgrid && ['无TG'], SUM_FLAG[sl.summary]].filter(Boolean);
  return `<div class="slice${on ? ' on' : ''}" data-song="${esc(id)}" data-stem="${esc(sl.stem)}">${esc(sl.stem)}<span class="flags">${fl.map(([f, t]) => `<span class="flag"${t ? ` title="${esc(t)}"` : ''}>${f}</span>`).join('')}</span></div>`;
}
function songBody(id) {
  const s = S.songCache[id];
  if (!s) { loadSong(id).then(() => { rerenderSong(id); markCurrent(); }); return '<div class="slice muted">加载中…</div>'; }
  if (s.error) return `<div class="slice muted">读取失败：${esc(s.error)}</div>`;
  return (s.slices.map(sl => sliceRow(id, sl)).join('') || '<div class="slice muted">没有切片</div>') +
    (s.other_files.length ? `<div class="other muted small" title="同目录下不是切片的文件，没有列为切片">另有 ${s.other_files.map(esc).join('、')}</div>` : '');
}
function songHtml(id) {
  const open = S.open.has(id);
  const n = S.songCache[id] ? S.songCache[id].slices.length : '';
  return `<div class="song" data-id="${esc(id)}"><div class="sname" data-song="${esc(id)}"><span class="caret">${open ? '▾' : '▸'}</span>${esc(id)}<span class="n">${n}</span></div>${open ? songBody(id) : ''}</div>`;
}
function renderSongs() {
  const { ids, total, matched, q } = S.page;
  let html = ids.map(songHtml).join('');
  if (ids.length < matched) html += `<div style="padding:8px 12px"><button class="btn" id="btnMore">再加载 ${Math.min(PAGE, matched - ids.length)} 首（已显示 ${ids.length} / ${matched}）</button></div>`;
  $('#songList').innerHTML = html || '<div class="muted small" style="padding:12px">没有匹配的歌曲</div>';
  $('#songStats').textContent = `${total} 个歌曲目录` + (q ? ` · 匹配 ${matched}` : '');
  $('#btnMore')?.addEventListener('click', () => loadSongs(false, true));
}
function rerenderSong(id) {
  const el = document.querySelector(`.song[data-id="${CSS.escape(id)}"]`);
  if (el) el.outerHTML = songHtml(id);
}
function markCurrent() {
  $$('.slice.on').forEach(e => e.classList.remove('on'));
  if (!S.cur) return;
  const el = document.querySelector(`.slice[data-song="${CSS.escape(S.cur.song)}"][data-stem="${CSS.escape(S.cur.stem)}"]`);
  if (el) { el.classList.add('on'); el.scrollIntoView({ block: 'nearest' }); }
}
async function stepSlice(d) {
  if (!S.cur) return;
  const j = await api(`/api/step?song=${encodeURIComponent(S.cur.song)}&stem=${encodeURIComponent(S.cur.stem)}&d=${d}`);
  if (j.to) go(j.to.song, j.to.stem);
}

let loadSeq = 0;
async function openSlice(song, stem) {
  const seq = ++loadSeq;
  P.stop(); P.unload();
  S.cur = { song, stem }; S.sel = null; S.f0 = null; S.info = null;
  if (!S.open.has(song)) { S.open.add(song); rerenderSong(song); }
  markCurrent();
  $('#empty').hidden = true; $('#viewer').hidden = false;
  $('#sliceTitle').textContent = `${song} / ${stem}`;
  $('#notices').innerHTML = '<div class="notice info">读取中…</div>';
  let info;
  try { info = await api(`/api/slice?song=${encodeURIComponent(song)}&stem=${encodeURIComponent(stem)}`); }
  catch (e) { if (seq === loadSeq) $('#notices').innerHTML = `<div class="notice err">读取失败：${esc(e.message)}</div>`; return; }
  if (seq !== loadSeq) return;
  S.info = info;
  setSummary(info.summary);
  build(); fit(); renderAll();
  if (info.summary.pending) pollSummary(seq);
  if (info.files.audio) {
    try { await P.load('/data/' + info.files.audio.split('/').map(encodeURIComponent).join('/')); }
    catch (e) { if (seq === loadSeq) addNotice('err', '音频加载失败：' + e.message); return; }
    if (seq !== loadSeq) return;
    build(); renderAll();
    if ($('#chkF0').checked) computeF0();
  }
}
// summary status: matched / missing / ambiguous / unverifiable. Only "matched" offers the entry as a source;
// otherwise the slice's own JSON is used.
function setSummary(sm) {
  const info = S.info;
  info.summary = sm;
  const entry = sm.state === 'matched' ? sm.entry : null;
  if (S.src !== 'summary' || !entry) S.src = 'json';
  if (!info.json && entry) S.src = 'summary';
  $('#srcWrap').hidden = !(info.json && entry);
  $('#srcSel').value = S.src;
}
async function pollSummary(seq) {
  while (seq === loadSeq) {
    await new Promise(r => setTimeout(r, 1500));
    if (seq !== loadSeq) return;
    let j;
    try { j = await api(`/api/slice?song=${encodeURIComponent(S.cur.song)}&stem=${encodeURIComponent(S.cur.stem)}&only=summary`); } catch { continue; }
    if (seq !== loadSeq) return;
    const wasSrc = S.src;
    setSummary(j.summary);
    if (S.src !== wasSrc) { build(); renderAll(); } else renderHead();
    if (!j.summary.pending) {
      for (const id of Object.keys(S.songCache)) loadSong(id, true).then(() => { if (S.open.has(id)) { rerenderSong(id); markCurrent(); } });
      return;
    }
  }
}
function addNotice(cls, html) { $('#notices').insertAdjacentHTML('beforeend', `<div class="notice ${cls}">${html}</div>`); }

/* ============================================================ layers */
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : NaN; }
function arr(o, k) { return Array.isArray(o?.[k]) ? o[k] : null; }

function build() {
  const info = S.info, d = S.src === 'summary' ? info.summary.entry : info.json;
  const L = { word: [], ph: [], pitch: [], note: [], tg: [], warn: [], sums: {} };
  if (d && typeof d === 'object') {
    const W = arr(d, 'word') || [], WD = arr(d, 'word_dur') || [];
    const seq = (labels, durs, owners, key, ownerKey) => {
      if (labels.length !== durs.length) L.warn.push(`${key}（${labels.length} 个）与 ${key}_dur（${durs.length} 个）数量不同，按较短的一方画时间轴`);
      if (owners && owners.length !== labels.length) L.warn.push(`${ownerKey}（${owners.length} 个）与 ${key}（${labels.length} 个）数量不同`);
      const out = []; let t = 0;
      for (let i = 0; i < Math.min(labels.length, durs.length); i++) {
        const dd = num(durs[i]);
        const it = { i, label: labels[i], start: t, dur: dd, end: t + (Number.isFinite(dd) ? dd : 0) };
        if (owners) {
          it.owner = owners[i];
          const o = Number.isInteger(owners[i]) ? owners[i] : NaN;
          it.ownerOk = o >= 0 && o < W.length;
        }
        out.push(it); t = it.end;
      }
      L.sums[key] = t;
      return out;
    };
    L.word = seq(W, WD, null, 'word');
    for (const w of L.word) w.special = SPECIAL.has(w.label);
    const PH = arr(d, 'ph'), PHD = arr(d, 'ph_dur'), P2W = arr(d, 'ph2word');
    if (PH && PHD) L.ph = seq(PH, PHD, P2W || [], 'ph', 'ph2word'); else if (PH || PHD) L.warn.push('ph / ph_dur 不全，未画音素层');
    const PI = arr(d, 'pitch'), PD = arr(d, 'pitch_dur'), PW = arr(d, 'pitch2word'), NT = arr(d, 'note');
    if (PI && PD) {
      L.pitch = seq(PI, PD, PW || [], 'pitch', 'pitch2word');
      if (NT && NT.length !== PI.length) L.warn.push(`note（${NT.length} 个）与 pitch（${PI.length} 个）数量不同`);
      for (const p of L.pitch) { p.raw = p.label; p.m = num(p.label); p.noteLab = NT ? NT[p.i] : undefined; }
    } else if (PI || PD) L.warn.push('pitch / pitch_dur 不全，未画音符层');
    for (const k of ['ph', 'pitch']) {
      const bad = L[k].filter(x => 'owner' in x && x.owner !== undefined && !x.ownerOk);
      if (bad.length) L.warn.push(`${k === 'ph' ? 'ph2word' : 'pitch2word'} 有 ${bad.length} 个索引超出 word 范围（#${bad.slice(0, 5).map(x => x.i).join(', #')}${bad.length > 5 ? '…' : ''}）`);
    }
    // ownership lists (from the index arrays, not from time)
    for (const w of L.word) { w.phs = []; w.pitches = []; }
    for (const p of L.ph) if (p.ownerOk) L.word[p.owner]?.phs.push(p.i);
    for (const p of L.pitch) if (p.ownerOk) L.word[p.owner]?.pitches.push(p.i);
  }
  const tg = info.textgrid;
  if (tg) for (const t of tg.tiers) {
    const items = t.intervals
      ? t.intervals.map((iv, i) => ({ i, label: iv.text, start: iv.xmin, end: iv.xmax, dur: iv.xmax - iv.xmin }))
      : t.points.map((pt, i) => ({ i, label: pt.mark, start: pt.time, end: pt.time, dur: 0, point: true }));
    L.tg.push({ name: t.name, cls: t.class, xmax: t.xmax, items });
  }
  S.L = L;
  S.dur = Math.max(P.duration || 0, L.sums.word || 0, L.sums.ph || 0, L.sums.pitch || 0, tg ? tg.xmax : 0, 0.5);
  S.layers = ['word', 'ph', 'pitch', ...L.tg.map((_, k) => 'tg' + k)];
}
const items = l => l.startsWith('tg') ? S.L.tg[+l.slice(2)].items : S.L[l];
const layerName = l => ({ word: '字', ph: '音素', pitch: '音符' }[l] || 'TextGrid · ' + S.L.tg[+l.slice(2)].name);
const wordOf = it => (it && it.ownerOk ? S.L.word[it.owner] : null);
const hueOf = wi => (wi * 47 + 18) % 360;
function blkClass(w) { return !w ? '' : w.label === 'SP' ? ' sp' : w.label === 'AP' ? ' ap' : ''; }

/* ============================================================ rendering */
function renderAll() { renderHead(); renderTimeline(); renderTable(); renderInspector(); updateNow(true); }

function renderHead() {
  const info = S.info, L = S.L, f = info.files;
  $('#sliceFiles').innerHTML = [['音频', f.audio], ['JSON', f.json], ['TextGrid', f.textgrid]]
    .map(([k, v]) => `<span class="chip${v ? '' : ' miss'}" title="${esc(v || '没有这个文件')}">${k}${v ? ' · ' + esc(v.split('.').pop()) : ' 缺失'}</span>`).join('') +
    summaryChip(info.summary);
  const d = S.src === 'summary' ? info.summary.entry : info.json;
  const ad = P.duration;
  const delta = v => (ad && Number.isFinite(v) ? ` <span class="d">(${v - ad >= 0 ? '+' : '−'}${Math.abs(v - ad).toFixed(3)})</span>` : '');
  const parts = [`item_name <b>${esc(d?.item_name ?? '—')}</b>`, `音频 <b>${ad ? fmt(ad) + ' s' : '—'}</b>${P.sr ? ` <span class="d">${P.sr} Hz</span>` : ''}`];
  if (L.word.length) parts.push(`word_dur 合计 <b>${fmt(L.sums.word)}</b>${delta(L.sums.word)}`);
  if (L.ph.length) parts.push(`ph_dur 合计 <b>${fmt(L.sums.ph)}</b>${delta(L.sums.ph)}`);
  if (L.pitch.length) parts.push(`pitch_dur 合计 <b>${fmt(L.sums.pitch)}</b>${delta(L.sums.pitch)}`);
  if (info.textgrid) parts.push(`TextGrid xmax <b>${fmt(info.textgrid.xmax)}</b>${delta(info.textgrid.xmax)}`);
  parts.push(`<span class="d">${L.word.length} 字 · ${L.ph.length} 音素 · ${L.pitch.length} 音符</span>`);
  $('#durRow').innerHTML = parts.map(p => `<span>${p}</span>`).join('');
  $('#durRow').title = '括号内是与音频时长之差';
  let n = '';
  if (info.json_error) n += `<div class="notice err">切片 JSON 读取失败：${esc(info.json_error)}</div>`;
  if (info.textgrid_error) n += `<div class="notice err">TextGrid 解析失败：${esc(info.textgrid_error)}</div>`;
  const sm = info.summary;
  if (sm.state !== 'matched') n += `<div class="notice ${sm.state === 'missing' ? 'info' : ''}">${esc(SUM_TEXT[sm.state])}：${esc(sm.reason)}。${info.json ? '下面显示切片自己的 JSON。' : ''}</div>`;
  if (!d) n += `<div class="notice">这条切片没有可显示的标注 JSON。</div>`;
  if (info.json && sm.state === 'matched') {
    const keys = ['word', 'word_dur', 'ph', 'ph_dur', 'ph2word', 'pitch', 'pitch_dur', 'pitch2word', 'note'];
    const diff = keys.filter(k => JSON.stringify(info.json[k]) !== JSON.stringify(sm.entry[k]));
    if (diff.length) n += `<div class="notice">annotations.json 中这条的 ${diff.map(k => `<code>${k}</code>`).join('、')} 与切片 JSON 不同；可在右上角切换标注来源。当前显示：${S.src === 'json' ? '切片 JSON' : 'annotations.json'}。</div>`;
  }
  for (const w of L.warn) n += `<div class="notice">${esc(w)}</div>`;
  if (!info.files.audio) n += '<div class="notice">没有找到同名音频文件。</div>';
  $('#notices').innerHTML = n;
}

const SUM_TEXT = { matched: 'annotations.json 已匹配', missing: '不在 annotations.json', ambiguous: 'annotations.json 无法匹配', unverifiable: 'annotations.json 无法核验' };
function summaryChip(sm) {
  return `<span class="chip${sm.state === 'matched' ? '' : ' miss'}" title="${esc(sm.reason)}">${SUM_TEXT[sm.state]}${sm.state === 'matched' ? ' ✓' : ''}</span>`;
}

function pitchRange() {
  const ms = S.L.pitch.map(p => p.m).filter(m => Number.isFinite(m) && m > 0);
  let lo = ms.length ? Math.floor(Math.min(...ms)) - 2 : 57, hi = ms.length ? Math.ceil(Math.max(...ms)) + 2 : 72;
  if (hi - lo < 12) { const c = (hi + lo) / 2; lo = Math.floor(c - 6); hi = Math.ceil(c + 6); }
  const rowH = 14, zeroGap = 8;
  const hasZero = S.L.pitch.some(p => !(Number.isFinite(p.m) && p.m > 0));
  return { lo, hi, rowH, H: (hi - lo + 1) * rowH + (hasZero ? zeroGap + rowH + 4 : 4), zeroY: (hi - lo + 1) * rowH + zeroGap, hasZero };
}
const yOf = (m, R) => (R.hi - m) * R.rowH;

function renderTimeline() {
  const L = S.L, pps = S.pps, W = Math.ceil(S.dur * pps) + 40, x = t => (t * pps).toFixed(1);
  const lane = (cls, h, lab, sub, inner, extraLab = '') =>
    `<div class="lane ${cls}" style="height:${h}px"><div class="lab"><span class="t">${lab}</span>${sub ? `<span class="sub">${sub}</span>` : ''}${extraLab}</div><div class="trk" style="width:${W}px">${inner}</div></div>`;
  const beyond = end => (Number.isFinite(end) && end < S.dur - 1e-6 ? `<div class="beyond" style="left:${x(end)}px;right:0"></div><div class="endmark" style="left:${x(end)}px"></div>` : '');
  const audioEnd = P.duration ? beyond(P.duration) : '';
  // ruler
  const step = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10].find(s => s * pps >= 9) || 10;
  const major = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60].find(s => s * pps >= 70) || 60;
  let ticks = '';
  for (let k = 0; k * step <= S.dur + 1e-9; k++) {
    const t = k * step, mj = Math.abs(t / major - Math.round(t / major)) < 1e-6;
    ticks += `<div class="tick${mj ? ' major' : ''}" style="left:${x(t)}px">${mj ? `<span>${+t.toFixed(3)}s</span>` : ''}</div>`;
  }
  let h = lane('ruler', 26, '时间 (s)', '', ticks + audioEnd);
  h += lane('wave', 84, '波形', P.duration ? '音频' : (S.info.files.audio ? '加载中…' : '无音频'), '<canvas id="wave"></canvas>' + audioEnd);
  const blocks = (l, list, fn) => list.map(it => {
    const w = Math.max(1, (Number.isFinite(it.dur) ? it.dur : 0) * pps);
    const o = fn(it);
    return `<div class="blk${o.cls || ''}" data-l="${l}" data-i="${it.i}" style="left:${x(it.start)}px;width:${w.toFixed(1)}px;${o.style || ''}">${o.html ?? esc(it.label)}</div>`;
  }).join('');
  if (L.word.length) h += lane('word', 38, '字', 'word', blocks('word', L.word, w => ({ cls: blkClass(w), style: `--h:${hueOf(w.i)}` })) + beyond(L.sums.word));
  if (L.ph.length) h += lane('ph', 30, '音素', 'ph', blocks('ph', L.ph, p => { const w = wordOf(p); return { cls: blkClass(w), style: `--h:${hueOf(p.ownerOk ? p.owner : 0)}` }; }) + beyond(L.sums.ph));
  if (L.pitch.length) {
    const R = pitchRange();
    let bg = '', labs = '';
    for (let m = R.lo; m <= R.hi; m++) {
      const c = m % 12 === 0;
      bg += `<div class="row${c ? ' c' : ''}" style="top:${yOf(m, R) + R.rowH / 2}px"></div>`;
      if (m % 12 === 0 || m % 12 === 7 || m === R.lo || m === R.hi) labs += `<span class="pl" style="top:${yOf(m, R) + R.rowH / 2}px">${pname(m)}</span>`;
    }
    if (R.hasZero) { bg += `<div class="zerobg" style="top:${R.zeroY - 3}px;height:${R.rowH + 6}px"></div>`; labs += `<span class="pl" style="top:${R.zeroY + R.rowH / 2}px" title="音高为 0 或不是数字">0</span>`; }
    const pb = blocks('pitch', L.pitch, p => {
      const w = wordOf(p), ok = Number.isFinite(p.m) && p.m > 0;
      const top = ok ? yOf(p.m, R) : R.zeroY;
      const name = ok ? pname(p.m) : String(p.raw);
      return {
        cls: blkClass(w) + (ok ? '' : ' zero'), style: `--h:${hueOf(p.ownerOk ? p.owner : 0)};top:${top}px;height:${R.rowH}px;`,
        html: `<b>${esc(name)}</b><span>${ok ? esc(p.raw) : ''}</span><span class="own">→${esc(w ? w.label : '?')}</span>`,
      };
    });
    h += lane('pitch', R.H, '音符', 'pitch', bg + pb + '<svg class="f0" id="f0svg"></svg>' + beyond(L.sums.pitch), labs);
    S.R = R;
    if (L.pitch.some(p => p.noteLab !== undefined)) {
      h += lane('note', 30, '时值', 'note', blocks('pitch', L.pitch, p => ({
        cls: blkClass(wordOf(p)), style: `--h:${hueOf(p.ownerOk ? p.owner : 0)}`,
        html: esc(String(p.noteLab ?? '').replace(/^<NOTE_|>$/g, '').replace('DOT_', '附点')),
      })).replace(/data-l="pitch"/g, 'data-l="pitch" data-note="1"'));
    }
  }
  L.tg.forEach((t, k) => {
    h += lane('tg', 30, esc(t.name), 'TextGrid', blocks('tg' + k, t.items, it => ({ cls: ' tg' + (SPECIAL.has(it.label) ? ' sp' : ''), style: it.point ? 'width:2px;padding:0' : '' })) + beyond(t.xmax));
  });
  h += '<div id="selband" hidden></div><div id="playhead"></div>';
  $('#content').innerHTML = h;
  $('#content').style.width = (LAB_W + W) + 'px';
  drawWave(); drawF0(); drawSel(); placePlayhead();
}

function drawWave() {
  const cv = $('#wave'); if (!cv) return;
  const sc = $('#scroller'), trk = cv.parentElement, dpr = devicePixelRatio || 1;
  const vw = Math.max(10, sc.clientWidth - LAB_W), H = trk.clientHeight;
  const left = sc.scrollLeft;
  cv.style.left = left + 'px'; cv.style.width = vw + 'px'; cv.style.height = H + 'px';
  cv.width = Math.round(vw * dpr); cv.height = Math.round(H * dpr);
  const g = cv.getContext('2d'); g.scale(dpr, dpr);
  const data = P.chan; if (!data) return;
  const sr = P.buf.sampleRate, spp = sr / S.pps, mid = H / 2;
  g.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--line-2');
  g.beginPath(); g.moveTo(0, mid + .5); g.lineTo(vw, mid + .5); g.stroke();
  g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--wave');
  let peak = 0; for (let i = 0; i < data.length; i += 7) peak = Math.max(peak, Math.abs(data[i]));
  const gain = peak > 0 ? Math.min(8, 0.95 / peak) : 1;
  const stride = Math.max(1, Math.floor(spp / 400));
  for (let px = 0; px < vw; px++) {
    const a = Math.floor((left + px) * spp), b = Math.min(data.length, Math.floor((left + px + 1) * spp));
    if (a >= data.length) break;
    let mn = 1, mx = -1;
    for (let i = a; i < Math.max(b, a + 1); i += stride) { const v = data[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
    const y0 = mid - mx * gain * mid, y1 = mid - mn * gain * mid;
    g.fillRect(px, y0, 1, Math.max(1, y1 - y0));
  }
}

function drawF0() {
  const svg = $('#f0svg'); if (!svg) return;
  if (!S.f0 || !$('#chkF0').checked) { svg.innerHTML = ''; return; }
  const R = S.R, { hop, vals } = S.f0;
  svg.setAttribute('width', Math.ceil(S.dur * S.pps) + 40); svg.setAttribute('height', R.H);
  let d = '', pen = false;
  for (let i = 0; i < vals.length; i++) {
    const m = vals[i];
    if (m == null || m < R.lo - 1 || m > R.hi + 1) { pen = false; continue; }
    d += (pen ? 'L' : 'M') + (i * hop * S.pps).toFixed(1) + ' ' + (yOf(m, R) + R.rowH / 2).toFixed(1);
    pen = true;
  }
  svg.innerHTML = `<path d="${d}"/>`;
}

function renderTable() {
  const L = S.L;
  if (!L.word.length) { $('#tableWrap').innerHTML = '<div class="muted" style="padding:14px">没有字级标注。</div>'; return; }
  const chipPh = p => `<span class="tchip${blkClass(wordOf(p))}" style="--h:${hueOf(p.ownerOk ? p.owner : 0)}" data-l="ph" data-i="${p.i}" title="#${p.i} ${fmt(p.start)}–${fmt(p.end)}">${esc(p.label)} <span class="m">${fmt(p.dur)}</span></span>`;
  const chipP = p => {
    const ok = Number.isFinite(p.m) && p.m > 0;
    return `<span class="tchip${blkClass(wordOf(p))}" style="--h:${hueOf(p.ownerOk ? p.owner : 0)}" data-l="pitch" data-i="${p.i}" title="#${p.i} ${fmt(p.start)}–${fmt(p.end)}">${ok ? pname(p.m) + ' ' : ''}<b>${esc(p.raw)}</b> <span class="m">${esc(p.noteLab ?? '')} ${fmt(p.dur)}s</span></span>`;
  };
  let h = '<table class="words"><thead><tr><th>#</th><th>字</th><th>开始</th><th>结束</th><th>时长</th><th>音素（ph2word）</th><th>音符：音高 · note · 时长（pitch2word）</th></tr></thead><tbody>';
  for (const w of L.word) {
    h += `<tr data-w="${w.i}"><td class="num" data-l="word" data-i="${w.i}">${w.i}</td><td class="w" data-l="word" data-i="${w.i}">${esc(w.label)}</td>` +
      `<td class="num" data-l="word" data-i="${w.i}">${fmt(w.start)}</td><td class="num" data-l="word" data-i="${w.i}">${fmt(w.end)}</td><td class="num" data-l="word" data-i="${w.i}">${fmt(w.dur)}</td>` +
      `<td>${w.phs.map(i => chipPh(L.ph[i])).join('')}</td><td>${w.pitches.map(i => chipP(L.pitch[i])).join('')}</td></tr>`;
  }
  const orphPh = L.ph.filter(p => !p.ownerOk), orphP = L.pitch.filter(p => !p.ownerOk);
  if (orphPh.length || orphP.length) h += `<tr class="ws-row"><td></td><td colspan="4">索引无效 / 无归属</td><td>${orphPh.map(chipPh).join('')}</td><td>${orphP.map(chipP).join('')}</td></tr>`;
  $('#tableWrap').innerHTML = h + '</tbody></table>';
}

function itemDesc(l, it) {
  const rows = [['层', layerName(l)], ['序号', '#' + it.i], ['标签', `<b>${esc(it.label)}</b>`],
    ['开始', fmt(it.start) + ' s'], ['结束', fmt(it.end) + ' s'], ['时长', fmt(it.dur) + ' s']];
  if (l === 'pitch') {
    const ok = Number.isFinite(it.m) && it.m > 0;
    rows.splice(2, 1, ['pitch 原值', `<b>${esc(JSON.stringify(it.raw))}</b>`], ['音名', ok ? `${pname(it.m)} · ${hz(it.m).toFixed(1)} Hz` : '—（原值为 0 或非数值）'], ['note', esc(it.noteLab ?? '—')]);
  }
  if (l === 'ph' || l === 'pitch') {
    const w = wordOf(it);
    rows.push([l === 'ph' ? 'ph2word' : 'pitch2word', w ? `${it.owner} → <b>${esc(w.label)}</b>（${fmt(w.start)}–${fmt(w.end)}）` : `${esc(JSON.stringify(it.owner))}（无效索引）`]);
  }
  return rows;
}

function renderInspector() {
  const el = $('#inspector');
  $('#btnPlaySel').disabled = !S.sel;
  if (!S.sel) {
    el.innerHTML = `<h4>未选中</h4><div class="muted small">单击时间轴上的字、音素、音符或 TextGrid 区间，选中并试听那一段；也可以点下方表格。<br><br>颜色和“→字”表示 <code>ph2word</code> / <code>pitch2word</code> 的归属；斜纹是超出该层合计时长的部分。</div>`;
    return;
  }
  const { l, i } = S.sel, it = items(l)[i];
  const kv = rows => `<div class="kv">${rows.map(([k, v]) => `<div>${k}</div><div>${v}</div>`).join('')}</div>`;
  let h = `<h4>${esc(layerName(l))} #${i}：${esc(it.label)}</h4>` + kv(itemDesc(l, it));
  if (l === 'word') {
    const ph = it.phs.map(k => S.L.ph[k]), pt = it.pitches.map(k => S.L.pitch[k]);
    h += `<div class="sec"><h4>归属这个字的音素（${ph.length}）</h4>${ph.map(p => `<span class="tchip${blkClass(it)}" style="--h:${hueOf(it.i)}" data-l="ph" data-i="${p.i}">${esc(p.label)} <span class="m">${fmt(p.start)}–${fmt(p.end)}</span></span>`).join('') || '<span class="muted">无</span>'}</div>`;
    h += `<div class="sec"><h4>归属这个字的音符（${pt.length}）</h4>${pt.map(p => `<span class="tchip${blkClass(it)}" style="--h:${hueOf(it.i)}" data-l="pitch" data-i="${p.i}"><b>${esc(p.raw)}</b>${Number.isFinite(p.m) && p.m > 0 ? ' ' + pname(p.m) : ''} <span class="m">${esc(p.noteLab ?? '')} ${fmt(p.start)}–${fmt(p.end)}</span></span>`).join('') || '<span class="muted">无</span>'}</div>`;
  }
  // overlapping items in the other layers, by time
  const ov = [];
  for (const k of S.layers) {
    if (k === l) continue;
    const hit = items(k).filter(x => x.end > it.start + 1e-6 && x.start < it.end - 1e-6 || (it.dur === 0 && x.start <= it.start && x.end >= it.start));
    if (hit.length) ov.push(`<div class="small"><span class="muted">${esc(layerName(k))}：</span>${hit.slice(0, 8).map(x => `<span class="tchip tg" style="--h:200" data-l="${k}" data-i="${x.i}" title="${fmt(x.start)}–${fmt(x.end)}">${esc(k === 'pitch' ? x.raw : x.label)} <span class="m">${fmt(x.start, 3)}–${fmt(x.end, 3)}</span></span>`).join('')}${hit.length > 8 ? '…' : ''}</div>`);
  }
  if (ov.length) h += `<div class="sec"><h4>同一时间段的其他层</h4>${ov.join('')}</div>`;
  el.innerHTML = h;
}

function drawSel() {
  $$('.sel,.rel').forEach(e => e.classList.remove('sel', 'rel'));
  const band = $('#selband');
  if (!S.sel) { if (band) band.hidden = true; return; }
  const { l, i } = S.sel, it = items(l)[i];
  $$(`[data-l="${l}"][data-i="${i}"]`).forEach(e => e.classList.add('sel'));
  let w = l === 'word' ? it : (l === 'ph' || l === 'pitch') ? wordOf(it) : null;
  if (w) {
    if (l !== 'word') $$(`[data-l="word"][data-i="${w.i}"]`).forEach(e => e.classList.add('rel'));
    for (const k of w.phs) if (!(l === 'ph' && k === i)) $$(`.blk[data-l="ph"][data-i="${k}"]`).forEach(e => e.classList.add('rel'));
    for (const k of w.pitches) if (!(l === 'pitch' && k === i)) $$(`.blk[data-l="pitch"][data-i="${k}"]`).forEach(e => e.classList.add('rel'));
    $$(`#tableWrap tr[data-w="${w.i}"]`).forEach(e => e.classList.add('sel'));
  }
  if (band) {
    band.hidden = false;
    band.style.left = (LAB_W + it.start * S.pps) + 'px';
    band.style.width = Math.max(2, it.dur * S.pps) + 'px';
  }
}
function $$(s) { return [...document.querySelectorAll(s)]; }

/* ============================================================ selection & playback control */
function select(l, i, play = true) {
  const list = items(l); if (!list[i]) return;
  S.sel = { l, i };
  drawSel(); renderInspector();
  const it = list[i];
  if (play) playSel(); else P.seek(it.start);
  revealTime(it.start, it.end);
}
function playSel() {
  if (!S.sel) return;
  const it = items(S.sel.l)[S.sel.i];
  if (it.end - it.start < 0.005) { P.seek(it.start); return; }
  P.play(it.start, it.end, $('#chkLoop').checked);
}
function revealTime(a, b = a) {
  const sc = $('#scroller'), vw = sc.clientWidth - LAB_W, xa = a * S.pps, xb = b * S.pps;
  if (xa < sc.scrollLeft + 10) sc.scrollLeft = Math.max(0, xa - 40);
  else if (xb > sc.scrollLeft + vw - 10) sc.scrollLeft = Math.min(xa - 40, xb - vw + 60);
}
function moveSel(d) {
  if (!S.sel) { const t = P.pos(); const k = S.L.word.findIndex(w => t < w.end); return select('word', k < 0 ? 0 : k); }
  const n = S.sel.i + d, list = items(S.sel.l);
  if (n >= 0 && n < list.length) select(S.sel.l, n);
}
function switchLayer(d) {
  const ls = S.layers.filter(l => items(l).length);
  if (!ls.length) return;
  if (!S.sel) return select(ls[0], 0, false);
  const cur = items(S.sel.l)[S.sel.i];
  const k = ls.indexOf(S.sel.l) + d; if (k < 0 || k >= ls.length) return;
  const l = ls[k], list = items(l);
  let j = -1;
  if (S.sel.l === 'word' && (l === 'ph' || l === 'pitch')) { const own = l === 'ph' ? cur.phs : cur.pitches; if (own.length) j = own[0]; }
  if ((S.sel.l === 'ph' || S.sel.l === 'pitch') && l === 'word' && cur.ownerOk) j = cur.owner;
  if (j < 0) { const t = cur.start + 1e-6; j = list.findIndex(x => x.start <= t && x.end > t); if (j < 0) j = list.findIndex(x => x.start >= t); }
  if (j >= 0) select(l, j, false);
}
function setZoom(pps, anchorT) {
  const sc = $('#scroller');
  const t = anchorT ?? (sc.scrollLeft + (sc.clientWidth - LAB_W) / 2) / S.pps;
  const off = t * S.pps - sc.scrollLeft;
  S.pps = Math.max(20, Math.min(4000, pps));
  renderTimeline();
  sc.scrollLeft = t * S.pps - off;
  drawWave();
}
function fit() {
  const sc = $('#scroller');
  S.pps = Math.max(20, Math.min(4000, (sc.clientWidth - LAB_W - 30) / S.dur));
}

/* ============================================================ "now" tracking */
function placePlayhead() {
  const ph = $('#playhead'); if (!ph) return;
  const t = P.pos();
  ph.style.left = (LAB_W + t * S.pps) + 'px';
  $('#tCur').textContent = fmt(t);
}
const idxAt = (list, t) => { let lo = 0, hi = list.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (list[m].start <= t) { r = m; lo = m + 1; } else hi = m - 1; } return r >= 0 && t < list[r].end ? r : -1; };
function updateNow(force) {
  if (!S.L) return;
  const t = P.pos();
  for (const l of S.layers) {
    const list = items(l); if (!list.length) continue;
    const i = P.playing ? idxAt(list, t) : -1;
    if (!force && S.now[l] === i) continue;
    $$(`.blk.now[data-l="${l}"]`).forEach(e => e.classList.remove('now'));
    if (i >= 0) $$(`.blk[data-l="${l}"][data-i="${i}"]`).forEach(e => e.classList.add('now'));
    if (l === 'word') {
      $$('#tableWrap tr.now').forEach(e => e.classList.remove('now'));
      if (i >= 0) { const r = $(`#tableWrap tr[data-w="${i}"]`); if (r) { r.classList.add('now'); if (P.playing && $('#chkFollow').checked) r.scrollIntoView({ block: 'nearest' }); } }
    }
    S.now[l] = i;
  }
}
function tick() {
  placePlayhead(); updateNow();
  if (P.playing && $('#chkFollow').checked) {
    const sc = $('#scroller'), x = P.pos() * S.pps, vw = sc.clientWidth - LAB_W;
    if (x > sc.scrollLeft + vw - 30 || x < sc.scrollLeft) sc.scrollLeft = x - 60;
  }
  $('#btnPlay').textContent = P.playing ? '❚❚ 暂停' : '▶ 播放';
  requestAnimationFrame(tick);
}

/* ============================================================ audio player
   rate 1: Web Audio buffer source, sample-accurate segment start/stop/loop on the decoded audio.
   rate < 1: <audio> with preservesPitch, segment end checked every frame. Both report time in slice seconds. */
const P = {
  ctx: null, buf: null, chan: null, el: null, url: null, sr: 0, duration: 0,
  playing: false, cursor: 0, rate: 1, src: null, t0: 0, from: 0, to: null, loop: false, gen: 0,
  async load(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const bytes = await r.arrayBuffer();
    this.url = URL.createObjectURL(new Blob([bytes], { type: r.headers.get('Content-Type') || 'audio/flac' }));
    this.el = new Audio(this.url); this.el.preload = 'auto';
    if ('preservesPitch' in this.el) this.el.preservesPitch = true; else this.el.mozPreservesPitch = true;
    this.ctx = this.ctx || new (window.AudioContext || window.webkitAudioContext)();
    try {
      this.buf = await this.ctx.decodeAudioData(bytes.slice(0));
      this.chan = this.buf.getChannelData(0);
      this.duration = this.buf.duration;
      this.sr = await sniffRate(bytes) || this.buf.sampleRate;
    } catch (e) {
      // browser could not decode for Web Audio: keep <audio> playback, no waveform
      await new Promise((ok, bad) => { this.el.onloadedmetadata = ok; this.el.onerror = () => bad(new Error('浏览器无法解码此音频')); });
      this.duration = this.el.duration;
      addNotice('info', '浏览器无法用 Web Audio 解码这段音频，已改用普通播放（无波形，起止精度约一帧）。');
    }
  },
  unload() {
    if (this.url) URL.revokeObjectURL(this.url);
    this.buf = this.chan = this.el = this.url = null; this.duration = 0; this.cursor = 0; this.sr = 0;
  },
  pos() {
    if (!this.playing) return this.cursor;
    if (this.src) {
      const lat = this.ctx.outputLatency || this.ctx.baseLatency || 0;
      let t = Math.max(0, this.ctx.currentTime - this.t0 - lat);
      if (this.loop && this.to != null) t %= (this.to - this.from);
      return this.from + t;
    }
    return this.el ? this.el.currentTime : this.cursor;
  },
  play(from = this.cursor, to = null, loop = false) {
    this.stop();
    if (!this.el && !this.buf) return;
    if (from >= this.duration - 1e-3) from = 0;
    if (to != null) to = Math.min(to, this.duration);
    this.from = from; this.to = to; this.loop = loop && to != null; this.cursor = from;
    const gen = ++this.gen;
    if (this.buf && this.rate === 1) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      const s = this.ctx.createBufferSource(); s.buffer = this.buf; s.connect(this.ctx.destination);
      if (this.loop) { s.loop = true; s.loopStart = from; s.loopEnd = to; s.start(0, from); }
      else s.start(0, from, to != null ? to - from : undefined);
      s.onended = () => { if (gen === this.gen) { this.playing = false; this.src = null; this.cursor = to ?? this.duration; } };
      this.src = s; this.t0 = this.ctx.currentTime; this.playing = true;
    } else {
      const el = this.el; el.playbackRate = this.rate; el.currentTime = from;
      this.playing = true;
      el.play().catch(() => { this.playing = false; });
      const watch = () => {
        if (gen !== this.gen || !this.playing) return;
        if (to != null && el.currentTime >= to) {
          if (this.loop) el.currentTime = from;
          else { el.pause(); this.playing = false; this.cursor = to; return; }
        }
        if (el.ended) { this.playing = false; this.cursor = this.duration; return; }
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
    }
  },
  stop() {
    const t = this.pos();
    this.gen++;
    if (this.src) { try { this.src.stop(); } catch { } this.src = null; }
    if (this.el && !this.el.paused) this.el.pause();
    if (this.playing) this.cursor = Math.min(t, this.duration);
    this.playing = false;
  },
  seek(t) {
    t = Math.max(0, Math.min(this.duration || S.dur, t));
    if (this.playing) this.play(t); else this.cursor = t;
  },
  toggle() { if (this.playing) this.stop(); else this.play(this.cursor); },
};

// FLAC / WAV header sample rate (decodeAudioData resamples to the context rate)
async function sniffRate(bytes) {
  const v = new DataView(bytes);
  try {
    if (v.getUint32(0) === 0x664c6143) return (v.getUint32(18) >>> 12);  // "fLaC" + STREAMINFO
    if (v.getUint32(0) === 0x52494646) return v.getUint32(24, true);    // "RIFF"
  } catch { }
  return 0;
}

/* ============================================================ F0 (YIN), for visual reference only */
async function computeF0() {
  if (!P.buf || S.f0For === P.buf) { drawF0(); return; }
  const buf = P.buf, key = buf;
  S.f0For = key;
  const sr = buf.sampleRate, src = buf.getChannelData(0), ds = Math.max(1, Math.round(sr / 16000)), fs = sr / ds, n = Math.floor(src.length / ds);
  const x = new Float32Array(n); for (let i = 0; i < n; i++) { let a = 0; for (let j = 0; j < ds; j++) a += src[i * ds + j]; x[i] = a / ds; }
  const W = Math.round(fs * 0.032), hop = Math.round(fs * 0.005), minL = Math.floor(fs / 1000), maxL = Math.ceil(fs / 60), d = new Float32Array(maxL + 2);
  let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(x[i]));
  const thr = (peak * 0.02) ** 2;
  const vals = new Array(Math.round(W / 2 / hop)).fill(null);
  for (let s = 0, k = 0; s + W + maxL + 1 < n; s += hop, k++) {
    if (k % 200 === 0) { await new Promise(r => setTimeout(r)); if (P.buf !== key) return; }
    let e = 0; for (let i = 0; i < W; i++) e += x[s + i] * x[s + i];
    if (e / W < thr) { vals.push(null); continue; }
    let run = 0; d[0] = 1;
    for (let L = 1; L <= maxL + 1; L++) { let sum = 0; for (let i = 0; i < W; i++) { const df = x[s + i] - x[s + i + L]; sum += df * df; } run += sum; d[L] = run ? sum * L / run : 1; }
    let L0 = -1; for (let L = minL; L < maxL; L++) { if (d[L] < 0.15) { while (L + 1 < maxL && d[L + 1] < d[L]) L++; L0 = L; break; } }
    if (L0 < 1) { vals.push(null); continue; }
    const a = d[L0 - 1], b = d[L0], c = d[L0 + 1], den = a - 2 * b + c, sh = den ? (a - c) / (2 * den) : 0, lag = L0 + Math.max(-1, Math.min(1, sh));
    vals.push(69 + 12 * Math.log2(fs / lag / 440));
  }
  if (P.buf !== key) return;
  S.f0 = { hop: hop / fs, vals };
  drawF0();
}

/* ============================================================ events */
function tipFor(el) {
  const l = el.dataset.l, i = +el.dataset.i, it = items(l)[i];
  if (!it) return '';
  return itemDesc(l, it).map(([k, v]) => `<div><span class="k">${k}</span> ${v}</div>`).join('');
}
document.addEventListener('mouseover', e => {
  const el = e.target.closest('[data-l][data-i]');
  const tip = $('#tip');
  if (!el || !S.L || !el.closest('#content')) { tip.hidden = true; return; }
  tip.innerHTML = tipFor(el); tip.hidden = false;
});
document.addEventListener('mousemove', e => {
  const tip = $('#tip'); if (tip.hidden) return;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = Math.min(innerWidth - w - 8, e.clientX + 14) + 'px';
  tip.style.top = (e.clientY + 18 + h > innerHeight ? e.clientY - h - 10 : e.clientY + 18) + 'px';
});
document.addEventListener('click', e => {
  const sl = e.target.closest('.slice[data-stem]');
  if (sl) { if (innerWidth < 900) document.body.classList.add('noside'); return go(sl.dataset.song, sl.dataset.stem); }
  const sn = e.target.closest('.sname');
  if (sn) { const id = sn.dataset.song; S.open.has(id) ? S.open.delete(id) : S.open.add(id); rerenderSong(id); markCurrent(); return; }
  const it = e.target.closest('[data-l][data-i]');
  if (it && S.L) { select(it.dataset.l, +it.dataset.i, !e.shiftKey); return; }
  const trk = e.target.closest('.lane.ruler .trk, .lane.wave .trk');
  if (trk) { const r = trk.getBoundingClientRect(); P.seek((e.clientX - r.left) / S.pps); placePlayhead(); }
});
let searchT; $('#search').addEventListener('input', () => { clearTimeout(searchT); searchT = setTimeout(() => loadSongs(), 250); });
$('#btnRescan').onclick = () => loadSongs(true);
$('#btnSide').onclick = () => { document.body.classList.toggle('noside'); setTimeout(drawWave); };
$('#btnPrevSlice').onclick = () => stepSlice(-1);
$('#btnNextSlice').onclick = () => stepSlice(1);
$('#btnPlay').onclick = () => P.toggle();
$('#btnPlaySel').onclick = playSel;
$('#chkLoop').onchange = () => { if (P.playing && P.to != null) playSel(); };
$('#rateSel').onchange = e => { const was = P.playing, t = P.pos(), to = P.to, lp = P.loop; P.stop(); P.rate = +e.target.value; if (was) P.play(to != null ? P.from : t, to, lp); };
$('#chkF0').onchange = e => { if (e.target.checked) computeF0(); else drawF0(); };
$('#btnZoomIn').onclick = () => setZoom(S.pps * 1.5);
$('#btnZoomOut').onclick = () => setZoom(S.pps / 1.5);
$('#btnFit').onclick = () => { fit(); renderTimeline(); $('#scroller').scrollLeft = 0; drawWave(); };
$('#srcSel').onchange = e => { S.src = e.target.value; S.sel = null; build(); renderAll(); };
$('#btnHelp').onclick = () => { $('#help').hidden = false; };
$('#btnHelpClose').onclick = () => { $('#help').hidden = true; };
$('#help').onclick = e => { if (e.target.id === 'help') $('#help').hidden = true; };
$('#scroller').addEventListener('scroll', () => drawWave(), { passive: true });
$('#scroller').addEventListener('wheel', e => {
  if (!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  const r = $('#scroller').getBoundingClientRect();
  const t = ($('#scroller').scrollLeft + e.clientX - r.left - LAB_W) / S.pps;
  setZoom(S.pps * (e.deltaY < 0 ? 1.25 : 0.8), t);
}, { passive: false });
window.addEventListener('resize', () => drawWave());
document.addEventListener('keydown', e => {
  if (e.target.matches('input[type=search], select') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!$('#help').hidden) { if (e.key === 'Escape' || e.key === '?') $('#help').hidden = true; return; }
  const k = e.key;
  if (k === '?') { $('#help').hidden = false; return; }
  if (k === '[') return stepSlice(-1);
  if (k === ']') return stepSlice(1);
  if (!S.L) return;
  if (k === ' ') { e.preventDefault(); P.toggle(); }
  else if (k === 'Enter') { e.preventDefault(); playSel(); }
  else if (k === 'ArrowLeft') { e.preventDefault(); moveSel(-1); }
  else if (k === 'ArrowRight') { e.preventDefault(); moveSel(1); }
  else if (k === 'ArrowUp') { e.preventDefault(); switchLayer(-1); }
  else if (k === 'ArrowDown') { e.preventDefault(); switchLayer(1); }
  else if (k === 'l' || k === 'L') { $('#chkLoop').checked = !$('#chkLoop').checked; $('#chkLoop').onchange(); }
  else if (k === '+' || k === '=') setZoom(S.pps * 1.5);
  else if (k === '-') setZoom(S.pps / 1.5);
  else if (k === '0') $('#btnFit').onclick();
  else if (k === 'Escape') { S.sel = null; drawSel(); renderInspector(); }
});
setInterval(() => { $('#tDur').textContent = fmt(P.duration || S.dur); }, 300);
if (innerWidth < 900) document.body.classList.add('noside');
requestAnimationFrame(tick);
init();
