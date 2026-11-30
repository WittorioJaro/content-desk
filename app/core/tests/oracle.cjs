// Differential-test oracle: generates random workspaces and records what the JavaScript implementation
// (tests/reference, plus the window's ui/shared modules) computes for them. tests/differential.rs replays every case against the Rust port.
//
//   node app/core/tests/oracle.cjs <reference-dir> <ui/shared-dir> <cases> <seed>   (prints JSON to stdout)
'use strict';
const path = require('node:path');
const ref = path.resolve(process.argv[2]);
const shared = path.resolve(process.argv[3]);
const N = Number(process.argv[4] || 300);
let seed = Number(process.argv[5] || 1) >>> 0;

const M = require(path.join(ref, 'model.js'));
const S = require(path.join(ref, 'sync.js'));
const Doc = require(path.join(shared, 'doc.mjs'));
const Seed = require(path.join(shared, 'cover-seed.mjs'));

function rnd() { seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; seed ^= seed >>> 13; return (seed >>> 0) / 4294967296; }
const pick = (a) => a[Math.floor(rnd() * a.length)];
const maybe = (p = 0.5) => rnd() < p;

const IDS = ['A1', 'B2', 'C3', 'D4', 'E5', 'F6'].map((x) => `00000000-0000-4000-8000-0000000000${x}`);
const TITLES = ['', 'Hello', 'Why streaks fail', 'Zażółć gęślą jaźń', 'Emoji 🚀 title', 'Hello'];
const H = 'ab'.repeat(32);
const BODIES = ['', 'One two three.', '# Head\n\nSome words here, and more!\n---\n![x](wd-image:' + H + '.png)\n## Sub', 'Line one\nLine two\n\nPara two? Yes.', 'déjà vu 🎉 naïve café — “quotes” don’t 2024 3.14'];
const TIMES = [700000000, 700000000.5, 700000001.25, 700000002, 786000000.123456];
const DAYS = ['2026-11-28', '2026-11-29', '2026-11-30'];
const DEVICES = ['DEV-A', 'DEV-B'];

function choice() {
  if (maybe()) return { kind: 'gen', style: Math.floor(rnd() * 6), variant: Math.floor(rnd() * 3), name: pick(['Bloom', 'Waves']), seed: { keywords: ['a', 'b'], sentenceLengths: [3, 5], hash: pick([1, 4294967295, 12345]), wordCount: 7 } };
  const c = { kind: 'image', file: `suggested/X/${pick(['a', 'b', 'c'])}.png`, hash: pick([H, 'cd'.repeat(32)]) };
  if (maybe()) c.name = pick(['Bold', 'Object']);
  if (maybe(0.3)) c.idea = 'idea';
  return c;
}
function slot() {
  const s = {};
  if (maybe()) s.selected = choice();
  if (maybe(0.7)) s.selectedAt = pick(TIMES);
  if (maybe(0.4)) s.suggestions = { at: pick(TIMES), basis: { title: pick(TITLES), words: 3 }, covers: [choice(), choice()].slice(0, 1 + Math.floor(rnd() * 2)), autoRuns: Math.floor(rnd() * 3) };
  return s;
}
function state() {
  const articles = [];
  for (const id of IDS) {
    if (!maybe(0.6)) continue;
    const a = { id, title: pick(TITLES), body: pick(BODIES), created: pick(TIMES), updated: pick(TIMES) };
    if (maybe(0.3)) a.youtube = { title: pick(TITLES), body: pick(BODIES) };
    if (maybe(0.3)) { a.posted = {}; if (maybe()) a.posted.x = pick(TIMES); if (maybe()) a.posted.youtube = pick(TIMES); if (!Object.keys(a.posted).length) delete a.posted; }
    articles.push(a);
  }
  const ideas = [];
  for (const id of IDS.slice(0, 4)) {
    if (!maybe(0.5)) continue;
    const i = { id, text: pick(['idea one', 'Idea two', 'ünïcode']), source: 'x', added: pick(TIMES), done: maybe() };
    if (maybe()) i.updated = pick(TIMES);
    ideas.push(i);
  }
  const tombstones = {};
  for (const id of IDS) if (maybe(0.2)) tombstones[id] = pick(TIMES);
  const covers = {};
  for (const id of IDS) if (maybe(0.4)) { const c = slot(); if (maybe(0.3)) c.youtube = slot(); covers[id] = c; }
  const byDevice = {};
  for (const d of DEVICES) if (maybe()) { byDevice[d] = {}; for (const k of DAYS) if (maybe()) byDevice[d][k] = Math.floor(rnd() * 900); }
  const accountability = { dailyGoal: pick([500, 300, 750]), byDevice };
  if (maybe()) accountability.goalUpdated = pick(TIMES);
  return M.decodeState({ articles, ideas, tombstones, covers, accountability });
}
const bases = (st) => {
  const b = {};
  for (const a of st.articles) if (maybe(0.6)) b[a.id] = maybe(0.7) ? S.fingerprint(a) : '12345678901234567890';
  return b;
};
const str = (v) => M.stableStringify(v);

const cases = [];
for (let n = 0; n < N; n++) {
  const x = state(), y = state(), z = state();
  const bx = bases(x);
  const merged = S.merge(x, y);
  const sm = S.serverMerge(x, y, bx);
  const rec = S.reconcile(z, x, y, bases(z));
  cases.push({
    x: str(x), y: str(y), z: str(z), bx, bz: rec.oldBase,
    merge: str(merged),
    serverMerge: str(sm.state), conflicts: sm.conflicts,
    reconcile: str(rec.state), reconcileBase: rec.base,
    fingerprints: x.articles.map((a) => S.fingerprint(a)),
    conflictIds: x.articles.map((a) => S.conflictID(a)),
    equalXY: S.statesEqual(x, y),
  });
}
// Re-run reconcile with recorded old bases (the closure above didn't keep them).
for (const c of cases) {
  const z = M.decodeState(JSON.parse(c.z)), x = M.decodeState(JSON.parse(c.x)), y = M.decodeState(JSON.parse(c.y));
  const oldBase = bases(z);
  const rec = S.reconcile(z, x, y, oldBase);
  c.bz = oldBase; c.reconcile = str(rec.state); c.reconcileBase = rec.base;
}

const texts = [...BODIES, 'Hello, world. It’s 2026! Écrire — vite.\n\nSecond para', '', '   ', 'a.b.c', '# only heading', 'emoji 🚀🚀 words'];
const words = texts.map((t) => ({ text: t, plain: Doc.plainText(t), count: M.wordCount(t), images: Doc.bodyImages(t) }));
const seeds = TITLES.flatMap((t) => BODIES.map((b) => ({ title: t, body: b, seed: Seed.seedFrom(t, b) })));
const acc = M.decodeState({ accountability: { dailyGoal: 100, byDevice: { A: { '2026-11-25': 50, '2026-11-26': 120, '2026-11-27': 100, '2026-11-29': 300, '2026-11-30': 40 }, B: { '2026-11-30': 70, '2026-10-01': 500 } } } }).accountability;
const asOf = new Date(2026, 10, 30, 12);
const momentum = { streak: M.streak(acc, asOf), best: M.bestStreak(acc), recent: M.recent(acc, 7, asOf), today: M.wordsOn(acc, asOf) };
process.stdout.write(JSON.stringify({ cases, words, seeds, momentum }));
