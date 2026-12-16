import test from 'node:test';
import assert from 'node:assert/strict';
import { brandItems, productLabels } from '../lib/brands.mjs';

test('named app titles and subscription lists choose real logos', () => {
  assert.deepEqual(productLabels('lower-third', { text: 'T3 Code' }), ['T3 Code']);
  assert.deepEqual(productLabels('mask-reveal', { text: 'OpenBot' }), ['OpenBot']);
  const items = ['ChatGPT Astra', 'Gemini Neon', 'Claude'].map(label => ({ label }));
  assert.deepEqual(productLabels('list', { items }), items);
  assert.equal(productLabels('list', { items: [...items, 'an unrelated point'] }), null);
  assert.equal(productLabels('title', { text: 'Why I switched to Claude' }), null);
});

test('unknown products need a verified image, never a placeholder', async () => {
  await assert.rejects(brandItems(['Unknown product'], '.', '.'), /official icon/);
});

import { motionIssues } from '../lib/motion-edit.mjs';
import { loadMotionIndex } from '../lib/motion-library.mjs';

test('motion audit orders graphics after cuts, independent of placement order or source clock', () => {
  const edit = {
    clips: [{ id: 'a', src: 'A', in: 100, out: 120 }, { id: 'b', src: 'B', in: 0, out: 100 }],
    overlays: [['one', 'A', 105, 'system'], ['three', 'B', 70, 'number'], ['two', 'B', 10, 'system']]
      .map(([id, src, t, template]) => ({ id, at: { src, t }, dur: 4, template })),
  };
  const issues = motionIssues(edit, '.', loadMotionIndex({ save: false }));
  assert.ok(issues.some(i => i.code === 'ADJACENT_TEMPLATE' && i.placementId === 'two'));
});
