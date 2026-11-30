/**
 * Shrink the images inside a PDF and leave everything else alone.
 *
 * Text stays text, vectors stay vectors, links, form fields and bookmarks are
 * untouched: only image streams are rewritten. That is the difference from
 * rendering every page to a picture, which is what most "strong" compressors
 * do and what makes their output unsearchable.
 *
 * For every image:
 * 1. Find how large it is actually drawn, by walking each page's content
 *    stream (and the forms it calls) and tracking the transformation matrix.
 *    An image drawn 3 inches wide needs at most 3 x DPI pixels across. Images
 *    that are only reachable some other way (annotation appearances, patterns)
 *    are capped at the size of the largest page instead, which is never
 *    smaller than what they can show.
 * 2. Decode it, resample it down to that size (area averaging, done here in
 *    JavaScript so the browser and the Node checks produce the same pixels),
 *    and encode it as JPEG. A soft mask (transparency) is resampled with it
 *    and kept lossless.
 * 3. Keep the new version only if it is clearly smaller.
 *
 * Images this does not touch, on purpose:
 * - CMYK, Indexed, Separation, DeviceN and Lab colour: re-encoding through a
 *   browser's RGB pipeline would shift their colours.
 * - 1-bit scans, stencil masks, JBIG2, CCITT and JPEG 2000: already compact
 *   or not safely decodable here.
 * - Images with a /Decode array or a colour-key /Mask, whose exact sample
 *   values matter and would not survive lossy encoding.
 *
 * The JPEG codec is injected (src/utils/imageCodecBrowser.js in the browser,
 * scripts/lib/image-codec-node.mjs in Node checks).
 */

import { loadPdfLib } from './pdfLibLazy.js';

export const IMAGE_PRESETS = {
  balanced: { dpi: 150, quality: 0.75 },
  strong: { dpi: 100, quality: 0.6 },
};

const MIN_SIDE = 64; // icons and logos: not worth a generation of JPEG loss
const MIN_STREAM_BYTES = 16 * 1024;
const RESAMPLE_THRESHOLD = 0.85; // resample only when it removes a real share of pixels
const REPLACE_IF_RESAMPLED = 0.9; // new bytes must be under 90% of the old
const REPLACE_IF_REENCODED = 0.75; // re-encoding a JPEG at full size must save a quarter
const MAX_FORM_DEPTH = 12;

// ---------------------------------------------------------------------------
// Matrices and content streams

function multiply(m, n) {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

const WHITESPACE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMITERS = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);

/**
 * Yield the operators of a content stream with their numeric and name
 * operands. Strings, arrays, dictionaries and inline image data are skipped
 * correctly so a "cm" or "Do" inside them is never mistaken for an operator.
 */
function* operators(bytes) {
  const n = bytes.length;
  let i = 0;
  let operands = [];
  const isRegular = (c) => !WHITESPACE.has(c) && !DELIMITERS.has(c);

  while (i < n) {
    const c = bytes[i];
    if (WHITESPACE.has(c)) { i += 1; continue; }
    if (c === 37) { // % comment
      while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i += 1;
      continue;
    }
    if (c === 40) { // (literal string)
      let depth = 1;
      i += 1;
      while (i < n && depth > 0) {
        if (bytes[i] === 92) i += 2;
        else {
          if (bytes[i] === 40) depth += 1;
          else if (bytes[i] === 41) depth -= 1;
          i += 1;
        }
      }
      operands.push(null);
      continue;
    }
    if (c === 60) {
      if (bytes[i + 1] === 60) { i += 2; operands.push(null); continue; } // <<
      while (i < n && bytes[i] !== 62) i += 1; // <hex>
      i += 1;
      operands.push(null);
      continue;
    }
    if (c === 62 && bytes[i + 1] === 62) { i += 2; continue; } // >>
    if (c === 91 || c === 93 || c === 123 || c === 125 || c === 41 || c === 62) { i += 1; continue; }
    if (c === 47) { // /Name
      let j = i + 1;
      while (j < n && isRegular(bytes[j])) j += 1;
      let name = '';
      for (let k = i + 1; k < j; k += 1) name += String.fromCharCode(bytes[k]);
      operands.push({ name: name.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) });
      i = j;
      continue;
    }
    let j = i;
    while (j < n && isRegular(bytes[j])) j += 1;
    let token = '';
    for (let k = i; k < j; k += 1) token += String.fromCharCode(bytes[k]);
    i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(token)) {
      operands.push(Number(token));
      continue;
    }
    if (token === 'BI') {
      // Inline image: skip its dictionary up to ID, then its binary data up to
      // an EI that stands alone between whitespace.
      while (i < n) {
        if (bytes[i] === 73 && bytes[i + 1] === 68 && WHITESPACE.has(bytes[i + 2]) && WHITESPACE.has(bytes[i - 1])) { i += 3; break; }
        i += 1;
      }
      while (i < n) {
        if (WHITESPACE.has(bytes[i - 1]) && bytes[i] === 69 && bytes[i + 1] === 73 && (i + 2 >= n || WHITESPACE.has(bytes[i + 2]))) { i += 2; break; }
        i += 1;
      }
      operands = [];
      continue;
    }
    if (token) yield { op: token, operands };
    operands = [];
  }
}

// ---------------------------------------------------------------------------
// Pixels

function unpredictPng(data, columns, colors) {
  const rowLength = columns * colors;
  const rows = Math.floor(data.length / (rowLength + 1));
  const out = new Uint8Array(rows * rowLength);
  for (let r = 0; r < rows; r += 1) {
    const type = data[r * (rowLength + 1)];
    const src = r * (rowLength + 1) + 1;
    const dst = r * rowLength;
    const prev = dst - rowLength;
    for (let x = 0; x < rowLength; x += 1) {
      const raw = data[src + x];
      const left = x >= colors ? out[dst + x - colors] : 0;
      const up = r > 0 ? out[prev + x] : 0;
      const upLeft = r > 0 && x >= colors ? out[prev + x - colors] : 0;
      let value;
      switch (type) {
        case 0: value = raw; break;
        case 1: value = raw + left; break;
        case 2: value = raw + up; break;
        case 3: value = raw + ((left + up) >> 1); break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          value = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
          break;
        }
        default: return null;
      }
      out[dst + x] = value & 0xff;
    }
  }
  return out;
}

function areaWeights(srcSize, dstSize) {
  const scale = srcSize / dstSize;
  const starts = new Int32Array(dstSize);
  const counts = new Int32Array(dstSize);
  const weights = [];
  for (let o = 0; o < dstSize; o += 1) {
    const from = o * scale;
    const to = Math.min(srcSize, (o + 1) * scale);
    const first = Math.floor(from);
    const last = Math.min(srcSize - 1, Math.ceil(to) - 1);
    starts[o] = first;
    counts[o] = last - first + 1;
    let total = 0;
    const row = [];
    for (let s = first; s <= last; s += 1) {
      const w = Math.min(to, s + 1) - Math.max(from, s);
      row.push(w);
      total += w;
    }
    weights.push(Float32Array.from(row, (w) => w / total));
  }
  return { starts, counts, weights };
}

/** Area-averaging downscale, separable, for 1 or 3 channels of 8-bit samples. */
export function resampleArea(src, sw, sh, channels, dw, dh) {
  const xs = areaWeights(sw, dw);
  const ys = areaWeights(sh, dh);
  const mid = new Float32Array(dw * sh * channels);
  for (let y = 0; y < sh; y += 1) {
    const srow = y * sw;
    const mrow = y * dw;
    for (let x = 0; x < dw; x += 1) {
      const start = xs.starts[x];
      const w = xs.weights[x];
      for (let c = 0; c < channels; c += 1) {
        let acc = 0;
        for (let k = 0; k < w.length; k += 1) acc += src[(srow + start + k) * channels + c] * w[k];
        mid[(mrow + x) * channels + c] = acc;
      }
    }
  }
  const out = new Uint8Array(dw * dh * channels);
  for (let y = 0; y < dh; y += 1) {
    const start = ys.starts[y];
    const w = ys.weights[y];
    const orow = y * dw;
    for (let x = 0; x < dw; x += 1) {
      for (let c = 0; c < channels; c += 1) {
        let acc = 0;
        for (let k = 0; k < w.length; k += 1) acc += mid[((start + k) * dw + x) * channels + c] * w[k];
        out[(orow + x) * channels + c] = Math.min(255, Math.max(0, Math.round(acc)));
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// PDF objects

function refKey(ref) {
  return `${ref.objectNumber} ${ref.generationNumber}`;
}

function filterNames(lib, dict) {
  const filter = dict.lookup(lib.PDFName.of('Filter'));
  if (!filter) return [];
  if (filter instanceof lib.PDFName) return [filter.decodeText()];
  if (filter instanceof lib.PDFArray) {
    return filter.asArray().map((f) => (f instanceof lib.PDFName ? f.decodeText() : '?'));
  }
  return ['?'];
}

/** Number of colour components, or null for colour spaces left untouched. */
function componentsOf(lib, context, colorSpace) {
  const cs = colorSpace instanceof lib.PDFRef ? context.lookup(colorSpace) : colorSpace;
  if (cs instanceof lib.PDFName) {
    const name = cs.decodeText();
    if (name === 'DeviceRGB') return 3;
    if (name === 'DeviceGray') return 1;
    return null;
  }
  if (cs instanceof lib.PDFArray && cs.size() >= 1) {
    const family = cs.lookup(0);
    const name = family instanceof lib.PDFName ? family.decodeText() : '';
    if (name === 'CalRGB') return 3;
    if (name === 'CalGray') return 1;
    if (name === 'ICCBased') {
      const profile = cs.lookup(1);
      const components = profile?.dict?.lookup(lib.PDFName.of('N'));
      const value = components instanceof lib.PDFNumber ? components.asNumber() : null;
      return value === 3 || value === 1 ? value : null;
    }
  }
  return null;
}

function numberOf(lib, dict, key) {
  const value = dict.lookup(lib.PDFName.of(key));
  return value instanceof lib.PDFNumber ? value.asNumber() : null;
}

/**
 * Decode an image stream to raw 8-bit samples, or explain why not.
 * @returns {Promise<{ data: Uint8Array, width: number, height: number } | { skip: string }>}
 */
async function decodeSamples(lib, stream, channels, codec) {
  const dict = stream.dict;
  const width = numberOf(lib, dict, 'Width');
  const height = numberOf(lib, dict, 'Height');
  const filters = filterNames(lib, dict);
  if (filters.length > 1) return { skip: 'filter chain' };
  const filter = filters[0] || null;

  if (filter === 'DCTDecode') {
    const decoded = await codec.decodeJpeg(stream.getContents(), channels);
    if (decoded.width !== width || decoded.height !== height) return { skip: 'size mismatch' };
    return decoded;
  }
  if (filter !== null && filter !== 'FlateDecode') return { skip: `filter ${filter}` };

  let data = lib.decodePDFRawStream(stream).decode();
  let parms = dict.lookup(lib.PDFName.of('DecodeParms'));
  if (parms instanceof lib.PDFArray) parms = parms.lookup(0);
  const predictor = parms instanceof lib.PDFDict ? numberOf(lib, parms, 'Predictor') : null;
  if (predictor && predictor >= 10) {
    const columns = numberOf(lib, parms, 'Columns') ?? width;
    const colors = numberOf(lib, parms, 'Colors') ?? channels;
    const bpc = numberOf(lib, parms, 'BitsPerComponent') ?? 8;
    if (columns !== width || colors !== channels || bpc !== 8) return { skip: 'predictor parameters' };
    data = unpredictPng(data, columns, colors);
    if (!data) return { skip: 'predictor data' };
  } else if (predictor && predictor > 1) {
    return { skip: 'TIFF predictor' };
  }
  if (data.length < width * height * channels) return { skip: 'short data' };
  return { data: data.subarray(0, width * height * channels), width, height };
}

/**
 * Walk every page's drawing and record the largest size (in points) at which
 * each image XObject is drawn.
 */
function measurePlacements(lib, doc) {
  const { context } = doc;
  const placements = new Map();
  const XObject = lib.PDFName.of('XObject');
  const Subtype = lib.PDFName.of('Subtype');

  const streamBytes = (stream) => {
    if (stream instanceof lib.PDFRawStream) return lib.decodePDFRawStream(stream).decode();
    return stream.getContents?.() || new Uint8Array(0);
  };

  const walk = (bytes, resources, startCtm, depth, activeForms) => {
    const xobjects = resources?.lookupMaybe?.(XObject, lib.PDFDict);
    let ctm = startCtm;
    const stack = [];
    for (const { op, operands } of operators(bytes)) {
      if (op === 'q') stack.push(ctm);
      else if (op === 'Q') ctm = stack.pop() || startCtm;
      else if (op === 'cm' && operands.length >= 6 && operands.slice(-6).every((v) => typeof v === 'number')) {
        ctm = multiply(operands.slice(-6), ctm);
      } else if (op === 'Do' && xobjects && operands.length && operands[operands.length - 1]?.name) {
        const entry = xobjects.get(lib.PDFName.of(operands[operands.length - 1].name));
        if (!(entry instanceof lib.PDFRef)) continue;
        const target = context.lookup(entry);
        if (!(target instanceof lib.PDFStream)) continue;
        const subtype = target.dict.lookup(Subtype);
        const kind = subtype instanceof lib.PDFName ? subtype.decodeText() : '';
        if (kind === 'Image') {
          const w = Math.hypot(ctm[0], ctm[1]);
          const h = Math.hypot(ctm[2], ctm[3]);
          const key = refKey(entry);
          const seen = placements.get(key) || { width: 0, height: 0 };
          placements.set(key, { width: Math.max(seen.width, w), height: Math.max(seen.height, h) });
        } else if (kind === 'Form' && depth < MAX_FORM_DEPTH && !activeForms.has(refKey(entry))) {
          const matrix = target.dict.lookup(lib.PDFName.of('Matrix'));
          const m = matrix instanceof lib.PDFArray && matrix.size() === 6
            ? matrix.asArray().map((v) => (v instanceof lib.PDFNumber ? v.asNumber() : 0))
            : [1, 0, 0, 1, 0, 0];
          const formResources = target.dict.lookupMaybe(lib.PDFName.of('Resources'), lib.PDFDict) || resources;
          activeForms.add(refKey(entry));
          try {
            walk(streamBytes(target), formResources, multiply(m, ctm), depth + 1, activeForms);
          } catch {
            // an unreadable form leaves its images on the page-size cap
          }
          activeForms.delete(refKey(entry));
        }
      }
    }
  };

  let largestPage = { width: 0, height: 0 };
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    largestPage = { width: Math.max(largestPage.width, width), height: Math.max(largestPage.height, height) };
    const contents = page.node.Contents();
    const parts = contents instanceof lib.PDFArray
      ? contents.asArray().map((ref) => context.lookup(ref))
      : [contents];
    const chunks = [];
    for (const part of parts) {
      if (part instanceof lib.PDFStream) {
        try { chunks.push(streamBytes(part)); } catch { /* unreadable content: nothing measured */ }
      }
    }
    const total = chunks.reduce((sum, c) => sum + c.length + 1, 0);
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { joined.set(c, offset); offset += c.length; joined[offset++] = 10; }
    try {
      walk(joined, page.node.Resources(), [1, 0, 0, 1, 0, 0], 0, new Set());
    } catch {
      // a malformed page keeps the page-size cap for its images
    }
  }
  return { placements, largestPage };
}

// ---------------------------------------------------------------------------
// The pass

/**
 * @param {Uint8Array|ArrayBuffer} srcBytes
 * @param {{
 *   dpi: number,
 *   quality: number,
 *   codec: { decodeJpeg: Function, encodeJpeg: Function },
 *   onProgress?: (done: number, total: number) => void,
 * }} options
 * @returns {Promise<{ bytes: Uint8Array, report: {
 *   images: number, resampled: number, reencoded: number, kept: number,
 *   skipped: Record<string, number>, imageBytesBefore: number, imageBytesAfter: number } }>}
 */
export async function compressImages(srcBytes, { dpi, quality, codec, onProgress } = {}) {
  if (!codec) throw new Error('compressImages needs an image codec');
  const lib = await loadPdfLib();
  const input = srcBytes instanceof Uint8Array ? srcBytes : new Uint8Array(srcBytes);
  const doc = await lib.PDFDocument.load(input, { updateMetadata: false });
  const { context } = doc;
  const N = (key) => lib.PDFName.of(key);

  const { placements, largestPage } = measurePlacements(lib, doc);

  const images = [];
  const smaskRefs = new Set();
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof lib.PDFRawStream)) continue;
    const subtype = object.dict.lookup(N('Subtype'));
    if (!(subtype instanceof lib.PDFName) || subtype.decodeText() !== 'Image') continue;
    const smask = object.dict.get(N('SMask'));
    if (smask instanceof lib.PDFRef) smaskRefs.add(refKey(smask));
    images.push({ ref, stream: object });
  }

  const report = { images: 0, resampled: 0, reencoded: 0, kept: 0, skipped: {}, imageBytesBefore: 0, imageBytesAfter: 0 };
  const skip = (reason) => { report.skipped[reason] = (report.skipped[reason] || 0) + 1; };
  const candidates = images.filter(({ ref }) => !smaskRefs.has(refKey(ref)));
  report.images = candidates.length;

  let done = 0;
  for (const { ref, stream } of candidates) {
    onProgress?.(done, candidates.length);
    done += 1;
    const dict = stream.dict;
    const oldBytes = stream.getContentsSize();

    const width = numberOf(lib, dict, 'Width');
    const height = numberOf(lib, dict, 'Height');
    const bpc = numberOf(lib, dict, 'BitsPerComponent');
    const imageMask = dict.lookup(N('ImageMask'));
    if (imageMask instanceof lib.PDFBool && imageMask.asBoolean()) { skip('stencil mask'); continue; }
    if (!width || !height || bpc !== 8) { skip('not 8-bit'); continue; }
    if (dict.lookup(N('Decode'))) { skip('decode array'); continue; }
    if (dict.lookup(N('Mask')) instanceof lib.PDFArray) { skip('colour-key mask'); continue; }
    const channels = componentsOf(lib, context, dict.get(N('ColorSpace')));
    if (!channels) { skip('colour space'); continue; }
    if (Math.min(width, height) < MIN_SIDE || oldBytes < MIN_STREAM_BYTES) { skip('small'); continue; }

    // Pixels needed: drawn size at the chosen DPI, or the page-size cap.
    const drawn = placements.get(refKey(ref)) || largestPage;
    const neededW = (drawn.width / 72) * dpi;
    const neededH = (drawn.height / 72) * dpi;
    const factor = Math.min(1, Math.max(neededW / width, neededH / height));
    const resample = factor < RESAMPLE_THRESHOLD;
    const isJpeg = filterNames(lib, dict)[0] === 'DCTDecode';
    if (!resample && isJpeg && quality >= 0.9) { skip('already sized'); continue; }

    let decoded;
    try {
      decoded = await decodeSamples(lib, stream, channels, codec);
    } catch {
      skip('undecodable');
      continue;
    }
    if (decoded.skip) { skip(decoded.skip); continue; }

    const newW = resample ? Math.max(1, Math.round(width * factor)) : width;
    const newH = resample ? Math.max(1, Math.round(height * factor)) : height;
    const pixels = resample ? resampleArea(decoded.data, width, height, channels, newW, newH) : decoded.data;
    decoded = null;
    const jpegBytes = await codec.encodeJpeg({ data: pixels, width: newW, height: newH, channels }, quality);

    // Soft mask: resample with the image, keep it lossless.
    let newSmask = null;
    let smaskSaving = 0;
    const smaskRef = dict.get(N('SMask'));
    if (resample && smaskRef instanceof lib.PDFRef) {
      const smask = context.lookup(smaskRef);
      const sw = smask instanceof lib.PDFRawStream ? numberOf(lib, smask.dict, 'Width') : null;
      const sh = smask instanceof lib.PDFRawStream ? numberOf(lib, smask.dict, 'Height') : null;
      const eligible = sw && sh && numberOf(lib, smask.dict, 'BitsPerComponent') === 8
        && !smask.dict.lookup(N('Matte')) && !smask.dict.lookup(N('Decode'));
      if (eligible) {
        try {
          const maskSamples = await decodeSamples(lib, smask, 1, codec);
          if (!maskSamples.skip) {
            const mw = Math.max(1, Math.round(sw * factor));
            const mh = Math.max(1, Math.round(sh * factor));
            const maskDict = smask.dict.clone(context);
            for (const key of ['Filter', 'DecodeParms', 'Length']) maskDict.delete(N(key));
            maskDict.set(N('Width'), lib.PDFNumber.of(mw));
            maskDict.set(N('Height'), lib.PDFNumber.of(mh));
            // flateStream builds its own dict (with the Flate filter); carry the
            // mask's remaining entries over.
            newSmask = context.flateStream(resampleArea(maskSamples.data, sw, sh, 1, mw, mh), {});
            for (const [key, value] of maskDict.entries()) newSmask.dict.set(key, value);
            smaskSaving = smask.getContentsSize() - newSmask.getContentsSize();
          }
        } catch {
          newSmask = null;
        }
      }
    }

    const limit = resample ? REPLACE_IF_RESAMPLED : REPLACE_IF_REENCODED;
    if (jpegBytes.length - smaskSaving >= oldBytes * limit) {
      report.kept += 1;
      continue;
    }

    const newDict = dict.clone(context);
    for (const key of ['Filter', 'DecodeParms', 'Length']) newDict.delete(N(key));
    newDict.set(N('Filter'), N('DCTDecode'));
    newDict.set(N('Width'), lib.PDFNumber.of(newW));
    newDict.set(N('Height'), lib.PDFNumber.of(newH));
    newDict.set(N('BitsPerComponent'), lib.PDFNumber.of(8));
    if (channels === 1) {
      // Both codecs write three-component JPEG; gray samples are copied into
      // every channel, which looks identical in DeviceRGB.
      newDict.set(N('ColorSpace'), N('DeviceRGB'));
    }
    context.assign(ref, lib.PDFRawStream.of(newDict, jpegBytes));
    if (newSmask) context.assign(smaskRef, newSmask);

    report.imageBytesBefore += oldBytes;
    report.imageBytesAfter += jpegBytes.length;
    if (resample) report.resampled += 1;
    else report.reencoded += 1;
  }
  onProgress?.(candidates.length, candidates.length);

  const bytes = await doc.save({ useObjectStreams: true, updateFieldAppearances: false });
  return { bytes, report };
}
