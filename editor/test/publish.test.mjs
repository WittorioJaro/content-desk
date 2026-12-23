import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyEdit } from '../../app/ui/shared/timeline.mjs';
import { project } from '../lib/config.mjs';
import { getKit, saveKit, draftKit, loadKit, stamp, chapterIssues, readDraft } from '../lib/publish.mjs';

// Two clips of one take: 0-60 and 90-150, so 100 in the take is 70 in the video.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const P = project(root);
  const edit = emptyEdit({ title: 'My video' });
  edit.sources.A1 = { path: 'Recordings/a.mov', duration: 200 };
  edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 60 }, { id: 'c2', src: 'A1', in: 90, out: 150 }];
  const save = () => { fs.mkdirSync(P.edit, { recursive: true }); fs.writeFileSync(P.timeline, JSON.stringify(edit)); };
  save();
  fs.mkdirSync(P.transcripts, { recursive: true });
  // One six-word sentence every 5 seconds, including the part that was cut out.
  const words = [];
  for (let s = 0; s < 200; s += 5) for (let i = 0; i < 6; i++) words.push({ w: i === 5 ? `end${s}.` : `w${s}`, s: s + i * .4, e: s + i * .4 + .3 });
  fs.writeFileSync(path.join(P.transcripts, 'A1.json'), JSON.stringify({ words }));
  return { P, edit, save };
}

test('timestamps read the way YouTube writes them', () => {
  assert.deepEqual([0, 9.99, 83, 3683].map(stamp), ['0:00', '0:09', '1:23', '1:01:23']);
});

test('a draft uses only what is in the cut, and its timestamps follow later cuts', async t => {
  const { P, edit, save } = fixture(t);
  let prompt;
  await draftKit(P, {}, async (_, text) => {
    prompt = text;
    const index = needle => Number(new RegExp(`\\[(\\d+)\\] \\S+ ${needle}`).exec(text)[1]);
    return 'Sure:\n```json\n' + JSON.stringify({ description: ' About it. ', chapters: [
      { passage: 2, title: 'Start' }, { passage: index('w30'), title: 'Middle' }, { passage: index('w35'), title: 'Too close' },
      { passage: index('w100'), title: 'After the cut' }, { passage: 999, title: 'Nowhere' }, { passage: 4 },
    ] }) + '\n```';
  });
  assert.ok(!prompt.includes('w70'), 'the removed part never reaches the agent');
  let kit = await getKit(P);
  assert.equal(kit.chapterText, '0:00 Start\n0:30 Middle\n1:10 After the cut');
  assert.equal(kit.text, 'About it.\n\n0:00 Start\n0:30 Middle\n1:10 After the cut');
  assert.deepEqual(kit.issues, []);
  edit.clips[0].in = 10; // ten seconds off the front
  save();
  kit = await getKit(P);
  assert.equal(kit.chapterText, '0:00 Start\n0:20 Middle\n1:00 After the cut');
  // Archived: the timeline is gone, the last timestamps stay.
  saveKit(P, { description: 'Kept' });
  fs.rmSync(P.edit, { recursive: true });
  kit = await getKit(P);
  assert.equal(kit.chapterText, '0:00 Start\n0:20 Middle\n1:00 After the cut');
  assert.equal(kit.hasTimeline, false);
});

test('typed timestamps are kept, moved and checked', async t => {
  const { P } = fixture(t);
  saveKit(P, { chapterText: '0:00 Intro\n1:10 - Second half\n' });
  assert.deepEqual(loadKit(P).chapters[1].at, { src: 'A1', t: 100 });
  assert.match((await getKit(P)).issues.join(' '), /at least 3/);
  saveKit(P, { chapterText: '0:00 Intro\n0:05 Quick\n1:10 Renamed\n1:55 End' });
  assert.deepEqual(loadKit(P).chapters[2].at, { src: 'A1', t: 100 });
  const { issues } = await getKit(P);
  assert.equal(issues.length, 2, issues.join(' '));
  assert.throws(() => saveKit(P, { chapterText: 'Intro without a time' }), /1:23 Title/);
  assert.equal(loadKit(P).chapters.length, 4, 'a bad line saves nothing');
  assert.match(chapterIssues([{ time: 12, title: 'x' }], 100).join(' '), /0:00/);
});

test('three titles and thumbnails at most, only from the project, one field at a time', async t => {
  const { P } = fixture(t);
  saveKit(P, { titles: ['One', ' Two  words ', ''] });
  saveKit(P, { thumbnails: ['Publish/a.png'] });
  const kit = await getKit(P);
  assert.deepEqual(kit.titles, ['One', 'Two words', '']);
  assert.equal(kit.thumbnails[0].size, null, 'a missing image is reported, not hidden');
  assert.throws(() => saveKit(P, { titles: ['1', '2', '3', '4'] }), /up to 3/);
  for (const bad of ['../x.png', '/etc/passwd', 'Publish/../../x']) assert.throws(() => saveKit(P, { thumbnails: [bad] }), /project folder/);
});

test('unusable agent answers change nothing', async t => {
  const { P } = fixture(t);
  saveKit(P, { description: 'Mine' });
  for (const reply of ['Sorry, I can’t.', '{"description": ""}', '{"chapters": []}']) {
    await assert.rejects(draftKit(P, {}, async () => reply), /Try again/);
  }
  assert.equal(loadKit(P).description, 'Mine');
  assert.deepEqual(readDraft('{"description":"x","chapters":[{"passage":0,"title":"Only one"}]}', [{ out: 0, src: 'A1', t: 0 }], 60).chapters, []);
});
