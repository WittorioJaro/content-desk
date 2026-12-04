'use strict';
// Seeds a demo workspace (a 6-day streak, three pieces, sparks and taste rules) for screenshots and traces.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { png } = require('./png');

module.exports = function seed(home, { covers = true } = {}) {
  const REF = 978307200;
  const ref = (ms) => ms / 1000 - REF;
  const day = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const history = {};
  for (let i = 1; i <= 6; i++) history[day(i)] = 520 + i * 37;
  for (let i = 9; i <= 40; i++) if (i % 3) history[day(i)] = (i * 97) % 800;
  history[day(0)] = 380;
  const t = Date.now();
  // An image placed in the first piece (stored by content hash, like the app does).
  const photo = png(900, 420, [40, 90, 120]);
  const photoHash = crypto.createHash('sha256').update(photo).digest('hex');
  fs.mkdirSync(path.join(home, 'images'), { recursive: true });
  fs.writeFileSync(path.join(home, 'images', `${photoHash}.png`), photo);
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({
    articles: [
      { id: 'A0000000-0000-4000-8000-000000000001', title: 'The quiet discipline of small streaks', created: ref(t - 864e5 * 3), updated: ref(t - 60000),
        body: 'Most habits fail in the second week. Not on the first day, when everything is new and the intention is bright, but somewhere around day nine, when the novelty has worn thin and the results have not arrived yet.\n\n# Motivation is weather\n\nThe trick is not motivation. Motivation is weather. The trick is making the smallest version of the habit so easy that skipping it feels stranger than doing it.\n\n' + `![](wd-image:${photoHash}.png)` + '\n\n## A page a day\n\nFive hundred words is not a lot. It is a page. It is twenty minutes of honest attention.\n---\nWrite tomorrow, too.' },
      { id: 'A0000000-0000-4000-8000-000000000002', title: 'Notes on minimal covers', created: ref(t - 864e5 * 6), updated: ref(t - 864e5 * 2),
        body: 'A cover should work at thumbnail size. Shape before detail. One accent colour, used once.',
        youtube: { title: 'Minimal covers, explained', body: 'Hook: the thumbnail is the title.\n\nB-roll of cover sketches.' },
        posted: { x: ref(t - 864e5 * 2), youtube: ref(t - 864e5) } },
      { id: 'A0000000-0000-4000-8000-000000000004', title: 'Why I stopped tracking everything', created: ref(t - 864e5 * 12), updated: ref(t - 864e5 * 5),
        body: 'For a year I logged every hour. Then I stopped, and wrote more.', posted: { x: ref(t - 864e5 * 5) } },
      { id: 'A0000000-0000-4000-8000-000000000003', title: '', created: ref(t - 864e5 * 9), updated: ref(t - 864e5 * 8), body: 'Half an idea about cities and walking.' },
    ],
    ideas: [
      { id: 'B0000000-0000-4000-8000-000000000001', text: 'Amazon cut 14,000 jobs and the stock went up.', source: 'Elon', added: ref(t - 3600e3), done: false,
        spark: { status: 'new', sparkType: 'data-vs-story', theme: 'Work', context: 'Investors increasingly reward layoffs as a sign of “efficiency”, even at profitable companies.',
          question: 'Have layoffs become something companies announce to please investors? Do you buy that?', source: 'https://www.reuters.com/business/amazon-layoffs' } },
      { id: 'B0000000-0000-4000-8000-000000000002', text: 'Zapier’s own docs quietly stopped calling it “no-code”.', source: 'Elon', added: ref(t - 3600e3 + 1), done: false,
        spark: { status: 'new', sparkType: 'quietly-changed', theme: 'Automation', wildcard: true, context: 'The 2023 docs said anyone could build without code. This year’s pages talk about “builders” and code steps.',
          question: 'Was no-code ever real, or just a phase of the marketing?', source: 'https://zapier.com/blog' } },
      { id: 'B0000000-0000-4000-8000-000000000003', text: 'Agencies are dead.', source: 'ideas-2026-11-21.md', added: ref(t - 864e5 * 2), done: false,
        spark: { status: 'backlog', sparkType: 'my-own-note' } },
      { id: 'B0000000-0000-4000-8000-000000000004', text: 'Two founders say AI agents replaced their ops hire; their job boards say otherwise.', source: 'Elon', added: ref(t - 864e5 * 2), done: false, updated: ref(t - 864e5),
        spark: { status: 'backlog', sparkType: 'disagreement', theme: 'AI agents at work', rating: 'fire', ratedAt: ref(t - 864e5), reason: 'I’ve seen both sides of this in client work',
          context: 'Both posted the same week. One hired two ops people a month later.', question: 'Who’s telling the truth, the post or the job board?', source: 'https://news.ycombinator.com/item?id=1' } },
      { id: 'B0000000-0000-4000-8000-000000000005', text: 'Most “AI automation” demos break on the second real invoice.', source: 'Elon', added: ref(t - 864e5 * 5), done: true, updated: ref(t - 864e5 * 3),
        spark: { status: 'dropped', sparkType: 'niche-take', rating: 'meh', ratedAt: ref(t - 864e5 * 4), reason: 'good topic, boring angle', makeItFire: 'a specific demo with a name',
          question: 'Have you seen one survive a month?', context: 'Practitioners on r/automation keep posting the same failure.', source: 'https://reddit.com/r/automation' } },
      { id: 'B0000000-0000-4000-8000-000000000006', text: 'Logging every hour made me write less.', source: 'Elon', added: ref(t - 864e5 * 13), done: true, updated: ref(t - 864e5 * 5),
        spark: { status: 'published', sparkType: 'my-own-note', rating: 'fire', ratedAt: ref(t - 864e5 * 12), reason: 'personal stakes', piece: 'A0000000-0000-4000-8000-000000000004',
          question: 'Last month you wrote “tracking is procrastination”. Want to argue that?', publishedLink: 'https://x.com/i/status/1', result: '8.2k views, 31 replies. Easy to write.' } },
    ],
    taste: { by: 'Elon', updated: ref(t - 864e5 * 6), text: '- Prefers personal stakes over industry news.\n- Rejects anything that needs a chart to make sense.\n- Contrarian takes only work when there’s a clear villain.' },
    accountability: { dailyGoal: 500, byDevice: { 'SHOT-DEVICE': history } },
    tombstones: {},
  }));
  // Real Codex-painted covers for the first piece (fixtures/covers), so traces show the real thing.
  if (covers) {
    const id = 'A0000000-0000-4000-8000-000000000001';
    const dir = path.join(home, 'covers', 'suggested', id);
    fs.mkdirSync(dir, { recursive: true });
    const names = ['Bold', 'Atmosphere', 'Object'];
    const list = names.map((name, i) => {
      // Real Codex-painted covers when the (untracked) fixtures are present, otherwise plain stand-ins.
      const fixture = path.join(__dirname, 'fixtures', 'covers', `${i + 1}.png`);
      if (fs.existsSync(fixture)) fs.copyFileSync(fixture, path.join(dir, `seed-${i + 1}.png`));
      else fs.writeFileSync(path.join(dir, `seed-${i + 1}.png`), png(500, 200, [[200, 60, 30], [20, 40, 70], [180, 160, 130]][i]));
      return { kind: 'image', file: `suggested/${id}/seed-${i + 1}.png`, name };
    });
    fs.writeFileSync(path.join(home, 'covers.json'), JSON.stringify({
      settings: { smart: true, model: 'gpt-6-luna', effort: 'low' },
      articles: { [id]: { suggestions: { status: 'ready', at: Date.now(), pending: 0, basis: { title: 'The quiet discipline of small streaks', words: 85 }, covers: list } } },
    }));
  }
};

// node app/bench/seed.js <home>   seeds a workspace there
if (require.main === module) module.exports(require('node:path').resolve(process.argv[2]));
