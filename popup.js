import {
  allDocs, deleteDoc, getDoc, putDoc, getSettings, setSettings, viewerUrl,
  extractPdfUrl, looksLikePdfUrl, findDocByUrl, urlId, normUrl, BM_COLORS, fmtDuration,
} from './store.js';
import { t, bmLabel, syncLang, translatePage } from './i18n.js';

const $ = (id) => document.getElementById(id);
let docs = [];
let settings;
let tab = null;
let tabPdf = null;

init();

async function init() {
  translatePage();
  settings = await getSettings();
  if (syncLang(settings.lang)) return;
  $('reader').value = settings.autoOpen ? 'ours' : 'other';
  $('reader').addEventListener('change', async (e) => {
    settings.autoOpen = e.target.value === 'ours';
    await setSettings({ autoOpen: settings.autoOpen });
    render();
  });
  $('openLibrary').addEventListener('click', () => { chrome.runtime.openOptionsPage(); window.close(); });
  $('openLocal').addEventListener('click', () => { chrome.tabs.create({ url: viewerUrl() }); window.close(); });

  try { $('sort').value = localStorage.getItem('pdfbm.sort') || 'recent'; } catch {}
  $('sort').addEventListener('change', () => { try { localStorage.setItem('pdfbm.sort', $('sort').value); } catch {} render(); });
  $('search').addEventListener('input', render);

  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await setupThisTab();
  docs = await allDocs();
  render();
}

/* ---------- This tab (PDF open in another reader) ---------- */

async function setupThisTab() {
  const url = tab?.url || '';
  const own = url.startsWith(chrome.runtime.getURL(''));
  tabPdf = own ? null : extractPdfUrl(url);
  const isExtViewer = url.startsWith('chrome-extension://') && !own;
  if (!tabPdf || (!isExtViewer && !looksLikePdfUrl(tabPdf) && !/pdf/i.test(tab.title || ''))) {
    return;
  }
  $('thisTab').hidden = false;
  $('tabWhere').textContent = isExtViewer ? t('in another PDF reader') : t('in Chrome’s viewer');
  $('tabTitle').textContent = tab.title || decodeURIComponent(tabPdf.split('/').pop() || tabPdf);
  $('tabTitle').title = tabPdf;
  $('openHere').addEventListener('click', openTabHere);
  const hashPage = /#page=(\d+)/.exec(url)?.[1];
  if (hashPage) $('qPage').value = hashPage;
  else {
    const rec = await findDocByUrl(tabPdf);
    if (rec?.lastPage) $('qPage').value = rec.lastPage;
  }
  $('quickForm').addEventListener('submit', addQuickBookmark);
  setTimeout(() => $('qPage').focus(), 50);
  await renderTabBookmarks();
}

function openTabHere() {
  const page = Number($('qPage').value) || undefined;
  chrome.tabs.update(tab.id, { url: viewerUrl({ file: tabPdf, page }) });
  window.close();
}

async function addQuickBookmark(e) {
  e.preventDefault();
  const page = Math.max(1, parseInt($('qPage').value, 10) || 1);
  const label = $('qLabel').value.trim() || `Page ${page}`;
  let rec = await findDocByUrl(tabPdf);
  let id = rec?.fp;
  if (!rec) {
    id = urlId(tabPdf);
    rec = { title: tab.title || decodeURIComponent(tabPdf.split('/').pop() || 'PDF'), url: tabPdf, bookmarks: [], lastPage: page };
  }
  const { fp, ...data } = rec;
  data.bookmarks = data.bookmarks || [];
  const existing = data.bookmarks.find((b) => b.page === page);
  if (existing) existing.label = label;
  else data.bookmarks.push({ id: crypto.randomUUID(), page, color: settings.bmColor || 'red', label, note: '', created: Date.now() });
  data.bookmarks.sort((a, b) => a.page - b.page);
  data.lastPage = page;
  data.lastOpened = Date.now();
  try {
    await putDoc(id, data);
  } catch {
    $('qLabel').value = t('Couldn’t save. Export a backup from the Library.');
    return;
  }
  $('qLabel').value = '';
  docs = await allDocs();
  await renderTabBookmarks();
  render();
}

async function renderTabBookmarks() {
  const ul = $('tabBms');
  ul.replaceChildren();
  const rec = await findDocByUrl(tabPdf);
  for (const b of rec?.bookmarks || []) {
    ul.append(bookmarkItem(rec, b, () => {
      // Stay in the same reader: reload this tab at that page.
      chrome.tabs.update(tab.id, { url: `${normUrl(tabPdf)}#page=${b.page}` });
      window.close();
    }));
  }
}

/* ---------- Library ---------- */

function render() {
  const q = $('search').value.trim().toLowerCase();
  const list = $('docs');
  list.replaceChildren();
  const hit = (s) => (s || '').toLowerCase().includes(q);
  let shown = docs
    .map((d) => {
      const bms = d.bookmarks || [];
      if (!q) return { d, bms };
      const titleHit = hit(d.title) || hit(d.url);
      const bHits = bms.filter((b) => hit(b.label) || hit(b.note));
      if (!titleHit && !bHits.length && (d.highlights || []).some((h) => hit(h.text) || hit(h.note))) return { d, bms: [] };
      return titleHit || bHits.length ? { d, bms: titleHit ? bms : bHits } : null;
    })
    .filter(Boolean);

  const sort = $('sort').value;
  const prog = (d) => (d.numPages ? (d.lastPage || 1) / d.numPages : 0);
  if (sort === 'alpha') shown.sort((a, b) => (a.d.title || '').localeCompare(b.d.title || '', undefined, { sensitivity: 'base', numeric: true }));
  else if (sort === 'count') shown.sort((a, b) => (b.d.bookmarks?.length || 0) - (a.d.bookmarks?.length || 0));
  else if (sort === 'progress') shown.sort((a, b) => prog(b.d) - prog(a.d));

  $('empty').hidden = shown.length > 0;
  $('empty').textContent = q ? t('No matches.') : t('No PDFs yet. Open one, then right-click a page → Bookmark this page.');

  for (const { d, bms } of shown) {
    const li = document.createElement('li');
    li.className = 'doc';

    const head = document.createElement('div');
    head.className = 'doc-head';
    const title = document.createElement('button');
    title.className = 'doc-title';
    title.textContent = d.title || t('Untitled PDF');
    title.title = d.url || d.localName || d.title;
    title.addEventListener('click', () => openDoc(d, { page: d.lastPage }));
    head.append(title);

    if (d.url) {
      const alt = document.createElement('button');
      alt.className = 'icon';
      const ours = useOurViewer(d);
      alt.textContent = ours ? '↗' : '📖';
      alt.title = ours ? t('Open in Scholar Reader / Chrome viewer') : t('Open in Laceleaf');
      alt.addEventListener('click', () => openDoc(d, { page: d.lastPage, force: ours ? 'other' : 'ours' }));
      head.append(alt);
    }

    const del = document.createElement('button');
    del.className = 'icon';
    del.textContent = '✕';
    del.title = t('Forget this PDF and its bookmarks');
    del.addEventListener('click', async () => {
      if (!del.classList.contains('confirm')) {
        del.classList.add('confirm');
        del.textContent = t('Delete?');
        setTimeout(() => { del.classList.remove('confirm'); del.textContent = '✕'; }, 3000);
        return;
      }
      await deleteDoc(d.fp);
      docs = docs.filter((x) => x.fp !== d.fp);
      render();
    });
    head.append(del);

    const meta = document.createElement('div');
    meta.className = 'doc-meta';
    const n = (d.bookmarks || []).length;
    const nh = (d.highlights || []).length;
    if (d.numPages) {
      const bar = document.createElement('span');
      bar.className = 'bar';
      const fill = document.createElement('i');
      fill.style.width = `${Math.round(prog(d) * 100)}%`;
      bar.append(fill);
      meta.append(bar);
    }
    const txt = document.createElement('span');
    txt.textContent = [
      d.finished ? t('Finished') : t('p. {n}', { n: d.lastPage || 1 }) + (d.numPages ? ` / ${d.numPages}` : ''),
      n === 1 ? t('1 bookmark') : t('{n} bookmarks', { n }),
      nh ? (nh === 1 ? t('1 highlight') : t('{n} highlights', { n: nh })) : '',
      d.stats?.readSecs >= 60 ? t('read {d}', { d: fmtDuration(d.stats.readSecs) }) : '',
      d.url ? '' : t('local file'),
    ].filter(Boolean).join(' · ');
    meta.append(txt);
    li.append(head, meta);

    if (bms.length) {
      const ul = document.createElement('ul');
      ul.className = 'bms';
      for (const b of bms) ul.append(bookmarkItem(d, b, () => openDoc(d, { page: b.page, bmId: b.id })));
      li.append(ul);
    }
    list.append(li);
  }
}

function bookmarkItem(doc, b, onOpen) {
  const li = document.createElement('li');
  li.style.borderLeftColor = BM_COLORS[b.color] || BM_COLORS.red;
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = bmLabel(b);
  const pg = document.createElement('span');
  pg.className = 'pg';
  pg.textContent = t('p. {n}', { n: b.page });
  const del = document.createElement('button');
  del.className = 'del';
  del.textContent = '✕';
  del.title = t('Delete bookmark');
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    const rec = await getDoc(doc.fp);
    if (!rec) return;
    rec.bookmarks = (rec.bookmarks || []).filter((x) => x.id !== b.id);
    await putDoc(doc.fp, rec);
    docs = await allDocs();
    render();
    if (tabPdf) renderTabBookmarks();
  });
  li.append(label, pg, del);
  if (b.note) {
    const note = document.createElement('span');
    note.className = 'note';
    note.textContent = b.note;
    li.append(note);
  }
  li.title = b.note ? `${bmLabel(b)}\n${b.note}` : bmLabel(b);
  li.addEventListener('click', onOpen);
  return li;
}

function useOurViewer(d) {
  return settings.autoOpen || !d.url;
}

async function openDoc(d, { page, bmId, force } = {}) {
  const ours = force ? force === 'ours' : useOurViewer(d);
  if (ours) {
    // Already open in a viewer tab? Jump there.
    if (!d.fp.startsWith('url:')) {
      const res = await chrome.runtime.sendMessage({ type: 'goto', fp: d.fp, page, bmId }).catch(() => null);
      if (res?.ok) return window.close();
    }
    const url = d.url ? viewerUrl({ file: d.url, page }) : viewerUrl({ local: d.localName || d.title, page });
    await chrome.tabs.create({ url });
  } else {
    const target = `${normUrl(d.url)}#page=${page || 1}`;
    if (settings.autoOpen) await chrome.runtime.sendMessage({ type: 'openExternal', url: target, newTab: true });
    else await chrome.tabs.create({ url: target });
  }
  window.close();
}
