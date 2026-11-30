/**
 * Convert a PDF to grayscale without re-rendering it.
 *
 * The usual way to do this is to rasterize every page, which destroys the
 * text and, measured on a 12-page vector file, multiplied its size by nearly
 * 300. The other usual way is Ghostscript, which is AGPL. So this does the
 * work the PDF's own way instead: it rewrites the colour operators inside the
 * content streams and converts the images to gray. Text stays text, links and
 * fields stay where they are, and files usually get smaller, because a gray
 * image carries a third of the samples a colour one does.
 *
 * The conversions are the ones the PDF specification itself defines
 * (ISO 32000-1, 8.6.5.6), not a formula of our own:
 *
 *   DeviceRGB  -> DeviceGray:  gray = 0.3 R + 0.59 G + 0.11 B
 *   DeviceCMYK -> DeviceRGB:   R = 1 - min(1, C + K), and so on per channel
 *
 * and CMYK reaches gray through RGB. This matters for the complaint that
 * defines the category: black must stay black. Pure black arrives as
 * `0 0 0 rg` or `0 0 0 1 k`, and both come out of these formulas as exactly
 * 0, not as 92% gray.
 *
 * Anything this cannot convert is counted and named rather than passed off as
 * converted. A PostScript tint transform, an unusual filter chain: the caller
 * gets told, because a page that is still partly coloured is the one thing a
 * user of this tool cannot be allowed to discover at the print shop.
 */

import { loadPdfLib } from './pdfLibLazy.js';
import { deflate as deflateBytes } from './deflate.js';

// pdf-lib is loaded through pdfLibLazy so the tool page does not pay for it
// until a file arrives. These are filled in once, before any work starts:
// PDFDict.get() keys on PDFName IDENTITY, so a second copy of pdf-lib would
// make every lookup here silently miss.
let lib = null;
let PDFName; let PDFNumber; let PDFArray; let PDFDict; let PDFRawStream;
let PDFRef; let PDFString; let PDFHexString; let decodePDFRawStream;

async function ensureLib() {
  if (lib) return lib;
  lib = await loadPdfLib();
  ({ PDFName, PDFNumber, PDFArray, PDFDict, PDFRawStream, PDFRef, PDFString, PDFHexString, decodePDFRawStream } = lib);
  return lib;
}

export const GRAY_STATUS = {
  CONVERTED: 'converted',
  ALREADY_GRAY: 'alreadyGray',
  PARTIAL: 'partial',
};

/**
 * Grayscale keeps the shades. Pure black and white keeps only two values,
 * which is what a fax machine and an offset plate can actually reproduce:
 * neither can render a grey, so a grey sent to them is turned into something
 * by a device you cannot see or control. Doing it here means you decide.
 */
export const GRAY_MODE = {
  GRAY: 'gray',
  BLACK_AND_WHITE: 'blackAndWhite',
};

/**
 * Where the line between black and white falls. Mid grey goes to black, not
 * white, because a reader would rather see a mark that should have been
 * faint than lose one that should have been there.
 */
const BILEVEL_THRESHOLD = 0.5;

/**
 * Light grey that turns white disappears completely, and on a page of text
 * that is the difference between a watermark vanishing (fine) and a whole
 * paragraph vanishing (not fine). Anything in this band is counted so the
 * user can be told rather than left to find out.
 */
const VANISH_BAND = [BILEVEL_THRESHOLD, 0.95];

const MAX_DEPTH = 12;

// ---------------------------------------------------------------------------
// Colour

/**
 * ISO 32000-1 8.6.5.6. Kept as one function so every path agrees.
 *
 * A neutral colour returns itself rather than going through the weights,
 * because 0.3 + 0.59 + 0.11 is 0.9999999999999999 in floating point. Without
 * this, white converts to not-quite-white and every gray drifts a little.
 */
export function rgbToGray(r, g, b) {
  if (r === g && g === b) return r;
  return 0.3 * r + 0.59 * g + 0.11 * b;
}

/** CMYK reaches gray through the spec's CMYK->RGB, so 0,0,0,1 lands on 0. */
export function cmykToGray(c, m, y, k) {
  return rgbToGray(1 - Math.min(1, c + k), 1 - Math.min(1, m + k), 1 - Math.min(1, y + k));
}

/**
 * Was this colour already neutral? A document that draws its black as
 * `0 0 0 rg` is black and white already; rewriting it to `0 g` is tidier but
 * is not a conversion, and telling the user their file "was converted" when
 * nothing about it looked different would be a small lie.
 */
function isNeutral(values, family) {
  if (family === 'gray') return true;
  if (family === 'rgb') return values[0] === values[1] && values[1] === values[2];
  if (family === 'cmyk') return values[0] === values[1] && values[1] === values[2];
  return false;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Convert n colour components in a known family to one gray component. */
function componentsToGray(values, family) {
  if (family === 'gray') return clamp01(values[0] ?? 0);
  if (family === 'rgb') return clamp01(rgbToGray(values[0] ?? 0, values[1] ?? 0, values[2] ?? 0));
  if (family === 'cmyk') return clamp01(cmykToGray(values[0] ?? 0, values[1] ?? 0, values[2] ?? 0, values[3] ?? 0));
  if (family === 'lab') return clamp01((values[0] ?? 0) / 100); // L* is already lightness
  return null;
}

/** In black-and-white mode every value collapses to one end or the other. */
function applyMode(gray, ctx) {
  if (ctx.mode !== GRAY_MODE.BLACK_AND_WHITE) return gray;
  if (gray > VANISH_BAND[0] && gray < VANISH_BAND[1]) ctx.vanishing += 1;
  return gray > BILEVEL_THRESHOLD ? 1 : 0; // 0 is black: half-grey darkens
}

/** Trim a gray value to something short enough not to bloat the stream. */
function grayText(value) {
  const rounded = Math.round(clamp01(value) * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded).replace(/^0\./, '.');
}

// ---------------------------------------------------------------------------
// Content stream tokenizer that remembers where everything was

const WHITESPACE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMITERS = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);
const isRegular = (c) => !WHITESPACE.has(c) && !DELIMITERS.has(c);

/**
 * Yield every operator with its operands and the byte range it occupies, so a
 * caller can splice a replacement over exactly those bytes. Strings, arrays,
 * dictionaries and inline image data are stepped over so an `rg` inside a
 * string is never mistaken for an operator.
 */
function* operators(bytes) {
  const n = bytes.length;
  let i = 0;
  let operands = [];
  let start = 0;
  let lastStart = -1;
  let pending = false; // have we seen an operand since the last operator?

  const note = (value) => {
    if (!pending) { pending = true; }
    operands.push(value);
  };

  while (i < n) {
    // Every branch below must move `i` forward. If one ever does not, a
    // malformed content stream would spin here until the tab dies, with no
    // error and nothing to report, so the pointer is checked rather than
    // trusted: a byte nothing understood is skipped and the walk goes on.
    if (i === lastStart) {
      i += 1;
      continue;
    }
    lastStart = i;
    const c = bytes[i];
    if (WHITESPACE.has(c)) { i += 1; continue; }
    if (!pending && operands.length === 0) start = i;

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
      note(null);
      continue;
    }
    if (c === 60) {
      if (bytes[i + 1] === 60) { // << dictionary: step over it whole
        let depth = 1;
        i += 2;
        while (i < n && depth > 0) {
          if (bytes[i] === 60 && bytes[i + 1] === 60) { depth += 1; i += 2; continue; }
          if (bytes[i] === 62 && bytes[i + 1] === 62) { depth -= 1; i += 2; continue; }
          i += 1;
        }
        note(null);
        continue;
      }
      while (i < n && bytes[i] !== 62) i += 1; // <hex string>
      i += 1;
      note(null);
      continue;
    }
    if (c === 91) { // [ array: step over it whole
      let depth = 1;
      i += 1;
      while (i < n && depth > 0) {
        if (bytes[i] === 40) { // a string inside the array
          let sdepth = 1;
          i += 1;
          while (i < n && sdepth > 0) {
            if (bytes[i] === 92) i += 2;
            else {
              if (bytes[i] === 40) sdepth += 1;
              else if (bytes[i] === 41) sdepth -= 1;
              i += 1;
            }
          }
          continue;
        }
        if (bytes[i] === 91) depth += 1;
        else if (bytes[i] === 93) depth -= 1;
        i += 1;
      }
      note(null);
      continue;
    }
    if (c === 93 || c === 123 || c === 125 || c === 41 || c === 62) { i += 1; continue; }
    if (c === 47) { // /Name
      let j = i + 1;
      while (j < n && isRegular(bytes[j])) j += 1;
      let name = '';
      for (let k = i + 1; k < j; k += 1) name += String.fromCharCode(bytes[k]);
      note({ name: name.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) });
      i = j;
      continue;
    }

    let j = i;
    while (j < n && isRegular(bytes[j])) j += 1;
    let token = '';
    for (let k = i; k < j; k += 1) token += String.fromCharCode(bytes[k]);
    const tokenStart = i;
    i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(token)) { note(Number(token)); continue; }

    if (token === 'BI') {
      // Inline image: its dictionary runs to ID, its data to a lone EI.
      const imageStart = tokenStart;
      while (i < n) {
        if (bytes[i] === 73 && bytes[i + 1] === 68 && WHITESPACE.has(bytes[i + 2]) && WHITESPACE.has(bytes[i - 1])) { i += 3; break; }
        i += 1;
      }
      while (i < n) {
        if (WHITESPACE.has(bytes[i - 1]) && bytes[i] === 69 && bytes[i + 1] === 73 && (i + 2 >= n || WHITESPACE.has(bytes[i + 2]))) { i += 2; break; }
        i += 1;
      }
      yield { op: 'BI', operands: [], start: imageStart, end: i };
      operands = [];
      pending = false;
      continue;
    }
    if (token) {
      yield { op: token, operands, start, end: i };
      operands = [];
      pending = false;
      start = i;
    }
  }
}

/** Apply non-overlapping edits, given in the order the tokenizer found them. */
function splice(bytes, edits) {
  if (edits.length === 0) return bytes;
  const parts = [];
  let at = 0;
  for (const edit of edits) {
    parts.push(bytes.subarray(at, edit.start));
    parts.push(new TextEncoder().encode(edit.text));
    at = edit.end;
  }
  parts.push(bytes.subarray(at));
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

// ---------------------------------------------------------------------------
// Reading the document

const refKey = (ref) => `${ref.objectNumber} ${ref.generationNumber}`;

function numberOf(dict, key) {
  const value = dict?.lookup?.(PDFName.of(key));
  return value instanceof PDFNumber ? value.asNumber() : null;
}

function nameOf(value) {
  return value instanceof PDFName ? value.decodeText() : null;
}

function filterNames(dict) {
  const filter = dict.lookup(PDFName.of('Filter'));
  if (!filter) return [];
  if (filter instanceof PDFName) return [filter.decodeText()];
  if (filter instanceof PDFArray) return filter.asArray().map((f) => nameOf(f) || '?');
  return ['?'];
}

/**
 * Work out what a colour space is and how to treat it.
 * @returns {{ family: string|null, components: number, kind: string, object?: any }}
 *   kind is one of: gray (already one component), convert (n components we can
 *   turn into gray), indexed, pattern, separation, unknown.
 */
function classifyColorSpace(context, space, depth = 0) {
  const cs = space instanceof PDFRef ? context.lookup(space) : space;
  if (depth > MAX_DEPTH) return { family: null, components: 0, kind: 'unknown' };

  const direct = nameOf(cs);
  if (direct) {
    if (direct === 'DeviceGray' || direct === 'G') return { family: 'gray', components: 1, kind: 'gray' };
    if (direct === 'DeviceRGB' || direct === 'RGB') return { family: 'rgb', components: 3, kind: 'convert' };
    if (direct === 'DeviceCMYK' || direct === 'CMYK') return { family: 'cmyk', components: 4, kind: 'convert' };
    if (direct === 'Pattern') return { family: null, components: 1, kind: 'pattern' };
    return { family: null, components: 0, kind: 'unknown', label: direct };
  }
  if (!(cs instanceof PDFArray) || cs.size() === 0) return { family: null, components: 0, kind: 'unknown' };

  const family = nameOf(cs.lookup(0));
  if (family === 'CalGray') return { family: 'gray', components: 1, kind: 'gray' };
  if (family === 'CalRGB') return { family: 'rgb', components: 3, kind: 'convert' };
  if (family === 'Lab') return { family: 'lab', components: 3, kind: 'convert' };
  if (family === 'ICCBased') {
    const stream = cs.lookup(1);
    const n = numberOf(stream?.dict, 'N');
    if (n === 1) return { family: 'gray', components: 1, kind: 'gray' };
    if (n === 3) return { family: 'rgb', components: 3, kind: 'convert' };
    if (n === 4) return { family: 'cmyk', components: 4, kind: 'convert' };
    return { family: null, components: n || 0, kind: 'unknown', label: 'ICCBased' };
  }
  if (family === 'Indexed' || family === 'I') {
    return { family: null, components: 1, kind: 'indexed', object: cs };
  }
  if (family === 'Separation') {
    return { family: null, components: 1, kind: 'separation', object: cs };
  }
  if (family === 'DeviceN') {
    const names = cs.lookup(1);
    const count = names instanceof PDFArray ? names.size() : 1;
    return { family: null, components: count, kind: 'separation', object: cs };
  }
  if (family === 'Pattern') return { family: null, components: 1, kind: 'pattern' };
  return { family: null, components: 0, kind: 'unknown', label: family || 'array' };
}

// ---------------------------------------------------------------------------
// Functions (used by shadings and by Separation tint transforms)

/**
 * Rewrite a PDF function so it produces one gray component instead of n
 * colour ones. Returns true when it could.
 */
function convertFunction(context, fnRef, family, ctx, depth = 0) {
  if (depth > MAX_DEPTH) return false;
  const fn = fnRef instanceof PDFRef ? context.lookup(fnRef) : fnRef;
  if (fn instanceof PDFArray) {
    // An array of one-output functions, one per colour component. Collapsing
    // these correctly would mean evaluating all of them together, so this is
    // reported rather than half-done.
    ctx.report('a function per colour component');
    return false;
  }
  const dict = fn?.dict instanceof PDFDict ? fn.dict : (fn instanceof PDFDict ? fn : null);
  if (!dict) return false;
  const type = numberOf(dict, 'FunctionType');

  if (type === 2) {
    const c0 = dict.lookup(PDFName.of('C0'));
    const c1 = dict.lookup(PDFName.of('C1'));
    const read = (arr, fallback) => (arr instanceof PDFArray
      ? arr.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : 0))
      : [fallback]);
    const v0 = read(c0, 0);
    const v1 = read(c1, 1);
    const g0 = componentsToGray(v0, family);
    const g1 = componentsToGray(v1, family);
    if (g0 === null || g1 === null) return false;
    if (!isNeutral(v0, family) || !isNeutral(v1, family)) ctx.colorChanges += 1;
    dict.set(PDFName.of('C0'), context.obj([g0]));
    dict.set(PDFName.of('C1'), context.obj([g1]));
    if (dict.lookup(PDFName.of('Range'))) dict.set(PDFName.of('Range'), context.obj([0, 1]));
    return true;
  }
  if (type === 3) {
    const functions = dict.lookup(PDFName.of('Functions'));
    if (!(functions instanceof PDFArray)) return false;
    let all = true;
    for (const entry of functions.asArray()) {
      if (!convertFunction(context, entry, family, ctx, depth + 1)) all = false;
    }
    if (all && dict.lookup(PDFName.of('Range'))) dict.set(PDFName.of('Range'), context.obj([0, 1]));
    return all;
  }
  if (type === 0) {
    const stream = fn;
    if (!(stream instanceof PDFRawStream)) return false;
    const bps = numberOf(dict, 'BitsPerSample');
    const range = dict.lookup(PDFName.of('Range'));
    if (bps !== 8 || !(range instanceof PDFArray)) { ctx.report('a sampled function'); return false; }
    const outputs = range.size() / 2;
    const expected = { gray: 1, rgb: 3, cmyk: 4, lab: 3 }[family];
    if (outputs !== expected) { ctx.report('a sampled function'); return false; }
    let data;
    try { data = decodePDFRawStream(stream).decode(); } catch { ctx.report('a sampled function'); return false; }
    const count = Math.floor(data.length / outputs);
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i += 1) {
      const values = [];
      for (let c = 0; c < outputs; c += 1) values.push(data[i * outputs + c] / 255);
      if (!isNeutral(values, family)) ctx.colorChanges += 1;
      out[i] = Math.round(clamp01(componentsToGray(values, family)) * 255);
    }
    replaceStream(context, stream, out, { Range: context.obj([0, 1]) });
    return true;
  }
  ctx.report(type === 4 ? 'a PostScript colour function' : 'an unusual colour function');
  return false;
}

/** Swap a raw stream's bytes, dropping any filter, and set extra dict keys. */
function replaceStream(context, stream, bytes, extra = {}) {
  stream.dict.delete(PDFName.of('Filter'));
  stream.dict.delete(PDFName.of('DecodeParms'));
  for (const [key, value] of Object.entries(extra)) stream.dict.set(PDFName.of(key), value);
  stream.dict.set(PDFName.of('Length'), context.obj(bytes.length));
  stream.contents = bytes;
}

// ---------------------------------------------------------------------------
// Colour space resources

/**
 * Convert an Indexed palette in place. The indices in the content stream stay
 * valid because only the lookup table changes, which is why this is better
 * than swapping the space out from under them.
 */
function convertIndexed(context, cs, ctx) {
  const base = classifyColorSpace(context, cs.lookup(1));
  if (base.kind === 'gray') return true;
  if (base.kind !== 'convert') { ctx.report(`an indexed palette on ${base.label || 'an unusual colour space'}`); return false; }

  const hival = cs.lookup(2);
  const count = hival instanceof PDFNumber ? hival.asNumber() + 1 : 0;
  const lookup = cs.lookup(3);
  let table = null;
  if (lookup instanceof PDFString || lookup instanceof PDFHexString) {
    table = new Uint8Array(lookup.asBytes());
  } else if (lookup instanceof PDFRawStream) {
    try { table = decodePDFRawStream(lookup).decode(); } catch { table = null; }
  }
  if (!table || table.length < count * base.components) { ctx.report('an indexed palette we could not read'); return false; }

  const out = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    const values = [];
    for (let c = 0; c < base.components; c += 1) values.push(table[i * base.components + c] / 255);
    out[i] = Math.round(clamp01(componentsToGray(values, base.family)) * 255);
  }
  cs.set(1, PDFName.of('DeviceGray'));
  if (lookup instanceof PDFRawStream) replaceStream(context, lookup, out);
  else cs.set(3, PDFHexString.of(Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('')));
  return true;
}

/**
 * Convert a Separation or DeviceN space by making its alternate space gray and
 * its tint transform produce gray. The tint values in the content stream are
 * untouched, so a spot colour keeps its own scale and simply prints gray.
 */
function convertSeparation(context, cs, ctx) {
  const alternate = classifyColorSpace(context, cs.lookup(2));
  if (alternate.kind === 'gray') return true;
  if (alternate.kind !== 'convert') { ctx.report('a spot colour on an unusual alternate space'); return false; }
  if (!convertFunction(context, cs.get(3) ?? cs.lookup(3), alternate.family, ctx)) return false;
  cs.set(2, PDFName.of('DeviceGray'));
  return true;
}

/** Convert whatever kind of colour space this is, once per object. */
function convertColorSpaceObject(context, space, ctx) {
  const key = space instanceof PDFRef ? refKey(space) : null;
  if (key && ctx.doneSpaces.has(key)) return ctx.doneSpaces.get(key);
  if (key) ctx.doneSpaces.set(key, true); // guard against a cycle while we work

  const info = classifyColorSpace(context, space);
  let ok = true;
  if (info.kind === 'indexed') ok = convertIndexed(context, info.object, ctx);
  else if (info.kind === 'separation') ok = convertSeparation(context, info.object, ctx);
  if (key) ctx.doneSpaces.set(key, ok);
  return ok;
}

// ---------------------------------------------------------------------------
// Shadings and patterns

function convertShading(context, shadingValue, ctx) {
  const key = shadingValue instanceof PDFRef ? refKey(shadingValue) : null;
  if (key) {
    if (ctx.doneShadings.has(key)) return;
    ctx.doneShadings.add(key);
  }
  const shading = shadingValue instanceof PDFRef ? context.lookup(shadingValue) : shadingValue;
  const dict = shading?.dict instanceof PDFDict ? shading.dict : (shading instanceof PDFDict ? shading : null);
  if (!dict) return;

  const space = classifyColorSpace(context, dict.lookup(PDFName.of('ColorSpace')));
  if (space.kind === 'gray') return;

  const background = dict.lookup(PDFName.of('Background'));
  if (background instanceof PDFArray && space.kind === 'convert') {
    const values = background.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : 0));
    const gray = componentsToGray(values, space.family);
    if (gray !== null) dict.set(PDFName.of('Background'), context.obj([gray]));
  }

  const fn = dict.get(PDFName.of('Function')) ?? dict.lookup(PDFName.of('Function'));
  const type = numberOf(dict, 'ShadingType');
  if (fn) {
    if (space.kind !== 'convert') { ctx.report('a gradient on an unusual colour space'); ctx.partial = true; return; }
    if (convertFunction(context, fn, space.family, ctx)) {
      dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceGray'));
    } else {
      ctx.partial = true;
    }
    return;
  }
  // Types 4 to 7 without a function carry a colour per vertex inside the
  // stream, so there is nothing in the dictionary to rewrite.
  ctx.report(type >= 4 ? 'a mesh gradient' : 'a gradient without a colour function');
  ctx.partial = true;
}

function convertPattern(context, patternValue, ctx, depth) {
  const key = patternValue instanceof PDFRef ? refKey(patternValue) : null;
  if (key) {
    if (ctx.donePatterns.has(key)) return;
    ctx.donePatterns.add(key);
  }
  const pattern = patternValue instanceof PDFRef ? context.lookup(patternValue) : patternValue;
  const dict = pattern?.dict instanceof PDFDict ? pattern.dict : (pattern instanceof PDFDict ? pattern : null);
  if (!dict) return;

  if (numberOf(dict, 'PatternType') === 2) {
    const shading = dict.get(PDFName.of('Shading')) ?? dict.lookup(PDFName.of('Shading'));
    if (shading) convertShading(context, shading, ctx);
    return;
  }
  // A tiling pattern is a content stream of its own.
  if (pattern instanceof PDFRawStream) ctx.pending.push({ stream: pattern, resources: dict.lookup(PDFName.of('Resources')), depth: depth + 1 });
}

// ---------------------------------------------------------------------------
// Images

/** Undo PNG predictors and hand back raw samples, or say why we could not. */
function decodeFlate(stream, width, height, channels) {
  const dict = stream.dict;
  let data;
  try { data = decodePDFRawStream(stream).decode(); } catch { return { skip: 'a damaged image' }; }
  let parms = dict.lookup(PDFName.of('DecodeParms'));
  if (parms instanceof PDFArray) parms = parms.lookup(parms.size() - 1);
  const predictor = parms instanceof PDFDict ? numberOf(parms, 'Predictor') : null;
  if (predictor && predictor >= 10) {
    const columns = numberOf(parms, 'Columns') ?? width;
    const colors = numberOf(parms, 'Colors') ?? channels;
    const bpc = numberOf(parms, 'BitsPerComponent') ?? 8;
    if (columns !== width || colors !== channels || bpc !== 8) return { skip: 'an image with unusual packing' };
    const rowLength = columns * colors;
    const rows = Math.floor(data.length / (rowLength + 1));
    const out = new Uint8Array(rows * rowLength);
    for (let r = 0; r < rows; r += 1) {
      const src = r * (rowLength + 1);
      const filter = data[src];
      const dst = r * rowLength;
      const prev = dst - rowLength;
      for (let i = 0; i < rowLength; i += 1) {
        const raw = data[src + 1 + i];
        const left = i >= colors ? out[dst + i - colors] : 0;
        const up = r > 0 ? out[prev + i] : 0;
        const upLeft = r > 0 && i >= colors ? out[prev + i - colors] : 0;
        let value = raw;
        if (filter === 1) value = raw + left;
        else if (filter === 2) value = raw + up;
        else if (filter === 3) value = raw + ((left + up) >> 1);
        else if (filter === 4) {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          value = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
        }
        out[dst + i] = value & 0xff;
      }
    }
    data = out;
  } else if (predictor && predictor > 1) {
    return { skip: 'an image with TIFF packing' };
  }
  if (data.length < width * height * channels) return { skip: 'an image with missing data' };
  return { data: data.subarray(0, width * height * channels) };
}

/**
 * How many colour components a JPEG actually has, read from its own SOF
 * marker.
 *
 * This is not a detail: neither a browser canvas nor jpeg-js will encode a
 * one-component JPEG. Hand either of them gray pixels and you still get a
 * three-component file. Declaring /DeviceGray over that would leave the
 * dictionary saying one thing and the data another, which is how a converted
 * PDF opens as a garbled mess in one reader and looks fine in the next. So
 * the colour space is set from what came back, not from what was asked for.
 */
function jpegComponents(bytes) {
  for (let i = 2; i + 9 < bytes.length;) {
    if (bytes[i] !== 0xff) { i += 1; continue; }
    const marker = bytes[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    // SOF0..SOF15, excluding the DHT/JPG/DAC markers that share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return bytes[i + 9];
    }
    if (marker === 0xda) break; // start of scan: no SOF found before the data
    i += 2 + length;
  }
  return null;
}


/**
 * How many distinct tones an image uses. Cheap, and enough to tell a
 * photograph from flat artwork.
 */
function toneCount(gray) {
  const seen = new Uint8Array(256);
  let count = 0;
  for (let i = 0; i < gray.length; i += 1) {
    if (!seen[gray[i]]) { seen[gray[i]] = 1; count += 1; }
  }
  return count;
}

/** Above this many tones an image is treated as continuous tone. */
const DITHER_MIN_TONES = 24;

/**
 * Turn 8-bit gray samples into one bit per pixel, packed the way a PDF
 * expects: most significant bit first, and every row starting on a fresh
 * byte.
 *
 * Which of the two methods to use is decided by the picture, because getting
 * it wrong is visible either way:
 *
 * - A PHOTOGRAPH is dithered. A plain threshold would drop every mid tone to
 *   one side and turn faces into blobs. Floyd-Steinberg pushes each pixel's
 *   rounding error into its neighbours, so the picture still reads in two
 *   colours, which is what a newspaper does.
 * - FLAT ARTWORK is thresholded. Dithering a solid fill replaces a clean area
 *   with noise that looks dirty AND destroys the compression: a logo that
 *   deflated to almost nothing becomes a random pattern that deflates to
 *   almost nothing off. Measured on a solid fill, dithering doubled the file.
 *
 * The error is carried in a separate buffer so it cannot accumulate back into
 * the samples being read.
 */
function toOneBit(gray, width, height) {
  const dither = toneCount(gray) >= DITHER_MIN_TONES;
  const rowBytes = (width + 7) >> 3;
  const out = new Uint8Array(rowBytes * height);
  const errorThisRow = new Float32Array(width + 2);
  const errorNextRow = new Float32Array(width + 2);

  for (let y = 0; y < height; y += 1) {
    errorNextRow.fill(0);
    for (let x = 0; x < width; x += 1) {
      const wanted = gray[y * width + x] / 255 + (dither ? errorThisRow[x + 1] : 0);
      const bit = wanted > BILEVEL_THRESHOLD ? 1 : 0;
      if (bit) out[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
      if (!dither) continue;
      const error = wanted - bit;
      // Floyd-Steinberg: 7/16 right, 3/16 below-left, 5/16 below, 1/16 below-right
      errorThisRow[x + 2] += (error * 7) / 16;
      errorNextRow[x] += (error * 3) / 16;
      errorNextRow[x + 1] += (error * 5) / 16;
      errorNextRow[x + 2] += error / 16;
    }
    errorThisRow.set(errorNextRow);
  }
  return out;
}

async function convertImage(context, stream, ctx) {
  const dict = stream.dict;
  const mask = dict.lookup(PDFName.of('ImageMask'));
  if (mask?.asBoolean?.() === true) return; // a stencil carries no colour
  const width = numberOf(dict, 'Width');
  const height = numberOf(dict, 'Height');
  const bpc = numberOf(dict, 'BitsPerComponent');
  if (!width || !height) return;

  const spaceValue = dict.get(PDFName.of('ColorSpace')) ?? dict.lookup(PDFName.of('ColorSpace'));
  const space = classifyColorSpace(context, spaceValue);
  if (space.kind === 'gray') return;
  if (space.kind === 'indexed' || space.kind === 'separation') {
    // The palette or tint transform is converted with the colour space itself,
    // so the samples stay exactly as they are.
    if (!convertColorSpaceObject(context, spaceValue, ctx)) ctx.partial = true;
    return;
  }
  if (space.kind !== 'convert') {
    ctx.report(`an image on ${space.label || 'an unusual colour space'}`);
    ctx.partial = true;
    return;
  }

  const filters = filterNames(dict);
  if (filters.length > 1) { ctx.report('an image with a chain of filters'); ctx.partial = true; return; }
  const filter = filters[0] || null;

  if (filter === 'DCTDecode') {
    if (!ctx.codec) { ctx.report('a photo'); ctx.partial = true; return; }
    let decoded = null;
    try { decoded = await ctx.codec.decodeJpeg(stream.getContents(), 3); } catch { decoded = null; }
    if (!decoded || decoded.width !== width || decoded.height !== height) {
      ctx.report('a photo we could not read');
      ctx.partial = true;
      return;
    }
    const gray = new Uint8Array(width * height);
    let sawColour = false;
    for (let i = 0; i < gray.length; i += 1) {
      const r = decoded.data[i * 3];
      const g = decoded.data[i * 3 + 1];
      const b = decoded.data[i * 3 + 2];
      if (!sawColour && Math.max(r, g, b) - Math.min(r, g, b) > 2) sawColour = true;
      gray[i] = Math.round(clamp01(rgbToGray(r / 255, g / 255, b / 255)) * 255);
    }
    if (ctx.mode === GRAY_MODE.BLACK_AND_WHITE) {
      // JPEG has no one-bit form, and re-encoding a dithered image as JPEG
      // would smear the dither back into grey. So it stops being a JPEG.
      await storeOneBit(context, dict, stream, gray, width, height, ctx);
      return;
    }
    const bytes = await ctx.codec.encodeJpeg({ data: gray, width, height, channels: 1 }, ctx.quality);
    const components = jpegComponents(bytes);
    if (components !== 1 && components !== 3) {
      ctx.report('a photo we could not re-encode');
      ctx.partial = true;
      return;
    }
    dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
    dict.delete(PDFName.of('DecodeParms'));
    // Gray pixels in a three-component JPEG are still gray; what must not
    // happen is the dictionary disagreeing with the data.
    dict.set(PDFName.of('ColorSpace'), PDFName.of(components === 1 ? 'DeviceGray' : 'DeviceRGB'));
    dict.set(PDFName.of('BitsPerComponent'), context.obj(8));
    dict.delete(PDFName.of('Decode'));
    dict.set(PDFName.of('Length'), context.obj(bytes.length));
    stream.contents = bytes;
    ctx.images += 1;
    if (sawColour) ctx.colorChanges += 1;
    return;
  }

  if ((filter !== null && filter !== 'FlateDecode') || bpc !== 8) {
    ctx.report(filter ? `an image stored as ${filter}` : 'an image with unusual packing');
    ctx.partial = true;
    return;
  }
  const read = decodeFlate(stream, width, height, space.components);
  if (read.skip) { ctx.report(read.skip); ctx.partial = true; return; }
  const gray = new Uint8Array(width * height);
  let sawColour = false;
  for (let i = 0; i < gray.length; i += 1) {
    const values = [];
    for (let c = 0; c < space.components; c += 1) values.push(read.data[i * space.components + c] / 255);
    if (!sawColour && !isNeutral(values, space.family)) sawColour = true;
    gray[i] = Math.round(clamp01(componentsToGray(values, space.family)) * 255);
  }
  if (ctx.mode === GRAY_MODE.BLACK_AND_WHITE) {
    await storeOneBit(context, dict, stream, gray, width, height, ctx);
    if (sawColour) ctx.colorChanges += 1;
    return;
  }
  const packed = await ctx.deflate(gray);
  dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
  dict.delete(PDFName.of('DecodeParms'));
  dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceGray'));
  dict.set(PDFName.of('BitsPerComponent'), context.obj(8));
  dict.delete(PDFName.of('Decode'));
  dict.set(PDFName.of('Length'), context.obj(packed.length));
  stream.contents = packed;
  ctx.images += 1;
  if (sawColour) ctx.colorChanges += 1;
}

/** Write dithered one-bit samples over an image stream. */
async function storeOneBit(context, dict, stream, gray, width, height, ctx) {
  const packed = await ctx.deflate(toOneBit(gray, width, height));
  dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
  dict.delete(PDFName.of('DecodeParms'));
  dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceGray'));
  dict.set(PDFName.of('BitsPerComponent'), context.obj(1));
  dict.delete(PDFName.of('Decode'));
  dict.set(PDFName.of('Length'), context.obj(packed.length));
  stream.contents = packed;
  ctx.images += 1;
  ctx.bilevelImages += 1;
}

// ---------------------------------------------------------------------------
// Rewriting a content stream

function resourceEntry(context, resources, category, name) {
  const dict = resources instanceof PDFRef ? context.lookup(resources) : resources;
  if (!(dict instanceof PDFDict)) return null;
  const group = dict.lookup(PDFName.of(category));
  if (!(group instanceof PDFDict)) return null;
  return group.get(PDFName.of(name)) ?? group.lookup(PDFName.of(name));
}

/**
 * Rewrite one content stream's colour operators and queue everything it draws.
 *
 * The graphics state matters here: `cs` chooses a colour space and `scn` then
 * gives components in it, so the number of operands to replace depends on a
 * `cs` that may be several operators back and may be inside a q/Q pair.
 */
function rewriteContent(context, bytes, resources, ctx, depth) {
  const edits = [];
  const initial = { kind: 'gray', family: 'gray', components: 1 };
  let fill = initial;
  let stroke = initial;
  const stack = [];

  const spaceFor = (name) => {
    const entry = resourceEntry(context, resources, 'ColorSpace', name);
    if (!entry) {
      if (name === 'DeviceGray' || name === 'G') return { kind: 'gray', family: 'gray', components: 1 };
      if (name === 'DeviceRGB' || name === 'RGB') return { kind: 'convert', family: 'rgb', components: 3 };
      if (name === 'DeviceCMYK' || name === 'CMYK') return { kind: 'convert', family: 'cmyk', components: 4 };
      if (name === 'Pattern') return { kind: 'pattern', family: null, components: 1 };
      return { kind: 'unknown', family: null, components: 0, label: name };
    }
    const info = classifyColorSpace(context, entry);
    if (info.kind === 'indexed' || info.kind === 'separation') {
      if (!convertColorSpaceObject(context, entry, ctx)) ctx.partial = true;
    }
    return info;
  };

  for (const token of operators(bytes)) {
    const { op, operands, start, end } = token;

    if (op === 'q') { stack.push([fill, stroke]); continue; }
    if (op === 'Q') { const saved = stack.pop(); if (saved) { [fill, stroke] = saved; } continue; }
    if (op === 'gs') continue;

    if (op === 'rg' || op === 'RG') {
      const rgb = [operands[0] ?? 0, operands[1] ?? 0, operands[2] ?? 0];
      edits.push({ start, end, text: `${grayText(applyMode(rgbToGray(...rgb), ctx))} ${op === 'rg' ? 'g' : 'G'}` });
      if (op === 'rg') fill = initial; else stroke = initial;
      ctx.colorOps += 1;
      if (!isNeutral(rgb, 'rgb')) ctx.colorChanges += 1;
      continue;
    }
    if (op === 'k' || op === 'K') {
      const cmyk = [operands[0] ?? 0, operands[1] ?? 0, operands[2] ?? 0, operands[3] ?? 0];
      edits.push({ start, end, text: `${grayText(applyMode(cmykToGray(...cmyk), ctx))} ${op === 'k' ? 'g' : 'G'}` });
      if (op === 'k') fill = initial; else stroke = initial;
      ctx.colorOps += 1;
      if (!isNeutral(cmyk, 'cmyk')) ctx.colorChanges += 1;
      continue;
    }
    if (op === 'g' || op === 'G') {
      // Already gray, but in black-and-white mode a grey is exactly what must
      // not survive, so it is pushed to one end like everything else.
      if (ctx.mode === GRAY_MODE.BLACK_AND_WHITE && typeof operands[operands.length - 1] === 'number') {
        const value = operands[operands.length - 1];
        const forced = applyMode(value, ctx);
        if (forced !== value) {
          edits.push({ start, end, text: `${grayText(forced)} ${op}` });
          ctx.colorOps += 1;
          ctx.colorChanges += 1;
        }
      }
      if (op === 'g') fill = initial; else stroke = initial;
      continue;
    }
    if (op === 'cs' || op === 'CS') {
      const name = operands[operands.length - 1]?.name;
      const info = name ? spaceFor(name) : { kind: 'unknown', family: null, components: 0 };
      if (info.kind === 'convert') {
        edits.push({ start, end, text: `/DeviceGray ${op}` });
        const replacement = { kind: 'gray', family: 'gray', components: 1, was: info };
        if (op === 'cs') fill = replacement; else stroke = replacement;
        ctx.colorOps += 1;
      } else {
        if (info.kind === 'unknown') { ctx.report(`a colour space named ${info.label || name}`); ctx.partial = true; }
        if (op === 'cs') fill = info; else stroke = info;
      }
      continue;
    }
    if (op === 'sc' || op === 'scn' || op === 'SC' || op === 'SCN') {
      const space = op === 'sc' || op === 'scn' ? fill : stroke;
      if (space.kind === 'pattern') {
        const name = operands[operands.length - 1]?.name;
        const entry = name ? resourceEntry(context, resources, 'Pattern', name) : null;
        if (entry) convertPattern(context, entry, ctx, depth);
        continue;
      }
      if (space.was) {
        // The space was rewritten to DeviceGray above, so the components that
        // follow have to collapse to the one value it now expects.
        const numbers = operands.filter((v) => typeof v === 'number');
        const gray = componentsToGray(numbers, space.was.family);
        if (gray !== null && numbers.length === space.was.components) {
          edits.push({ start, end, text: `${grayText(applyMode(gray, ctx))} ${op}` });
          ctx.colorOps += 1;
          if (!isNeutral(numbers, space.was.family)) ctx.colorChanges += 1;
        }
      }
      continue;
    }
    if (op === 'sh') {
      const name = operands[operands.length - 1]?.name;
      const entry = name ? resourceEntry(context, resources, 'Shading', name) : null;
      if (entry) convertShading(context, entry, ctx);
      continue;
    }
    if (op === 'Do') {
      const name = operands[operands.length - 1]?.name;
      const entry = name ? resourceEntry(context, resources, 'XObject', name) : null;
      if (entry) ctx.pending.push({ xobject: entry, depth: depth + 1 });
      continue;
    }
    if (op === 'BI') {
      // An inline image carries its samples in the stream itself. Rewriting
      // those safely is a different job from rewriting operators, so it is
      // reported rather than guessed at.
      if (!ctx.sawInlineImage) { ctx.sawInlineImage = true; ctx.report('an image stored inside the page'); }
      ctx.partial = true;
      continue;
    }
  }
  return edits.length ? splice(bytes, edits) : null;
}

/** Rewrite a stream object in place and queue whatever it refers to. */
function rewriteStream(context, stream, resources, ctx, depth) {
  let bytes;
  try { bytes = decodePDFRawStream(stream).decode(); } catch { return; }
  const rewritten = rewriteContent(context, bytes, resources, ctx, depth);
  if (rewritten) replaceStream(context, stream, rewritten);
}

// ---------------------------------------------------------------------------
// Walking the document

/**
 * A page's drawing can be split across several streams, and an operator is
 * allowed to straddle the join. So they are read as one piece of text and,
 * if anything changed, written back as one stream.
 */
function rewritePageContent(context, page, resources, ctx) {
  const contents = page.get(PDFName.of('Contents'));
  const resolved = contents instanceof PDFRef ? context.lookup(contents) : contents;
  const streams = [];
  if (resolved instanceof PDFRawStream) streams.push(resolved);
  else if (resolved instanceof PDFArray) {
    for (const entry of resolved.asArray()) {
      const stream = entry instanceof PDFRef ? context.lookup(entry) : entry;
      if (stream instanceof PDFRawStream) streams.push(stream);
    }
  }
  if (streams.length === 0) return;

  const pieces = [];
  for (const stream of streams) {
    try { pieces.push(decodePDFRawStream(stream).decode()); } catch { return; }
  }
  let bytes;
  if (pieces.length === 1) {
    [bytes] = pieces;
  } else {
    const total = pieces.reduce((n, p) => n + p.length + 1, 0);
    bytes = new Uint8Array(total);
    let at = 0;
    for (const piece of pieces) {
      bytes.set(piece, at);
      at += piece.length;
      bytes[at] = 10; // the streams are joined by a newline, as a reader does
      at += 1;
    }
  }

  const rewritten = rewriteContent(context, bytes, resources, ctx, 0);
  if (!rewritten) return;
  if (streams.length === 1) {
    replaceStream(context, streams[0], rewritten);
  } else {
    page.set(PDFName.of('Contents'), context.register(context.flateStream(rewritten)));
  }
}

/** Colour arrays that live in a dictionary rather than a content stream. */
function convertColorArray(context, dict, key, ctx) {
  const array = dict?.lookup?.(PDFName.of(key));
  if (!(array instanceof PDFArray)) return;
  const values = array.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : 0));
  const family = { 1: 'gray', 3: 'rgb', 4: 'cmyk' }[values.length];
  if (!family || family === 'gray') return;
  const gray = componentsToGray(values, family);
  if (gray !== null) {
    dict.set(PDFName.of(key), context.obj([applyMode(gray, ctx)]));
    ctx.colorOps += 1;
    if (!isNeutral(values, family)) ctx.colorChanges += 1;
  }
}

/** Work through everything the pages referred to, without going round a loop. */
async function drain(context, ctx) {
  while (ctx.pending.length > 0) {
    const item = ctx.pending.shift();
    if (item.depth > MAX_DEPTH) continue;

    if (item.stream) {
      rewriteStream(context, item.stream, item.resources, ctx, item.depth);
      continue;
    }

    const ref = item.xobject instanceof PDFRef ? refKey(item.xobject) : null;
    if (ref) {
      if (ctx.doneXObjects.has(ref)) continue;
      ctx.doneXObjects.add(ref);
    }
    const object = item.xobject instanceof PDFRef ? context.lookup(item.xobject) : item.xobject;
    if (!(object instanceof PDFRawStream)) continue;
    const subtype = nameOf(object.dict.lookup(PDFName.of('Subtype')));
    if (subtype === 'Image') {
      // eslint-disable-next-line no-await-in-loop
      await convertImage(context, object, ctx);
      continue;
    }
    if (subtype === 'Form') {
      const resources = object.dict.lookup(PDFName.of('Resources')) ?? item.resources;
      const group = object.dict.lookup(PDFName.of('Group'));
      if (group instanceof PDFDict) {
        const groupSpace = classifyColorSpace(context, group.lookup(PDFName.of('CS')));
        if (groupSpace.kind === 'convert') group.set(PDFName.of('CS'), PDFName.of('DeviceGray'));
      }
      rewriteStream(context, object, resources, ctx, item.depth);
      queueResources(context, resources, ctx, item.depth);
    }
  }
}

/**
 * Some things are reachable only through the resource dictionary, never
 * through an operator: a Type 3 font's glyph procedures, and the patterns and
 * shadings a form refers to.
 */
function queueResources(context, resources, ctx, depth) {
  const dict = resources instanceof PDFRef ? context.lookup(resources) : resources;
  if (!(dict instanceof PDFDict) || depth > MAX_DEPTH) return;
  const key = resources instanceof PDFRef ? refKey(resources) : null;
  if (key) {
    if (ctx.doneResources.has(key)) return;
    ctx.doneResources.add(key);
  }

  const fonts = dict.lookup(PDFName.of('Font'));
  if (fonts instanceof PDFDict) {
    for (const name of fonts.keys()) {
      const font = fonts.lookup(name);
      if (!(font instanceof PDFDict)) continue;
      if (nameOf(font.lookup(PDFName.of('Subtype'))) !== 'Type3') continue;
      const procs = font.lookup(PDFName.of('CharProcs'));
      const fontResources = font.lookup(PDFName.of('Resources')) ?? resources;
      if (!(procs instanceof PDFDict)) continue;
      for (const glyph of procs.keys()) {
        const stream = procs.lookup(glyph);
        if (stream instanceof PDFRawStream) ctx.pending.push({ stream, resources: fontResources, depth: depth + 1 });
      }
    }
  }
}

/** A widget or annotation draws itself from its own little form XObjects. */
function queueAnnotations(context, page, ctx) {
  const annots = page.lookup(PDFName.of('Annots'));
  if (!(annots instanceof PDFArray)) return;
  for (const entry of annots.asArray()) {
    const annot = entry instanceof PDFRef ? context.lookup(entry) : entry;
    if (!(annot instanceof PDFDict)) continue;

    convertColorArray(context, annot, 'C', ctx);
    convertColorArray(context, annot, 'IC', ctx);
    const mk = annot.lookup(PDFName.of('MK'));
    if (mk instanceof PDFDict) {
      convertColorArray(context, mk, 'BG', ctx);
      convertColorArray(context, mk, 'BC', ctx);
    }

    const ap = annot.lookup(PDFName.of('AP'));
    if (!(ap instanceof PDFDict)) continue;
    for (const state of ap.keys()) {
      const appearance = ap.lookup(state);
      if (appearance instanceof PDFRawStream) {
        ctx.pending.push({ xobject: ap.get(state), depth: 1 });
      } else if (appearance instanceof PDFDict) {
        // An /N that is a dictionary holds one stream per appearance state.
        for (const variant of appearance.keys()) {
          const value = appearance.get(variant);
          if (value) ctx.pending.push({ xobject: value, depth: 1 });
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// The public call

/**
 * Convert every page of a PDF to grayscale.
 *
 * @param {Uint8Array|ArrayBuffer} srcBytes
 * @param {{ codec?: object, quality?: number, deflate?: Function, onProgress?: Function }} [options]
 *   `codec` is the JPEG codec (imageCodecBrowser in the browser, a Node one in
 *   the checks); without it, photos are reported rather than converted.
 * @returns {Promise<{ bytes: Uint8Array, status: string, pages: number,
 *   images: number, colorOps: number, skipped: string[] }>}
 */
export async function convertToGrayscale(srcBytes, options = {}) {
  await ensureLib();
  const {
    codec = null, quality = 0.85, deflate = deflateBytes, onProgress,
    mode = GRAY_MODE.GRAY,
  } = options;
  if (mode !== GRAY_MODE.GRAY && mode !== GRAY_MODE.BLACK_AND_WHITE) {
    throw new Error(`Unknown mode: ${mode}`);
  }
  const input = srcBytes instanceof Uint8Array ? srcBytes : new Uint8Array(srcBytes);
  const doc = await lib.PDFDocument.load(input, { updateMetadata: false, throwOnInvalidObject: false });
  const { context } = doc;

  const skipped = new Map();
  const ctx = {
    codec,
    quality,
    deflate,
    mode,
    colorOps: 0,
    colorChanges: 0,
    vanishing: 0,
    images: 0,
    bilevelImages: 0,
    partial: false,
    sawInlineImage: false,
    pending: [],
    doneSpaces: new Map(),
    doneShadings: new Set(),
    donePatterns: new Set(),
    doneXObjects: new Set(),
    doneResources: new Set(),
    report: (what) => skipped.set(what, (skipped.get(what) || 0) + 1),
  };

  const pages = doc.getPages();
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i].node;
    const resources = page.get(PDFName.of('Resources')) ?? page.Resources?.() ?? null;
    const group = page.lookup(PDFName.of('Group'));
    if (group instanceof PDFDict) {
      const groupSpace = classifyColorSpace(context, group.lookup(PDFName.of('CS')));
      if (groupSpace.kind === 'convert') group.set(PDFName.of('CS'), PDFName.of('DeviceGray'));
    }
    rewritePageContent(context, page, resources, ctx);
    queueResources(context, resources, ctx, 0);
    queueAnnotations(context, page, ctx);
    // eslint-disable-next-line no-await-in-loop
    await drain(context, ctx);
    onProgress?.({ page: i + 1, total: pages.length });
  }
  await drain(context, ctx);

  const bytes = await doc.save({ useObjectStreams: false });
  let status = GRAY_STATUS.CONVERTED;
  if (ctx.partial) status = GRAY_STATUS.PARTIAL;
  else if (ctx.colorChanges === 0) status = GRAY_STATUS.ALREADY_GRAY;

  return {
    bytes,
    status,
    mode,
    pages: pages.length,
    images: ctx.images,
    bilevelImages: ctx.bilevelImages,
    colorOps: ctx.colorOps,
    colorChanges: ctx.colorChanges,
    vanishing: ctx.vanishing,
    skipped: [...skipped.keys()],
  };
}

/** One sentence a person can act on, for the tool page and the tests. */
export function describeGrayscale(result) {
  if (!result) return '';
  const bilevel = result.mode === GRAY_MODE.BLACK_AND_WHITE;
  if (result.status === GRAY_STATUS.ALREADY_GRAY) {
    return bilevel
      ? 'This PDF was already pure black and white, so nothing needed changing.'
      : 'This PDF was already black and white, so nothing needed changing.';
  }
  const parts = [];
  parts.push(`Converted ${result.pages} page${result.pages === 1 ? '' : 's'} to ${bilevel ? 'pure black and white' : 'grayscale'}`);
  if (result.images > 0) parts.push(`including ${result.images} image${result.images === 1 ? '' : 's'}`);
  let head = `${parts.join(', ')}. Text stays selectable and the page layout is untouched.`;

  // Light grey that became white is gone, not faint. Worth one sentence.
  if (bilevel && result.vanishing > 0) {
    head += ' Light grey areas became white, so anything faint may have disappeared.';
  }
  if (result.status !== GRAY_STATUS.PARTIAL || result.skipped.length === 0) return head;
  const list = result.skipped.slice(0, 3).join(', ');
  const more = result.skipped.length > 3 ? `, and ${result.skipped.length - 3} more` : '';
  return `${head} Some colour could not be converted: this file uses ${list}${more}. Check the result before printing.`;
}
