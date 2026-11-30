/**
 * PDF Encryption Utility
 *
 * Primary path: qpdf (WebAssembly, bundled locally in /public/qpdf) applying
 * real AES-256 encryption with enforced permission flags (print/copy/modify).
 * Handles already-encrypted sources in the same pass via --password=<existing>.
 *
 * Fallback path: @pdfsmaller/pdf-encrypt-lite (RC4-128, no permissions) — only
 * used if the qpdf engine cannot start at all. When qpdf starts but fails on
 * the file (out of memory, damaged PDF), the error is reported instead: quietly
 * handing back weaker encryption for a file qpdf could not process would be a
 * downgrade the user never agreed to. The returned `method` field tells the
 * caller which one was applied so the UI never overstates the protection.
 */

import { PDFDocument, loadPdfLib } from './pdfLibLazy.js';
import { runQpdfOne, describeQpdfFailure } from './qpdfUnlock.js';

const MIN_OPEN_PASSWORD_LENGTH = 8;
const MIN_OWNER_PASSWORD_LENGTH = 12;

function generateOwnerPassword() {
  const bytes = new Uint8Array(24);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Encrypts a PDF with user and owner passwords plus permission flags.
 *
 * @param {Uint8Array|ArrayBuffer} pdfBytes - The PDF file bytes to encrypt
 * @param {Object} options
 * @param {string} options.userPassword - Password required to open the PDF
 * @param {string} options.ownerPassword - Master password (random one generated if empty)
 * @param {string} options.existingPassword - Password of the source PDF if it is already encrypted
 * @param {Object} options.permissions
 * @param {boolean|string} options.permissions.printing - truthy allows full-resolution printing
 * @param {boolean} options.permissions.copying - allow copying/extracting text
 * @param {boolean} options.permissions.modifying - allow modifying the document
 * @param {Function} [options.runQpdf] - replaces the browser worker (Node checks)
 *
 * @returns {Promise<{ bytes: Uint8Array, method: 'aes-256'|'rc4-128', generatedOwnerPassword: string|null }>}
 */
export async function encryptPDF(pdfBytes, options = {}) {
  const {
    userPassword = '',
    ownerPassword = '',
    existingPassword = '',
    permissions = {},
    runQpdf,
  } = options;

  if (!pdfBytes || pdfBytes.byteLength === 0) {
    throw new Error('PDF file is empty or invalid.');
  }

  const normalizedUserPassword = String(userPassword || '');
  if (normalizedUserPassword.length < MIN_OPEN_PASSWORD_LENGTH) {
    throw new Error(`Open password must be at least ${MIN_OPEN_PASSWORD_LENGTH} characters.`);
  }

  const normalizedOwnerPassword = String(ownerPassword || '').trim();
  const generatedOwnerPassword = normalizedOwnerPassword ? null : generateOwnerPassword();
  const effectiveOwnerPassword = normalizedOwnerPassword || generatedOwnerPassword;
  if (effectiveOwnerPassword.length < MIN_OWNER_PASSWORD_LENGTH) {
    throw new Error(`Owner password must be at least ${MIN_OWNER_PASSWORD_LENGTH} characters.`);
  }

  const input = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);

  // Primary: qpdf AES-256 with enforced permissions.
  let qpdfError;
  try {
    const args = [];
    if (existingPassword) {
      args.push(`--password=${existingPassword}`);
    }
    args.push(
      '--encrypt', normalizedUserPassword, effectiveOwnerPassword, '256',
      `--print=${permissions.printing ? 'full' : 'none'}`,
      `--modify=${permissions.modifying ? 'all' : 'none'}`,
      `--extract=${permissions.copying ? 'y' : 'n'}`,
      '--',
      'input.pdf', 'output.pdf',
    );
    const bytes = runQpdf ? await runQpdf(new Uint8Array(input), args) : await runQpdfOne({ input, args });
    if (!bytes || bytes.length === 0) {
      throw new Error('qpdf produced an empty output.');
    }
    return { bytes, method: 'aes-256', generatedOwnerPassword };
  } catch (err) {
    qpdfError = err;
    const msg = (err?.message || '').toLowerCase();
    // A wrong existing password is a user error, not a runtime failure — surface it.
    if (existingPassword && (err?.code === 'QPDF_INVALID_PASSWORD' || msg.includes('password') || msg.includes('invalid'))) {
      throw new Error('Could not open the source PDF with the existing password you entered.');
    }
    // qpdf ran but could not process this file: report it rather than
    // downgrading to RC4-128.
    if (err?.code && err.code !== 'QPDF_INIT_FAILED') {
      throw new Error(describeQpdfFailure(err) || 'This PDF could not be encrypted. It may be damaged. Try re-saving it from another app first.');
    }
    console.error('qpdf AES-256 encryption could not start, falling back to RC4-128:', err);
  }

  // Fallback: RC4-128 via pdf-encrypt-lite (no permission enforcement, cannot
  // read encrypted sources).
  if (existingPassword) {
    throw new Error(
      `Re-protecting an already-encrypted PDF is unavailable right now: ${qpdfError?.message || 'encryption engine failed to load'}`,
    );
  }
  try {
    await PDFDocument.load(input); // validate the PDF is readable before encrypting
  } catch (err) {
    throw new Error(`Failed to load PDF: ${err.message}`);
  }
  try {
    const { encryptPDF: encryptPDFLite } = await import('@pdfsmaller/pdf-encrypt-lite');
    const bytes = await encryptPDFLite(input, normalizedUserPassword, effectiveOwnerPassword);
    return { bytes, method: 'rc4-128', generatedOwnerPassword };
  } catch (encryptErr) {
    console.error('Encryption error details:', encryptErr);
    throw new Error(`PDF encryption failed: ${encryptErr.message || 'Unknown encryption error'}`);
  }
}

/**
 * Check if PDF encryption is available
 * @returns {Promise<{ available: boolean, message: string }>}
 */
export async function checkEncryptionAvailability() {
  return {
    available: true,
    message: 'Encryption is available (AES-256 via qpdf, RC4-128 fallback)',
  };
}

/**
 * Does this PDF still carry an /Encrypt dictionary?
 *
 * This is the only sound way to verify that an unlock actually worked. The
 * intuitive check — "can the output be opened without a password?" — is wrong
 * for the most common restricted-PDF shape: a file with an OWNER password but
 * an empty USER password opens with no password both BEFORE and AFTER
 * processing, so that test passes even when nothing was decrypted, and the tool
 * reports success while handing back a still-restricted file.
 *
 * Two independent detectors, because either alone has a blind spot:
 *   1. pdf-lib refuses to load an encrypted document unless told to ignore it,
 *      which is a precise signal — but it also throws on unrelated parse errors.
 *   2. a raw byte scan for an /Encrypt entry in the trailer, which still works
 *      when the parser bails out entirely.
 *
 * Fails closed: if neither detector can reach a confident verdict, the file is
 * reported as still encrypted so callers do not claim a success they cannot
 * demonstrate.
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<boolean>}
 */
export async function isPdfStillEncrypted(bytes) {
  const { PDFDocument, EncryptedPDFError } = await loadPdfLib();

  try {
    // No ignoreEncryption: an encrypted document must throw here.
    await PDFDocument.load(bytes.slice(0));
    return false; // parsed cleanly as an unencrypted document
  } catch (err) {
    const isEncryptedError =
      (EncryptedPDFError && err instanceof EncryptedPDFError) ||
      /encrypt/i.test(err?.message || '');
    if (isEncryptedError) return true;
    // Some other parse failure — fall through to the byte scan.
  }

  return scanForEncryptDict(bytes);
}

/**
 * Byte-level backstop: look for an /Encrypt entry in a trailer dictionary.
 *
 * Deliberately narrow — it matches /Encrypt only where an indirect reference
 * follows, so the literal text "/Encrypt" inside a content stream cannot trip
 * it. (A page that draws the string "/Encrypt 9 0 R" is a real false-positive
 * risk otherwise, and is covered by the verification harness.)
 *
 * Returning `true` here means "still encrypted, or cannot be shown otherwise".
 * Input that is not even a PDF yields `true` rather than `false`: the caller
 * uses this to decide whether it may claim a successful unlock, and unverifiable
 * output must never be reported as success.
 */
function scanForEncryptDict(bytes) {
  let text;
  try {
    text = new TextDecoder('latin1').decode(bytes);
  } catch {
    return true; // cannot inspect it, so cannot vouch for it
  }

  // e.g. "/Encrypt 12 0 R"
  if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(text)) return true;

  // No /Encrypt found — but that is only meaningful if this is actually a PDF.
  // pdf-lib already failed to parse it by the time we get here, so without a
  // header there is nothing to base a clean verdict on.
  const looksLikePdf = text.lastIndexOf('%PDF-', 1024) !== -1;
  return !looksLikePdf;
}

export default { encryptPDF, checkEncryptionAvailability, isPdfStillEncrypted };
