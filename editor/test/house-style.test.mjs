import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  HOUSE_STYLE,
  defaultStyleFields,
  resolveStyle,
  isStylePath,
  inspectHouseStyle,
  recordStyleOverride,
  resetToHouseStyle,
} from '../../app/ui/shared/house-style.mjs';
import { emptyEdit, check } from '../../app/ui/shared/timeline.mjs';
import { loadSettings } from '../lib/config.mjs';

const CDEDIT = path.resolve(import.meta.dirname, '../bin/cdedit.mjs');

function baseEdit() {
  const e = emptyEdit({ title: 'Test', fps: 30, width: 1920, height: 1080 });
  e.sources.A1 = { path: 'Recordings/TAKE_1/TAKE_1.mov', duration: 30, fps: 30, width: 1920, height: 1080 };
  e.clips = [{ id: 'c1', src: 'A1', in: 0, out: 10 }];
  return e;
}

function runCli(dir, args, env = {}) {
  return spawnSync('node', [CDEDIT, ...args, '--project', dir], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('default edit matches versioned house style and passes check cleanly', () => {
  const e = baseEdit();
  assert.deepEqual(e.houseStyle, { version: HOUSE_STYLE.version });
  assert.deepEqual(e.grade, { look: HOUSE_STYLE.grade.look, strength: HOUSE_STYLE.grade.strength });
  assert.deepEqual(e.audio, { preset: HOUSE_STYLE.audio.preset, lufs: HOUSE_STYLE.audio.lufs, truePeak: HOUSE_STYLE.audio.truePeak });

  const st = inspectHouseStyle(e);
  assert.equal(st.conforms, true);
  assert.equal(st.matchesHouse, true);
  assert.equal(st.deviations.length, 0);

  const r = check(e);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
});

test('silent drift from house style fails check() across grade, audio, and color corrections', () => {
  const cases = [
    (e) => { e.grade.look = 'clean'; },
    (e) => { e.grade.strength = 0.3; },
    (e) => { e.audio.preset = 'neutral'; },
    (e) => { e.audio.lufs = -16; },
    (e) => { e.audio.truePeak = -2; },
    (e) => { e.sources.A1.correct = { exposure: 0.25 }; },
    (e) => {
      e.overlays.push({ id: 'b1', kind: 'broll', layer: 'full', file: 'b.mp4', at: { src: 'A1', t: 1 }, dur: 2, label: 'B', correct: { temp: -0.2 } });
    },
  ];
  for (const mutate of cases) {
    const e = baseEdit();
    mutate(e);
    const st = inspectHouseStyle(e);
    assert.equal(st.conforms, false, 'drifted edit must not conform');
    assert.equal(st.unrecorded.length, 1);
    const r = check(e);
    assert.ok(r.errors.some((m) => m.includes('house style drift')), `check() must fail on drift: ${JSON.stringify(r.errors)}`);
  }
});

test('explicitly recorded override passes check() with a visible warning and reset restores house style', () => {
  const e = baseEdit();
  e.grade.strength = 0.3;
  recordStyleOverride(e, 'grade.strength', 0.3, 'User brief explicitly asked for subtle look');

  const st = inspectHouseStyle(e);
  assert.equal(st.conforms, true);
  assert.equal(st.matchesHouse, false);
  assert.equal(st.deviations.length, 1);
  assert.equal(st.deviations[0].overridden, true);
  assert.equal(st.deviations[0].reason, 'User brief explicitly asked for subtle look');

  const r = check(e);
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => w.includes('house style override') && w.includes('grade.strength') && w.includes('subtle look')));

  // Reset restores exact house defaults and clears styleOverrides
  resetToHouseStyle(e);
  assert.equal(e.styleOverrides, undefined);
  assert.equal(inspectHouseStyle(e).matchesHouse, true);
  assert.deepEqual(check(e).errors, []);
  assert.deepEqual(check(e).warnings, []);
});

test('resolveStyle falls back to HOUSE_STYLE and stale editor.json cannot drift house defaults', () => {
  const resolved = resolveStyle({ grade: {}, audio: {} });
  assert.deepEqual(resolved.grade, { look: HOUSE_STYLE.grade.look, strength: HOUSE_STYLE.grade.strength });
  assert.deepEqual(resolved.audio, { preset: HOUSE_STYLE.audio.preset, lufs: HOUSE_STYLE.audio.lufs, truePeak: HOUSE_STYLE.audio.truePeak });
  assert.ok(isStylePath('grade.strength'));
  assert.ok(isStylePath('audio.preset'));
  assert.ok(isStylePath('sources.A1.correct.exposure'));
  assert.ok(!isStylePath('title'));

  // Stale editor.json trying to override house look/audio must be ignored by loadSettings()
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-home-'));
  const prev = process.env.CONTENT_DESK_HOME;
  try {
    fs.writeFileSync(path.join(tmpHome, 'editor.json'), JSON.stringify({
      defaults: { look: 'none', lookStrength: 0.1, audioPreset: 'none', lufs: -20, truePeak: -3, pace: 'natural' },
    }));
    process.env.CONTENT_DESK_HOME = tmpHome;
    const s = loadSettings();
    assert.equal(s.defaults.look, HOUSE_STYLE.grade.look);
    assert.equal(s.defaults.lookStrength, HOUSE_STYLE.grade.strength);
    assert.equal(s.defaults.audioPreset, HOUSE_STYLE.audio.preset);
    assert.equal(s.defaults.lufs, HOUSE_STYLE.audio.lufs);
    assert.equal(s.defaults.truePeak, HOUSE_STYLE.audio.truePeak);
    assert.equal(s.defaults.pace, 'natural');
  } finally {
    if (prev === undefined) delete process.env.CONTENT_DESK_HOME;
    else process.env.CONTENT_DESK_HOME = prev;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('cdedit CLI blocks silent style overrides, records explicit overrides, and enforces on check/style', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-style-cli-'));
  try {
    fs.mkdirSync(path.join(dir, 'Recordings', 'TAKE_1'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'Edit'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Recordings', 'TAKE_1', 'TAKE_1.mov'), 'stub');
    const editPath = path.join(dir, 'Edit', 'edit.json');
    fs.writeFileSync(editPath, JSON.stringify(baseEdit(), null, 2));

    // 1. Silent override refused
    const silent = runCli(dir, ['set', 'grade.strength=0.3']);
    assert.notEqual(silent.status, 0);
    assert.match(silent.stderr, /locked to the house style/);
    assert.equal(JSON.parse(fs.readFileSync(editPath, 'utf8')).grade.strength, HOUSE_STYLE.grade.strength);

    // 2. --override without --reason refused
    const noReason = runCli(dir, ['set', 'grade.strength=0.3', '--override']);
    assert.notEqual(noReason.status, 0);
    assert.match(noReason.stderr, /--reason/);

    // 3. Explicit --override --reason succeeds and records override
    const ok = runCli(dir, ['set', 'grade.strength=0.3', '--override', '--reason', 'User requested subtle grade']);
    assert.equal(ok.status, 0, ok.stderr);
    const saved = JSON.parse(fs.readFileSync(editPath, 'utf8'));
    assert.equal(saved.grade.strength, 0.3);
    assert.equal(saved.styleOverrides['grade.strength'].reason, 'User requested subtle grade');
    assert.equal(saved.styleOverrides['grade.strength'].house, HOUSE_STYLE.grade.strength);

    // 4. cdedit style and cdedit check surface the override cleanly (exit 0)
    const stCmd = runCli(dir, ['style']);
    assert.equal(stCmd.status, 0);
    assert.match(stCmd.stdout, /override: grade\.strength = 0\.3/);
    const chk = runCli(dir, ['check']);
    assert.equal(chk.status, 0);
    assert.match(chk.stdout, /house style override: grade\.strength/);

    // 5. Manually corrupting edit.json (simulating silent drift) fails both cdedit style and cdedit check
    saved.audio.preset = 'none';
    fs.writeFileSync(editPath, JSON.stringify(saved, null, 2));
    const chkDrift = runCli(dir, ['check']);
    assert.equal(chkDrift.status, 2);
    assert.match(chkDrift.stdout, /house style drift: audio\.preset/);
    const stDrift = runCli(dir, ['style']);
    assert.equal(stDrift.status, 2);
    assert.match(stDrift.stdout, /drift: audio\.preset/);

    // 6. cdedit style reset restores house style and clears overrides
    const reset = runCli(dir, ['style', 'reset']);
    assert.equal(reset.status, 0);
    const after = JSON.parse(fs.readFileSync(editPath, 'utf8'));
    assert.deepEqual(after.grade, defaultStyleFields().grade);
    assert.deepEqual(after.audio, defaultStyleFields().audio);
    assert.equal(after.styleOverrides, undefined);
    assert.equal(runCli(dir, ['check']).status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Standard measures zoom spacing on the edited timeline and leaves explicit revisions alone', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'standard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'Edit');
  fs.mkdirSync(dir);
  const edit = baseEdit();
  edit.sources.A1.duration = 180;
  edit.clips.push({ id: 'c2', src: 'A1', in: 100, out: 175 });
  fs.writeFileSync(path.join(dir, 'edit.json'), JSON.stringify(edit));
  const brief = path.join(dir, 'brief.md');
  fs.writeFileSync(brief, '# Edit brief\n\nStyle: **standard** (old brief)');
  const zoom = time => runCli(root, ['zoom', '--at', 'A1@' + time, '--style', 'punch']);
  assert.equal(zoom(5).status, 0);
  assert.match(zoom(101).stderr, /45 seconds/);
  assert.equal(zoom(140).status, 0);
  fs.writeFileSync(brief, '**Revision**\nAdd a zoom here');
  assert.equal(zoom(101).status, 0);
});
