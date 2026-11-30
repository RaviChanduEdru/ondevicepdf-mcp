/**
 * Run qpdf (WebAssembly) in Node, on this machine.
 *
 * ondevicepdf.com drives qpdf through a Web Worker. That worker's core
 * (runQpdfOnce, classifyFailure, copied unchanged to qpdf-worker-core.cjs) has
 * no worker APIs, so it runs here as-is, with the same qpdf.js and qpdf.wasm
 * from @neslinesli93/qpdf-wasm: a fresh instance per run, stderr captured,
 * failures named. Nothing is downloaded at run time.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

let loaded = null;
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Both files are classic CommonJS scripts; this package is "type": "module".
function evaluateCommonJs(file) {
  const module = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', '__dirname', '__filename', fs.readFileSync(file, 'utf8'))(
    module, module.exports, createRequire(file), path.dirname(file), file,
  );
  return module.exports;
}

function loadEngine() {
  if (!loaded) {
    const { runQpdfOnce, classifyFailure } = evaluateCommonJs(path.join(here, 'qpdf-worker-core.cjs'));
    const qpdfJs = require.resolve('@neslinesli93/qpdf-wasm/dist/qpdf.js');
    const createQpdf = evaluateCommonJs(qpdfJs);
    loaded = { runQpdfOnce, classifyFailure, createQpdf, wasm: path.join(path.dirname(qpdfJs), 'qpdf.wasm') };
  }
  return loaded;
}

/**
 * @returns {Promise<(input: Uint8Array, args: string[]) => Promise<Uint8Array>>}
 *   A runner with the same contract as the browser session's `run`: it writes
 *   `input.pdf`, runs qpdf with `args`, and returns `output.pdf`. Failures
 *   throw an Error carrying the worker's `code`, `exitCode` and `stderr`.
 */
export async function loadQpdf(root) {
  const { runQpdfOnce, createQpdf, wasm } = loadEngine(root);
  return async function runQpdf(input, args) {
    // Emscripten's Node runtime writes the program's exit status into
    // process.exitCode when qpdf finishes. A successful run therefore sets it
    // to 0, which silently erases a failure a test recorded earlier with
    // `process.exitCode = 1`: the script prints its FAIL lines and still exits
    // green. Put back whatever the caller had.
    const callerExitCode = process.exitCode;
    let result;
    try {
      result = await runQpdfOnce(createQpdf, wasm, new Uint8Array(input), args);
    } finally {
      process.exitCode = callerExitCode;
    }
    if (!result.ok) {
      const error = new Error(result.message);
      error.code = result.code;
      error.exitCode = result.exitCode;
      error.stderr = result.stderr;
      throw error;
    }
    return new Uint8Array(result.output);
  };
}
