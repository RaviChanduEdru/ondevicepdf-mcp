/**
 * The PDF operations, as plain async functions over file paths.
 *
 * Every operation reads files from disk, runs the same engine modules that run
 * in the browser on ondevicepdf.com (src/engine, copied unchanged), and writes
 * a new file. Nothing here opens a socket: no upload, no download, no
 * telemetry. test/zero-egress.test.js fails if that ever changes.
 *
 * Outputs never overwrite an existing file unless `overwrite: true` is passed,
 * so an agent cannot silently destroy an original.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import * as pdfLib from 'pdf-lib';

import { parseRanges } from './engine/range.js';
import { countPdfPages } from './engine/pageCount.js';
import { applyOrder, reversePdf, interleavePdf } from './engine/pageOrder.js';
import { compressPdf, COMPRESSION_LEVELS, describeSaving } from './engine/compressPdf.js';
import { encryptPDF, isPdfStillEncrypted } from './engine/encryption.js';
import { unlockPdf } from './engine/pdfLock.js';
import { stripAllMetadata, inspectMetadata } from './engine/pdfMetadata.js';
import { repairPdf, describeRepair } from './engine/repairPdf.js';
import { convertToGrayscale, describeGrayscale, GRAY_MODE, GRAY_STATUS } from './engine/grayscalePdf.js';
import { cropPdf, visibleBox, normalizeRotation, describeCrop } from './engine/cropPdf.js';
import { resizePdf, describeResize, PAGE_SIZES } from './engine/resizePdf.js';
import { flattenAndReport } from './engine/flattenPdf.js';
import { nodeImageCodec as codec } from './node/image-codec.js';
import { loadQpdf } from './node/qpdf.js';

const { PDFDocument, degrees } = pdfLib;

let qpdfPromise = null;
const runQpdf = (input, args) => {
  if (!qpdfPromise) qpdfPromise = loadQpdf();
  return qpdfPromise.then((run) => run(input, args));
};

let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolError';
  }
}

// ---------------------------------------------------------------------------
// Files

const resolve = (p) => path.resolve(String(p));

async function readPdf(file) {
  const full = resolve(file);
  let bytes;
  try {
    bytes = new Uint8Array(await fs.readFile(full));
  } catch (err) {
    throw new ToolError(err.code === 'ENOENT' ? `File not found: ${full}` : `Cannot read ${full}: ${err.message}`);
  }
  if (bytes.length === 0) throw new ToolError(`File is empty: ${full}`);
  return bytes;
}

function defaultOutput(input, suffix) {
  const full = resolve(input);
  const { dir, name } = path.parse(full);
  return path.join(dir, `${name}-${suffix}.pdf`);
}

async function writeOutput(file, bytes, { overwrite = false } = {}) {
  const full = resolve(file);
  if (!overwrite) {
    try {
      await fs.access(full);
      throw new ToolError(`${full} already exists. Choose another output path, or pass overwrite: true.`);
    } catch (err) {
      if (err instanceof ToolError) throw err;
    }
  }
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, bytes);
  return full;
}

async function loadDoc(bytes, file) {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (/encrypt/i.test(err?.message || '')) {
      throw new ToolError(`${file} is password protected. Run unlock_pdf on it first.`);
    }
    throw new ToolError(`${file} could not be read as a PDF (${err.message}). Try repair_pdf first.`);
  }
}

const saveDoc = (doc) => doc.save({ useObjectStreams: true, updateFieldAppearances: false });

function pagesFrom(spec, total, what = 'pages') {
  const picked = parseRanges(String(spec ?? ''), total);
  if (!picked.length) throw new ToolError(`No valid ${what} in "${spec}". This file has ${total} pages; use forms like "1-3,5" or "-1" for the last page.`);
  return picked;
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

// ---------------------------------------------------------------------------
// Inspect

export async function pdfInfo({ files }) {
  const results = [];
  for (const file of files) {
    const bytes = await readPdf(file);
    const counted = await countPdfPages(bytes, { lib: pdfLib });
    let metadata = null;
    try {
      const doc = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
      const meta = await inspectMetadata(doc);
      metadata = meta;
    } catch {
      metadata = null;
    }
    results.push({ file: resolve(file), bytes: bytes.length, pages: counted.pages, status: counted.status, protection: counted.protection, note: counted.note, metadata });
  }
  return results;
}

export async function extractText({ input, pages, maxChars = 100000 }) {
  const bytes = await readPdf(input);
  const pdfjs = await loadPdfjs();
  let doc;
  // pdf.js 6 has no PDFDocumentProxy.destroy(); the loading task owns cleanup.
  const task = pdfjs.getDocument({ data: bytes, verbosity: 0, isEvalSupported: false });
  try {
    doc = await task.promise;
  } catch (err) {
    if (err?.name === 'PasswordException') throw new ToolError(`${input} is password protected. Run unlock_pdf on it first.`);
    throw new ToolError(`${input} could not be read as a PDF (${err.message}).`);
  }
  const wanted = pages ? pagesFrom(pages, doc.numPages) : [...Array(doc.numPages).keys()];
  const out = [];
  let total = 0;
  let truncated = false;
  for (const index of wanted) {
    const page = await doc.getPage(index + 1);
    const content = await page.getTextContent();
    let text = '';
    for (const item of content.items) {
      if (typeof item.str !== 'string') continue;
      text += item.str + (item.hasEOL ? '\n' : '');
    }
    text = text.replace(/[ \t]+\n/g, '\n').trim();
    if (total + text.length > maxChars) {
      text = text.slice(0, Math.max(0, maxChars - total));
      truncated = true;
    }
    total += text.length;
    out.push({ page: index + 1, text });
    if (truncated) break;
  }
  const pageCount = doc.numPages;
  await task.destroy();
  return { file: resolve(input), pageCount, pages: out, truncated, imageOnlyPages: out.filter((p) => !p.text).map((p) => p.page) };
}

// ---------------------------------------------------------------------------
// Pages

export async function mergePdfs({ inputs, output, overwrite }) {
  if (!Array.isArray(inputs) || inputs.length < 2) throw new ToolError('Give at least two PDFs to merge.');
  const out = await PDFDocument.create();
  let pages = 0;
  for (const file of inputs) {
    const src = await loadDoc(await readPdf(file), file);
    const copied = await out.copyPages(src, src.getPageIndices());
    for (const page of copied) out.addPage(page);
    pages += copied.length;
  }
  const target = await writeOutput(output || defaultOutput(inputs[0], 'merged'), await saveDoc(out), { overwrite });
  return { output: target, pages, inputs: inputs.length, note: 'Bookmarks and form fields from the inputs are not carried over.' };
}

export async function extractPages({ input, pages, output, overwrite }) {
  const src = await loadDoc(await readPdf(input), input);
  const picked = pagesFrom(pages, src.getPageCount());
  const out = await PDFDocument.create();
  for (const page of await out.copyPages(src, picked)) out.addPage(page);
  const target = await writeOutput(output || defaultOutput(input, 'pages'), await saveDoc(out), { overwrite });
  return { output: target, pages: picked.map((i) => i + 1) };
}

export async function splitPdf({ input, ranges, everyPage = false, outputDir, overwrite }) {
  const bytes = await readPdf(input);
  const src = await loadDoc(bytes, input);
  const total = src.getPageCount();
  const groups = everyPage
    ? [...Array(total).keys()].map((i) => [i])
    : String(ranges || '').split(/[;|]/).map((part) => part.trim()).filter(Boolean).map((part) => pagesFrom(part, total, 'pages'));
  if (!groups.length) throw new ToolError('Pass ranges such as "1-3; 4-6; 7-" (one output file per group), or everyPage: true.');
  const dir = resolve(outputDir || path.dirname(resolve(input)));
  const { name } = path.parse(resolve(input));
  const outputs = [];
  for (const group of groups) {
    const out = await PDFDocument.create();
    for (const page of await out.copyPages(src, group)) out.addPage(page);
    const label = group.length === 1 ? `${group[0] + 1}` : `${group[0] + 1}-${group[group.length - 1] + 1}`;
    outputs.push({ file: await writeOutput(path.join(dir, `${name}-p${label}.pdf`), await saveDoc(out), { overwrite }), pages: group.map((i) => i + 1) });
  }
  return { outputs };
}

export async function deletePages({ input, pages, output, overwrite }) {
  const doc = await loadDoc(await readPdf(input), input);
  const total = doc.getPageCount();
  const drop = pagesFrom(pages, total);
  if (drop.length >= total) throw new ToolError('That would delete every page. Keep at least one.');
  for (const i of [...drop].sort((a, b) => b - a)) doc.removePage(i);
  const target = await writeOutput(output || defaultOutput(input, 'trimmed'), await saveDoc(doc), { overwrite });
  return { output: target, deleted: drop.map((i) => i + 1), pagesLeft: total - drop.length };
}

export async function rotatePages({ input, angle, pages, output, overwrite }) {
  if (![90, 180, 270, -90].includes(Number(angle))) throw new ToolError('angle must be 90, 180, 270 (clockwise) or -90.');
  const doc = await loadDoc(await readPdf(input), input);
  const all = doc.getPages();
  const targets = pages ? pagesFrom(pages, all.length) : all.map((_, i) => i);
  for (const i of targets) {
    const page = all[i];
    page.setRotation(degrees((((page.getRotation().angle + Number(angle)) % 360) + 360) % 360));
  }
  const target = await writeOutput(output || defaultOutput(input, 'rotated'), await saveDoc(doc), { overwrite });
  return { output: target, rotated: targets.map((i) => i + 1), angle: Number(angle) };
}

export async function reorderPages({ input, order, output, overwrite }) {
  const doc = await loadDoc(await readPdf(input), input);
  try {
    await applyOrder(doc, order.map((n) => Number(n) - 1));
  } catch (err) {
    throw new ToolError(`${err.message} This file has ${doc.getPageCount()} pages; list each page number once.`);
  }
  const target = await writeOutput(output || defaultOutput(input, 'reordered'), await saveDoc(doc), { overwrite });
  return { output: target, order };
}

export async function reversePages({ input, output, overwrite }) {
  const result = await reversePdf(await readPdf(input));
  return { output: await writeOutput(output || defaultOutput(input, 'reversed'), result.bytes, { overwrite }), pages: result.pageCount };
}

export async function interleavePages({ front, back, backsReversed = true, output, overwrite }) {
  let result;
  try {
    result = await interleavePdf(await readPdf(front), await readPdf(back), { backsReversed });
  } catch (err) {
    throw new ToolError(err.message);
  }
  return { output: await writeOutput(output || defaultOutput(front, 'interleaved'), result.bytes, { overwrite }), pages: result.pageCount, fronts: result.fronts, backs: result.backs };
}

// ---------------------------------------------------------------------------
// Size, security, cleanup

// 'pages' (re-draw every page as an image) needs a canvas to render, which
// Node does not have, so it is not offered here.
export const COMPRESS_LEVELS = COMPRESSION_LEVELS.map((l) => l.id).filter((id) => id !== 'pages');

export async function compress({ input, level = 'balanced', removeMetadata = false, output, overwrite }) {
  if (!COMPRESS_LEVELS.includes(level)) throw new ToolError(`level must be one of: ${COMPRESS_LEVELS.join(', ')}.`);
  const bytes = await readPdf(input);
  const result = await compressPdf(bytes, level, { removeMetadata, codec, runQpdf });
  const outBytes = result?.bytes ?? result;
  if (!(outBytes instanceof Uint8Array)) throw new ToolError('Compression produced no output.');
  if (outBytes.length >= bytes.length) {
    return { output: null, before: kb(bytes.length), after: kb(outBytes.length), note: 'This PDF is already as small as this level can make it, so no file was written.' };
  }
  const target = await writeOutput(output || defaultOutput(input, 'compressed'), outBytes, { overwrite });
  return { output: target, before: kb(bytes.length), after: kb(outBytes.length), saved: describeSaving(bytes.length, outBytes.length), keepsText: result.keepsText };
}

export async function protect({ input, password, ownerPassword = '', existingPassword = '', allowPrinting = true, allowCopying = false, allowEditing = false, output, overwrite }) {
  const bytes = await readPdf(input);
  let result;
  try {
    result = await encryptPDF(bytes, {
      userPassword: password,
      ownerPassword,
      existingPassword,
      permissions: { printing: allowPrinting, copying: allowCopying, modifying: allowEditing },
      runQpdf,
    });
  } catch (err) {
    throw new ToolError(err.message);
  }
  const target = await writeOutput(output || defaultOutput(input, 'protected'), result.bytes, { overwrite });
  return {
    output: target,
    encryption: result.method,
    ownerPassword: result.generatedOwnerPassword ? 'generated (random); permissions cannot be changed without it' : 'as given',
    stillOpensWithPassword: await isPdfStillEncrypted(result.bytes),
  };
}

export async function unlock({ input, password = '', output, overwrite }) {
  const bytes = await readPdf(input);
  const pdfjs = await loadPdfjs();
  let result;
  try {
    result = await unlockPdf(bytes, password, { pdfjs, runQpdf, isEncrypted: isPdfStillEncrypted });
  } catch (err) {
    throw new ToolError(err.message);
  }
  if (result.status === 'not-protected') return { output: null, status: 'not-protected', note: 'This PDF has no password or restrictions, so nothing was written.' };
  const target = await writeOutput(output || defaultOutput(input, 'unlocked'), result.bytes, { overwrite });
  return { output: target, status: result.status, pages: result.pages };
}

export async function removeMetadata({ input, removeComments = false, output, overwrite }) {
  const doc = await loadDoc(await readPdf(input), input);
  const before = await inspectMetadata(doc);
  await stripAllMetadata(doc, { removeComments });
  const bytes = await saveDoc(doc);
  const after = await inspectMetadata(await PDFDocument.load(bytes, { updateMetadata: false }));
  const target = await writeOutput(output || defaultOutput(input, 'clean'), bytes, { overwrite });
  return { output: target, before, after };
}

export async function repair({ input, output, overwrite }) {
  const pdfjs = await loadPdfjs();
  const result = await repairPdf(await readPdf(input), { lib: pdfLib, pdfjs });
  const summary = { status: result.status, pages: result.pages, claimedPages: result.claimedPages, lostPages: result.lostPages, notes: result.notes, message: describeRepair ? describeRepair(result) : undefined };
  // A healthy file needs no copy; only write when something was actually fixed.
  if (!result.bytes || result.status === 'healthy') return { output: null, ...summary };
  return { output: await writeOutput(output || defaultOutput(input, 'repaired'), result.bytes, { overwrite }), ...summary };
}

export async function grayscale({ input, mode = 'gray', output, overwrite }) {
  const wanted = mode === 'black-and-white' ? GRAY_MODE.BLACK_AND_WHITE : GRAY_MODE.GRAY;
  let result;
  try {
    result = await convertToGrayscale(await readPdf(input), { codec, mode: wanted });
  } catch (err) {
    throw new ToolError(err.message);
  }
  const summary = { status: result.status, pages: result.pages, images: result.images, colorOperators: result.colorOps, skipped: result.skipped, message: describeGrayscale ? describeGrayscale(result) : undefined };
  if (!result.bytes || result.status === GRAY_STATUS.ALREADY_GRAY) return { output: null, ...summary };
  return { output: await writeOutput(output || defaultOutput(input, 'grayscale'), result.bytes, { overwrite }), ...summary };
}

const UNIT_TO_POINTS = { pt: 1, mm: 72 / 25.4, cm: 72 / 2.54, in: 72 };

export async function crop({ input, top = 0, right = 0, bottom = 0, left = 0, unit = 'mm', pages, output, overwrite }) {
  if (!UNIT_TO_POINTS[unit] && unit !== 'percent') throw new ToolError('unit must be mm, cm, in, pt or percent.');
  const bytes = await readPdf(input);
  const doc = await loadDoc(bytes, input);
  const all = doc.getPages();
  const targets = new Set(pages ? pagesFrom(pages, all.length) : all.map((_, i) => i));
  const crops = all.map((page, i) => {
    if (!targets.has(i)) return null;
    const view = visibleBox(pdfLib, page);
    const rotation = normalizeRotation(page.getRotation().angle);
    const sideways = rotation === 90 || rotation === 270;
    const width = sideways ? view.height : view.width;
    const height = sideways ? view.width : view.height;
    const fx = (v) => (unit === 'percent' ? v / 100 : (v * UNIT_TO_POINTS[unit]) / width);
    const fy = (v) => (unit === 'percent' ? v / 100 : (v * UNIT_TO_POINTS[unit]) / height);
    const box = { x: fx(left), y: fy(top), w: 1 - fx(left) - fx(right), h: 1 - fy(top) - fy(bottom) };
    if (box.w <= 0.02 || box.h <= 0.02) throw new ToolError(`Those margins leave nothing of page ${i + 1}.`);
    return box;
  });
  let result;
  try {
    result = await cropPdf(bytes, crops);
  } catch (err) {
    throw new ToolError(err.message);
  }
  if (!result.bytes) return { output: null, message: describeCrop(result) };
  return { output: await writeOutput(output || defaultOutput(input, 'cropped'), result.bytes, { overwrite }), message: describeCrop(result), note: 'Cropping hides the area outside the box; it does not delete it. Use a redaction tool to remove content for good.' };
}

export const PAGE_SIZE_NAMES = Object.keys(PAGE_SIZES);

export async function resize({ input, size = 'A4', orientation = 'auto', fit = 'contain', output, overwrite }) {
  let result;
  try {
    result = await resizePdf(await readPdf(input), { size, orientation, mode: fit });
  } catch (err) {
    throw new ToolError(err.message);
  }
  const message = describeResize(result, String(size));
  if (!result.changed) return { output: null, message, note: 'Every page is already that size, so nothing was written.' };
  return { output: await writeOutput(output || defaultOutput(input, `${String(size).toLowerCase()}`), result.bytes, { overwrite }), changed: result.changed, unchanged: result.unchanged, message };
}

export async function flatten({ input, password = '', blockEditing = false, output, overwrite }) {
  let result;
  try {
    result = await flattenAndReport(await readPdf(input), { password, blockEditing, runQpdf });
  } catch (err) {
    throw new ToolError(err.message);
  }
  if (!result.changed && !result.editingBlocked) {
    return { output: null, before: result.before, after: result.after, changed: false, note: 'This PDF has no form fields or annotations to flatten, so nothing was written.' };
  }
  const target = await writeOutput(output || defaultOutput(input, 'flattened'), result.bytes, { overwrite });
  return { output: target, before: result.before, after: result.after, changed: result.changed, editingBlocked: result.editingBlocked };
}
