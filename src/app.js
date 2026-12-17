'use strict';
const $ = id => document.getElementById(id);
const STORE = 'pdf-sign.signatures';
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

// ---------- 알림 ----------
let toastTimer;
function toast(msg, isError = false) {
  $('toast').textContent = msg;
  $('toast').className = isError ? 'error' : '';
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, isError ? 8000 : 3500);
}

// ---------- pdf.js 워커 (파일 하나로 동작하도록 내장) ----------
let pdfWorker;
function getWorker() {
  if (pdfWorker) return pdfWorker;
  const src = $('workerSource').textContent;
  try {
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    pdfWorker = new pdfjsLib.PDFWorker({ port: new Worker(url) });
  } catch (e) {
    // 워커를 막아 둔 환경에서는 같은 화면에서 처리한다
    const s = document.createElement('script');
    s.textContent = src;
    document.head.append(s);
    pdfWorker = new pdfjsLib.PDFWorker();
  }
  return pdfWorker;
}

// ---------- 상태 ----------
let pdfBytes = null, pdfDoc = null, fileName = '', dirty = false, scale = 1;
let pages = [];        // {page, view(배율 1), el, canvas, visible, drawnScale, task}
let marks = [];        // {pg, sig, x, y, w, h, el}  좌표는 배율 1 기준
let selected = null;
let undoStack = [], redoStack = [], dragging = false, lastNudge = null;
let stamp = null, checkWidth = 16;   // 선택한 체크 표시, 마지막으로 쓴 체크 크기
let signatures = [];   // {id, data, w, h}

// ---------- PDF 열기 ----------
async function openFile(file) {
  if (!file) return;
  if (dirty && !confirm('저장하지 않은 서명이 있습니다. 다른 PDF를 열까요?')) return;
  let bytes, doc;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
    const check = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
    if (check.isEncrypted) {
      toast('암호가 걸렸거나 편집이 제한된 PDF라서 서명을 넣을 수 없습니다. 보호를 해제한 파일로 다시 열어 주세요.', true);
      return;
    }
    // pdf.js가 버퍼를 가져가므로 복사본을 넘긴다
    doc = await pdfjsLib.getDocument({ data: bytes.slice(), worker: getWorker(), isEvalSupported: false }).promise;
  } catch (e) {
    console.error(e);
    toast('PDF를 열 수 없습니다. 파일이 손상되었거나 PDF가 아닙니다.', true);
    return;
  }
  const list = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    list.push({ page, view: page.getViewport({ scale: 1 }), visible: false, drawnScale: 0 });
  }
  if (pdfDoc) pdfDoc.destroy();
  pdfBytes = bytes; pdfDoc = doc; fileName = file.name; pages = list; marks = []; selected = null; dirty = false;
  undoStack = []; redoStack = []; lastNudge = null;

  $('empty').hidden = true;
  $('pages').hidden = false;
  $('zoomBox').hidden = false;
  $('fileName').textContent = file.name;
  observer.disconnect();
  $('pages').replaceChildren(...pages.map((p, i) => {
    p.el = document.createElement('div');
    p.el.className = 'page';
    p.el.setAttribute('aria-label', `${i + 1}쪽`);
    p.canvas = document.createElement('canvas');
    p.el.append(p.canvas);
    return p.el;
  }));
  const widest = Math.max(...pages.map(p => p.view.width));
  setScale(clamp((main.clientWidth - 50) / widest, 0.3, 1.5));
  main.scrollTop = 0;
  pages.forEach(p => observer.observe(p.el));
  refresh();
}

const main = $('main');
const observer = new IntersectionObserver(entries => {
  for (const e of entries) {
    const p = pages.find(q => q.el === e.target);
    if (!p) continue;
    p.visible = e.isIntersecting;
    if (p.visible) draw(p);
    else if (p.drawnScale) { // 긴 문서에서 메모리를 아낀다
      p.task?.cancel(); p.canvas.width = p.canvas.height = 0; p.drawnScale = 0;
    }
  }
}, { root: main, rootMargin: '600px' });

async function draw(p) {
  if (p.drawnScale === scale) return;
  p.task?.cancel();
  p.drawnScale = scale;
  const vp = p.page.getViewport({ scale: scale * (window.devicePixelRatio || 1) });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  const task = p.task = p.page.render({ canvasContext: c.getContext('2d'), viewport: vp });
  try {
    await task.promise;
    if (p.task !== task) return;
    p.canvas.replaceWith(c);
    p.canvas = c;
  } catch (e) {
    if (e?.name !== 'RenderingCancelledException') { console.error(e); toast('일부 페이지를 표시하지 못했습니다.', true); }
  }
}

function setScale(s) {
  const ratio = main.scrollTop / (main.scrollHeight || 1);
  scale = clamp(s, 0.3, 3);
  $('zoomLabel').textContent = Math.round(scale * 100) + '%';
  for (const p of pages) {
    p.el.style.width = p.view.width * scale + 'px';
    p.el.style.height = p.view.height * scale + 'px';
    if (p.visible) draw(p);
  }
  marks.forEach(layout);
  main.scrollTop = ratio * main.scrollHeight;
}

// ---------- 실행 취소 ----------
const snapshot = () => marks.map(({ pg, sig, x, y, w, h }) => ({ pg, sig, x, y, w, h }));
function record(state = snapshot()) { // 바꾸기 직전의 상태를 남긴다
  undoStack.push(state);
  if (undoStack.length > 100) undoStack.shift();
  redoStack = [];
  lastNudge = null;
}
function travel(from, to) {
  if (!from.length || dragging) return;
  to.push(snapshot());
  const state = from.pop();
  select(null);
  marks.forEach(m => m.el.remove());
  marks = [];
  for (const s of state) addMark(s.pg, s.sig, s.x, s.y, s.w, s.h);
  lastNudge = null;
  dirty = marks.length > 0;
  refresh();
}
const undo = () => travel(undoStack, redoStack);
const redo = () => travel(redoStack, undoStack);

// ---------- 서명 배치 ----------
function currentPage() {
  const r = main.getBoundingClientRect();
  let best = pages[0], most = -1;
  for (const p of pages) {
    const b = p.el.getBoundingClientRect();
    const seen = Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top);
    if (seen > most) { most = seen; best = p; }
  }
  return best;
}

function addMark(pg, sig, x, y, w, h) {
  const m = { pg, sig, x, y, w, h };
  const el = m.el = document.createElement('div');
  el.className = 'mark';
  el.tabIndex = 0;
  const name = sig.check ? '체크' : '서명';
  el.setAttribute('aria-label', `${name}. 방향키로 이동, Delete로 삭제`);
  const img = new Image(); img.src = sig.data; img.alt = name; img.draggable = false;
  const tools = document.createElement('div'); tools.className = 'tools';
  const all = document.createElement('button'); all.textContent = '모든 페이지에 넣기';
  const del = document.createElement('button'); del.textContent = '삭제';
  all.onclick = () => copyToAll(m);
  del.onclick = () => removeMark(m);
  if (pages.length > 1 && !sig.check) tools.append(all);
  tools.append(del);
  const grip = document.createElement('div'); grip.className = 'grip';
  el.append(img, tools, grip);
  el.addEventListener('pointerdown', e => {
    if (e.target.closest('.tools') || e.button) return;
    e.preventDefault();
    el.focus({ preventScroll: true });
    select(m);
    startDrag(m, e, e.target === grip);
  });
  el.addEventListener('focus', () => select(m));
  pg.el.append(el);
  marks.push(m);
  dirty = true;
  layout(m);
  refresh();
  return m;
}

function layout(m) {
  const v = m.pg.view;
  m.w = Math.min(m.w, v.width, v.height * m.sig.w / m.sig.h);
  m.h = m.w * m.sig.h / m.sig.w;
  m.x = clamp(m.x, 0, v.width - m.w);
  m.y = clamp(m.y, 0, v.height - m.h);
  Object.assign(m.el.style, { left: m.x * scale + 'px', top: m.y * scale + 'px', width: m.w * scale + 'px', height: m.h * scale + 'px' });
  m.el.classList.toggle('small', m.w * scale < 60);
  m.el.classList.toggle('low', m.y * scale < 44);
  m.el.classList.toggle('right', (v.width - m.x) * scale < 220);
}

function startDrag(m, start, resizing) {
  const box = m.el.getBoundingClientRect();
  const dx = start.clientX - box.left, dy = start.clientY - box.top, w0 = m.w;
  const before = snapshot();
  let moved = false;
  dragging = true;
  const move = e => {
    if (e.pointerId !== start.pointerId) return;
    // 누르다 살짝 흔들린 것은 이동으로 보지 않는다
    if (!moved && Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) < 3) return;
    moved = true;
    if (resizing) {
      const byX = w0 + (e.clientX - start.clientX) / scale;
      const byY = (m.h0 + (e.clientY - start.clientY) / scale) * m.sig.w / m.sig.h;
      const v = m.pg.view;
      m.w = clamp(Math.max(byX, byY), m.sig.check ? 6 : 15, Math.min(v.width - m.x, (v.height - m.y) * m.sig.w / m.sig.h));
    } else {
      const over = pages.find(p => {
        const r = p.el.getBoundingClientRect();
        return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      });
      if (over && over !== m.pg) { m.pg = over; over.el.append(m.el); }
      const r = m.pg.el.getBoundingClientRect();
      m.x = (e.clientX - dx - r.left) / scale;
      m.y = (e.clientY - dy - r.top) / scale;
    }
    dirty = true;
    layout(m);
  };
  const stop = e => {
    if (e.pointerId !== start.pointerId) return;
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', stop);
    removeEventListener('pointercancel', stop);
    dragging = false;
    if (moved) {
      record(before);
      if (resizing && m.sig.check) checkWidth = m.w;
      refresh();
    }
  };
  m.h0 = m.h;
  addEventListener('pointermove', move);
  addEventListener('pointerup', stop);
  addEventListener('pointercancel', stop);
}

function select(m) {
  if (selected === m) return;
  selected?.el.classList.remove('on');
  selected = m;
  m?.el.classList.add('on');
}

function removeMark(m) {
  if (dragging) return;
  record();
  if (selected === m) select(null);
  m.el.remove();
  marks = marks.filter(x => x !== m);
  dirty = marks.length > 0;
  refresh();
}

function copyToAll(m) {
  let n = 0;
  for (const p of pages) {
    if (p === m.pg || marks.some(o => o.pg === p && o.sig === m.sig)) continue;
    if (!n) record();
    // 페이지 크기가 달라도 오른쪽 아래 기준 위치를 유지한다
    const x = p.view.width - (m.pg.view.width - m.x), y = p.view.height - (m.pg.view.height - m.y);
    addMark(p, m.sig, x, y, m.w, m.h);
    n++;
  }
  select(m);
  toast(n ? `${n}개 페이지에 같은 서명을 넣었습니다.` : '이미 모든 페이지에 이 서명이 있습니다.');
}

function placeSignature(sig) {
  if (!pages.length) { toast('먼저 PDF를 열어 주세요.'); return; }
  setStamp(null);
  record();
  const p = currentPage(), r = p.el.getBoundingClientRect(), mr = main.getBoundingClientRect();
  let w = Math.min(130, p.view.width * 0.4), h = w * sig.h / sig.w;
  if (h > 90) { h = 90; w = h * sig.w / sig.h; }
  const midY = (Math.max(r.top, mr.top) + Math.min(r.bottom, mr.bottom)) / 2;
  const m = addMark(p, sig, (p.view.width - w) / 2, (midY - r.top) / scale - h / 2, w, h);
  m.el.focus({ preventScroll: true });
  select(m);
}

// ---------- 체크 표시 ----------
const CHECKS = [['검정', '#111111'], ['파랑', '#1238a8'], ['빨강', '#c8201c']].map(([name, color]) => {
  const c = document.createElement('canvas');
  c.width = c.height = 300;
  const g = c.getContext('2d');
  g.strokeStyle = color; g.lineWidth = 38; g.lineCap = g.lineJoin = 'round';
  g.beginPath(); g.moveTo(40, 165); g.lineTo(115, 245); g.lineTo(260, 50); g.stroke();
  return { ...trimToSignature(c), check: true, name };
});

function setStamp(check) {
  if (check && !pages.length) { toast('먼저 PDF를 열어 주세요.'); return; }
  stamp = check;
  if (check) select(null);
  document.body.classList.toggle('stamping', !!check);
  [...$('checks').children].forEach((b, i) => b.setAttribute('aria-pressed', CHECKS[i] === check));
  refresh();
}

$('checks').append(...CHECKS.map(check => {
  const b = document.createElement('button');
  b.setAttribute('aria-pressed', 'false');
  const img = new Image(); img.src = check.data; img.alt = '';
  b.append(img, check.name);
  b.onclick = () => setStamp(stamp === check ? null : check);
  return b;
}));

let pressedMark = false;
main.addEventListener('pointerdown', e => { pressedMark = !!e.target.closest('.mark'); }, true);
main.addEventListener('click', e => {
  if (!stamp || pressedMark) return;
  const p = pages.find(q => q.el === e.target.closest('.page'));
  if (!p) return;
  const r = p.el.getBoundingClientRect(), w = checkWidth, h = w * stamp.h / stamp.w;
  record();
  addMark(p, stamp, (e.clientX - r.left) / scale - w / 2, (e.clientY - r.top) / scale - h / 2, w, h);
});

function refresh() {
  $('saveBtn').disabled = !marks.length;
  $('undoMark').disabled = !undoStack.length;
  $('redoMark').disabled = !redoStack.length;
  $('exportSig').disabled = $('sharedHint').hidden = !signatures.length;
  $('checkHint').textContent = stamp
    ? '문서에서 체크할 곳을 클릭하세요. 끝내려면 Esc를 누르거나 체크를 다시 누르세요.'
    : '색을 고른 뒤 문서를 클릭하면 그 자리에 ✓가 찍힙니다.';
  $('sigHint').textContent = !signatures.length
    ? '서명을 한 번 만들어 두면 다음에도 바로 쓸 수 있습니다.'
    : pdfDoc ? '서명을 누르면 보고 있는 페이지에 들어갑니다. 끌어서 옮기고, 모서리 점으로 크기를 바꾸세요.'
    : 'PDF를 열고 서명을 누르면 문서에 들어갑니다.';
}

// ---------- 저장 ----------
async function buildPdf() {
  const { PDFDocument, degrees } = PDFLib;
  const out = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const embedded = new Map();
  const outPages = out.getPages();
  for (const m of marks) {
    if (!embedded.has(m.sig)) embedded.set(m.sig, await out.embedPng(m.sig.data));
    // 화면 왼쪽 아래 모서리를 PDF 좌표로 변환 (회전·잘린 페이지 포함)
    const [x, y] = m.pg.view.convertToPdfPoint(m.x, m.y + m.h);
    outPages[pages.indexOf(m.pg)].drawImage(embedded.get(m.sig), {
      x, y, width: m.w, height: m.h, rotate: degrees(m.pg.page.rotate)
    });
  }
  return out.save({ updateFieldAppearances: false });
}

// 저장 창을 띄워 위치와 이름을 고르게 한다. 지원하지 않는 브라우저에서는 다운로드한다.
// 저장하면 안내 문구를, 사용자가 취소하면 null을 돌려준다.
async function saveAs(name, type, ext, makeData) {
  let handle = null;
  if (window.showSaveFilePicker) {
    try {
      handle = await showSaveFilePicker({ id: 'pdf-sign' + ext.slice(1), suggestedName: name, types: [{ accept: { [type]: [ext] } }] });
    } catch (e) {
      if (e.name === 'AbortError') return null;
      console.warn(e);
    }
  }
  const blob = new Blob([await makeData()], { type });
  if (handle) {
    const out = await handle.createWritable();
    try { await out.write(blob); await out.close(); }
    catch (e) { await out.abort().catch(() => {}); throw e; }
    return `저장했습니다: ${handle.name}`;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return `다운로드 폴더에 저장합니다: ${name}`;
}

let saving = false;
async function savePdf() {
  if (!marks.length || saving) return;
  saving = true;
  try {
    const msg = await saveAs(fileName.replace(/\.pdf$/i, '') + '_서명.pdf', 'application/pdf', '.pdf', buildPdf);
    if (msg) { dirty = false; toast(msg); }
  } catch (e) {
    console.error(e);
    toast('저장하지 못했습니다. 같은 이름의 파일이 다른 프로그램에서 열려 있으면 닫거나, 다른 이름으로 저장해 보세요.', true);
  }
  saving = false;
}

// ---------- 서명 백업 ----------
async function exportSignatures() {
  try {
    const msg = await saveAs('내서명_백업.json', 'application/json', '.json', () =>
      JSON.stringify({ app: 'pdf-sign', version: 1, signatures: signatures.map(({ data, w, h }) => ({ data, w, h })) }));
    if (msg) toast(msg);
  } catch (e) { console.error(e); toast('백업 파일을 저장하지 못했습니다.', true); }
}

async function importSignatures(file) {
  if (!file) return;
  const found = [];
  try {
    const backup = JSON.parse(await file.text());
    if (backup.app !== 'pdf-sign') throw new Error('not a backup');
    for (const s of backup.signatures) {
      if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(s.data)) throw new Error('bad image');
      const img = new Image(); img.src = s.data;
      await img.decode();
      found.push({ id: Date.now() + found.length, data: s.data, w: img.naturalWidth, h: img.naturalHeight });
    }
  } catch (e) {
    console.error(e);
    toast('서명 백업 파일이 아니거나 손상되어 불러올 수 없습니다.', true);
    return;
  }
  const fresh = found.filter((s, i) => !signatures.some(o => o.data === s.data) && found.findIndex(o => o.data === s.data) === i);
  signatures.push(...fresh);
  const kept = persist();
  renderSignatures();
  if (kept) toast(fresh.length ? `서명 ${fresh.length}개를 불러왔습니다.` : '백업의 서명이 이미 모두 있습니다.');
}

// ---------- 서명 보관함 ----------
function persist() {
  try { localStorage.setItem(STORE, JSON.stringify(signatures)); return true; }
  catch (e) { toast('서명을 이 브라우저에 보관하지 못했습니다. 지금은 쓸 수 있지만 창을 닫으면 사라집니다.', true); return false; }
}

function renderSignatures() {
  $('sigList').replaceChildren(...signatures.map(sig => {
    const box = document.createElement('div'); box.className = 'sig';
    const use = document.createElement('button'); use.className = 'use'; use.setAttribute('aria-label', '이 서명 넣기');
    const img = new Image(); img.src = sig.data; img.alt = '';
    use.append(img);
    use.onclick = () => placeSignature(sig);
    const del = document.createElement('button'); del.className = 'del'; del.textContent = '삭제';
    del.setAttribute('aria-label', '보관한 서명 삭제');
    del.onclick = () => {
      if (!confirm('보관한 서명을 삭제할까요?')) return;
      signatures = signatures.filter(s => s !== sig);
      persist(); renderSignatures();
    };
    box.append(use, del);
    return box;
  }));
  refresh();
}

// 여백을 잘라내고 적당한 크기의 PNG로 만든다
function trimToSignature(src) {
  const { width: W, height: H } = src;
  const d = src.getContext('2d').getImageData(0, 0, W, H).data;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (d[(y * W + x) * 4 + 3] > 12) {
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return null;
  const w = x1 - x0 + 1, h = y1 - y0 + 1, k = Math.min(1, 900 / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, x0, y0, w, h, 0, 0, c.width, c.height);
  return { id: Date.now(), data: c.toDataURL('image/png'), w: c.width, h: c.height };
}

// ---------- 서명 만들기 창 ----------
const pad = $('padCanvas'), pen = pad.getContext('2d');
let strokes = [], stroke = null, image = null, imageSig = null, mode = 'draw';

// 가우시안 평균. pin이면 양 끝점을 그대로 두어 획이 짧아지지 않게 한다
function blur(values, sigma, pin) {
  if (sigma < 0.3) return values;
  const n = values.length, r = Math.ceil(sigma * 3), k = [];
  for (let j = -r; j <= r; j++) k.push(Math.exp(-j * j / (2 * sigma * sigma)));
  const at = i => {
    if (i < 0) return pin ? 2 * values[0] - values[Math.min(-i, n - 1)] : values[0];
    if (i >= n) return pin ? 2 * values[n - 1] - values[Math.max(2 * n - 2 - i, 0)] : values[n - 1];
    return values[i];
  };
  const total = k.reduce((a, b) => a + b);
  return values.map((_, i) => {
    let sum = 0;
    for (let j = -r; j <= r; j++) sum += at(i + j) * k[j + r];
    return sum / total;
  });
}

// 입력점 [x, y, 굵기 비율]을 부드러운 잉크 모양으로 바꾼다
function inkPath(s, smooth) {
  const STEP = 3, raw = s.points, path = new Path2D();
  // 1. 같은 간격으로 다시 나눈다 (입력 속도에 따라 점이 몰리는 것을 없앤다)
  const xs = [raw[0][0]], ys = [raw[0][1]], fs = [raw[0][2]];
  let length = 0, next = STEP;
  for (let i = 1; i < raw.length; i++) {
    const [ax, ay, af] = raw[i - 1], [bx, by, bf] = raw[i], d = Math.hypot(bx - ax, by - ay);
    for (; next <= length + d; next += STEP) {
      const t = (next - length) / d;
      xs.push(ax + (bx - ax) * t); ys.push(ay + (by - ay) * t); fs.push(af + (bf - af) * t);
    }
    length += d;
  }
  const last = raw[raw.length - 1];
  if (length > next - STEP) { xs.push(last[0]); ys.push(last[1]); fs.push(last[2]); }
  // 2. 손떨림을 없앤다. 짧은 획은 모양이 뭉개지지 않게 약하게 한다
  const sigma = Math.min(smooth * 3.4, length / 8) / STEP;
  const X = blur(xs, sigma, true), Y = blur(ys, sigma, true), R = blur(fs, 14, false).map(f => f * s.width / 2);
  // 3. 원과 사각형을 한 번에 칠해 이음매 없는 선을 만든다
  for (let i = 0; i < X.length; i++) {
    path.moveTo(X[i] + R[i], Y[i]);
    path.arc(X[i], Y[i], R[i], 0, Math.PI * 2);
    if (!i) continue;
    const dx = X[i] - X[i - 1], dy = Y[i] - Y[i - 1], d = Math.hypot(dx, dy);
    if (!d) continue;
    const nx = -dy / d, ny = dx / d, a = R[i - 1], b = R[i];
    path.moveTo(X[i - 1] - nx * a, Y[i - 1] - ny * a);
    path.lineTo(X[i] - nx * b, Y[i] - ny * b);
    path.lineTo(X[i] + nx * b, Y[i] + ny * b);
    path.lineTo(X[i - 1] + nx * a, Y[i - 1] + ny * a);
    path.closePath();
  }
  return path;
}

let paintQueued = 0;
function paintPad() {
  cancelAnimationFrame(paintQueued); paintQueued = 0;
  const smooth = +$('smoothness').value;
  pen.clearRect(0, 0, pad.width, pad.height);
  for (const s of strokes) {
    const key = smooth + ':' + s.points.length;
    if (s.key !== key) { s.path = inkPath(s, smooth); s.key = key; }
    pen.fillStyle = s.color;
    pen.fill(s.path);
  }
  updateDialog();
}

// 펜은 누르는 힘, 마우스와 손가락은 속도에 따라 굵기가 조금씩 달라진다
function addPoint(s, e) {
  const [x, y] = padPoint(e), prev = s.points[s.points.length - 1];
  const d = prev ? Math.hypot(x - prev[0], y - prev[1]) : 0;
  if (prev && d < 0.5) return;
  let f = prev ? prev[2] : 1;
  if (e.pointerType === 'pen' && e.pressure > 0) f = 0.4 + e.pressure * 1.2;
  else if (prev && e.timeStamp > s.time) f = 1.1 - 0.4 * clamp(d / (e.timeStamp - s.time) / 6, 0, 1);
  s.time = e.timeStamp;
  s.points.push([x, y, f]);
}
const padPoint = e => {
  const r = pad.getBoundingClientRect();
  return [(e.clientX - r.left) * pad.width / r.width, (e.clientY - r.top) * pad.height / r.height];
};
pad.addEventListener('pointerdown', e => {
  if (e.button || stroke) return;
  e.preventDefault();
  try { pad.setPointerCapture(e.pointerId); } catch (_) {}
  stroke = { id: e.pointerId, color: document.querySelector('[name=color]:checked').value, width: $('penWidth').value * 2.5, points: [] };
  addPoint(stroke, e);
  strokes.push(stroke); paintPad();
});
pad.addEventListener('pointermove', e => {
  if (!stroke || e.pointerId !== stroke.id) return;
  const ev = e.getCoalescedEvents?.() || [];
  for (const c of ev.length ? ev : [e]) addPoint(stroke, c);
  if (!paintQueued) paintQueued = requestAnimationFrame(paintPad);
});
for (const t of ['pointerup', 'pointercancel']) pad.addEventListener(t, e => { if (stroke && e.pointerId === stroke.id) { stroke = null; paintPad(); } });
$('smoothness').oninput = paintPad;
$('undoBtn').onclick = () => { strokes.pop(); paintPad(); };
$('clearBtn').onclick = () => { strokes = []; paintPad(); };

function updateDialog() {
  $('undoBtn').disabled = $('clearBtn').disabled = !strokes.length;
  $('keepSig').disabled = mode === 'draw' ? !strokes.length : !imageSig;
}
function setMode(m) {
  mode = m;
  $('drawPane').hidden = m !== 'draw'; $('imagePane').hidden = m !== 'image';
  $('tabDraw').setAttribute('aria-pressed', m === 'draw'); $('tabImage').setAttribute('aria-pressed', m === 'image');
  updateDialog();
}

function processImage() {
  if (!image) return;
  const k = Math.min(1, 1600 / Math.max(image.width, image.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(image.width * k)); c.height = Math.max(1, Math.round(image.height * k));
  const g = c.getContext('2d', { willReadFrequently: true });
  if ($('removeBg').checked) {
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(image, 0, 0, c.width, c.height);
    const px = g.getImageData(0, 0, c.width, c.height), d = px.data;
    // 종이 색(가장 흔한 밝기)을 채널별로 찾아 흰색으로 맞춘 뒤 잉크만 남긴다
    const paper = [0, 1, 2].map(ch => {
      const hist = new Uint32Array(256);
      for (let i = ch; i < d.length; i += 4) hist[d[i]]++;
      let top = 128;
      for (let v = 128; v < 256; v++) if (hist[v] > hist[top]) top = v;
      return top;
    });
    for (let i = 0; i < d.length; i += 4) {
      const rgb = [0, 1, 2].map(ch => Math.min(1, d[i + ch] / paper[ch]));
      const a = 1 - Math.min(...rgb);
      const shown = clamp((a - 0.18) / 0.5, 0, 1); // 종이 얼룩과 그림자는 버린다
      for (let ch = 0; ch < 3; ch++) d[i + ch] = a ? clamp((rgb[ch] - (1 - a)) / a * 255, 0, 255) : 0;
      d[i + 3] = shown * 255;
    }
    g.putImageData(px, 0, 0);
  } else g.drawImage(image, 0, 0, c.width, c.height);
  imageSig = trimToSignature(c);
  if (imageSig) {
    const img = new Image(); img.src = imageSig.data; img.alt = '서명 미리보기';
    $('preview').replaceChildren(img);
  } else $('preview').textContent = '이미지에서 서명을 찾지 못했습니다. 더 진하게 나온 사진을 쓰거나 "흰 배경 지우기"를 꺼 보세요.';
  updateDialog();
}

$('newSig').onclick = () => {
  strokes = []; stroke = null; image = imageSig = null;
  $('preview').textContent = '종이에 쓴 서명이나 도장을 찍은 사진을 선택하세요.';
  paintPad(); setMode('draw');
  $('sigDialog').showModal();
};
$('tabDraw').onclick = () => setMode('draw');
$('tabImage').onclick = () => setMode('image');
$('pickImage').onclick = () => $('imageInput').click();
$('imageInput').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try { image = await createImageBitmap(f); processImage(); }
  catch (err) { toast('이미지를 열 수 없습니다. PNG나 JPG 파일을 선택해 주세요.', true); }
};
$('removeBg').onchange = processImage;
$('cancelSig').onclick = () => $('sigDialog').close();
$('keepSig').onclick = () => {
  if (mode === 'draw') paintPad();
  const sig = mode === 'draw' ? trimToSignature(pad) : imageSig;
  if (!sig) return;
  signatures.unshift(sig);
  persist(); renderSignatures();
  $('sigDialog').close();
  if (pdfDoc) placeSignature(sig);
};

// ---------- 버튼, 키보드, 끌어다 놓기 ----------
$('openBtn').onclick = $('openBtn2').onclick = () => $('fileInput').click();
$('fileInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; openFile(f); };
$('saveBtn').onclick = savePdf;
$('undoMark').onclick = undo;
$('redoMark').onclick = redo;
$('exportSig').onclick = exportSignatures;
$('importSig').onclick = () => $('backupInput').click();
$('backupInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; importSignatures(f); };
$('zoomIn').onclick = () => setScale(scale * 1.2);
$('zoomOut').onclick = () => setScale(scale / 1.2);
main.addEventListener('pointerdown', e => { if (!e.target.closest('.mark')) select(null); });

addEventListener('keydown', e => {
  const key = e.ctrlKey || e.metaKey ? e.key.toLowerCase() : '';
  if ($('sigDialog').open) {
    if (key === 'z' && mode === 'draw' && !stroke) { e.preventDefault(); strokes.pop(); paintPad(); }
    return;
  }
  if (key === 's') { e.preventDefault(); savePdf(); return; }
  if (key === 'y' || (key === 'z' && e.shiftKey)) { e.preventDefault(); redo(); return; }
  if (key === 'z') { e.preventDefault(); undo(); return; }
  if (e.key === 'Escape' && stamp) { setStamp(null); return; }
  if (!selected || document.activeElement !== selected.el) return;
  const step = e.shiftKey ? 10 : 1;
  const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
  if (d) {
    e.preventDefault();
    if (dragging) return;
    // 방향키를 이어서 누른 것은 한 번에 취소되게 묶는다
    if (lastNudge?.m !== selected || Date.now() - lastNudge.t > 1000) { record(); refresh(); }
    lastNudge = { m: selected, t: Date.now() };
    selected.x += d[0]; selected.y += d[1]; dirty = true; layout(selected); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeMark(selected); }
  else if (e.key === 'Escape') { selected.el.blur(); select(null); }
});
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragging'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
addEventListener('drop', e => { e.preventDefault(); document.body.classList.remove('dragging');   const f = e.dataTransfer.files[0];
  if (/\.json$/i.test(f?.name)) importSignatures(f); else openFile(f);
});
addEventListener('beforeunload', e => { if (dirty) e.preventDefault(); });

try { signatures = JSON.parse(localStorage.getItem(STORE)) || []; } catch (_) { signatures = []; }
renderSignatures();
