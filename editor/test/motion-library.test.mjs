import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MOTION_CATEGORIES,
  buildMotionIndex,
  loadMotionIndex,
  listMotionTemplates,
  getMotionTemplate,
  searchMotionLibrary,
  pickMotionTemplate,
  planMotionSequence,
  MotionVarietyTracker,
  auditMotionVariety,
  auditEditMotionVariety,
  extractEditMotionPlacements,
  loadMotionUsage,
  recordMotionUsage,
  resetMotionUsage,
  materializeMotionGraphic,
  validateTemplateRecord,
  indexFile,
} from '../lib/motion-library.mjs';
import { renderScene } from '../lib/scene/render.mjs';
import { loadSettings, brandKit } from '../lib/config.mjs';
import { emptyEdit } from '../../app/ui/shared/timeline.mjs';

const NEW_TEMPLATES = [
  'funnel',
  'growth-curve',
  'bar-compare',
  'gauge-ring',
  'metric-split',
  'pipeline',
  'delegation-tree',
  'contrast-shift',
  'prompt-card',
  'transfer',
  'status-monitor',
  'badge-callout',
];

function mkTmp(prefix = 'cdedit-motion-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('indexes all built-in + new templates with valid schema, caches cleanly, and detects custom overrides', () => {
  const dataDir = mkTmp('motion-data-');
  const customDir = mkTmp('motion-custom-');
  try {
    const ix = buildMotionIndex({ dataDir });
    assert.ok(ix.count >= 27, `expected at least 27 indexed templates, got ${ix.count}`);
    assert.equal(ix.templates['html-starter'], undefined, 'html-starter must not be indexed');
    assert.ok(fs.existsSync(indexFile(dataDir)), 'index.json should be persisted');

    // Every single category has at least 2 distinct templates for variety
    for (const cat of MOTION_CATEGORIES) {
      const inCat = listMotionTemplates({ index: ix, category: cat });
      assert.ok(inCat.length >= 2, `category "${cat}" should have >= 2 templates, got ${inCat.length}`);
    }

    // Every new template is present and passes record validation
    for (const id of NEW_TEMPLATES) {
      const tpl = getMotionTemplate(id, { index: ix });
      assert.ok(tpl, `missing new template "${id}"`);
      const v = validateTemplateRecord(tpl);
      assert.equal(v.valid, true, `invalid template "${id}": ${v.errors.join(', ')}`);
      assert.ok(tpl.tags.length >= 3, `${id} should have descriptive tags`);
      assert.ok(tpl.intents.length >= 1, `${id} should have intents`);
    }

    // Cached load returns exact same builtAt & fingerprint
    const cached = loadMotionIndex({ dataDir });
    assert.equal(cached.fingerprint, ix.fingerprint);
    assert.equal(cached.builtAt, ix.builtAt);

    // Adding a custom template to an extra dir invalidates fingerprint and indexes it
    const customFile = path.join(customDir, 'custom-kpi.html');
    fs.writeFileSync(customFile, `<!doctype html>
<!-- Custom KPI card -->
<html><head><script type="application/json" id="cd-meta">{"duration":4,"layer":"full","category":"metric","family":"custom-kpi","motion":"slide-pop","tags":["kpi","revenue","custom"],"intents":["quarterly revenue kpi"],"defaults":{"text":"$42k"}}</script></head><body></body></html>`);
    const ix2 = loadMotionIndex({ dataDir, dirs: [customDir] });
    assert.notEqual(ix2.fingerprint, ix.fingerprint);
    assert.equal(ix2.templates['custom-kpi']?.source, 'custom');
    assert.equal(ix2.templates['custom-kpi']?.category, 'metric');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(customDir, { recursive: true, force: true });
  }
});

test('searchMotionLibrary ranks relevant templates across intents, synonyms, and filters', () => {
  const dataDir = mkTmp('motion-search-');
  try {
    const ix = buildMotionIndex({ dataDir, save: false });

    const cases = [
      ['conversion funnel leads drop-off', 'funnel'],
      ['growth over time trajectory curve', 'growth-curve'],
      ['hours saved comparison across workflows', 'bar-compare'],
      ['percentage completion gauge ring', 'gauge-ring'],
      ['cost drop before versus after speedup', 'metric-split'],
      ['step by step horizontal workflow pipeline', 'pipeline'],
      ['orchestrator delegating to parallel agents tree', 'delegation-tree'],
      ['stop manual work start systems reframe myth', 'contrast-shift'],
      ['cli terminal command prompt card', 'prompt-card'],
      ['files backup transfer between server hubs', 'transfer'],
      ['always on 24/7 uptime server reliable', 'status-monitor'],
      ['compact corner badge overlay fact', 'badge-callout'],
    ];

    for (const [query, expectedId] of cases) {
      const hits = searchMotionLibrary(query, { index: ix, limit: 5 });
      assert.ok(hits.length > 0, `expected hits for "${query}"`);
      assert.equal(hits[0].id, expectedId, `query "${query}" ranked ${hits[0].id} instead of ${expectedId} (top3: ${hits.slice(0, 3).map((h) => `${h.id}:${h.score}`).join(', ')})`);
    }

    // Hard filters: layer='over' + faceSafe=true only returns face-safe overlays
    const overHits = searchMotionLibrary('tool name', { index: ix, layer: 'over', faceSafe: true, limit: 10 });
    assert.ok(overHits.length >= 3);
    assert.ok(overHits.every((h) => h.template.layer === 'over' && h.template.faceSafe));

    // Exclude IDs removes excluded template cleanly
    const noFunnel = searchMotionLibrary('conversion funnel', { index: ix, excludeIds: ['funnel'], limit: 5 });
    assert.ok(!noFunnel.some((h) => h.id === 'funnel'));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('planMotionSequence is strictly deterministic and avoids template, family, and motion repetition', () => {
  const dataDir = mkTmp('motion-plan-');
  try {
    const ix = buildMotionIndex({ dataDir, save: false });

    // 5 consecutive metric/cost beats + 4 consecutive emphasis beats + 3 consecutive overlay beats
    const beats = [
      { id: 'g1', at: 15, query: 'monthly cost metric number', layer: 'full' },
      { id: 'g2', at: 40, query: 'hours saved metric comparison', layer: 'full' },
      { id: 'g3', at: 65, query: 'automation percentage metric', layer: 'full' },
      { id: 'g4', at: 90, query: 'growth metric trend over time', layer: 'full' },
      { id: 'g5', at: 115, query: 'leads conversion metric funnel', layer: 'full' },
      { id: 'g6', at: 140, query: 'key headline punchline emphasis', layer: 'full' },
      { id: 'g7', at: 165, query: 'key headline punchline emphasis', layer: 'full' },
      { id: 'g8', at: 190, query: 'key headline punchline emphasis', layer: 'full' },
      { id: 'g9', at: 215, query: 'key headline punchline emphasis', layer: 'full' },
      { id: 'g10', at: 240, query: 'tool name speaker', layer: 'over' },
      { id: 'g11', at: 265, query: 'tool name speaker', layer: 'over' },
      { id: 'g12', at: 290, query: 'tool name speaker', layer: 'over' },
    ];

    const planA = planMotionSequence(beats, { index: ix, seed: 'video-episode-42', useHistory: false });
    const planB = planMotionSequence(beats, { index: ix, seed: 'video-episode-42', useHistory: false });

    // Strict determinism: identical inputs -> identical template ids, scores, and audit
    assert.deepEqual(
      planA.assignments.map((a) => [a.graphicId, a.templateId, a.score]),
      planB.assignments.map((a) => [a.graphicId, a.templateId, a.score]),
    );

    // Zero back-to-back exact template repeats, zero adjacent visual-family repeats, zero adjacent motion repeats
    for (let i = 1; i < planA.assignments.length; i++) {
      const prev = planA.assignments[i - 1];
      const cur = planA.assignments[i];
      assert.notEqual(cur.templateId, prev.templateId, `back-to-back template repeat at ${cur.graphicId}: ${cur.templateId}`);
      assert.notEqual(cur.template.family, prev.template.family, `back-to-back family repeat at ${cur.graphicId}: ${cur.template.family}`);
      assert.notEqual(cur.template.motion, prev.template.motion, `back-to-back motion repeat at ${cur.graphicId}: ${cur.template.motion}`);
    }

    // High variety across the 4 identical emphasis beats (all 4 should be distinct!)
    const emphasisIds = planA.assignments.slice(5, 9).map((a) => a.templateId);
    assert.equal(new Set(emphasisIds).size, 4, `expected 4 distinct emphasis templates, got ${emphasisIds.join(', ')}`);

    // All 3 identical overlay beats should be distinct!
    const overlayIds = planA.assignments.slice(9, 12).map((a) => a.templateId);
    assert.equal(new Set(overlayIds).size, 3, `expected 3 distinct overlay templates, got ${overlayIds.join(', ')}`);

    assert.equal(planA.audit.ok, true, `plan audit should pass cleanly: ${JSON.stringify(planA.audit.issues)}`);
    assert.ok(planA.audit.score >= 90, `expected high variety score, got ${planA.audit.score}`);

    // Different seeds rotate ties deterministically on open/ambiguous queries
    const tiedBeats = [
      { id: 't1', category: 'emphasis', layer: 'full' },
      { id: 't2', category: 'metric', layer: 'full' },
    ];
    const seenFirst = new Set();
    for (let k = 0; k < 12; k++) {
      const p = planMotionSequence(tiedBeats, { index: ix, seed: `project-${k}`, useHistory: false });
      seenFirst.add(p.assignments[0].templateId);
    }
    assert.ok(seenFirst.size >= 3, `different project seeds should rotate ties across templates, only saw: ${[...seenFirst].join(', ')}`);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('cross-project usage history steers subsequent videos to fresh templates deterministically', () => {
  const dataDir = mkTmp('motion-history-');
  try {
    const ix = buildMotionIndex({ dataDir });
    resetMotionUsage({ dataDir });

    const p1 = pickMotionTemplate({ category: 'emphasis', layer: 'full' }, { index: ix, seed: 'same-seed', useHistory: true, dataDir });
    recordMotionUsage(p1.id, { project: 'Episode-1', graphicId: 'g1', dataDir });

    const usage = loadMotionUsage({ dataDir });
    assert.equal(usage.templates[p1.id].uses, 1);
    assert.equal(usage.lastProject, 'Episode-1');

    // Even with the exact same seed & query, next project avoids the just-used template
    const p2 = pickMotionTemplate({ category: 'emphasis', layer: 'full' }, { index: ix, seed: 'same-seed', useHistory: true, dataDir });
    assert.notEqual(p2.id, p1.id, `expected cross-project freshness to rotate away from ${p1.id}`);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('auditEditMotionVariety flags adjacent repeats, window repeats, and high concentration with alternatives', () => {
  const dataDir = mkTmp('motion-audit-');
  try {
    const ix = buildMotionIndex({ dataDir, save: false });
    const edit = emptyEdit({ title: 'Repetitive Edit' });
    edit.overlays = [
      { id: 'g1', kind: 'graphic', layer: 'full', template: 'number', at: { src: 'A1', t: 10 }, dur: 4 },
      { id: 'g2', kind: 'graphic', layer: 'full', template: 'number', at: { src: 'A1', t: 25 }, dur: 4 },
      { id: 'g3', kind: 'graphic', layer: 'full', template: 'kinetic-title', at: { src: 'A1', t: 45 }, dur: 3.5 },
      { id: 'g4', kind: 'graphic', layer: 'full', template: 'number', at: { src: 'A1', t: 60 }, dur: 4 },
    ];

    const placements = extractEditMotionPlacements(edit, { index: ix });
    assert.equal(placements.length, 4);

    const audit = auditEditMotionVariety(edit, { index: ix });
    assert.equal(audit.ok, false);
    assert.ok(audit.issues.some((i) => i.code === 'ADJACENT_TEMPLATE' && i.placementId === 'g2'));
    assert.ok(audit.issues.some((i) => i.code === 'WINDOW_TEMPLATE_REPEAT' && i.placementId === 'g4'));
    assert.ok(audit.issues.some((i) => i.code === 'HIGH_CONCENTRATION' && i.template === 'number'));

    for (const issue of audit.issues) {
      assert.ok(issue.alternatives.length >= 2, `issue ${issue.code} should suggest concrete alternatives`);
      assert.ok(!issue.alternatives.includes(issue.template), 'alternatives must not include the repeated template');
    }

    // Hydrating a tracker from the repetitive edit prevents pickMotionTemplate from picking 'number' next
    const nextPick = pickMotionTemplate('metric number stat', { index: ix, edit, seed: 'Repetitive Edit', at: 75 });
    assert.notEqual(nextPick.id, 'number', 'picker hydrated from edit.overlays must avoid repeating number');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('materializeMotionGraphic creates cdedit-compatible graphic folders and all 12 new templates pass real render + QA', async () => {
  const kit = brandKit(loadSettings());
  const hasKit = Object.values(kit.fonts).every(file => fs.existsSync(file));
  const projectDir = mkTmp('motion-render-proj-');
  const dataDir = mkTmp('motion-render-data-');

  try {
    const ix = buildMotionIndex({ dataDir });
    const mjsTemplates = ['transfer', 'status-monitor'];
    const htmlTemplates = NEW_TEMPLATES.filter((id) => !mjsTemplates.includes(id));

    // Materialize every new template and verify scene.json & entry files
    for (let i = 0; i < NEW_TEMPLATES.length; i++) {
      const tplId = NEW_TEMPLATES[i];
      const mat = materializeMotionGraphic(projectDir, `g${i + 1}`, tplId, {
        index: ix,
        recordUsage: true,
        projectTitle: 'VerifyProject',
        dataDir,
      });
      assert.ok(fs.existsSync(mat.entryFile), `entryFile missing for ${tplId}`);
      assert.ok(fs.existsSync(mat.sceneJsonPath), `scene.json missing for ${tplId}`);
      assert.equal(mat.cfg.template, tplId);
      assert.equal(mat.cfg.motionMeta.category, ix.templates[tplId].category);
    }

    if (!hasKit) {
      // Without local brand kit assets, skip full video render check cleanly
      return;
    }

    // Real render + deterministic pixel/motion/purity QA for BOTH new .mjs scenes
    for (const tplId of mjsTemplates) {
      const idx = NEW_TEMPLATES.indexOf(tplId) + 1;
      const dir = path.join(projectDir, 'Edit', 'graphics', `g${idx}`);
      const info = await renderScene(dir, {
        kit,
        id: tplId,
        width: 960,
        height: 540,
        fps: 10,
        duration: 3.0,
      });
      assert.deepEqual(info.qa.errors, [], `${tplId} QA errors: ${info.qa.errors.join('; ')}`);
      assert.ok(info.qa.metrics.motionDiff > 0, `${tplId} must animate`);
      assert.ok(fs.existsSync(path.join(dir, 'sheet.jpg')));
      assert.ok(fs.existsSync(path.join(dir, 'poster.jpg')));
    }

    // Real clock-frozen Playwright Chromium render + purity/motion/QA for ALL 10 new .html templates
    for (const tplId of htmlTemplates) {
      const idx = NEW_TEMPLATES.indexOf(tplId) + 1;
      const dir = path.join(projectDir, 'Edit', 'graphics', `g${idx}`);
      const isOver = ix.templates[tplId].layer === 'over';
      const info = await renderScene(dir, {
        kit,
        id: tplId,
        width: 960,
        height: 540,
        fps: 8,
        duration: 3.0,
        face: isOver ? { x: 0.52, y: 0.44, h: 0.28 } : null,
        pipRect: isOver ? { x: 1520, y: 740, w: 300, h: 300 } : null,
      });
      assert.deepEqual(info.qa.errors, [], `${tplId} QA errors: ${info.qa.errors.join('; ')}`);
      assert.equal(info.qa.warnings.filter((w) => w.includes('FACE_OVERLAP') || w.includes('PIP_OVERLAP') || w.includes('EDGE_CLIP')).length, 0, `${tplId} layout QA warnings: ${info.qa.warnings.join('; ')}`);
      assert.ok(info.qa.metrics.motionDiff > 0, `${tplId} must animate`);
      assert.ok(fs.existsSync(path.join(dir, 'sheet.jpg')));
      assert.ok(fs.existsSync(path.join(dir, 'poster.jpg')));
    }
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
