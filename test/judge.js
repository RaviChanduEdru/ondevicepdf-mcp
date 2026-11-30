// Independent readers for judging outputs. These use pdf.js and pdf-lib
// directly, not the engine modules under test.
import fs from 'node:fs';
import { PDFDocument } from 'pdf-lib';

const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

export async function texts(file, password) {
  const task = pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), password, verbosity: 0 });
  const doc = await task.promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i += 1) {
    const content = await (await doc.getPage(i)).getTextContent();
    out.push(content.items.map((item) => item.str).join('').trim());
  }
  await task.destroy();
  return out;
}

export async function opensWithoutPassword(file) {
  const task = pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0 });
  try {
    await task.promise;
    return true;
  } catch (err) {
    if (err?.name === 'PasswordException') return false;
    throw err;
  } finally {
    await task.destroy();
  }
}

export async function doc(file) {
  return PDFDocument.load(fs.readFileSync(file), { updateMetadata: false, ignoreEncryption: true });
}
