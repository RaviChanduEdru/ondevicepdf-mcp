// Drives the real binary over stdio with the official MCP client, exactly as
// Claude Desktop, Cursor or any other MCP host would.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { makeFixtures, pageText } from './fixtures.js';
import { texts } from './judge.js';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ondevicepdf-mcp.js');
let client;
let f;

before(async () => {
  f = await makeFixtures();
  client = new Client({ name: 'test-host', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin], stderr: 'ignore' }));
});
after(async () => { await client?.close(); });

test('lists all 19 tools with schemas and annotations', async () => {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 19);
  for (const tool of tools) {
    assert.ok(tool.description.includes('never uploaded'), `${tool.name} does not state the privacy guarantee`);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.annotations.openWorldHint, false, `${tool.name} claims to reach outside the machine`);
  }
  const readOnly = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name).sort();
  assert.deepEqual(readOnly, ['extract_text', 'pdf_info']);
});

test('merge_pdfs over MCP writes a correct file', async () => {
  const output = path.join(f.dir, 'mcp-merged.pdf');
  const res = await client.callTool({ name: 'merge_pdfs', arguments: { inputs: [f.text, f.fronts], output } });
  assert.notEqual(res.isError, true, res.content?.[0]?.text);
  assert.equal(res.structuredContent.output, output);
  assert.deepEqual(await texts(output), [pageText(1), pageText(2), pageText(3), 'Front 1', 'Front 2']);
});

test('extract_text over MCP returns the page text', async () => {
  const res = await client.callTool({ name: 'extract_text', arguments: { input: f.text, pages: '3' } });
  assert.deepEqual(res.structuredContent.pages, [{ page: 3, text: pageText(3) }]);
});

test('a bad call is reported as a tool error, and the server keeps running', async () => {
  const res = await client.callTool({ name: 'pdf_info', arguments: { files: [path.join(f.dir, 'missing.pdf')] } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /File not found/);
  const ok = await client.callTool({ name: 'pdf_info', arguments: { files: [f.text] } });
  assert.equal(ok.structuredContent.results[0].pages, 3);
});
