import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_THEME, themeOf, alpha } from '../../app/ui/shared/theme.mjs';
import { C, cream, orange, ink } from '../lib/scene/api.mjs';

test('the default theme is the look scenes always had', () => {
  assert.deepEqual({ ...DEFAULT_THEME.colors }, { ...C });
  assert.deepEqual(themeOf(null), { colors: { ...C }, fonts: { display: 'Rubik', body: 'Rubik', mono: 'Fira Mono' } });
  for (const [f, k] of [[cream, 'cream'], [orange, 'orange'], [ink, 'ink']]) assert.equal(alpha(C[k], 0.5), f(0.5));
});

test('a kit changes only what it sets, and never with a value that is not a color', () => {
  const t = themeOf({ color: { 'orange-500': { value: '#3366FF' }, 'cream-100': { value: 'red;}' } }, type: { families: { display: "'Space Grotesk', sans-serif" } } });
  assert.equal(t.colors.orange, '#3366ff');
  assert.equal(t.colors.cream, DEFAULT_THEME.colors.cream);
  assert.deepEqual(t.fonts, { display: 'Space Grotesk', body: 'Rubik', mono: 'Fira Mono' });
});
