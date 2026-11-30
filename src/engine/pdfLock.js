/**
 * Inspect and remove PDF protection.
 *
 * A "locked" PDF is one of two very different things, and users are told which
 * one they have before being asked for anything:
 * - Needs a password to open (a user password). Removing it requires that
 *   password.
 * - Opens freely but blocks printing, copying or editing (an owner password
 *   with an empty user password). No password is needed to lift this, so the
 *   tool never asks for one.
 *
 * How an unlock is done and proven:
 * 1. pdf.js checks the password first. It reports "no password given" and
 *   "incorrect password" as distinct, catchable results, while qpdf only exits
 *   with a status and a line of text. Checking first means qpdf only ever runs
 *   with a password that works.
 * 2. qpdf --decrypt writes the unlocked copy. pdf-lib cannot decrypt and pdf.js
 *   saveDocument keeps /Encrypt, so qpdf is the only step that removes it.
 * 3. The output must carry no /Encrypt dictionary (isPdfStillEncrypted, which
 *   fails closed) and must open without a password with the same page count.
 *   Only then is it reported as unlocked.
 *
 * Dependencies are injected so Node checks drive this exact code: pdf.js,
 * a qpdf runner, and the encryption detector.
 */

export const LOCK_STATE = {
  NONE: 'none',
  RESTRICTIONS: 'restrictions',
  PASSWORD: 'password',
  UNREADABLE: 'unreadable',
};

export class UnlockError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'UnlockError';
    this.code = code;
  }
}

/**
 * Read the /Encrypt dictionary straight from the file bytes. The PDF spec keeps
 * the encryption dictionary out of object streams, so it is always plain text,
 * which also covers the RC4 files pdf-lib fails to parse. Informational only:
 * the lock state itself comes from pdf.js.
 *
 * @returns {null | { method: string, revision: number, bits: number, permissions: { print: boolean, copy: boolean, modify: boolean } | null }}
 */
export function readEncryptionInfo(bytes) {
  let text;
  try {
    text = new TextDecoder('latin1').decode(bytes);
  } catch {
    return null;
  }
  const refs = [...text.matchAll(/\/Encrypt\s+(\d+)\s+(\d+)\s+R/g)];
  if (!refs.length) return null;
  const [, num, gen] = refs[refs.length - 1];
  const start = text.search(new RegExp(`(^|[\\r\\n\\s])${num}\\s+${gen}\\s+obj\\b`));
  if (start < 0) return null;
  const end = text.indexOf('endobj', start);
  const dict = text.slice(start, end < 0 ? start + 4000 : end);
  const numberOf = (key) => {
    const m = dict.match(new RegExp(`/${key}\\s+(-?\\d+)`));
    return m ? Number(m[1]) : null;
  };

  const revision = numberOf('R') ?? 0;
  const length = numberOf('Length');
  const p = numberOf('P');
  let method;
  let bits;
  if (revision >= 5) { method = 'AES'; bits = 256; }
  else if (revision === 4) {
    // Revision 4 keys are 128-bit. Do not read /Length here: the crypt filter
    // dictionary carries its own /Length in BYTES (16), which a first-match
    // lookup finds before the top-level value and reports as "16-bit".
    method = /\/CFM\s*\/AESV2/.test(dict) ? 'AES' : 'RC4';
    bits = 128;
  } else if (revision === 3) { method = 'RC4'; bits = length || 40; }
  else { method = 'RC4'; bits = 40; }

  // Permission flags (PDF 32000-1, table 22): bit 3 print, bit 4 modify, bit 5 copy.
  const flags = p === null ? null : p >>> 0;
  return {
    method: `${method} ${bits}-bit`,
    revision,
    bits,
    permissions: flags === null ? null : {
      print: Boolean(flags & 4),
      modify: Boolean(flags & 8),
      copy: Boolean(flags & 16),
    },
  };
}

async function openWithPdfjs(pdfjs, bytes, password) {
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), password, isEvalSupported: false });
  try {
    const doc = await task.promise;
    return { ok: true, pages: doc.numPages };
  } catch (err) {
    if (err?.name === 'PasswordException') {
      return { ok: false, reason: err.code === 1 ? 'need-password' : 'wrong-password' };
    }
    return { ok: false, reason: 'unreadable' };
  } finally {
    try { await task.destroy?.(); } catch { /* already released */ }
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {{ pdfjs: { getDocument: Function }, isEncrypted: (bytes: Uint8Array) => Promise<boolean> }} deps
 */
export async function inspectPdfLock(bytes, { pdfjs, isEncrypted }) {
  if (!bytes || bytes.length === 0) return { state: LOCK_STATE.UNREADABLE, encryption: null, pages: null };
  const opened = await openWithPdfjs(pdfjs, bytes, undefined);
  if (!opened.ok && opened.reason === 'unreadable') {
    return { state: LOCK_STATE.UNREADABLE, encryption: null, pages: null };
  }
  const encryption = readEncryptionInfo(bytes);
  if (!opened.ok) {
    return { state: LOCK_STATE.PASSWORD, encryption, pages: null };
  }
  const encrypted = encryption !== null || await isEncrypted(bytes);
  return { state: encrypted ? LOCK_STATE.RESTRICTIONS : LOCK_STATE.NONE, encryption, pages: opened.pages };
}

/**
 * @param {Uint8Array} bytes
 * @param {string} password
 * @param {{ pdfjs: object, runQpdf: (input: Uint8Array, args: string[]) => Promise<Uint8Array>, isEncrypted: (bytes: Uint8Array) => Promise<boolean> }} deps
 * @returns {Promise<{ status: 'unlocked' | 'not-protected', bytes: Uint8Array, pages: number, inspection: object }>}
 */
export async function unlockPdf(bytes, password, deps) {
  const { pdfjs, runQpdf, isEncrypted } = deps;
  const inspection = await inspectPdfLock(bytes, deps);

  if (inspection.state === LOCK_STATE.UNREADABLE) {
    throw new UnlockError('This file could not be read as a PDF. It may be damaged or not a PDF at all.', 'unreadable');
  }
  if (inspection.state === LOCK_STATE.NONE) {
    return { status: 'not-protected', bytes, pages: inspection.pages, inspection };
  }

  let usePassword = '';
  let expectedPages = inspection.pages;
  if (inspection.state === LOCK_STATE.PASSWORD) {
    if (!password) {
      throw new UnlockError('This PDF needs its password to open. Enter the password and try again.', 'need-password');
    }
    const check = await openWithPdfjs(pdfjs, bytes, password);
    if (!check.ok) {
      throw new UnlockError('Incorrect password. Check it and try again.', check.reason === 'unreadable' ? 'unreadable' : 'wrong-password');
    }
    usePassword = password;
    expectedPages = check.pages;
  }
  // Restriction-only files: any typed password is ignored. None is needed.

  let output;
  try {
    output = await runQpdf(new Uint8Array(bytes), [`--password=${usePassword}`, '--decrypt', '--', 'input.pdf', 'output.pdf']);
  } catch (err) {
    if (err?.code === 'QPDF_OUT_OF_MEMORY') {
      throw new UnlockError('This PDF needs more memory than the browser would give it. Close other tabs and try again, or use a computer with more memory.', 'failed');
    }
    throw new UnlockError('The protection could not be removed in the browser. Try again, or use a desktop PDF tool for this file.', 'failed');
  }
  if (!output || output.length === 0) {
    throw new UnlockError('The protection could not be removed in the browser. Try again, or use a desktop PDF tool for this file.', 'failed');
  }

  if (await isEncrypted(output)) {
    throw new UnlockError('This PDF uses protection that could not be removed in the browser.', 'still-encrypted');
  }
  const reopened = await openWithPdfjs(pdfjs, output, undefined);
  if (!reopened.ok || (expectedPages && reopened.pages !== expectedPages)) {
    throw new UnlockError('The unlocked copy did not check out, so it was not saved. Your original file is unchanged.', 'damaged');
  }
  return { status: 'unlocked', bytes: output, pages: reopened.pages, inspection };
}

/**
 * Unlock several files with one password. Never throws for a single file:
 * each result carries its own status so a batch can report and retry.
 *
 * @param {Array<{ name: string, bytes: Uint8Array }>} files
 * @param {string} password
 * @param {object} deps
 * @param {(done: number, total: number) => void} [onProgress]
 */
export async function unlockMany(files, password, deps, onProgress) {
  const results = [];
  for (let i = 0; i < files.length; i++) {
    const { name, bytes } = files[i];
    try {
      const out = await unlockPdf(bytes, password, deps);
      results.push({ name, status: out.status, bytes: out.bytes, inspection: out.inspection });
    } catch (err) {
      results.push({
        name,
        status: err instanceof UnlockError ? err.code : 'failed',
        message: err?.message || 'Could not unlock this file.',
      });
    }
    onProgress?.(i + 1, files.length);
  }
  return results;
}

/** Human description of an inspection, for the file list. */
export function describeLock(inspection) {
  if (!inspection) return '';
  const method = inspection.encryption?.method ? ` (${inspection.encryption.method})` : '';
  switch (inspection.state) {
    case LOCK_STATE.NONE:
      return 'Not protected. Nothing to remove.';
    case LOCK_STATE.RESTRICTIONS: {
      const perms = inspection.encryption?.permissions;
      const blocked = perms
        ? ['printing', 'copying', 'editing'].filter((_, i) => ![perms.print, perms.copy, perms.modify][i])
        : [];
      const what = blocked.length ? `blocks ${blocked.join(', ').replace(/, ([^,]*)$/, ' and $1')}` : 'has restrictions';
      return `Opens without a password but ${what}${method}. No password needed.`;
    }
    case LOCK_STATE.PASSWORD:
      return `Needs a password to open${method}.`;
    default:
      return 'Could not be read as a PDF.';
  }
}
