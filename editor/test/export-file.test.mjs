import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exportTitle, publishExport } from '../lib/export-file.mjs';

test('a failed replacement export leaves the playable file untouched', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const target = path.join(dir, exportTitle('../../shot/reverse') + '.mp4');
  assert.equal(path.dirname(target), dir);
  fs.writeFileSync(target, 'previous');
  await assert.rejects(publishExport(target, temp => {
    fs.writeFileSync(temp, 'partial');
    throw Error('disk full');
  }), /disk full/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'previous');
  assert.deepEqual(fs.readdirSync(dir), [path.basename(target)]);
  await publishExport(target, temp => fs.writeFileSync(temp, 'complete'));
  assert.equal(fs.readFileSync(target, 'utf8'), 'complete');
});

test('export reclaims a crashed render without disturbing a live job, symlink or unrelated directory', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const dead = path.join(dir, '.desk-render-2147483647-ABC123');
  const live = path.join(dir, `.desk-render-${process.pid}-ABC123`);
  const other = path.join(dir, 'render-ABC123');
  const link = path.join(dir, '.desk-render-2147483647-ABC124');
  for (const d of [dead, live, other]) fs.mkdirSync(d);
  fs.symlinkSync(other, link);
  await publishExport(path.join(dir, 'final.mp4'), temp => fs.writeFileSync(temp, 'complete'));
  assert.equal(fs.existsSync(dead), false);
  for (const d of [live, other, link]) assert.ok(fs.existsSync(d));
});
