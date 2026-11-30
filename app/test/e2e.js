// End-to-end check of the real app: `npx electron test/e2e.js`. Exits 0 when everything passes.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-e2e-'));
process.env.WRITING_DESK_HOME = home;
process.env.WD_E2E = '1';
process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-codex-home-')); // fake Codex writes images here, never ~/.codex
// Smart covers run against a stand-in Codex that records what it was sent.
process.env.WD_CODEX_BIN = path.join(__dirname, 'fake-codex.js');
process.env.WD_COVER_DEBOUNCE = '400';
const codexLog = path.join(home, 'codex-calls.jsonl');
process.env.FAKE_CODEX_LOG = codexLog;

const { app } = require('electron');
// Renderer localStorage (remembered mode, current piece, filters) must not leak in from earlier runs.
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'wd-e2e-userdata-')));
const { whenReady } = require('../src/main.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(['ok', name]); console.log(`✔ ${name}`); }
  catch (e) { results.push(['fail', name]); console.log(`✖ ${name}\n  ${e.stack || e}`); }
}

whenReady.then(async ({ win, ws }) => {
  await new Promise((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', r) : r()));
  await wait(800);
  const js = (code) => win.webContents.executeJavaScript(code);
  const body = () => js(`window.__desk.editor.getText()`);
  const type = async (selector, text) => {
    // The body is a rich editor: keep writing at the end, like a writer would.
    await js(selector === '#body' ? `window.__desk.editor.focusEnd()` : `document.querySelector('${selector}').focus()`);
    for (const ch of text) win.webContents.sendInputEvent({ type: 'char', keyCode: ch });
    await wait(300);
  };

  await check('fresh start: empty canvas, no article until you type', async () => {
    assert.equal(ws.state.articles.length, 0);
    assert.equal(await js(`document.querySelector('#title').placeholder`), 'Untitled');
  });

  await check('typing creates an article, saves it, and counts words toward today', async () => {
    await type('#title', 'Rivers and patience');
    await type('#body', 'Water finds a way through stone by being patient. ');
    await wait(500);
    ws.flush();
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    assert.equal(saved.articles.length, 1);
    assert.equal(saved.articles[0].title, 'Rivers and patience');
    assert.match(saved.articles[0].body, /^Water finds a way/);
    const today = await js(`document.querySelector('#chip-today').dataset.v`);
    assert.equal(Number(today), 9);
    assert.equal(await js(`document.querySelector('#piece-words').textContent`), '9 words');
  });

  await check('crossing the daily goal triggers the streak celebration once', async () => {
    await js(`window.__desk.op('setGoal', 50)`);
    await wait(200);
    assert.equal(await js(`document.querySelector('#celebrate').classList.contains('go')`), false);
    await type('#body', 'Stone remembers nothing but the river remembers everything it has ever touched and carried down toward the sea in slow seasons of rain and melt and drought and more rain again. Nothing about it hurries, and still the canyon is cut a little deeper each year. ');
    await wait(400);
    assert.equal(await js(`document.querySelector('#celebrate').classList.contains('go')`), true, 'celebration started');
    assert.equal(await js(`document.querySelector('#goal-line').classList.contains('met')`), true);
    assert.equal(await js(`document.querySelector('#chip-streak').textContent`), '1');
    await wait(4800);
    await js(`document.querySelector('#celebrate').classList.remove('go')`);
    await type('#body', 'More. ');
    assert.equal(await js(`document.querySelector('#celebrate').classList.contains('go')`), false, 'no repeat on the same day');
  });

  await check('smart covers: after a title and some words, Codex suggests covers in the background, sent only title + opening', async () => {
    assert.equal(fs.existsSync(codexLog), false, 'nothing sent before there are enough words');
    await type('#body', 'Rivers keep their promises slowly, one bend at a time, and the valley learns their shape. ');
    await wait(1500); // the writer pauses; Codex runs in the background
    const calls = fs.readFileSync(codexLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(calls.length >= 1);
    const last = calls[calls.length - 1];
    assert.match(last.prompt, /Article title: Rivers and patience\nOpening of the article:\nWater finds a way/);
    assert.equal(calls.length, 3, 'three images, painted in parallel');
    const id = ws.state.articles[0].id;
    const sug = JSON.parse(fs.readFileSync(path.join(home, 'covers.json'), 'utf8')).articles[id].suggestions;
    assert.equal(sug.status, 'ready');
    assert.equal(sug.covers.length, 3);
    for (const c of sug.covers) assert.ok(fs.existsSync(path.join(home, 'covers', c.file)), 'image stored in the app');
  });

  await check('smart covers: a soft notice slides in from the top and opens the suggestions', async () => {
    const id = ws.state.articles[0].id;
    await js(`window.__desk.showCoverNotice('${id}')`);
    await wait(900);
    assert.equal(await js(`document.querySelector('#cover-notice').classList.contains('show')`), true);
    assert.equal(await js(`document.querySelectorAll('#cover-notice .thumbs canvas').length`), 3);
    assert.match(await js(`document.querySelector('#cover-notice .what').textContent`), /3 covers for “Rivers and patience”/);
    await js(`document.querySelector('#cover-notice').click()`);
    await wait(900);
    assert.equal(await js(`document.querySelector('#overlay-covers').classList.contains('open')`), true);
    assert.equal(await js(`document.querySelectorAll('#smart-grid .cover').length`), 3);
    assert.equal(await js(`document.querySelectorAll('#cover-grid .cover').length`), 6);
  });

  await check('chosen cover sits at the top of the page, per piece, and survives a restart of the view', async () => {
    const id = ws.state.articles[0].id;
    await js(`document.querySelector('#smart-grid .cover .use').click()`);
    await wait(1400);
    assert.equal(await js(`document.querySelector('#overlay-covers').classList.contains('open')`), false, 'panel closes');
    assert.equal(await js(`document.querySelector('#page-cover').classList.contains('on')`), true);
    const r = await js(`(() => { const c = document.querySelector('#page-cover canvas'); const b = c.getBoundingClientRect(); return [c.width, c.height, Math.round(b.width / b.height * 100)]; })()`);
    assert.equal(r[0] * 2, r[1] * 5, 'exactly 5:2');
    assert.equal(r[2], 250);
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'covers.json'), 'utf8')).articles[id].selected;
    assert.equal(saved.kind, 'image');
    // a drawn cover can be chosen too, and its look is frozen even as the text changes
    await js(`window.__desk.useCover(window.__desk.genChoice(window.__desk.snap.state.articles.find(a => a.id === '${id}'), 2))`);
    await wait(900);
    const sel = JSON.parse(fs.readFileSync(path.join(home, 'covers.json'), 'utf8')).articles[id].selected;
    assert.equal(sel.kind, 'gen');
    assert.ok(sel.seed && sel.seed.keywords.length, 'seed frozen with the choice');
  });

  await check('covers: six options, exactly 5:2, content-dependent and deterministic', async () => {
    const r = await js(`(() => {
      const { seedFrom, renderCover } = window.__desk;
      const sig = (c) => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let h = 0; for (let i = 0; i < d.length; i += 397) h = (h * 31 + d[i]) >>> 0; return h; };
      const a = seedFrom('Rivers and patience', 'Water finds a way through stone. The river is patient.');
      const b = seedFrom('Startup pricing', 'Charge more than you think. Pricing is positioning. Customers anchor.');
      const out = { dims: [], sameA: true, differ: 0 };
      for (let s = 0; s < 6; s++) {
        const ca = renderCover(a, s, 0, 1500), ca2 = renderCover(a, s, 0, 1500), cb = renderCover(b, s, 0, 1500);
        out.dims.push([ca.width, ca.height]);
        if (sig(ca) !== sig(ca2)) out.sameA = false;
        if (sig(ca) !== sig(cb)) out.differ++;
      }
      return out;
    })()`);
    for (const [w, h] of r.dims) assert.equal(w * 2, h * 5);
    assert.equal(r.sameA, true, 'same article -> same covers');
    assert.equal(r.differ, 6, 'different article -> different covers');
  });

  await check('covers: export writes a 3000x1200 PNG to the covers folder', async () => {
    const saved = await js(`window.__desk.exportCover(0)`);
    assert.ok(saved && saved.startsWith(path.join(home, 'covers')));
    const buf = fs.readFileSync(saved);
    assert.equal(buf.toString('ascii', 1, 4), 'PNG');
    assert.equal(buf.readUInt32BE(16), 3000);
    assert.equal(buf.readUInt32BE(20), 1200);
  });

  await check('ideas: a file dropped in the inbox appears on its own, separate from articles', async () => {
    fs.writeFileSync(path.join(home, 'inbox', 'ideas.md'), '# Ideas\n- Why do rivers bend?\n- Think about patience as a skill\n');
    await wait(1800);
    assert.deepEqual(ws.state.ideas.map((i) => i.text), ['Why do rivers bend?', 'Think about patience as a skill']);
    assert.ok(fs.existsSync(path.join(home, 'inbox', 'imported', 'ideas.md')));
    assert.equal(await js(`document.querySelector('#prompts-badge').hidden`), false, 'unseen badge');
    assert.equal(ws.state.articles.length, 1);
    assert.ok(!ws.state.articles[0].body.includes('rivers bend'));
    await js(`document.querySelector('#btn-prompts').click()`);
    await wait(700);
    assert.equal(await js(`document.querySelectorAll('#idea-list li').length`), 2);
    await js(`document.querySelector('#idea-list li .check').click()`);
    await wait(1200);
    assert.equal(ws.state.ideas.filter((i) => i.done).length, 1);
  });

  await check('the page itself cannot reach the network', async () => {
    const r = await js(`fetch('https://example.com').then(() => 'reached', (e) => 'blocked')`);
    assert.equal(r, 'blocked');
  });

  await check('new piece and switching keep each text separate', async () => {
    await js(`window.__desk.closeAll()`);
    await js(`document.querySelector('#btn-new').click()`);
    await wait(500);
    await type('#title', 'Second');
    await type('#body', 'Another page entirely.');
    await wait(300);
    const first = ws.state.articles.find((a) => a.title === 'Rivers and patience');
    await js(`window.__desk.switchTo('${first.id}')`);
    await wait(500);
    assert.match(await body(), /^Water finds/);
    assert.equal(ws.state.articles.length, 2);
    assert.equal(await js(`document.querySelector('#page-cover').classList.contains('on')`), true, 'its cover is back');
    const second = ws.state.articles.find((a) => a.title === 'Second');
    await js(`window.__desk.switchTo('${second.id}')`);
    await wait(500);
    assert.equal(await js(`document.querySelector('#page-cover').classList.contains('on')`), false, 'other piece has no cover');
  });

  await check('copying paragraphs drops the blank lines between them (for X), cut deletes', async () => {
    const { clipboard } = require('electron');
    const savedText = await clipboard.readText().catch(() => '');
    const html = async () => { const [item] = await clipboard.read(); return item.types.includes('text/html') ? (await item.getType('text/html')).text() : ''; };
    const selectBlocks = (from, to) => js(`(() => { const e = window.__desk.editor; e.root.focus(); const r = document.createRange();
      r.setStart(e.root.children[${from}], 0); r.setEnd(e.root.children[${to}], e.root.children[${to}].childNodes.length);
      getSelection().removeAllRanges(); getSelection().addRange(r); })()`);
    try {
      await js(`(() => { const e = window.__desk.editor; e.focusStart(); document.execCommand('insertText', false, 'Para one.'); document.execCommand('insertParagraph'); document.execCommand('insertParagraph'); document.execCommand('insertText', false, 'Para two.'); document.execCommand('insertParagraph'); document.execCommand('insertParagraph'); })()`);
      await wait(300);
      assert.match(await body(), /^Para one\.\n\nPara two\.\n\nAnother page entirely\.$/);
      await selectBlocks(0, 2);
      win.webContents.copy();
      await wait(300);
      assert.equal(await clipboard.readText(), 'Para one.\nPara two.');
      assert.match(await html(), /<p>Para one\.<\/p><p>Para two\.<\/p>/);
      await selectBlocks(0, 3);
      win.webContents.cut();
      await wait(500);
      assert.equal(await clipboard.readText(), 'Para one.\nPara two.');
      assert.match(await body(), /^\n?Another page entirely\.$/);
      assert.equal(ws.state.articles.find((a) => a.title === 'Second').body, await body(), 'cut is saved');
    } finally {
      await clipboard.writeText(savedText).catch(() => {}); // put back the text that was on the clipboard
    }
  });

  await check('pressing Enter and Backspace in a scrolled piece keeps scroll position steady', async () => {
    const longBody = Array.from({ length: 12 }, (_, i) =>
      `Paragraph ${i + 1}: Summarizing news and emails into a daily digest was all there was. It makes me chuckle a bit, how primitive that was.`
    ).join('\n\n');
    await js(`(() => { const e = window.__desk.editor; e.setText(${JSON.stringify(longBody)}); e.root.dispatchEvent(new InputEvent('input', { bubbles: true })); })()`);
    await wait(200);
    const setup = await js(`(() => {
      const s = document.querySelector('#scroller');
      const e = window.__desk.editor;
      e.root.focus({ preventScroll: true });
      e.setCaret(12, 0); // start of "Paragraph 7:"
      s.scrollTo({ top: 650, behavior: 'instant' });
      window.__scrollJumps = [];
      window.__onScroll = () => window.__scrollJumps.push(Math.round(s.scrollTop));
      s.addEventListener('scroll', window.__onScroll);
      return { st: Math.round(s.scrollTop), h: e.root.offsetHeight };
    })()`);
    await wait(100);
    for (let i = 0; i < 3; i++) {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      await wait(60);
    }
    const afterEnter = await js(`({ st: Math.round(document.querySelector('#scroller').scrollTop), h: document.querySelector('#body').offsetHeight })`);
    assert.ok(afterEnter.h > setup.h, 'page grew on Enter');
    assert.equal(afterEnter.st, setup.st, 'scroll position did not jump on Enter');
    for (let i = 0; i < 3; i++) {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'BackSpace' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'BackSpace' });
      await wait(60);
    }
    await wait(150);
    const afterBs = await js(`(() => {
      const s = document.querySelector('#scroller');
      s.removeEventListener('scroll', window.__onScroll);
      return { st: Math.round(s.scrollTop), h: document.querySelector('#body').offsetHeight, jumps: window.__scrollJumps };
    })()`);
    assert.equal(afterBs.h, setup.h, 'page shrank back on Backspace');
    assert.equal(afterBs.st, setup.st, 'scroll position did not jump on Backspace');
    assert.deepEqual(afterBs.jumps.filter((v) => v !== setup.st), [], 'no intermediate scroll jumps');
    assert.equal(await body(), longBody, 'text is exactly as before');
  });

  await check('editor: "# " and "## " make headings, ---⏎ a divider, the menu toggles them, and ⌘Z undoes', async () => {
    await js(`(() => { const e = window.__desk.editor; e.setText(''); e.focusStart(); })()`);
    await type('#body', '# Big idea');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' }); win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    await type('#body', '## Smaller idea');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' }); win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    await type('#body', '---');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' }); win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    await type('#body', 'Plain words.');
    await wait(300);
    assert.equal(await body(), '# Big idea\n## Smaller idea\n---\nPlain words.');
    assert.deepEqual(await js(`[...document.querySelectorAll('#body > *')].map((n) => n.tagName + (n.dataset.block ? ':' + n.dataset.block : ''))`), ['H1', 'H2', 'DIV:hr', 'P']);
    // Menu: caret on "Plain words." -> Subheading, then Body text again.
    await js(`window.__desk.blockCommand('h2')`);
    await wait(200);
    assert.equal(await body(), '# Big idea\n## Smaller idea\n---\n## Plain words.');
    win.webContents.undo();
    await wait(300);
    assert.equal(await body(), '# Big idea\n## Smaller idea\n---\nPlain words.', '⌘Z undoes the format');
    await js(`window.__desk.blockCommand('hr')`);
    await wait(200);
    assert.match(await body(), /^# Big idea\n## Smaller idea\n---\nPlain words\.\n---\n?$/);
    ws.flush();
    assert.match(ws.state.articles.find((a) => a.title === 'Second').body, /^# Big idea\n## Smaller idea\n---\nPlain words\./, 'saved as text');
    assert.equal(await js(`document.querySelector('#piece-words').textContent`), '6 words', 'markup is not counted');
  });

  await check('editor: images are stored once by hash, shown in place, and pasted HTML keeps its structure', async () => {
    const { png } = require('./png');
    const bytes = [...png(60, 24, [10, 120, 80])];
    const id = await js(`(async () => { const r = await window.desk.saveImage(new Uint8Array(${JSON.stringify(bytes)})); window.__img = r.image; return r.ok; })()`);
    assert.equal(id, true);
    await js(`(() => { const e = window.__desk.editor; e.focusEnd(); e.insertImages([window.__img]); })()`);
    await wait(600);
    const img = await js(`window.__img`);
    assert.match(await body(), new RegExp(`!\\[\\]\\(wd-image:${img.hash}\\.png\\)`));
    assert.ok(fs.existsSync(path.join(home, 'images', `${img.hash}.png`)), 'stored in images/');
    assert.equal(await js(`document.querySelector('#body figure img').naturalWidth`), 60, 'shown in the page');
    assert.equal(await js(`document.querySelector('#piece-words').textContent`), '6 words', 'images add no words');

    // Paste from a rich editor (e.g. Google Docs): headings, rules, paragraphs; styles dropped; data: images kept.
    const { clipboard } = require('electron');
    const pngB64 = Buffer.from(png(30, 12, [200, 40, 40])).toString('base64');
    await clipboard.write([new (require('electron').ClipboardItem)({
      'text/plain': 'Pasted heading\nPasted para',
      'text/html': `<meta charset="utf-8"><b style="font-weight:normal"><h1 style="color:red">Pasted heading</h1>\n<p><span style="font-size:11pt">Pasted <i>para</i></span></p><hr><p><img src="data:image/png;base64,${pngB64}"></p><h3>Third level</h3></b>`,
    })]);
    await js(`window.__desk.editor.focusEnd()`);
    win.webContents.paste();
    await wait(800);
    const t = await body();
    assert.match(t, /\n# Pasted heading\nPasted para\n---\n!\[\]\(wd-image:[0-9a-f]{64}\.png\)\n## Third level$/, t);
    assert.equal(await js(`document.querySelectorAll('#body [style], #body span, #body b, #body i').length`), 0, 'no pasted styling');
  });

  await check('copy: one click copies the article with headings, dividers and images; title and cover are one more click', async () => {
    const { clipboard } = require('electron');
    const html = async () => { const [item] = await clipboard.read(); return item.types.includes('text/html') ? (await item.getType('text/html')).text() : ''; };
    await js(`document.querySelector('#btn-copy').click()`);
    await wait(700);
    const h = await html();
    assert.match(h, /^(<meta[^>]*>)?<h1>Big idea<\/h1><h2>Smaller idea<\/h2><hr><p>Plain words\.<\/p><hr>/);
    assert.match(h, /<img src="data:image\/png;base64,[A-Za-z0-9+/=]+" alt="">/);
    assert.match(h, /<h1>Pasted heading<\/h1><p>Pasted para<\/p><hr><img [^>]+><h2>Third level<\/h2>$/);
    assert.equal(await clipboard.readText(), 'Big idea\nSmaller idea\nPlain words.\nPasted heading\nPasted para\nThird level');
    assert.equal(await js(`document.querySelector('#copy-tray').classList.contains('show')`), true, 'tray opens');
    await js(`document.querySelector('#ct-title').click()`);
    await wait(300);
    assert.equal(await clipboard.readText(), 'Second');
    assert.equal(await js(`document.querySelector('#copy-tray').classList.contains('show')`), true, 'stays while you use it');
    // It goes away when you click elsewhere, press Escape, or use its close button.
    await js(`document.querySelector('#scroller').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    assert.equal(await js(`document.querySelector('#copy-tray').classList.contains('show')`), false, 'click elsewhere closes it');
    await js(`document.querySelector('#btn-copy').click()`);
    await wait(400);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait(200);
    assert.equal(await js(`document.querySelector('#copy-tray').classList.contains('show')`), false, 'Escape closes it');
    await js(`document.querySelector('#btn-copy').click()`);
    await wait(400);
    await js(`document.querySelector('#ct-close').click()`);
    assert.equal(await js(`document.querySelector('#copy-tray').classList.contains('show')`), false, '× closes it');
  });

  await check('covers: Copy puts the image on the clipboard (no file to clean up); dragging uses a temp file', async () => {
    const { clipboard } = require('electron');
    const first = ws.state.articles.find((a) => a.title === 'Rivers and patience');
    await js(`window.__desk.switchTo('${first.id}', { mode: 'x' })`);
    await wait(600);
    const before = fs.readdirSync(path.join(home, 'covers')).length;
    await js(`document.querySelector('#pc-copy').click()`);
    await wait(900);
    const [item] = await clipboard.read();
    assert.ok(item.types.includes('image/png'), `clipboard has ${item.types}`);
    const blob = await item.getType('image/png');
    const buf = Buffer.from(await blob.arrayBuffer());
    assert.equal(buf.readUInt32BE(16) * 2, buf.readUInt32BE(20) * 5, 'a 5:2 image');
    assert.equal(fs.readdirSync(path.join(home, 'covers')).length, before, 'nothing written to the covers folder');
    // Hovering the cover prepares the drag file in the temp folder.
    const dragFile = await js(`(async () => { document.querySelector('#page-cover .pc-art').dispatchEvent(new MouseEvent('mouseenter')); await new Promise((r) => setTimeout(r, 900)); return window.__desk.dragReady; })()`);
    assert.ok(dragFile && dragFile.startsWith(path.join(app.getPath('temp'), 'Writing Desk drag')), String(dragFile));
    assert.ok(fs.existsSync(dragFile));
  });

  await check('posted pieces settle: they leave the list for a collapsed "Settled" group, and can come back', async () => {
    const first = ws.state.articles.find((a) => a.title === 'Rivers and patience');
    await js(`window.__desk.closeAll()`);
    await js(`document.querySelector('#btn-articles').click()`);
    await wait(700);
    const titles = () => js(`[...document.querySelectorAll('#article-list li:not(.settled) .a-title')].map((n) => n.textContent)`);
    const settledTitles = () => js(`[...document.querySelectorAll('#article-list li.settled .a-title')].map((n) => n.textContent)`);
    assert.deepEqual((await titles()).sort(), ['Rivers and patience', 'Second']);
    assert.equal(await js(`document.querySelector('#article-list .settled-head')`), null, 'no Settled group while nothing is posted');

    // "Mark posted" on its row: the piece settles.
    assert.equal(await js(`document.querySelector('#posted-toggle')`), null, 'not on the page itself');
    const row = (t) => `[...document.querySelectorAll('#article-list li')].find((li) => li.textContent.includes('${t}'))`;
    assert.equal(await js(`${row('Rivers')}.querySelector('.settle').textContent`), 'Mark posted');
    await js(`${row('Rivers')}.querySelector('.settle').click()`);
    await wait(900);
    assert.ok(ws.article(first.id).posted?.x !== undefined, 'saved');
    assert.deepEqual(await titles(), ['Second'], 'posted piece is out of the list');
    assert.deepEqual(await settledTitles(), [], 'Settled is collapsed by default');
    assert.match(await js(`document.querySelector('#article-list .settled-head').textContent`), /Settled\s*1/);
    assert.equal(await js(`document.querySelector('#lib-kind [data-v="all"] i').textContent`), '1', 'counts show only open pieces');

    // Open Settled, and bring the piece back.
    await js(`document.querySelector('#article-list .settled-head').click()`);
    await wait(300);
    assert.deepEqual(await settledTitles(), ['Rivers and patience']);
    assert.equal(await js(`document.querySelector('#article-list li.settled .settle').textContent`), 'Not posted');
    await js(`document.querySelector('#article-list li.settled .settle').click()`);
    await wait(900);
    assert.equal(ws.article(first.id).posted, undefined, 'not posted any more');
    assert.deepEqual((await titles()).sort(), ['Rivers and patience', 'Second']);

    // Settle from the list.
    await js(`[...document.querySelectorAll('#article-list li')].find((li) => li.textContent.includes('Second')).querySelector('.settle').click()`);
    await wait(900);
    assert.ok(ws.state.articles.find((a) => a.title === 'Second').posted?.x !== undefined);
    assert.deepEqual(await titles(), ['Rivers and patience']);
    await js(`document.querySelector('#article-list li.settled .settle').click()`); // back, for the checks below
    await wait(900);
    await js(`window.__desk.closeAll()`);
    await wait(300);
  });

  await check('youtube mode: transfers content then stays standalone, with 16:9 thumbnails and Codex suggestions', async () => {
    const first = ws.state.articles.find((a) => a.title === 'Rivers and patience');
    await js(`window.__desk.switchTo('${first.id}', { mode: 'x' })`);
    await wait(400);
    const xTitle = await js(`document.querySelector('#title').value`);
    const xBody = await body();
    assert.equal(xTitle, 'Rivers and patience');

    // Switch to YouTube mode using the top toggle button.
    await js(`document.querySelector('#mode-youtube').click()`);
    await wait(300);
    assert.equal(await js(`document.body.classList.contains('mode-youtube')`), true);
    assert.equal(await js(`document.querySelector('#title').value`), xTitle, 'title transferred from X');
    assert.equal(await body(), xBody, 'body transferred from X');
    assert.equal(await js(`document.querySelector('#page-cover').classList.contains('on')`), false, 'X cover does not bleed into YouTube');

    // Edit YouTube title and add notes -> standalone from X.
    await js(`(() => {
      const t = document.querySelector('#title');
      t.focus();
      t.value = 'Rivers Explained (YouTube)';
      t.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await type('#body', '\n\n[YT Notes: start with canyon B-roll]');
    await wait(1600); // wait for debounced Codex 16:9 thumbnail suggestions

    // Verify X mode kept its original title, body, and 5:2 cover.
    await js(`document.querySelector('#mode-x').click()`);
    await wait(300);
    assert.equal(await js(`document.querySelector('#title').value`), 'Rivers and patience', 'X title untouched');
    assert.doesNotMatch(await body(), /YT Notes/, 'X body untouched');
    assert.equal(await js(`document.querySelector('#page-cover').classList.contains('on')`), true, 'X cover still present');

    // Back to YouTube mode: standalone edits and 16:9 Codex thumbnail suggestions are ready.
    await js(`document.querySelector('#mode-youtube').click()`);
    await wait(300);
    assert.equal(await js(`document.querySelector('#title').value`), 'Rivers Explained (YouTube)');
    assert.match(await body(), /YT Notes/);
    // Videos are posted separately from the article.
    await js(`window.__desk.togglePosted('${first.id}', 'youtube')`);
    await wait(400);
    assert.ok(ws.state.articles.find((a) => a.id === first.id).posted?.youtube !== undefined);
    assert.equal(ws.state.articles.find((a) => a.id === first.id).posted?.x, undefined, 'X stays unposted');

    await js(`document.querySelector('#btn-covers').click()`);
    await wait(500);
    assert.equal(await js(`document.querySelector('#covers-title').textContent`), 'Thumbnails');
    assert.equal(await js(`document.querySelectorAll('#smart-grid .cover').length`), 3, '3 Codex YouTube thumbnails');
    await js(`document.querySelector('#smart-grid .cover .use').click()`);
    await wait(1200);
    assert.equal(await js(`document.querySelector('#page-cover').classList.contains('on')`), true, 'YouTube thumbnail sits above title');
    const ytDims = await js(`(() => { const c = document.querySelector('#page-cover canvas'); const b = c.getBoundingClientRect(); return [c.width, c.height, Math.round(b.width / b.height * 100)]; })()`);
    assert.equal(Math.round((ytDims[0] / ytDims[1]) * 100), 178, `canvas is 16:9 (${ytDims[0]}x${ytDims[1]})`);
    assert.equal(ytDims[2], 178, 'hero box is 16:9');

    // Exporting a drawn YouTube thumbnail writes a 1920x1080 PNG.
    const savedYt = await js(`window.__desk.exportCover(0, 'youtube')`);
    const buf = fs.readFileSync(savedYt);
    assert.equal(buf.readUInt32BE(16), 1920);
    assert.equal(buf.readUInt32BE(20), 1080);
  });

  await check('agent bridge: external tool calls draft a piece with cover and update the live window without inflating daily words', async () => {
    const { dispatchTool } = require('../src/core/bridge');
    const beforeWords = Number(await js(`document.querySelector('#chip-today').dataset.v`));
    const created = await dispatchTool(home, 'create_piece', {
      title: 'Drafted by Agent',
      body: '# Key Idea\n\nAgents can draft posts with covers live.',
      cover: { style: 'Waves', variant: 1 },
      open: true,
    });
    assert.equal(created.live_app_updated, true);
    await wait(700);
    assert.equal(await js(`window.__desk.currentId`), created.piece.id);
    assert.equal(await js(`document.querySelector('#title').value`), 'Drafted by Agent');
    assert.equal(await body(), '# Key Idea\n\nAgents can draft posts with covers live.');
    assert.equal(await js(`document.querySelector('#page-cover').classList.contains('on')`), true, 'drawn cover appears live');
    const afterWords = Number(await js(`document.querySelector('#chip-today').dataset.v`));
    assert.equal(afterWords, beforeWords, 'agent draft does not inflate daily writing goal');
  });

  const failed = results.filter((r) => r[0] === 'fail').length;
  console.log(`\n${results.length - failed}/${results.length} end-to-end checks passed`);
  ws.flush();
  app.exit(failed ? 1 : 0);
});
