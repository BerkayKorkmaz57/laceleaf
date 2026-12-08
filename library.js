import { allDocs, getDoc, putDoc, deleteDoc, getSettings, setSettings, viewerUrl, normUrl, mergeBookmarks, mergeHighlights, BM_COLORS, HL_COLORS, BACKGROUNDS, PAPERS, fmtDuration } from './store.js';
import { t, bmLabel, setLang, syncLang, translatePage, getLang } from './i18n.js';
const getLangTag = () => (getLang() === 'tr' ? 'tr-TR' : undefined);

const $ = (id) => document.getElementById(id);
let docs = [];

init();

async function init() {
  translatePage();
  const s = await getSettings();
  if (syncLang(s.lang)) return;
  $('setLang').value = s.lang;
  $('setLang').addEventListener('change', async (e) => {
    await setSettings({ lang: e.target.value });
    setLang(e.target.value);
    location.reload();
  });
  $('setReader').value = s.autoOpen ? 'ours' : 'other';
  $('setZoom').value = String(s.defaultZoom);
  for (const [v, it] of Object.entries(BACKGROUNDS)) $('setBg').append(new Option(t(it.label), v));
  for (const [v, it] of Object.entries(PAPERS)) $('setPaper').append(new Option(t(it.label), v));
  $('setBg').value = s.bg;
  $('setPaper').value = s.paper;
  $('setReader').addEventListener('change', (e) => setSettings({ autoOpen: e.target.value === 'ours' }));
  $('setZoom').addEventListener('change', (e) => {
    const v = e.target.value;
    setSettings({ defaultZoom: v.startsWith('page') ? v : Number(v) });
  });
  $('setBg').addEventListener('change', (e) => setSettings({ bg: e.target.value }));
  $('setPaper').addEventListener('change', (e) => setSettings({ paper: e.target.value }));

  const fileOk = await chrome.extension.isAllowedFileSchemeAccess();
  $('fileBanner').hidden = fileOk;
  $('btnFileAccess').addEventListener('click', () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }));
  $('fileAccess').innerHTML = '';
  $('fileAccess').append(fileOk
    ? t('Local files: allowed ✓')
    : Object.assign(document.createElement('a'), {
      href: '#', textContent: t('Local files are off — click to enable “Allow access to file URLs”'),
      onclick: (e) => { e.preventDefault(); chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }); },
    }));

  $('btnOpen').addEventListener('click', () => chrome.tabs.create({ url: viewerUrl() }));
  $('btnExport').addEventListener('click', exportAll);
  $('btnImport').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', (e) => { importFile(e.target.files[0]); e.target.value = ''; });
  $('btnClear').addEventListener('click', clearAll);
  $('search').addEventListener('input', render);
  $('sort').addEventListener('change', render);

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && Object.keys(ch).some((k) => k.startsWith('doc:')) && !document.querySelector('.editing, [contenteditable="true"]')) load();
  });
  await load();
}

async function load() {
  docs = await allDocs();
  render();
  const bytes = await chrome.storage.local.getBytesInUse(null);
  $('usage').textContent = t('Storage used: {kb} KB', { kb: (bytes / 1024).toFixed(1) });
}

function render() {
  const q = $('search').value.trim().toLowerCase();
  const hit = (s) => (s || '').toLowerCase().includes(q);
  const prog = (d) => (d.numPages ? (d.lastPage || 1) / d.numPages : 0);
  let shown = docs.map((d) => {
    const bms = d.bookmarks || [];
    if (!q) return { d, bms, hls: d.highlights || [] };
    const t = hit(d.title) || hit(d.url) || hit(d.localName);
    const b = bms.filter((x) => hit(x.label) || hit(x.note));
    const hl = (d.highlights || []).filter((x) => hit(x.text) || hit(x.note));
    return t || b.length || hl.length ? { d, bms: t ? bms : b, hls: t ? d.highlights || [] : hl } : null;
  }).filter(Boolean);
  const sort = $('sort').value;
  if (sort === 'alpha') shown.sort((a, b) => (a.d.title || '').localeCompare(b.d.title || '', undefined, { sensitivity: 'base', numeric: true }));
  else if (sort === 'count') shown.sort((a, b) => (b.d.bookmarks?.length || 0) - (a.d.bookmarks?.length || 0));
  else if (sort === 'progress') shown.sort((a, b) => prog(b.d) - prog(a.d));

  const totalBms = docs.reduce((n, d) => n + (d.bookmarks?.length || 0), 0);
  const totalHl = docs.reduce((n, d) => n + (d.highlights?.length || 0), 0);
  const totalSecs = docs.reduce((n, d) => n + (d.stats?.readSecs || 0), 0);
  $('stats').textContent = [
    docs.length === 1 ? '1 PDF' : t('{n} PDFs', { n: docs.length }),
    totalBms === 1 ? t('1 bookmark') : t('{n} bookmarks', { n: totalBms }),
    totalHl === 1 ? t('1 highlight') : t('{n} highlights', { n: totalHl }),
    totalSecs >= 60 ? t('{d} reading', { d: fmtDuration(totalSecs) }) : '',
  ].filter(Boolean).join(' · ');
  $('empty').hidden = shown.length > 0;
  $('empty').textContent = q ? t('No matches.') : t('Open a PDF, then click the tab beside a page to bookmark it.');

  const list = $('list');
  list.replaceChildren();
  for (const { d, bms, hls } of shown) list.append(docEl(d, bms, hls, prog(d)));
}

function docEl(d, bms, hls, progress) {
  const el = document.createElement('div');
  el.className = 'doc';
  const head = document.createElement('div');
  head.className = 'doc-head';
  const title = document.createElement('div');
  title.className = 'doc-title';
  title.textContent = d.title || t('Untitled PDF');
  title.title = t('Open');
  title.addEventListener('click', () => { if (title.contentEditable !== 'true') open(d, d.lastPage); });

  const rename = btn('✎', 'Rename', () => {
    title.contentEditable = 'true';
    title.focus();
    document.getSelection().selectAllChildren(title);
    const done = async (commit) => {
      title.contentEditable = 'false';
      const v = title.textContent.trim();
      if (commit && v && v !== d.title) await patch(d.fp, (r) => { r.title = v; });
      else title.textContent = d.title || t('Untitled PDF');
    };
    title.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); title.onblur = null; done(true); }
      if (e.key === 'Escape') { title.onblur = null; done(false); }
    };
    title.onblur = () => done(true);
  });
  const del = btn('🗑', 'Delete this PDF’s bookmarks', async () => {
    if (del.dataset.confirm) { await deleteDoc(d.fp); load(); return; }
    del.dataset.confirm = '1';
    del.textContent = t('Delete?');
    setTimeout(() => { delete del.dataset.confirm; del.textContent = '🗑'; }, 3000);
  });
  head.append(title, rename, del);

  const meta = document.createElement('div');
  meta.className = 'doc-meta';
  if (d.numPages) {
    const bar = document.createElement('span');
    bar.className = 'bar';
    const i = document.createElement('i');
    i.style.width = `${Math.round(progress * 100)}%`;
    bar.append(i);
    meta.append(bar, `${t('p. {n}', { n: d.lastPage || 1 })} / ${d.numPages}`);
  }
  if (d.finished) meta.append(' ', t('· finished ✓'));
  if (d.stats?.readSecs >= 60) meta.append(' ', t('· read for {d}', { d: fmtDuration(d.stats.readSecs) }));
  if (d.lastOpened) meta.append(' ', t('· last opened {date}', { date: new Date(d.lastOpened).toLocaleDateString(getLangTag()) }));
  if (d.url) {
    const a = document.createElement('a');
    a.href = d.url;
    a.textContent = d.url;
    a.target = '_blank';
    a.rel = 'noopener';
    meta.append(a);
  } else meta.append(' ', d.localName ? t('· local file: {name}', { name: d.localName }) : t('· local file'));
  el.append(head, meta);

  const ul = document.createElement('ul');
  ul.className = 'bms';
  for (const b of bms) ul.append(bmEl(d, b));
  el.append(ul);
  if (hls.length) {
    const det = document.createElement('details');
    det.className = 'hls';
    const sum = document.createElement('summary');
    sum.textContent = hls.length === 1 ? t('1 highlight') : t('{n} highlights', { n: hls.length });
    det.append(sum);
    if ($('search').value.trim()) det.open = true;
    const sorted = [...hls].sort((a, b) => a.page - b.page);
    for (const h of sorted) det.append(hlEl(d, h));
    el.append(det);
  }
  return el;
}

function hlEl(d, h) {
  const row = document.createElement('div');
  row.className = 'hl-row';
  row.style.borderLeftColor = HL_COLORS[h.color] || HL_COLORS.yellow;
  const q = document.createElement('div');
  q.className = 'q';
  q.textContent = h.text || t('(continued from the previous page)');
  q.title = t('Open at this page');
  q.addEventListener('click', () => open(d, h.page));
  const pg = document.createElement('span');
  pg.className = 'pg';
  pg.textContent = t('p. {n}', { n: h.page });
  const del = btn('✕', 'Remove highlight', () => patch(d.fp, (r) => { r.highlights = (r.highlights || []).filter((x) => x.id !== h.id); }));
  row.append(q, pg, del);
  if (h.note) {
    const n = document.createElement('div');
    n.className = 'note';
    n.textContent = h.note;
    row.append(n);
  }
  return row;
}

function bmEl(d, b) {
  const li = document.createElement('li');
  li.style.borderLeftColor = BM_COLORS[b.color] || BM_COLORS.red;
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = bmLabel(b);
  label.title = t('Open at this bookmark');
  label.addEventListener('click', () => open(d, b.page));
  const pg = document.createElement('span');
  pg.className = 'pg';
  pg.textContent = t('p. {n}', { n: b.page });
  const edit = btn('✎', 'Edit', () => editBm(li, d, b));
  const del = btn('✕', 'Delete', () => patch(d.fp, (r) => { r.bookmarks = r.bookmarks.filter((x) => x.id !== b.id); }));
  li.append(label, pg, edit, del);
  if (b.note) {
    const n = document.createElement('div');
    n.className = 'note';
    n.textContent = b.note;
    li.append(n);
  }
  return li;
}

function editBm(li, d, b) {
  li.className = 'editing';
  const l = Object.assign(document.createElement('input'), { type: 'text', value: bmLabel(b) });
  const n = Object.assign(document.createElement('textarea'), { rows: 3, value: b.note || '', placeholder: 'Note' });
  const row = document.createElement('div');
  row.className = 'edit-actions';
  const cancel = btn('Cancel', '', () => render());
  cancel.className = '';
  const save = btn('Save', '', () => patch(d.fp, (r) => {
    const x = r.bookmarks.find((y) => y.id === b.id);
    if (x) { const v = l.value.trim(); x.label = !v || v === t('Page {n}', { n: x.page }) ? `Page ${x.page}` : v; x.note = n.value.trim(); }
  }));
  save.className = 'primary';
  row.append(cancel, save);
  li.replaceChildren(l, n, row);
  l.focus();
}

function btn(text, title, fn) {
  const b = document.createElement('button');
  b.className = 'icon';
  b.textContent = t(text);
  if (title) b.title = t(title);
  b.addEventListener('click', fn);
  return b;
}

async function patch(id, fn) {
  const r = await getDoc(id);
  if (!r) return;
  fn(r);
  try {
    await putDoc(id, r);
  } catch {
    $('importMsg').textContent = t('Couldn’t save that change. Export a backup now to keep your data safe.');
  }
  await load();
}

async function open(d, page) {
  const s = await getSettings();
  if (s.autoOpen || !d.url) {
    const url = d.url ? viewerUrl({ file: d.url, page }) : viewerUrl({ local: d.localName || d.title, page });
    chrome.tabs.create({ url });
  } else {
    chrome.tabs.create({ url: `${normUrl(d.url)}#page=${page || 1}` });
  }
}

/* ---------- Export / import ---------- */

async function exportAll() {
  const all = await chrome.storage.local.get(null);
  const payload = {
    app: 'pdf-bookmarks', version: 3, exported: new Date().toISOString(),
    docs: Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith('doc:'))),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `laceleaf-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function importFile(file) {
  if (!file) return;
  const msg = $('importMsg');
  try {
    const data = JSON.parse(await file.text());
    if (data?.app !== 'pdf-bookmarks' || typeof data.docs !== 'object') throw new Error(t('This isn’t a Laceleaf backup file.'));
    let added = 0, merged = 0;
    for (const [key, rec] of Object.entries(data.docs)) {
      if (!key.startsWith('doc:') || typeof rec !== 'object' || !rec) continue;
      rec.bookmarks = Array.isArray(rec.bookmarks) ? rec.bookmarks : [];
      const clean = sanitize(rec);
      const cur = (await chrome.storage.local.get(key))[key];
      if (cur) {
        mergeBookmarks(cur.bookmarks || (cur.bookmarks = []), clean.bookmarks);
        mergeHighlights(cur.highlights || (cur.highlights = []), clean.highlights);
        cur.lastOpened = Math.max(cur.lastOpened || 0, clean.lastOpened || 0);
        await chrome.storage.local.set({ [key]: cur });
        merged++;
      } else {
        await chrome.storage.local.set({ [key]: clean });
        added++;
      }
    }
    msg.textContent = added === 1 ? t('Imported: 1 new PDF, {merged} merged.', { merged }) : t('Imported: {added} new PDFs, {merged} merged.', { added, merged });
    load();
  } catch (e) {
    msg.textContent = t('Import failed: {msg}', { msg: e.message });
  }
}

function sanitize(r) {
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
  const num = (v) => (Number.isFinite(v) ? v : null);
  return {
    title: str(r.title, 500) || 'Untitled PDF',
    url: str(r.url, 4000),
    localName: str(r.localName, 500),
    numPages: num(r.numPages),
    lastPage: num(r.lastPage) || 1,
    lastOpened: num(r.lastOpened) || Date.now(),
    finished: num(r.finished),
    view: r.view && typeof r.view === 'object' ? { zoom: r.view.zoom, rotation: num(r.view.rotation) || 0, layout: r.view.layout === 'book' ? 'book' : 'single' } : null,
    stats: { readSecs: num(r.stats?.readSecs) || 0, secsPerPage: num(r.stats?.secsPerPage), samples: num(r.stats?.samples) || 0 },
    bookmarks: r.bookmarks.filter((b) => b && Number.isFinite(b.page)).map((b) => ({
      id: str(b.id, 100) || crypto.randomUUID(),
      page: Math.max(1, Math.floor(b.page)),
      color: BM_COLORS[b.color] ? b.color : 'red',
      label: str(b.label, 300) || `Page ${b.page}`,
      note: str(b.note, 5000) || '',
      created: num(b.created) || Date.now(),
    })),
    highlights: (Array.isArray(r.highlights) ? r.highlights : []).filter((h) => h && Number.isFinite(h.page) && Array.isArray(h.rects)).map((h) => ({
      id: str(h.id, 100) || crypto.randomUUID(),
      page: Math.max(1, Math.floor(h.page)),
      rects: h.rects.filter((r) => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite)).slice(0, 500),
      color: HL_COLORS[h.color] ? h.color : 'yellow',
      text: str(h.text, 5000) || '',
      note: str(h.note, 5000) || '',
      created: num(h.created) || Date.now(),
    })),
  };
}

async function clearAll() {
  const b = $('btnClear');
  if (!b.dataset.confirm) {
    b.dataset.confirm = '1';
    b.textContent = t('Click again to delete ALL bookmarks');
    setTimeout(() => { delete b.dataset.confirm; b.textContent = t('Delete everything…'); }, 4000);
    return;
  }
  const all = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('doc:')));
  b.textContent = t('Delete everything…');
  delete b.dataset.confirm;
  load();
}
