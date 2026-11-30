# Third-party software

This package's own code is MIT licensed (see `LICENSE`). It depends on, and at
run time loads, the following packages. Each keeps its own license.

| Package | Used for | License |
|---|---|---|
| [pdf-lib](https://github.com/Hopding/pdf-lib) | Reading and writing PDF structure | MIT |
| [pdf.js](https://github.com/mozilla/pdf.js) (`pdfjs-dist`) | Reading pages and text | Apache-2.0 |
| [qpdf](https://github.com/qpdf/qpdf) via [`@neslinesli93/qpdf-wasm`](https://github.com/neslinesli93/qpdf-wasm) | Encryption, decryption, flattening, lossless compression | Apache-2.0 (qpdf), ISC (WebAssembly build) |
| [`@pdfsmaller/pdf-encrypt-lite`](https://www.npmjs.com/package/@pdfsmaller/pdf-encrypt-lite) | Fallback encryption if qpdf cannot start | MIT |
| [jpeg-js](https://github.com/jpeg-js/jpeg-js) | Decoding and re-encoding JPEG images | BSD-3-Clause |
| [Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk) | The MCP server | MIT |
| [zod](https://github.com/colinhacks/zod) | Tool input schemas | MIT |

`src/node/qpdf-worker-core.cjs` is the core of the qpdf Web Worker used on
ondevicepdf.com, included unchanged. It runs qpdf WebAssembly in memory, and
in Node it never uses a worker or the network.
