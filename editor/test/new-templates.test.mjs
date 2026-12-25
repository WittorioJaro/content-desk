import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTemplateFile, validateTemplateRecord } from '../lib/motion-catalog.mjs';
import { loadMotionIndex, materializeMotionGraphic, searchMotionLibrary } from '../lib/motion-library.mjs';
import { renderScene } from '../lib/scene/render.mjs';
import { loadSettings, brandKit } from '../lib/config.mjs';

const SCENES = fileURLToPath(new URL('../scenes/', import.meta.url));
const TEMPLATES = {
  'spec-card': { layer: 'over', query: 'hardware specs of a computer' },
  'chat-bubbles': { layer: 'over', query: 'chat message conversation' },
  'toggle-reset': { layer: 'over', query: 'settings toggle reset' },
  'terminal-stack': { layer: 'full', query: 'stack of tools installed in a console' },
  'packet-loss': { layer: 'full', query: 'connection broken packets dropped' },
  'coin-stack': { layer: 'over', query: 'coins token usage fees piling up' },
  'disk-partition': { layer: 'over', query: 'disk partition for storage' },
};
const IDS = Object.keys(TEMPLATES);

function withTmp(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-templates-'));
  const clean = () => fs.rmSync(dir, { recursive: true, force: true });
  return Promise.resolve().then(() => run(dir)).finally(clean);
}

for (const id of IDS) {
  const file = path.join(SCENES, `${id}.html`);

  test(`${id}: has complete, valid catalog metadata`, () => {
    // parseTemplateFile falls back silently on broken JSON, so parse cd-meta strictly too.
    const meta = JSON.parse(fs.readFileSync(file, 'utf8').match(/<script type="application\/json" id="cd-meta">([\s\S]*?)<\/script>/)[1]);
    const rec = parseTemplateFile(file);
    assert.deepEqual(validateTemplateRecord(rec), { valid: true, errors: [] });
    for (const k of ['layer', 'kind', 'label', 'category', 'family', 'motion', 'duration']) assert.equal(rec[k], meta[k], k);
    assert.equal(rec.layer, TEMPLATES[id].layer);
    assert.equal(rec.faceSafe, rec.layer === 'over');
    assert.ok(rec.description.length > 40);
    assert.ok(rec.tags.length >= 3 && rec.intents.length >= 1);
    for (const k of Object.keys(rec.defaults)) assert.ok(rec.propsSchema[k], `default "${k}" is not in propsSchema`);
    // cdedit refuses a graphic shorter than its last beat + 1.8 s: the defaults must fit.
    const beats = Object.entries(rec.defaults).flatMap(([k, v]) => (/At$/.test(k) ? [v] : k === 'beats' ? v : []));
    assert.ok(Math.max(0, ...beats) + 1.8 <= rec.duration, 'default beats do not fit the duration');
  });

  test(`${id}: is generic, self-contained and deterministic`, () => {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /wiktor|jaro|openbot|homeserver|matfil|content.?desk|writing.?desk|minimac/i, 'personal or project name');
    assert.doesNotMatch(src, /\/Users\/|\/home\/|\/Volumes\/|\/srv\/|file:|[A-Z]:\\/, 'absolute path');
    assert.doesNotMatch(src, /https?:|["'(]\/\/|\bfetch\(|XMLHttpRequest|WebSocket|@import|<link|\ssrc=/i, 'network or external asset');
    assert.doesNotMatch(src, /Math\.random|Date\.now|new Date|setTimeout|setInterval|requestAnimationFrame|repeat:\s*-1/, 'non-deterministic motion');
    assert.doesNotMatch(src, /gsap\.(to|from|fromTo|set)\(/, 'tween outside the timeline');
    assert.match(src, /gsap\.timeline\(\{ paused: true \}\)/);
    assert.match(src, /window\.__timelines = \{ main: tl \}/);
    assert.match(src, /window\.__cdProps/);
    assert.match(src, /window\.__cdMeta/);
    if (TEMPLATES[id].layer === 'over') assert.match(src, /meta\.face/);
  });
}

test('new templates register in the motion index and are found by meaning', () => withTmp((dataDir) => {
  const index = loadMotionIndex({ dataDir });
  for (const id of IDS) {
    assert.equal(index.templates[id]?.source, 'builtin', `${id} is not indexed`);
    const hits = searchMotionLibrary(TEMPLATES[id].query, { index, limit: 3 }).map((h) => h.id);
    assert.equal(hits[0], id, `"${TEMPLATES[id].query}" found ${hits.join(', ')}`);
  }
  for (const k of ['family', 'motion']) assert.equal(new Set(IDS.map((id) => index.templates[id][k])).size, IDS.length, `${k} must be distinct`);
}));

const kit = brandKit(loadSettings());
const hasKit = Object.values(kit.fonts).every((f) => fs.existsSync(f));

test('new templates render cleanly beside a face on either side', { skip: hasKit ? false : 'brand fonts are not installed' }, () => withTmp(async (dir) => {
  const index = loadMotionIndex({ dataDir: dir });
  // Left and right: also the case where the only clear side has the PiP circle in its corner.
  const spots = [
    { side: 'right', face: { x: 0.36, y: 0.42, h: 0.4 }, pipRect: { x: 1520, y: 740, w: 300, h: 300 } },
    { side: 'left', face: { x: 0.64, y: 0.42, h: 0.4 }, pipRect: null },
  ];
  const jobs = IDS.flatMap((id) => (TEMPLATES[id].layer === 'over' ? spots : [null]).map((spot) => ({ id, spot })));
  const run = async ({ id, spot }) => {
    const { entryFile } = materializeMotionGraphic(dir, `${id}-${spot?.side || 'full'}`, id, { index, dataDir: dir });
    const { qa } = await renderScene(path.dirname(entryFile), { kit, id, width: 960, height: 540, fps: 8, duration: 3, face: spot?.face || null, pipRect: spot?.pipRect || null });
    assert.deepEqual(qa.errors, [], id);
    assert.deepEqual(qa.warnings, [], id);
    if (spot) {
      const { x, w } = qa.metrics.bounds;
      assert.equal(x + w / 2 > 960 ? 'right' : 'left', spot.side, `${id} is on the wrong side`);
    }
  };
  const worker = async () => { while (jobs.length) await run(jobs.shift()); };
  await Promise.all([worker(), worker(), worker()]);
}));
