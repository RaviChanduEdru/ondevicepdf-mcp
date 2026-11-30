/**
 * Change the page size of a PDF (A4 to Letter and back, and friends).
 *
 * The page is transformed in place, not rasterized and not rebuilt: the
 * content is scaled and re-centered, and the MediaBox is resized. Text stays
 * selectable, and links, form fields and bookmarks are kept and moved with the
 * content. That is the difference from tools that flatten the page to an image.
 *
 * Two things that are silently wrong in the naive version, both handled here
 * and proven by scripts/resize-verify.mjs:
 *
 * 1. Page rotation. pdf-lib's scaleContent works in the page's own space, and
 *    the viewer applies /Rotate afterward. A landscape page made with
 *    /Rotate 90 has a portrait MediaBox, so the scale that fits the *displayed*
 *    page has to be worked out in displayed space and mapped back onto the
 *    content axes, which swap for a 90 or 270 degree page.
 *
 * 2. The CropBox. Viewers show the CropBox, which getSize() ignores (it returns
 *    the MediaBox and drops its origin). Layout is derived from getCropBox(),
 *    and the content is shifted so the crop origin lands at 0,0.
 *
 * Fit modes:
 *  - contain: scale to fit inside the new size, keeping the aspect ratio, and
 *    center. Nothing is cut off; there may be a margin. The safe default.
 *  - cover: scale to fill the new size, keeping the aspect ratio, and center.
 *    No margin; content past the edge is outside the page.
 *  - stretch: scale width and height independently to fill exactly. Distorts.
 */

import { loadPdfLib } from './pdfLibLazy.js';

/** Named sizes in PDF points (1 pt = 1/72 inch), portrait. */
export const PAGE_SIZES = {
  A3: [841.89, 1190.55],
  A4: [595.28, 841.89],
  A5: [419.53, 595.28],
  Letter: [612, 792],
  Legal: [612, 1008],
  Tabloid: [792, 1224],
};

export const FIT_MODES = ['contain', 'cover', 'stretch'];

const UNITS = { pt: 1, in: 72, mm: 72 / 25.4, cm: 720 / 25.4 };

/**
 * Resolve a target request to portrait [width, height] in points.
 * @param {{ size?: string, orientation?: 'portrait'|'landscape'|'auto',
 *           custom?: { width: number, height: number, unit?: 'pt'|'in'|'mm'|'cm' } }} target
 */
export function resolveTarget(target) {
  let dims;
  if (target.custom) {
    const unit = UNITS[target.custom.unit || 'pt'] || 1;
    const w = target.custom.width * unit;
    const h = target.custom.height * unit;
    if (!(w > 0) || !(h > 0)) throw new Error('Enter a width and height greater than zero.');
    dims = [w, h];
  } else {
    dims = PAGE_SIZES[target.size];
    if (!dims) throw new Error(`Unknown page size: ${target.size}`);
    dims = [...dims];
  }
  return dims;
}

function orientFor(dims, orientation, displayW, displayH) {
  const [a, b] = dims;
  const portrait = [Math.min(a, b), Math.max(a, b)];
  const landscape = [Math.max(a, b), Math.min(a, b)];
  if (orientation === 'landscape') return landscape;
  if (orientation === 'portrait') return portrait;
  // auto: match the page's current orientation.
  return displayW > displayH ? landscape : portrait;
}

function scaleAnnotations(lib, page, factorX, factorY, shiftX, shiftY) {
  const { PDFName, PDFNumber, PDFArray, PDFDict } = lib;
  const annots = page.node.Annots();
  if (!annots) return;
  const scaleArray = (arr, pairs) => {
    for (let i = 0; i + 1 < arr.size(); i += 2) {
      const x = arr.lookup(i);
      const y = arr.lookup(i + 1);
      if (x instanceof PDFNumber && y instanceof PDFNumber) {
        arr.set(i, PDFNumber.of(x.asNumber() * factorX + (pairs ? shiftX : 0)));
        arr.set(i + 1, PDFNumber.of(y.asNumber() * factorY + (pairs ? shiftY : 0)));
      }
    }
  };
  for (let i = 0; i < annots.size(); i += 1) {
    const annot = annots.lookup(i);
    if (!(annot instanceof PDFDict)) continue;
    // Rect and the point/quad geometry are absolute page coordinates: scale
    // and shift. (InkList and Vertices too, for drawn markup.)
    for (const key of ['Rect', 'QuadPoints', 'Vertices', 'L', 'CL']) {
      const arr = annot.lookup(PDFName.of(key));
      if (arr instanceof PDFArray) scaleArray(arr, true);
    }
    const inkList = annot.lookup(PDFName.of('InkList'));
    if (inkList instanceof PDFArray) {
      for (let k = 0; k < inkList.size(); k += 1) {
        const stroke = inkList.lookup(k);
        if (stroke instanceof PDFArray) scaleArray(stroke, true);
      }
    }
  }
}

const applyPoint = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/**
 * Move one destination array so it still points at the same content.
 *
 * A destination is [page /XYZ left top zoom] and friends. Resizing the page
 * without moving these is a silent bug: every bookmark and "go to page" link
 * keeps its old numbers and lands where the text used to be. A null coordinate
 * means "leave this one as it is" in the PDF spec, so nulls stay null.
 */
function transformDestination(lib, dest, matrixForPage, seen) {
  if (!(dest instanceof lib.PDFArray) || dest.size() < 2 || seen.has(dest)) return;
  seen.add(dest); // one array can be shared by a bookmark and a link
  const pageRef = dest.get(0);
  if (!(pageRef instanceof lib.PDFRef)) return;
  const m = matrixForPage.get(`${pageRef.objectNumber} ${pageRef.generationNumber}`);
  if (!m) return; // that page was left at its original size

  const kind = dest.lookup(1);
  const type = kind instanceof lib.PDFName ? kind.decodeText() : '';
  const num = (i) => { const v = dest.lookup(i); return v instanceof lib.PDFNumber ? v.asNumber() : null; };
  const set = (i, value) => dest.set(i, lib.PDFNumber.of(value));

  if (type === 'XYZ') {
    const left = num(2);
    const top = num(3);
    if (left !== null) set(2, m[0] * left + m[4]);
    if (top !== null) set(3, m[3] * top + m[5]);
  } else if (type === 'FitH' || type === 'FitBH') {
    const top = num(2);
    if (top !== null) set(2, m[3] * top + m[5]);
  } else if (type === 'FitV' || type === 'FitBV') {
    const left = num(2);
    if (left !== null) set(2, m[0] * left + m[4]);
  } else if (type === 'FitR') {
    const v = [num(2), num(3), num(4), num(5)];
    if (v.every((n) => n !== null)) {
      const [ax, ay] = applyPoint(m, v[0], v[1]);
      const [bx, by] = applyPoint(m, v[2], v[3]);
      set(2, Math.min(ax, bx)); set(3, Math.min(ay, by));
      set(4, Math.max(ax, bx)); set(5, Math.max(ay, by));
    }
  }
  // Fit and FitB carry no coordinates, so they need nothing.
}

/**
 * Every place a destination can hide: link annotations, the bookmark tree, and
 * named destinations (both the old /Dests dictionary and the /Names name tree).
 * A destination written as a name or string lives in one of those trees, so it
 * is reached there rather than at the reference.
 */
function transformDestinations(lib, doc, matrixForPage) {
  const { context, catalog } = doc;
  const N = (k) => lib.PDFName.of(k);
  const seen = new Set();

  const visitDest = (value) => {
    const resolved = value instanceof lib.PDFRef ? context.lookup(value) : value;
    if (resolved instanceof lib.PDFArray) transformDestination(lib, resolved, matrixForPage, seen);
    else if (resolved instanceof lib.PDFDict) {
      const d = resolved.lookup(N('D'));
      if (d instanceof lib.PDFArray) transformDestination(lib, d, matrixForPage, seen);
    }
  };
  const visitAction = (value) => {
    const action = value instanceof lib.PDFRef ? context.lookup(value) : value;
    if (!(action instanceof lib.PDFDict)) return;
    const s = action.lookup(N('S'));
    if (s instanceof lib.PDFName && s.decodeText() === 'GoTo') visitDest(action.get(N('D')));
  };

  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i += 1) {
      const annot = annots.lookup(i);
      if (!(annot instanceof lib.PDFDict)) continue;
      if (annot.get(N('Dest'))) visitDest(annot.get(N('Dest')));
      if (annot.get(N('A'))) visitAction(annot.get(N('A')));
    }
  }

  const visitedItems = new Set();
  const walkOutline = (firstRef, depth) => {
    let ref = firstRef;
    while (ref && depth < 64) {
      const item = ref instanceof lib.PDFRef ? context.lookup(ref) : ref;
      if (!(item instanceof lib.PDFDict) || visitedItems.has(item)) break;
      visitedItems.add(item);
      if (item.get(N('Dest'))) visitDest(item.get(N('Dest')));
      if (item.get(N('A'))) visitAction(item.get(N('A')));
      if (item.get(N('First'))) walkOutline(item.get(N('First')), depth + 1);
      ref = item.get(N('Next'));
    }
  };
  const outlines = catalog.lookup(N('Outlines'));
  if (outlines instanceof lib.PDFDict && outlines.get(N('First'))) walkOutline(outlines.get(N('First')), 0);

  const oldDests = catalog.lookup(N('Dests'));
  if (oldDests instanceof lib.PDFDict) for (const [, value] of oldDests.entries()) visitDest(value);

  const walkNameTree = (node, depth) => {
    if (!(node instanceof lib.PDFDict) || depth > 32) return;
    const pairs = node.lookup(N('Names'));
    if (pairs instanceof lib.PDFArray) for (let i = 1; i < pairs.size(); i += 2) visitDest(pairs.get(i));
    const kids = node.lookup(N('Kids'));
    if (kids instanceof lib.PDFArray) for (let i = 0; i < kids.size(); i += 1) walkNameTree(kids.lookup(i), depth + 1);
  };
  const names = catalog.lookup(N('Names'));
  if (names instanceof lib.PDFDict) walkNameTree(names.lookup(N('Dests')), 0);
}

/**
 * @param {Uint8Array|ArrayBuffer} srcBytes
 * @param {{
 *   size?: string, orientation?: 'portrait'|'landscape'|'auto',
 *   custom?: { width: number, height: number, unit?: string },
 *   mode?: 'contain'|'cover'|'stretch',
 * }} options
 * @returns {Promise<{ bytes: Uint8Array, changed: number, unchanged: number }>}
 */
export async function resizePdf(srcBytes, options = {}) {
  const { mode = 'contain' } = options;
  if (!FIT_MODES.includes(mode)) throw new Error(`Unknown fit mode: ${mode}`);
  const targetDims = resolveTarget(options);
  const lib = await loadPdfLib();
  const { PDFName } = lib;
  const input = srcBytes instanceof Uint8Array ? srcBytes : new Uint8Array(srcBytes);
  const doc = await lib.PDFDocument.load(input, { updateMetadata: false });

  let changed = 0;
  let unchanged = 0;
  const matrixForPage = new Map();
  for (const page of doc.getPages()) {
    const box = page.getCropBox();
    const rot = ((page.getRotation().angle % 360) + 360) % 360;
    const sideways = rot === 90 || rot === 270;
    const displayW = sideways ? box.height : box.width;
    const displayH = sideways ? box.width : box.height;

    const [tw, th] = orientFor(targetDims, options.orientation || 'auto', displayW, displayH);
    if (Math.abs(displayW - tw) < 0.5 && Math.abs(displayH - th) < 0.5) {
      unchanged += 1;
      continue;
    }

    let sxDisp = tw / displayW;
    let syDisp = th / displayH;
    if (mode === 'contain') { const s = Math.min(sxDisp, syDisp); sxDisp = syDisp = s; }
    else if (mode === 'cover') { const s = Math.max(sxDisp, syDisp); sxDisp = syDisp = s; }

    // Map the displayed scale onto the content axes (swapped for a sideways page).
    const sx = sideways ? syDisp : sxDisp;
    const sy = sideways ? sxDisp : syDisp;
    // The new MediaBox in the page's own space (swapped back for a sideways page).
    const newW = sideways ? th : tw;
    const newH = sideways ? tw : th;
    // Center the scaled content inside the new box, in the page's own space.
    const centerX = (newW - box.width * sx) / 2;
    const centerY = (newH - box.height * sy) / 2;

    // Content transform: move the crop origin to 0, scale, then center.
    page.translateContent(-box.x, -box.y);
    page.scaleContent(sx, sy);
    page.translateContent(centerX, centerY);
    // One affine transform describes the whole page: p -> s*(p - box.origin) + center.
    // Content, annotations and destinations all use this same matrix.
    const matrix = [sx, 0, 0, sy, centerX - box.x * sx, centerY - box.y * sy];
    scaleAnnotations(lib, page, sx, sy, matrix[4], matrix[5]);
    matrixForPage.set(`${page.ref.objectNumber} ${page.ref.generationNumber}`, matrix);

    page.setMediaBox(0, 0, newW, newH);
    if (page.node.CropBox()) page.setCropBox(0, 0, newW, newH);
    for (const trim of ['BleedBox', 'TrimBox', 'ArtBox']) {
      if (page.node[trim]?.()) page.node.delete(PDFName.of(trim)); // stale after resize
    }
    changed += 1;
  }

  // Destinations point at coordinates on a page, so they have to move with it.
  // Left alone, every bookmark and internal link keeps its old numbers and
  // lands where the content used to be.
  if (matrixForPage.size) transformDestinations(lib, doc, matrixForPage);

  const bytes = await doc.save({ useObjectStreams: true, updateFieldAppearances: false });
  return { bytes, changed, unchanged };
}

/** A short, honest sentence about the outcome. */
export function describeResize({ changed, unchanged }, sizeLabel) {
  if (changed === 0) return `Every page was already ${sizeLabel}, so nothing was changed.`;
  const parts = [`Resized ${changed} page${changed === 1 ? '' : 's'} to ${sizeLabel}.`];
  if (unchanged) parts.push(`${unchanged} page${unchanged === 1 ? ' was' : 's were'} already that size and left as ${unchanged === 1 ? 'it was' : 'they were'}.`);
  return parts.join(' ');
}
