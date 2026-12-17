'use strict';
const $ = id => document.getElementById(id);
const canvas = $('timeline'), ctx = canvas.getContext('2d'), audio = $('music');
let doc, selected, dragging, looping, peaks, loadToken = 0, editVersion = 0;
let past = [], future = [], dirty = false, saving = false, lastDraw = 0;
let auditionEnd = null, toneContext, tone, stemClip = null;
const font = '14px sans-serif';
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const round = x => Math.round(x * 1000) / 1000;
const width = () => canvas.clientWidth;
const view = () => +$('zoom').value;
const offset = () => +$('scroll').value;
const duration = () => Number.isFinite(audio.duration) ? audio.duration : Infinity;
const status = text => $('status').textContent = text;
const gutter = 56, rollTop = 158, canvasHeight = 510;
const chromatic = ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
const noteName = pitch => chromatic[pitch % 12] + (Math.floor(pitch / 12) - 1);
const xAt = t => gutter + (t - offset()) * (width() - gutter) / view();
let pitchMin = 48, pitchMax = 72, rowHeight = 12;
const midiY = pitch => rollTop + (pitchMax - pitch) * rowHeight;
function fitPitchRange() {
  if (dragging) return;
  const pitches = doc.notes
    .filter(n => n.end > offset() && n.start < offset() + view())
    .map(n => n.pitch);
  if (current() && selected.track === 'notes') pitches.push(current().pitch);
  pitchMin = pitches.length ? Math.max(0,Math.min(...pitches)-3) : 48;
  pitchMax = pitches.length ? Math.min(127,Math.max(...pitches)+3) : 72;
  while (pitchMax-pitchMin<17) {
    if (pitchMin>0) pitchMin--;
    if (pitchMax<127) pitchMax++;
  }
  rowHeight = (canvasHeight-rollTop)/(pitchMax-pitchMin+1);
}
const current = () => selected && doc?.[selected.track]?.[selected.index];
const snapshot = () => JSON.stringify([doc.words, doc.notes, doc.reviewed]);
function checkpoint() {
  past.push(snapshot());
  if (past.length > 60) past.shift();
  future = [];
}
function changed() { dirty = true; editVersion++; status('有未保存修改'); renderEditor(); draw(); }
function history(from, to) {
  if (!from.length) return;
  to.push(snapshot());
  [doc.words, doc.notes, doc.reviewed] = JSON.parse(from.pop());
  selected = null;
  changed();
}
function draw() {
  const w = width(), h = canvasHeight, scale = devicePixelRatio;
  if (w<=gutter) return;
  if (canvas.width !== Math.round(w * scale) || canvas.height !== Math.round(h * scale)) {
    canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
  }
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.font = font;
  const rect = (x,y,a,b,color) => { ctx.fillStyle = color; ctx.fillRect(x,y,a,b); };
  const text = (s,x,y,color='#cedcf0') => { ctx.fillStyle=color; ctx.fillText(s,x,y); };
  for (let t=Math.ceil(offset()); t<=offset()+view(); t++) {
    const x=xAt(t);
    rect(x,22,1,h-22,t%5 ? '#273345':'#455a73');
    if (view()<=12 || t%5===0) text(t+'s',x+4,17);
  }
  if (!doc) return;
  if (peaks) {
    ctx.strokeStyle='#80b9da'; ctx.beginPath();
    for (let i=gutter;i<w;i++) {
      const t=offset()+(i-gutter)*view()/(w-gutter);
      const block=Math.floor(t*peaks.rate);
      const a=peaks.values[block] || 0;
      ctx.moveTo(i,70-a*42); ctx.lineTo(i,70+a*42);
    }
    ctx.stroke();
  }
  function block(item,y,h,color,label='',active=false) {
    const a=xAt(item.start), b=xAt(item.end);
    if (b<gutter || a>w) return;
    rect(a,y,Math.max(2,b-a-1),h,color);
    if (active) {
      rect(a,y,3,h,'#f5cf81'); rect(b-3,y,3,h,'#f5cf81');
    }
    if (b-a>18) {
      ctx.save(); ctx.beginPath(); ctx.rect(a,y,b-a,h); ctx.clip();
      text(label,a+4,y+Math.min(h-2,17)); ctx.restore();
    }
  }
  for (const clip of doc.clips) block(clip,114,17,'#344860',clip.id);
  for (const item of doc.reviewed) block(item,133,4,'#82d9ad');
  fitPitchRange();
  for (let pitch=pitchMax;pitch>=pitchMin;pitch--) {
    const y=midiY(pitch), black=chromatic[pitch%12].includes('♯');
    rect(gutter,y,w-gutter,rowHeight,black?'#111b28':'#1b2939');
    rect(0,y,gutter-1,rowHeight,black?'#28384b':'#d9e3ee');
    rect(0,y+rowHeight-1,w,1,pitch%12===0?'#5d728b':'#29384b');
    if (rowHeight>=11 || pitch%12===0) {
      ctx.font='11px sans-serif';
      text(noteName(pitch),7,y+Math.min(rowHeight-1,11),black?'#e2ecfa':'#182637');
    }
  }
  ctx.font=font;
  for (let t=Math.ceil(offset());t<=offset()+view();t++) {
    rect(xAt(t),rollTop,1,h-rollTop,t%5===0?'#506781':'#2c3d50');
  }
  ctx.save();
  ctx.beginPath(); ctx.rect(gutter,0,w-gutter,h); ctx.clip();
  ctx.font=Math.min(13,Math.max(8,Math.floor(rowHeight)-3))+'px sans-serif';
  doc.notes.forEach((item,i)=>{
    const active=selected?.track==='notes' && selected.index===i;
    if (item.end<=offset() || item.start>=offset()+view()) return;
    const words=noteLyrics(item);
    block(item,midiY(item.pitch)+1,Math.max(2,rowHeight-2),active?'#426eae':'#27675c',words || noteName(item.pitch),active);
  });
  rect(xAt(previewTime()),21,2,h-21,'#f2ba69');
  ctx.restore();
  rect(0,22,gutter-1,rollTop-22,'#1b2736');
  text('波形',7,73); text('切片',7,128); text('音高',7,151);
}
function noteLyrics(note) {
  return doc.words.filter(w=>w.start<note.end-.001 && w.end>note.start+.001 &&
    !['SP','AP','<SP>','<AP>'].includes(w.text)).map(w=>w.text).join('');
}
function derived(word) {
  if (!word || ['SP','AP','<SP>','<AP>'].includes(word.text)) return [];
  return doc.notes.flatMap(n=>{
    const start=Math.max(word.start,n.start),end=Math.min(word.end,n.end);
    return end-start>1e-6 ? [{start,end,pitch:n.pitch}] : [];
  }).sort((a,b)=>a.start-b.start);
}
function renderEditor() {
  const item=current();
  const wordPicker=$('editWord');
  wordPicker.replaceChildren(new Option('编辑附近歌词…',''));
  const t=item?.start??previewTime();
  const end=item?.end??t;
  const words=doc?.words.map((word,index)=>({word,index}))
    .filter(({word})=>word.end>t-1 && word.start<end+1)
    .sort((a,b)=>a.word.start-b.word.start)??[];
  for (const {word,index} of words) {
    const label=word.text+' · '+round(word.start)+'–'+round(word.end)+' s';
    wordPicker.add(new Option(label,String(index)));
  }
  if (item && selected.track==='words') wordPicker.value=String(selected.index);
  const noteSelected=Boolean(item && selected.track==='notes');
  $('playNote').hidden=!noteSelected;
  $('toneNote').hidden=!noteSelected;
  $('undo').disabled=!past.length;
  $('redo').disabled=!future.length;
  $('editor').style.display=item?'flex':'none';
  $('notes').textContent='选择字或音符。';
  if (!item) return;
  const word=selected.track==='words';
  $('valueLabel').firstChild.nodeValue=word?'歌词 / SP ':'MIDI ';
  $('value').value=word?item.text:item.pitch;
  $('start').value=round(item.start); $('end').value=round(item.end);
  $('notes').textContent=word
    ? derived(item).map(n=>`${noteName(n.pitch)} · MIDI ${n.pitch} · ${round(n.end-n.start)} 秒`).join('   ') || '该区间无音符'
    : `${noteName(item.pitch)} · MIDI ${item.pitch} · ${round(item.end-item.start)} 秒`;
}
function pointer(e) {
  const r=canvas.getBoundingClientRect(), x=e.clientX-r.left,y=e.clientY-r.top;
  return {x,y,t:offset()+(x-gutter)*view()/(width()-gutter)};
}
canvas.addEventListener('pointerdown',e=>{
  if (!doc) return;
  const p=pointer(e);
  if (p.x<gutter) {
    if (p.y>=rollTop) playPitch(pitchMax-Math.floor((p.y-rollTop)/rowHeight),.25);
    return;
  }
  const track=p.y>=rollTop?'notes':null;
  const index=track ? doc[track].findIndex(item=>
    p.x>=xAt(item.start)-3 && p.x<=xAt(item.end)+3 &&
    (p.y>=midiY(item.pitch) && p.y<midiY(item.pitch)+rowHeight)) : -1;
  if (index<0) {
    stopPreview(false);
    audio.currentTime=clamp(p.t,0,duration()); selected=null; renderEditor(); draw(); return;
  }
  selected={track,index};
  const item=current(), a=Math.abs(p.x-xAt(item.start)), b=Math.abs(p.x-xAt(item.end));
  dragging={point:p, original:{...item}, mode:Math.min(a,b)<=7?(a<=b?'start':'end'):'move', id:e.pointerId};
  canvas.setPointerCapture(e.pointerId);
  renderEditor(); draw();
});
canvas.addEventListener('pointermove',e=>{
  if (!dragging) {
    const p=pointer(e);
    const note=p.x>=gutter && p.y>=rollTop && doc?.notes.find(n=>
      n.start<=p.t && p.t<n.end && p.y>=midiY(n.pitch) && p.y<midiY(n.pitch)+rowHeight);
    $('noteHover').textContent=note ? (noteLyrics(note)?noteLyrics(note)+' · ':'')+noteName(note.pitch)+' · MIDI '+note.pitch+' · '+round(note.start)+'–'+round(note.end)+' s' : '';
    canvas.style.cursor=note?'pointer':'default';
    return;
  }
  const p=pointer(e), item=current(), d=dragging;
  if (!d.active && Math.hypot(p.x-d.point.x,p.y-d.point.y)<3) return;
  if (!d.active) { checkpoint(); d.active=true; }
  const delta=p.t-d.point.t, original=d.original;
  if (d.mode==='start') item.start=round(clamp(original.start+delta,0,original.end-.01));
  if (d.mode==='end') item.end=round(clamp(original.end+delta,original.start+.01,duration()));
  if (d.mode==='move') {
    const shift=clamp(delta,-original.start,duration()-original.end);
    item.start=round(original.start+shift); item.end=round(original.end+shift);
    if (selected.track==='notes') item.pitch=clamp(original.pitch+Math.round((d.point.y-p.y)/rowHeight),0,127);
  }
  changed();
});
function stopDrag() { dragging=null; draw(); }
canvas.addEventListener('pointerleave',()=>{ $('noteHover').textContent=''; });
canvas.addEventListener('pointerup',()=>{
  const clicked=dragging && !dragging.active && selected?.track==='notes';
  stopDrag();
  if (clicked) startPreview(current(),true);
});
canvas.addEventListener('lostpointercapture',stopDrag);
$('editWord').onchange=()=>{
  const value=$('editWord').value;
  if (value==='') return;
  selected={track:'words',index:Number(value)};
  renderEditor(); draw();
  $('value').focus();
};
$('apply').onclick=()=>{
  const item=current();
  if (!item) return;
  const start=+$('start').value,end=+$('end').value,value=$('value').value.trim();
  const isWord=selected.track==='words';
  if (!(start>=0 && end>start && end<=duration()+.02) ||
      !value || (isWord ? !/^(\p{Script=Han}|<?[SA]P>?)$/u.test(value) : !(Number.isInteger(+value)&&+value>=0&&+value<=127))) {
    status('检查时间范围、单字标签或 MIDI 音高'); return;
  }
  checkpoint();
  Object.assign(item,{start,end,[isWord?'text':'pitch']:isWord?value:+value});
  changed();
};
$('remove').onclick=()=>{
  if (!current()) return;
  checkpoint(); doc[selected.track].splice(selected.index,1); selected=null; changed();
};
function add(track) {
  const start=previewTime();
  if (!doc || start>=duration()) return;
  checkpoint();
  const end=Math.min(start+.25,duration());
  doc[track].push({start,end,...(track==='words'?{text:'SP'}:{pitch:60})});
  selected={track,index:doc[track].length-1}; changed(); $('value').focus();
}
$('addWord').onclick=()=>add('words'); $('addNote').onclick=()=>add('notes');
$('review').onclick=()=>{
  const item=current(); if (!item) return;
  checkpoint(); doc.reviewed.push({start:item.start,end:item.end}); changed();
};
$('undo').onclick=()=>history(past,future); $('redo').onclick=()=>history(future,past);
$('play').onclick=()=>{
  if (preview || previewPending) { stopPreview(); return; }
  if (!doc || !Number.isFinite(duration()) || audio.currentTime>=duration()) return;
  startPreview({start:audio.currentTime,end:duration()},false);
};
$('loop').onclick=()=>{
  stopPreview(false);
  auditionEnd=null;
  if (looping) { looping=null; $('loop').textContent='循环选中区间'; return; }
  const item=current(); if (!item) return;
  looping={start:item.start,end:item.end}; audio.currentTime=item.start; audio.play();
  $('loop').textContent='停止循环';
};
$('vocal').onclick=()=>{
  const t=current()?.start??previewTime();
  stopPreview(false);
  const clip=doc?.clips.find(c=>c.start<=t && t<c.end);
  if (!clip) { status('此处没有分离人声切片'); return; }
  audio.pause();
  const stem=$('stem'); stem.pause(); stemClip=clip; stem.hidden=false;
  audio.currentTime=t;
  stem.src='/data/'+clip.audio.split('/').map(encodeURIComponent).join('/');
  stem.onloadedmetadata=()=>{ stem.currentTime=t-clip.start; stem.play(); };
};
function setScroll() { $('scroll').max=Math.max(0,(Number.isFinite(audio.duration)?audio.duration:0)-view()); draw(); }
audio.onloadedmetadata=setScroll;
audio.addEventListener('play',()=>{ stopPreview(false); $('stem').pause(); });
$('stem').addEventListener('seeked',draw);
audio.addEventListener('seeked',draw); $('zoom').onchange=setScroll; $('scroll').oninput=draw;
$('follow').onclick=()=>{ $('scroll').value=clamp(previewTime()-view()/2,0,+$('scroll').max); draw(); };
function frame(t) {
  if (auditionEnd!==null && audio.currentTime>=auditionEnd) {
    audio.pause();
    audio.currentTime=auditionEnd;
    auditionEnd=null;
    draw();
  }
  if (preview) {
    if (!preview.loop && toneContext.currentTime>=preview.when+preview.length) stopPreview();
    draw();
  }
  if (looping && !audio.paused && audio.currentTime>=looping.end) audio.currentTime=looping.start;
  if ((!audio.paused || !$('stem').paused) && t-lastDraw>40) { draw(); lastDraw=t; }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
new ResizeObserver(draw).observe(canvas);
async function get(url, options) {
  const r=await fetch(url,options); if (!r.ok) throw Error(await r.text());
  return r.json();
}
async function save() {
  if (!doc || saving) return;
  saving=true;
  const version=editVersion;
  try {
    const payload={...doc,words:[...doc.words].sort((a,b)=>a.start-b.start),notes:[...doc.notes].sort((a,b)=>a.start-b.start)};
    const result=await get('/label/api/slice?song='+encodeURIComponent(doc.song),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    if (doc.song === payload.song) doc._revision=result.revision;
    if (version===editVersion && doc.song === payload.song) { dirty=false; status('GT 已保存'); }
  } catch(e) { status('保存失败：'+e.message); }
  finally { saving=false; }
}
$('save').onclick=save;
setInterval(()=>{ if (dirty && !dragging) save(); },15000);
async function waveform(url,token) {
  const context=new AudioContext();
  try {
    const data=await context.decodeAudioData(await (await fetch(url)).arrayBuffer());
    if (token!==loadToken) return;
    const channel=data.getChannelData(0), hop=Math.max(1,Math.round(data.sampleRate/240));
    const values=new Float32Array(Math.ceil(channel.length/hop));
    for (let i=0;i<channel.length;i++) {
      const k=Math.floor(i/hop); values[k]=Math.max(values[k],Math.abs(channel[i]));
    }
    peaks={values,rate:data.sampleRate/hop}; draw();
  } finally { await context.close(); }
}
async function load(song) {
  if (dirty) { await save(); if (dirty) { $('songs').value=doc.song; return; } }
  const token=++loadToken;
  try {
    const next=(await get('/label/api/slice?song='+encodeURIComponent(song))).gt;
    if (dirty) { $('songs').value=doc.song; return; }
    if (token!==loadToken) return;
    stopPreview(false); vocalBuffers.clear(); doc=next; selected=null; looping=null; auditionEnd=null; peaks=null; past=[]; future=[];
    $('stem').pause(); stemClip=null; $('stem').hidden=true; $('scroll').value=0;
    document.querySelector('header a').href='/label#/'+encodeURIComponent(song)+'/整曲';
    audio.src='/label/music/'+encodeURIComponent(song); renderClips(); renderEditor(); draw(); status(doc.word_notes?'已加载人工标注':'已加载管线预标注');
    waveform(audio.src,token).catch(()=>{ if(token===loadToken) status('波形解码失败，可继续试听与标注'); });
  } catch(e) { status('打开失败：'+e.message); }
}
$('songs').onchange=()=>load($('songs').value);
window.addEventListener('beforeunload',e=>{ if(dirty){e.preventDefault();e.returnValue='';} });
async function listSongs() {
  const ids=[];
  while (true) {
    const page=await get('/label/api/songs?limit=1000&offset='+ids.length);
    ids.push(...page.songs);
    if (!page.songs.length || ids.length>=page.total) return ids;
  }
}
listSongs().then(songs=>{
  $('songs').replaceChildren(...songs.map(song=>new Option(song,song)));
  const query=new URLSearchParams(location.search).get('song');
  const example=songs.includes(query)?query:songs[0];
  if (example) { $('songs').value=example; load(example); }
  else status('没有找到歌曲');
}).catch(e=>status(e.message));
$('splitNote').onclick=()=>{
  const item=current(), t=round(previewTime());
  if (!item || selected.track!=='notes' || t-item.start<.01 || item.end-t<.01) {
    status('先选中音符，再把播放头移到音符内部'); return;
  }
  checkpoint();
  const right={...item,start:t};
  item.end=t;
  doc.notes.splice(selected.index+1,0,right);
  changed();
};

$('playNote').onclick=()=>{
  const note=current();
  if (!note || selected.track!=='notes') return;
  stopPreview(false);
  $('stem').pause();
  if (tone) { tone.stop(); tone=null; }
  looping=null;
  $('loop').textContent='循环选中区间';
  audio.currentTime=note.start;
  auditionEnd=Math.min(note.end,duration());
  audio.play().catch(()=>{ auditionEnd=null; status('原曲播放失败'); });
};
async function playPitch(pitch, seconds) {
  if (pitch<0 || pitch>127) return;
  stopPreview(false);
  audio.pause();
  auditionEnd=null;
  $('stem').pause();
  try {
    toneContext ??= new AudioContext();
    await toneContext.resume();
    if (tone) tone.stop();
    const oscillator=toneContext.createOscillator(), gain=toneContext.createGain();
    const now=toneContext.currentTime, length=Math.max(.025,seconds);
    oscillator.frequency.value=440*2**((pitch-69)/12);
    gain.gain.setValueAtTime(0,now);
    gain.gain.linearRampToValueAtTime(.18,now+.008);
    gain.gain.setValueAtTime(.18,now+length-.012);
    gain.gain.linearRampToValueAtTime(0,now+length);
    oscillator.connect(gain); gain.connect(toneContext.destination);
    oscillator.onended=()=>{ if (tone===oscillator) tone=null; oscillator.disconnect(); gain.disconnect(); };
    tone=oscillator;
    oscillator.start(now); oscillator.stop(now+length);
  } catch(e) { status('MIDI 试听失败：'+e.message); }
}
$('toneNote').onclick=()=>{
  const note=current();
  if (note && selected.track==='notes') playPitch(note.pitch,note.end-note.start);
};
window.addEventListener('keydown',event=>{
  if (event.target.closest?.('input, textarea, select, [contenteditable]')) return;
  const key=event.key.toLowerCase();
  if (!event.ctrlKey && !event.metaKey && !event.altKey && current() && selected.track==='notes') {
    if (['arrowup','arrowdown'].includes(key)) {
      event.preventDefault();
      const note=current(), next=clamp(note.pitch+(key==='arrowup'?1:-1),0,127);
      if (next!==note.pitch) {
        checkpoint(); note.pitch=next; changed(); playPitch(next,.18);
      }
      return;
    }
    if (key==='enter' && (event.target===document.body || event.target===canvas)) {
      event.preventDefault();
      $('toneNote').click();
      return;
    }
  }
  if (!(event.ctrlKey || event.metaKey) || event.altKey || !['z','y'].includes(key)) return;
  event.preventDefault();
  if (key==='y' || event.shiftKey) history(future,past);
  else history(past,future);
});

$('songFilter').oninput=()=>{
  const query=$('songFilter').value.trim().toLowerCase();
  for (const option of $('songs').options) option.hidden=!option.value.toLowerCase().includes(query);
};
function renderClips() {
  $('clipList').replaceChildren(...doc.clips.map(clip=>{
    const button=document.createElement('button');
    button.textContent=clip.id+' · '+clip.start.toFixed(2)+'–'+clip.end.toFixed(2)+' s';
    button.onclick=()=>{
      stopPreview(false);
      audio.pause();
      auditionEnd=null;
      looping=null;
      $('loop').textContent='循环选中区间';
      audio.currentTime=clip.start;
      $('scroll').value=clamp(clip.start-.4,0,+$('scroll').max);
      selected=null;
      renderEditor();
      draw();
    };
    return button;
  }));
}


// Both tracks use the same AudioContext clock. Place each clip and MIDI event
// on an interval-relative buffer so looping never accumulates timing drift.
const vocalBuffers=new Map();
let preview=null, previewPending=false, previewRequest=0, previewSelection=null;

function previewTime() {
  if (!preview) {
    const stem=$('stem');
    return stemClip && !stem.paused ? stemClip.start+stem.currentTime : audio.currentTime;
  }
  const elapsed=Math.max(0,toneContext.currentTime-preview.when);
  return preview.start+(preview.loop?elapsed%preview.length:Math.min(elapsed,preview.length));
}

function stopPreview(keepPosition=true) {
  previewRequest++;
  previewPending=false;
  if (!preview) return;
  const t=previewTime();
  preview.node.stop();
  preview=null;
  if (keepPosition && Number.isFinite(duration())) audio.currentTime=t;
  $('stopPreview').textContent='停止试听';
  draw();
}

function fetchVocal(clip) {
  if (!vocalBuffers.has(clip.audio)) {
    const path=clip.audio.split('/').map(encodeURIComponent).join('/');
    vocalBuffers.set(clip.audio,fetch('/data/'+path).then(response=>{
      if (!response.ok) throw Error('分离人声读取失败');
      return response.arrayBuffer();
    }).then(data=>toneContext.decodeAudioData(data)).catch(error=>{
      vocalBuffers.delete(clip.audio);
      throw error;
    }));
  }
  return vocalBuffers.get(clip.audio);
}

async function startPreview(interval, loop) {
  stopPreview(false);
  if (!doc || !interval) return;
  const request=previewRequest, start=interval.start, end=Math.min(interval.end,duration());
  if (!(end>start && Number.isFinite(end))) return;
  previewSelection={interval,loop};
  previewPending=true;
  audio.pause();
  $('stem').pause();
  if (tone) { tone.stop(); tone=null; }
  const mode=$('listenMode').value;
  const clips=mode==='tone'?[]:doc.clips.filter(c=>c.end>start && c.start<end);
  const notes=mode==='vocal'?[]:(loop && 'pitch' in interval ? [interval] :
    doc.notes.filter(n=>n.end>start && n.start<end));
  if (!clips.length && !notes.length) {
    previewPending=false;
    status(mode==='vocal'?'选区没有分离人声':'选区没有可试听的标注');
    return;
  }
  try {
    toneContext ??= new AudioContext();
    await toneContext.resume();
    const decoded=await Promise.all(clips.map(fetchVocal));
    if (request!==previewRequest) return;
    const sr=toneContext.sampleRate;
    const buffer=toneContext.createBuffer(1,Math.max(1,Math.round((end-start)*sr)),sr);
    const samples=buffer.getChannelData(0);
    for (const [i,clip] of clips.entries()) {
      const source=decoded[i].getChannelData(0);
      const lo=Math.max(0,Math.round((clip.start-start)*sr));
      const hi=Math.min(samples.length,Math.round((clip.end-start)*sr));
      const offset=Math.round((start-clip.start)*sr);
      for (let k=lo;k<hi;k++) samples[k]+=(source[k+offset]||0)*(mode==='both' ? .75:1);
    }
    for (const note of notes) {
      const lo=Math.max(0,Math.round((note.start-start)*sr));
      const hi=Math.min(samples.length,Math.round((note.end-start)*sr));
      const step=2*Math.PI*440*2**((note.pitch-69)/12)/sr;
      for (let k=lo;k<hi;k++) {
        const envelope=Math.min(1,(k-lo)/(sr*.008),(hi-k)/(sr*.012));
        samples[k]+=.20*envelope*Math.sin((k-lo)*step);
      }
    }
    const node=toneContext.createBufferSource();
    node.buffer=buffer;
    node.loop=loop;
    node.connect(toneContext.destination);
    const when=toneContext.currentTime+.025;
    preview={node,when,start,length:buffer.duration,loop};
    previewPending=false;
    node.start(when);
    $('stopPreview').textContent=loop?'停止循环试听':'停止试听';
    draw();
  } catch(error) {
    if (request!==previewRequest) return;
    previewPending=false;
    status('试听失败：'+error.message);
  }
}
$('stopPreview').onclick=()=>{
  const t=previewTime();
  stopPreview(false);
  $('stem').pause();
  audio.pause();
  looping=null;
  auditionEnd=null;
  $('loop').textContent='循环选中区间';
  audio.currentTime=t;
  draw();
};
$('listenMode').onchange=()=>{
  if ((preview || previewPending) && previewSelection) {
    const {interval,loop}=previewSelection;
    startPreview(loop?interval:{start:previewTime(),end:interval.end},loop);
  }
};
