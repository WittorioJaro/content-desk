import test from 'node:test';
import assert from 'node:assert/strict';
import { openMp4 } from '../ui/renderer/mp4.js';
import { createPlayer } from '../ui/renderer/player.js';

const block = 1 << 20;
const file = Buffer.alloc(block + 4);
file.writeUInt32BE(36);
file.write('moov', 4);
file.writeUInt32BE(28, 8);
file.write('mvhd', 12);
file.writeUInt32BE(30, 28);
file.writeUInt32BE(60, 32);
file.set([1, 2, 3, 4], block);

function partial(start, end, size = file.length, body = file.subarray(start, end + 1)) {
  return new Response(body, { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${size}` } });
}

test('reject bad ranges before caching, then retry across a block boundary', async t => {
  const responses = [
    partial(0, block - 1),
    partial(block, block + 3, file.length, file.subarray(block, block + 2)),
    partial(block - 1, block + 2),
    partial(block, block + 3, file.length + 1),
    new Response(file),
    partial(block, block + 3),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const src = await openMp4('clip');
  for (let i = 0; i < 4; i++) await assert.rejects(src.read(block - 1, 5), /range/i);
  assert.deepEqual([...await src.read(block - 1, 5)], [0,1,2,3,4]);
  for (const [pos, n] of [[-1,1],[file.length,1],[0,-1],[0,NaN]]) await assert.rejects(src.read(pos,n), RangeError);
});

test('retry same timeline after a transient error and ignore errors after release', async t => {
  const p = createPlayer({ getContext() {} });
  const load = () => p.setTimeline({duration:2, clips:[{src:'a',start:0,end:2,in:0,out:2}]}, x=>x);
  const pending = Promise.withResolvers();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) throw Error('temporary');
    return pending.promise;
  });
  assert.equal(await load(), false);
  assert.equal(p.broken, true);
  const retry = load();
  assert.equal(calls, 2);
  p.release();
  pending.reject(Error('late'));
  await retry;
  assert.equal(p.broken, false);
});
