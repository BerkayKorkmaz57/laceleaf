// Shared storage helpers.
// Records are stored under "doc:<id>". The id is the pdf.js fingerprint for PDFs
// opened in our viewer, or "url:<url>" for bookmarks made while the PDF was open
// in another reader (Google Scholar PDF Reader, Chrome's viewer). URL records are
// merged into the fingerprint record the first time the PDF opens in our viewer.
import { t } from './i18n.js';

const PREFIX = 'doc:';

export const DEFAULT_SETTINGS = {
  autoOpen: true,          // true: Laceleaf opens PDFs; false: leave them to another reader
  defaultZoom: 1.25,       // PDFs open at 125%
  wpm: 300,                // speed reading
  bg: 'mist',              // the desk behind the pages
  paper: 'white',          // the page itself
  coverAlone: true,        // book view: first page on its own, like a cover
  bmColor: 'red',
  hlColor: 'yellow',
  pace: null,              // average seconds per page across all books
  lang: 'auto',            // interface language: auto (follow Chrome), en, tr
};

export const BACKGROUNDS = {
  mist: { label: 'Mist', hex: '#e7e6e2', dark: false },
  white: { label: 'White', hex: '#f4f4f2', dark: false },
  stone: { label: 'Stone', hex: '#cfcac0', dark: false },
  slate: { label: 'Slate', hex: '#3b4048', dark: true },
  charcoal: { label: 'Charcoal', hex: '#232427', dark: true },
  black: { label: 'Black', hex: '#0c0c0d', dark: true },
};
export const PAPERS = {
  white: { label: 'White', hex: '#ffffff' },
  cream: { label: 'Cream', hex: '#f5ecd9' },
  grey: { label: 'Soft grey', hex: '#e6e5e1' },
  night: { label: 'Night', hex: '#2b2b2b' },
};

export const BM_COLORS = {
  red: '#c4554d', coral: '#d4735e', orange: '#d08a4e', amber: '#d1a04a', yellow: '#c9b04a', olive: '#8f9a4a',
  lime: '#7fa35a', green: '#5f8f5a', mint: '#5aa58a', teal: '#4a8c8c', cyan: '#4f97b3', blue: '#4f74a8',
  indigo: '#6366a8', violet: '#7a62b0', purple: '#8a63a3', pink: '#c06a8e', brown: '#8b6b4e', graphite: '#6b6e73',
};
export const HL_COLORS = { yellow: '#ffd43b', green: '#8ce99a', blue: '#74c0fc', pink: '#faa2c1', orange: '#ffa94d' };

// Older versions allowed several position bookmarks per page; keep one per page.
export function normalizeRecord(rec) {
  if (!rec) return rec;
  const seen = new Set();
  rec.bookmarks = (rec.bookmarks || [])
    .filter((b) => b && Number.isFinite(b.page) && !seen.has(b.page) && seen.add(b.page))
    .map((b) => ({ id: b.id, page: b.page, color: Object.hasOwn(BM_COLORS, b.color) ? b.color : 'red', label: b.label || `Page ${b.page}`, note: b.note || '', created: b.created || Date.now() }))
    .sort((a, b) => a.page - b.page);
  rec.highlights = Array.isArray(rec.highlights) ? rec.highlights : [];
  rec.stats = rec.stats || {};
  return rec;
}

// A PDF is identified by its pdf.js fingerprint. Two different files made by the same
// program can share one, so a record whose page count differs is treated as another
// document and gets its own id ("<fingerprint>~<pages>").
export async function resolveDocId(fp, numPages) {
  const existing = await getDoc(fp);
  if (!existing || !existing.numPages || existing.numPages === numPages) return fp;
  return `${fp}~${numPages}`;
}

export async function getDoc(id) {
  const key = PREFIX + id;
  const res = await chrome.storage.local.get(key);
  return normalizeRecord(res[key] || null);
}

export async function putDoc(id, rec) {
  await chrome.storage.local.set({ [PREFIX + id]: rec });
}

export async function deleteDoc(id) {
  await chrome.storage.local.remove(PREFIX + id);
}

export async function allDocs() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all)
    .filter(([k]) => k.startsWith(PREFIX))
    .map(([k, v]) => ({ ...normalizeRecord(v), fp: k.slice(PREFIX.length) }))
    .sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
}

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  if (!settings?.bg) {
    // 2.x/3.0 had one combined theme; split it into background + paper.
    const theme = settings?.theme || (settings?.darkPages ? 'dark' : 'light');
    s.bg = theme === 'dark' ? 'charcoal' : theme === 'sepia' ? 'stone' : 'mist';
    s.paper = theme === 'dark' ? 'night' : theme === 'sepia' ? 'cream' : 'white';
  }
  if (!settings?.zoomV2) {
    // Earlier versions saved "fit width" as the default; open at 125% from now on.
    s.defaultZoom = 1.25;
    s.zoomV2 = true;
  }
  if (!BACKGROUNDS[s.bg]) s.bg = 'mist';
  if (!PAPERS[s.paper]) s.paper = 'white';
  if (!['auto', 'en', 'tr'].includes(s.lang)) s.lang = 'auto';
  return s;
}

export async function setSettings(patch) {
  const cur = await getSettings();
  await chrome.storage.local.set({ settings: { ...cur, ...patch } });
}

export function normUrl(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    return x.href;
  } catch {
    return u;
  }
}

export function urlId(u) {
  return 'url:' + normUrl(u);
}

// Finds the record for a PDF URL: a fingerprint record with that URL wins over a URL-only record.
export async function findDocByUrl(url) {
  const n = normUrl(url);
  const docs = (await allDocs()).filter((d) => d.url && normUrl(d.url) === n);
  return docs.find((d) => !d.fp.startsWith('url:')) || docs[0] || null;
}

export const VIEWER_PAGE = 'read.html';

// Reader addresses stay short and readable: read.html?<pdf address>#page=N.
// Only "#" needs escaping, since everything after it belongs to the reader.
export function viewerUrl({ file, local, page } = {}) {
  let u = chrome.runtime.getURL(VIEWER_PAGE);
  if (file) u += '?' + String(file).split('#')[0].replace(/ /g, '%20');
  else if (local) u += '?local=' + encodeURIComponent(local);
  if (page) u += '#page=' + page;
  return u;
}

// Reads the query of a reader address. Understands the short form
// (?https://…) and the older ?file=<encoded> / ?local=<name> forms.
export function parseViewerQuery(search) {
  const s = String(search || '').replace(/^\?/, '');
  if (!s) return {};
  if (s.startsWith('local=')) return { local: new URLSearchParams(s).get('local') };
  if (s.startsWith('file=')) {
    let raw = s.slice(5);
    if (/^[a-z][a-z0-9+.-]*%3A/i.test(raw)) { try { raw = decodeURIComponent(raw); } catch { /* keep raw */ } }
    return { file: raw };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return { file: s };
  return {};
}

// Get the PDF URL behind a tab: a plain PDF URL, our own reader, or another
// extension's viewer (e.g. Google Scholar PDF Reader) that carries the URL in its address.
export function extractPdfUrl(tabUrl) {
  if (!tabUrl) return null;
  let u;
  try { u = new URL(tabUrl); } catch { return null; }
  if (/^(https?|file):$/.test(u.protocol)) return tabUrl;
  if (u.protocol !== 'chrome-extension:') return null;
  if (u.host === chrome.runtime.id) return parseViewerQuery(u.search).file || null;
  const candidates = [...u.searchParams.values()];
  try { candidates.push(...new URLSearchParams(u.hash.slice(1)).values()); } catch {}
  for (const v of candidates) if (/^(https?|file):\/\//i.test(v)) return v;
  const m = /(?:https?|file)(?::|%3A)(?:\/\/|%2F%2F)[^&#\s]+/i.exec(tabUrl);
  if (m) { try { return decodeURIComponent(m[0]); } catch { return m[0]; } }
  return null;
}

export function looksLikePdfUrl(url) {
  try {
    const p = new URL(url).pathname.toLowerCase();
    return p.endsWith('.pdf') || p.includes('/pdf/');
  } catch {
    return false;
  }
}

export function mergeBookmarks(into, from) {
  const pages = new Set(into.map((b) => b.page));
  for (const b of from || []) if (!pages.has(b.page)) { into.push(b); pages.add(b.page); }
  into.sort((a, b) => a.page - b.page);
  return into;
}

export function mergeHighlights(into, from) {
  const ids = new Set(into.map((h) => h.id));
  for (const h of from || []) if (!ids.has(h.id)) { into.push(h); ids.add(h.id); }
  return into;
}

export function fmtDuration(secs) {
  if (!Number.isFinite(secs) || secs < 0) return '';
  const m = Math.round(secs / 60);
  if (m < 1) return t('under a minute');
  if (m < 60) return t('{m} min', { m });
  const h = Math.floor(m / 60), r = m % 60;
  return r ? t('{h} h {m} min', { h, m: r }) : t('{h} h', { h });
}

// ---- Export: bookmarks, highlights and notes as Markdown --------------------

export function safeFileName(name, fallback = 'document') {
  const base = String(name || '').replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim();
  return (base || fallback).slice(0, 120);
}

// Plain Markdown that reads well anywhere: notes apps, Notion, Obsidian, email.
export function notesMarkdown(rec, { date = new Date() } = {}) {
  const r = normalizeRecord(rec) || { bookmarks: [], highlights: [] };
  const lines = [`# ${r.title || t('Untitled PDF')}`, ''];
  lines.push(`_${t('Exported from Laceleaf · {date}', { date: date.toISOString().slice(0, 10) })}_`, '');
  const bms = [...r.bookmarks].sort((a, b) => a.page - b.page);
  if (bms.length) {
    lines.push(`## ${t('Bookmarks')}`, '');
    for (const b of bms) {
      const label = !b.label || b.label === `Page ${b.page}` ? '' : ` — ${b.label}`;
      lines.push(`- **${t('p. {n}', { n: b.page })}**${label}${b.note ? `: ${b.note.replace(/\s*\n\s*/g, ' ')}` : ''}`);
    }
    lines.push('');
  }
  const top = (h) => Math.max(...(h.rects || [[0, 0, 0, 0]]).map((q) => Math.max(q[1], q[3])));
  const hls = [...r.highlights].sort((a, b) => a.page - b.page || top(b) - top(a));
  if (hls.length) {
    lines.push(`## ${t('Highlights')}`, '');
    let page = 0;
    for (const h of hls) {
      if (h.page !== page) { page = h.page; lines.push(`### ${t('Page {n}', { n: page })}`, ''); }
      const text = (h.text || t('(continued from the previous page)')).replace(/\s+/g, ' ').trim();
      lines.push(`> ${text}`);
      if (h.note) lines.push('', `${t('Note')}: ${h.note.replace(/\s*\n\s*/g, ' ')}`);
      lines.push('');
    }
  }
  if (!bms.length && !hls.length) lines.push(t('No bookmarks or highlights yet.'), '');
  return lines.join('\n');
}
