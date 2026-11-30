/**
 * Page-order engine for Merge Odd and Even Pages and Reverse PDF Page Order.
 *
 * Both tools only change the ORDER of pages, so wherever possible they move
 * the existing page objects inside the same document instead of copying them
 * into a new one. Moving keeps everything that points at a page by reference:
 * bookmarks, internal links, form fields, page labels' targets and the
 * document's own metadata. Copying into a fresh document (pdf-lib copyPages)
 * silently drops the outline and leaves internal links pointing nowhere.
 *
 * The one case that has to copy is merging two separate files: the back
 * pages are copied into the fronts file and then moved into place.
 */

import { loadPdfLib } from './pdfLibLazy.js';

/** Most a front and back count may differ by: a last sheet with no back. */
export const MAX_SIDE_DIFFERENCE = 1;

export class PageOrderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PageOrderError';
    this.code = code;
  }
}

/**
 * Work out the final order for a double-sided document scanned one side at a
 * time.
 *
 * Fronts are always in reading order (sheet 1, 2, 3...). Backs come out of a
 * scanner in reverse when the stack is flipped over and fed through again,
 * because the last sheet is now on top, so `backsReversed` defaults to true.
 *
 * A single missing back is allowed and is always the LAST sheet's back (a
 * blank final page the scanner skipped or the person left out). Anything
 * bigger than that cannot be paired safely and is refused.
 *
 * Returns [{ side: 'front' | 'back', index, sheet }], index into that side's
 * own page list (0-based) and sheet numbered from 1.
 */
export function interleaveOrder(frontCount, backCount, { backsReversed = true } = {}) {
  if (!Number.isInteger(frontCount) || !Number.isInteger(backCount) || frontCount < 1 || backCount < 1) {
    throw new PageOrderError('empty', 'Both the front pages and the back pages need at least one page.');
  }
  if (backCount > frontCount) {
    throw new PageOrderError(
      'more-backs',
      `There are ${backCount} back pages but only ${frontCount} front pages. Check the two files are not swapped.`,
    );
  }
  if (frontCount - backCount > MAX_SIDE_DIFFERENCE) {
    throw new PageOrderError(
      'count-mismatch',
      `There are ${frontCount} front pages but ${backCount} back pages. They can differ by one at most (a last sheet with a blank back), so a page is probably missing from one of the scans.`,
    );
  }
  // Back for sheet s (0-based), when the backs exist for sheets 0..backCount-1.
  const backIndexForSheet = (s) => (backsReversed ? backCount - 1 - s : s);
  const order = [];
  for (let s = 0; s < frontCount; s += 1) {
    order.push({ side: 'front', index: s, sheet: s + 1 });
    if (s < backCount) order.push({ side: 'back', index: backIndexForSheet(s), sheet: s + 1 });
  }
  return order;
}

/**
 * When one file holds every front first and then every back (the stack was
 * scanned, flipped and scanned again into the same file), the first half are
 * fronts. An odd total means the last sheet had no back.
 */
export function splitSingleScan(pageCount) {
  if (!Number.isInteger(pageCount) || pageCount < 2) {
    throw new PageOrderError('too-short', 'The file needs at least two pages: one front and one back.');
  }
  const fronts = Math.ceil(pageCount / 2);
  return { fronts, backs: pageCount - fronts };
}

/** Reading order reversed: [n-1, ..., 0]. */
export function reverseOrder(pageCount) {
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new PageOrderError('empty', 'The file has no pages.');
  }
  return Array.from({ length: pageCount }, (_, i) => pageCount - 1 - i);
}

async function loadDocument(bytes, role) {
  const { PDFDocument } = await loadPdfLib();
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('encrypt')) {
      throw new PageOrderError('encrypted', `The ${role} is password-protected. Remove the password first, then try again.`);
    }
    throw new PageOrderError('unreadable', `The ${role} could not be read. It may be damaged or not a PDF.`);
  }
}

// Attributes a page may inherit from its parent node in the page tree.
const INHERITABLE = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

/**
 * Write inherited attributes onto the page itself. Moving a page can take it
 * out from under the intermediate node it inherited its size, rotation or
 * fonts from (and pruning deletes that node), so without this a page would
 * lose them. pdf-lib's own normalize() pins Resources but not the boxes or
 * /Rotate.
 */
function pinInheritedAttributes(leaf, PDFName) {
  for (const key of INHERITABLE) {
    const name = PDFName.of(key);
    if (leaf.get(name) !== undefined) continue;
    const value = leaf.getInheritableAttribute(name);
    if (value !== undefined) leaf.set(name, value);
  }
}

/**
 * Put the pages of `doc` into `order` (indexes into its current page list),
 * moving the page objects rather than copying them. Every index must appear
 * exactly once.
 */
export async function applyOrder(doc, order) {
  const { PDFName } = await loadPdfLib();
  const pages = doc.getPages();
  if (order.length !== pages.length || new Set(order).size !== pages.length
    || order.some((i) => !Number.isInteger(i) || i < 0 || i >= pages.length)) {
    throw new PageOrderError('bad-order', 'The new page order does not use every page exactly once.');
  }
  for (const page of pages) pinInheritedAttributes(page.node, PDFName);
  for (let i = pages.length - 1; i >= 0; i -= 1) doc.removePage(i);
  for (const i of order) doc.addPage(pages[i]);
  return doc;
}

/** Reverse a whole PDF. Bookmarks and internal links keep their targets. */
export async function reversePdf(bytes) {
  const doc = await loadDocument(bytes, 'PDF');
  const count = doc.getPageCount();
  await applyOrder(doc, reverseOrder(count));
  return { bytes: await doc.save(), pageCount: count };
}

/**
 * Merge fronts and backs into one double-sided document.
 *
 * - Two files: `frontBytes` and `backBytes`. The backs are copied into the
 *   fronts file, so the result keeps the fronts file's metadata.
 * - One file: pass `backBytes` as null and `frontBytes` holds all fronts
 *   followed by all backs. Pages are only moved.
 */
export async function interleavePdf(frontBytes, backBytes, { backsReversed = true } = {}) {
  const doc = await loadDocument(frontBytes, backBytes ? 'front pages file' : 'PDF');
  let frontCount;
  let backCount;
  if (backBytes) {
    const backDoc = await loadDocument(backBytes, 'back pages file');
    frontCount = doc.getPageCount();
    backCount = backDoc.getPageCount();
    // Validate before the (possibly large) copy.
    interleaveOrder(frontCount, backCount, { backsReversed });
    const copied = await doc.copyPages(backDoc, backDoc.getPageIndices());
    for (const page of copied) doc.addPage(page);
  } else {
    ({ fronts: frontCount, backs: backCount } = splitSingleScan(doc.getPageCount()));
  }
  const order = interleaveOrder(frontCount, backCount, { backsReversed })
    .map(({ side, index }) => (side === 'front' ? index : frontCount + index));
  await applyOrder(doc, order);
  return { bytes: await doc.save(), pageCount: order.length, fronts: frontCount, backs: backCount };
}
