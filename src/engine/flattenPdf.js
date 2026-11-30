// Flatten a PDF: bake form fields and annotations into the page content so the
// result can no longer be edited, while keeping text selectable and vectors
// sharp.
//
// Why qpdf and not the alternatives
// --------------------------------
// pdf-lib's `form.flatten()` only handles AcroForm FIELDS. Annotations —
// sticky notes, highlights, stamps, freehand ink — are left fully intact and
// still editable, which is half the job missing. It also throws on radio groups
// and on text outside WinAnsi.
//
// pdf.js `saveDocument()` does not flatten at all. It writes an incremental
// update that fills in field VALUES while leaving the widgets interactive, and
// because it appends rather than rewrites, every previous value stays
// recoverable in the earlier revision. It is a form filler wearing a flattener's
// clothes.
//
// qpdf does the real thing, and it is already in this bundle for the password
// tools (public/qpdf, ~1.4MB), so this costs no extra download.
//
// The ordering matters: qpdf REFUSES to flatten annotations whose appearance
// streams look inconsistent with their field values — the common case for a form
// filled in by software that did not regenerate appearances. `--generate-appearances`
// rebuilds them first, so the two flags must be used together or filled forms
// silently come out unflattened.
//
// Verified behaviour: an annotation carrying an appearance stream (/AP) is baked
// into the page and removed. One with no /AP is left in place, because there is
// no rendering to bake — a bare /Text note with no appearance is the usual case.
// That is why the tool reports before/after counts instead of asserting success:
// "1 comment → 1 comment" is an honest outcome, not a failure.

import { runQpdfOne } from './qpdfUnlock.js';
import { loadPdfLib } from './pdfLibLazy.js';
import { readEncryptionInfo } from './pdfLock.js';

/** qpdf through the browser worker unless a runner is injected (Node checks). */
function qpdf(runQpdf, input, args) {
  return runQpdf ? runQpdf(new Uint8Array(input), args) : runQpdfOne({ input, args });
}

/**
 * Owner password for the edit restriction. Random per file and never shown or
 * stored: nobody needs it, because the user keeps their original PDF.
 */
function randomOwnerPassword() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Flatten form fields and annotations into the page content.
 *
 * @param {Uint8Array} pdfBytes
 * @param {{password?: string, runQpdf?: Function}} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function flattenPdfWithQpdf(pdfBytes, options = {}) {
  const { password = '', runQpdf } = options;
  return qpdf(runQpdf, pdfBytes, [
    `--password=${password}`,
    // Rebuild appearance streams first, or qpdf declines to flatten fields
    // whose appearances are out of date with their values.
    '--generate-appearances',
    '--flatten-annotations=all',
    '--',
    'input.pdf',
    'output.pdf',
  ]);
}

/**
 * Block editing while leaving the file open to everyone.
 *
 * AES-256 with an EMPTY open password: any reader opens it, printing and
 * copying stay allowed, and editing, annotating and form filling are blocked by
 * the permission flags. PDF readers enforce those flags voluntarily, so this
 * deters edits rather than preventing them; a password-required file is what
 * Password Protect PDF is for.
 *
 * @param {Uint8Array} pdfBytes an unencrypted PDF
 * @param {{runQpdf?: Function}} [options]
 */
export async function restrictEditing(pdfBytes, { runQpdf } = {}) {
  return qpdf(runQpdf, pdfBytes, [
    '--encrypt', '', randomOwnerPassword(), '256',
    '--print=full', '--extract=y', '--modify=none',
    '--', 'input.pdf', 'output.pdf',
  ]);
}

/**
 * Count what is still interactive in a document.
 *
 * Used to report before/after rather than asserting success, and to detect the
 * case where qpdf returned a file unchanged.
 *
 * @returns {Promise<{fields:number, annotations:number, widgets:number}>}
 */
export async function countInteractive(pdfBytes) {
  const { PDFDocument, PDFName, PDFArray } = await loadPdfLib();

  let doc;
  try {
    doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
  } catch {
    return { fields: 0, annotations: 0, widgets: 0 };
  }

  let fields = 0;
  try {
    fields = doc.getForm().getFields().length;
  } catch {
    fields = 0;
  }

  let annotations = 0;
  let widgets = 0;
  try {
    for (const page of doc.getPages()) {
      let annots = null;
      try {
        annots = page.node.lookup(PDFName.of('Annots'), PDFArray);
      } catch {
        annots = null;
      }
      if (!annots) continue;
      for (let i = 0; i < annots.size(); i += 1) {
        let dict = null;
        try {
          dict = annots.lookup(i);
        } catch {
          dict = null;
        }
        if (!dict || typeof dict.get !== 'function') continue;
        annotations += 1;
        const subtype = dict.get(PDFName.of('Subtype'));
        if (String(subtype) === '/Widget') widgets += 1;
      }
    }
  } catch {
    /* unreadable page tree */
  }

  return { fields, annotations, widgets };
}

/**
 * Flatten and report what changed.
 *
 * Rather than claiming success, this returns the interactive-element counts from
 * before and after so the caller can show the user what actually happened — and
 * detect a no-op, which is the failure mode users hit with tools that report
 * success regardless.
 *
 * With `blockEditing`, flattening and the restriction are two qpdf passes on
 * purpose. The "after" count must be read from the unencrypted flattened file:
 * pdf-lib cannot decrypt, so counting on the encrypted output would read zero
 * fields whether or not flattening worked, and report success regardless. The
 * restriction is then confirmed from the output's own encryption dictionary,
 * and nothing is returned if editing is not actually blocked.
 *
 * @param {Uint8Array} pdfBytes
 * @param {{password?: string, blockEditing?: boolean, runQpdf?: Function}} [options]
 * @returns {Promise<{bytes:Uint8Array, before:object, after:object, changed:boolean, editingBlocked:boolean}>}
 */
export async function flattenAndReport(pdfBytes, options = {}) {
  const { blockEditing = false, ...rest } = options;
  const before = await countInteractive(pdfBytes);
  const flattened = await flattenPdfWithQpdf(pdfBytes, rest);
  const after = await countInteractive(flattened);
  const changed =
    after.fields < before.fields ||
    after.widgets < before.widgets ||
    after.annotations < before.annotations;

  if (!blockEditing) {
    return { bytes: flattened, before, after, changed, editingBlocked: false };
  }
  const bytes = await restrictEditing(flattened, rest);
  const editingBlocked = readEncryptionInfo(bytes)?.permissions?.modify === false;
  if (!editingBlocked) {
    throw new Error('Editing could not be blocked for this PDF, so nothing was saved. Try again without the option.');
  }
  return { bytes, before, after, changed, editingBlocked };
}
