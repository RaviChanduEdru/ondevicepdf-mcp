/**
 * Real PDF compression, entirely in the browser.
 *
 * Levels:
 *  - Lossless: qpdf (WebAssembly) rewrites the file with object streams,
 *    recompressed Flate streams and unreferenced resources removed. Nothing
 *    visible changes.
 *  - Balanced / Strong: the images inside the PDF are resized to what their
 *    place on the page can show (150 or 100 DPI) and re-encoded as JPEG
 *    (src/utils/compressImages.js), then the lossless pass runs. Text, vector
 *    graphics, links and form fields are not touched, so text stays sharp,
 *    selectable and searchable. Scans are images too, so they shrink as well.
 *  - Pages as images: every page is rendered and re-encoded as one JPEG. Only
 *    for files the other levels cannot shrink enough (colours or image formats
 *    left untouched on purpose); text is no longer selectable, and the UI must
 *    say so.
 *
 * compressToTarget() walks from gentle to strong settings and stops at the
 * first result under a size the user asked for.
 */

import { PDFDocument } from './pdfLibLazy.js';
import pdfjsLib from './pdfjs.js';
import { runQpdfOne } from './qpdfUnlock.js';
import { compressImages, IMAGE_PRESETS } from './compressImages.js';

export const COMPRESSION_LEVELS = [
  {
    id: 'lossless',
    label: 'Lossless',
    hint: 'Optimizes the file structure. Nothing visible changes. Typically 5 to 30% smaller.',
  },
  {
    id: 'balanced',
    label: 'Balanced',
    hint: 'Resizes images to 150 DPI for the space they fill. Text stays sharp and selectable. Great for sharing.',
    ...IMAGE_PRESETS.balanced,
  },
  {
    id: 'strong',
    label: 'Strong',
    hint: 'Resizes images to 100 DPI. Text stays sharp and selectable. Smallest file that keeps your text.',
    ...IMAGE_PRESETS.strong,
  },
  {
    id: 'pages',
    label: 'Pages as images',
    hint: 'Turns every page into a 110 DPI picture. Last resort: text can no longer be selected or searched.',
    dpi: 110,
    quality: 0.55,
  },
];

// From gentle to strong. compressToTarget stops at the first step that fits.
const TARGET_LADDER = [
  { level: 'lossless' },
  { level: 'balanced', dpi: 150, quality: 0.75 },
  { level: 'balanced', dpi: 120, quality: 0.68 },
  { level: 'strong', dpi: 100, quality: 0.6 },
  { level: 'strong', dpi: 85, quality: 0.5 },
  { level: 'strong', dpi: 72, quality: 0.42 },
];

const LOSSLESS_ARGS = [
  '--object-streams=generate',
  '--recompress-flate',
  '--compression-level=9',
  '--remove-unreferenced-resources=yes',
  '--',
  'input.pdf', 'output.pdf',
];

async function defaultCodec() {
  return (await import('./imageCodecBrowser.js')).browserImageCodec;
}

function qpdf(runQpdf, input, args) {
  return runQpdf ? runQpdf(new Uint8Array(input), args) : runQpdfOne({ input, args });
}

/**
 * Strip document metadata (Info dict fields) using pdf-lib.
 */
async function stripMetadata(bytes) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  pdf.setTitle('');
  pdf.setAuthor('');
  pdf.setSubject('');
  pdf.setKeywords([]);
  pdf.setProducer('');
  pdf.setCreator('');
  return pdf.save({ useObjectStreams: true });
}

/**
 * Lossless optimization via qpdf.
 * @param {{ removeMetadata?: boolean, runQpdf?: (input: Uint8Array, args: string[]) => Promise<Uint8Array> }} [options]
 *   `runQpdf` replaces the browser worker (Node checks).
 * @returns {Promise<Uint8Array>}
 */
export async function compressLossless(srcBytes, { removeMetadata = false, runQpdf } = {}) {
  let input = srcBytes instanceof Uint8Array ? srcBytes : new Uint8Array(srcBytes);
  if (removeMetadata) {
    input = new Uint8Array(await stripMetadata(input));
  }
  const out = await qpdf(runQpdf, input, LOSSLESS_ARGS);
  if (!out || out.length === 0) throw new Error('qpdf produced an empty output');
  return out;
}

/**
 * Shrink images, keep everything else, then optimize the structure.
 * @returns {Promise<{ bytes: Uint8Array, report: object }>}
 */
export async function compressKeepingText(srcBytes, { dpi, quality, removeMetadata = false, codec, runQpdf, onProgress } = {}) {
  const input = srcBytes instanceof Uint8Array ? srcBytes : new Uint8Array(srcBytes);
  const { bytes, report } = await compressImages(input, {
    dpi,
    quality,
    codec: codec || await defaultCodec(),
    onProgress,
  });
  return { bytes: await compressLossless(bytes, { removeMetadata, runQpdf }), report };
}

/**
 * Render each page to JPEG at the given DPI/quality and rebuild the document.
 * Original page dimensions (in points) are preserved. Browser only.
 *
 * @param {ArrayBuffer|Uint8Array} srcBytes
 * @param {{ dpi: number, quality: number, onProgress?: (done:number, total:number)=>void }} opts
 * @returns {Promise<Uint8Array>}
 */
export async function compressPagesAsImages(srcBytes, { dpi, quality, onProgress } = {}) {
  const data = srcBytes instanceof Uint8Array ? new Uint8Array(srcBytes) : new Uint8Array(srcBytes);
  const loadingTask = pdfjsLib.getDocument({ data });
  const src = await loadingTask.promise;
  try {
    const out = await PDFDocument.create();
    const scale = dpi / 72;
    for (let n = 1; n <= src.numPages; n++) {
      onProgress?.(n - 1, src.numPages);
      const page = await src.getPage(n);
      const base = page.getViewport({ scale: 1 }); // page size in points
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      const ctx = canvas.getContext('2d');
      // JPEG has no alpha — start from white so transparent regions don't go black.
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const blob = await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode page image'))), 'image/jpeg', quality),
      );
      const jpg = await out.embedJpg(await blob.arrayBuffer());
      const p = out.addPage([base.width, base.height]);
      p.drawImage(jpg, { x: 0, y: 0, width: base.width, height: base.height });
      // Free the canvas bitmap eagerly — 100+ page PDFs would OOM otherwise.
      canvas.width = 0;
      canvas.height = 0;
      // Yield so the progress UI repaints.
      await new Promise((r) => setTimeout(r, 0));
    }
    onProgress?.(src.numPages, src.numPages);
    return new Uint8Array(await out.save());
  } finally {
    await loadingTask.destroy?.();
  }
}

/**
 * Run the selected compression level.
 * @returns {Promise<{ bytes: Uint8Array, keepsText: boolean, report: object|null }>}
 */
export async function compressPdf(srcBytes, levelId, { removeMetadata = false, onProgress, codec, runQpdf } = {}) {
  const level = COMPRESSION_LEVELS.find((l) => l.id === levelId) || COMPRESSION_LEVELS[0];
  if (level.id === 'lossless') {
    return { bytes: await compressLossless(srcBytes, { removeMetadata, runQpdf }), keepsText: true, report: null };
  }
  if (level.id === 'pages') {
    // The rebuild produces a fresh document with no metadata, so removeMetadata
    // is inherently satisfied.
    const bytes = await compressPagesAsImages(srcBytes, { dpi: level.dpi, quality: level.quality, onProgress });
    return { bytes, keepsText: false, report: null };
  }
  const { bytes, report } = await compressKeepingText(srcBytes, {
    dpi: level.dpi, quality: level.quality, removeMetadata, codec, runQpdf, onProgress,
  });
  return { bytes, keepsText: true, report };
}

/**
 * Smallest effort that gets the file under `targetBytes`, keeping text.
 *
 * @returns {Promise<{ bytes: Uint8Array, reached: boolean, step: object, report: object|null }>}
 *   `reached` is false when even the strongest text-keeping step is too big;
 *   `bytes` is then the smallest result found, which the caller may still offer.
 */
export async function compressToTarget(srcBytes, targetBytes, { removeMetadata = false, codec, runQpdf, onStep } = {}) {
  const input = srcBytes instanceof Uint8Array ? srcBytes : new Uint8Array(srcBytes);
  let best = null;
  for (let i = 0; i < TARGET_LADDER.length; i += 1) {
    const step = TARGET_LADDER[i];
    onStep?.(i, TARGET_LADDER.length, step);
    const result = step.level === 'lossless'
      ? { bytes: await compressLossless(input, { removeMetadata, runQpdf }), report: null }
      : await compressKeepingText(input, { dpi: step.dpi, quality: step.quality, removeMetadata, codec, runQpdf });
    if (!best || result.bytes.length < best.bytes.length) best = { ...result, step };
    if (result.bytes.length <= targetBytes) return { ...result, reached: true, step };
    // No images were changed, so stronger image settings cannot help.
    if (result.report && result.report.resampled + result.report.reencoded === 0 && i > 1) break;
  }
  return { ...best, reached: false };
}

/**
 * How much smaller, worded so it is never rounded into a false claim:
 * 99.6% smaller is "over 99%", not "100%", and 0.3% is "0.3%", not "0%".
 */
export function describeSaving(before, after) {
  if (!(before > 0) || after >= before) return null;
  const pct = (1 - after / before) * 100;
  if (pct > 99) return 'over 99%';
  if (pct < 10) return `${pct.toFixed(1)}%`;
  return `${Math.floor(pct)}%`;
}
