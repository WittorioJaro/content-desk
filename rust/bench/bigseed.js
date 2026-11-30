// Seeds a large workspace for benchmarks: the demo seed (app/test/seed.js) plus `pieces` long pieces
// (~1,500 words each) and a year of word history. Run with Electron's Node so image bytes match:
//   ELECTRON_RUN_AS_NODE=1 electron rust/bench/bigseed.js <home> [pieces]
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const home = path.resolve(process.argv[2]);
const pieces = Number(process.argv[3] || 200);
fs.mkdirSync(home, { recursive: true });
require(path.join(__dirname, '../../app/test/seed.js'))(home);

const file = path.join(home, 'state.json');
const st = JSON.parse(fs.readFileSync(file, 'utf8'));
let s = 42;
const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
const WORDS = 'the quiet discipline of small streaks writing habit page morning coffee attention honest weather motivation trick version easy skipping stranger second week novelty results arrived intention bright minutes goal chain fire ember window light paper ink sentence paragraph rhythm draft edit cut keep'.split(' ');
const sentence = () => { const n = 8 + Math.floor(rnd() * 16); const w = []; for (let i = 0; i < n; i++) w.push(WORDS[Math.floor(rnd() * WORDS.length)]); w[0] = w[0][0].toUpperCase() + w[0].slice(1); return w.join(' ') + '.'; };
const REF = 978307200, now = Date.now() / 1000 - REF;
for (let p = 0; p < pieces; p++) {
  const paras = [];
  for (let i = 0; i < 18; i++) {
    if (i % 6 === 0) paras.push(`# ${sentence().slice(0, 40)}`);
    paras.push(Array.from({ length: 5 }, sentence).join(' '));
  }
  const id = `B${String(p).padStart(7, '0')}-0000-4000-8000-000000000000`;
  const t = now - 864e2 * (p + 20);
  const a = { id, title: sentence().slice(0, 50), body: paras.join('\n\n'), created: t, updated: t + 3600 };
  if (p % 3 === 0) a.posted = { x: t + 7200 };
  st.articles.push(a);
}
const dev = Object.keys(st.accountability?.byDevice || {})[0] || 'BENCH';
st.accountability = st.accountability || { dailyGoal: 500, byDevice: {} };
st.accountability.byDevice[dev] = st.accountability.byDevice[dev] || {};
for (let i = 41; i < 400; i++) {
  const d = new Date(Date.now() - i * 864e5);
  st.accountability.byDevice[dev][`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`] = 300 + Math.floor(rnd() * 500);
}
fs.writeFileSync(file, JSON.stringify(st, null, 2));
console.log(`${st.articles.length} pieces, ${(fs.statSync(file).size / 1024).toFixed(0)} KB state.json`);
