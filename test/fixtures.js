// Test PDFs built from scratch, so every expectation is known exactly.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import jpeg from 'jpeg-js';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export const pageText = (n) => `Page ${n} invoice INV-00${n}`;

export async function makeFixtures() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odp-mcp-'));
  const write = (name, bytes) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
  };

  // Three A4 pages of text, with an author in the Info dictionary.
  const text = await PDFDocument.create();
  const font = await text.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= 3; n += 1) {
    text.addPage([595.28, 841.89]).drawText(pageText(n), { x: 50, y: 780, size: 14, font });
  }
  text.setAuthor('Jane Example');
  text.setTitle('Quarterly invoices');
  const textBytes = await text.save({ useObjectStreams: false });

  // Two-page "backs" scan for interleave, in scanner order (last back first).
  const backs = await PDFDocument.create();
  const bf = await backs.embedFont(StandardFonts.Helvetica);
  for (const label of ['Back 2', 'Back 1']) backs.addPage([595.28, 841.89]).drawText(label, { x: 50, y: 780, size: 14, font: bf });
  const fronts = await PDFDocument.create();
  const ff = await fronts.embedFont(StandardFonts.Helvetica);
  for (const label of ['Front 1', 'Front 2']) fronts.addPage([595.28, 841.89]).drawText(label, { x: 50, y: 780, size: 14, font: ff });

  // A colour photo drawn small: compress can shrink it, grayscale must convert it.
  const w = 1200;
  const h = 800;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      rgba[i] = (x * 255) / w;
      rgba[i + 1] = (y * 255) / h;
      rgba[i + 2] = ((x + y) * 7) % 256;
      rgba[i + 3] = 255;
    }
  }
  const photo = await PDFDocument.create();
  const pf = await photo.embedFont(StandardFonts.Helvetica);
  const jpg = await photo.embedJpg(jpeg.encode({ data: rgba, width: w, height: h }, 95).data);
  const pp = photo.addPage([595.28, 841.89]);
  pp.drawImage(jpg, { x: 50, y: 500, width: 240, height: 160 });
  pp.drawText('Red heading', { x: 50, y: 780, size: 18, font: pf, color: rgb(0.9, 0.1, 0.1) });

  // A form with one filled text field.
  const form = await PDFDocument.create();
  const page = form.addPage([595.28, 841.89]);
  const field = form.getForm().createTextField('name');
  field.setText('Alex');
  field.addToPage(page, { x: 50, y: 700, width: 200, height: 24 });

  // The text PDF with its startxref pointing at the wrong byte: a classic
  // "Failed to load PDF document" file.
  const damaged = Buffer.from(textBytes);
  const marker = damaged.lastIndexOf('startxref');
  const tail = damaged.toString('latin1', marker);
  const broken = Buffer.concat([damaged.subarray(0, marker), Buffer.from(tail.replace(/startxref\s+\d+/, 'startxref\n999999'), 'latin1')]);

  return {
    dir,
    text: write('text.pdf', textBytes),
    fronts: write('fronts.pdf', await fronts.save()),
    backs: write('backs.pdf', await backs.save()),
    photo: write('photo.pdf', await photo.save()),
    form: write('form.pdf', await form.save()),
    damaged: write('damaged.pdf', broken),
  };
}
