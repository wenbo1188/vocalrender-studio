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
const editingLabels = location.pathname.replace(/\/$/, '') === '/label';
async function api(path) {
  if (editingLabels && path !== '/api/config') path = '/label' + path;
  const r = await fetch(path);
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { throw new Error(`${r.status} ${t.slice(0, 200)}`); }
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}

async function init() {
  try {
    const c = await api('/api/config');
    if (c.label_mode) configureEditor(c.label_mode);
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
S.songCache = Object.create(null);      // id -> {id, slices, other_files}
S.songLoading = Object.create(null);
async function loadSongs(refresh, append) {
  const q = $('#search').value.trim();
  const off = append ? S.page.ids.length : 0;
  const j = await api(`/api/songs?offset=${off}&limit=${PAGE}&q=${encodeURIComponent(q)}${refresh ? '&refresh=1' : ''}`);
  if (refresh) S.songCache = Object.create(null);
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

const FLAG = {
  noaudio: ['无音频', 'bad', '没有同名音频文件'],
  nojson: ['无JSON', 'bad', '没有同名标注 JSON'],
  notg: ['无TG', 'warn', '没有同名 TextGrid'],
  missing: ['不在汇总', 'mute', 'annotations.json 里确认没有 wav_fn 指向这条切片'],
  ambiguous: ['汇总重复', 'warn', 'annotations.json 里有多条 wav_fn 指向这条切片'],
};
const ICON = {
  chev: '<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>',
  wave: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h1.5M5 5v6M8 3v10M11 5.5v5M14 8h-.5"/></svg>',
  file: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.8h5.2L12.5 5v9.2H4z"/><path d="M9 1.8V5.3h3.5"/></svg>',
};
function sliceRow(id, sl) {
  const on = S.cur && S.cur.song === id && S.cur.stem === sl.stem;
  const fl = editingLabels ? [] : [!sl.audio && 'noaudio', !sl.json && 'nojson', !sl.textgrid && 'notg', FLAG[sl.summary] && sl.summary].filter(Boolean);
  return `<div class="slice${on ? ' on' : ''}" role="treeitem" tabindex="-1" data-song="${esc(id)}" data-stem="${esc(sl.stem)}" title="${esc(id + ' / ' + sl.stem)}">` +
    `${ICON.wave}<span class="stem">${esc(sl.stem)}</span><span class="flags">` +
    fl.map(k => `<span class="flag ${FLAG[k][1]}" title="${esc(FLAG[k][2])}">${FLAG[k][0]}</span>`).join('') + '</span></div>';
}
function songBody(id) {
  const s = S.songCache[id];
  if (!s) { loadSong(id).then(() => { rerenderSong(id); markCurrent(); }); return '<div class="sbody"><div class="note">加载中…</div></div>'; }
  if (s.error) return `<div class="sbody"><div class="note bad">读取失败：${esc(s.error)}</div></div>`;
  return '<div class="sbody" role="group">' + (s.slices.map(sl => sliceRow(id, sl)).join('') || '<div class="note">没有切片</div>') +
    (s.other_files.length ? `<div class="note" title="同目录下不是切片的文件，没有列为切片">${ICON.file}${s.other_files.map(esc).join('、')}</div>` : '') + '</div>';
}
// hex IDs (UUIDs): monospace, first group emphasised so neighbouring rows are easy to tell apart
function sidHtml(id) {
  const m = id.match(/^([0-9a-f]{6,})((?:-[0-9a-f]+)*)$/i);
  return m ? `<span class="sid hex"><b>${esc(m[1])}</b>${esc(m[2])}</span>` : `<span class="sid">${esc(id)}</span>`;
}
function songHtml(id) {
  const open = S.open.has(id);
  const s = S.songCache[id], cur = S.cur && S.cur.song === id;
  const n = s ? `<span class="n">${s.slices.length}</span>` : '';
  return `<div class="song${open ? ' open' : ''}${cur ? ' cur' : ''}" data-id="${esc(id)}"><div class="sname" role="treeitem" aria-expanded="${open}" data-song="${esc(id)}" title="${esc(id)}">${ICON.chev}${sidHtml(id)}${n}</div>${open ? songBody(id) : ''}</div>`;
}
function renderSongs() {
  const { ids, total, matched, q } = S.page;
  let html = ids.map(songHtml).join('');
  if (ids.length < matched) html += `<button class="more" id="btnMore">再加载 ${Math.min(PAGE, matched - ids.length)} 首 <span>已显示 ${ids.length} / ${matched}</span></button>`;
  $('#songList').innerHTML = html || `<div class="empty-list">${q ? '没有匹配的歌曲' : '数据目录里没有歌曲目录'}</div>`;
  $('#songStats').textContent = q ? `匹配 ${matched} / ${total} 首` : `${total} 首歌`;
  $('#btnMore')?.addEventListener('click', () => loadSongs(false, true));
}
function rerenderSong(id) {
  const el = document.querySelector(`.song[data-id="${CSS.escape(id)}"]`);
  if (el) el.outerHTML = songHtml(id);
}
function markCurrent() {
  $$('.slice.on').forEach(e => e.classList.remove('on'));
  $$('.song.cur').forEach(e => e.classList.remove('cur'));
  if (!S.cur) return;
  document.querySelector(`.song[data-id="${CSS.escape(S.cur.song)}"]`)?.classList.add('cur');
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
  if (editingLabels && (gtDirty || gtSaving) && !(await gtSave())) {
    history.replaceState(null, '', '#/' + encodeURIComponent(S.cur.song) + '/' + encodeURIComponent(S.cur.stem));
    return;
  }
  const seq = ++loadSeq;
  $('#gtSaveStatus').textContent = '';
  $('#gtEdit').hidden = true;
  $('#liveStatus').textContent = '';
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
  if (info.gt) {
    prepareLabels(info);
  } else {
    const link = $('#modeLink');
    if (!link.hidden) {
      const target = link.dataset.mode === 'clip' ? stem : '整曲';
      link.href = '/label#/' + encodeURIComponent(song) + '/' + encodeURIComponent(target);
    }
    setSummary(info.summary);
  }
  build(); fit(); renderAll();
  if (info.summary?.pending) pollSummary(seq);
  if (info.files.audio) {
    info.audioLoading = true;
    const sourceVersion = audioSwitch;
    try {
      const audio = await P.readAudio(info);
      if (seq !== loadSeq || sourceVersion !== audioSwitch) { if (audio.url) URL.revokeObjectURL(audio.url); return; }
      P.installAudio(audio);
    }
    catch (e) { if (seq === loadSeq) addNotice('err', '音频加载失败：' + e.message); return; }
    finally { info.audioLoading = false; }
    if (seq !== loadSeq) return;
    build(); renderAll();
    if ($('#chkF0').checked) computeF0();
  }
}
// Poll only the visible slice. Stage new files before replacing the displayed snapshot.
let checkingSlice = false;
async function checkSlice() {
  if (editingLabels || document.hidden || checkingSlice || S.info?.audioLoading || !S.info?.revision) return;
  const current = S.info, seq = loadSeq;
  const query = new URLSearchParams(S.cur).toString();
  const status = $('#liveStatus');
  let audio;
  checkingSlice = true;
  try {
    const revision = await api('/api/slice-version?' + query);
    if (seq !== loadSeq) return;
    if (JSON.stringify(revision) === JSON.stringify(current.revision)) {
      status.textContent = '';
      return;
    }
    if (P.playing) { status.textContent = '数据已更新，暂停后刷新'; return; }
    if (!Object.values(revision).some(Boolean)) {
      status.textContent = '切片已移除，当前显示上次读取的内容';
      return;
    }
    const next = await api('/api/slice?' + query);
    if (seq !== loadSeq || P.playing) return;
    if (next.json_error || next.textgrid_error) {
      status.textContent = '新标注暂时无法读取，正在重试';
      return;
    }
    const audioChanged = current.revision.audio !== next.revision.audio;
    if (audioChanged && next.files.audio) audio = await P.readAudio(next);
    if (seq !== loadSeq || P.playing) return;
    const cursor = P.pos(), selection = selSpan();
    if (audioChanged) {
      P.unload(); S.f0 = null; S.f0For = null;
      if (audio) { P.installAudio(audio); audio = null; }
    }
    S.info = next;
    setSummary(next.summary);
    build();
    S.sel = selection && selection.start < S.dur
      ? { l: 'time', start: selection.start, end: Math.min(selection.end, S.dur) } : null;
    P.seek(cursor);
    renderAll();
    if (audioChanged && $('#chkF0').checked) computeF0();
    if (next.summary.pending) pollSummary(seq);
    status.textContent = '已刷新';
  } catch {
    if (seq === loadSeq) status.textContent = '自动刷新暂不可用，正在重试';
  } finally {
    if (audio?.url) URL.revokeObjectURL(audio.url);
    checkingSlice = false;
  }
}
setInterval(checkSlice, 2000);
document.addEventListener('visibilitychange', checkSlice);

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
  if (info.gt) {
    buildLabels(info.gt, L);
  } else if (d && typeof d === 'object') {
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
  P.setNotes(L.pitch.map(p => ({ start: p.start, end: p.end, m: Number.isFinite(p.m) ? p.m : 0 })));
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
  if (info.gt) {
    renderLabelHeader(info, L);
    return;
  }
  $('#sliceFiles').innerHTML = [['音频', f.audio], ['JSON', f.json], ['TextGrid', f.textgrid]]
    .map(([k, v]) => `<span class="chip${v ? '' : ' miss'}" title="${esc(v || '没有这个文件')}">${k}${v ? ' · ' + esc(v.split('.').pop()) : ' 缺失'}</span>`).join('') +
    summaryChip(info.summary);
  const d = S.src === 'summary' ? info.summary.entry : info.json;
  const ad = P.audioDur;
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
  const audioEnd = P.audioDur ? beyond(P.audioDur) : '';
  // ruler
  const step = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10].find(s => s * pps >= 9) || 10;
  const major = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60].find(s => s * pps >= 70) || 60;
  let ticks = '';
  for (let k = 0; k * step <= S.dur + 1e-9; k++) {
    const t = k * step, mj = Math.abs(t / major - Math.round(t / major)) < 1e-6;
    ticks += `<div class="tick${mj ? ' major' : ''}" style="left:${x(t)}px">${mj ? `<span>${+t.toFixed(3)}s</span>` : ''}</div>`;
  }
  let h = lane('ruler', 26, '时间 (s)', '', ticks + audioEnd);
  h += lane('wave', 84, '波形', P.audioDur ? '音频' : (S.info.files.audio ? '加载中…' : '无音频'), '<canvas id="wave"></canvas>' + audioEnd);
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
      const dark = [1,3,6,8,10].includes(m % 12);
      labs += `<button type="button" data-piano-midi="${m}" class="piano-key ${dark ? 'black' : 'white'}" style="top:${yOf(m,R)}px;height:${R.rowH}px" title="${pname(m)} / MIDI ${m}">${pname(m)}</button>`;
    }
    if (R.hasZero) { bg += `<div class="zerobg" style="top:${R.zeroY - 3}px;height:${R.rowH + 6}px"></div>`; labs += `<span class="pl" style="top:${R.zeroY + R.rowH / 2}px" title="音高为 0 或不是数字">0</span>`; }
    const pb = blocks('pitch', L.pitch, p => {
      const w = wordOf(p), ok = Number.isFinite(p.m) && p.m > 0;
      const top = ok ? yOf(p.m, R) : R.zeroY;
      const name = ok ? pname(p.m) : String(p.raw);
      return {
        cls: blkClass(w) + (ok ? '' : ' zero'), style: `--h:${hueOf(p.ownerOk ? p.owner : 0)};top:${top}px;height:${R.rowH}px;`,
        html: editingLabels ? `<b>${esc(p.lyrics)}</b><i class="note-grip" data-edge="start" title="拖动修改起点"></i><i class="note-grip" data-edge="end" title="拖动修改终点"></i>` :
          `<b>${esc(name)}</b><span>${ok ? esc(p.raw) : ''}</span><span class="own">→${esc(w ? w.label : '?')}</span>`,
      };
    });
    h += lane('pitch', R.H, '音符', 'pitch', bg + pb + '<svg class="f0" id="f0svg"></svg>' + beyond(L.sums.pitch), labs);
    S.R = R;
    if (editingLabels || L.pitch.some(p => p.noteLab !== undefined)) {
      h += lane('note', 30, '时值', 'note', blocks('pitch', L.pitch, p => ({
        cls: blkClass(wordOf(p)), style: `--h:${hueOf(p.ownerOk ? p.owner : 0)}`,
        html: editingLabels ? esc(rhythmLabel(p.dur)) : esc(String(p.noteLab ?? '').replace(/^<NOTE_|>$/g, '').replace('DOT_', '附点')),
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
  if (editingLabels) gtRenderEditor();
  const el = $('#inspector');
  $('#btnPlaySel').disabled = !S.sel;
  $('#selInfo').textContent = S.sel ? (() => { const sp = selSpan(); return `选区 ${fmt(sp.start)}–${fmt(sp.end)} s`; })() : '';
  if (!S.sel) {
    if (editingLabels) {
      el.textContent = '单击字或音符循环试听。上下拖动音符改变音高，拖动两端改变时间。选中后可在这里修改歌词和时值。';
      return;
    }
    el.innerHTML = `<h4>未选中</h4><div class="muted small">单击时间轴上的字、音素、音符或 TextGrid 区间，选中并试听那一段；也可以点下方表格。<br><br>颜色和“→字”表示 <code>ph2word</code> / <code>pitch2word</code> 的归属；斜纹是超出该层合计时长的部分。</div>`;
    return;
  }
  const kv = rows => `<div class="kv">${rows.map(([k, v]) => `<div>${k}</div><div>${v}</div>`).join('')}</div>`;
  let h, l, it;
  if (editingLabels && gtItem()) { el.replaceChildren(); return; }
  if (isSingle(S.sel)) {
    l = S.sel.l; it = items(l)[S.sel.i];
    h = `<h4>${esc(layerName(l))} #${it.i}：${esc(it.label)}</h4>` + kv(itemDesc(l, it));
  } else {
    const sp = selSpan();
    l = S.sel.l; it = { start: sp.start, end: sp.end, dur: sp.end - sp.start };
    const n = S.sel.l === 'time' ? 0 : Math.abs(S.sel.j - S.sel.i) + 1;
    h = `<h4>${S.sel.l === 'time' ? '时间段' : `${esc(layerName(l))} #${Math.min(S.sel.i, S.sel.j)}–#${Math.max(S.sel.i, S.sel.j)}（${n} 个）`}</h4>` +
      kv([['开始', fmt(sp.start) + ' s'], ['结束', fmt(sp.end) + ' s'], ['时长', fmt(sp.end - sp.start) + ' s']]);
    const notes = S.L.pitch.filter(p => p.end > sp.start + 1e-6 && p.start < sp.end - 1e-6);
    h += `<div class="sec"><h4>这段的标注音（${notes.length}）</h4>${notes.map(p => `<span class="tchip${blkClass(wordOf(p))}" style="--h:${hueOf(p.ownerOk ? p.owner : 0)}" data-l="pitch" data-i="${p.i}"><b>${esc(p.raw)}</b>${p.m > 0 ? ' ' + pname(p.m) : ''} <span class="m">→${esc(wordOf(p)?.label ?? '?')} ${fmt(p.start)}–${fmt(p.end)}</span></span>`).join('') || '<span class="muted">无</span>'}</div>`;
  }
  if (l === 'word' && isSingle(S.sel)) {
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

// selection: {l, i, j} = items i..j of one layer (j === i for one item), or {l: 'time', start, end}
function selSpan(sel = S.sel) {
  if (!sel) return null;
  if (sel.l === 'time') return { start: sel.start, end: sel.end };
  const list = items(sel.l), a = list[Math.min(sel.i, sel.j)], b = list[Math.max(sel.i, sel.j)];
  return a && b ? { start: a.start, end: b.end } : null;
}
const isSingle = sel => sel && sel.l !== 'time' && sel.i === sel.j;
function drawSel() {
  $$('.sel,.rel').forEach(e => e.classList.remove('sel', 'rel'));
  const band = $('#selband');
  const sp = selSpan();
  if (!sp) { if (band) band.hidden = true; return; }
  if (S.sel.l !== 'time') {
    const { l } = S.sel, a = Math.min(S.sel.i, S.sel.j), b = Math.max(S.sel.i, S.sel.j);
    for (let k = a; k <= b; k++) $$(`[data-l="${l}"][data-i="${k}"]`).forEach(e => e.classList.add('sel'));
    if (isSingle(S.sel)) {
      const it = items(l)[a], w = l === 'word' ? it : (l === 'ph' || l === 'pitch') ? wordOf(it) : null;
      if (w) {
        if (l !== 'word') $$(`[data-l="word"][data-i="${w.i}"]`).forEach(e => e.classList.add('rel'));
        for (const k of w.phs) if (!(l === 'ph' && k === a)) $$(`.blk[data-l="ph"][data-i="${k}"]`).forEach(e => e.classList.add('rel'));
        for (const k of w.pitches) if (!(l === 'pitch' && k === a)) $$(`.blk[data-l="pitch"][data-i="${k}"]`).forEach(e => e.classList.add('rel'));
        $$(`#tableWrap tr[data-w="${w.i}"]`).forEach(e => e.classList.add('sel'));
      }
    } else if (l === 'word') {
      for (let k = a; k <= b; k++) $$(`#tableWrap tr[data-w="${k}"]`).forEach(e => e.classList.add('sel'));
    }
  }
  if (band) {
    band.hidden = false;
    band.style.left = (LAB_W + sp.start * S.pps) + 'px';
    band.style.width = Math.max(2, (sp.end - sp.start) * S.pps) + 'px';
  }
}

function $$(s) { return [...document.querySelectorAll(s)]; }

/* ============================================================ selection & playback control */
function select(l, i, play = true) {
  const list = items(l); if (!list[i]) return;
  setSel({ l, i, j: i }, play);
}
// Shift+click: extend the selection to this item (same layer: items in between; other layer: the time span)
function extendSel(l, i) {
  if (!S.sel) return select(l, i);
  if (S.sel.l === l) return setSel({ l, i: S.sel.i, j: i }, true);
  const a = selSpan(), it = items(l)[i];
  setSel({ l: 'time', start: Math.min(a.start, it.start), end: Math.max(a.end, it.end) }, true);
}
function setSel(sel, play = true) {
  S.sel = sel;
  drawSel(); renderInspector();
  const sp = selSpan();
  if (play) playSel(); else P.seek(sp.start);
  revealTime(sp.start, sp.end);
}

function playSel() {
  const sp = selSpan(); if (!sp) return;
  if (sp.end - sp.start < 0.005) { P.seek(sp.start); return; }
  P.play(sp.start, sp.end, $('#chkLoop').checked);
}
// 人声 / 标注音高 / 叠加: while playing, switch in place (same position, loop kept); otherwise play the selection
function setMode(m, replay = true) {
  P.setMode(m);
  $$('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.mode === m));
  try { localStorage.setItem('svsv.mode', m); } catch { }
  if (!replay || P.playing) return;
  if (S.sel) playSel(); else P.play(P.cursor);
}

function revealTime(a, b = a) {
  const sc = $('#scroller'), vw = sc.clientWidth - LAB_W, xa = a * S.pps, xb = b * S.pps;
  if (xa < sc.scrollLeft + 10) sc.scrollLeft = Math.max(0, xa - 40);
  else if (xb > sc.scrollLeft + vw - 10) sc.scrollLeft = Math.min(xa - 40, xb - vw + 60);
}
function moveSel(d) {
  if (!S.sel || S.sel.l === 'time') { const t = S.sel ? S.sel.start : P.pos(); const k = S.L.word.findIndex(w => t < w.end); return select('word', k < 0 ? 0 : k); }
  const n = (d > 0 ? Math.max(S.sel.i, S.sel.j) : Math.min(S.sel.i, S.sel.j)) + d, list = items(S.sel.l);
  if (n >= 0 && n < list.length) select(S.sel.l, n);
}

function switchLayer(d) {
  const ls = S.layers.filter(l => items(l).length);
  if (!ls.length) return;
  if (!S.sel) return select(ls[0], 0, false);
  const cur = S.sel.l === 'time' ? { start: S.sel.start, end: S.sel.end, phs: [], pitches: [] } : items(S.sel.l)[Math.min(S.sel.i, S.sel.j)];
  const k = S.sel.l === 'time' ? (d > 0 ? 0 : -1) : ls.indexOf(S.sel.l) + d; if (k < 0 || k >= ls.length) return;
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
   Everything plays through one AudioContext clock: the vocal and the annotated pitch ("标注音高") are two
   buffers of the same length started at the same instant, so they share the slice timeline sample for sample.
   Listening mode (人声 / 标注音高 / 叠加) only changes two gains, so switching never moves the playhead or
   breaks a loop. Slow playback keeps pitch: the vocal is time-stretched (WSOLA) and the reference tone is
   synthesized at the slower tempo directly. Times reported by pos() are always slice seconds. */
const MODES = { vocal: [1, 0], tone: [0, 1], both: [1, 1] };
const P = {
  ctx: null, gV: null, gT: null, buf: null, chan: null, el: null, url: null, sr: 0,
  audioDur: 0, duration: 0, notes: [], notesEnd: 0, vCache: new Map(), tCache: new Map(),
  mode: 'vocal', toneVol: 0.5,
  playing: false, cursor: 0, rate: 1, srcs: [], t0: 0, from: 0, to: null, loop: false, gen: 0,
  ensureCtx() {
    if (this.ctx) return this.ctx;
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.gV = this.ctx.createGain(); this.gT = this.ctx.createGain();
    this.gV.connect(this.ctx.destination); this.gT.connect(this.ctx.destination);
    this.applyGains(true);
    return this.ctx;
  },
  async readAudio(info) {
    if (info.gt) return readLabelAudio(info);
    const url = '/data/' + info.files.audio.split('/').map(encodeURIComponent).join('/')
      + '?v=' + encodeURIComponent(info.revision.audio);
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const bytes = await r.arrayBuffer();
    const ctx = this.ensureCtx();
    try {
      const buf = await ctx.decodeAudioData(bytes.slice(0));
      return { buf, chan: buf.getChannelData(0), audioDur: buf.duration, sr: sniffRate(bytes) || buf.sampleRate };
    } catch {
      const blob = URL.createObjectURL(new Blob([bytes], { type: r.headers.get('Content-Type') || 'audio/flac' }));
      const el = new Audio();
      el.preload = 'auto'; el.preservesPitch = true;
      try {
        await new Promise((ok, bad) => { el.onloadedmetadata = ok; el.onerror = bad; el.src = blob; });
      } catch {
        URL.revokeObjectURL(blob); throw new Error('浏览器无法解码此音频');
      }
      return { url: blob, el, audioDur: el.duration };
    }
  },
  installAudio(audio) {
    Object.assign(this, audio);
    this.vCache.clear(); this.tCache.clear();
    this.updateDuration();
  },
  unload() {
    if (this.url) URL.revokeObjectURL(this.url);
    this.buf = this.chan = this.el = this.url = null;
    this.audioDur = 0; this.cursor = 0; this.sr = 0;
    this.vCache.clear(); this.tCache.clear();
    this.updateDuration();
  },
  // annotated melody from the final JSON: [{start, end, m}] in slice seconds; m = MIDI pitch, 0 / non-numeric = rest
  setNotes(notes) {
    const key = JSON.stringify(notes);
    if (key === this.notesKey) return;
    this.notesKey = key; this.notes = notes;
    this.notesEnd = notes.reduce((a, n) => Math.max(a, n.end), 0);
    this.tCache.clear();
    this.updateDuration();
    if (this.playing) this.play(this.pos(), this.to, this.loop);  // keep playing with the new melody
  },
  updateDuration() {
    const d = Math.max(this.audioDur, this.notesEnd);
    if (Math.abs(d - this.duration) > 1e-9) { this.duration = d; this.vCache.clear(); this.tCache.clear(); }
  },
  frames(rate) { return Math.max(1, Math.ceil(this.duration / rate * this.ctx.sampleRate)); },
  vocalBuffer(rate) {
    if (!this.buf) return null;
    if (this.vCache.has(rate)) return this.vCache.get(rate);
    const n = this.frames(rate), sr = this.ctx.sampleRate;
    let out;
    if (rate === 1 && this.buf.length === n) out = this.buf;
    else {
      const ch = this.buf.numberOfChannels, len = this.buf.length;
      let x = this.buf.getChannelData(0);
      if (ch > 1) { x = new Float32Array(len); for (let c = 0; c < ch; c++) { const d = this.buf.getChannelData(c); for (let i = 0; i < len; i++) x[i] += d[i] / ch; } }
      const y = rate === 1 ? x : wsola(x, sr, rate);
      out = this.ctx.createBuffer(1, n, sr);
      out.copyToChannel(y.subarray(0, Math.min(n, y.length)), 0);
    }
    this.vCache.set(rate, out);
    return out;
  },
  toneBuffer(rate) {
    if (!this.notes.some(n => n.m > 0)) return null;
    if (this.tCache.has(rate)) return this.tCache.get(rate);
    const sr = this.ctx.sampleRate, n = this.frames(rate);
    const out = this.ctx.createBuffer(1, n, sr), y = out.getChannelData(0);
    for (const nt of this.notes) {
      if (!(nt.m > 0)) continue;  // 0 stays a rest
      const i0 = Math.round(nt.start / rate * sr), i1 = Math.min(n, Math.round(nt.end / rate * sr)), L = i1 - i0;
      if (L <= 0) continue;
      const w = 2 * Math.PI * 440 * 2 ** ((nt.m - 69) / 12) / sr;
      // soft attack / release so each note change is audible as a new onset, steady tone in between (no vibrato)
      const att = Math.min(Math.round(0.025 * sr), L >> 2), rel = Math.min(Math.round(0.03 * sr), L >> 2);
      for (let k = 0; k < L; k++) {
        const ph = w * k;
        let env = 1;
        if (k < att) env = 0.5 - 0.5 * Math.cos(Math.PI * k / att);
        else if (k >= L - rel) env = 0.5 - 0.5 * Math.cos(Math.PI * (L - k) / rel);
        y[i0 + k] += 0.32 * env * (Math.sin(ph) + 0.28 * Math.sin(2 * ph) + 0.1 * Math.sin(3 * ph));
      }
    }
    this.tCache.set(rate, out);
    return out;
  },
  applyGains(now) {
    if (!this.gV) return;
    const [v, t] = MODES[this.mode], c = this.ctx.currentTime;
    for (const [g, val] of [[this.gV, v], [this.gT, t * this.toneVol * 2]]) {
      g.gain.cancelScheduledValues(c);
      if (now) g.gain.value = val; else g.gain.setTargetAtTime(val, c, 0.012);
    }
  },
  setMode(m) { this.mode = m; this.applyGains(false); },
  setToneVol(v) { this.toneVol = v; this.applyGains(false); },
  canPlay() { return !!(this.buf || this.el || this.notes.some(n => n.m > 0)); },
  pos() {
    if (!this.playing) return this.cursor;
    if (this.srcs.length) {
      const lat = this.ctx.outputLatency || this.ctx.baseLatency || 0;
      let e = Math.max(0, this.ctx.currentTime - this.t0 - lat);
      if (this.loop) e %= (this.to - this.from) / this.rate;
      return Math.min(this.duration, this.from + e * this.rate);
    }
    return this.el ? this.el.currentTime : this.cursor;
  },
  play(from = this.cursor, to = null, loop = false) {
    this.stop();
    if (!this.canPlay()) return;
    if (from >= this.duration - 1e-3) from = 0;
    if (to != null) to = Math.min(to, this.duration);
    this.from = from; this.to = to; this.loop = loop && to != null && to - from > 0.005; this.cursor = from;
    const gen = ++this.gen;
    if (this.el && this.mode !== 'tone') return this.playElement(from, to, gen);
    const ctx = this.ensureCtx(), r = this.rate;
    if (ctx.state === 'suspended') ctx.resume();
    const bufs = [[this.vocalBuffer(r), this.gV], [this.toneBuffer(r), this.gT]].filter(([b]) => b);
    if (!bufs.length) return;
    const when = ctx.currentTime + 0.03;
    this.srcs = bufs.map(([b, g]) => {
      const s = ctx.createBufferSource(); s.buffer = b; s.connect(g);
      if (this.loop) { s.loop = true; s.loopStart = from / r; s.loopEnd = to / r; s.start(when, from / r); }
      else s.start(when, from / r, to != null ? (to - from) / r : undefined);
      return s;
    });
    this.srcs[0].onended = () => { if (gen === this.gen) { this.playing = false; this.srcs = []; this.cursor = to ?? this.duration; } };
    this.t0 = when; this.playing = true;
  },
  playElement(from, to, gen) {
    const el = this.el; el.playbackRate = this.rate; el.currentTime = Math.min(from, this.audioDur);
    this.playing = true;
    el.play().catch(() => { this.playing = false; });
    const watch = () => {
      if (gen !== this.gen || !this.playing) return;
      if (to != null && el.currentTime >= to) {
        if (this.loop) el.currentTime = from;
        else { el.pause(); this.playing = false; this.cursor = to; return; }
      }
      if (el.ended) { this.playing = false; this.cursor = this.audioDur; return; }
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  },
  stop() {
    const t = this.pos();
    this.gen++;
    for (const s of this.srcs) { try { s.onended = null; s.stop(); } catch { } }
    this.srcs = [];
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

// Time-stretch without changing pitch (WSOLA): output sample n corresponds to input time n * rate.
function wsola(x, sr, rate) {
  const N = Math.round(0.04 * sr) & ~1, Hs = N >> 1, tol = Math.round(0.012 * sr);
  const outLen = Math.ceil(x.length / rate), y = new Float32Array(outLen + N), wsum = new Float32Array(outLen + N);
  const win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const at = i => (i >= 0 && i < x.length ? x[i] : 0);
  let prev = 0;
  for (let k = 0; k * Hs < outLen; k++) {
    const nominal = Math.round(k * Hs * rate);
    let pos = nominal;
    if (k > 0) {  // pick the shift whose start best continues the previous frame's natural continuation
      const tgt = prev + Hs;
      let best = -Infinity;
      for (let d = -tol; d <= tol; d += 2) {
        const p = nominal + d; if (p < 0) continue;
        let c = 0; for (let n = 0; n < N; n += 4) c += at(p + n) * at(tgt + n);
        if (c > best) { best = c; pos = p; }
      }
    }
    const o = k * Hs;
    for (let n = 0; n < N; n++) { y[o + n] += at(pos + n) * win[n]; wsum[o + n] += win[n]; }
    prev = pos;
  }
  for (let i = 0; i < outLen; i++) if (wsum[i] > 0.1) y[i] /= wsum[i];
  return y.subarray(0, outLen);
}

// FLAC / WAV header sample rate (decodeAudioData resamples to the context rate)
function sniffRate(bytes) {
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
  if (e.target.closest('.note-grip')) return;
  const sl = e.target.closest('.slice[data-stem]');
  if (sl) { if (innerWidth < 900) document.body.classList.add('noside'); return go(sl.dataset.song, sl.dataset.stem); }
  const sn = e.target.closest('.sname');
  if (sn) { const id = sn.dataset.song; S.open.has(id) ? S.open.delete(id) : S.open.add(id); rerenderSong(id); markCurrent(); return; }
  const it = e.target.closest('[data-l][data-i]');
  if (it && S.L) { if (e.shiftKey) extendSel(it.dataset.l, +it.dataset.i); else select(it.dataset.l, +it.dataset.i, !e.altKey); return; }
  const mb = e.target.closest('#modeSeg button');
  if (mb) { mb.blur(); setMode(mb.dataset.mode); }
});
// ruler / waveform: click moves the playhead, drag selects a time span (and plays it)
let drag = null;
$('#content').addEventListener('pointerdown', e => {
  const trk = e.target.closest('.lane.ruler .trk, .lane.wave .trk');
  if (!trk || e.button !== 0 || !S.L) return;
  const r = trk.getBoundingClientRect();
  drag = { x0: e.clientX, left: r.left, t0: (e.clientX - r.left) / S.pps, moved: false };
  trk.setPointerCapture(e.pointerId);
});
$('#content').addEventListener('pointermove', e => {
  if (!drag) return;
  if (Math.abs(e.clientX - drag.x0) > 4) drag.moved = true;
  if (!drag.moved) return;
  const t = Math.max(0, Math.min(S.dur, (e.clientX - drag.left) / S.pps));
  S.sel = { l: 'time', start: Math.min(drag.t0, t), end: Math.max(drag.t0, t) };
  drawSel();
});
$('#content').addEventListener('pointerup', e => {
  if (!drag) return;
  const d = drag; drag = null;
  if (d.moved && S.sel && S.sel.l === 'time' && S.sel.end - S.sel.start > 0.01) setSel(S.sel, true);
  else { P.seek(d.t0); placePlayhead(); }
});
let searchT; $('#search').addEventListener('input', () => { clearTimeout(searchT); searchT = setTimeout(() => loadSongs(), 250); });
$('#btnRescan').onclick = () => loadSongs(true);
$('#btnCollapseAll').onclick = () => { S.open.clear(); renderSongs(); markCurrent(); };
// drag the sidebar's right edge to resize it (remembered in this browser)
(() => {
  const side = $('#side'), set = w => { side.style.width = Math.max(200, Math.min(480, w)) + 'px'; };
  try { const w = +localStorage.getItem('svsv.sideW'); if (w) set(w); } catch { }
  let x0 = null, w0 = 0;
  $('#sideResize').addEventListener('pointerdown', e => { x0 = e.clientX; w0 = side.offsetWidth; e.target.setPointerCapture(e.pointerId); document.body.classList.add('resizing'); });
  $('#sideResize').addEventListener('pointermove', e => { if (x0 != null) set(w0 + e.clientX - x0); });
  $('#sideResize').addEventListener('pointerup', () => {
    if (x0 == null) return; x0 = null; document.body.classList.remove('resizing');
    try { localStorage.setItem('svsv.sideW', side.offsetWidth); } catch { }
    drawWave();
  });
})();
$('#btnSide').onclick = () => { document.body.classList.toggle('noside'); setTimeout(drawWave); };
$('#btnPrevSlice').onclick = () => stepSlice(-1);
$('#btnNextSlice').onclick = () => stepSlice(1);
$('#btnPlay').onclick = () => P.toggle();
$('#btnPlaySel').onclick = playSel;
$('#chkLoop').onchange = () => { if (P.playing && P.to != null) playSel(); };
$('#rateSel').onchange = e => {
  const was = P.playing, t = P.pos(), to = P.to, from = P.from, lp = P.loop;
  P.stop(); P.rate = +e.target.value;
  if (was) P.play(to != null && lp ? from : t, to, lp);
};
$('#toneVol').oninput = e => { P.setToneVol(+e.target.value / 100); try { localStorage.setItem('svsv.toneVol', e.target.value); } catch { } };
try {
  const m = localStorage.getItem('svsv.mode'); if (m && MODES[m]) setMode(m, false);
  const v = localStorage.getItem('svsv.toneVol'); if (v != null) { $('#toneVol').value = v; P.setToneVol(+v / 100); }
} catch { }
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
  if (e.target.closest('input,select,textarea,[contenteditable=true]')) return;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a'
      && $('#help').hidden && S.L && S.info?.gt?.notes.length) {
    e.preventDefault();
    S.sel = {l:'pitch', i:0, j:S.info.gt.notes.length - 1};
    drawSel();
    renderInspector();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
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
  else if ((k === 'ArrowUp' || k === 'ArrowDown')) {
    const delta = k === 'ArrowUp' ? 1 : -1;
    const selection = S.sel;
    e.preventDefault();
    if (selection?.l !== 'pitch' || !S.info?.gt) {
      switchLayer(-delta);
      return;
    }
    const end = selection.j ?? selection.i;
    const notes = S.info.gt.notes
      .slice(Math.min(selection.i,end), Math.max(selection.i,end)+1)
      .filter(note => note.pitch > 0);
    if (!notes.length) return;
    if (notes.some(note => note.pitch + delta < 1 || note.pitch + delta > 127)) {
      $('#liveStatus').textContent = '选区已达到 MIDI 音高边界';
      return;
    }
    P.stop();
    gtCheckpoint();
    for (const note of notes) note.pitch += delta;
    gtChanged();
  }
  else if (k === 'v' || k === 'V') setMode('vocal');
  else if (k === 'n' || k === 'N') setMode('tone');
  else if (k === 'b' || k === 'B') setMode('both');
  else if (k === 'l' || k === 'L') { $('#chkLoop').checked = !$('#chkLoop').checked; $('#chkLoop').onchange(); }
  else if (k === '+' || k === '=') setZoom(S.pps * 1.5);
  else if (k === '-') setZoom(S.pps / 1.5);
  else if (k === '0') $('#btnFit').onclick();
  else if (k === 'Escape') { S.sel = null; drawSel(); renderInspector(); }
});
setInterval(() => { $('#tDur').textContent = fmt(P.duration || S.dur); }, 300);
if (innerWidth < 900) document.body.classList.add('noside');
requestAnimationFrame(tick);
