/**
 * Count the pages of many PDFs at once, and hand back a table.
 *
 * The job people actually have is "how many pages across this folder", for
 * quoting print work or billing per page. The tools that answer it either
 * upload the files or are one-file-at-a-time, so the useful part here is doing
 * a whole batch on-device and exporting it as a spreadsheet.
 *
 * Two cases the obvious implementation gets wrong, both measured:
 *
 * 1. A password-protected PDF. pdf-lib refuses to open it, so a naive counter
 *    reports an error. Encryption covers strings and streams, not the page tree
 *    itself, so loading with `ignoreEncryption` often returns the real count
 *    with no password, for user-password and owner-locked files alike.
 *
 *    It does NOT always work, and the difference is invisible from outside: if
 *    the file also uses object streams, the page tree is sitting inside a
 *    compressed stream, and that stream IS encrypted. Then nothing short of the
 *    password can read the count. Those files are reported as needing their
 *    password rather than as unreadable, because the two mean different things
 *    to the person holding the file.
 *
 * 2. A damaged PDF. If the parser cannot get through the file at all, the page
 *    tree's own /Count is usually still sitting in the bytes. That gives a
 *    number, but a fallback is not the same as a parse, so it is reported as an
 *    estimate rather than passed off as exact.
 *
 * Anything with no readable count at all is reported as unreadable. A count is
 * never guessed.
 */

import { loadPdfLib } from './pdfLibLazy.js';
import { readEncryptionInfo } from './pdfLock.js';
import { claimedPageCount } from './repairPdf.js';

/** How a row turned out. */
export const COUNT_STATUS = {
  COUNTED: 'counted',
  ESTIMATED: 'estimated',
  /** Encrypted, and the page list is encrypted with it: needs the password. */
  PROTECTED: 'protected',
  UNREADABLE: 'unreadable',
};

const latin1 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return s;
};

/**
 * Count one PDF.
 *
 * @param {Uint8Array} bytes
 * @param {{ lib?: object }} [deps] pdf-lib, injected for Node checks
 * @returns {Promise<{ pages: number|null, status: string, protection: string|null, note: string }>}
 */
export async function countPdfPages(bytes, deps = {}) {
  const lib = deps.lib || await loadPdfLib();
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

  // Encryption is worth reporting even when the count works, so read it first
  // from the raw bytes rather than inferring it from a failure.
  let protection = null;
  try {
    protection = readEncryptionInfo(input)?.method ?? null;
  } catch {
    protection = null;
  }

  try {
    // ignoreEncryption: the page tree is not encrypted, so a locked file still
    // counts exactly, with no password. throwOnInvalidObject: a stray bad
    // reference elsewhere in the file should not lose an otherwise fine count.
    const doc = await lib.PDFDocument.load(input, {
      ignoreEncryption: true,
      throwOnInvalidObject: false,
      updateMetadata: false,
    });
    return {
      pages: doc.getPageCount(),
      status: COUNT_STATUS.COUNTED,
      protection,
      note: protection ? 'Protected, counted without the password' : '',
    };
  } catch {
    // Fall through to the raw scan.
  }

  const estimate = claimedPageCount(latin1(input.subarray(0, Math.min(input.length, 32 * 1024 * 1024))));
  if (estimate !== null) {
    return {
      pages: estimate,
      status: COUNT_STATUS.ESTIMATED,
      protection,
      note: 'The file is damaged, so this count comes from what is left of it',
    };
  }
  if (protection) {
    return {
      pages: null,
      status: COUNT_STATUS.PROTECTED,
      protection,
      note: 'Locked in a way that hides the page list, so this one needs its password',
    };
  }
  return {
    pages: null,
    status: COUNT_STATUS.UNREADABLE,
    protection,
    note: 'No page count could be read from this file',
  };
}

/**
 * Totals for the table. Estimated rows are counted separately so the total is
 * never presented as more certain than it is.
 *
 * @param {Array<{ pages: number|null, status: string, size: number }>} rows
 */
export function summarize(rows) {
  const counted = rows.filter((r) => r.status === COUNT_STATUS.COUNTED);
  const estimated = rows.filter((r) => r.status === COUNT_STATUS.ESTIMATED);
  const unreadable = rows.filter((r) => r.status === COUNT_STATUS.UNREADABLE);
  const protectedRows = rows.filter((r) => r.status === COUNT_STATUS.PROTECTED);
  const sum = (list) => list.reduce((n, r) => n + (r.pages || 0), 0);
  return {
    files: rows.length,
    pages: sum(counted) + sum(estimated),
    exactPages: sum(counted),
    estimatedPages: sum(estimated),
    estimatedFiles: estimated.length,
    protectedFiles: protectedRows.length,
    unreadableFiles: unreadable.length,
    bytes: rows.reduce((n, r) => n + (r.size || 0), 0),
  };
}

/** One sentence under the table, honest about any estimate. */
export function describeTotals(totals) {
  if (!totals.files) return '';
  const parts = [`${totals.files} file${totals.files === 1 ? '' : 's'}, ${totals.pages} page${totals.pages === 1 ? '' : 's'} in total.`];
  if (totals.estimatedFiles) {
    parts.push(`${totals.estimatedPages} of those come from ${totals.estimatedFiles} damaged file${totals.estimatedFiles === 1 ? '' : 's'} and are an estimate.`);
  }
  if (totals.protectedFiles) {
    parts.push(`${totals.protectedFiles} locked file${totals.protectedFiles === 1 ? ' needs its password' : 's need their passwords'} before ${totals.protectedFiles === 1 ? 'it' : 'they'} can be counted.`);
  }
  if (totals.unreadableFiles) {
    parts.push(`${totals.unreadableFiles} file${totals.unreadableFiles === 1 ? ' could' : 's could'} not be read at all and ${totals.unreadableFiles === 1 ? 'is' : 'are'} not counted.`);
  }
  return parts.join(' ');
}

const COLUMNS = ['File name', 'Pages', 'Exact', 'Protection', 'Size (bytes)', 'Note'];

function cellsFor(row) {
  return [
    row.name,
    row.pages === null ? '' : String(row.pages),
    row.status === COUNT_STATUS.COUNTED ? 'yes' : row.status === COUNT_STATUS.ESTIMATED ? 'no' : '',
    row.protection || '',
    String(row.size ?? ''),
    row.note || '',
  ];
}

/**
 * RFC 4180 CSV: quotes doubled, fields with a comma, quote or newline wrapped,
 * CRLF line endings. A UTF-8 byte order mark is prepended because Excel
 * otherwise reads accented file names as mojibake.
 */
export function toCsv(rows) {
  const escape = (value) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  const lines = [COLUMNS.map(escape).join(','), ...rows.map((row) => cellsFor(row).map(escape).join(','))];
  return `﻿${lines.join('\r\n')}\r\n`;
}

/** Tab separated, for pasting straight into a spreadsheet. */
export function toTsv(rows) {
  const clean = (value) => String(value).replace(/[\t\r\n]+/g, ' ');
  return [COLUMNS.join('\t'), ...rows.map((row) => cellsFor(row).map(clean).join('\t'))].join('\n');
}
