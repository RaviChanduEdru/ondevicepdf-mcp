// Lazy drop-in for the pdf-lib imports used across the tools.
//
// pdf-lib (+fontkit via shared chunks) is ~440KB compressed and was loaded on
// every tool page's initial render even though it is only needed once the
// user processes a file. Tools switch their import line from 'pdf-lib' to
// this module and keep every call site unchanged:
//
//   PDFDocument.load(...) / PDFDocument.create(...)  — async statics, proxied
//   degrees(x), rgb(r,g,b), StandardFonts.X          — sync, mirrored below
//
// The sync mirrors reproduce pdf-lib's stable public value shapes
// (RotationTypes.Degrees === 'degrees', ColorTypes.RGB === 'RGB', and
// StandardFonts is a string enum). Verified against the pinned pdf-lib 1.17.x.

let modPromise = null;
function load() {
  if (!modPromise) {
    modPromise = import('pdf-lib').catch((err) => {
      modPromise = null;
      throw err;
    });
  }
  return modPromise;
}

export const PDFDocument = {
  async load(...args) {
    return (await load()).PDFDocument.load(...args);
  },
  async create(...args) {
    return (await load()).PDFDocument.create(...args);
  },
};

// Low-level pdf-lib classes (PDFName, PDFDict, PDFHexString, ...) for code that
// has to reach past the PDFDocument facade — e.g. XMP metadata, which pdf-lib
// has no API for. Shares the same module promise, so no second download.
export function loadPdfLib() {
  return load();
}

export function degrees(angle) {
  return { type: 'degrees', angle };
}

export function rgb(red, green, blue) {
  return { type: 'RGB', red, green, blue };
}

export const StandardFonts = {
  Courier: 'Courier',
  CourierBold: 'Courier-Bold',
  CourierOblique: 'Courier-Oblique',
  CourierBoldOblique: 'Courier-BoldOblique',
  Helvetica: 'Helvetica',
  HelveticaBold: 'Helvetica-Bold',
  HelveticaOblique: 'Helvetica-Oblique',
  HelveticaBoldOblique: 'Helvetica-BoldOblique',
  TimesRoman: 'Times-Roman',
  TimesRomanBold: 'Times-Bold',
  TimesRomanItalic: 'Times-Italic',
  TimesRomanBoldItalic: 'Times-BoldItalic',
  Symbol: 'Symbol',
  ZapfDingbats: 'ZapfDingbats',
};
