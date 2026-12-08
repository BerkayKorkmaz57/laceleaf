import { getDocument, GlobalWorkerOptions, TextLayer, getPdfFilenameFromUrl } from './lib/pdf.min.mjs';
import { t, bmLabel, syncLang, translatePage } from './i18n.js';
import {
  getDoc, putDoc, deleteDoc, getSettings, setSettings, allDocs, urlId, viewerUrl, parseViewerQuery, resolveDocId,
  mergeBookmarks, mergeHighlights, normalizeRecord, fmtDuration, BM_COLORS, HL_COLORS, BACKGROUNDS, PAPERS,
  notesMarkdown, safeFileName,
} from './store.js';
import { encodeLale, decodeLale, laleId } from './lale.js';

// Set when the reader runs inside another app (the VS Code extension); absent in Chrome.
const host = globalThis.laceleafHost || null;

GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/pdf.worker.min.mjs');
if (host?.workerPort) GlobalWorkerOptions.workerPort = await host.workerPort();

const PDF_OPTS = {
  cMapUrl: chrome.runtime.getURL('lib/cmaps/'),
  cMapPacked: true,
  standardFontDataUrl: chrome.runtime.getURL('lib/standard_fonts/'),
  wasmUrl: chrome.runtime.getURL('lib/wasm/'),
  iccUrl: chrome.runtime.getURL('lib/iccs/'),
  isEvalSupported: false,
  enableScripting: false,
};
const CSS_UNITS = 96 / 72;
const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6];
const THUMB_W = 120;
const PRINT_DPI = 150;
const TAB_OUT = 30;
const DEFAULT_PACE = 75; // seconds per page until we've measured yours

const $ = (id) => document.getElementById(id);
const container = $('viewerContainer');
const viewerEl = $('viewer');

const state = {
  pdf: null, fp: null, rec: null, url: null, fileName: 'document.pdf',
  raw: [], pages: [], rows: [], rowOf: [],
  scale: 1, zoom: 'page-width', rotation: 0, layout: 'single', coverAlone: true,
  current: 1, outline: [], visible: new Set(), io: null, annots: new Map(),
  navStack: [], undo: [], settings: null, pen: false,
};

/* ================= Loading ================= */

async function init() {
  translatePage();
  if (window.top !== window && !host) {
    showMessage(t('Open in a tab'), t('For safety, this viewer only runs as a top-level page.'), []);
    return;
  }
  state.settings = await getSettings();
  if (syncLang(state.settings.lang)) return;
  applyAppearance(state.settings.bg, state.settings.paper, false);
  state.coverAlone = state.settings.coverAlone !== false;
  setPenColorUI();
  bindUI();
  if (host) {
    document.body.classList.add('hosted');
    host.onFile(openData);
    return;
  }
  const params = parseParams();
  if (params.file) await openUrl(params.file);
  else showDropzone(params.local ? t('Choose “{name}” again to continue reading, or drop it here.', { name: params.local }) : null);
}

function parseParams() {
  const params = parseViewerQuery(location.search);
  // Show the short form in the address bar (older links used ?file=<encoded>).
  if (params.file || params.local) {
    const clean = viewerUrl(params) + location.hash;
    if (clean !== location.href) history.replaceState(history.state, '', clean);
  }
  return params;
}

function hashPage() {
  const m = /(?:^#|&)page=(\d+)/.exec(location.hash);
  return m ? parseInt(m[1], 10) : null;
}

async function openUrl(url) {
  state.fileName = safeName(getPdfFilenameFromUrl(url));
  document.title = state.fileName;
  showMessage(t('Opening…'), url, []);
  const isFile = url.startsWith('file:');
  if (isFile && !(await chrome.extension.isAllowedFileSchemeAccess())) return showFileAccessHelp();
  try {
    const task = getDocument({ ...PDF_OPTS, url, docBaseUrl: url, withCredentials: true });
    task.onProgress = ({ loaded, total }) => {
      if (total) setMessageText(t('Opening… {pct}%', { pct: Math.round((loaded / total) * 100) }));
    };
    const pdf = await task.promise;
    await loadPdf(pdf, { url });
  } catch (e) {
    console.error(e);
    if (e?.name === 'PasswordException') {
      return showMessage(t('This PDF is password-protected'),
        t('Laceleaf doesn’t open locked PDFs. Chrome’s own viewer can ask for the password.'), [
          { label: t('Open in Chrome’s viewer'), primary: true, onClick: () => openExternal(url) },
        ]);
    }
    if (isFile) return showFileAccessHelp();
    showMessage(t('Couldn’t open this PDF'), `${e?.message || e}\n${url}`, [
      { label: t('Open in Chrome’s viewer'), onClick: () => openExternal(url) },
      { label: t('Choose a file instead'), primary: true, onClick: () => $('fileInput').click() },
    ]);
  }
}

function showFileAccessHelp() {
  showMessage(
    t('Allow access to local files'),
    t('Chrome keeps local files closed to extensions until you allow it. Click “Open extension settings”, switch on “Allow access to file URLs”, then open the PDF again. This is needed only once.'),
    [
      { label: t('Choose file'), onClick: () => $('fileInput').click() },
      { label: t('Open extension settings'), primary: true, onClick: () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }) },
    ],
  );
}

// A file handed over by the host app, as bytes.
async function openData(data, name, path, lale) {
  state.fileName = safeName(name || 'document.pdf');
  document.title = state.fileName;
  showMessage(t('Opening…'), name, []);
  try {
    const pdf = await getDocument({ ...PDF_OPTS, data }).promise;
    await loadPdf(pdf, { localName: name, lale });
    if (path) $('docTitle').title = path;
  } catch (e) {
    console.error(e);
    showMessage(e?.name === 'PasswordException' ? t('This PDF is password-protected') : t('Couldn’t open this PDF'),
      e?.name === 'PasswordException' ? '' : String(e?.message || e), []);
  }
}

async function openFile(file) {
  if (!file) return;
  state.fileName = safeName(file.name || 'document.pdf');
  document.title = state.fileName;
  showMessage(t('Opening…'), file.name, []);
  try {
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await getDocument({ ...PDF_OPTS, data }).promise;
    await loadPdf(pdf, { localName: file.name });
    history.replaceState(null, '', location.pathname + (location.hash || ''));
  } catch (e) {
    console.error(e);
    if (e?.name === 'PasswordException') {
      return showMessage(t('This PDF is password-protected'),
        t('Laceleaf doesn’t open locked PDFs. Open the file in Chrome’s own viewer, which can ask for the password.'), [
          { label: t('Choose another file'), primary: true, onClick: () => $('fileInput').click() },
        ]);
    }
    showMessage(t('Couldn’t open this PDF'), String(e?.message || e), [
      { label: t('Choose another file'), primary: true, onClick: () => $('fileInput').click() },
    ]);
  }
}

async function loadPdf(pdf, { url, localName, lale }) {
  teardown();
  state.pdf = pdf;
  state.fp = await resolveDocId(pdf.fingerprints[0], pdf.numPages);
  state.url = url || null;

  const existing = await getDoc(state.fp);
  state.rec = normalizeRecord({
    title: state.fileName, url: null, localName: null, numPages: pdf.numPages,
    lastPage: 1, bookmarks: [], highlights: [], stats: {}, view: null,
    ...existing, lastOpened: Date.now(),
  });
  state.rec.numPages = pdf.numPages;
  if (url) { state.rec.url = url; state.rec.localName = null; state.rec.title = state.fileName; }
  if (localName) { state.rec.localName = localName; if (!existing) state.rec.title = state.fileName; }

  // Bookmarks made for this URL while it was open in another reader.
  if (url) {
    const viaUrl = await getDoc(urlId(url));
    if (viaUrl) {
      mergeBookmarks(state.rec.bookmarks, viaUrl.bookmarks);
      mergeHighlights(state.rec.highlights, viaUrl.highlights);
      if (!existing && viaUrl.lastPage) state.rec.lastPage = viaUrl.lastPage;
      await deleteDoc(urlId(url));
    }
  }
  // A .lale file next to the PDF (from the host app): take in what's new since we last read it.
  let laleNote = null;
  if (lale) {
    const res = await decodeLale(lale);
    if (res.ok && res.id !== state.rec.laleSeen && laleMatches(res.data)) {
      laleNote = mergeLale(res.data, !existing);
      state.rec.laleSeen = res.id;
    }
  }
  save();

  $('docTitle').textContent = state.rec.title;
  $('docTitle').title = url || localName || '';
  $('pageCount').textContent = `/ ${pdf.numPages}`;
  $('menuExternal').disabled = !url;
  hideMessage();
  $('dropzone').hidden = true;

  const view = state.rec.view || {};
  state.rotation = view.rotation || 0;
  state.zoomSet = !!view.zoomSet;
  state.zoom = state.zoomSet && view.zoom != null ? view.zoom : (state.settings.defaultZoom ?? 1.25);
  state.layout = view.layout === 'book' ? 'book' : 'single';
  updateViewMenu();

  const first = await pdf.getPage(1);
  const vp = first.getViewport({ scale: 1, rotation: 0 });
  state.raw = Array.from({ length: pdf.numPages }, () => ({ w: vp.width, h: vp.height, rot: first.rotate }));
  state.scale = computeScale(state.zoom);
  buildPages();
  buildThumbs();

  const target = clampPage(hashPage() || state.rec.lastPage || 1);
  scrollToPage(target, false);
  reading.pageAt = target;
  reading.pageEnter = Date.now();
  setCurrent(target);
  renderBookmarkList();
  renderHlList();
  renderRail();
  loadOutline();
  loadRealSizes();
  container.focus({ preventScroll: true });
  if (laleNote) toast(laleNote);
}

function teardown() {
  state.io?.disconnect();
  thumbIO?.disconnect();
  state.visible.clear();
  for (const p of state.pages) p.task?.cancel();
  state.pages = [];
  state.annots.clear();
  state.navStack = [];
  state.undo = [];
  miniCache.clear();
  $('btnBack').hidden = true;
  viewerEl.replaceChildren();
  $('thumbs').replaceChildren();
  resetSearch();
  state.pdf?.destroy();
  state.pdf = null;
}

/* ================= Layout ================= */

function dims(i) {
  const r = state.raw[i];
  const rot = (r.rot + state.rotation) % 360;
  return rot % 180 ? { w: r.h, h: r.w } : { w: r.w, h: r.h };
}

function pageRotation(i) {
  return (state.raw[i].rot + state.rotation) % 360;
}

function rowsList() {
  const n = state.raw.length;
  const rows = [];
  if (state.layout !== 'book') {
    for (let i = 0; i < n; i++) rows.push([i]);
    return rows;
  }
  let i = 0;
  if (state.coverAlone && n > 0) { rows.push([0]); i = 1; }
  for (; i < n; i += 2) rows.push(i + 1 < n ? [i, i + 1] : [i]);
  return rows;
}

function computeScale(zoom) {
  if (typeof zoom === 'number') return clamp(zoom * CSS_UNITS, MIN_SCALE, MAX_SCALE);
  let maxW = 0, maxH = 0;
  for (const row of rowsList()) {
    let w = 0, h = 0;
    for (const i of row) { const d = dims(i); w += d.w; h = Math.max(h, d.h); }
    maxW = Math.max(maxW, w);
    maxH = Math.max(maxH, h);
  }
  const availW = container.clientWidth - 2 * TAB_OUT - 24;
  const availH = container.clientHeight - 30;
  const fitW = availW / maxW;
  return clamp(zoom === 'page-fit' ? Math.min(fitW, availH / maxH) : fitW, MIN_SCALE, MAX_SCALE);
}

function buildPages() {
  state.pages = state.raw.map((_, i) => {
    const div = document.createElement('div');
    div.className = 'page';
    div.dataset.page = i + 1;
    const tint = document.createElement('div');
    tint.className = 'tint';
    const hlLayer = document.createElement('div');
    hlLayer.className = 'hlLayer';
    const textDiv = document.createElement('div');
    textDiv.className = 'textLayer';
    const linkDiv = document.createElement('div');
    linkDiv.className = 'linkLayer';
    const tab = document.createElement('div');
    tab.className = 'bm-tab ghost';
    tab.addEventListener('click', (e) => {
      e.stopPropagation();
      if (bmOn(i + 1)) openBmPop(i + 1, tab);
      else addBookmark(i + 1);
    });
    div.append(placeholder(i), tint, hlLayer, textDiv, linkDiv, tab);
    return { div, tint, hlLayer, textDiv, linkDiv, tab, state: 'idle', token: 0, task: null, tl: null, vp: null };
  });
  arrange();
  applySizes();
  observePages();
  state.pages.forEach((_, i) => renderTab(i));
  updateZoomUI();
}

function arrange() {
  viewerEl.replaceChildren();
  state.rows = rowsList();
  state.rowOf = [];
  const book = state.layout === 'book';
  state.rows.forEach((row, ri) => {
    row.forEach((i) => {
      state.rowOf[i] = ri;
      state.pages[i].div.classList.remove('left', 'right');
    });
    if (!book) { viewerEl.append(state.pages[row[0]].div); return; }
    const r = document.createElement('div');
    r.className = 'spread-row';
    if (row.length === 2) {
      state.pages[row[0]].div.classList.add('left');
      state.pages[row[1]].div.classList.add('right');
    }
    row.forEach((i) => r.append(state.pages[i].div));
    viewerEl.append(r);
  });
}

function placeholder(i) {
  const l = document.createElement('div');
  l.className = 'loading';
  l.textContent = i + 1;
  return l;
}

function applySizes() {
  state.pages.forEach((p, i) => {
    const d = dims(i);
    p.div.style.width = `${d.w * state.scale}px`;
    p.div.style.height = `${d.h * state.scale}px`;
    p.div.style.setProperty('--scale-factor', state.scale);
  });
}

function observePages() {
  state.io?.disconnect();
  state.visible.clear();
  state.io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const i = Number(e.target.dataset.page) - 1;
      if (e.isIntersecting) state.visible.add(i);
      else state.visible.delete(i);
    }
    schedule();
  }, { root: container, rootMargin: '120% 0px' });
  state.pages.forEach((p) => state.io.observe(p.div));
}

// Re-layout while keeping the reading position.
function relayout(mutate) {
  const anchor = state.current;
  const p = state.pages[anchor - 1];
  const frac = p ? clamp((container.scrollTop - p.div.offsetTop) / p.div.offsetHeight, 0, 1) : 0;
  const fracX = viewerEl.scrollWidth ? (container.scrollLeft + container.clientWidth / 2) / viewerEl.scrollWidth : 0.5;
  mutate();
  state.pages.forEach((_, i) => freePage(i));
  applySizes();
  suppressScrollTracking(150);
  updateZoomUI();
  const np = state.pages[anchor - 1];
  if (np) container.scrollTop = np.div.offsetTop + frac * np.div.offsetHeight;
  container.scrollLeft = fracX * viewerEl.scrollWidth - container.clientWidth / 2;
  observePages();
}

async function loadRealSizes() {
  const pdf = state.pdf;
  const raw = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n).catch(() => null);
    if (state.pdf !== pdf) return;
    if (!page) { raw.push(state.raw[n - 1]); continue; }
    const vp = page.getViewport({ scale: 1, rotation: 0 });
    raw.push({ w: vp.width, h: vp.height, rot: page.rotate });
  }
  const differs = raw.some((r, i) => r.w !== state.raw[i].w || r.h !== state.raw[i].h || r.rot !== state.raw[i].rot);
  if (differs) {
    relayout(() => {
      state.raw = raw;
      state.scale = computeScale(state.zoom);
    });
    buildThumbs();
  }
}

/* ================= Rendering ================= */

let busy = false;
async function schedule() {
  if (busy) return;
  busy = true;
  try {
    for (;;) {
      const cur = state.current - 1;
      const next = [...state.visible]
        .filter((i) => state.pages[i]?.state === 'idle')
        .sort((a, b) => Math.abs(a - cur) - Math.abs(b - cur))[0];
      if (next === undefined) break;
      await renderPage(next);
    }
  } finally {
    busy = false;
  }
  state.pages.forEach((p, i) => { if (p.state === 'done' && !state.visible.has(i)) freePage(i); });
}

async function renderPage(i) {
  const p = state.pages[i];
  if (!p || !state.pdf) return;
  p.state = 'rendering';
  const token = ++p.token;
  try {
    const page = await state.pdf.getPage(i + 1);
    if (token !== p.token) return;
    const vp = page.getViewport({ scale: state.scale, rotation: pageRotation(i) });
    const dpr = window.devicePixelRatio || 1;
    const canvas = document.createElement('canvas');
    const maxPixels = 16_777_216;
    let outScale = dpr;
    if (vp.width * vp.height * dpr * dpr > maxPixels) outScale = Math.sqrt(maxPixels / (vp.width * vp.height));
    canvas.width = Math.floor(vp.width * outScale);
    canvas.height = Math.floor(vp.height * outScale);
    p.task = page.render({ canvas, viewport: vp, transform: outScale !== 1 ? [outScale, 0, 0, outScale, 0, 0] : undefined });
    await p.task.promise;
    p.task = null;
    if (token !== p.token) return;
    p.div.querySelector('canvas')?.remove();
    p.div.querySelector('.loading')?.remove();
    p.div.prepend(canvas);
    p.vp = vp;
    renderHighlights(i);

    p.textDiv.replaceChildren();
    const tl = new TextLayer({
      textContentSource: page.streamTextContent({ includeMarkedContent: true }),
      container: p.textDiv,
      viewport: vp,
    });
    await tl.render();
    if (token !== p.token) return;
    const end = document.createElement('div');
    end.className = 'endOfContent';
    p.textDiv.append(end);
    registerTextLayer(p.textDiv, end);
    p.tl = tl;
    p.modified = new Set();
    applySearchHits(i);

    try { await renderLinks(i, page, vp, token); } catch (e) { console.warn(`Links on page ${i + 1}:`, e); }
    if (token === p.token) p.state = 'done';
  } catch (e) {
    const cancelled = e?.name === 'RenderingCancelledException';
    if (!cancelled) console.error(`Page ${i + 1}:`, e);
    if (token === p.token) p.state = cancelled ? 'idle' : 'error';
  }
}

function freePage(i) {
  const p = state.pages[i];
  p.token++;
  p.task?.cancel();
  p.task = null;
  p.tl = null;
  p.vp = null;
  const c = p.div.querySelector('canvas');
  if (c) { c.width = c.height = 0; c.remove(); }
  textLayers.delete(p.textDiv);
  p.textDiv.classList.remove('selecting');
  p.textDiv.replaceChildren();
  p.textDiv.removeAttribute('style');
  p.linkDiv.replaceChildren();
  p.hlLayer.replaceChildren();
  if (!p.div.querySelector('.loading')) p.div.prepend(placeholder(i));
  p.state = 'idle';
}

/* ================= Text selection =================
 * Ported from pdf.js's own viewer (TextLayerBuilder). While you drag, the text layer gets
 * a "selecting" class so the empty space between lines can't grab the selection; on older
 * Chromium the end-of-content element is also moved next to the selection's end. Without
 * this, dragging over a gap selects everything down to the end of the page.
 */
const textLayers = new Map(); // textLayer div -> its endOfContent div

function registerTextLayer(div, end) {
  if (!div.dataset.selBound) {
    div.dataset.selBound = '1';
    div.addEventListener('mousedown', () => div.classList.add('selecting'));
  }
  textLayers.set(div, end);
}

(function enableSelectionFix() {
  const reset = (end, layer) => {
    layer.append(end);
    end.style.width = '';
    end.style.height = '';
    end.style.userSelect = '';
    layer.classList.remove('selecting');
  };
  let pointerDown = false;
  let modern;
  let prevRange = null;
  document.addEventListener('pointerdown', () => { pointerDown = true; });
  document.addEventListener('pointerup', () => { pointerDown = false; textLayers.forEach(reset); });
  window.addEventListener('blur', () => { pointerDown = false; textLayers.forEach(reset); });
  document.addEventListener('keyup', () => { if (!pointerDown) textLayers.forEach(reset); });
  document.addEventListener('selectionchange', () => {
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0) { textLayers.forEach(reset); return; }
    const active = new Set();
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      if (range.collapsed && !pointerDown) continue;
      for (const layer of textLayers.keys()) if (!active.has(layer) && range.intersectsNode(layer)) active.add(layer);
    }
    for (const [layer, end] of textLayers) {
      if (active.has(layer)) layer.classList.add('selecting');
      else reset(end, layer);
    }
    if (!textLayers.size) return;
    if (modern === undefined) {
      const v = navigator.userAgentData?.brands.find((b) => b.brand === 'Chromium')?.version || /\bChrome\/(\d+)\b/.exec(navigator.userAgent)?.[1];
      modern = !!v && parseInt(v, 10) >= 148;
    }
    if (modern) return;
    const range = sel.getRangeAt(0);
    const modifyStart = prevRange && (range.compareBoundaryPoints(Range.END_TO_END, prevRange) === 0 ||
      range.compareBoundaryPoints(Range.START_TO_END, prevRange) === 0);
    let anchor = modifyStart ? range.startContainer : range.endContainer;
    if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
    if (anchor.classList?.contains('highlight')) anchor = anchor.parentNode;
    if (!modifyStart && range.endOffset === 0) {
      do {
        while (!anchor.previousSibling) anchor = anchor.parentNode;
        anchor = anchor.previousSibling;
      } while (!anchor.childNodes.length);
    }
    const layer = anchor.parentElement?.closest('.textLayer');
    const end = textLayers.get(layer);
    if (end) {
      end.style.width = layer.style.width;
      end.style.height = layer.style.height;
      end.style.userSelect = 'text';
      anchor.parentElement.insertBefore(end, modifyStart ? anchor : anchor.nextSibling);
    }
    prevRange = range.cloneRange();
  });
})();

/* ================= Drag to select =================
 * The reader handles text dragging itself: it finds the nearest letter to where you pressed
 * and where you are now, and selects exactly between them. Letting go over empty space picks
 * the closest line on that page, so a highlight can never swallow a whole neighbouring page.
 */
const drag = { dbl: false, active: false, moved: false, x0: 0, y0: 0, x: 0, y: 0, start: null, raf: 0 };

function textPoint(span, frac) {
  const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let total = 0;
  for (let n; (n = walker.nextNode());) { nodes.push(n); total += n.length; }
  if (!nodes.length) return null;
  let target = Math.round(clamp(frac, 0, 1) * total);
  for (const n of nodes) {
    if (target <= n.length) return { node: n, offset: target };
    target -= n.length;
  }
  const last = nodes.at(-1);
  return { node: last, offset: last.length };
}

function caretAt(x, y) {
  let best = null, bestD = Infinity;
  for (const p of state.pages) {
    if (!p.tl || p.state !== 'done') continue;
    const r = p.div.getBoundingClientRect();
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const d = dy * 10 + dx;
    if (d < bestD) { bestD = d; best = p; }
  }
  if (!best) return null;
  let cand = null, cd = Infinity;
  for (const sp of best.tl.textDivs) {
    if (!sp.isConnected || !sp.textContent.trim()) continue;
    const r = sp.getBoundingClientRect();
    if (r.width < 0.5 || r.height < 0.5) continue;
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const d = dy * 6 + dx; // strongly prefer the same line
    if (d < cd) { cd = d; cand = { sp, r }; }
  }
  if (!cand) return null;
  const { sp, r } = cand;
  if (x <= r.left) return textPoint(sp, 0);
  if (x >= r.right) return textPoint(sp, 1);
  const cr = document.caretRangeFromPoint?.(x, (r.top + r.bottom) / 2);
  if (cr && cr.startContainer.nodeType === Node.TEXT_NODE && sp.contains(cr.startContainer)) {
    return { node: cr.startContainer, offset: cr.startOffset };
  }
  return textPoint(sp, (x - r.left) / r.width);
}

function selectAround(pt, wholeLine) {
  const span = pt.node.parentElement.closest('.textLayer > span, .textLayer span[role="presentation"]') || pt.node.parentElement;
  if (wholeLine) {
    const a = textPoint(span, 0), b = textPoint(span, 1);
    if (a && b) setSelectionBetween(a, b);
    return;
  }
  const text = pt.node.data;
  const isWord = (ch) => /[\p{L}\p{N}_'’-]/u.test(ch);
  let st = pt.offset, en = pt.offset;
  if (!isWord(text[st] || '') && isWord(text[st - 1] || '')) st--, en--;
  while (st > 0 && isWord(text[st - 1])) st--;
  while (en < text.length && isWord(text[en])) en++;
  if (en === st) en = Math.min(text.length, st + 1);
  setSelectionBetween({ node: pt.node, offset: st }, { node: pt.node, offset: en });
}

function setSelectionBetween(a, b) {
  if (!a?.node.isConnected || !b?.node.isConnected) return;
  let r = document.createRange();
  r.setStart(a.node, a.offset);
  r.setEnd(b.node, b.offset);
  if (r.collapsed && !(a.node === b.node && a.offset === b.offset)) {
    r = document.createRange();
    r.setStart(b.node, b.offset);
    r.setEnd(a.node, a.offset);
  }
  const sel = window.getSelection();
  sel.removeAllRanges();
  if (!r.collapsed) sel.addRange(r);
}

function dragFrame() {
  drag.raf = 0;
  if (!drag.active) return;
  // Scroll when dragging near the top or bottom edge.
  const cr = container.getBoundingClientRect();
  let dy = 0;
  if (drag.y < cr.top + 40) dy = -Math.ceil((cr.top + 40 - drag.y) / 3);
  else if (drag.y > cr.bottom - 40) dy = Math.ceil((drag.y - (cr.bottom - 40)) / 3);
  if (dy) container.scrollTop += dy;
  const end = caretAt(drag.x, clamp(drag.y, cr.top + 1, cr.bottom - 1));
  if (end) setSelectionBetween(drag.start, end);
  if (dy) drag.raf = requestAnimationFrame(dragFrame);
}

function bindDragSelect() {
  viewerEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.shiftKey) return;
    if (e.detail === 2 || e.detail === 3) {
      // Double click selects a word, triple click a line.
      const pt = caretAt(e.clientX, e.clientY);
      if (!pt) return;
      e.preventDefault();
      selectAround(pt, e.detail === 3);
      drag.active = false;
      drag.moved = true; // treat like a finished selection on mouseup
      drag.dbl = true;
      return;
    }
    if (e.detail > 3) return;
    if (e.target.closest('a, .bm-tab') || !e.target.closest('.page')) return;
    const start = caretAt(e.clientX, e.clientY);
    if (!start) return;
    e.preventDefault();
    window.getSelection().removeAllRanges();
    hideSelBar();
    Object.assign(drag, { active: true, moved: false, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, start });
  });
  document.addEventListener('mousemove', (e) => {
    if (!drag.active) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (!drag.moved && Math.hypot(drag.x - drag.x0, drag.y - drag.y0) > 3) drag.moved = true;
    if (drag.moved && !drag.raf) drag.raf = requestAnimationFrame(dragFrame);
  });
  document.addEventListener('mouseup', (e) => {
    if (e.button !== 0) return;
    if (drag.dbl) {
      drag.dbl = false;
    } else if (drag.active) {
      drag.active = false;
      cancelAnimationFrame(drag.raf);
      drag.raf = 0;
      if (!drag.moved) return; // a plain click
      const cr = container.getBoundingClientRect();
      const end = caretAt(e.clientX, clamp(e.clientY, cr.top + 1, cr.bottom - 1));
      if (end) setSelectionBetween(drag.start, end);
    } else if (!viewerEl.contains(e.target)) return;
    setTimeout(() => {
      if (!selectionToItems()) return;
      if (state.pen) createHighlight(state.settings.hlColor);
      else showSelBar();
    }, 0);
  });
}

/* ================= Links ================= */

async function renderLinks(i, page, vp, token) {
  let annots = state.annots.get(i);
  if (!annots) {
    annots = await page.getAnnotations({ intent: 'display' }).catch(() => []);
    state.annots.set(i, annots);
  }
  const p = state.pages[i];
  if (token !== p.token) return;
  p.linkDiv.replaceChildren();
  for (const a of annots) {
    if (a.subtype !== 'Link' || !a.rect) continue;
    const [x1, y1] = vp.convertToViewportPoint(a.rect[0], a.rect[1]);
    const [x2, y2] = vp.convertToViewportPoint(a.rect[2], a.rect[3]);
    const el = document.createElement('a');
    Object.assign(el.style, {
      left: `${Math.min(x1, x2)}px`, top: `${Math.min(y1, y2)}px`,
      width: `${Math.abs(x2 - x1)}px`, height: `${Math.abs(y2 - y1)}px`,
    });
    if (a.url) {
      if (!/^(https?:|mailto:)/i.test(a.url)) continue;
      el.href = a.url;
      el.target = '_blank';
      el.rel = 'noopener noreferrer';
      el.title = a.url;
    } else if (a.dest) {
      el.href = '#';
      el.addEventListener('click', (e) => { e.preventDefault(); followDest(a.dest); });
    } else if (a.action) {
      const actions = {
        NextPage: () => stepPage(1), PrevPage: () => stepPage(-1),
        FirstPage: () => goTo(1), LastPage: () => goTo(state.pages.length), GoBack: () => navBack(),
      };
      const fn = actions[a.action];
      if (!fn) continue;
      el.href = '#';
      el.addEventListener('click', (e) => { e.preventDefault(); fn(); });
    } else continue;
    p.linkDiv.append(el);
  }
}

async function resolveDestFull(pdf, dest) {
  try {
    if (!dest) return null;
    const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
    if (!Array.isArray(explicit)) return null;
    const ref = explicit[0];
    let page = null;
    if (typeof ref === 'number') page = ref + 1;
    else if (ref && typeof ref === 'object') page = (await pdf.getPageIndex(ref)) + 1;
    if (!page) return null;
    const kind = explicit[1]?.name;
    let x = null, y = null;
    if (kind === 'XYZ') { x = explicit[2]; y = explicit[3]; }
    else if (kind === 'FitH' || kind === 'FitBH') y = explicit[2];
    else if (kind === 'FitR') { x = explicit[2]; y = explicit[5]; }
    return { page, x, y };
  } catch {
    return null;
  }
}

async function followDest(dest) {
  const d = await resolveDestFull(state.pdf, dest);
  if (!d) return;
  pushNav();
  await scrollToPoint(d.page, d.x, d.y);
}

async function scrollToPoint(pageNum, x, y, margin = 10) {
  const i = clampPage(pageNum) - 1;
  const p = state.pages[i];
  if (y == null) { scrollToPage(i + 1, false); setCurrent(i + 1); return; }
  const page = await state.pdf.getPage(i + 1);
  const vp = page.getViewport({ scale: state.scale, rotation: pageRotation(i) });
  const [, py] = vp.convertToViewportPoint(x || 0, y);
  suppressScrollTracking(200);
  container.scrollTop = Math.max(0, p.div.offsetTop + py - margin);
  setCurrent(i + 1);
}

function pushNav() {
  state.navStack.push({ page: state.current, top: container.scrollTop, scale: state.scale });
  if (state.navStack.length > 50) state.navStack.shift();
  $('btnBack').hidden = false;
}

function navBack() {
  const prev = state.navStack.pop();
  $('btnBack').hidden = state.navStack.length === 0;
  if (!prev) return false;
  if (Math.abs(prev.scale - state.scale) < 0.001) {
    suppressScrollTracking(150);
    container.scrollTop = prev.top;
    setCurrent(prev.page);
  } else goTo(prev.page);
  return true;
}

/* ================= Navigation ================= */

function clampPage(n) {
  return clamp(Math.round(n) || 1, 1, state.pages.length || 1);
}

let programmaticScroll = false;
let suppressTimer = null;
container.addEventListener('scrollend', () => { if (!suppressTimer) programmaticScroll = false; });

function suppressScrollTracking(ms) {
  programmaticScroll = true;
  clearTimeout(suppressTimer);
  suppressTimer = setTimeout(() => { suppressTimer = null; programmaticScroll = false; }, ms);
}

function scrollToPage(n, smooth = true) {
  const p = state.pages[clampPage(n) - 1];
  if (!p) return;
  const maxTop = container.scrollHeight - container.clientHeight;
  const top = clamp(p.div.offsetTop - 14, 0, Math.max(0, maxTop));
  if (Math.abs(top - container.scrollTop) < 1) return;
  programmaticScroll = true;
  container.scrollTo({ top, behavior: smooth ? 'smooth' : 'instant' });
}

function goTo(n) {
  n = clampPage(n);
  scrollToPage(n, Math.abs(n - state.current) <= 4);
  setCurrent(n);
}

// Next/previous page, or the next/previous spread in book view.
function stepPage(dir) {
  const ri = state.rowOf[state.current - 1] ?? 0;
  const row = state.rows[clamp(ri + dir, 0, state.rows.length - 1)];
  if (row) goTo(row[0] + 1);
}

function pageAtScroll() {
  const top = container.scrollTop, bottom = top + container.clientHeight;
  let lo = 0, hi = state.pages.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (state.pages[mid].div.offsetTop <= top) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  let best = ans, bestVis = -1;
  for (let i = Math.max(0, ans - 2); i <= Math.min(state.pages.length - 1, ans + 4); i++) {
    const d = state.pages[i].div;
    const vis = Math.min(bottom, d.offsetTop + d.offsetHeight) - Math.max(top, d.offsetTop);
    if (vis > bestVis + 1) { bestVis = vis; best = i; }
  }
  return best + 1;
}

let saveTimer = null;
function setCurrent(n) {
  if (!state.pages.length) return;
  if (n !== state.current) trackPace(n);
  state.current = n;
  if (document.activeElement !== $('pageInput')) $('pageInput').value = n;
  const ri = state.rowOf[n - 1] ?? 0;
  $('btnPrev').disabled = ri <= 0;
  $('btnNext').disabled = ri >= state.rows.length - 1;
  $('btnBookmark').classList.toggle('on', !!bmOn(n));
  for (const c of $('bmList').children) c.classList.toggle('current', Number(c.dataset.page) === n);
  updateThumbCurrent(n);
  markOutline(n);
  updateProgress();
  if (state.rec && n >= state.rec.numPages && !state.rec.finished) state.rec.finished = Date.now();
  if (state.rec && state.rec.lastPage !== n) {
    state.rec.lastPage = n;
    scheduleSave();
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    save();
    history.replaceState(null, '', location.pathname + location.search + `#page=${state.current}`);
  }, 400);
}

let scrollRaf = 0;
container.addEventListener('scroll', () => {
  hideSelBar();
  closeCtxMenu();
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    if (!state.pages.length || programmaticScroll) return;
    const n = pageAtScroll();
    if (n !== state.current) setCurrent(n);
  });
});

/* ================= Zoom, rotation, book view ================= */

function setZoom(zoom) {
  state.zoomSet = true;
  relayout(() => {
    state.zoom = zoom;
    state.scale = computeScale(zoom);
  });
  saveView();
}

function zoomStep(dir) {
  const pct = state.scale / CSS_UNITS;
  const next = dir > 0
    ? ZOOM_STEPS.find((z) => z > pct + 0.001) ?? ZOOM_STEPS.at(-1)
    : [...ZOOM_STEPS].reverse().find((z) => z < pct - 0.001) ?? ZOOM_STEPS[0];
  setZoom(next);
}

function rotate(delta) {
  relayout(() => {
    state.rotation = (state.rotation + delta + 360) % 360;
    state.scale = computeScale(state.zoom);
  });
  buildThumbs();
  saveView();
}

function setLayout(layout) {
  if (!state.pages.length) return;
  relayout(() => {
    state.layout = layout;
    arrange();
    state.scale = computeScale(state.zoom);
  });
  updateViewMenu();
  saveView();
}

function toggleCover() {
  state.coverAlone = !state.coverAlone;
  setSettings({ coverAlone: state.coverAlone });
  if (state.layout === 'book') relayout(() => { arrange(); state.scale = computeScale(state.zoom); });
  updateViewMenu();
}

function updateViewMenu() {
  $('btnBookView').classList.toggle('on', state.layout === 'book');
  $('menuBookView').classList.toggle('checked', state.layout === 'book');
  $('menuCover').classList.toggle('checked', state.coverAlone);
  $('menuCover').disabled = state.layout !== 'book';
}

function saveView() {
  if (!state.rec) return;
  state.rec.view = { zoom: state.zoom, zoomSet: !!state.zoomSet, rotation: state.rotation, layout: state.layout };
  scheduleSave();
}

function updateZoomUI() {
  const sel = $('zoomSelect');
  const custom = $('zoomCustom');
  const pct = Math.round((state.scale / CSS_UNITS) * 100);
  if (typeof state.zoom === 'string') {
    sel.value = state.zoom;
    custom.hidden = true;
  } else {
    const match = [...sel.options].find((o) => o.value !== 'custom' && Number(o.value) === state.zoom);
    if (match) { sel.value = match.value; custom.hidden = true; }
    else { custom.hidden = false; custom.textContent = `${pct}%`; sel.value = 'custom'; }
  }
  sel.title = t('Zoom: {pct}%', { pct });
  // "Fit page" turns pages like a book: scrolling snaps to each page or spread.
  container.classList.toggle('snap', state.zoom === 'page-fit');
}

let resizeTimer = null;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    renderRail();
    if (typeof state.zoom === 'string' && state.pages.length) {
      const s = computeScale(state.zoom);
      if (Math.abs(s - state.scale) > 0.005) relayout(() => { state.scale = s; });
    }
  }, 150);
}).observe(container);

/* ================= Thumbnails ================= */

let thumbIO = null;
const thumbs = [];
let thumbQueue = [];
let thumbBusy = false;

function buildThumbs() {
  thumbIO?.disconnect();
  const wrap = $('thumbs');
  wrap.replaceChildren();
  thumbs.length = 0;
  if (!state.raw.length) return;
  state.raw.forEach((_, i) => {
    const d = dims(i);
    const btn = document.createElement('button');
    btn.className = 'thumb';
    btn.dataset.page = i + 1;
    if (i + 1 === state.current) btn.classList.add('current');
    const tc = document.createElement('div');
    tc.className = 'tc';
    tc.style.width = `${THUMB_W}px`;
    tc.style.height = `${Math.round((THUMB_W * d.h) / d.w)}px`;
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = i + 1;
    btn.append(tc, num);
    btn.addEventListener('click', () => goTo(i + 1));
    wrap.append(btn);
    thumbs.push({ btn, tc, done: false, token: 0 });
  });
  refreshThumbMarks();
  thumbIO = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const i = Number(e.target.dataset.page) - 1;
      const t = thumbs[i];
      if (!t) continue;
      if (e.isIntersecting) { if (!t.done && !thumbQueue.includes(i)) thumbQueue.push(i); }
      else {
        thumbQueue = thumbQueue.filter((x) => x !== i);
        if (t.done) { t.token++; t.tc.replaceChildren(); t.done = false; }
      }
    }
    pumpThumbs();
  }, { root: $('tab-thumbs'), rootMargin: '300px 0px' });
  thumbs.forEach((t) => thumbIO.observe(t.btn));
}

function refreshThumbMarks() {
  thumbs.forEach((t, i) => {
    const b = bmOn(i + 1);
    t.btn.classList.toggle('bookmarked', !!b);
    if (b) t.btn.style.setProperty('--c', BM_COLORS[b.color]);
  });
}

async function pumpThumbs() {
  if (thumbBusy) return;
  thumbBusy = true;
  const pdf = state.pdf;
  try {
    while (thumbQueue.length && state.pdf === pdf) {
      const i = thumbQueue.shift();
      const t = thumbs[i];
      if (!t || t.done) continue;
      const token = ++t.token;
      const page = await pdf.getPage(i + 1);
      const base = page.getViewport({ scale: 1, rotation: pageRotation(i) });
      const dpr = window.devicePixelRatio || 1;
      const vp = page.getViewport({ scale: (THUMB_W / base.width) * dpr, rotation: pageRotation(i) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      try { await page.render({ canvas, viewport: vp }).promise; } catch { continue; }
      if (token !== t.token || state.pdf !== pdf) continue;
      t.tc.replaceChildren(canvas);
      t.done = true;
    }
  } finally {
    thumbBusy = false;
  }
}

function updateThumbCurrent(n) {
  for (const t of thumbs) t.btn.classList.remove('current');
  const t = thumbs[n - 1];
  if (!t) return;
  t.btn.classList.add('current');
  const panel = $('tab-thumbs');
  if (!panel.hidden) {
    const r = t.btn.getBoundingClientRect(), pr = panel.getBoundingClientRect();
    if (r.top < pr.top || r.bottom > pr.bottom) t.btn.scrollIntoView({ block: 'nearest' });
  }
}

// Small page images for bookmark cards.
const miniCache = new Map();
let miniChain = Promise.resolve();
function miniThumb(page) {
  if (miniCache.has(page)) return miniCache.get(page);
  const pdf = state.pdf;
  const pr = (miniChain = miniChain.then(async () => {
    if (state.pdf !== pdf) return null;
    const pg = await pdf.getPage(page);
    const base = pg.getViewport({ scale: 1 });
    const vp = pg.getViewport({ scale: 88 / base.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    await pg.render({ canvas, viewport: vp }).promise;
    return canvas.toDataURL('image/jpeg', 0.82);
  }).catch(() => null));
  miniCache.set(page, pr);
  return pr;
}

/* ================= Bookmarks (one per page) ================= */

function bmOn(page) {
  return state.rec?.bookmarks.find((b) => b.page === page) || null;
}

function defaultLabel(page) {
  let best = null;
  for (const o of state.outline) if (o.page != null && o.page <= page && (!best || o.page >= best.page)) best = o;
  return best ? best.title : t('Page {n}', { n: page });
}

function addBookmark(page, color = state.settings.bmColor || 'red', { quiet = false } = {}) {
  if (!state.rec) return null;
  const existing = bmOn(page);
  if (existing) return existing;
  const b = { id: crypto.randomUUID(), page, color, label: defaultLabel(page), note: '', created: Date.now() };
  state.rec.bookmarks.push(b);
  state.rec.bookmarks.sort((a, c) => a.page - c.page);
  save();
  refreshBookmarkUI(page);
  pushUndo(() => removeBookmark(page, { quiet: true }));
  if (!quiet) {
    toast(t('Page {n} bookmarked', { n: page }), [
      { label: t('Add note'), fn: () => openBmPop(page, state.pages[page - 1]?.tab, true) },
      { label: t('Undo'), fn: () => removeBookmark(page, { quiet: true }) },
    ]);
  }
  return b;
}

function removeBookmark(page, { quiet = false } = {}) {
  const b = bmOn(page);
  if (!b) return;
  state.rec.bookmarks = state.rec.bookmarks.filter((x) => x !== b);
  save();
  refreshBookmarkUI();
  const restore = () => {
    if (bmOn(b.page)) return;
    state.rec.bookmarks.push(b);
    state.rec.bookmarks.sort((a, c) => a.page - c.page);
    save();
    refreshBookmarkUI(b.page);
  };
  pushUndo(restore);
  if (!quiet) toast(t('Bookmark on page {n} removed', { n: page }), [{ label: t('Undo'), fn: restore }]);
}

function updateBookmark(page, patch) {
  const b = bmOn(page);
  if (!b) return;
  Object.assign(b, patch, { updated: Date.now() });
  save();
  renderTab(page - 1);
  renderBookmarkList();
  renderRail();
  refreshThumbMarks();
}

function toggleBookmark(page = state.current) {
  if (bmOn(page)) openBmPop(page, state.pages[page - 1]?.tab);
  else addBookmark(page);
}

function refreshBookmarkUI(animatePage) {
  state.pages.forEach((_, i) => renderTab(i, i + 1 === animatePage));
  refreshThumbMarks();
  renderBookmarkList();
  renderRail();
  $('btnBookmark').classList.toggle('on', !!bmOn(state.current));
}

function renderTab(i, animate = false) {
  const p = state.pages[i];
  if (!p) return;
  const b = bmOn(i + 1);
  p.tab.classList.toggle('ghost', !b);
  if (b) {
    p.tab.style.setProperty('--c', BM_COLORS[b.color] || BM_COLORS.red);
    p.tab.title = `${bmLabel(b)}${b.note ? `\n\n${b.note}` : ''}\n\n${t('Click to edit')}`;
  } else {
    p.tab.style.removeProperty('--c');
    p.tab.title = t('Bookmark page {n}', { n: i + 1 });
  }
  if (animate) {
    p.tab.classList.remove('drop');
    void p.tab.offsetWidth;
    p.tab.classList.add('drop');
  }
}

function renderBookmarkList() {
  const list = $('bmList');
  list.replaceChildren();
  const bms = state.rec?.bookmarks || [];
  $('bmEmpty').hidden = bms.length > 0;
  for (const b of bms) {
    const card = document.createElement('div');
    card.className = 'bm-card';
    card.dataset.page = b.page;
    card.classList.toggle('current', b.page === state.current);
    card.style.setProperty('--c', BM_COLORS[b.color] || BM_COLORS.red);
    const th = document.createElement('div');
    th.className = 'bm-thumb';
    if (state.pdf) miniThumb(b.page).then((src) => {
      if (src) { const img = new Image(); img.src = src; img.alt = ''; th.replaceChildren(img); }
    });
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = bmLabel(b);
    const acts = document.createElement('div');
    acts.className = 'acts';
    acts.append(
      iconBtn('i-note', t('Edit name and note'), (e) => { e.stopPropagation(); goTo(b.page); openBmPop(b.page, card, true); }),
      iconBtn('i-trash', 'Remove', (e) => { e.stopPropagation(); removeBookmark(b.page); }),
    );
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = t('Page {n}', { n: b.page });
    card.append(th, name, acts, meta);
    if (b.note) {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = b.note;
      card.append(note);
    }
    card.addEventListener('click', () => goTo(b.page));
    list.append(card);
  }
}

function renderRail() {
  const rail = $('rail');
  rail.querySelectorAll('.rt').forEach((x) => x.remove());
  const n = state.rec?.numPages || 0;
  if (!n) return;
  const h = rail.clientHeight - 12;
  for (const b of state.rec.bookmarks) {
    const rt = document.createElement('div');
    rt.className = 'rt';
    rt.style.top = `${6 + ((b.page - 1) / Math.max(1, n - 1)) * (h - 8)}px`;
    rt.style.setProperty('--c', BM_COLORS[b.color] || BM_COLORS.red);
    rt.title = t('{label} · page {n}', { label: bmLabel(b), n: b.page });
    rt.addEventListener('click', () => goTo(b.page));
    rail.append(rt);
  }
  updateProgress();
}

function jumpBookmark(dir) {
  const bms = state.rec?.bookmarks || [];
  if (!bms.length) return;
  const target = dir > 0
    ? bms.find((b) => b.page > state.current) ?? bms[0]
    : [...bms].reverse().find((b) => b.page < state.current) ?? bms.at(-1);
  goTo(target.page);
}

// Bookmark editor: changes save as you type.
let bmPopPage = null;
// Name typed in the bookmark editor; an empty or default name is saved as "Page N".
function bmInputLabel(page) {
  const v = $('bmLabel').value.trim();
  return !v || v === t('Page {n}', { n: page }) ? `Page ${page}` : v;
}

function openBmPop(page, anchor, focusNote = false) {
  const b = bmOn(page);
  if (!b) return;
  closeAllPopups();
  bmPopPage = page;
  $('bmPopPage').textContent = page;
  $('bmLabel').value = bmLabel(b);
  $('bmNote').value = b.note || '';
  renderDots($('bmColors'), BM_COLORS, b.color, (c) => {
    updateBookmark(page, { color: c });
    state.settings.bmColor = c;
    setSettings({ bmColor: c });
  });
  placePopover($('bmPop'), anchor);
  (focusNote ? $('bmNote') : $('bmLabel')).focus();
  if (!focusNote) $('bmLabel').select();
}

function closeBmPop() {
  if ($('bmPop').hidden) return;
  $('bmPop').hidden = true;
  bmPopPage = null;
}

/* ================= Highlights ================= */

function renderHighlights(i) {
  const p = state.pages[i];
  if (!p?.vp || !state.rec) return;
  p.hlLayer.replaceChildren();
  for (const h of state.rec.highlights) {
    if (h.page !== i + 1) continue;
    for (const r of h.rects) {
      const [x1, y1] = p.vp.convertToViewportPoint(r[0], r[1]);
      const [x2, y2] = p.vp.convertToViewportPoint(r[2], r[3]);
      const d = document.createElement('div');
      d.className = 'hl' + (h.id === flashId ? ' flash' : '');
      d.dataset.id = h.id;
      Object.assign(d.style, {
        left: `${Math.min(x1, x2)}px`, top: `${Math.min(y1, y2)}px`,
        width: `${Math.abs(x2 - x1)}px`, height: `${Math.abs(y2 - y1)}px`,
        background: HL_COLORS[h.color] || HL_COLORS.yellow,
      });
      p.hlLayer.append(d);
    }
  }
}

// Client rects of only the text inside a range (never canvases, links or whole pages).
function rangeTextRects(range) {
  const c = range.commonAncestorContainer;
  const root = c.nodeType === 1 ? c : c.parentNode;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (range.intersectsNode(n) && n.parentElement?.closest('.textLayer') && !n.parentElement.closest('.endOfContent')
      ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  const rects = [];
  const sub = document.createRange();
  for (let n; (n = walker.nextNode());) {
    const st = n === range.startContainer ? range.startOffset : 0;
    const en = n === range.endContainer ? range.endOffset : n.length;
    if (en <= st) continue;
    sub.setStart(n, st);
    sub.setEnd(n, en);
    rects.push(...sub.getClientRects());
  }
  return rects;
}

// Turn the current text selection into highlight rectangles (PDF coordinates), per page.
function selectionToItems() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const text = sel.toString().replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const range = sel.getRangeAt(0);
  if (!viewerEl.contains(range.commonAncestorContainer)) return null;
  let rects = rangeTextRects(range).filter((r) => r.width > 1 && r.height > 1);
  if (!rects.length) return null;
  const hs = rects.map((r) => r.height).sort((a, b) => a - b);
  const median = hs[Math.floor(hs.length / 2)];
  rects = rects.filter((r) => r.height <= median * 3);

  const pagesNow = state.pages
    .map((p, i) => ({ p, i, r: p.div.getBoundingClientRect() }))
    .filter(({ p }) => p.state === 'done' && p.vp);
  const byPage = new Map();
  for (const r of rects) {
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const hit = pagesNow.find(({ r: pr }) => cx >= pr.left && cx <= pr.right && cy >= pr.top && cy <= pr.bottom);
    if (!hit) continue;
    if (!byPage.has(hit.i)) byPage.set(hit.i, { hit, list: [] });
    byPage.get(hit.i).list.push({ l: r.left - hit.r.left, t: r.top - hit.r.top, r: r.right - hit.r.left, b: r.bottom - hit.r.top });
  }
  const items = [];
  let first = true;
  for (const [i, { hit, list }] of byPage) {
    list.sort((a, b) => a.t - b.t || a.l - b.l);
    const merged = [];
    for (const r of list) {
      const m = merged.at(-1);
      const overlap = m ? Math.min(m.b, r.b) - Math.max(m.t, r.t) : 0;
      if (m && overlap > 0.5 * Math.min(m.b - m.t, r.b - r.t) && r.l <= m.r + 4) {
        m.l = Math.min(m.l, r.l); m.r = Math.max(m.r, r.r); m.t = Math.min(m.t, r.t); m.b = Math.max(m.b, r.b);
      } else merged.push({ ...r });
    }
    const vp = hit.p.vp;
    const pdfRects = merged.map((r) => {
      const [x1, y1] = vp.convertToPdfPoint(r.l, r.t);
      const [x2, y2] = vp.convertToPdfPoint(r.r, r.b);
      return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)].map((v) => Math.round(v * 100) / 100);
    });
    items.push({ page: i + 1, rects: pdfRects, text: first ? text : '' });
    first = false;
  }
  return items.length ? items : null;
}

function createHighlight(color = state.settings.hlColor || 'yellow', { withNote = false } = {}) {
  const items = selectionToItems();
  if (!items || !state.rec) return null;
  const created = items.map((it) => ({
    id: crypto.randomUUID(), page: it.page, rects: it.rects, color, text: it.text.slice(0, 5000), note: '', created: Date.now(),
  }));
  state.rec.highlights.push(...created);
  save();
  window.getSelection().removeAllRanges();
  hideSelBar();
  created.forEach((h) => renderHighlights(h.page - 1));
  renderHlList();
  const ids = new Set(created.map((h) => h.id));
  pushUndo(() => {
    state.rec.highlights = state.rec.highlights.filter((h) => !ids.has(h.id));
    save();
    created.forEach((h) => renderHighlights(h.page - 1));
    renderHlList();
  });
  if (withNote) {
    const el = state.pages[created[0].page - 1]?.hlLayer.querySelector(`[data-id="${created[0].id}"]`);
    openHlPop(created[0], el, true);
  }
  return created;
}

function hlById(id) {
  return state.rec?.highlights.find((h) => h.id === id) || null;
}

function updateHighlight(id, patch) {
  const h = hlById(id);
  if (!h) return;
  Object.assign(h, patch);
  save();
  renderHighlights(h.page - 1);
  renderHlList();
}

function removeHighlight(id) {
  const h = hlById(id);
  if (!h) return;
  state.rec.highlights = state.rec.highlights.filter((x) => x !== h);
  save();
  renderHighlights(h.page - 1);
  renderHlList();
  const restore = () => {
    if (hlById(h.id)) return;
    state.rec.highlights.push(h);
    save();
    renderHighlights(h.page - 1);
    renderHlList();
  };
  pushUndo(restore);
  toast(t('Highlight removed'), [{ label: t('Undo'), fn: restore }]);
}

function highlightAt(pageIdx, cssX, cssY) {
  const p = state.pages[pageIdx];
  if (!p?.vp || !state.rec) return null;
  const [x, y] = p.vp.convertToPdfPoint(cssX, cssY);
  return state.rec.highlights.find((h) => h.page === pageIdx + 1 &&
    h.rects.some((r) => x >= r[0] - 1 && x <= r[2] + 1 && y >= r[1] - 1 && y <= r[3] + 1)) || null;
}

function sortedHighlights() {
  return [...(state.rec?.highlights || [])].sort((a, b) =>
    a.page - b.page || Math.max(...b.rects.map((r) => r[3])) - Math.max(...a.rects.map((r) => r[3])));
}

function renderHlList() {
  const list = $('hlList');
  list.replaceChildren();
  const hls = sortedHighlights();
  $('hlEmpty').hidden = hls.length > 0;
  for (const h of hls) {
    const card = document.createElement('div');
    card.className = 'hl-card';
    card.style.setProperty('--c', HL_COLORS[h.color] || HL_COLORS.yellow);
    const q = document.createElement('div');
    q.className = 'q';
    q.textContent = h.text || t('(continued from the previous page)');
    card.append(q);
    if (h.note) {
      const n = document.createElement('div');
      n.className = 'note';
      n.textContent = h.note;
      card.append(n);
    }
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = t('Page {n}', { n: h.page });
    card.append(meta);
    card.addEventListener('click', () => goToHighlight(h));
    list.append(card);
  }
}

let flashId = null;
async function goToHighlight(h) {
  const top = Math.max(...h.rects.map((r) => r[3]));
  flashId = h.id;
  await scrollToPoint(h.page, 0, top, 140);
  renderHighlights(h.page - 1);
  setTimeout(() => { flashId = null; }, 2500);
}

let hlMiniId = null;
function openHlMini(h, x, y) {
  closeAllPopups();
  hlMiniId = h.id;
  const m = $('hlMini');
  m.hidden = false;
  const w = m.offsetWidth, hh = m.offsetHeight;
  m.style.left = `${clamp(x - w / 2, 8, innerWidth - w - 8)}px`;
  m.style.top = `${clamp(y - hh - 10, 56, innerHeight - hh - 8)}px`;
}

let hlPopId = null;
function openHlPop(h, anchor, focusNote = false) {
  closeAllPopups();
  hlPopId = h.id;
  $('hlPop').style.setProperty('--hl', HL_COLORS[h.color]);
  $('hlQuote').textContent = h.text || t('(continued from the previous page)');
  $('hlNote').value = h.note || '';
  renderDots($('hlColors'), HL_COLORS, h.color, (c) => {
    updateHighlight(h.id, { color: c });
    $('hlPop').style.setProperty('--hl', HL_COLORS[c]);
    state.settings.hlColor = c;
    setSettings({ hlColor: c });
    setPenColorUI();
  });
  placePopover($('hlPop'), anchor);
  if (focusNote) $('hlNote').focus();
}

function closeHlPop() {
  if ($('hlPop').hidden) return;
  $('hlPop').hidden = true;
  hlPopId = null;
}

// Selection toolbar: appears when you select text.
function showSelBar() {
  const sel = window.getSelection();
  if (!sel?.rangeCount) return;
  const rects = rangeTextRects(sel.getRangeAt(0)).filter((r) => r.width > 1);
  if (!rects.length) return;
  const top = rects[0], last = rects.at(-1);
  const bar = $('selBar');
  renderDots($('selColors'), HL_COLORS, null, (c) => {
    state.settings.hlColor = c;
    setSettings({ hlColor: c });
    setPenColorUI();
    createHighlight(c);
  });
  bar.hidden = false;
  const w = bar.offsetWidth, h = bar.offsetHeight;
  let x = (top.left + last.right) / 2 - w / 2;
  let y = top.top - h - 10;
  if (y < 56) y = last.bottom + 10;
  bar.style.left = `${clamp(x, 8, innerWidth - w - 8)}px`;
  bar.style.top = `${clamp(y, 56, innerHeight - h - 8)}px`;
}

function hideSelBar() { $('selBar').hidden = true; }

function setPen(on) {
  state.pen = on;
  $('btnPen').classList.toggle('on', on);
  document.body.classList.toggle('pen', on);
  if (on) {
    renderDots($('penColors'), HL_COLORS, state.settings.hlColor, (c) => {
      state.settings.hlColor = c;
      setSettings({ hlColor: c });
      setPenColorUI();
      $('penColors').hidden = true;
    });
    $('penColors').hidden = false;
    clearTimeout(setPen.t);
    setPen.t = setTimeout(() => { $('penColors').hidden = true; }, 3500);
  } else $('penColors').hidden = true;
}

function setPenColorUI() {
  const hex = HL_COLORS[state.settings?.hlColor] || HL_COLORS.yellow;
  $('penSwatch').style.background = hex;
  // While dragging with the highlighter, the selection already shows the pen's color.
  const [r, g, b] = [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16));
  document.body.style.setProperty('--pen-sel', `rgb(${r} ${g} ${b} / .55)`);
}

/* ================= Context menu ================= */

function openCtxMenu(e, pageEl) {
  const page = Number(pageEl.dataset.page);
  const i = page - 1;
  const pr = pageEl.getBoundingClientRect();
  const hl = highlightAt(i, e.clientX - pr.left, e.clientY - pr.top);
  const hasSel = !!selectionToItems();
  const b = bmOn(page);
  const items = [];
  items.push({ label: t('Page {n}', { n: page }), hint: true });
  if (!b) {
    items.push({ label: t('Bookmark this page'), fn: () => addBookmark(page) });
    items.push({ dots: BM_COLORS, active: null, onPick: (c) => { state.settings.bmColor = c; setSettings({ bmColor: c }); addBookmark(page, c); } });
  } else {
    items.push({ label: t('Edit bookmark and note'), fn: () => openBmPop(page, state.pages[i].tab) });
    items.push({ dots: BM_COLORS, active: b.color, onPick: (c) => updateBookmark(page, { color: c }) });
    items.push({ label: t('Remove bookmark'), fn: () => removeBookmark(page), danger: true });
  }
  if (hasSel) {
    items.push('-');
    items.push({ label: t('Highlight'), hint: true });
    items.push({ dots: HL_COLORS, active: null, onPick: (c) => createHighlight(c) });
    items.push({ label: t('Highlight and add a note'), fn: () => createHighlight(state.settings.hlColor, { withNote: true }) });
    items.push({ label: t('Copy'), kbd: 'Ctrl C', fn: () => copyText(window.getSelection().toString()) });
    items.push({ label: t('Speed-read from here'), kbd: 'W', fn: () => speedOpen() });
  }
  if (hl) {
    items.push('-');
    items.push({ label: t('Highlight color'), hint: true });
    items.push({ dots: HL_COLORS, active: hl.color, onPick: (c) => updateHighlight(hl.id, { color: c }) });
    items.push({ label: hl.note ? t('Edit highlight note') : t('Add a note to this highlight'), fn: () => openHlPop(hl, { x: e.clientX, y: e.clientY }, true) });
    items.push({ label: t('Remove highlight'), fn: () => removeHighlight(hl.id), danger: true });
  }
  items.push('-');
  items.push({ label: state.layout === 'book' ? t('Single page view') : t('Book view'), kbd: 'V', fn: () => setLayout(state.layout === 'book' ? 'single' : 'book') });
  items.push({ label: t('Shift + right-click for the browser menu'), hint: true });

  const menu = $('ctxMenu');
  menu.replaceChildren();
  for (const it of items) {
    if (it === '-') { menu.append(document.createElement('hr')); continue; }
    if (it.hint) { const d = document.createElement('div'); d.className = 'menu-label'; d.textContent = it.label; menu.append(d); continue; }
    if (it.dots) {
      const d = document.createElement('div');
      d.className = 'dots wrap';
      renderDots(d, it.dots, it.active, (c) => { closeCtxMenu(); it.onPick(c); });
      menu.append(d);
      continue;
    }
    const btn = document.createElement('button');
    btn.textContent = it.label;
    if (it.danger) btn.classList.add('danger');
    if (it.kbd) { const k = document.createElement('kbd'); k.textContent = it.kbd; btn.append(k); }
    btn.addEventListener('mousedown', (ev) => ev.preventDefault()); // keep the text selection
    btn.addEventListener('click', () => { closeCtxMenu(); it.fn(); });
    menu.append(btn);
  }
  menu.hidden = false;
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.min(e.clientX, innerWidth - w - 6)}px`;
  menu.style.top = `${Math.min(e.clientY, innerHeight - h - 6)}px`;
}

function closeCtxMenu() { $('ctxMenu').hidden = true; }

/* ================= Outline ================= */

async function loadOutline() {
  const pdf = state.pdf;
  const root = $('outline');
  root.replaceChildren();
  state.outline = [];
  const items = await pdf.getOutline().catch(() => null);
  if (state.pdf !== pdf) return;
  $('outlineEmpty').hidden = !!items?.length;
  if (!items?.length) return;
  const pending = [];
  const build = (nodes, ul, depth) => {
    for (const node of nodes) {
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'row';
      const tw = document.createElement('button');
      tw.className = 'twisty' + (node.items?.length ? '' : ' leaf');
      tw.textContent = '▾';
      const btn = document.createElement('button');
      btn.className = 'item';
      btn.textContent = node.title || '(untitled)';
      row.append(tw, btn);
      li.append(row);
      const entry = { title: node.title, page: null, dest: null, btn, depth };
      state.outline.push(entry);
      pending.push(resolveDestFull(pdf, node.dest).then((d) => {
        entry.dest = d;
        entry.page = d?.page ?? null;
        if (d) btn.title = t('Page {n}', { n: d.page });
      }));
      btn.addEventListener('click', async () => {
        const d = entry.dest ?? (await resolveDestFull(pdf, node.dest));
        if (d) await scrollToPoint(d.page, d.x, d.y);
        else if (node.url && /^https?:/i.test(node.url)) window.open(node.url, '_blank', 'noopener');
      });
      if (node.items?.length) {
        const sub = document.createElement('ul');
        build(node.items, sub, depth + 1);
        li.append(sub);
        if (depth >= 1) { li.classList.add('collapsed'); tw.textContent = '▸'; }
        tw.addEventListener('click', () => {
          const c = li.classList.toggle('collapsed');
          tw.textContent = c ? '▸' : '▾';
        });
      }
      ul.append(li);
    }
  };
  build(items, root, 0);
  await Promise.all(pending);
  if (state.pdf !== pdf) return;
  markOutline(state.current, true);
  updateProgress();
  renderBookmarkList();
}

let outlineMarked = null;
function markOutline(n, force = false) {
  let best = null;
  for (const o of state.outline) if (o.page != null && o.page <= n && (!best || o.page >= best.page)) best = o;
  if (best === outlineMarked && !force) return;
  outlineMarked?.btn.classList.remove('reading');
  best?.btn.classList.add('reading');
  outlineMarked = best;
}

function chapterEnd(n) {
  let end = null;
  for (const o of state.outline) if (o.page != null && o.page > n && (end === null || o.page < end)) end = o.page;
  return end; // first page of the next chapter
}

/* ================= Reading time, pace & progress ================= */

const reading = { lastActive: Date.now(), pageEnter: Date.now(), pageAt: 1, unsaved: 0 };
for (const ev of ['scroll', 'mousemove', 'keydown', 'wheel', 'pointerdown']) {
  addEventListener(ev, () => { reading.lastActive = Date.now(); }, { passive: true, capture: true });
}

function trackPace(n) {
  const now = Date.now();
  const step = n - reading.pageAt;
  const dwell = (now - reading.pageEnter) / 1000;
  const maxStep = state.layout === 'book' ? 2 : 1;
  if (state.rec && step > 0 && step <= maxStep && dwell > 4 && dwell < 900) {
    const sp = dwell / step;
    const st = state.rec.stats;
    st.secsPerPage = st.samples ? st.secsPerPage * 0.85 + sp * 0.15 : sp;
    st.samples = (st.samples || 0) + 1;
    const g = state.settings.pace;
    state.settings.pace = g ? g * 0.9 + sp * 0.1 : sp;
    clearTimeout(trackPace.t);
    trackPace.t = setTimeout(() => setSettings({ pace: state.settings.pace }), 3000);
  }
  reading.pageAt = n;
  reading.pageEnter = now;
}

function pace() {
  const st = state.rec?.stats || {};
  const p = (st.samples >= 4 && st.secsPerPage) || state.settings.pace || DEFAULT_PACE;
  return { secs: clamp(p, 8, 600), measured: !!(st.samples >= 4 || state.settings.pace) };
}

function updateProgress() {
  if (!state.rec) return;
  const n = state.rec.numPages, cur = state.current;
  $('readProgress').firstElementChild.style.width = `${(cur / n) * 100}%`;
  const rail = $('rail');
  $('railPos').style.top = `${6 + ((cur - 1) / Math.max(1, n - 1)) * (rail.clientHeight - 20)}px`;
  const { secs, measured } = pace();
  const approx = measured ? '' : '~';
  let txt;
  if (cur >= n) txt = t('Last page');
  else {
    const end = chapterEnd(cur);
    const book = t('{d} left in book', { d: approx + fmtDuration((n - cur) * secs) });
    txt = end ? t('{d} left in chapter · {book}', { d: approx + fmtDuration((end - cur) * secs), book }) : book;
  }
  $('timeLeft').textContent = txt;
  $('ffLeft').textContent = txt;
  $('ffPage').textContent = t('Page {n} of {total}', { n: cur, total: n });
}

setInterval(() => {
  if (!state.rec) return;
  const active = document.visibilityState === 'visible' && Date.now() - reading.lastActive < 120000;
  if (active) {
    state.rec.stats.readSecs = (state.rec.stats.readSecs || 0) + 10;
    if (++reading.unsaved >= 3) { reading.unsaved = 0; save(); }
  }
  updateProgress();
  $('ffClock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}, 10000);

/* ================= Appearance & focus mode ================= */

// Background (desk + toolbar) and paper (the page) are chosen separately; CSS fades between them.
function applyAppearance(bg, paper, persist = true) {
  if (!BACKGROUNDS[bg]) bg = 'mist';
  if (!PAPERS[paper]) paper = 'white';
  document.body.dataset.bg = bg;
  document.body.dataset.paper = paper;
  document.body.classList.toggle('chrome-dark', BACKGROUNDS[bg].dark);
  document.querySelectorAll('#bgSwatches button').forEach((b) => b.classList.toggle('active', b.dataset.v === bg));
  document.querySelectorAll('#paperSwatches button').forEach((b) => b.classList.toggle('active', b.dataset.v === paper));
  if (persist) {
    state.settings.bg = bg;
    state.settings.paper = paper;
    setSettings({ bg, paper });
  }
}

function buildAppearance() {
  const make = (el, items, key) => {
    el.replaceChildren();
    for (const [v, it] of Object.entries(items)) {
      const b = document.createElement('button');
      b.dataset.v = v;
      b.title = t(it.label);
      b.style.background = it.hex;
      b.addEventListener('click', () => applyAppearance(
        key === 'bg' ? v : state.settings.bg,
        key === 'paper' ? v : state.settings.paper,
      ));
      el.append(b);
    }
  };
  make($('bgSwatches'), BACKGROUNDS, 'bg');
  make($('paperSwatches'), PAPERS, 'paper');
  applyAppearance(state.settings.bg, state.settings.paper, false);
}

function setFocus(on) {
  document.body.classList.toggle('focus', on);
  document.body.classList.remove('reveal');
  $('focusFooter').hidden = !on;
  closeAllPopups();
  if (on) {
    $('ffClock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    updateProgress();
    // In VS Code the host switches to Zen Mode instead; a webview can't go full screen itself.
    if (host?.setFocus) host.setFocus(true);
    else document.documentElement.requestFullscreen?.().catch(() => {});
    let seen = false;
    try { seen = localStorage.getItem('pdfbm.focusHint') === '1'; localStorage.setItem('pdfbm.focusHint', '1'); } catch {}
    if (!seen) toast(t('Move to the top for the toolbar. F or Esc leaves focus mode.'));
  } else if (host?.setFocus) host.setFocus(false);
  else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  container.focus({ preventScroll: true });
}

document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && document.body.classList.contains('focus')) setFocus(false);
});
document.addEventListener('mousemove', (e) => {
  if (!document.body.classList.contains('focus')) return;
  if (e.clientY < 40) document.body.classList.add('reveal');
  else if (e.clientY > 110 && $('menu').hidden && $('penColors').hidden && $('appearPop').hidden) document.body.classList.remove('reveal');
});

/* ================= Speed reading =================
 * One word at a time at a fixed point; the red letter is where the eye rests.
 */
const sp = { open: false, playing: false, page: 0, words: [], idx: 0, timer: null, empty: 0 };

function orpIndex(w) {
  const n = w.length;
  return n <= 1 ? 0 : n <= 5 ? 1 : n <= 9 ? 2 : n <= 13 ? 3 : 4;
}

async function speedLoadPage(page) {
  sp.page = page;
  const pt = await pageText(page - 1);
  const text = pt.text.replace(/\s+/g, ' ').replace(/(\p{Ll})- (\p{Ll})/gu, '$1$2').trim();
  sp.words = text ? text.split(' ') : [];
  sp.idx = 0;
  $('spWhere').textContent = t('Page {n} of {total}', { n: page, total: state.pages.length });
}

async function speedOpen() {
  if (!state.pdf) return;
  closeAllPopups();
  const sel = selectionToItems();
  const selText = window.getSelection()?.toString().replace(/\s+/g, ' ').trim() || '';
  const startPage = sel ? sel[0].page : state.current;
  await speedLoadPage(startPage);
  if (sel && selText) {
    // Start at the selected words.
    const first = selText.split(' ').slice(0, 3).join(' ');
    const joined = sp.words.join(' ');
    const at = joined.indexOf(first);
    if (at >= 0) sp.idx = joined.slice(0, at).split(' ').length - 1;
    window.getSelection().removeAllRanges();
  }
  sp.open = true;
  sp.empty = 0;
  $('speed').hidden = false;
  speedUpdateWpm();
  speedShow();
  speedPlay();
}

function speedClose() {
  if (!sp.open) return;
  speedPause();
  sp.open = false;
  $('speed').hidden = true;
  if (sp.page && sp.page !== state.current) goTo(sp.page);
  container.focus({ preventScroll: true });
}

function speedShow() {
  const w = sp.words[sp.idx] || '';
  const i = orpIndex(w);
  const el = $('spWord');
  el.children[0].textContent = w.slice(0, i);
  el.children[1].textContent = w.slice(i, i + 1);
  el.children[2].textContent = w.slice(i + 1);
  $('spProg').style.width = sp.words.length ? `${((sp.idx + 1) / sp.words.length) * 100}%` : '0';
}

function speedDelay(w) {
  let d = 60000 / (state.settings.wpm || 300);
  if (/[.!?…]["'”’)]*$/.test(w)) d *= 2.2;
  else if (/[,;:—–]["'”’)]*$/.test(w)) d *= 1.5;
  if (w.length > 8) d *= 1.25;
  return d;
}

async function speedTick() {
  if (!sp.playing) return;
  if (sp.idx >= sp.words.length - 1) {
    if (sp.page >= state.pages.length) { speedPause(); return; }
    await speedLoadPage(sp.page + 1);
    if (!sp.words.length) {
      if (++sp.empty > 5) { speedPause(); $('spWhere').textContent = t('No text on these pages'); return; }
      return speedTick();
    }
    sp.empty = 0;
  } else sp.idx++;
  speedShow();
  sp.timer = setTimeout(speedTick, speedDelay(sp.words[sp.idx] || ''));
}

function speedPlay() {
  sp.playing = true;
  $('spPlay').querySelector('use').setAttribute('href', '#i-pause');
  clearTimeout(sp.timer);
  sp.timer = setTimeout(speedTick, speedDelay(sp.words[sp.idx] || '') + 250);
}

function speedPause() {
  sp.playing = false;
  clearTimeout(sp.timer);
  $('spPlay').querySelector('use').setAttribute('href', '#i-play');
}

function speedSentence(dir) {
  const ends = (k) => /[.!?…]["'”’)]*$/.test(sp.words[k] || '');
  let k = sp.idx;
  if (dir < 0) {
    k = Math.max(0, k - 1);
    while (k > 0 && !ends(k - 1)) k--;
    if (k > 0 && sp.idx - k < 3) { k--; while (k > 0 && !ends(k - 1)) k--; }
  } else {
    while (k < sp.words.length - 1 && !ends(k)) k++;
    k = Math.min(sp.words.length - 1, k + 1);
  }
  sp.idx = k;
  speedShow();
}

function speedUpdateWpm(delta = 0) {
  state.settings.wpm = clamp((state.settings.wpm || 300) + delta, 100, 1000);
  $('spWpm').textContent = t('{n} wpm', { n: state.settings.wpm });
  if (delta) { clearTimeout(speedUpdateWpm.t); speedUpdateWpm.t = setTimeout(() => setSettings({ wpm: state.settings.wpm }), 800); }
}

function speedKey(e) {
  if (e.key === 'Escape' || e.key === 'w' || e.key === 'W') { e.preventDefault(); speedClose(); }
  else if (e.key === ' ') { e.preventDefault(); sp.playing ? speedPause() : speedPlay(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); speedSentence(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); speedSentence(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); speedUpdateWpm(25); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); speedUpdateWpm(-25); }
}

/* ================= Search ================= */

const search = {
  query: '', opts: { matchCase: false, wholeWord: false, diacritics: false },
  matches: [], byPage: new Map(), selected: -1, token: 0, text: new Map(), scrollPending: false, done: false,
};

function resetSearch() {
  search.token++;
  search.matches = [];
  search.byPage = new Map();
  search.selected = -1;
  search.text = new Map();
  search.done = false;
  $('findCount').textContent = '';
}

function foldChar(c, opts) {
  let r = c;
  if (!opts.diacritics) {
    if (c === 'ı') r = 'i';
    else if (c.charCodeAt(0) > 127) r = c.normalize('NFD')[0];
  }
  if (!opts.matchCase) {
    const l = r.toLowerCase();
    r = l.length === 1 ? l : l[0];
  }
  return r;
}

function fold(s, opts) {
  let out = '';
  for (let k = 0; k < s.length; k++) out += foldChar(s[k], opts);
  return out;
}

async function pageText(i) {
  let t = search.text.get(i);
  if (t) return t;
  const page = await state.pdf.getPage(i + 1);
  const tc = await page.getTextContent({ includeMarkedContent: true });
  const strs = [], starts = [];
  let text = '';
  for (const it of tc.items) {
    if (it.str === undefined) continue;
    starts.push(text.length);
    strs.push(it.str);
    text += it.str;
    if (it.hasEOL) text += ' ';
  }
  t = { strs, starts, text };
  search.text.set(i, t);
  return t;
}

function buildRegex(query, opts) {
  const q = fold(query.trim(), opts).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  if (!q) return null;
  const src = opts.wholeWord ? `(?<![\\p{L}\\p{N}_])${q}(?![\\p{L}\\p{N}_])` : q;
  return new RegExp(src, 'gu');
}

async function runSearch(query) {
  const token = ++search.token;
  const prevPages = [...search.byPage.keys()];
  search.query = query;
  search.matches = [];
  search.byPage = new Map();
  search.selected = -1;
  search.done = false;
  prevPages.forEach((i) => applySearchHits(i));
  $('findInput').classList.remove('notfound');
  const re = state.pdf ? buildRegex(query, search.opts) : null;
  if (!re) { $('findCount').textContent = ''; return; }
  const n = state.pages.length;
  const startPage = state.current - 1;
  let jumped = false;
  for (let i = 0; i < n; i++) {
    const t = await pageText(i);
    if (token !== search.token) return;
    const folded = fold(t.text, search.opts);
    re.lastIndex = 0;
    const found = [];
    let m;
    while ((m = re.exec(folded))) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      found.push({ page: i, start: m.index, end: m.index + m[0].length });
    }
    if (found.length) {
      const base = search.matches.length;
      search.matches.push(...found);
      search.byPage.set(i, found.map((_, j) => base + j));
      if (!jumped && i >= startPage) { jumped = true; selectMatch(base, true); }
      else applySearchHits(i);
    }
    if (i % 10 === 0 || i === n - 1) updateFindCount(i + 1 < n ? t('{i}/{n} pages', { i: i + 1, n }) : null);
  }
  search.done = true;
  if (!jumped && search.matches.length) selectMatch(0, true);
  updateFindCount();
  if (!search.matches.length) $('findInput').classList.add('notfound');
}

function updateFindCount(progress) {
  const total = search.matches.length;
  let txt = total ? t('{i} of {total}', { i: search.selected + 1, total: total + (search.done ? '' : '+') }) : (search.done ? t('No results') : '');
  if (progress && !search.done && !total) txt = t('Searching {p}', { p: progress });
  $('findCount').textContent = txt;
}

function selectMatch(idx, scroll = true) {
  const prev = search.matches[search.selected];
  search.selected = idx;
  const m = search.matches[idx];
  if (prev && m && prev.page !== m.page) applySearchHits(prev.page);
  updateFindCount();
  if (!m) return;
  search.scrollPending = scroll;
  const p = state.pages[m.page];
  if (p?.state === 'done') applySearchHits(m.page);
  else if (scroll) { scrollToPage(m.page + 1, false); setCurrent(m.page + 1); }
}

function findStep(dir) {
  if (!search.matches.length) return;
  const n = search.matches.length;
  selectMatch(((search.selected + dir) % n + n) % n, true);
}

function applySearchHits(i) {
  const p = state.pages[i];
  if (!p?.tl) return;
  const divs = p.tl.textDivs;
  const strs = p.tl.textContentItemsStr;
  for (const k of p.modified || []) if (divs[k]) divs[k].textContent = strs[k];
  p.modified = new Set();
  const idxs = search.byPage.get(i);
  const t = search.text.get(i);
  if (!idxs || !t) return;
  const segs = new Map();
  for (const mi of idxs) {
    const m = search.matches[mi];
    for (let k = 0; k < t.starts.length; k++) {
      const s0 = t.starts[k], e0 = s0 + t.strs[k].length;
      if (e0 <= m.start) continue;
      if (s0 >= m.end) break;
      const s = Math.max(m.start, s0) - s0, e = Math.min(m.end, e0) - s0;
      if (e > s) {
        if (!segs.has(k)) segs.set(k, []);
        segs.get(k).push({ s, e, selected: mi === search.selected });
      }
    }
  }
  let selectedEl = null;
  for (const [k, list] of segs) {
    const div = divs[k];
    if (!div) continue;
    const str = strs[k];
    list.sort((a, b) => a.s - b.s);
    div.textContent = '';
    let pos = 0;
    for (const seg of list) {
      if (seg.s > pos) div.append(str.slice(pos, seg.s));
      const span = document.createElement('span');
      span.className = 'highlight appended' + (seg.selected ? ' selected' : '');
      span.textContent = str.slice(seg.s, seg.e);
      div.append(span);
      if (seg.selected && !selectedEl) selectedEl = span;
      pos = seg.e;
    }
    if (pos < str.length) div.append(str.slice(pos));
    p.modified.add(k);
  }
  if (selectedEl && search.scrollPending) {
    search.scrollPending = false;
    selectedEl.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
}

function openFind() {
  closeAllPopups();
  $('findbar').hidden = false;
  const sel = window.getSelection()?.toString().trim();
  if (sel && sel.length < 100 && !sel.includes('\n')) $('findInput').value = sel;
  $('findInput').focus();
  $('findInput').select();
  if ($('findInput').value && $('findInput').value !== search.query) runSearch($('findInput').value);
}

function closeFind() {
  $('findbar').hidden = true;
  const pages = [...search.byPage.keys()];
  search.token++;
  search.query = '';
  search.matches = [];
  search.byPage = new Map();
  search.selected = -1;
  pages.forEach((i) => applySearchHits(i));
  $('findCount').textContent = '';
  container.focus({ preventScroll: true });
}

/* ================= Print, download, external ================= */

let printCancelled = false;
const PRINT_HUGE = 600; // pages

// ---- Export -------------------------------------------------------------

function saveBlob(blob, name) {
  if (host?.save) { host.save(blob, name); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// Bookmarks, highlights and notes as a Markdown file.
function exportNotes() {
  closeAllPopups();
  if (!state.rec) return;
  if (!state.rec.bookmarks.length && !state.rec.highlights.length) {
    toast(t('No bookmarks or highlights yet.'));
    return;
  }
  const md = notesMarkdown(state.rec);
  saveBlob(new Blob([md], { type: 'text/markdown;charset=utf-8' }), `${safeFileName(state.rec.title)} – ${t('notes')}.md`);
  toast(t('Saved your bookmarks, highlights and notes'));
}

function hexRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => +(v / 255).toFixed(3));
}

// A copy of the PDF with your highlights saved in it as real PDF highlights,
// so they show up in any PDF app. The original file is left as it is.
async function downloadWithHighlights() {
  closeAllPopups();
  if (!state.pdf || !state.rec) return;
  const hls = state.rec.highlights.filter((h) => h.rects?.length);
  if (!hls.length) { toast(t('This PDF has no highlights yet')); return; }
  toast(t('Preparing the PDF…'), [], 60000);
  try {
    const { PDFDocument, PDFHexString, PDFString } = await import('./lib/pdf-lib.esm.min.js');
    const bytes = await state.pdf.getData();
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    if (doc.isEncrypted) {
      toast(t('This PDF is protected, so highlights can’t be saved into it. Print it with highlights instead.'), [], 8000);
      return;
    }
    const pages = doc.getPages();
    const ctx = doc.context;
    for (const h of hls) {
      const page = pages[h.page - 1];
      if (!page) continue;
      const boxes = h.rects.map((r) => [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])]);
      const rect = [
        Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])),
        Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3])),
      ];
      const quads = boxes.flatMap(([x1, y1, x2, y2]) => [x1, y2, x2, y2, x1, y1, x2, y1]);
      const rgb = hexRgb(HL_COLORS[h.color] || HL_COLORS.yellow);
      const fill = boxes.map(([x1, y1, x2, y2]) => `${x1.toFixed(2)} ${y1.toFixed(2)} ${(x2 - x1).toFixed(2)} ${(y2 - y1).toFixed(2)} re`).join(' ');
      const ap = ctx.register(ctx.stream(`/GS0 gs ${rgb.join(' ')} rg ${fill} f`, {
        Type: 'XObject', Subtype: 'Form', BBox: rect,
        Resources: { ExtGState: { GS0: { Type: 'ExtGState', BM: 'Multiply' } } },
      }));
      const annot = ctx.obj({
        Type: 'Annot', Subtype: 'Highlight', Rect: rect, QuadPoints: quads, C: rgb, F: 4,
        T: PDFHexString.fromText('Laceleaf'), M: PDFString.fromDate(new Date(h.created || Date.now())),
        AP: { N: ap },
      });
      if (h.note) annot.set(ctx.obj('Contents'), PDFHexString.fromText(h.note));
      page.node.addAnnot(ctx.register(annot));
    }
    const out = await doc.save();
    saveBlob(new Blob([out], { type: 'application/pdf' }), `${safeFileName(state.rec.title)} – ${t('highlighted')}.pdf`);
    toast(t('Saved a copy with your highlights'));
  } catch (e) {
    console.error(e);
    toast(t('Couldn’t save the highlights into this PDF. Print it with highlights instead.'), [], 8000);
  }
}

// Print always uses white paper. If the PDF has highlights, ask whether to include them.
function printAsk() {
  if (!state.pdf) return;
  closeAllPopups();
  if (!state.rec?.highlights?.length) { printDoc(false); return; }
  showDialog(t('Print'), t('Prints on white paper, whatever paper color you read on.'), [
    { label: t('Cancel') },
    { label: t('Without highlights'), fn: () => printDoc(false) },
    { label: t('With highlights'), primary: true, fn: () => printDoc(true) },
  ]);
}

async function printDoc(withHighlights = true, force = false) {
  if (!state.pdf) return;
  closeAllPopups();
  const pdf = state.pdf;
  // Every page becomes an image before printing; for very long PDFs that can run the tab
  // out of memory, so offer Chrome's own viewer (which prints page by page) instead.
  if (pdf.numPages > PRINT_HUGE && !force) {
    showDialog(t('This PDF has {n} pages', { n: pdf.numPages }), t('Printing it here needs a lot of memory. Chrome’s own viewer prints long PDFs more reliably.'), [
      { label: t('Cancel') },
      { label: t('Print here anyway'), fn: () => printDoc(withHighlights, true) },
      ...(state.url ? [{ label: t('Print from Chrome’s viewer'), primary: true, fn: () => openExternal() }] : []),
    ]);
    return;
  }
  // Long documents: lower resolution and JPEG keep memory in check.
  const big = pdf.numPages > 150;
  const dpi = big ? 110 : PRINT_DPI;
  const fmt = big ? ['image/jpeg', 0.9] : ['image/png'];
  const out = $('printContainer');
  out.replaceChildren();
  printCancelled = false;
  showProgress(t('Preparing pages for printing…'), 0);
  const urls = [];
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      if (printCancelled) throw new Error('cancelled');
      const page = await pdf.getPage(n);
      const vp = page.getViewport({ scale: dpi / 72 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, viewport: vp, intent: 'print' }).promise;
      const hls = withHighlights ? state.rec.highlights.filter((h) => h.page === n) : [];
      if (hls.length) {
        ctx.save();
        ctx.globalCompositeOperation = 'multiply';
        ctx.globalAlpha = 0.55;
        for (const h of hls) {
          ctx.fillStyle = HL_COLORS[h.color] || HL_COLORS.yellow;
          for (const r of h.rects) {
            const [x1, y1] = vp.convertToViewportPoint(r[0], r[1]);
            const [x2, y2] = vp.convertToViewportPoint(r[2], r[3]);
            ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
          }
        }
        ctx.restore();
      }
      const blob = await new Promise((r) => canvas.toBlob(r, ...fmt));
      canvas.width = canvas.height = 0;
      const url = URL.createObjectURL(blob);
      urls.push(url);
      const img = new Image();
      img.src = url;
      out.append(img);
      showProgress(t('Preparing pages for printing… {n}/{total}', { n, total: pdf.numPages }), n / pdf.numPages);
    }
    await Promise.all([...out.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
    hideProgress();
    window.print();
  } catch (e) {
    if (e.message !== 'cancelled') console.error(e);
    hideProgress();
  } finally {
    setTimeout(() => {
      out.replaceChildren();
      urls.forEach((u) => URL.revokeObjectURL(u));
    }, 1000);
  }
}

function showProgress(text, value) {
  $('progress').hidden = false;
  $('progressText').textContent = text;
  $('progressBar').value = value;
}
function hideProgress() { $('progress').hidden = true; }

async function download() {
  if (!state.pdf || host) return; // in an app the PDF is already a file on disk
  closeAllPopups();
  const data = await state.pdf.getData();
  const url = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = state.fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function openExternal(url = state.url) {
  if (!url) return;
  closeAllPopups();
  flushSave();
  chrome.runtime.sendMessage({ type: 'openExternal', url: `${url.split('#')[0]}#page=${state.current}` });
}

/* ================= .lale bookmark files ================= */

function laleMatches(d) {
  return d.fingerprint === state.pdf?.fingerprints?.[0] && (!d.numPages || d.numPages === state.pdf.numPages);
}

// Adds bookmarks and highlights from a .lale file; returns a short message for the user.
function mergeLale(d, takePosition) {
  const nb = state.rec.bookmarks.length;
  const nh = state.rec.highlights.length;
  const incoming = normalizeRecord({ bookmarks: d.bookmarks, highlights: d.highlights });
  for (const h of incoming.highlights) if (!Object.hasOwn(HL_COLORS, h.color)) h.color = 'yellow';
  incoming.bookmarks.forEach((x) => { x.id ||= crypto.randomUUID(); });
  mergeBookmarks(state.rec.bookmarks, incoming.bookmarks);
  mergeHighlights(state.rec.highlights, incoming.highlights);
  if (takePosition && d.lastPage > 0 && d.lastPage <= state.pdf.numPages) state.rec.lastPage = d.lastPage;
  const b = state.rec.bookmarks.length - nb;
  const h = state.rec.highlights.length - nh;
  if (!b && !h) return null;
  if (!h) return t('Added {b} bookmarks from the .lale file', { b });
  if (!b) return t('Added {h} highlights from the .lale file', { h });
  return t('Added {b} bookmarks and {h} highlights from the .lale file', { b, h });
}

async function saveLaleFile() {
  closeAllPopups();
  if (!state.rec) return;
  flushSave();
  const bytes = await encodeLale(state.rec, state.pdf.fingerprints[0]);
  saveBlob(new Blob([bytes], { type: 'application/octet-stream' }), `${safeFileName(state.rec.title.replace(/\.pdf$/i, ''))}.lale`);
}

async function loadLaleFile(file) {
  if (!file || !state.rec) return;
  const res = await decodeLale(new Uint8Array(await file.arrayBuffer()));
  if (!res.ok) {
    toast(res.reason === 'newer' ? t('This .lale file is from a newer Laceleaf. Update Laceleaf to open it.')
      : res.reason === 'damaged' ? t('This .lale file is damaged.') : t('This isn’t a Laceleaf .lale file.'));
    return;
  }
  if (!laleMatches(res.data)) { toast(t('This .lale file belongs to another PDF: {title}', { title: res.data.title || '?' })); return; }
  const msg = mergeLale(res.data, false);
  state.rec.laleSeen = res.id;
  flushSave();
  refreshBookmarkUI();
  state.pages.forEach((_, i) => renderHighlights(i));
  renderHlList();
  toast(msg || t('Nothing new in this .lale file'));
}

// With the host's "save next to the PDF" setting on, keep book.lale up to date.
let laleTimer = null;
let laleLast = null;
function queueLaleWrite() {
  if (!host?.laleAuto?.() || !state.rec || !state.pdf) return;
  // Don't leave a file next to every PDF that was merely opened.
  if (!state.rec.bookmarks.length && !state.rec.highlights.length && state.rec.laleSeen == null) return;
  clearTimeout(laleTimer);
  laleTimer = setTimeout(async () => {
    const bytes = await encodeLale(state.rec, state.pdf.fingerprints[0]);
    const id = laleId(bytes);
    if (id === laleLast) return;
    laleLast = id;
    state.rec.laleSeen = id;
    host.writeLale(bytes);
  }, 800);
}

/* ================= Persistence ================= */

let saveFailed = false;
function save() {
  if (!state.fp || !state.rec) return;
  queueLaleWrite();
  putDoc(state.fp, state.rec).then(() => {
    if (saveFailed) { saveFailed = false; toast(t('Saving works again')); }
  }).catch((e) => {
    console.error(e);
    if (saveFailed) return;
    saveFailed = true;
    // Never lose work silently: say so and offer a backup.
    toast(t('Couldn’t save your bookmarks and highlights'), [
      { label: t('Export a backup'), fn: () => chrome.runtime.openOptionsPage() },
    ], 20000);
  });
}

function flushSave() {
  clearTimeout(saveTimer);
  save();
}

// Keep in sync with edits made from the popup or the library.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !state.fp) return;
  const ch = changes['doc:' + state.fp];
  if (!ch) return;
  if (!ch.newValue) {
    state.rec.bookmarks = [];
    state.rec.highlights = [];
    refreshBookmarkUI();
    state.pages.forEach((_, i) => renderHighlights(i));
    renderHlList();
    return;
  }
  const nv = normalizeRecord(ch.newValue);
  if (JSON.stringify(nv.bookmarks) !== JSON.stringify(state.rec.bookmarks)) {
    state.rec.bookmarks = nv.bookmarks;
    refreshBookmarkUI();
  }
  if (JSON.stringify(nv.highlights) !== JSON.stringify(state.rec.highlights)) {
    state.rec.highlights = nv.highlights;
    state.pages.forEach((_, i) => renderHighlights(i));
    renderHlList();
  }
  if (nv.title && nv.title !== state.rec.title) {
    state.rec.title = nv.title;
    $('docTitle').textContent = nv.title;
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'goto' && msg.fp && msg.fp === state.fp) {
    goTo(msg.page || state.current);
    chrome.tabs.getCurrent((tab) => {
      if (tab) {
        chrome.tabs.update(tab.id, { active: true });
        chrome.windows.update(tab.windowId, { focused: true });
      }
    });
    sendResponse({ ok: true });
  }
});

window.addEventListener('pagehide', flushSave);

/* ================= Shared UI helpers ================= */

function renderDots(el, colors, active, onPick) {
  el.replaceChildren();
  for (const [name, hex] of Object.entries(colors)) {
    const d = document.createElement('button');
    d.className = 'dot' + (name === active ? ' active' : '');
    d.style.background = hex;
    d.title = t(name[0].toUpperCase() + name.slice(1));
    d.addEventListener('mousedown', (e) => e.preventDefault()); // keep the text selection
    d.addEventListener('click', (e) => {
      e.stopPropagation();
      el.querySelectorAll('.dot').forEach((x) => x.classList.toggle('active', x === d));
      onPick(name);
    });
    el.append(d);
  }
}

function iconBtn(icon, title, fn) {
  const b = document.createElement('button');
  b.className = 'ib sm';
  b.title = title;
  b.innerHTML = `<svg><use href="#${icon}"/></svg>`;
  b.addEventListener('click', fn);
  return b;
}

// anchor: an element, a {x, y} point, or nothing (top right).
function placePopover(pop, anchor) {
  pop.hidden = false;
  const w = pop.offsetWidth, h = pop.offsetHeight;
  let x = innerWidth - w - 16, y = 60;
  if (anchor instanceof Element) {
    const r = anchor.getBoundingClientRect();
    x = r.right + 8;
    y = r.top - 10;
    if (x + w > innerWidth - 8) x = r.left - w - 8;
  } else if (anchor && Number.isFinite(anchor.x)) {
    x = anchor.x + 6;
    y = anchor.y + 6;
  }
  pop.style.left = `${clamp(x, 8, innerWidth - w - 8)}px`;
  pop.style.top = `${clamp(y, 56, innerHeight - h - 8)}px`;
}

function closeAllPopups() {
  closeCtxMenu();
  closeBmPop();
  closeHlPop();
  hideSelBar();
  $('menu').hidden = true;
  $('penColors').hidden = true;
  $('appearPop').hidden = true;
  $('hlMini').hidden = true;
}

let toastTimer = null;
function toast(text, actions = [], ms = 4500) {
  const t = $('toast');
  $('toastText').textContent = text;
  const box = $('toastActions');
  box.replaceChildren();
  for (const a of actions) {
    const b = document.createElement('button');
    b.textContent = a.label;
    b.addEventListener('click', () => { t.hidden = true; a.fn(); });
    box.append(b);
  }
  t.hidden = false;
  t.style.animation = 'none';
  void t.offsetWidth;
  t.style.animation = '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, actions.length ? ms + 1500 : ms);
}

function pushUndo(fn) {
  state.undo.push(fn);
  if (state.undo.length > 30) state.undo.shift();
}

function copyText(text) {
  navigator.clipboard.writeText(text).then(() => toast(t('Copied'))).catch(() => document.execCommand('copy'));
}

/* ================= UI wiring ================= */

function bindUI() {
  $('btnSidebar').addEventListener('click', toggleSidebar);
  try { if (localStorage.getItem('pdfbm.sidebar') === '0') document.body.classList.add('no-sidebar'); } catch {}
  let savedTab = 'bookmarks';
  try { savedTab = localStorage.getItem('pdfbm.tab') || 'bookmarks'; } catch {}
  const tabButtons = document.querySelectorAll('.tabs button');
  const showTab = (name) => {
    if (!$(`tab-${name}`)) name = 'bookmarks';
    tabButtons.forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
    for (const t of ['bookmarks', 'highlights', 'thumbs', 'outline']) $(`tab-${t}`).hidden = t !== name;
    try { localStorage.setItem('pdfbm.tab', name); } catch {}
    if (name === 'thumbs') updateThumbCurrent(state.current);
  };
  tabButtons.forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  showTab(savedTab);

  $('btnBack').addEventListener('click', navBack);
  $('btnPrev').addEventListener('click', () => stepPage(-1));
  $('btnNext').addEventListener('click', () => stepPage(1));
  $('pageInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const n = parseInt(e.target.value, 10);
      if (Number.isFinite(n) && Math.abs(n - state.current) > 1) pushNav();
      goTo(n);
      container.focus({ preventScroll: true });
    }
    if (e.key === 'Escape') { e.target.value = state.current; container.focus({ preventScroll: true }); }
  });
  $('pageInput').addEventListener('focus', (e) => e.target.select());
  $('pageInput').addEventListener('blur', (e) => { e.target.value = state.current; });

  $('btnZoomIn').addEventListener('click', () => zoomStep(1));
  $('btnZoomOut').addEventListener('click', () => zoomStep(-1));
  $('zoomSelect').addEventListener('change', (e) => {
    const v = e.target.value;
    if (v === 'custom') return;
    setZoom(v.startsWith('page') ? v : Number(v));
    container.focus({ preventScroll: true });
  });
  $('btnBookView').addEventListener('click', () => setLayout(state.layout === 'book' ? 'single' : 'book'));
  $('btnBookmark').addEventListener('click', () => toggleBookmark());
  $('btnPen').addEventListener('click', () => {
    if (selectionToItems()) { createHighlight(); return; }
    setPen(!state.pen);
  });
  $('btnAppearance').addEventListener('click', () => {
    const open = $('appearPop').hidden;
    closeAllPopups();
    $('appearPop').hidden = !open;
  });
  buildAppearance();
  $('btnFind').addEventListener('click', () => ($('findbar').hidden ? openFind() : closeFind()));

  // Bookmark editor
  let bmTimer = null;
  const bmChanged = () => {
    clearTimeout(bmTimer);
    const page = bmPopPage;
    bmTimer = setTimeout(() => {
      if (page != null) updateBookmark(page, { label: bmInputLabel(page), note: $('bmNote').value.trim() });
    }, 300);
  };
  $('bmLabel').addEventListener('input', bmChanged);
  $('bmNote').addEventListener('input', bmChanged);
  $('bmLabel').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('bmNote').focus(); } });
  $('bmDone').addEventListener('click', () => {
    clearTimeout(bmTimer);
    if (bmPopPage != null) updateBookmark(bmPopPage, { label: bmInputLabel(bmPopPage), note: $('bmNote').value.trim() });
    closeBmPop();
    container.focus({ preventScroll: true });
  });
  $('bmRemove').addEventListener('click', () => { const p = bmPopPage; closeBmPop(); removeBookmark(p); });

  // Highlight editor
  let hlTimer = null;
  $('hlNote').addEventListener('input', () => {
    clearTimeout(hlTimer);
    const id = hlPopId;
    hlTimer = setTimeout(() => { if (id) updateHighlight(id, { note: $('hlNote').value.trim() }); }, 300);
  });
  $('hlMiniRemove').addEventListener('click', () => { const id = hlMiniId; $('hlMini').hidden = true; removeHighlight(id); });
  $('hlCopy').addEventListener('click', () => { const h = hlById(hlPopId); if (h) copyText(h.text); });
  $('hlDelete').addEventListener('click', () => { const id = hlPopId; closeHlPop(); removeHighlight(id); });

  // Selection bar
  $('selNote').addEventListener('mousedown', (e) => e.preventDefault());
  $('selCopy').addEventListener('mousedown', (e) => e.preventDefault());
  $('selNote').addEventListener('click', () => createHighlight(state.settings.hlColor, { withNote: true }));
  $('selCopy').addEventListener('click', () => { copyText(window.getSelection().toString()); hideSelBar(); });

  // Selecting text: highlighter pen highlights right away, otherwise show the selection bar.
  bindDragSelect();
  document.addEventListener('selectionchange', () => {
    if (window.getSelection()?.isCollapsed) hideSelBar();
  });

  // Click a highlight to edit it; in focus mode, click beside the pages to turn them.
  viewerEl.addEventListener('click', (e) => {
    if (!window.getSelection()?.isCollapsed) return;
    if (e.target.closest('a, .bm-tab')) return;
    const pageEl = e.target.closest('.page');
    if (pageEl) {
      const pr = pageEl.getBoundingClientRect();
      const h = highlightAt(Number(pageEl.dataset.page) - 1, e.clientX - pr.left, e.clientY - pr.top);
      if (h) openHlMini(h, e.clientX, e.clientY);
    }
  });
  container.addEventListener('click', (e) => {
    if (!document.body.classList.contains('focus') || e.target.closest('.page')) return;
    if (!window.getSelection()?.isCollapsed) return;
    const r = container.getBoundingClientRect();
    stepPage(e.clientX < r.left + r.width / 2 ? -1 : 1);
  });

  // Right-click a page: our menu (Shift + right-click keeps the browser's).
  viewerEl.addEventListener('contextmenu', (e) => {
    const pageEl = e.target.closest('.page');
    if (!pageEl || e.shiftKey) return;
    e.preventDefault();
    closeBmPop();
    closeHlPop();
    hideSelBar();
    openCtxMenu(e, pageEl);
  });

  // Menu
  $('btnMenu').addEventListener('click', () => {
    const open = $('menu').hidden;
    closeAllPopups();
    $('menu').hidden = !open;
  });
  const cmds = {
    speed: () => speedOpen(),
    bookView: () => setLayout(state.layout === 'book' ? 'single' : 'book'),
    cover: toggleCover,
    focus: () => setFocus(!document.body.classList.contains('focus')),
    rotateCw: () => rotate(90),
    open: () => $('fileInput').click(),
    external: () => openExternal(),
    library: () => chrome.runtime.openOptionsPage(),
    print: () => printAsk(),
    exportNotes: () => exportNotes(),
    pdfWithHl: () => downloadWithHighlights(),
    laleSave: () => saveLaleFile(),
    laleLoad: () => { closeAllPopups(); $('laleInput').click(); },
    help: () => { $('help').hidden = false; },
  };
  $('menu').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-cmd]');
    if (b && !b.disabled) { $('menu').hidden = true; cmds[b.dataset.cmd]?.(); }
  });

  document.addEventListener('mousedown', (e) => {
    const inside = (id) => $(id).contains(e.target);
    if (!$('ctxMenu').hidden && !inside('ctxMenu')) closeCtxMenu();
    if (!$('menu').hidden && !inside('menu') && !inside('btnMenu')) $('menu').hidden = true;
    if (!$('bmPop').hidden && !inside('bmPop') && !e.target.closest('.bm-tab, .bm-card')) $('bmDone').click();
    if (!$('hlPop').hidden && !inside('hlPop')) closeHlPop();
    if (!$('selBar').hidden && !inside('selBar')) hideSelBar();
    if (!$('penColors').hidden && !inside('penColors') && !inside('btnPen')) $('penColors').hidden = true;
    if (!$('appearPop').hidden && !inside('appearPop') && !inside('btnAppearance')) $('appearPop').hidden = true;
    if (!$('hlMini').hidden && !inside('hlMini')) $('hlMini').hidden = true;
  });

  // Find
  let findTimer = null;
  $('findInput').addEventListener('input', (e) => {
    clearTimeout(findTimer);
    findTimer = setTimeout(() => runSearch(e.target.value), 250);
  });
  $('findInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.target.value !== search.query) { clearTimeout(findTimer); runSearch(e.target.value); }
      else findStep(e.shiftKey ? -1 : 1);
    }
    if (e.key === 'Escape') closeFind();
  });
  $('findNext').addEventListener('click', () => findStep(1));
  $('findPrev').addEventListener('click', () => findStep(-1));
  $('findClose').addEventListener('click', closeFind);
  const optMap = { findCase: 'matchCase', findWord: 'wholeWord', findDiac: 'diacritics' };
  for (const [id, key] of Object.entries(optMap)) {
    $(id).addEventListener('change', (e) => {
      search.opts[key] = e.target.checked;
      if (search.query) runSearch(search.query);
    });
  }

  // Speed reading
  $('spClose').addEventListener('click', speedClose);
  $('spPlay').addEventListener('click', () => (sp.playing ? speedPause() : speedPlay()));
  $('spBack').addEventListener('click', () => speedSentence(-1));
  $('spFwd').addEventListener('click', () => speedSentence(1));
  $('spSlower').addEventListener('click', () => speedUpdateWpm(-25));
  $('spFaster').addEventListener('click', () => speedUpdateWpm(25));
  $('speed').addEventListener('click', (e) => { if (e.target === $('speed')) speedClose(); });

  // Files
  $('btnPick').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
  $('laleInput').addEventListener('change', (e) => { loadLaleFile(e.target.files[0]); e.target.value = ''; });
  const dz = $('dropzone');
  document.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) dz.classList.remove('over'); });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('over');
    const f = [...(e.dataTransfer?.files || [])].find((x) => x.type === 'application/pdf' || /\.pdf$/i.test(x.name));
    if (f) openFile(f);
  });

  $('helpClose').addEventListener('click', () => { $('help').hidden = true; });
  $('help').addEventListener('click', (e) => { if (e.target === $('help')) $('help').hidden = true; });
  $('progressCancel').addEventListener('click', () => { printCancelled = true; });

  let wheelAcc = 0;
  container.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !state.pages.length) return;
    e.preventDefault();
    wheelAcc += e.deltaY;
    if (Math.abs(wheelAcc) >= 40) { zoomStep(wheelAcc < 0 ? 1 : -1); wheelAcc = 0; }
  }, { passive: false });

  document.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', () => { const n = hashPage(); if (n && n !== state.current) goTo(n); });
}

function onKey(e) {
  if (sp.open) { speedKey(e); return; }
  const typing = e.target.matches?.('input, textarea, select, [contenteditable]');
  if (e.key === 'Escape') {
    if (!$('dialog').hidden) { $('dialog').hidden = true; return; }
    if (!$('help').hidden) { $('help').hidden = true; return; }
    if (!$('ctxMenu').hidden || !$('menu').hidden || !$('selBar').hidden || !$('hlPop').hidden || !$('bmPop').hidden || !$('penColors').hidden || !$('appearPop').hidden || !$('hlMini').hidden) {
      if (!$('bmPop').hidden) $('bmDone').click();
      closeAllPopups();
      container.focus({ preventScroll: true });
      return;
    }
    if (!$('findbar').hidden && !typing) { closeFind(); return; }
    if (state.pen) { setPen(false); return; }
    if (document.body.classList.contains('focus')) { setFocus(false); return; }
  }
  if (!state.pages.length) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod) {
    const k = e.key.toLowerCase();
    if (k === '=' || k === '+') { e.preventDefault(); zoomStep(1); }
    else if (k === '-') { e.preventDefault(); zoomStep(-1); }
    else if (k === '0') { e.preventDefault(); setZoom('page-width'); }
    else if (k === 'f') { e.preventDefault(); openFind(); }
    else if (k === 'p') { if (!host) { e.preventDefault(); printAsk(); } }
    else if (k === 's') { e.preventDefault(); download(); }
    else if (k === 'g') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); }
    else if (k === 'z' && !typing) { e.preventDefault(); const u = state.undo.pop(); if (u) { u(); toast(t('Undone')); } }
    return;
  }
  if (e.key === 'F3') { e.preventDefault(); if ($('findbar').hidden) openFind(); else findStep(e.shiftKey ? -1 : 1); return; }
  if (e.altKey) {
    if (e.key === 'ArrowLeft' && state.navStack.length) { e.preventDefault(); navBack(); }
    return;
  }
  if (typing) return;
  const onPage = e.target === document.body || e.target === container || container.contains(e.target);
  switch (e.key) {
    case 'b': case 'B': e.preventDefault(); toggleBookmark(); break;
    case 'h': case 'H': e.preventDefault(); if (selectionToItems()) createHighlight(); else setPen(!state.pen); break;
    case 'v': case 'V': setLayout(state.layout === 'book' ? 'single' : 'book'); break;
    case 'f': case 'F': setFocus(!document.body.classList.contains('focus')); break;
    case 'w': case 'W': e.preventDefault(); speedOpen(); break;
    case 's': case 'S': toggleSidebar(); break;
    case 'r': rotate(90); break;
    case 'R': rotate(-90); break;
    case 'g': case 'G': e.preventDefault(); $('pageInput').focus(); break;
    case '?': $('help').hidden = !$('help').hidden; break;
    case 'ArrowRight': case 'n': case 'j': stepPage(1); e.preventDefault(); break;
    case 'ArrowLeft': case 'p': case 'k': stepPage(-1); e.preventDefault(); break;
    case ']': jumpBookmark(1); break;
    case '[': jumpBookmark(-1); break;
    case 'Home': if (onPage) { goTo(1); e.preventDefault(); } break;
    case 'End': if (onPage) { goTo(state.pages.length); e.preventDefault(); } break;
  }
}

function toggleSidebar() {
  const hidden = document.body.classList.toggle('no-sidebar');
  try { localStorage.setItem('pdfbm.sidebar', hidden ? '0' : '1'); } catch {}
}

/* ================= Messages & empty state ================= */

function showMessage(title, text, actions) {
  const box = $('message');
  const inner = document.createElement('div');
  const h = document.createElement('h2');
  h.textContent = title;
  inner.append(h);
  const body = document.createElement('div');
  body.className = 'msg-body';
  if (text) for (const line of String(text).split('\n')) {
    const p = document.createElement('p');
    p.textContent = line;
    body.append(p);
  }
  inner.append(body);
  if (actions.length) {
    const row = document.createElement('div');
    row.className = 'actions';
    for (const a of actions) {
      const b = document.createElement('button');
      b.textContent = a.label;
      if (a.primary) b.className = 'primary';
      b.addEventListener('click', a.onClick);
      row.append(b);
    }
    inner.append(row);
  }
  box.replaceChildren(inner);
  box.hidden = false;
  $('dropzone').hidden = true;
}

function setMessageText(text) {
  const p = $('message').querySelector('.msg-body p');
  if (p) p.textContent = text;
}

function hideMessage() { $('message').hidden = true; }

function showDialog(title, text, actions) {
  $('dialogTitle').textContent = title;
  $('dialogText').textContent = text;
  const row = $('dialogActions');
  row.replaceChildren();
  for (const a of actions) {
    const b = document.createElement('button');
    b.textContent = a.label;
    if (a.primary) b.className = 'primary';
    b.addEventListener('click', () => { $('dialog').hidden = true; a.fn?.(); });
    row.append(b);
  }
  $('dialog').hidden = false;
  row.lastElementChild?.focus();
}

async function showDropzone(hint) {
  hideMessage();
  if (hint) $('dropText').textContent = hint;
  $('dropzone').hidden = false;
  $('docTitle').textContent = 'Laceleaf';
  const docs = (await allDocs()).slice(0, 8);
  const recent = $('recent');
  recent.replaceChildren();
  if (!docs.length) return;
  const h = document.createElement('h3');
  h.textContent = t('Continue reading');
  recent.append(h);
  for (const d of docs) {
    const a = document.createElement('a');
    a.href = d.url ? viewerUrl({ file: d.url, page: d.lastPage }) : '#';
    const name = document.createElement('b');
    name.textContent = d.title || t('Untitled PDF');
    const meta = document.createElement('span');
    meta.textContent = d.url ? t('p. {n}', { n: d.lastPage || 1 }) + (d.numPages ? ` / ${d.numPages}` : '') : t('local file');
    a.append(name, meta);
    if (!d.url) a.addEventListener('click', (e) => { e.preventDefault(); $('fileInput').click(); });
    recent.append(a);
  }
}

/* ================= Utils ================= */

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function safeName(n) {
  try { n = decodeURIComponent(n || ''); } catch {}
  return n.replace(/[\\/:*?"<>|]+/g, '_') || 'document.pdf';
}

init();
