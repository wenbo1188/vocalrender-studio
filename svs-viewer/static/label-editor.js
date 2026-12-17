'use strict';
// Keep the element in place while dragging; rebuild audio and GT only on commit.
let noteResize=null;
const rollContent=$('#content');
function resizedBoundary(edge, start, end, delta, limit) {
  const moved=Math.round(((edge==='start'?start:end)+delta)*1000)/1000;
  const minLength=Math.min(.005,end-start);
  return edge==='start'
    ? Math.max(0,Math.min(end-minLength,moved))
    : Math.max(start+minLength,Math.min(limit,moved));
}
rollContent.addEventListener('pointerdown',e=>{
  const grip=e.target.closest('.note-grip');
  if (!grip || e.button!==0 || !S.info?.gt) return;
  const block=grip.closest('.blk');
  const index=Number(block.dataset.i), note=S.info.gt.notes[index];
  if (!note) return;
  e.preventDefault();
  P.stop();
  S.sel={l:'pitch',i:index,j:index};
  drawSel(); renderInspector();
  noteResize={id:e.pointerId,edge:grip.dataset.edge,block,note,song:S.info.gt,
    start:note.start,end:note.end,x:e.clientX,scroll:$('#scroller').scrollLeft,pps:S.pps,moved:false};
  rollContent.setPointerCapture(e.pointerId);
});
rollContent.addEventListener('pointermove',e=>{
  const d=noteResize;
  if (!d || e.pointerId!==d.id || S.info?.gt!==d.song) return;
  const pixels=e.clientX-d.x+$('#scroller').scrollLeft-d.scroll;
  if (!d.moved && Math.abs(pixels)<2) return;
  d.moved=true;
  d.value=resizedBoundary(d.edge,d.start,d.end,pixels/d.pps,P.audioDur||S.dur);
  const start=d.edge==='start'?d.value:d.start;
  const end=d.edge==='end'?d.value:d.end;
  d.block.style.left=(start*d.pps)+'px';
  d.block.style.width=Math.max(1,(end-start)*d.pps)+'px';
  const rhythmBlock=rollContent.querySelector(`[data-note][data-i="${S.sel.i}"]`);
  if (rhythmBlock) {
    rhythmBlock.style.left=(start*d.pps)+'px';
    rhythmBlock.style.width=Math.max(1,(end-start)*d.pps)+'px';
    rhythmBlock.textContent=rhythmLabel(end-start);
  }
  $('#gtEdit').elements[d.edge].value=d.value.toFixed(3);
  setRhythmPicker(end-start);
});
function finishNoteResize(e,commit) {
  const d=noteResize;
  if (!d || e.pointerId!==d.id) return;
  noteResize=null;
  if (S.info?.gt!==d.song) return;
  if (!d.moved) return;
  if (commit && Math.abs(d.value-d.note[d.edge])>1e-7) {
    gtCheckpoint();
    d.note[d.edge]=d.value;
    const word=d.song.words.find(w=>w.word_id===d.note.word_id);
    if (word && word[d.edge] === d[d.edge]) word[d.edge] = d.value;
    gtChanged();
  } else {
    renderTimeline(); renderInspector();
  }
}
rollContent.addEventListener('pointerup',e=>finishNoteResize(e,true));
rollContent.addEventListener('pointercancel',e=>finishNoteResize(e,false));
rollContent.addEventListener('lostpointercapture',e=>finishNoteResize(e,false));
let pitchDrag=null, skipPitchClick=false;
rollContent.addEventListener('pointerdown', e=>{
  skipPitchClick=false;
  const block=e.target.closest('.lane.pitch .blk');
  if (!block || e.target.closest('.note-grip') || e.button!==0 || !S.info?.gt || !S.R || pitchDrag) return;
  const index=Number(block.dataset.i), doc=S.info.gt, note=doc.notes[index];
  if (!note || note.pitch<=0) return;
  pitchDrag={id:e.pointerId, y:e.clientY, scroll:$('#scroller').scrollTop,
    row:S.R.rowH, index, doc, note, block, pitch:note.pitch, moved:false};
});
rollContent.addEventListener('pointermove', e=>{
  const d=pitchDrag;
  if (!d || e.pointerId!==d.id || S.info?.gt!==d.doc) return;
  const dy=e.clientY-d.y+$('#scroller').scrollTop-d.scroll;
  if (!d.moved && Math.abs(dy)<4) return;
  if (!d.moved) {
    P.stop();
    rollContent.setPointerCapture(e.pointerId);
    d.moved=true;
    d.block.classList.add('pitch-dragging');
  }
  d.pitch=Math.max(1,Math.min(127,d.note.pitch-Math.round(dy/d.row)));
  d.block.style.transform='translateY('+((d.note.pitch-d.pitch)*d.row)+'px)';
  d.block.dataset.dragPitch=pname(d.pitch);
});
function finishPitchDrag(e,commit){
  const d=pitchDrag;
  if (!d || e.pointerId!==d.id) return;
  pitchDrag=null;
  if (!d.moved) return;
  skipPitchClick=commit;
  d.block.classList.remove('pitch-dragging');
  d.block.style.transform='';
  delete d.block.dataset.dragPitch;
  if (commit && S.info?.gt===d.doc && d.pitch!==d.note.pitch) {
    gtCheckpoint();
    d.note.pitch=d.pitch;
    S.sel={l:'pitch',i:d.index,j:d.index};
    gtChanged();
  }
}
rollContent.addEventListener('pointerup',e=>finishPitchDrag(e,true));
rollContent.addEventListener('pointerleave',e=>{if(!pitchDrag?.moved)finishPitchDrag(e,false)});
rollContent.addEventListener('pointercancel',e=>finishPitchDrag(e,false));
rollContent.addEventListener('lostpointercapture',e=>finishPitchDrag(e,false));
rollContent.addEventListener('click',e=>{
  if(!skipPitchClick)return;
  skipPitchClick=false;
  e.preventDefault();
  e.stopImmediatePropagation();
},true);

let gtPast=[], gtFuture=[], gtDirty=false, gtSaving=null, gtVersion=0, audioSwitch=0;
const gtTracks=()=>[S.info.gt.words,S.info.gt.notes];
const RHYTHMS=[32,16,8,4,2,1].flatMap(denominator=>[false,true].map(dotted=>({
  label:'1/'+denominator+(dotted?'·':''), beats:4/denominator*(dotted?1.5:1)
})));
const newWordId = () => crypto.getRandomValues(new Uint32Array(4)).join('-');
const isPause=text=>['','SP','AP','<SP>','<AP>'].includes(text);
function durationPerBeat(){
  const bpm=Number(S.info?.song_bpm?.value);
  return bpm>0 ? 60/bpm : null;
}
function nearestRhythm(seconds){
  const beat=durationPerBeat();
  if (!beat) return null;
  return RHYTHMS.reduce((best,next)=>Math.abs(next.beats*beat-seconds)<Math.abs(best.beats*beat-seconds)?next:best);
}
function rhythmLabel(seconds){
  const rhythm=nearestRhythm(seconds);
  return rhythm ? (Math.abs(seconds-rhythm.beats*durationPerBeat())>.01?'≈':'')+rhythm.label : fmt(seconds)+' s';
}
function setRhythmPicker(seconds){
  const picker=$('#gtEdit').elements.rhythm;
  picker.replaceChildren(new Option(rhythmLabel(seconds),''));
  const beat=durationPerBeat();
  picker.disabled=!beat;
  if (beat) for(const rhythm of RHYTHMS) picker.add(new Option(rhythm.label,String(rhythm.beats)));
}
function midiFromName(value){
  if (value.trim()==='—') return 0;
  const match=value.trim().match(/^([A-G])([#♯b♭]?)(-?\d+)$/i);
  if (!match) return NaN;
  const [,name,accidental,octave]=match;
  const semitone={C:0,D:2,E:4,F:5,G:7,A:9,B:11}[name.toUpperCase()];
  return (Number(octave)+1)*12+semitone+('#♯'.includes(accidental)&&accidental?1:'b♭'.includes(accidental)&&accidental?-1:0);
}
function gtItem(){
  if (!S.info?.gt || !S.sel || !isSingle(S.sel)) return null;
  const doc=S.info.gt;
  const fromNote=S.sel.l==='pitch';
  const note=fromNote?doc.notes[S.sel.i]:null;
  const word=fromNote?doc.words.find(w=>w.word_id===note?.word_id):S.sel.l==='word'?doc.words[S.sel.i]:null;
  if (!word) return note ? {word:null,note} : null;
  return {word,note:note??doc.notes.find(n=>n.word_id===word.word_id)};
}
function gtRenderEditor(){
  const form=$('#gtEdit'), selected=gtItem();
  form.hidden=!selected;
  if (!selected) return;
  const {word,note}=selected;
  const interval = S.sel.l === 'pitch' ? note : word;
  form.elements.lyric.required = !!word;
  form.elements.lyric.value = word?.text ?? '';
  form.elements.lyric.placeholder = word ? '' : '未关联歌词';
  form.elements.midi.value=note?.pitch??0;
  form.elements.name.value=note?.pitch?pname(note.pitch):'—';
  form.elements.start.value=interval.start.toFixed(3);
  form.elements.end.value=interval.end.toFixed(3);
  setRhythmPicker(interval.end-interval.start);
}
function gtCheckpoint(){
  if (gtPast.length >= 100) gtPast.shift();
  gtPast.push(JSON.stringify(gtTracks()));
  gtFuture=[];
}
function gtChanged(){
  // Playback and keyboard navigation expect a time-sorted list.
  const {words, notes} = S.info.gt;
  const track = isSingle(S.sel) && (S.sel.l === 'word' ? words : S.sel.l === 'pitch' ? notes : null);
  const selected = track && track[S.sel.i];
  for (const items of [words, notes]) items.sort((a,b) => a.start - b.start);
  if (selected) S.sel.i = S.sel.j = track.indexOf(selected);
  gtSaveStatus('pending','');
  gtDirty=true; gtVersion++; $('#liveStatus').textContent='有未保存修改';
  build(); renderAll();
}
function gtHistory(from,to){
  if (!S.info?.gt || !from.length) return;
  to.push(JSON.stringify(gtTracks()));
  [S.info.gt.words,S.info.gt.notes]=JSON.parse(from.pop());
  S.sel=null; gtChanged();
}
function gtSaveStatus(state, message){
  const status=$('#gtSaveStatus');
  status.dataset.state=state;
  status.textContent=message;
}
async function gtSave(manual=false){
  if (!S.info?.gt){
    if(manual)gtSaveStatus('error','请先选择切片');
    return true;
  }
  if (gtSaving) return gtSaving;
  if (!manual && !gtDirty) return true;
  gtSaveStatus('pending','正在保存…');
  const version=gtVersion, gt=structuredClone(S.info.gt);
  for (const track of ['words','notes']) gt[track].sort((a,b)=>a.start-b.start);
  gtSaving=(async()=>{
    try{
      const response = await fetch('/label/api/slice?' + new URLSearchParams(S.cur), {
        method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(gt)
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.error);
      S.info.gt._revision = result.revision;
      S.info.files.json = 'GT';
      renderHead();
      if (version!==gtVersion) {
        gtSaveStatus('pending','已保存，有新修改待保存');
        return false;
      }
      gtDirty=false;
      $('#liveStatus').textContent='';
      gtSaveStatus('success','✓ GT 已保存');
      return true;
    }catch(error){
      gtSaveStatus('error','保存失败：'+error.message);
      return false;
    }
  })();
  try {return await gtSaving;} finally {gtSaving=null;}
}
const editFields=$('#gtEdit').elements;
editFields.name.oninput=()=>{
  const midi=midiFromName(editFields.name.value);
  editFields.midi.value=Number.isInteger(midi)&&midi>=0&&midi<=127 ? midi : '';
};
editFields.midi.oninput=()=>{
  const midi=Number(editFields.midi.value);
  editFields.name.value=editFields.midi.value!==''&&Number.isInteger(midi)&&midi>0&&midi<=127 ? pname(midi) : '—';
};
function commitWordEdit(text,pitch,start,end) {
  const selected=gtItem();
  if (!selected) return false;
  if (!(start>=0 && end>start && end<=(P.audioDur||S.dur)+.001) ||
      (!text && selected.word) ||
      !Number.isInteger(pitch) || pitch<0 || pitch>127) {
    $('#liveStatus').textContent='请检查单字歌词、MIDI 值与起止时间'; return false;
  }
  let {word,note}=selected;
  // A pitch-only edit must not round the stored boundaries to the display precision.
  const interval = S.sel.l === 'pitch' ? note : word;
  if (+interval.start.toFixed(3) === start) start = interval.start;
  if (+interval.end.toFixed(3) === end) end = interval.end;
  const doc=S.info.gt;
  if (word && (S.sel.l==='word' || !note)) {
    const invalid = doc.notes.some(n => n.word_id === word.word_id &&
      (n.start === word.start ? start : n.start) >= (n.end === word.end ? end : n.end));
    if (invalid) { $('#liveStatus').textContent='请先调整字内音符的边界'; return false; }
  }
  gtCheckpoint();
  if (!word) {
    if (!text) {
      Object.assign(note, {pitch, start, end});
      gtChanged(); return true;
    }
    word={word_id:newWordId(), text, start, end};
    doc.words.push(word);
    note.word_id=word.word_id;
  }
  word.text = text;
  const linked = doc.notes.filter(n => n.word_id === word.word_id);
  if (S.sel.l === 'word' || !note) {
    const oldStart = word.start, oldEnd = word.end;
    Object.assign(word, {start, end});
    for (const n of linked) {
      if (n.start === oldStart) n.start = start;
      if (n.end === oldEnd) n.end = end;
    }
  } else {
    if (word.start === note.start) word.start = start;
    if (word.end === note.end) word.end = end;
  }
  if (isPause(text)) {
    doc.notes = doc.notes.filter(n => n.word_id !== word.word_id);
    const index=doc.words.indexOf(word);
    S.sel={l:'word',i:index,j:index};
  } else {
    const item=note ?? {word_id:word.word_id};
    item.pitch = pitch;
    if (S.sel.l === 'pitch' || !note) Object.assign(item, {start, end});
    if (!note) doc.notes.push(item);
    const index=doc.notes.indexOf(item);
    S.sel={l:'pitch',i:index,j:index};
  }
  gtChanged(); return true;
}
$('#gtEdit').onsubmit=e=>{
  e.preventDefault();
  commitWordEdit(editFields.lyric.value.trim(),editFields.midi.value===''?NaN:Number(editFields.midi.value),
    Number(editFields.start.value),Number(editFields.end.value));
};
editFields.rhythm.onchange=()=>{
  const beat=durationPerBeat(), value=Number(editFields.rhythm.value);
  if (!beat || !value) return;
  const start=Number(editFields.start.value),end=Math.round((start+value*beat)*1000)/1000;
  if (!commitWordEdit(editFields.lyric.value.trim(),editFields.midi.value===''?NaN:Number(editFields.midi.value),start,end)) gtRenderEditor();
};
$('#gtWord').onclick=()=>{
  const doc=S.info?.gt;
  if (!doc) return;
  const span=selSpan(),start=span?.start??P.pos(),end=Math.min(span&&span.end>start?span.end:start+.25,S.dur);
  if (end<=start) return;
  gtCheckpoint();
  const index=doc.notes.length,word_id=newWordId();
  doc.words.push({word_id,text:'字',start,end});
  doc.notes.push({word_id,pitch:60,start,end});
  S.sel={l:'pitch',i:index,j:index};
  gtChanged(); editFields.lyric.focus(); editFields.lyric.select();
};
$('#gtDelete').onclick=()=>{
  const selected=gtItem(); if (!selected) return;
  gtCheckpoint();
  const doc=S.info.gt;
  if (!selected.word) {
    doc.notes.splice(doc.notes.indexOf(selected.note),1);
    S.sel=null; gtChanged(); return;
  }
  const linked = doc.notes.filter(n => n.word_id === selected.word.word_id);
  if (S.sel.l === 'pitch' && linked.length > 1) {
    doc.notes.splice(doc.notes.indexOf(selected.note), 1);
  } else {
    doc.words.splice(doc.words.indexOf(selected.word), 1);
    doc.notes = doc.notes.filter(n => n.word_id !== selected.word.word_id);
  }
  S.sel=null; gtChanged();
};
$('#gtUndo').onclick=()=>gtHistory(gtPast,gtFuture);
$('#gtRedo').onclick=()=>gtHistory(gtFuture,gtPast);
$('#gtSave').onclick=()=>gtSave(true);
async function switchGtAudio(){
  if (!S.info) return;
  const info=S.info, seq=++audioSwitch, position=P.pos();

  P.stop(); S.f0=null;
  $('#liveStatus').textContent='正在加载音频';
  try{
    const audio=await P.readAudio(info);
    if (S.info!==info || seq!==audioSwitch) return;
    P.unload(); P.installAudio(audio); P.seek(audio.clipRange?.[0] ?? position); build(); renderAll();
    $('#liveStatus').textContent='';
    if ($('#chkF0').checked) computeF0();
  }catch(error){if(S.info===info&&seq===audioSwitch)$('#liveStatus').textContent=error.message;}
}
$('#gtAudio').onchange=switchGtAudio;

window.addEventListener('beforeunload',event=>{
  if (gtDirty || gtSaving) { event.preventDefault(); event.returnValue=''; }
});
window.addEventListener('keydown',event=>{
  if (!editingLabels || !(event.ctrlKey||event.metaKey) || event.target.closest?.('input,select,textarea')) return;
  const key=event.key.toLowerCase();
  if (!['z','y'].includes(key)) return;
  event.preventDefault();
  if(key==='y'||event.shiftKey) gtHistory(gtFuture,gtPast); else gtHistory(gtPast,gtFuture);
});

$('#content').addEventListener('click', async event => {
  const key = event.target.closest('[data-piano-midi]');
  if (!key) return;
  const ctx = P.ensureCtx();
  try {
    await ctx.resume();
    const at = ctx.currentTime;
    const tone = ctx.createOscillator(), gain = ctx.createGain();
    tone.type = 'triangle';
    tone.frequency.value = 440 * 2 ** ((Number(key.dataset.pianoMidi) - 69) / 12);
    gain.gain.setValueAtTime(0.001, at);
    gain.gain.linearRampToValueAtTime(0.13, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.35);
    tone.connect(gain);
    gain.connect(ctx.destination);
    tone.onended = () => { tone.disconnect(); gain.disconnect(); };
    tone.start(at);
    tone.stop(at + 0.36);
  } catch (error) {
    $('#liveStatus').textContent = error.message;
  }
});

function configureEditor(mode) {
  const link = $('#modeLink');
  link.hidden = false;
  link.dataset.mode = mode;
  if (!editingLabels) return;
  link.href = '/';
  link.textContent = '只读查看';
  document.body.classList.add('editing');
  document.title = $('h1').textContent = mode === 'clip' ? 'SVS 分片标注' : 'SVS 整曲标注';
  $('#gtTools').hidden = false;
  $('#legacyLink').hidden = mode !== 'song';
  $('#gtAudio').parentElement.hidden = mode === 'clip';
  $('#chkLoop').checked = true;
  $('#help p').textContent = '上下拖动音符调整音高，拖两端调整时间。选中后可在下方修改歌词、音名、MIDI 和时值。Ctrl+A 全选音符，↑ ↓ 移调，Ctrl+Z / Y 撤销和重做。每 15 秒及切换时保存已应用的修改。';
}

function prepareLabels(info) {
  const gt = info.gt;
  const first = gt.stem || gt.clips[0]?.id;
  if (first) $('#modeLink').href = '/#/' + encodeURIComponent(gt.song) + '/' + encodeURIComponent(first);
  S.src = 'json';
  gtPast = []; gtFuture = []; gtDirty = false;
  S.cur.stem = gt.stem || '整曲';
  $('#legacyLink').href = '/label/legacy?' + new URLSearchParams({song:gt.song});
  $('#sliceTitle').textContent = gt.song + ' / ' + S.cur.stem;
  // Older GT files can contain only pitch2word indices, or just time intervals.
  const ids = new Set();
  for (const word of gt.words) {
    if (!word.word_id || ids.has(word.word_id)) word.word_id = newWordId();
    ids.add(word.word_id);
  }
  gt.notes.forEach((note, i) => {
    const index = gt.pitch2word?.[i];
    if (Number.isInteger(index) && gt.words[index]) {
      note.word_id = gt.words[index].word_id;
    } else if (!ids.has(note.word_id)) {
      let best = 0;
      for (const word of gt.words) {
        const overlap = Math.min(word.end,note.end) - Math.max(word.start,note.start);
        if (overlap > best) { best = overlap; note.word_id = word.word_id; }
      }
    }
  });
}

function buildLabels(gt, L) {
  const interval=(entry,i,label)=>({...entry,i,label,dur:entry.end-entry.start});
  L.word=gt.words.map((w,i)=>({...interval(w,i,w.text),special:SPECIAL.has(w.text),phs:[],pitches:[]}));
  const owners=new Map(L.word.map(w=>[w.word_id,w]));
  L.pitch=gt.notes.map((n,i)=>{
    const word=owners.get(n.word_id);
    if (word) word.pitches.push(i);
    return {...interval(n,i,n.pitch),m:n.pitch,raw:n.pitch,owner:word?.i,ownerOk:!!word,
      lyrics:word?.label ?? ''};
  });
  L.sums.word=L.word.reduce((end,item)=>Math.max(end,item.end),0);
  L.sums.pitch=L.pitch.reduce((end,item)=>Math.max(end,item.end),0);
}

function renderLabelHeader(info, L) {
  const bpm = Number(info.song_bpm?.value);
  $('#sliceFiles').textContent = info.files.json;
  $('#durRow').textContent = [
    bpm > 0 ? bpm + ' BPM' : 'BPM 未知',
    L.word.length + ' 字', L.pitch.length + ' 音符',
    P.audioDur ? fmt(P.audioDur) + ' s' : '音频加载中',
    info.qq_slice ? '原曲起点 ' + fmt(info.gt.source_start) + ' s' : info.gt.clips.length + ' 段人声'
  ].join(' · ');
  $('#notices').replaceChildren();
}

async function readLabelAudio(info) {
  const ctx = P.ensureCtx(), sr = ctx.sampleRate;
  async function decode(url) {
    const response = await fetch(url);
    if (!response.ok) throw Error('无法加载 ' + url);
    return ctx.decodeAudioData(await response.arrayBuffer());
  }
  const gt = info.gt;
  let buf;
  if (!info.qq_slice && $('#gtAudio').value === 'original') {
    buf = await decode('/label/music/' + encodeURIComponent(gt.song));
  } else {
    const end = gt.clips.reduce((time, clip) => Math.max(time,clip.end), 0);
    buf = ctx.createBuffer(1, Math.ceil(end * sr), sr);
    const channel = buf.getChannelData(0);
    for (const clip of gt.clips) {
      if (S.info !== info || (!info.qq_slice && $('#gtAudio').value !== 'vocal')) break;
      const path = clip.audio.split('/').map(encodeURIComponent).join('/');
      const audio = await decode('/data/' + path);
      const start = Math.round(clip.start * sr), stop = Math.round(clip.end * sr);
      channel.set(audio.getChannelData(0).subarray(0, stop - start), start);
    }
  }
  return {buf, sr, audioDur:buf.duration, chan:buf.getChannelData(0)};
}

$('#gtExport').onclick = () => {
  const gt = S.info?.gt;
  if (!gt) return;
  // Share a portable score without the dataset root, review history or audio paths.
  const score = {version:1, song:gt.song, stem:gt.stem, bpm:S.info.song_bpm?.value,
    words:gt.words, notes:gt.notes, pitch2word:S.L.pitch.map(p=>p.owner ?? null)};
  if (!score.notes.length) { $('#liveStatus').textContent = '没有可导出的音符'; return; }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(score)], {type:'application/json'}));
  link.download = [gt.song,gt.stem,'studio.json'].filter(Boolean).join('.');
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};

if (editingLabels) setInterval(() => {
  if (gtDirty && !pitchDrag && !noteResize) gtSave();
}, 15000);

init();
