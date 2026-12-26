// Run by captions.sh on its disposable project.
(async () => {
  const REMOTE = '__MODE__' === 'remote';
  const d = window.__desk, ed = d.editStep;
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const emit = (obj, snapshot) => window.__TAURI__.core.invoke('harness_report', { json: JSON.stringify(obj), progress: snapshot !== undefined, snapshot });
  const out = { steps: [], ms: {} };
  const until = async (what, test, secs = 15) => { for (const end = Date.now() + secs * 1000; Date.now() < end;) { const v = await test(); if (v) return v; await wait(60); } throw Error(`${what} · toast: ${$('.ev-toast')?.textContent}`); };
  const is = (what, ok, saw) => { if (!ok) throw Error(`${what}: ${JSON.stringify(saw)}`); out.steps.push(what); };
  const shot = async (n) => { await wait(350); await emit({ shot: n }, n); await wait(650); };
  const press = (text, root = document) => { const b = $$('button', root).find((x) => x.textContent.trim() === text && !x.disabled); if (!b) throw Error(`No button “${text}”`); b.click(); };
  const key = (el, k, o = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o }));
  const mouse = (el, type, x, y, o = {}) => el.dispatchEvent(new (type === 'dblclick' ? MouseEvent : PointerEvent)(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ...o }));
  const mid = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const caps = ed.captions, blocks = () => $$('.tl-block.cue');
  const byText = (re) => caps.list.find((c) => re.test(c.text));
  // Typing the way a person does: into whatever has the caret, then the key.
  const type = (v) => { const el = document.activeElement; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return el; };
  try {
    const id = d.snap.state.articles[0].id;
    is('fixture', id === 'P0000000-0000-4000-8000-000000000001');
    for (const k of ['editSideTab', 'editSnap', 'editTimelineExtra']) localStorage.removeItem(k);
    await d.switchTo(id);
    await d.setStep('edit');
    await until('the editor opens', () => ed.state.view === 'editor' && ed.state.S?.folder);
    is(REMOTE ? 'edits on the other Mac' : 'edits here', !!ed.state.S.remote === REMOTE, ed.state.S.remote);
    press('Timeline');
    await until('the words load', () => ed.state.words > 100);

    // The export's own fonts, made for a Mac that never rendered anything (once captions are on).
    const fonts = () => [...document.fonts].map((f) => f.family.replace(/"/g, ''));
    // Off: one clear way in.
    is('one action while off', $$('.tl-cap-add').length === 1 && !blocks().length);
    await shot(1);
    press('Add captions');
    is('the row fills', blocks().length > 3 && caps.list.length > 700, [blocks().length, caps.list.length]);
    await until('the caption fonts are made', () => fonts().includes('Rubik 800'), 20);
    await shot(2); // the whole video
    const fitBlocks = blocks().length;
    is('no slivers at the whole video', blocks().every((b) => b.offsetWidth > 60 || b === blocks().at(-1)), blocks().map((b) => b.offsetWidth).slice(0, 20));
    ed.seek(31); ed.setPps(45); await shot(3);
    is('only what’s in view is drawn', blocks().length < 90, blocks().length);
    ed.setPps(150); await wait(100); await shot(4);

    // Click selects and seeks; double-click types right there.
    let c = byText(/Nordwick/), el = $(`.tl-block.cue[data-id="${CSS.escape(c.id)}"]`);
    if (!el) { ed.seek(c.start); ed.select({ type: 'caption', id: c.id }); await wait(60); el = $(`.tl-block.cue[data-id="${CSS.escape(c.id)}"]`); }
    mouse(el, 'pointerdown', ...mid(el)); mouse(window, 'pointerup', ...mid(el));
    is('a click selects and seeks', ed.state.sel?.id === c.id && ed.state.T >= c.start && ed.state.T < c.end, [ed.state.sel, ed.state.T, c.start]);
    await shot(5);
    el = $('.tl-block.cue.sel');
    mouse(el, 'dblclick', ...mid(el));
    is('a double-click types in place', document.activeElement.classList.contains('tl-cap-type'));
    await shot(6);
    const was = c.text;
    key(type(was.replace('Nordwick', 'Nordvik')), 'Enter');
    is('Return keeps it', byText(/Nordvik/)?.cue && ed.state.sel.id === 'k1', ed.state.sel);
    ed.undo();
    is('and it can be undone', !byText(/Nordvik/) && !ed.state.edit.captions.cues, ed.state.edit.captions);

    // Return on a selection, Tab to the next.
    c = caps.at(ed.state.T);
    ed.select({ type: 'caption', id: c.id });
    ed.key('Enter');
    key(document.activeElement, 'Tab');
    is('Tab goes to the next', document.activeElement.classList.contains('tl-cap-type') && ed.state.T > c.end - 0.3, ed.state.T);
    key(document.activeElement, 'Escape');

    // An edge follows the pointer.
    c = caps.at(ed.state.T);
    el = $(`.tl-block.cue[data-id="${CSS.escape(c.id)}"]`);
    const [x, y] = mid(el), g = $('.grip.l', el), w0 = ed.state.pps;
    mouse(g, 'pointerdown', x, y);
    mouse(window, 'pointermove', x + 0.12 * w0, y, { altKey: true });
    mouse(window, 'pointerup', x + 0.12 * w0, y);
    let now = caps.find(ed.state.sel.id);
    is('an edge changes when it starts', Math.abs(now.start - c.start - 0.12) < 0.03, [c.start, now.start]);
    ed.undo();

    // Dragging one with some 800 of them there.
    c = caps.at(ed.state.T); el = $(`.tl-block.cue[data-id="${CSS.escape(c.id)}"]`);
    const [mx, my] = mid(el), times = [];
    mouse(el, 'pointerdown', mx, my);
    for (let i = 1; i <= 40; i++) { const t = performance.now(); mouse(window, 'pointermove', mx + (i % 9) + 3, my); times.push(performance.now() - t); }
    mouse(window, 'pointerup', mx, my);
    out.ms.dragMedian = +times.sort((a, b) => a - b)[20].toFixed(1); out.ms.dragWorst = +times.at(-1).toFixed(1);
    if (ed.state.edit.captions.cues) ed.undo();

    // C where nobody speaks adds one; ⇧C and ⌥C split and merge.
    const gap = caps.list.findIndex((q, i) => i > 3 && caps.list[i + 1]?.a - q.z > 2 && caps.list[i + 1].start - q.end > 1);
    ed.pause(); ed.seek(caps.list[gap].end + 0.02);
    const n0 = caps.list.length;
    if (!caps.at(ed.state.T)) {
      ed.key('c');
      is('C starts a new one', document.activeElement.classList.contains('tl-cap-type') && document.activeElement.value === '', $('.ev-toast').textContent);
      key(type('(sound of a saw)'), 'Enter');
      is('and keeps it', caps.list.length === n0 + 1 && byText(/saw/)?.free, [n0, caps.list.length, $('.ev-toast').textContent]);
    }
    c = caps.list.find((q) => q.words.length > 2 && q.start > ed.state.T);
    ed.seek((c.start + c.end) / 2);
    const n1 = caps.list.length;
    ed.key('C', { shiftKey: true });
    is('⇧C splits the one at the playhead', caps.list.length === n1 + 1 && Math.abs(caps.at(c.start + 0.01).start - c.start) < 0.01 && !byText(/saw/).text.startsWith('saw'), [n1, caps.list.length]);
    ed.seek(c.start + 0.1); ed.select(null);
    ed.key('ç', { altKey: true, code: 'KeyC' });
    is('⌥C merges', caps.list.length === n1, [n1, caps.list.length]);
    ed.key('Backspace');
    is('Backspace hides, and it can come back', caps.find(ed.state.sel.id)?.hidden, ed.state.sel);
    await shot(7);
    press('Bring it back');
    is('back', !caps.find(ed.state.sel.id).hidden);
    await shot(8); // the panel of one caption

    // On the picture.
    c = caps.at(ed.state.T);
    const stage = $('.ev-stage'), sr = stage.getBoundingClientRect(), cx = sr.left + sr.width / 2;
    const CAP = await import('../shared/captions.mjs'), o = caps.drawOptions();
    const box = CAP.captionRect(document.createElement('canvas').getContext('2d'), caps.cues[CAP.cueAt(caps.cues, ed.state.T)], o);
    const cy = sr.top + ((box.y + box.h / 2) * sr.width) / o.frame.w;
    ed.select(null);
    mouse(stage, 'pointerdown', cx, cy); mouse(window, 'pointerup', cx, cy);
    is('a caption can be clicked on the picture', ed.state.sel?.id === c.id && !ed.state.playing, ed.state.sel);
    mouse(stage, 'dblclick', cx, cy);
    is('a double-click there types over the picture', document.activeElement.classList.contains('ev-cap-type'));
    await shot(9);
    key(document.activeElement, 'Escape');
    mouse(stage, 'pointerdown', cx, cy); mouse(window, 'pointermove', cx, cy - 120, { altKey: true }); mouse(window, 'pointerup', cx, cy - 120);
    is('dragging it moves them all', typeof ed.state.edit.captions.position === 'number', ed.state.edit.captions);
    ed.undo();

    // The panel: a list to type through.
    ed.select(null);
    press('Captions', $('.ev-side-tabs'));
    await wait(200);
    const lines = () => $$('.ev-cap-line input');
    is('every caption is a line', lines().length === caps.list.length, [lines().length, caps.list.length]);
    const i0 = $$('.ev-cap-line').findIndex((q) => q.classList.contains('now'));
    lines()[i0].focus();
    type('typed in the list');
    key(document.activeElement, 'Enter');
    is('Return goes to the next line and keeps the first', document.activeElement === lines()[i0 + 1] && caps.list[i0].text === 'typed in the list', caps.list[i0].text);
    await wait(200);
    is('the caret stays while it saves', document.activeElement === lines()[i0 + 1]);
    await shot(10);
    document.activeElement.blur(); await wait(50);
    const [heard, right] = $$('.ev-cap-fix .ev-input');
    heard.focus(); type('Nordwick'); right.focus(); type('Nordvik'); key(right, 'Enter');
    is('a word is fixed everywhere', !byText(/Nordwick/) && byText(/Nordvik/) && / in \d\d places/.test($('.ev-toast').textContent), ed.state.edit.captions.fix);
    await wait(150); await shot(11);
    ed.seek(400); await wait(120);
    is('the list follows', (() => { const L = $('.ev-cap-line.now'), b = $('.ev-cap-list').getBoundingClientRect(), r = L?.getBoundingClientRect(); return r && r.top >= b.top - 1 && r.bottom <= b.bottom + 1; })(), $('.ev-cap-line.now')?.textContent);

    // Leaving by a shortcut (which never moves the focus) keeps a line that's still being typed.
    lines()[i0].focus();
    type('typed while leaving');
    caps.finish();
    is('leaving keeps the line being typed', caps.list[i0].text === 'typed while leaving' && !$('.ev-cap-list').contains(document.activeElement), caps.list[i0].text);
    await wait(200);

    // Every style, on a caption with a few words said.
    press('Style');
    c = caps.list.find((q) => q.words.length > 2 && q.start > 40);
    ed.seek(c.words[1].t + 0.12);
    const shots = { pop: 12, boxed: 13, punch: 14, build: 15, karaoke: 16, clean: 17 };
    for (const [k, n] of Object.entries(shots)) {
      $$('.ev-cap-style').find((b) => b.textContent.trim().toLowerCase() === k).click();
      is(`style ${k}`, ed.state.edit.captions.style === k);
      ed.seek(caps.list.find((q) => q.words.length && q.end > 45).words.at(k === 'punch' ? 0 : 1 % 2).t + 0.14);
      await shot(n);
    }

    // Playing with captions on.
    ed.seek(60); $$('.ev-cap-style')[0].click(); press('Text'); ed.play();
    let frames = 0, last = performance.now(), worst = 0;
    const t1 = last;
    await new Promise((res) => { const f = (t) => { frames++; worst = Math.max(worst, t - last); last = t; if (t - t1 < 2500) requestAnimationFrame(f); else res(); }; requestAnimationFrame(f); });
    ed.pause();
    out.ms.playFps = Math.round(frames / 2.5); out.ms.playWorstFrame = Math.round(worst);
    await shot(18);

    // Export: a line that says it, and the subtitles as a file.
    ed.toggleExport(true); await shot(19);
    if (!REMOTE) { press('Save subtitles (.srt)'); await until('subtitles are saved', () => /Saved .*\.srt/.test($('.ev-toast').textContent)); }
    else { const r = await desk.edit.run(id, ['captions', 'srt', '--json', 'compact'], 'srt'); is('the other Mac writes the subtitles', r.ok, r); }
    ed.toggleExport(false);

    // Off keeps the changes.
    $('.ev-switch').click(); await wait(100);
    is('off keeps your changes', ed.state.edit.captions.on === false && ed.state.edit.captions.fix && $$('.tl-cap-add').length === 1, ed.state.edit.captions);
    await shot(20);
    ed.toggleKeys(true); await shot(21); ed.toggleKeys(false);
    out.fitBlocks = fitBlocks; out.done = true;
  } catch (e) { out.error = `${e.message || e}`; out.stack = e.stack; await emit({ shot: 99 }, 99); await wait(800); }
  await window.__TAURI__.core.invoke('harness_report', { json: JSON.stringify(out) });
})();
