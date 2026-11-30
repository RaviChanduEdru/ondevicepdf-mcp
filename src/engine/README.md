# Engine modules

These files are copied unchanged from ondevicepdf.com, where they run in the
browser. Keeping them identical means the MCP server and the website produce
the same results. Comments inside them refer to the website's own layout
(`src/utils/...`, `public/qpdf/...`, `scripts/...-verify.mjs`).

The two Node-specific pieces live in `../node/`: the qpdf WebAssembly runner
and the JPEG codec that replaces the browser's canvas.
