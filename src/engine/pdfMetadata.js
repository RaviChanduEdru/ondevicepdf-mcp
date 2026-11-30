// PDF metadata: read, sync and strip — across BOTH places a PDF stores it.
//
// Why this module exists
// ----------------------
// A PDF carries document metadata in two independent locations:
//
//   1. the Info dictionary  (trailer /Info — Title, Author, Subject, Keywords…)
//   2. an XMP packet        (catalog /Metadata — an RDF/XML stream)
//
// pdf-lib's setTitle/setAuthor/... only ever touch (1). It has no XMP support
// at all. So a tool that edits or clears metadata with pdf-lib alone leaves the
// original values sitting in the XMP packet, where every viewer's Properties
// panel, Spotlight/Windows indexers and most scrapers can still read them.
//
// The non-obvious part: dropping the catalog's /Metadata *reference* is not
// enough. pdf-lib does not garbage-collect the now-orphaned stream object, so
// the XMP bytes are still written into the output file. The object itself has
// to be deleted from the context too — see removeXmpMetadata().

import { loadPdfLib } from './pdfLibLazy.js';

// XMP packets are required to open with U+FEFF (PDF 32000-1 §14.3.2).
const XMP_BOM = String.fromCharCode(0xfeff);

const XMP_NS = {
  x: 'adobe:ns:meta/',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  dc: 'http://purl.org/dc/elements/1.1/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  pdf: 'http://ns.adobe.com/pdf/1.3/',
};

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Strip characters XML 1.0 forbids, which would make the packet unparseable.
 *
 * Done by codepoint rather than a regex on purpose: a character class of raw
 * control bytes is invisible in source and easily mangled by tooling.
 */
function sanitize(value) {
  let out = '';
  const str = String(value ?? '');
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    const allowed = code === 0x09 || code === 0x0a || code === 0x0d || code >= 0x20;
    if (allowed) out += str[i];
  }
  return out;
}

function xmpDate(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Locate the catalog's /Metadata ref, if the document has an XMP packet. */
function getXmpRef(pdfDoc, PDFName) {
  try {
    return pdfDoc.catalog.get(PDFName.of('Metadata')) || null;
  } catch {
    return null;
  }
}

export async function hasXmpMetadata(pdfDoc) {
  const { PDFName } = await loadPdfLib();
  return Boolean(getXmpRef(pdfDoc, PDFName));
}

/**
 * Delete the XMP packet AND the stream object it points at.
 *
 * Deleting only the catalog entry leaves an orphaned object that pdf-lib still
 * serializes, so the old metadata ships in the output anyway. Both steps are
 * required for the data to actually be gone.
 *
 * @returns {boolean} whether a packet was present and removed
 */
export async function removeXmpMetadata(pdfDoc) {
  const { PDFName } = await loadPdfLib();
  const ref = getXmpRef(pdfDoc, PDFName);
  if (!ref) return false;

  pdfDoc.catalog.delete(PDFName.of('Metadata'));

  // The orphan GC step. Without this the XMP bytes survive into the output.
  try {
    if (typeof ref.objectNumber === 'number') pdfDoc.context.delete(ref);
  } catch {
    /* already unreachable — the catalog entry is gone either way */
  }
  return true;
}

function buildXmpPacket({ title, author, subject, keywords, producer, creator }) {
  const now = xmpDate();
  const parts = [];

  if (title) {
    parts.push(
      `      <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(title)}</rdf:li></rdf:Alt></dc:title>`,
    );
  }
  if (author) {
    // dc:creator is an ordered list; one entry per author.
    const authors = String(author)
      .split(/\s*[;,]\s*/)
      .filter(Boolean)
      .map((a) => `<rdf:li>${escapeXml(a)}</rdf:li>`)
      .join('');
    parts.push(`      <dc:creator><rdf:Seq>${authors}</rdf:Seq></dc:creator>`);
  }
  if (subject) {
    parts.push(
      `      <dc:description><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(subject)}</rdf:li></rdf:Alt></dc:description>`,
    );
  }
  if (keywords) {
    parts.push(`      <pdf:Keywords>${escapeXml(keywords)}</pdf:Keywords>`);
    const list = String(keywords)
      .split(/\s*,\s*/)
      .filter(Boolean)
      .map((k) => `<rdf:li>${escapeXml(k)}</rdf:li>`)
      .join('');
    if (list) parts.push(`      <dc:subject><rdf:Bag>${list}</rdf:Bag></dc:subject>`);
  }
  if (producer) parts.push(`      <pdf:Producer>${escapeXml(producer)}</pdf:Producer>`);
  if (creator) parts.push(`      <xmp:CreatorTool>${escapeXml(creator)}</xmp:CreatorTool>`);

  parts.push(`      <xmp:ModifyDate>${now}</xmp:ModifyDate>`);
  parts.push(`      <xmp:MetadataDate>${now}</xmp:MetadataDate>`);

  return `<?xpacket begin="${XMP_BOM}" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="${XMP_NS.x}">
  <rdf:RDF xmlns:rdf="${XMP_NS.rdf}">
    <rdf:Description rdf:about=""
        xmlns:dc="${XMP_NS.dc}"
        xmlns:xmp="${XMP_NS.xmp}"
        xmlns:pdf="${XMP_NS.pdf}">
${parts.join('\n')}
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
}

/**
 * Write a fresh XMP packet reflecting `fields`, replacing any existing one.
 *
 * The stream is left uncompressed and unfiltered on purpose: PDF 32000-1 §14.3.2
 * expects the document-level metadata stream to be readable by consumers that
 * do not parse the full file.
 */
export async function writeXmpMetadata(pdfDoc, fields) {
  const { PDFName } = await loadPdfLib();

  // Replace, don't append — this also deletes the previous stream object.
  await removeXmpMetadata(pdfDoc);

  const packet = buildXmpPacket({
    title: sanitize(fields.title),
    author: sanitize(fields.author),
    subject: sanitize(fields.subject),
    keywords: sanitize(fields.keywords),
    producer: sanitize(fields.producer),
    creator: sanitize(fields.creator),
  });

  // The packet MUST be handed over as UTF-8 bytes, not as a string. pdf-lib
  // encodes a string stream one byte per character, so every codepoint above
  // U+00FF is truncated: the required U+FEFF byte-order mark at the head of the
  // packet came out as a bare 0xFF, which is not valid UTF-8, and strict
  // readers (Adobe, Exempi/pikepdf) then discard the WHOLE packet as unparsable
  // - the metadata looked written and was invisible to everything that reads
  // XMP. Any non-ASCII title or author was mangled the same way.
  const bytes = new TextEncoder().encode(packet);
  const stream = pdfDoc.context.stream(bytes, {
    Type: PDFName.of('Metadata'),
    Subtype: PDFName.of('XML'),
  });
  pdfDoc.catalog.set(PDFName.of('Metadata'), pdfDoc.context.register(stream));
}

// ---------------------------------------------------------------------------
// Full inventory and strip
//
// "Remove metadata" means more than the Info dictionary. Personal data hides in
// at least five other places, and tools that clear only /Info leave every one of
// them behind:
//
//   - the XMP packet (handled above)
//   - annotation authors: each annotation's /T field, "by convention the
//     annotation author" — a reviewer's name survives on every sticky note
//   - annotation body text (/Contents), i.e. the comments themselves
//   - embedded file attachments (catalog /Names /EmbeddedFiles)
//   - document-level JavaScript, which lives in THREE separate places:
//     /Names /JavaScript, /OpenAction, and the catalog's /AA
// ---------------------------------------------------------------------------

/** Best-effort text out of a PDFString / PDFHexString, without throwing. */
function readText(obj) {
  if (!obj) return '';
  try {
    if (typeof obj.decodeText === 'function') return obj.decodeText();
    if (typeof obj.asString === 'function') return obj.asString();
    return String(obj);
  } catch {
    return '';
  }
}

function eachAnnotation(pdfDoc, PDFName, PDFArray, visit) {
  let pages = [];
  try {
    pages = pdfDoc.getPages();
  } catch {
    return;
  }
  pages.forEach((page, pageIndex) => {
    let annots = null;
    try {
      annots = page.node.lookup(PDFName.of('Annots'), PDFArray);
    } catch {
      annots = null;
    }
    if (!annots) return;
    for (let i = 0; i < annots.size(); i += 1) {
      let dict = null;
      try {
        dict = annots.lookup(i);
      } catch {
        dict = null;
      }
      if (dict && typeof dict.get === 'function') visit(dict, pageIndex);
    }
  });
}

/**
 * Report what identifying data this document actually carries, and where.
 *
 * This is the part no competing tool surfaces: users are told "metadata
 * removed" with no way to see what was found or whether anything was missed.
 *
 * @returns {Promise<{info:object, xmp:{present:boolean, bytes:number},
 *   annotationAuthors:string[], annotationComments:number,
 *   attachments:number, hasJavaScript:boolean, total:number}>}
 */
export async function inspectMetadata(pdfDoc) {
  const { PDFName, PDFArray } = await loadPdfLib();

  const info = {};
  const getters = {
    title: 'getTitle',
    author: 'getAuthor',
    subject: 'getSubject',
    keywords: 'getKeywords',
    producer: 'getProducer',
    creator: 'getCreator',
  };
  for (const [field, method] of Object.entries(getters)) {
    try {
      const value = pdfDoc[method]?.();
      if (value) info[field] = String(value);
    } catch {
      /* absent or unreadable */
    }
  }
  for (const [field, method] of [['creationDate', 'getCreationDate'], ['modificationDate', 'getModificationDate']]) {
    try {
      const value = pdfDoc[method]?.();
      if (value) info[field] = value.toISOString?.() || String(value);
    } catch {
      /* absent */
    }
  }

  // XMP
  let xmpBytes = 0;
  const xmpRef = getXmpRef(pdfDoc, PDFName);
  if (xmpRef) {
    try {
      const stream = pdfDoc.context.lookup(xmpRef);
      xmpBytes = stream?.contents?.length || stream?.getContents?.()?.length || 0;
    } catch {
      xmpBytes = 0;
    }
  }

  // Annotations
  const authors = new Set();
  let comments = 0;
  eachAnnotation(pdfDoc, PDFName, PDFArray, (dict) => {
    const author = readText(dict.get(PDFName.of('T')));
    if (author) authors.add(author);
    if (readText(dict.get(PDFName.of('Contents')))) comments += 1;
  });

  // Attachments and document JavaScript
  let attachments = 0;
  let hasJavaScript = false;
  try {
    const names = pdfDoc.catalog.lookup(PDFName.of('Names'));
    const embedded = names?.lookup?.(PDFName.of('EmbeddedFiles'));
    const list = embedded?.lookup?.(PDFName.of('Names'), PDFArray);
    if (list) attachments = Math.floor(list.size() / 2); // [name, ref] pairs
    if (names?.get?.(PDFName.of('JavaScript'))) hasJavaScript = true;
  } catch {
    /* absent */
  }
  try {
    if (pdfDoc.catalog.get(PDFName.of('OpenAction'))) hasJavaScript = true;
    if (pdfDoc.catalog.get(PDFName.of('AA'))) hasJavaScript = true;
  } catch {
    /* absent */
  }

  const total =
    Object.keys(info).length +
    (xmpRef ? 1 : 0) +
    authors.size +
    (comments > 0 ? 1 : 0) +
    (attachments > 0 ? 1 : 0) +
    (hasJavaScript ? 1 : 0);

  return {
    info,
    xmp: { present: Boolean(xmpRef), bytes: xmpBytes },
    annotationAuthors: [...authors],
    annotationComments: comments,
    attachments,
    hasJavaScript,
    total,
  };
}

/**
 * Remove identifying metadata from every place a PDF stores it.
 *
 * Annotations are anonymised rather than deleted by default: removing them would
 * silently discard highlights and notes the user may still want. `/T` (author)
 * always goes; `/Contents` (the comment text) only when asked, because that is
 * content rather than metadata.
 *
 * @param {import('pdf-lib').PDFDocument} pdfDoc
 * @param {{removeComments?:boolean, removeAttachments?:boolean,
 *          removeJavaScript?:boolean}} [options]
 */
export async function stripAllMetadata(pdfDoc, options = {}) {
  const { removeComments = false, removeAttachments = true, removeJavaScript = true } = options;
  const { PDFName, PDFArray } = await loadPdfLib();

  // 1. Info dictionary. Setting empty strings is not enough — the keys must go,
  //    or readers still display an (empty) Author field where a name used to be.
  for (const setter of ['setTitle', 'setAuthor', 'setSubject', 'setProducer', 'setCreator']) {
    try {
      pdfDoc[setter]?.('');
    } catch {
      /* not settable on this document */
    }
  }
  try {
    pdfDoc.setKeywords([]);
  } catch {
    /* ignore */
  }
  try {
    const infoRef = pdfDoc.context.trailerInfo?.Info;
    const infoDict = infoRef ? pdfDoc.context.lookup(infoRef) : null;
    if (infoDict && typeof infoDict.delete === 'function') {
      for (const key of ['Title', 'Author', 'Subject', 'Keywords', 'Producer', 'Creator', 'CreationDate', 'ModDate']) {
        infoDict.delete(PDFName.of(key));
      }
    }
  } catch {
    /* no Info dictionary */
  }

  // 2. XMP packet, including the orphaned stream object.
  await removeXmpMetadata(pdfDoc);

  // 3. Annotation authors (and optionally the comment text).
  eachAnnotation(pdfDoc, PDFName, PDFArray, (dict) => {
    try {
      dict.delete(PDFName.of('T'));
      dict.delete(PDFName.of('M')); // modification timestamp
      dict.delete(PDFName.of('NM')); // annotation name, often identifying
      if (removeComments) dict.delete(PDFName.of('Contents'));
      const popup = dict.get(PDFName.of('Popup'));
      if (popup) {
        const popupDict = pdfDoc.context.lookup(popup);
        popupDict?.delete?.(PDFName.of('T'));
      }
    } catch {
      /* annotation not editable */
    }
  });

  // 4. Attachments and document-level JavaScript.
  try {
    const names = pdfDoc.catalog.lookup(PDFName.of('Names'));
    if (names && typeof names.delete === 'function') {
      if (removeAttachments) names.delete(PDFName.of('EmbeddedFiles'));
      if (removeJavaScript) names.delete(PDFName.of('JavaScript'));
    }
  } catch {
    /* absent */
  }
  if (removeJavaScript) {
    try {
      pdfDoc.catalog.delete(PDFName.of('OpenAction'));
      pdfDoc.catalog.delete(PDFName.of('AA'));
    } catch {
      /* absent */
    }
  }
}

/**
 * Keep the XMP packet consistent with the Info-dictionary values just written.
 *
 * Default is sync-if-present: a document that never had XMP does not get one
 * (least surprise, smallest diff), but a document that does have one never
 * keeps stale values. Pass `{ force: true }` to always emit a packet.
 *
 * @returns {'updated'|'created'|'skipped'}
 */
export async function syncXmpWithInfo(pdfDoc, fields, { force = false } = {}) {
  const present = await hasXmpMetadata(pdfDoc);
  if (!present && !force) return 'skipped';
  await writeXmpMetadata(pdfDoc, fields);
  return present ? 'updated' : 'created';
}
