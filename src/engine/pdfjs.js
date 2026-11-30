// src/utils/pdfjs.js
//
// Lazy facade over pdfjs-dist. The library is ~470KB compressed and was being
// pulled into every tool page's initial load, wrecking Core Web Vitals
// (Lighthouse modeled tool-page LCP at ~11.7s). This facade defers the real
// import until the first getDocument() call — i.e. until the user actually
// loads a PDF — while keeping the exact call-site API:
//
//   pdfjsLib.getDocument({ data }).promise
//   pdfjsLib.Util.transform(...)   (sync; valid after any getDocument resolved)

export const DEFAULT_PDF_WORKER_SRC = '/pdf.worker.min.mjs';

let modPromise = null;
let mod = null; // warm cache for sync members (Util)

function loadModule() {
  if (!modPromise) {
    modPromise = import('pdfjs-dist/legacy/build/pdf.mjs').then((m) => {
      if (typeof window !== 'undefined') {
        m.GlobalWorkerOptions.workerSrc = DEFAULT_PDF_WORKER_SRC;
      }
      mod = m;
      return m;
    }).catch((err) => {
      modPromise = null; // allow retry on transient failures
      throw err;
    });
  }
  return modPromise;
}

export function configurePdfJsWorker(workerSrc = DEFAULT_PDF_WORKER_SRC) {
  return loadModule().then((m) => {
    if (typeof window !== 'undefined') {
      m.GlobalWorkerOptions.workerSrc = workerSrc;
    }
    return m;
  });
}

const pdfjsFacade = {
  getDocument(src) {
    const taskPromise = loadModule().then((m) => m.getDocument(src));
    return {
      get promise() {
        return taskPromise.then((task) => task.promise);
      },
      destroy() {
        return taskPromise.then((task) => task.destroy?.());
      },
    };
  },
  Util: {
    transform(...args) {
      if (!mod) throw new Error('pdfjs not loaded yet — call getDocument first');
      return mod.Util.transform(...args);
    },
  },
};

export default pdfjsFacade;
