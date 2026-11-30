/**
 * qpdf in the browser.
 *
 * qpdf 12 runs as WebAssembly inside a Web Worker (public/qpdf/worker.js), so a
 * large file never freezes the page. Its memory grows as a file needs it; the
 * previous engine was fixed at 16 MB and failed on image-heavy PDFs of only a
 * few megabytes.
 *
 * Failures reject with a QpdfRunError whose `code` names what happened:
 *   QPDF_INIT_FAILED       the worker or the WASM could not load
 *   QPDF_OUT_OF_MEMORY     the browser would not give qpdf enough memory
 *   QPDF_INVALID_PASSWORD  the password did not open the file
 *   QPDF_TIMEOUT           the run took too long and the worker was stopped
 *   QPDF_EXEC_FAILED       qpdf rejected the file (usually a damaged PDF)
 *   QPDF_ABORTED / QPDF_OUTPUT_MISSING   anything else
 */

const WORKER_PATH = '/qpdf/worker.js';

export class QpdfRunError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'QpdfRunError';
    this.code = code;
    this.exitCode = detail.exitCode ?? null;
    this.stderr = detail.stderr || [];
  }
}

// Generous, and scaled to the file: the limit exists to end a run that is
// stuck, not to cut off a large file that is still working.
function timeoutFor(byteLength) {
  return 120000 + Math.ceil(byteLength / (1024 * 1024)) * 3000;
}

function copyBytes(input) {
  if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0));
  return new Uint8Array(input || []);
}

function workerUrl() {
  const origin = globalThis.location?.origin || '';
  return `${origin}${WORKER_PATH}`;
}

/**
 * One worker for many runs, so a batch loads qpdf once instead of per file.
 * If a run times out or the worker crashes, the next run starts a new worker.
 * Call destroy() when done.
 */
export async function openQpdfSession() {
  let worker = null;
  let nextId = 1;
  const pending = new Map();

  function failAll(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function discardWorker() {
    if (!worker) return;
    worker.terminate();
    worker = null;
  }

  function ensureWorker() {
    if (worker) return worker;
    if (typeof Worker === 'undefined') {
      throw new QpdfRunError('QPDF_INIT_FAILED', 'Web Workers are not available in this browser.');
    }
    worker = new Worker(workerUrl());
    worker.onmessage = (event) => {
      const message = event.data || {};
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message);
      else entry.reject(new QpdfRunError(message.code || 'QPDF_EXEC_FAILED', message.message || 'qpdf failed', message));
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      discardWorker();
      failAll(new QpdfRunError('QPDF_INIT_FAILED', event?.message || 'The qpdf worker could not run.'));
    };
    return worker;
  }

  function send(message, transfer, timeoutMs) {
    const target = ensureWorker();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        // A stuck WebAssembly call cannot be interrupted; only terminating the
        // worker stops it.
        discardWorker();
        failAll(new QpdfRunError('QPDF_TIMEOUT', 'qpdf took too long and was stopped.'));
        reject(new QpdfRunError('QPDF_TIMEOUT', 'qpdf took too long and was stopped.'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      target.postMessage({ ...message, id }, transfer);
    });
  }

  await send({ type: 'init' }, [], 60000);

  return {
    async run(input, args) {
      const bytes = copyBytes(input);
      const reply = await send({ type: 'run', input: bytes.buffer, args: [...args] }, [bytes.buffer], timeoutFor(bytes.byteLength));
      return new Uint8Array(reply.output);
    },
    destroy() {
      failAll(new QpdfRunError('QPDF_EXEC_FAILED', 'The qpdf session was closed.'));
      discardWorker();
    },
  };
}

export async function runQpdfOne({ input, args }) {
  const session = await openQpdfSession();
  try {
    return await session.run(input, args);
  } finally {
    session.destroy();
  }
}

export async function decryptPdfWithQpdfWasm(pdfBytes, password) {
  return runQpdfOne({
    input: pdfBytes,
    args: [`--password=${password || ''}`, '--decrypt', '--', 'input.pdf', 'output.pdf'],
  });
}

/**
 * A sentence for the page when a qpdf failure is about the browser rather than
 * the file, or null when the caller's own wording fits better.
 */
export function describeQpdfFailure(err) {
  switch (err?.code) {
    case 'QPDF_OUT_OF_MEMORY':
      return 'This PDF needs more memory than the browser would give it. Close other tabs and try again, or use a computer with more memory.';
    case 'QPDF_TIMEOUT':
      return 'This PDF took too long to process and was stopped. Try again with fewer tabs open.';
    case 'QPDF_INIT_FAILED':
      return 'The PDF engine could not start in this browser. Reload the page and try again.';
    default:
      return null;
  }
}
