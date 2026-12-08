// Run with:  npm test
// Checks that data saved by older versions survives updates, and that storage helpers behave.
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Minimal stand-in for chrome.storage.local / chrome.runtime.
const mem = {};
globalThis.chrome = {
  runtime: { id: 'testid', getURL: (p) => `chrome-extension://testid/${p}` },
  storage: {
    local: {
      async get(key) {
        if (key == null) return { ...mem };
        const keys = Array.isArray(key) ? key : [key];
        return Object.fromEntries(keys.filter((k) => k in mem).map((k) => [k, structuredClone(mem[k])]));
      },
      async set(obj) { Object.assign(mem, structuredClone(obj)); },
      async remove(key) { for (const k of [].concat(key)) delete mem[k]; },
    },
  },
};
const reset = () => { for (const k of Object.keys(mem)) delete mem[k]; };

const store = await import('../store.js');

test('v2 records (several position bookmarks per page) become one bookmark per page', () => {
  const v2 = {
    title: 'Book', lastPage: 7,
    bookmarks: [
      { id: 'a', page: 3, x: 10, y: 500, fy: 0.4, label: 'Mid page', note: 'keep me' },
      { id: 'b', page: 3, fy: 0.1, label: 'Second on same page' },
      { id: 'c', page: 1, label: 'Start' },
    ],
  };
  const r = store.normalizeRecord(structuredClone(v2));
  assert.deepEqual(r.bookmarks.map((b) => b.page), [1, 3]);
  const p3 = r.bookmarks.find((b) => b.page === 3);
  assert.equal(p3.label, 'Mid page');
  assert.equal(p3.note, 'keep me');
  assert.equal(p3.color, 'red');
  assert.deepEqual(r.highlights, []);
  assert.deepEqual(r.stats, {});
  assert.equal(r.lastPage, 7);
});

test('records keep valid colors, highlights and stats', () => {
  const r = store.normalizeRecord({
    bookmarks: [{ id: 'x', page: 2, color: 'teal', label: 'T' }, { id: 'y', page: 4, color: 'nope' }],
    highlights: [{ id: 'h', page: 2, rects: [[1, 2, 3, 4]], color: 'blue', text: 'hi' }],
    stats: { readSecs: 120 },
  });
  assert.equal(r.bookmarks[0].color, 'teal');
  assert.equal(r.bookmarks[1].color, 'red');
  assert.equal(r.bookmarks[1].label, 'Page 4');
  assert.equal(r.highlights.length, 1);
  assert.equal(r.stats.readSecs, 120);
});

test('empty records stay empty', () => {
  assert.equal(store.normalizeRecord(null), null);
});

test('old combined theme settings split into background + paper; zoom default moves to 125%', async () => {
  reset();
  mem.settings = { theme: 'dark', defaultZoom: 'page-width' };
  let s = await store.getSettings();
  assert.equal(s.bg, 'charcoal');
  assert.equal(s.paper, 'night');
  assert.equal(s.defaultZoom, 1.25);

  mem.settings = { theme: 'sepia' };
  s = await store.getSettings();
  assert.equal(s.bg, 'stone');
  assert.equal(s.paper, 'cream');

  mem.settings = { darkPages: true };
  s = await store.getSettings();
  assert.equal(s.paper, 'night');
});

test('a default zoom chosen after the 125% change is kept', async () => {
  reset();
  mem.settings = { zoomV2: true, defaultZoom: 'page-fit', bg: 'white', paper: 'cream' };
  const s = await store.getSettings();
  assert.equal(s.defaultZoom, 'page-fit');
  assert.equal(s.bg, 'white');
  assert.equal(s.paper, 'cream');
});

test('setSettings keeps everything else', async () => {
  reset();
  mem.settings = { zoomV2: true, bg: 'slate', paper: 'grey', bmColor: 'teal' };
  await store.setSettings({ paper: 'night' });
  const s = await store.getSettings();
  assert.equal(s.bg, 'slate');
  assert.equal(s.paper, 'night');
  assert.equal(s.bmColor, 'teal');
});

test('documents: same fingerprint, different page count -> separate records', async () => {
  reset();
  assert.equal(await store.resolveDocId('fp1', 100), 'fp1'); // new
  await store.putDoc('fp1', { numPages: 100, bookmarks: [] });
  assert.equal(await store.resolveDocId('fp1', 100), 'fp1'); // same book
  assert.equal(await store.resolveDocId('fp1', 12), 'fp1~12'); // different file, same fingerprint
  await store.putDoc('fp2', { bookmarks: [] }); // old record without page count
  assert.equal(await store.resolveDocId('fp2', 50), 'fp2');
});

test('bookmarks made in another reader merge without duplicating pages', () => {
  const into = [{ id: 'a', page: 5, label: 'Mine' }];
  store.mergeBookmarks(into, [{ id: 'b', page: 5, label: 'Theirs' }, { id: 'c', page: 2, label: 'New' }]);
  assert.deepEqual(into.map((b) => `${b.page}:${b.label}`), ['2:New', '5:Mine']);
});

test('allDocs lists records newest first and normalizes them', async () => {
  reset();
  await store.putDoc('old', { title: 'Old', lastOpened: 1, bookmarks: [{ page: 1 }, { page: 1 }] });
  await store.putDoc('new', { title: 'New', lastOpened: 2 });
  const docs = await store.allDocs();
  assert.deepEqual(docs.map((d) => d.title), ['New', 'Old']);
  assert.equal(docs[1].bookmarks.length, 1);
});

test('PDF links are found behind other readers', () => {
  assert.equal(
    store.extractPdfUrl('chrome-extension://otherid/reader.html?file=https%3A%2F%2Farxiv.org%2Fpdf%2F2301.00001'),
    'https://arxiv.org/pdf/2301.00001',
  );
  assert.equal(store.extractPdfUrl('https://x.org/a.pdf'), 'https://x.org/a.pdf');
  assert.equal(store.extractPdfUrl('chrome://settings'), null);
});

test('reader addresses are short, and old ones still work', () => {
  const f = 'file:///C:/Users/berka/OneDrive/Masa%C3%BCst%C3%BC/Windows%20System%20Internals%207e%20Part%201.pdf';
  assert.equal(store.viewerUrl({ file: f, page: 5 }), `chrome-extension://testid/read.html?${f}#page=5`);
  assert.equal(store.extractPdfUrl(`chrome-extension://testid/read.html?${f}#page=5`), f);
  assert.equal(store.extractPdfUrl(`chrome-extension://testid/viewer.html?file=${encodeURIComponent(f)}`), f);
  const web = 'https://x.org/get.pdf?id=3&lang=tr';
  assert.equal(store.extractPdfUrl(store.viewerUrl({ file: web })), web);
  assert.deepEqual(store.parseViewerQuery('?local=My%20book.pdf'), { local: 'My book.pdf' });
  assert.deepEqual(store.parseViewerQuery(''), {});
});

test('notes export lists bookmarks and highlights in reading order', () => {
  const md = store.notesMarkdown({
    title: 'Book.pdf', numPages: 9,
    bookmarks: [{ page: 5, label: 'Page 5', color: 'red' }, { page: 2, label: 'Intro', note: 'read\nagain', color: 'blue' }],
    highlights: [
      { id: 'b', page: 3, color: 'yellow', text: 'lower line', rects: [[10, 100, 50, 90]] },
      { id: 'a', page: 3, color: 'green', text: 'upper   line', note: 'key idea', rects: [[10, 500, 50, 490]] },
    ],
  }, { date: new Date('2026-12-07T10:00:00Z') });
  assert.match(md, /^# Book\.pdf/);
  assert.ok(md.indexOf('Intro') < md.indexOf('p. 5'), 'bookmarks by page');
  assert.match(md, /\*\*p\. 2\*\* — Intro: read again/);
  assert.match(md, /\*\*p\. 5\*\*\n/);
  assert.ok(md.indexOf('upper line') < md.indexOf('lower line'), 'top of page first');
  assert.match(md, /> upper line\n\nNote: key idea/);
  assert.equal(store.safeFileName('a/b:c.pdf'), 'a b c');
});

test('reading time is formatted for people', () => {
  assert.equal(store.fmtDuration(20), 'under a minute');
  assert.equal(store.fmtDuration(600), '10 min');
  assert.equal(store.fmtDuration(3600 * 2 + 60 * 5), '2 h 5 min');
});
