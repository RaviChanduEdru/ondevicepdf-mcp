import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as t from '../src/tools.js';
import { makeFixtures, pageText } from './fixtures.js';
import { texts, opensWithoutPassword, doc } from './judge.js';

let f;
const out = (name) => path.join(f.dir, 'out', name);
before(async () => { f = await makeFixtures(); });

test('pdf_info counts pages and finds the author', async () => {
  const [info] = await t.pdfInfo({ files: [f.text] });
  assert.equal(info.pages, 3);
  assert.equal(info.metadata.info.author, 'Jane Example');
});

test('extract_text reads the requested page only', async () => {
  const r = await t.extractText({ input: f.text, pages: '2' });
  assert.deepEqual(r.pages, [{ page: 2, text: pageText(2) }]);
  assert.equal(r.pageCount, 3);
});

test('merge_pdfs keeps every page in order', async () => {
  const r = await t.mergePdfs({ inputs: [f.text, f.fronts], output: out('merged.pdf') });
  assert.deepEqual(await texts(r.output), [pageText(1), pageText(2), pageText(3), 'Front 1', 'Front 2']);
});

test('split_pdf writes one file per group', async () => {
  const r = await t.splitPdf({ input: f.text, ranges: '1-2; 3', outputDir: out('split') });
  assert.equal(r.outputs.length, 2);
  assert.deepEqual(await texts(r.outputs[0].file), [pageText(1), pageText(2)]);
  assert.deepEqual(await texts(r.outputs[1].file), [pageText(3)]);
});

test('extract_pages and delete_pages pick the right pages', async () => {
  const kept = await t.extractPages({ input: f.text, pages: '3,1', output: out('extract.pdf') });
  assert.deepEqual(await texts(kept.output), [pageText(1), pageText(3)]);
  const trimmed = await t.deletePages({ input: f.text, pages: '-1', output: out('delete.pdf') });
  assert.deepEqual(await texts(trimmed.output), [pageText(1), pageText(2)]);
  await assert.rejects(t.deletePages({ input: f.text, pages: '1-3', output: out('none.pdf') }), /every page/);
});

test('rotate_pages turns only the listed pages', async () => {
  const r = await t.rotatePages({ input: f.text, angle: 90, pages: '2', output: out('rotate.pdf') });
  const angles = (await doc(r.output)).getPages().map((p) => p.getRotation().angle);
  assert.deepEqual(angles, [0, 90, 0]);
});

test('reorder_pages, reverse_pages and interleave_pages', async () => {
  const re = await t.reorderPages({ input: f.text, order: [3, 1, 2], output: out('reorder.pdf') });
  assert.deepEqual(await texts(re.output), [pageText(3), pageText(1), pageText(2)]);
  await assert.rejects(t.reorderPages({ input: f.text, order: [1, 1, 2], output: out('bad.pdf') }));
  const rv = await t.reversePages({ input: f.text, output: out('reverse.pdf') });
  assert.deepEqual(await texts(rv.output), [pageText(3), pageText(2), pageText(1)]);
  const il = await t.interleavePages({ front: f.fronts, back: f.backs, output: out('interleave.pdf') });
  assert.deepEqual(await texts(il.output), ['Front 1', 'Back 1', 'Front 2', 'Back 2']);
});

test('compress_pdf shrinks a photo PDF and keeps its text', async () => {
  const before = fs.statSync(f.photo).size;
  const r = await t.compress({ input: f.photo, level: 'balanced', output: out('compress.pdf') });
  assert.ok(r.output, r.note);
  assert.ok(fs.statSync(r.output).size < before, 'not smaller');
  assert.deepEqual(await texts(r.output), ['Red heading']);
});

test('protect_pdf then unlock_pdf round-trips with AES-256', async () => {
  const p = await t.protect({ input: f.text, password: 'correct horse', output: out('protected.pdf') });
  assert.equal(p.encryption, 'aes-256');
  assert.equal(await opensWithoutPassword(p.output), false);
  assert.deepEqual(await texts(p.output, 'correct horse'), [pageText(1), pageText(2), pageText(3)]);
  await assert.rejects(t.unlock({ input: p.output, password: 'wrong', output: out('wrong.pdf') }));
  const u = await t.unlock({ input: p.output, password: 'correct horse', output: out('unlocked.pdf') });
  assert.equal(await opensWithoutPassword(u.output), true);
  assert.deepEqual(await texts(u.output), [pageText(1), pageText(2), pageText(3)]);
  const plain = await t.unlock({ input: f.text });
  assert.equal(plain.status, 'not-protected');
});

test('remove_metadata strips the author and title', async () => {
  const r = await t.removeMetadata({ input: f.text, output: out('clean.pdf') });
  const cleaned = await doc(r.output);
  assert.equal(cleaned.getAuthor(), undefined);
  assert.equal(cleaned.getTitle(), undefined);
  assert.deepEqual(await texts(r.output), [pageText(1), pageText(2), pageText(3)]);
});

test('repair_pdf fixes a broken startxref', async () => {
  const r = await t.repair({ input: f.damaged, output: out('repaired.pdf') });
  assert.equal(r.status, 'repaired', r.message);
  assert.deepEqual(await texts(r.output), [pageText(1), pageText(2), pageText(3)]);
  const healthy = await t.repair({ input: f.text });
  assert.equal(healthy.status, 'healthy');
  assert.equal(healthy.output, null);
});

test('grayscale_pdf converts the photo and red text, and skips an already-gray file', async () => {
  const r = await t.grayscale({ input: f.photo, output: out('gray.pdf') });
  assert.equal(r.status, 'converted');
  assert.ok(r.images >= 1);
  assert.deepEqual(await texts(r.output), ['Red heading']);
  const same = await t.grayscale({ input: f.text });
  assert.equal(same.output, null);
});

test('crop_pdf trims 10 mm from every side', async () => {
  const r = await t.crop({ input: f.text, top: 10, right: 10, bottom: 10, left: 10, unit: 'mm', output: out('crop.pdf') });
  const box = (await doc(r.output)).getPage(0).getMediaBox();
  const mm10 = (10 * 72) / 25.4;
  assert.ok(Math.abs(box.width - (595.28 - 2 * mm10)) < 0.01, `width ${box.width}`);
  assert.ok(Math.abs(box.height - (841.89 - 2 * mm10)) < 0.01, `height ${box.height}`);
});

test('resize_pages puts every page on Letter', async () => {
  const r = await t.resize({ input: f.text, size: 'Letter', output: out('letter.pdf') });
  const pages = (await doc(r.output)).getPages();
  for (const page of pages) {
    const { width, height } = page.getMediaBox();
    assert.deepEqual([Math.round(width), Math.round(height)], [612, 792]);
  }
  assert.deepEqual(await texts(r.output), [pageText(1), pageText(2), pageText(3)]);
});

test('flatten_pdf removes the form field and keeps its value on the page', async () => {
  const r = await t.flatten({ input: f.form, output: out('flat.pdf') });
  assert.equal(r.before.fields, 1);
  assert.equal(r.after.fields, 0);
  assert.deepEqual(await texts(r.output), ['Alex']);
  const none = await t.flatten({ input: f.text });
  assert.equal(none.output, null);
});

test('never overwrites an existing file unless asked', async () => {
  const target = out('exists.pdf');
  await t.reversePages({ input: f.text, output: target });
  await assert.rejects(t.reversePages({ input: f.text, output: target }), /already exists/);
  await t.reversePages({ input: f.text, output: target, overwrite: true });
});

test('a missing file is a clear error, not a crash', async () => {
  await assert.rejects(t.pdfInfo({ files: [path.join(f.dir, 'nope.pdf')] }), t.ToolError);
});
