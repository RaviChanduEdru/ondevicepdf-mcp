/**
 * Crop the pages of a PDF.
 *
 * A crop is drawn on the page as the viewer shows it: after the page's
 * rotation, inside its current CropBox. It is stored as fractions of that
 * visible page, { x, y, w, h } with the origin at the top left, so one box
 * means the same thing on every page and in every preview size.
 *
 * Writing it is mapping that box back into the page's own (unrotated, y-up)
 * coordinate space and setting both the MediaBox and the CropBox to it. The
 * content stream is not touched, so text stays selectable and links, form
 * fields and bookmarks keep pointing at the same content: all of them live in
 * the same coordinate space, which does not move. Setting the MediaBox too
 * (not only the CropBox, which is all some tools set) makes the crop hold in
 * apps and printers that ignore the CropBox.
 *
 * Silently wrong in the naive version, handled here and proven by
 * scripts/crop-verify.mjs against pdf.js's own viewport math:
 *
 * 1. Rotation. A page shown landscape is often a portrait page with
 *    /Rotate 90, so "the top of what I see" is the left edge of the MediaBox.
 * 2. The visible box. Viewers show the CropBox intersected with the MediaBox,
 *    which may not start at 0,0. pdf-lib's getSize() ignores both.
 * 3. Inherited and reversed boxes. MediaBox/CropBox/Rotate can live on a
 *    parent node of the page tree, and a box may list its corners in any order.
 *
 * Cropping hides what is outside the box; it does not delete it. The content
 * stays in the file and can be recovered, so this is never a redaction.
 */

import { loadPdfLib } from './pdfLibLazy.js';

/** The smallest crop allowed, as a fraction of the page side. */
export const MIN_CROP = 0.02;

/** The whole visible page: no crop. */
export const FULL_PAGE = Object.freeze({ x: 0, y: 0, w: 1, h: 1 });

const MM = 72 / 25.4;
export const UNIT_POINTS = { mm: MM, in: 72, pt: 1 };

/** Rotation as viewers apply it: a multiple of 90, else no rotation at all. */
export function normalizeRotation(angle) {
  const r = ((Math.round(Number(angle) || 0) % 360) + 360) % 360;
  return r % 90 === 0 ? r : 0;
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** Keep a crop inside the page and no smaller than MIN_CROP on either side. */
export function clampCrop(crop) {
  let x0 = clamp01(Math.min(crop.x, crop.x + crop.w));
  let y0 = clamp01(Math.min(crop.y, crop.y + crop.h));
  let x1 = clamp01(Math.max(crop.x, crop.x + crop.w));
  let y1 = clamp01(Math.max(crop.y, crop.y + crop.h));
  if (x1 - x0 < MIN_CROP) { x1 = Math.min(1, x0 + MIN_CROP); x0 = x1 - MIN_CROP; }
  if (y1 - y0 < MIN_CROP) { y1 = Math.min(1, y0 + MIN_CROP); y0 = y1 - MIN_CROP; }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** True when a crop keeps (almost) the whole page, so there is nothing to do. */
export function isFullPage(crop) {
  if (!crop) return true;
  const eps = 0.0005;
  return crop.x <= eps && crop.y <= eps && crop.x + crop.w >= 1 - eps && crop.y + crop.h >= 1 - eps;
}

/**
 * A point on the displayed page (u right, v down, both 0..1) as fractions of
 * the unrotated box (a right, b up). /Rotate turns the page clockwise.
 */
function displayedToUnrotated(u, v, rotation) {
  switch (rotation) {
    case 90: return [v, u];
    case 180: return [1 - u, v];
    case 270: return [1 - v, 1 - u];
    default: return [u, 1 - v];
  }
}

/**
 * Map a displayed-page crop into PDF user space.
 *
 * @param {{x:number,y:number,w:number,h:number}} crop fractions of the visible page
 * @param {{x:number,y:number,width:number,height:number}} view the visible box in user space
 * @param {number} rotation 0, 90, 180 or 270
 * @returns {{x:number,y:number,width:number,height:number}}
 */
export function cropToUserSpace(crop, view, rotation) {
  const [a0, b0] = displayedToUnrotated(crop.x, crop.y, rotation);
  const [a1, b1] = displayedToUnrotated(crop.x + crop.w, crop.y + crop.h, rotation);
  const x0 = view.x + Math.min(a0, a1) * view.width;
  const x1 = view.x + Math.max(a0, a1) * view.width;
  const y0 = view.y + Math.min(b0, b1) * view.height;
  const y1 = view.y + Math.max(b0, b1) * view.height;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function readBox(lib, value) {
  if (!(value instanceof lib.PDFArray) || value.size() < 4) return null;
  const n = [0, 1, 2, 3].map((i) => {
    const v = value.lookup(i);
    return v instanceof lib.PDFNumber ? v.asNumber() : NaN;
  });
  if (n.some((v) => !Number.isFinite(v))) return null;
  const x = Math.min(n[0], n[2]);
  const y = Math.min(n[1], n[3]);
  const width = Math.abs(n[2] - n[0]);
  const height = Math.abs(n[3] - n[1]);
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function intersect(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  return x1 > x && y1 > y ? { x, y, width: x1 - x, height: y1 - y } : null;
}

const US_LETTER = { x: 0, y: 0, width: 612, height: 792 };

/**
 * The box a viewer shows for this page, matching pdf.js: CropBox intersected
 * with MediaBox, falling back to the MediaBox when they do not overlap.
 */
export function visibleBox(lib, page) {
  // MediaBox() throws when the page tree has none at all (invalid, but seen in
  // the wild); pdf.js shows those pages as US Letter, so this does too.
  const attempt = (fn) => { try { return fn(); } catch { return null; } };
  const media = readBox(lib, attempt(() => page.node.MediaBox())) || US_LETTER;
  const crop = readBox(lib, attempt(() => page.node.CropBox()));
  return (crop && intersect(crop, media)) || media;
}

const round = (v) => Math.round(v * 1000) / 1000;

function protectedFileError() {
  return new Error('This PDF has security settings that stop it from being changed. Remove them with the Remove PDF Password tool first (if the file opens without a password, you will not need one), then crop it here.');
}

/**
 * @param {Uint8Array|ArrayBuffer} srcBytes
 * @param {Array<{x:number,y:number,w:number,h:number}|null>} crops one entry per
 *   page, as fractions of the displayed page. null (or the full page) leaves
 *   that page as it is.
 * @returns {Promise<{ bytes: Uint8Array, cropped: number, unchanged: number }>}
 */
export async function cropPdf(srcBytes, crops) {
  const lib = await loadPdfLib();
  const { PDFName } = lib;
  const input = srcBytes instanceof Uint8Array ? srcBytes : new Uint8Array(srcBytes);
  let doc;
  try {
    doc = await lib.PDFDocument.load(input, { updateMetadata: false });
  } catch (err) {
    if (/encrypt/i.test(err?.message || '') || err?.name === 'EncryptedPDFError') throw protectedFileError();
    throw new Error('Could not read this file. It may be damaged or not a PDF. Try Repair PDF first.');
  }

  const pages = doc.getPages();
  if (!Array.isArray(crops) || crops.length !== pages.length) {
    throw new Error(`Expected one crop per page (${pages.length}), got ${Array.isArray(crops) ? crops.length : 'none'}.`);
  }

  let cropped = 0;
  let unchanged = 0;
  pages.forEach((page, i) => {
    const raw = crops[i];
    if (!raw || isFullPage(raw)) { unchanged += 1; return; }
    const crop = clampCrop(raw);
    const view = visibleBox(lib, page);
    const rotation = normalizeRotation(page.getRotation().angle);
    const box = cropToUserSpace(crop, view, rotation);
    const x = round(box.x);
    const y = round(box.y);
    const w = round(box.width);
    const h = round(box.height);

    page.setMediaBox(x, y, w, h);
    page.setCropBox(x, y, w, h);
    // Bleed, trim and art boxes must sit inside the new page. Clip them to it,
    // or drop one that would fall entirely outside.
    const next = { x, y, width: w, height: h };
    for (const [key, set] of [['BleedBox', 'setBleedBox'], ['TrimBox', 'setTrimBox'], ['ArtBox', 'setArtBox']]) {
      const name = PDFName.of(key);
      if (!page.node.get(name)) continue;
      const clipped = intersect(readBox(lib, page.node.lookup(name)) || next, next);
      if (!clipped) { page.node.delete(name); continue; }
      page[set](round(clipped.x), round(clipped.y), round(clipped.width), round(clipped.height));
    }
    cropped += 1;
  });

  if (cropped === 0) return { bytes: null, cropped, unchanged };
  const bytes = await doc.save({ useObjectStreams: true, updateFieldAppearances: false });
  return { bytes, cropped, unchanged };
}

/** A short, honest sentence about the outcome. */
export function describeCrop({ cropped, unchanged }) {
  if (!cropped) return 'No page has a crop yet, so nothing was changed.';
  const parts = [`Cropped ${cropped} page${cropped === 1 ? '' : 's'}.`];
  if (unchanged) parts.push(`${unchanged} page${unchanged === 1 ? ' was' : 's were'} left as ${unchanged === 1 ? 'it was' : 'they were'}.`);
  return parts.join(' ');
}
