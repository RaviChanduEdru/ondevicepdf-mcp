/**
 * Repair damaged PDFs in the browser.
 *
 * What this fixes (measured on a corpus of real damage kinds):
 * - a wrong startxref offset, shifted or missing cross-reference tables,
 *   missing trailers, xref streams that cannot be found;
 * - junk before the %PDF- header, or no header at all;
 * - garbage after %%EOF, a stream /Length that is wrong;
 * - binary damage from a text-mode transfer (every LF turned into CRLF): the
 *   conversion is undone when that brings the compressed streams back;
 * - truncated downloads: everything up to the last complete object is kept,
 *   and a lost page list is rebuilt from the pages still in the file.
 *
 * What it cannot fix, and says so: page content that is physically gone
 * (truncated away, overwritten, or compressed data that no longer decodes).
 * Those pages are named instead of being passed off as repaired. Text that
 * shows as scrambled characters is font damage, a different problem this does
 * not claim to solve, and damage inside images cannot be detected here, so a
 * healthy verdict speaks about the file's structure only.
 *
 * Engine choice: pdf-lib's tolerant parser rebuilds the object table by
 * scanning the file, then writes a clean new file. Measured against the
 * alternatives on the same corpus: pdf.js reads more but writes the damage
 * back out (its save appends to the broken original), and qpdf 12's
 * WebAssembly build stops at the first structural error.
 *
 * Every result is verified before it is offered: it must open in strict
 * pdf-lib AND in pdf.js with stopAtErrors, or nothing is saved.
 *
 * Dependencies are injected so Node checks drive this exact code.
 */

export const REPAIR_STATUS = {
  HEALTHY: 'healthy',
  REPAIRED: 'repaired',
  PARTIAL: 'partial',
  ENCRYPTED: 'encrypted',
  NOT_PDF: 'not-pdf',
  UNRECOVERABLE: 'unrecoverable',
};

const HEADER_SEARCH = 4096;
const TEXT_CHECK_LIMIT = 64 * 1024 * 1024;

const latin1 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return s;
};
const toBytes = (text) => {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
};
const refKey = (ref) => `${ref.objectNumber} ${ref.generationNumber}`;

/** A file type guess for bytes that are not a PDF, so the message can help. */
function sniffOtherType(bytes) {
  const b = bytes;
  if (b[0] === 0x50 && b[1] === 0x4b) return 'a Word, Excel, PowerPoint or ZIP file';
  if (b[0] === 0xd0 && b[1] === 0xcf) return 'an older Word or Excel file';
  if (b[0] === 0xff && b[1] === 0xd8) return 'a JPEG image';
  if (b[0] === 0x89 && b[1] === 0x50) return 'a PNG image';
  const head = latin1(b.subarray(0, 512)).toLowerCase();
  if (head.includes('<html') || head.includes('<!doctype')) return 'a web page (often a download that failed and saved an error page)';
  return null;
}

/** Largest /Count on a /Type /Pages dictionary: how many pages the file claims. */
export function claimedPageCount(text) {
  let best = null;
  const re = /<<((?:(?!<<|>>)[\s\S]){0,600})>>/g;
  let m;
  while ((m = re.exec(text))) {
    const body = m[1];
    if (!/\/Type\s*\/Pages\b/.test(body)) continue;
    const count = /\/Count\s+(\d+)/.exec(body);
    if (count) best = Math.max(best ?? 0, Number(count[1]));
  }
  return best;
}

/**
 * Structural damage that tolerant readers hide. pdf-lib and pdf.js both open a
 * file with a wrong startxref or a wrong stream /Length without complaint, so
 * "it opens" is not proof of health: other readers (Acrobat, phone viewers)
 * can still refuse it. A file is structurally sound only if these all hold.
 *
 * @param {string} text the whole file as latin1
 * @returns {string[]} problem codes, empty when the structure is sound
 */
export function structuralProblems(text) {
  const problems = [];
  if (!text.startsWith('%PDF-')) problems.push('header');
  if (!/%%EOF\s*$/.test(text.slice(-1024))) problems.push('end');

  const startxref = [...text.matchAll(/startxref\s+(\d+)/g)].pop();
  if (!startxref) {
    problems.push('startxref');
  } else {
    const at = Number(startxref[1]);
    const there = text.slice(at, at + 32);
    if (!/^xref\b/.test(there) && !/^\d+\s+\d+\s+obj\b/.test(there)) problems.push('startxref');
  }

  // Classic cross-reference tables: every in-use entry must land on its object.
  for (const section of text.matchAll(/(?:^|[\r\n])xref[ \t]*[\r\n]+([\d \t\r\nfn]+?)(?=trailer)/g)) {
    let num = 0;
    let broken = false;
    for (const raw of section[1].split(/[\r\n]+/)) {
      const line = raw.trim();
      const head = /^(\d+) (\d+)$/.exec(line);
      if (head) { num = Number(head[1]); continue; }
      const entry = /^(\d{10}) (\d{5}) ([nf])$/.exec(line);
      if (!entry) continue;
      if (entry[3] === 'n') {
        const offset = Number(entry[1]);
        if (!new RegExp(`^${num}\\s+${Number(entry[2])}\\s+obj\\b`).test(text.slice(offset, offset + 32))) broken = true;
      }
      num += 1;
      if (broken) break;
    }
    if (broken) { problems.push('xref'); break; }
  }

  // Direct stream lengths must end exactly where endstream begins.
  const streams = /\/Length\s+(\d+)(?!\s+\d+\s+R)((?:(?!stream)[\s\S]){0,400}?)>>\s*stream(\r\n|\n)/g;
  let m;
  while ((m = streams.exec(text))) {
    const end = m.index + m[0].length + Number(m[1]);
    if (!/^\s*endstream/.test(text.slice(end, end + 16))) { problems.push('length'); break; }
    streams.lastIndex = end;
  }
  return problems;
}

/**
 * Every LF became CRLF: the signature of a binary file sent through a
 * text-mode transfer (old FTP, some email gateways).
 */
export function looksCrlfMangled(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  return crlf >= 20 && !/[^\r]\n/.test(text);
}

async function strictOpen(bytes, { lib, pdfjs }) {
  let pdflibPages = null;
  let pdflibError = null;
  try {
    const doc = await lib.PDFDocument.load(bytes.slice(), { updateMetadata: false });
    pdflibPages = doc.getPageCount();
  } catch (err) {
    pdflibError = err;
  }
  let pdfjsPages = null;
  let pdfjsError = null;
  const task = pdfjs.getDocument({ data: bytes.slice(), stopAtErrors: true, isEvalSupported: false, verbosity: 0 });
  try {
    const doc = await task.promise;
    pdfjsPages = doc.numPages;
  } catch (err) {
    pdfjsError = err;
  } finally {
    await task.destroy?.();
  }
  return {
    ok: pdflibPages !== null && pdfjsPages !== null && pdflibPages === pdfjsPages,
    pages: pdfjsPages ?? pdflibPages,
    pdflibError,
    pdfjsError,
  };
}

/**
 * Flate streams whose compressed data no longer decodes. pdf-lib's decoder
 * rejects corrupt data and, unlike the platform DecompressionStream, accepts
 * the trailing end-of-line bytes that many valid PDFs keep inside a stream.
 * @returns {Set<string>} object keys ("12 0")
 */
function damagedFlateStreams(doc, lib) {
  const damaged = new Set();
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof lib.PDFRawStream)) continue;
    let filter = object.dict.lookup(lib.PDFName.of('Filter'));
    if (filter instanceof lib.PDFArray) filter = filter.size() === 1 ? filter.lookup(0) : null;
    if (!(filter instanceof lib.PDFName) || filter.decodeText() !== 'FlateDecode') continue;
    try {
      lib.decodePDFRawStream(object).decode();
    } catch {
      damaged.add(refKey(ref));
    }
  }
  return damaged;
}

/**
 * Pages whose content is not in the file, or whose content stream no longer
 * decodes. Must run before sanitizeReferences, which nulls missing references.
 * @returns {number[]} 1-based page numbers
 */
function pagesWithBadContent(doc, lib, damagedStreams) {
  const lost = [];
  const bad = (value) => value instanceof lib.PDFRef
    && (doc.context.lookup(value) === undefined || damagedStreams.has(refKey(value)));
  doc.getPages().forEach((page, i) => {
    const contents = page.node.get(lib.PDFName.of('Contents'));
    if (!contents) return;
    if (bad(contents)) { lost.push(i + 1); return; }
    const resolved = contents instanceof lib.PDFRef ? doc.context.lookup(contents) : contents;
    if (resolved instanceof lib.PDFArray && resolved.asArray().some(bad)) lost.push(i + 1);
  });
  return lost;
}

/**
 * Replace references to objects that are not in the file with null. A cut-off
 * file keeps pages whose fonts or images were lost; left dangling, those
 * references make strict readers reject the whole document.
 * @returns {number} how many references were cleared
 */
function sanitizeReferences(doc, lib) {
  const { context } = doc;
  let cleared = 0;
  const seen = new Set();
  const dangling = (value) => value instanceof lib.PDFRef && context.lookup(value) === undefined;
  const visit = (value) => {
    if (value instanceof lib.PDFDict) {
      if (seen.has(value)) return;
      seen.add(value);
      for (const [key, child] of value.entries()) {
        if (dangling(child)) { value.set(key, lib.PDFNull); cleared += 1; } else visit(child);
      }
    } else if (value instanceof lib.PDFArray) {
      if (seen.has(value)) return;
      seen.add(value);
      value.asArray().forEach((child, i) => {
        if (dangling(child)) { value.set(i, lib.PDFNull); cleared += 1; } else visit(child);
      });
    } else if (value instanceof lib.PDFStream) {
      visit(value.dict);
    }
  };
  for (const [, object] of context.enumerateIndirectObjects()) visit(object);
  if (dangling(context.trailerInfo.Info)) context.trailerInfo.Info = undefined;
  return cleared;
}

/**
 * Pages pdf.js cannot draw.
 * @returns {Promise<number[]>} 1-based page numbers
 */
async function pagesThatFailToDraw(bytes, { pdfjs }) {
  const lost = [];
  const task = pdfjs.getDocument({ data: bytes.slice(), stopAtErrors: true, isEvalSupported: false, verbosity: 0 });
  try {
    const pdf = await task.promise;
    for (let n = 1; n <= pdf.numPages; n += 1) {
      try {
        const page = await pdf.getPage(n);
        await page.getOperatorList();
      } catch {
        lost.push(n);
      }
    }
  } finally {
    await task.destroy?.();
  }
  return lost;
}

function repairStructure(bytes) {
  const notes = [];
  let text = latin1(bytes);
  const header = text.indexOf('%PDF-');
  if (header > 0 && header < HEADER_SEARCH) {
    text = text.slice(header);
    notes.push('removed unrelated data in front of the PDF');
  } else if (header === -1 || header >= HEADER_SEARCH) {
    if (!/\d+\s+\d+\s+obj\b/.test(text.slice(0, 1 << 20))) return null;
    text = `%PDF-1.7\n${text}`;
    notes.push('restored the missing PDF header');
  }
  const tail = text.slice(-2048);
  if (!/%%EOF/.test(tail) && !/startxref/.test(tail)) {
    const lastObject = text.lastIndexOf('endobj');
    if (lastObject > 0 && lastObject + 6 < text.length - 16) {
      text = `${text.slice(0, lastObject + 6)}\n`;
      notes.push('the file was cut off, so the incomplete part at the end was set aside');
    }
  }
  return { bytes: toBytes(text), notes };
}

/**
 * Walk the page tree from the catalog. It is intact only if every kid exists
 * and the leaves are exactly the page objects present in the file: a cut-off
 * file often keeps a tree that still lists pages which are gone.
 */
function pageTreeIntact(doc, lib, pageRefs) {
  const { context } = doc;
  let root;
  try { root = doc.catalog.lookup(lib.PDFName.of('Pages')); } catch { return false; }
  if (!(root instanceof lib.PDFDict)) return false;
  const leaves = new Set();
  const visiting = new Set();
  const walk = (node, depth) => {
    if (depth > 64 || visiting.has(node)) return false;
    visiting.add(node);
    const kids = node.lookup(lib.PDFName.of('Kids'));
    if (!(kids instanceof lib.PDFArray)) return false;
    for (const kidRef of kids.asArray()) {
      if (!(kidRef instanceof lib.PDFRef)) return false;
      const kid = context.lookup(kidRef);
      if (!(kid instanceof lib.PDFDict)) return false;
      const type = kid.lookup(lib.PDFName.of('Type'));
      const name = type instanceof lib.PDFName ? type.decodeText() : '';
      if (name === 'Pages') { if (!walk(kid, depth + 1)) return false; } else if (name === 'Page') leaves.add(refKey(kidRef));
      else return false;
    }
    return true;
  };
  if (!walk(root, 0)) return false;
  return leaves.size === pageRefs.length && pageRefs.every((ref) => leaves.has(refKey(ref)));
}

function rebuildPageTree(doc, lib, notes) {
  const { context } = doc;
  const pages = [];
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (object instanceof lib.PDFDict) {
      const type = object.lookup(lib.PDFName.of('Type'));
      if (type instanceof lib.PDFName && type.decodeText() === 'Page') pages.push(ref);
    }
  }
  if (!pages.length || pageTreeIntact(doc, lib, pages)) return;

  // Keep the order the damaged tree still records for surviving pages, then
  // add pages it no longer lists, in the order they appear in the file.
  const present = new Map(pages.map((ref) => [refKey(ref), ref]));
  const ordered = [];
  const placed = new Set();
  const collect = (node, depth, visiting) => {
    if (!(node instanceof lib.PDFDict) || depth > 64 || visiting.has(node)) return;
    visiting.add(node);
    const kids = node.lookup(lib.PDFName.of('Kids'));
    if (!(kids instanceof lib.PDFArray)) return;
    for (const kidRef of kids.asArray()) {
      if (!(kidRef instanceof lib.PDFRef)) continue;
      const key = refKey(kidRef);
      if (present.has(key)) {
        if (!placed.has(key)) { ordered.push(present.get(key)); placed.add(key); }
      } else {
        collect(context.lookup(kidRef), depth + 1, visiting);
      }
    }
  };
  try { collect(doc.catalog.lookup(lib.PDFName.of('Pages')), 0, new Set()); } catch { /* no usable tree */ }
  for (const ref of [...pages].sort((a, b) => a.objectNumber - b.objectNumber)) {
    if (!placed.has(refKey(ref))) ordered.push(ref);
  }

  // Build with pdf-lib's own classes: its page cache walks the tree with
  // PDFPageTree.traverse, which a plain dictionary does not have.
  const tree = lib.PDFPageTree.withContext(context);
  const treeRef = context.register(tree);
  for (const ref of ordered) {
    const leaf = context.lookup(ref);
    if (typeof leaf.setParent === 'function') leaf.setParent(treeRef);
    else leaf.set(lib.PDFName.of('Parent'), treeRef);
    tree.pushLeafNode(ref);
  }
  const rootRef = context.trailerInfo.Root;
  const root = rootRef ? context.lookup(rootRef) : null;
  if (root instanceof lib.PDFDict) {
    root.set(lib.PDFName.of('Pages'), treeRef);
    doc.catalog = root;
  } else {
    const catalog = lib.PDFCatalog.withContextAndPages(context, treeRef);
    context.trailerInfo.Root = context.register(catalog);
    doc.catalog = catalog;
  }
  doc.pageMap = new Map();
  doc.pageCache.invalidate();
  notes.push(`rebuilt the list of pages from the ${ordered.length} pages still in the file`);
}

/**
 * One rebuild of one candidate byte sequence.
 * @returns {Promise<null | { bytes: Uint8Array, pages: number, lostPages: number[], notes: string[] }>}
 */
async function rebuild(candidate, extraNotes, deps) {
  const structure = repairStructure(candidate);
  if (!structure) return null;
  const notes = [...extraNotes, ...structure.notes];
  let doc;
  try {
    doc = await deps.lib.PDFDocument.load(structure.bytes, { throwOnInvalidObject: false, updateMetadata: false });
    rebuildPageTree(doc, deps.lib, notes);
    if (doc.getPageCount() === 0) return null;
  } catch {
    return null;
  }
  const badContent = pagesWithBadContent(doc, deps.lib, damagedFlateStreams(doc, deps.lib));
  if (sanitizeReferences(doc, deps.lib) > 0) notes.push('cleared links to parts of the file that no longer exist');

  let output;
  try {
    output = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  } catch {
    return null;
  }
  const after = await strictOpen(output, deps);
  if (!after.ok) return null;
  if (!notes.some((n) => /list of pages/.test(n))) notes.push("rebuilt the file's internal index so every reader can find its pages");
  const failing = await pagesThatFailToDraw(output, deps);
  const lostPages = [...new Set([...badContent, ...failing])].sort((a, b) => a - b);
  return { bytes: output, pages: after.pages, lostPages, notes };
}

/**
 * Inspect and, if needed, repair one PDF.
 *
 * @param {Uint8Array} input
 * @param {{ lib: object, pdfjs: object }} deps pdf-lib module and pdf.js
 * @returns {Promise<{
 *   status: string, bytes: Uint8Array|null, pages: number|null, claimedPages: number|null,
 *   lostPages: number[], notes: string[], otherType?: string|null }>}
 */
export async function repairPdf(input, deps) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  // Very large files are checked by the strict readers alone; decoding the
  // whole file as text would cost more memory than the check is worth.
  const wholeText = bytes.length <= TEXT_CHECK_LIMIT;
  const text = latin1(bytes.subarray(0, wholeText ? bytes.length : TEXT_CHECK_LIMIT));
  const claimedPages = claimedPageCount(text);
  const base = { claimedPages, lostPages: [], notes: [] };

  if (!text.includes('%PDF-') && !/\d+\s+\d+\s+obj\b/.test(text.slice(0, 1 << 20))) {
    return { ...base, status: REPAIR_STATUS.NOT_PDF, bytes: null, pages: null, otherType: sniffOtherType(bytes) };
  }

  const before = await strictOpen(bytes, deps);
  if (before.pdfjsError?.name === 'PasswordException' || /\/Encrypt\s+\d+\s+\d+\s+R/.test(text)) {
    // A tolerant rewrite of an encrypted file writes new objects in plain text
    // next to encrypted ones and produces a broken file, so never attempt it.
    return { ...base, status: REPAIR_STATUS.ENCRYPTED, bytes: null, pages: null };
  }
  if (before.ok && (!wholeText || structuralProblems(text).length === 0)) {
    let streamsIntact = true;
    try {
      const doc = await deps.lib.PDFDocument.load(bytes.slice(), { updateMetadata: false });
      streamsIntact = damagedFlateStreams(doc, deps.lib).size === 0;
    } catch {
      streamsIntact = false;
    }
    if (streamsIntact) return { ...base, status: REPAIR_STATUS.HEALTHY, bytes, pages: before.pages };
  }

  const attempts = [];
  const direct = await rebuild(bytes, [], deps);
  if (direct) attempts.push(direct);
  if (wholeText && looksCrlfMangled(text)) {
    const unmangled = await rebuild(toBytes(text.replace(/\r\n/g, '\n')), ['undid line-ending changes made by a text-mode file transfer'], deps);
    if (unmangled) attempts.push(unmangled);
  }
  if (!attempts.length) {
    const structure = repairStructure(bytes);
    if (!structure) return { ...base, status: REPAIR_STATUS.NOT_PDF, bytes: null, pages: null, otherType: sniffOtherType(bytes) };
    return { ...base, status: REPAIR_STATUS.UNRECOVERABLE, bytes: null, pages: null, notes: structure.notes };
  }

  // More pages first, then fewer pages with lost content.
  attempts.sort((a, b) => (b.pages - b.lostPages.length) - (a.pages - a.lostPages.length) || a.lostPages.length - b.lostPages.length);
  const best = attempts[0];
  const missingPages = claimedPages && claimedPages > best.pages ? claimedPages - best.pages : 0;
  const status = best.lostPages.length || missingPages ? REPAIR_STATUS.PARTIAL : REPAIR_STATUS.REPAIRED;
  return { ...base, status, bytes: best.bytes, pages: best.pages, lostPages: best.lostPages, notes: best.notes };
}

/** Internal steps, exposed for scripts/repair-verify.mjs and debugging. */
export const _internals = { repairStructure, rebuildPageTree, sanitizeReferences, pagesWithBadContent, damagedFlateStreams, strictOpen };

/** One sentence a person can act on, for each result. */
export function describeRepair(result) {
  const { status, pages, claimedPages, lostPages = [], otherType } = result;
  const pageWord = (n) => `${n} page${n === 1 ? '' : 's'}`;
  switch (status) {
    case REPAIR_STATUS.HEALTHY:
      return `No damage found in the file's structure. It opens cleanly with all ${pageWord(pages)}, so there is nothing to repair.`;
    case REPAIR_STATUS.REPAIRED:
      return `Repaired. All ${pageWord(pages)} are back.`;
    case REPAIR_STATUS.PARTIAL: {
      const parts = [`Partly recovered: ${pageWord(pages)}${claimedPages && claimedPages > pages ? ` of the ${claimedPages} the file had` : ''}.`];
      if (lostPages.length) {
        const list = lostPages.length > 8 ? `${lostPages.slice(0, 8).join(', ')} and ${lostPages.length - 8} more` : lostPages.join(', ');
        parts.push(`The content of ${lostPages.length === 1 ? 'page' : 'pages'} ${list} is damaged or missing from the file, so ${lostPages.length === 1 ? 'it may show' : 'they may show'} blank.`);
      }
      return parts.join(' ');
    }
    case REPAIR_STATUS.ENCRYPTED:
      return 'This PDF is password-protected. Remove the password first with Remove PDF Password, then repair it.';
    case REPAIR_STATUS.NOT_PDF:
      return otherType
        ? `This is not a PDF. It looks like ${otherType} that was named .pdf.`
        : 'This is not a PDF, and no PDF content could be found in it.';
    default:
      return 'This file is too damaged to rebuild in the browser, so nothing was saved. Your original is unchanged.';
  }
}
