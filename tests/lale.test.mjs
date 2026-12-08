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
  assert.deepEqual(res.data.highlights, rec.highlights);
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
