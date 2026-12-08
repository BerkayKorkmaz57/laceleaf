// .lale — Laceleaf's bookmarks file, kept next to a PDF so its bookmarks travel with it.
//
// Layout (all integers little-endian):
//   0  3  magic        FA DD ED
//   3  1  version      1
//   4  1  flags        bit 0: payload is deflate-raw compressed
//   5  3  reserved     0
//   8  4  length       payload length in bytes
//  12  4  crc32        CRC-32 (IEEE) of the payload as stored
//  16  …  payload      UTF-8 JSON (see toPayload)

export const LALE_MAGIC = [0xfa, 0xdd, 0xed];
export const LALE_VERSION = 1;
const HEADER = 16;
const FLAG_DEFLATE = 1;

let table = null;
export function crc32(bytes) {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function pipe(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

// What goes into the file: the reading data only, nothing about this computer.
function toPayload(rec, fingerprint) {
  return {
    app: 'laceleaf',
    fingerprint,
    numPages: rec.numPages,
    title: rec.title,
    lastPage: rec.lastPage,
    bookmarks: (rec.bookmarks || []).map(({ id, page, color, label, note, created }) => ({ id, page, color, label, note, created })),
    highlights: rec.highlights || [],
  };
}

/** @returns {Promise<Uint8Array>} */
export async function encodeLale(rec, fingerprint) {
  const json = new TextEncoder().encode(JSON.stringify(toPayload(rec, fingerprint)));
  const body = await pipe(json, new CompressionStream('deflate-raw'));
  const out = new Uint8Array(HEADER + body.length);
  const dv = new DataView(out.buffer);
  out.set(LALE_MAGIC, 0);
  out[3] = LALE_VERSION;
  out[4] = FLAG_DEFLATE;
  dv.setUint32(8, body.length, true);
  dv.setUint32(12, crc32(body), true);
  out.set(body, HEADER);
  return out;
}

export function isLale(bytes) {
  return bytes?.length >= HEADER && LALE_MAGIC.every((b, i) => bytes[i] === b);
}

/** The checksum in the header: changes whenever the content changes. */
export function laleId(bytes) {
  return isLale(bytes) ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true) : null;
}

/**
 * @returns {Promise<{ok: true, data: object, id: number} | {ok: false, reason: 'not-lale'|'newer'|'damaged'}>}
 */
export async function decodeLale(bytes) {
  bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isLale(bytes)) return { ok: false, reason: 'not-lale' };
  if (bytes[3] > LALE_VERSION) return { ok: false, reason: 'newer' };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = dv.getUint32(8, true);
  const crc = dv.getUint32(12, true);
  const body = bytes.subarray(HEADER, HEADER + len);
  if (body.length !== len || crc32(body) !== crc) return { ok: false, reason: 'damaged' };
  try {
    const json = bytes[4] & FLAG_DEFLATE ? await pipe(body, new DecompressionStream('deflate-raw')) : body;
    const data = JSON.parse(new TextDecoder().decode(json));
    if (data?.app !== 'laceleaf' || !data.fingerprint) return { ok: false, reason: 'damaged' };
    return { ok: true, data, id: crc };
  } catch {
    return { ok: false, reason: 'damaged' };
  }
}
