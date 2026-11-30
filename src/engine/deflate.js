/**
 * Deflate, shared by everything in this repo that has to write a compressed
 * stream: PNGs lifted out of a PDF and images rewritten in place by the
 * grayscale converter.
 *
 * It uses CompressionStream, which is present in every browser the site
 * targets and in Node 18+. The stored-block fallback exists so a missing
 * CompressionStream produces a larger file rather than a failed conversion.
 */

export function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** zlib stream made of stored (uncompressed) deflate blocks — valid, just big. */
function zlibStored(data) {
  const MAX = 65535;
  const blocks = Math.max(1, Math.ceil(data.length / MAX));
  const out = new Uint8Array(2 + blocks * 5 + data.length + 4);
  let p = 0;
  out[p++] = 0x78; // CM=8, CINFO=7
  out[p++] = 0x01; // FCHECK so (0x78<<8|0x01) % 31 === 0
  for (let i = 0; i < blocks; i++) {
    const start = i * MAX;
    const len = Math.min(MAX, data.length - start);
    out[p++] = i === blocks - 1 ? 1 : 0;
    out[p++] = len & 0xff;
    out[p++] = (len >> 8) & 0xff;
    out[p++] = ~len & 0xff;
    out[p++] = (~len >> 8) & 0xff;
    out.set(data.subarray(start, start + len), p);
    p += len;
  }
  const sum = adler32(data);
  out[p++] = (sum >>> 24) & 0xff;
  out[p++] = (sum >>> 16) & 0xff;
  out[p++] = (sum >>> 8) & 0xff;
  out[p++] = sum & 0xff;
  return out.subarray(0, p);
}

export async function deflate(data) {
  if (typeof CompressionStream === 'undefined') return zlibStored(data);
  try {
    // 'deflate' is the zlib-wrapped variant, which is what PNG's IDAT expects.
    const cs = new CompressionStream('deflate');
    const writer = cs.writable.getWriter();
    writer.write(data);
    writer.close();
    const chunks = [];
    const reader = cs.readable.getReader();
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const c of chunks) {
      out.set(c, p);
      p += c.length;
    }
    return out;
  } catch {
    return zlibStored(data);
  }
}

function chunk(type, body) {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/**
 * Encode raw pixels as a PNG.
 *
 * @param {{width:number, height:number, data:Uint8Array|Uint8ClampedArray, channels:3|4}} raw
 * @returns {Promise<Uint8Array>}
 */
