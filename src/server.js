/**
 * MCP server (stdio). Every tool runs on this machine; see src/tools.js.
 *
 * stdout carries the MCP protocol, so anything a library prints with
 * console.log/info/warn (pdf.js warnings, for example) is moved to stderr
 * before any of it loads.
 */

for (const level of ['log', 'info', 'warn', 'debug']) {
  // eslint-disable-next-line no-console
  console[level] = (...args) => console.error(...args);
}

const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = await import('zod');
const tools = await import('./tools.js');
const { readFileSync } = await import('node:fs');

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const file = z.string().describe('Path to a PDF on this machine (absolute, or relative to the server\'s working directory).');
const output = z.string().optional().describe('Where to write the result. Defaults to a new file next to the input, such as report-merged.pdf.');
const overwrite = z.boolean().optional().describe('Replace the output file if it already exists. Default false: an existing file is never touched.');
const pages = z.string().describe('Page numbers, 1-based: "1-3,5", "7", or "-1" for the last page.');

const PRIVACY = 'Runs entirely on this machine: the file is never uploaded.';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const definitions = [
  ['pdf_info', 'PDF info', `Page count, password or restriction status, and the metadata (author, title, XMP, comments) stored in one or more PDFs. ${PRIVACY}`,
    { files: z.array(z.string()).min(1).describe('One or more PDF paths.') }, READ_ONLY, tools.pdfInfo],
  ['extract_text', 'Extract text', `Read the text layer of a PDF, page by page. Pages with no text layer (scans) come back empty and are listed in imageOnlyPages. ${PRIVACY}`,
    { input: file, pages: pages.optional(), maxChars: z.number().int().positive().optional().describe('Stop after this many characters. Default 100000.') }, READ_ONLY, tools.extractText],
  ['merge_pdfs', 'Merge PDFs', `Combine PDFs into one, in the order given. ${PRIVACY}`,
    { inputs: z.array(z.string()).min(2).describe('PDF paths in the order they should appear.'), output, overwrite }, WRITES, tools.mergePdfs],
  ['split_pdf', 'Split PDF', `Split a PDF into several files: one per range group ("1-3; 4-6; 7-9"), or one per page with everyPage. ${PRIVACY}`,
    { input: file, ranges: z.string().optional().describe('Groups separated by ";", each a page list such as "1-3" or "4,6".'), everyPage: z.boolean().optional(), outputDir: z.string().optional(), overwrite }, WRITES, tools.splitPdf],
  ['extract_pages', 'Extract pages', `Copy chosen pages into a new PDF. ${PRIVACY}`,
    { input: file, pages, output, overwrite }, WRITES, tools.extractPages],
  ['delete_pages', 'Delete pages', `Write a copy of a PDF without the chosen pages. ${PRIVACY}`,
    { input: file, pages, output, overwrite }, WRITES, tools.deletePages],
  ['rotate_pages', 'Rotate pages', `Rotate pages clockwise by 90, 180 or 270 degrees (all pages, or the ones listed). ${PRIVACY}`,
    { input: file, angle: z.union([z.literal(90), z.literal(180), z.literal(270), z.literal(-90)]), pages: pages.optional(), output, overwrite }, WRITES, tools.rotatePages],
  ['reorder_pages', 'Reorder pages', `Put pages in a new order. List every page number exactly once, e.g. [3, 1, 2]. ${PRIVACY}`,
    { input: file, order: z.array(z.number().int().positive()).min(1), output, overwrite }, WRITES, tools.reorderPages],
  ['reverse_pages', 'Reverse page order', `Write a copy with the pages in reverse order. ${PRIVACY}`,
    { input: file, output, overwrite }, WRITES, tools.reversePages],
  ['interleave_pages', 'Merge odd and even pages', `Combine a scan of the fronts and a scan of the backs into one document in reading order. By default the backs are taken in reverse, as a duplex-less scanner produces them. ${PRIVACY}`,
    { front: file, back: file, backsReversed: z.boolean().optional(), output, overwrite }, WRITES, tools.interleavePages],
  ['compress_pdf', 'Compress PDF', `Make a PDF smaller. lossless keeps everything identical; balanced and strong also resize images to the space they fill. Text stays sharp and selectable at every level. ${PRIVACY}`,
    { input: file, level: z.enum(tools.COMPRESS_LEVELS).optional(), removeMetadata: z.boolean().optional(), output, overwrite }, WRITES, tools.compress],
  ['protect_pdf', 'Password protect PDF', `Encrypt a PDF (AES-256) so it needs a password to open, and set what is allowed once open. ${PRIVACY}`,
    { input: file, password: z.string().min(1).describe('Password needed to open the file.'), ownerPassword: z.string().optional().describe('Password that controls permissions. A random one is generated if empty.'), existingPassword: z.string().optional().describe('Current password, if the input is already protected.'), allowPrinting: z.boolean().optional(), allowCopying: z.boolean().optional(), allowEditing: z.boolean().optional(), output, overwrite }, WRITES, tools.protect],
  ['unlock_pdf', 'Remove PDF password', `Remove the password or the restrictions (printing, copying, editing) from a PDF the user is entitled to open. A file that opens without a password needs no password here. ${PRIVACY}`,
    { input: file, password: z.string().optional(), output, overwrite }, WRITES, tools.unlock],
  ['remove_metadata', 'Remove PDF metadata', `Strip author, title, software and dates from the Info dictionary and XMP, comment authors, attachments and scripts. Reports what was found before and after. ${PRIVACY}`,
    { input: file, removeComments: z.boolean().optional().describe('Also delete comment text, not only the comment authors.'), output, overwrite }, WRITES, tools.removeMetadata],
  ['repair_pdf', 'Repair PDF', `Fix PDFs that fail to open because of a damaged cross-reference table, header or end of file, and report any page that could not be recovered. ${PRIVACY}`,
    { input: file, output, overwrite }, WRITES, tools.repair],
  ['grayscale_pdf', 'Convert PDF to grayscale', `Convert colours to gray without turning pages into pictures: text stays text and black stays black. mode black-and-white makes pure black and white. ${PRIVACY}`,
    { input: file, mode: z.enum(['gray', 'black-and-white']).optional(), output, overwrite }, WRITES, tools.grayscale],
  ['crop_pdf', 'Crop PDF pages', `Trim margins from pages. Cropping hides content outside the box; it does not delete it. ${PRIVACY}`,
    { input: file, top: z.number().min(0).optional(), right: z.number().min(0).optional(), bottom: z.number().min(0).optional(), left: z.number().min(0).optional(), unit: z.enum(['mm', 'cm', 'in', 'pt', 'percent']).optional(), pages: pages.optional(), output, overwrite }, WRITES, tools.crop],
  ['resize_pages', 'Change page size', `Fit every page onto a standard paper size, keeping links, form fields and selectable text. ${PRIVACY}`,
    { input: file, size: z.enum(tools.PAGE_SIZE_NAMES).optional(), orientation: z.enum(['auto', 'portrait', 'landscape']).optional(), fit: z.enum(['contain', 'cover', 'stretch']).optional(), output, overwrite }, WRITES, tools.resize],
  ['flatten_pdf', 'Flatten PDF', `Bake form fields and annotations into the page so they can no longer be edited, optionally blocking further editing. Reports field counts before and after. ${PRIVACY}`,
    { input: file, password: z.string().optional(), blockEditing: z.boolean().optional(), output, overwrite }, WRITES, tools.flatten],
];

export function createServer() {
  const server = new McpServer({ name: 'ondevicepdf', version: pkg.version });
  for (const [name, title, description, inputSchema, annotations, run] of definitions) {
    server.registerTool(name, { title, description, inputSchema, annotations: { title, ...annotations } }, async (args) => {
      try {
        const result = await run(args);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: Array.isArray(result) ? { results: result } : result };
      } catch (err) {
        const message = err instanceof tools.ToolError ? err.message : `Unexpected error: ${err?.message || err}`;
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    });
  }
  return server;
}

export const TOOL_NAMES = definitions.map(([name]) => name);

export async function main() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error(`ondevicepdf-mcp ${pkg.version} ready: ${TOOL_NAMES.length} tools, all on-device.`);
}
