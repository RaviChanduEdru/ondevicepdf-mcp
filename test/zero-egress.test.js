// Runs every tool in a child process where all network APIs throw, then
// checks that nothing even tried. If a dependency ever starts phoning home,
// this fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const script = `
import * as t from ${JSON.stringify(pathToFileURL(path.join(here, '../src/tools.js')).href)};
import { makeFixtures } from ${JSON.stringify(pathToFileURL(path.join(here, 'fixtures.js')).href)};
import path from 'node:path';
const f = await makeFixtures();
const o = (n) => path.join(f.dir, 'egress', n);
await t.pdfInfo({ files: [f.text, f.photo] });
await t.extractText({ input: f.text });
await t.mergePdfs({ inputs: [f.text, f.fronts], output: o('m.pdf') });
await t.splitPdf({ input: f.text, everyPage: true, outputDir: o('s') });
await t.extractPages({ input: f.text, pages: '1', output: o('e.pdf') });
await t.deletePages({ input: f.text, pages: '1', output: o('d.pdf') });
await t.rotatePages({ input: f.text, angle: 180, output: o('r.pdf') });
await t.reorderPages({ input: f.text, order: [2, 3, 1], output: o('o.pdf') });
await t.reversePages({ input: f.text, output: o('rv.pdf') });
await t.interleavePages({ front: f.fronts, back: f.backs, output: o('il.pdf') });
await t.compress({ input: f.photo, level: 'strong', output: o('c.pdf') });
await t.compress({ input: f.photo, level: 'lossless', output: o('cl.pdf') });
const p = await t.protect({ input: f.text, password: 'pw-123456', output: o('p.pdf') });
await t.unlock({ input: p.output, password: 'pw-123456', output: o('u.pdf') });
await t.removeMetadata({ input: f.text, output: o('meta.pdf') });
await t.repair({ input: f.damaged, output: o('rep.pdf') });
await t.grayscale({ input: f.photo, output: o('g.pdf') });
await t.crop({ input: f.text, top: 5, unit: 'mm', output: o('cr.pdf') });
await t.resize({ input: f.text, size: 'Letter', output: o('rs.pdf') });
await t.flatten({ input: f.form, blockEditing: true, output: o('f.pdf') });
console.log('ATTEMPTS=' + JSON.stringify(globalThis.__networkAttempts));
`;

test('no tool touches the network', () => {
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(here, 'no-network.js')).href, '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 240000 });
  const line = run.stdout.split('\n').find((l) => l.startsWith('ATTEMPTS='));
  assert.ok(line, `the run did not finish:\n${run.stderr.slice(-2000)}`);
  assert.deepEqual(JSON.parse(line.slice('ATTEMPTS='.length)), []);
  assert.equal(run.status, 0);
});

test('the network block itself works (negative control)', () => {
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(here, 'no-network.js')).href, '--input-type=module', '-e',
    "try { await fetch('https://example.com'); } catch {} console.log('ATTEMPTS=' + JSON.stringify(globalThis.__networkAttempts));"], { encoding: 'utf8' });
  const line = run.stdout.split('\n').find((l) => l.startsWith('ATTEMPTS='));
  assert.deepEqual(JSON.parse(line.slice('ATTEMPTS='.length)), ['fetch']);
});
