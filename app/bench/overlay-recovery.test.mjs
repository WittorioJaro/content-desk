import test from 'node:test';
import assert from 'node:assert/strict';
import { watchOverlay } from '../ui/renderer/overlay-recovery.mjs';

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const video = Object.assign(new EventTarget(), {
    currentTime: 5.8, readyState: 0, hasAttribute: () => true,
    load() { requests.push(this.src); },
  });
  const recovery = watchOverlay(video, {
    current: () => true, remote: () => true, source: 'preview.mp4?v=stamp',
    failed: () => requests.push('failed'),
  });
  return { video, requests, recovery, fire: name => video.dispatchEvent(new Event(name)) };
}

test('a silent stall bypasses the remote cache and preserves the seek target', t => {
  const { video, requests, fire } = setup(t);
  fire('waiting');
  t.mock.timers.tick(4000);
  assert.match(requests[0], /^preview\.mp4\?v=stamp&retry=/);
  assert.equal(video._want, 5.8);
  video.readyState = 4;
  fire('canplay');
  t.mock.timers.tick(10000);
  assert.equal(requests.length, 1);
});

test('failed remote requests stop retrying and report the failure', t => {
  const { requests, fire } = setup(t);
  fire('error');
  t.mock.timers.tick(400);
  t.mock.timers.tick(4000);
  t.mock.timers.tick(4000);
  assert.equal(requests.length, 3);
  assert.notEqual(requests[0], requests[1]);
  assert.equal(requests[2], 'failed');
});

test('leaving the cue or replacing the player cancels pending reloads', t => {
  const { recovery, requests, fire } = setup(t);
  fire('waiting');
  recovery.reset();
  t.mock.timers.tick(5000);
  fire('error');
  recovery.dispose();
  t.mock.timers.tick(5000);
  assert.deepEqual(requests, []);
});
