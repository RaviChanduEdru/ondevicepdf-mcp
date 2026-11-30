/* eslint-env worker */
/*
 * qpdf WebAssembly runner.
 *
 * Runs qpdf 12 (@neslinesli93/qpdf-wasm, synced into this folder by
 * scripts/sync-runtime-assets.mjs) off the main thread. Each run gets a fresh
 * WebAssembly instance:
 *
 * - Memory can grow, and a fresh instance hands it back when the run ends, so
 *   one large file cannot leave a batch holding hundreds of megabytes.
 * - A failed run cannot leave a half-broken runtime behind for the next file.
 * - Creating an instance takes a few milliseconds; the compiled module itself
 *   is cached by the browser.
 *
 * The core (runQpdfOnce, classifyFailure) is plain JavaScript with no worker
 * APIs, so scripts/lib/qpdf-node.mjs loads this same file in Node and the
 * harnesses test the code that ships, not a copy of it.
 *
 * Protocol (postMessage):
 *   { id, type: 'init' }                        -> { id, ok: true }
 *   { id, type: 'run', input: ArrayBuffer, args } -> { id, ok: true, output: ArrayBuffer, exitCode, stderr }
 *   any failure                                  -> { id, ok: false, code, message, exitCode, stderr }
 */

// Exit code 3 is qpdf's "succeeded with warnings": the output is complete.
var QPDF_OK_CODES = [0, 3];

/**
 * Name a failure so the page can say something true about it.
 * qpdf reports running out of memory as a C++ std::bad_alloc on stderr with
 * exit status 2, and may still leave a partial output file, so the exit status
 * alone must decide success.
 */
function classifyFailure(exitCode, stderr, thrown) {
  var text = (stderr || []).join('\n') + '\n' + (thrown ? String(thrown && thrown.message || thrown) : '');
  if (/bad_alloc|out of memory|Cannot enlarge memory|Aborted\(OOM\)|Maximum memory size/i.test(text)) {
    return { code: 'QPDF_OUT_OF_MEMORY', message: 'qpdf ran out of memory' };
  }
  if (/invalid password/i.test(text)) {
    return { code: 'QPDF_INVALID_PASSWORD', message: 'qpdf: invalid password' };
  }
  if (thrown) {
    return { code: 'QPDF_ABORTED', message: 'qpdf stopped unexpectedly: ' + String(thrown && thrown.message || thrown) };
  }
  return { code: 'QPDF_EXEC_FAILED', message: 'qpdf exited with status ' + exitCode };
}

/**
 * Run qpdf once on a fresh instance.
 *
 * @param {(options: object) => Promise<object>} createQpdf the Emscripten factory
 * @param {string} wasmLocation URL (browser) or file path (Node) of qpdf.wasm
 * @param {Uint8Array} input written to input.pdf
 * @param {string[]} args qpdf arguments, reading input.pdf and writing output.pdf
 */
async function runQpdfOnce(createQpdf, wasmLocation, input, args) {
  var stderr = [];
  var capture = function() { stderr.push(Array.prototype.join.call(arguments, ' ')); };
  var ignore = function() {};

  // The runtime binds console.log and console.error when the instance is
  // created, so swapping them around that call routes this instance's output
  // here without touching anything logged later.
  var realError = console.error;
  var realLog = console.log;
  var pending;
  console.error = capture;
  console.log = ignore;
  try {
    pending = createQpdf({ noInitialRun: true, locateFile: function() { return wasmLocation; } });
  } finally {
    console.error = realError;
    console.log = realLog;
  }

  var qpdf;
  try {
    qpdf = await pending;
  } catch (error) {
    return { ok: false, code: 'QPDF_INIT_FAILED', message: 'qpdf could not start: ' + String(error && error.message || error), exitCode: null, stderr: stderr };
  }

  var exitCode;
  var thrown = null;
  try {
    qpdf.FS.writeFile('/input.pdf', input);
    // callMain prepends the program name to the array it is given, in place.
    // Pass a copy so a caller reusing one argument list (compressPdf.js keeps
    // its qpdf arguments in a constant) gets the same command every time.
    exitCode = qpdf.callMain(args.slice());
  } catch (error) {
    thrown = error;
    exitCode = error && typeof error.status === 'number' ? error.status : null;
  }

  if (thrown || QPDF_OK_CODES.indexOf(exitCode) === -1) {
    var failure = classifyFailure(exitCode, stderr, thrown && typeof thrown.status !== 'number' ? thrown : null);
    return { ok: false, code: failure.code, message: failure.message, exitCode: exitCode, stderr: stderr };
  }

  var output;
  try {
    output = qpdf.FS.readFile('/output.pdf');
  } catch (error) {
    return { ok: false, code: 'QPDF_OUTPUT_MISSING', message: 'qpdf did not write an output file', exitCode: exitCode, stderr: stderr };
  }
  return { ok: true, output: output, exitCode: exitCode, stderr: stderr };
}

if (typeof importScripts === 'function' && typeof self !== 'undefined') {
  var createQpdfFactory = null;
  var wasmUrl = new URL('qpdf.wasm', self.location.href).href;

  var loadFactory = function() {
    if (!createQpdfFactory) {
      importScripts(new URL('qpdf.js', self.location.href).href);
      // qpdf.js is an Emscripten MODULARIZE build: it defines a global factory.
      createQpdfFactory = self.Module;
      if (typeof createQpdfFactory !== 'function') throw new Error('qpdf.js did not define its factory');
    }
    return createQpdfFactory;
  };

  self.onmessage = async function(event) {
    var message = event.data || {};
    var id = message.id;
    try {
      var factory = loadFactory();
      if (message.type === 'init') {
        var probe = await runQpdfOnce(factory, wasmUrl, new Uint8Array(0), ['--version']);
        if (!probe.ok && probe.code === 'QPDF_INIT_FAILED') {
          self.postMessage({ id: id, ok: false, code: probe.code, message: probe.message, exitCode: null, stderr: probe.stderr });
          return;
        }
        self.postMessage({ id: id, ok: true });
        return;
      }
      if (message.type !== 'run') return;

      var result = await runQpdfOnce(factory, wasmUrl, new Uint8Array(message.input), message.args || []);
      if (!result.ok) {
        self.postMessage(result && { id: id, ok: false, code: result.code, message: result.message, exitCode: result.exitCode, stderr: result.stderr });
        return;
      }
      var bytes = result.output;
      var buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
      self.postMessage({ id: id, ok: true, output: buffer, exitCode: result.exitCode, stderr: result.stderr }, [buffer]);
    } catch (error) {
      self.postMessage({ id: id, ok: false, code: 'QPDF_INIT_FAILED', message: String(error && error.message || error), exitCode: null, stderr: [] });
    }
  };
}

if (typeof module === 'object' && module) {
  module.exports = { runQpdfOnce: runQpdfOnce, classifyFailure: classifyFailure };
}
