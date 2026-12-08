import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeLale, decodeLale, laleId, crc32, isLale } from '../lale.js';

const rec = {
  title: 'Book.pdf', numPages: 6, lastPage: 4, laleSeen: 123, stats: { secs: 99 },
  bookmarks: [{ id: 'a', page: 2, color: 'teal', label: 'Ch 1', note: 'çok iyi', created: 1 }],
  highlights: [{ id: 'h', page: 3, color: 'yellow', text: 'x', rects: [[1, 2, 3, 4]] }],
};

test('.lale files start with FA DD ED and round-trip their content', async () => {
  const bytes = await encodeLale(rec, 'fp1');
  assert.deepEqual([...bytes.subarray(0, 4)], [0xfa, 0xdd, 0xed, 1]);
  assert.ok(isLale(bytes));
  const res = await decodeLale(bytes);
  assert.equal(res.ok, true);
  assert.equal(res.data.fingerprint, 'fp1');
  assert.equal(res.data.lastPage, 4);
  assert.deepEqual(res.data.bookmarks, rec.bookmarks);
  assert.deepEqual(res.data.highlights, rec.highlights.map((h) => ({ note: '', ...h })));
  assert.equal(res.data.laleSeen, undefined, 'local bookkeeping stays out of the file');
  assert.equal(res.data.stats, undefined);
  assert.equal(res.id, laleId(bytes));
});

test('same content gives the same id; changed content a new one', async () => {
  const a = laleId(await encodeLale(rec, 'fp1'));
  assert.equal(laleId(await encodeLale({ ...rec }, 'fp1')), a);
  assert.notEqual(laleId(await encodeLale({ ...rec, lastPage: 5 }, 'fp1')), a);
});

test('damaged, foreign and newer files are refused', async () => {
  const bytes = await encodeLale(rec, 'fp1');
  const broken = bytes.slice(); broken[broken.length - 1] ^= 0xff;
  assert.deepEqual(await decodeLale(broken), { ok: false, reason: 'damaged' });
  assert.deepEqual(await decodeLale(new TextEncoder().encode('%PDF-1.7 not a lale file')), { ok: false, reason: 'not-lale' });
  const newer = bytes.slice(); newer[3] = 9;
  assert.deepEqual(await decodeLale(newer), { ok: false, reason: 'newer' });
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926); // standard CRC-32 check value
});

// ---- Hostile files ------------------------------------------------------
import { crc32 as _crc } from '../lale.js';

async function forge(json, { deflate = true, version = 1 } = {}) {
  const raw = typeof json === 'string' ? new TextEncoder().encode(json) : json;
  const body = deflate ? new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer()) : raw;
  const out = new Uint8Array(16 + body.length);
  const dv = new DataView(out.buffer);
  out.set([0xfa, 0xdd, 0xed, version, deflate ? 1 : 0]);
  dv.setUint32(8, body.length, true);
  dv.setUint32(12, _crc(body), true);
  out.set(body, 16);
  return out;
}

test('a decompression bomb is refused instead of filling memory', async () => {
  const bomb = new Uint8Array(80 * 1024 * 1024); // 80 MB of zeros → ~80 KB compressed
  const res = await decodeLale(await forge(bomb));
  assert.deepEqual(res, { ok: false, reason: 'damaged' });
});

test('a header claiming a huge payload is refused', async () => {
  const f = await forge('{}');
  new DataView(f.buffer).setUint32(8, 0xffffffff, true);
  assert.equal((await decodeLale(f)).ok, false);
});

test('crafted entries are dropped or cleaned', async () => {
  const evil = {
    app: 'laceleaf', fingerprint: 'fp', numPages: 5, lastPage: 99,
    bookmarks: [{ page: 2, label: 'ok' }, { page: 0 }, { page: 6 }, { page: '3' }, null, 'x'],
    highlights: [
      { id: 'a', page: 1, color: '__proto__', rects: [[1, 2, 3, 4], [1, 2, 'x', 4], [NaN]], text: 'y'.repeat(50000) },
      { id: 'b', page: 1, rects: 'nope' },
      { id: 'c', page: 9, rects: [[1, 2, 3, 4]] },
      { page: 1, rects: [[1, 2, 3, 4]] },
    ],
  };
  const res = await decodeLale(await forge(JSON.stringify(evil)));
  assert.equal(res.ok, true);
  assert.deepEqual(res.data.bookmarks.map((b) => b.page), [2]);
  assert.equal(res.data.highlights.length, 1);
  assert.deepEqual(res.data.highlights[0].rects, [[1, 2, 3, 4]]);
  assert.equal(res.data.highlights[0].text.length, 20000);
  assert.equal(res.data.lastPage, undefined);
});

test('__proto__ keys in a file don\'t change object prototypes', async () => {
  const res = await decodeLale(await forge('{"app":"laceleaf","fingerprint":"fp","__proto__":{"polluted":1},"bookmarks":[],"highlights":[]}'));
  assert.equal(res.ok, true);
  assert.equal({}.polluted, undefined);
  assert.equal(res.data.polluted, undefined);
});
