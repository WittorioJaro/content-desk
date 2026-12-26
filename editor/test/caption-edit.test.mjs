// Captions changed by hand (caption-rules.mjs, captions.mjs, caption-edit.mjs): what `{ style }` alone looks like
// stays as it was, and a change survives whatever happens to the cut under it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import * as TL from '../../app/ui/shared/timeline.mjs';
import * as CAP from '../../app/ui/shared/captions.mjs';
import * as ED from '../../app/ui/shared/caption-edit.mjs';
import * as OLD from './fixtures/captions-0.4.mjs';
import { ensureFonts } from '../lib/scene/runtime.mjs';
import { requireBrandKit, loadSettings } from '../lib/config.mjs';

function sample(captions = { style: 'pop' }) {
  const e = TL.emptyEdit({ title: 't', fps: 30, width: 1920, height: 1080 });
  e.sources.A1 = { path: 'a.mov', duration: 100 };
  e.sources.A2 = { path: 'b.mov', duration: 100 };
  e.clips = [{ id: 'c1', src: 'A1', in: 10, out: 20 }, { id: 'c2', src: 'A1', in: 30, out: 40 }, { id: 'c3', src: 'A2', in: 5, out: 9 }];
  if (captions) e.captions = structuredClone(captions);
  return e;
}
const said = 'so today I want to show you how, step by step, we build a quiet little desk app. It took open bot nine months!'.split(' ');
const say = (from, n) => Array.from({ length: n }, (_, i) => ({ w: said[i % said.length], s: +(from + i * 0.3 + (i % 9 === 8 ? 0.2 : 0)).toFixed(3), e: +(from + i * 0.3 + 0.25).toFixed(3) }));
const words = { A1: say(10, 100), A2: say(4, 20) };
const texts = (e) => ED.captionList(e, words).filter((c) => !c.hidden).map((c) => c.text);
const list = (e) => ED.captionList(e, words);
const longOne = (e) => list(e).find((c) => c.words.length >= 4 && c.ranges.length === 1);
const ok = (e) => assert.deepEqual(TL.check(e).errors.filter((m) => /caption/i.test(m)), []);

test('style alone: the same cues, keys and pixels as before captions could be edited', () => {
  ensureFonts(requireBrandKit(loadSettings()));
  const g = { id: 'g1', kind: 'graphic', layer: 'over', scene: 'g/scene.mjs', file: 'g.mov', label: 'g', at: { src: 'A1', t: 12 }, dur: 2.2 };
  for (const style of ['pop', 'karaoke']) for (const overlays of [[], [g]]) {
    const e = sample({ style });
    e.overlays = overlays;
    const now = CAP.captionCues(e, words), was = OLD.captionCues(e, words);
    assert.ok(was.length > 10);
    assert.equal(JSON.stringify(now), JSON.stringify(was));
    const settings = CAP.captionSettings(e);
    assert.equal(CAP.captionBand(now, { settings }), CAP.CAPTION_BAND);
    const a = createCanvas(960, 190), b = createCanvas(960, 190);
    for (let T = 0; T < 24; T += 0.37) {
      assert.equal(CAP.captionKey(now, T), OLD.captionKey(was, T));
      for (const [cv, fn, o] of [[a, CAP.drawCaptions, { settings }], [b, OLD.drawCaptions, { style }]]) {
        cv.getContext('2d').clearRect(0, 0, 960, 190);
        fn(cv.getContext('2d'), T, now, { ...o, scale: 0.5, top: 700 });
      }
      assert.ok(a.data().equals(b.data()), `${style} at ${T}`);
    }
  }
});

test('edited text takes the place of its words, everything around it stays, and it survives recuts', () => {
  const e = sample(), before = list(e), c = before[4];
  const id = ED.setCueText(e, words, c.id, 'Totally different words here');
  ok(e);
  assert.equal(e.captions.cues.length, 1);
  const after = list(e), x = after.find((k) => k.id === id);
  assert.equal(after.length, before.length);
  assert.deepEqual([x.start, x.end], [c.start, c.end], 'same time on screen');
  assert.deepEqual(after.filter((k) => k.auto).map((k) => k.text), before.filter((k) => k !== c).map((k) => k.text));
  // Cut two seconds before it, and split its clip: it moves with its words.
  TL.removeRange(e, 0, 1);
  TL.splitClip(e, x.start + 0.3 - 1);
  const y = list(e).find((k) => k.id === id);
  assert.equal(y.text, 'Totally different words here');
  assert.ok(Math.abs(y.start - (x.start - 1)) < 0.002, `${y.start} vs ${x.start}`);
  // Played twice (a teaser at the start): it's edited there too.
  e.clips.unshift({ id: 't1', src: 'A1', in: 10, out: 20 });
  assert.equal(list(e).filter((k) => k.id === id).length, 2);
  // Cut out: gone without a trace, and back when the cut is undone.
  e.clips = [{ id: 'c2', src: 'A1', in: 30, out: 40 }];
  assert.ok(!list(e).some((k) => k.id === id));
  ok(e);
});

test('word times: kept for the same number of words, from the words that match otherwise', () => {
  const e = sample({ style: 'karaoke' }), c = longOne(e);
  let id = ED.setCueText(e, words, c.id, c.words.map((_, i) => `x${i}`).join(' '));
  assert.deepEqual(list(e).find((k) => k.id === id).words.map((w) => [w.t, w.e]), c.words.map((w) => [w.t, w.e]));
  // One word becomes two: the others keep their time, the two share it.
  const w = c.words.map((k) => k.w);
  id = ED.setCueText(e, words, id, [w[0], 'brand', 'new', ...w.slice(2)].join(' '));
  const x = list(e).find((k) => k.id === id).words;
  assert.equal(x[0].t, c.words[0].t);
  assert.equal(x[1].t, c.words[1].t);
  assert.equal(x[2].e, c.words[1].e);
  assert.deepEqual(x.slice(3).map((k) => k.t), c.words.slice(2).map((k) => k.t));
  for (let i = 1; i < x.length; i++) assert.ok(x[i].t >= x[i - 1].t);
  // Any text at all gives times inside the caption, in order.
  for (const t of ['one', 'a b c d e f g h i j k', `${w.at(-1)} ${w[0]}`]) {
    id = ED.setCueText(e, words, id, t);
    const k = list(e).find((q) => q.id === id);
    assert.equal(k.text, t);
    k.words.forEach((q, i) => assert.ok(q.t >= c.a - 0.001 && q.e <= c.z + 0.001 && (!i || q.t >= k.words[i - 1].t), t));
  }
});

test('partly cut: only what is still said is shown', () => {
  const e = sample({ style: 'karaoke' }), c = longOne(e);
  const id = ED.setCueText(e, words, c.id, c.words.map((w) => w.w.toUpperCase()).join(' '));
  TL.removeRange(e, c.words[2].t - 0.02, c.end + 1);
  const x = list(e).find((k) => k.id === id);
  assert.equal(x.text, c.words.slice(0, 2).map((w) => w.w.toUpperCase()).join(' '));
  assert.ok(x.end <= TL.layout(e).duration);
});

test('split, merge, hide, show and reset', () => {
  const e = sample({ style: 'karaoke' }), before = texts(e), c = longOne(e);
  const [a, b] = ED.splitCue(e, words, c.id, c.words[2].t);
  ok(e);
  let l = list(e);
  assert.equal(l.find((k) => k.id === a).text, c.words.slice(0, 2).map((w) => w.w).join(' '));
  assert.equal(l.find((k) => k.id === b).text, c.words.slice(2).map((w) => w.w).join(' '));
  assert.equal(l.find((k) => k.id === b).words[0].t, c.words[2].t);
  assert.equal(ED.mergeCue(e, words, a), a);
  assert.deepEqual(texts(e), before);
  assert.equal(e.captions.cues.length, 1);
  // Merging across a cut keeps both ranges, and splitting there gives them back.
  const over = list(e), i = over.findIndex((k, n) => k.ranges[0].in < 20 && over[n + 1].ranges[0].in > 20);
  const joined = `${over[i].text} ${over[i + 1].text}`, m = ED.mergeCue(e, words, over[i].id);
  ok(e);
  const x = list(e).find((k) => k.id === m);
  assert.equal(x.text, joined);
  assert.equal(x.ranges.length, 2);
  const halves = ED.splitCue(e, words, m, over[i + 1].a);
  assert.deepEqual(halves.map((id) => list(e).find((k) => k.id === id).text), [over[i].text, over[i + 1].text]);
  // Hidden: nothing there, still listed; shown again it's what it was.
  const h = ED.hideCue(e, words, list(e)[0].id);
  assert.deepEqual(texts(e), before.slice(1));
  assert.ok(!CAP.captionCues(e, words).some((k) => k.start < list(e)[1].start));
  ok(e);
  ED.showCue(e, words, h);
  assert.deepEqual(texts(e), before);
  assert.ok(!e.captions.cues.some((q) => q.id === h), 'and nothing stays stored for it');
  assert.ok(ED.resetCue(e));
  assert.equal(JSON.stringify(e.captions), JSON.stringify({ style: 'karaoke' }));
});

test('timing: stops at the words beside it, stays off the words of others, one at a time', () => {
  const e = sample(), l = list(e), c = l[5];
  const id = ED.setCueTime(e, words, c.id, { end: c.end + 30 });
  ok(e);
  let x = list(e).find((k) => k.id === id);
  assert.ok(x.end > c.end && x.end <= l[6].a + 0.001);
  assert.deepEqual(texts(e), l.map((k) => k.text), 'no word is lost');
  ED.setCueTime(e, words, id, { start: x.start + 0.2, end: x.end + 0.2 });
  ED.setCueTime(e, words, id, { start: -5 });
  x = list(e).find((k) => k.id === id);
  assert.ok(x.start >= l[4].z - 0.001);
  const cues = CAP.captionCues(e, words);
  for (let i = 1; i < cues.length; i++) assert.ok(cues[i].start >= cues[i - 1].end - 1e-9);
  assert.deepEqual(x.words.map((w) => w.t), c.words.map((w) => w.t), 'words light up when they are said');
});

test('a caption of its own where nobody speaks, also over a graphic', () => {
  const e = sample(), quiet = { A1: words.A1.filter((w) => w.s < 12 || w.s > 16), A2: [] };
  const T = 3.5, id = ED.addCue(e, quiet, T, 'Nine months later');
  ok(e);
  const x = ED.captionList(e, quiet).find((k) => k.id === id);
  assert.deepEqual([x.start, x.end, x.text], [T, 5.5, 'Nine months later']);
  e.overlays = [{ id: 'g1', kind: 'title', layer: 'over', file: 'g.mov', label: 'g', at: { src: 'A1', t: 13 }, dur: 3 }];
  assert.ok(CAP.captionCues(e, quiet).some((k) => k.words[0].w === 'Nine'));
  ED.setCueTime(e, quiet, id, { start: 3, end: 5 });
  assert.equal(ED.captionList(e, quiet).find((k) => k.id === id).start, 3);
  // Partly cut out it's shorter; hiding it removes it.
  TL.removeRange(e, 4, 6);
  assert.equal(ED.captionList(e, quiet).find((k) => k.id === id).end, 4);
  ED.hideCue(e, quiet, id);
  assert.equal(e.captions.cues, undefined);
  assert.equal(ED.addCue(e, words, 1), false, 'no room in the middle of a caption');
});

test('fix: everywhere, several words, possessives, edited captions; and undone', () => {
  const e = sample(), auto = texts(e);
  assert.ok(auto.some((t) => /open bot/.test(t)));
  assert.ok(ED.fixWord(e, words, 'open bot', 'OpenBot') > 1);
  ok(e);
  assert.ok(!texts(e).some((t) => /open bot/.test(t)) && texts(e).some((t) => /OpenBot/.test(t)));
  const c = list(e).find((k) => /desk/.test(k.text)), id = ED.setCueText(e, words, c.id, 'my desk, really');
  ED.fixWord(e, words, 'desk', 'Desk');
  assert.equal(list(e).find((k) => k.id === id).text, 'my Desk, really');
  // Correcting the correction changes what it becomes.
  ED.fixWord(e, words, 'OpenBot', 'Open Bot Pro');
  assert.equal(e.captions.fix['open bot'], 'Open Bot Pro');
  const w2 = { A1: [{ w: 'cloud’s', s: 10, e: 10.4 }, { w: 'desk?', s: 10.4, e: 10.8 }] }, f = sample();
  ED.fixWord(f, w2, 'cloud', 'Claude');
  assert.equal(ED.captionList(f, w2)[0].text, "Claude's desk?");
  ED.resetCue(e, id);
  for (const k of Object.keys(e.captions.fix)) ED.fixWord(e, words, k, '');
  assert.deepEqual(texts(e), auto);
  assert.equal(e.captions.fix, undefined);
});

test('off keeps the changes, and is nothing at all when there are none', () => {
  const e = sample();
  ED.setCaptions(e, { on: false });
  assert.equal(e.captions, undefined);
  ED.setCaptions(e, { on: true, style: 'clean', words: 5 });
  const id = ED.setCueText(e, words, list(e)[0].id, 'Hello');
  ED.setCaptions(e, { on: false });
  assert.deepEqual(CAP.captionCues(e, words), []);
  ok(e);
  ED.setCaptions(e, { on: true });
  assert.equal(list(e)[0].id, id);
  assert.ok(list(e).every((c) => c.words.length <= 5));
});

test('check() names what is wrong', () => {
  const bad = (c) => TL.check(sample({ style: 'pop', ...c })).errors.join('\n');
  assert.match(bad({ position: 2 }), /position/);
  assert.match(bad({ size: 9 }), /size/);
  assert.match(bad({ accent: 'red' }), /accent/);
  assert.match(bad({ words: 0 }), /words/);
  assert.match(bad({ fix: { a: '' } }), /fix/);
  assert.match(bad({ cues: [{ id: 'k1', src: 'Z9', in: 1, out: 2, text: 'x' }] }), /k1.*Z9/);
  assert.match(bad({ cues: [{ id: 'k1', src: 'A1', in: 2, out: 1, text: 'x' }] }), /k1.*out/);
  assert.match(bad({ cues: [{ id: 'k1', src: 'A1', in: 1, out: 2, text: '' }] }), /k1.*text/);
  assert.match(bad({ cues: [{ id: 'k1', src: 'A1', in: 1, out: 2, text: 'x' }, { id: 'k1', src: 'A1', in: 3, out: 4, text: 'x' }] }), /duplicate/);
});

test('the band covers everything drawn, whatever the style, place, size and shape of the video', () => {
  ensureFonts(requireBrandKit(loadSettings()));
  const long = { start: 0, end: 4, words: 'An unusually WIDE caption someone typed, long enough to wrap onto more lines than one, gj'.split(' ').map((w, i) => ({ w, t: 0.1 + i * 0.1, e: 0.2 + i * 0.1 })) };
  const one = { start: 4, end: 6, words: [{ w: 'Ågj', t: 4.1, e: 4.5 }] };
  let drawn = 0;
  for (const style of CAP.CAPTION_STYLES) for (const frame of [{ w: 1920, h: 1080 }, { w: 1080, h: 1920 }]) for (const position of ['bottom', 'middle', 'top', 0.06, 0.7, 0.94]) for (const size of [0.5, 1, 2]) {
    const settings = CAP.captionSettings({ captions: { style, position, size } });
    const k = 0.25, W = frame.w * k, H = frame.h * k, cv = createCanvas(W, H), ctx = cv.getContext('2d');
    for (const [cues, times] of [[[long, one], [0.05, 0.12, 1.9, 2.5]], [[one], [4.06, 4.14, 4.16, 5]]]) {
      const band = CAP.captionBand(cues, { settings, frame });
      assert.ok(band.y >= 0 && band.y + band.h <= frame.h);
      for (const T of times) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, W, H);
        CAP.drawCaptions(ctx, T, cues, { settings, frame, scale: k });
        const px = cv.data();
        for (let y = 0; y < H; y++) {
          if (y >= Math.floor(band.y * k) && y < Math.ceil((band.y + band.h) * k)) continue;
          for (let x = 0; x < W; x += 2) if (px[(y * W + x) * 4 + 3] > 6) assert.fail(`${style} ${frame.w} ${position} ${size} at ${T}: ink at ${y / k}, band ${JSON.stringify(band)}`);
        }
        drawn++;
      }
    }
  }
  assert.ok(drawn > 100);
});

test('srt: readable lines with punctuation, also under graphics and with captions off', () => {
  const e = sample();
  ED.setCueText(e, words, list(e)[0].id, 'Hey there,');
  const srt = ED.captionsSrt(e, words);
  assert.match(srt, /^1\n00:00:00,100 --> 00:00:0\d,\d{3}\nHey there, /);
  assert.match(srt.replace(/\n/g, ' '), /how, step by step, we/);
  for (const line of srt.split('\n')) assert.ok(line.length <= 50, line);
  const times = [...srt.matchAll(/(\d\d):(\d\d):(\d\d),(\d{3})/g)].map((m) => +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] >= times[i - 1] - 1e-9);
  const off = sample(null);
  off.overlays = [{ id: 'g1', kind: 'title', layer: 'over', file: 'g.mov', label: 'g', at: { src: 'A1', t: 10 }, dur: 9 }];
  assert.match(ED.captionsSrt(off, words), /so today I want/);
  assert.equal(ED.captionsSrt(off, {}), '');
});
