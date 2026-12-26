// Run by shorts.sh on its disposable video.
(async () => {
  const REMOTE = '__MODE__' === 'remote';
  const d = window.__desk, ed = d.editStep, sh = ed.shorts;
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const emit = (obj, snapshot) => window.__TAURI__.core.invoke('harness_report', { json: JSON.stringify(obj), progress: snapshot !== undefined, snapshot });
  const out = { steps: [], framing: {} };
  const until = async (what, test, secs = 15) => { for (const end = Date.now() + secs * 1000; Date.now() < end;) { const v = await test(); if (v) return v; await wait(60); } throw Error(`${what} · toast: ${$('.ev-toast')?.textContent} · ${JSON.stringify(sh.state)}`); };
  const is = (what, ok, saw) => { if (!ok) throw Error(`${what}: ${JSON.stringify(saw)}`); out.steps.push(what); };
  const shot = async (n) => { await wait(350); await emit({ shot: n }, n); await wait(650); };
  const press = (text, root = document) => { const b = $$('button', root).find((x) => x.textContent.trim() === text && !x.disabled); if (!b) throw Error(`No button “${text}”`); b.click(); };
  const mouse = (el, type, x, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
  const pop = () => $('.ev-pop.shorts');
  const inside = (el) => { const r = el.getBoundingClientRect(); return r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; };
  const ready = (id) => until(`${id} opens`, () => ed.state.view === 'editor' && ed.state.edit && d.currentId === id.split('/')[0] && sh.state.pid === id && ed.state.S?.folder);
  try {
    const id = d.snap.state.articles[0].id;
    is('fixture', id === 'P0000000-0000-4000-8000-000000000001');
    await d.switchTo(id); await d.setStep('edit');
    await ready(id);
    is(REMOTE ? 'edits on the other Mac' : 'edits here', !!ed.state.S.remote === REMOTE, ed.state.S.remote);
    press('Timeline');
    await wait(500);
    const wide = $('.ev-stage').getBoundingClientRect();
    is('the video is 16:9', Math.abs(wide.width / wide.height - 16 / 9) < 0.02 && !$('.ev-stage').classList.contains('vertical'), [wide.width, wide.height]);
    const tr = $('.ev-transport'); // everything in the transport fits
    is('the transport fits', tr.scrollWidth <= tr.clientWidth + 1, [tr.scrollWidth, tr.clientWidth]);

    // Suggested by the agent, picked by you.
    sh.toggle(true);
    await until('the other Mac answers', () => sh.state.supported === true);
    is('the popover is on screen', inside(pop()), pop().getBoundingClientRect());
    await shot(1);
    press('Find moments');
    await until('it says it is looking', () => sh.looking(), 10);
    await shot(2);
    await until('moments arrive', () => !sh.looking() && sh.state.saved?.length === 3, 25);
    is('the video is as it was', ed.state.edit.clips.length === 3);
    for (const k of [0, 1]) $$('.sh-moment input')[k].click(); // each pick draws the list again
    await shot(3);
    press('Make 2 shorts');
    await until('both are made', () => d.videos.shorts(id).length === 2, 20);
    await until('and drawn', () => $$('.sh-row').length === 2);
    is('the full popover stays below the top bar', pop().getBoundingClientRect().top >= 48, pop().getBoundingClientRect());
    await shot(4);
    sh.toggle(false);

    // By hand, from a marked part.
    ed.seek(10); ed.key('i'); ed.seek(40); ed.key('o');
    sh.toggle(true);
    is('the marked part is offered', Math.abs(sh.state.range?.from - 10) < 0.05 && Math.abs(sh.state.range?.to - 40) < 0.05, sh.state.range);
    const name = $('.sh-name'); name.value = 'By hand'; name.dispatchEvent(new Event('input', { bubbles: true }));
    press('Make short');
    const short = `${id}/shorts/by-hand`;
    await ready(short);
    is('it opens, vertical, with captions on', ed.state.edit.width === 1080 && ed.state.edit.height === 1920 && ed.state.edit.captions?.style && ed.state.edit.captions.on !== false, ed.state.edit.captions);
    if (!$('.ev-tl')?.offsetHeight) press('Timeline');
    await wait(900);
    const st = $('.ev-stage'), r = st.getBoundingClientRect();
    is('the stage is 9:16 and on screen', Math.abs(r.width / r.height - 9 / 16) < 0.01 && inside(st) && r.height > 200, [r.width, r.height]);
    ed.seek(5);
    await shot(5);

    // Framing: drag, slider, undo, one clip.
    const x0 = $('.ev-stage video').style.objectPosition;
    const at = () => ed.state.edit.reframe?.x;
    is('starts on the face', at() == null && x0, x0);
    const cx = r.left + r.width / 2, cy = r.top + r.height * 0.35;
    mouse(st, 'pointerdown', cx, cy); mouse(window, 'pointermove', cx + 40, cy); mouse(window, 'pointerup', cx + 40, cy);
    is('dragging the picture right shows more of the left', at() < 0.7 && at() > 0.4, at());
    out.framing.dragged = at();
    await shot(6);
    ed.undo();
    is('and it can be undone', at() == null && $('.ev-stage video').style.objectPosition === x0, [at(), $('.ev-stage video').style.objectPosition]);
    sh.toggle(true);
    const sl = $('input[type=range]', pop());
    sl.value = '20'; sl.dispatchEvent(new Event('input', { bubbles: true })); sl.dispatchEvent(new Event('change', { bubbles: true }));
    is('the slider frames the whole short', at() < 0.4, at());
    out.framing.slider = at();
    await shot(7);
    sh.toggle(false);
    ed.undo();
    const clip = ed.state.edit.clips.at(-1);
    ed.select({ type: 'clip', id: clip.id });
    await wait(200);
    const own = $('.ev-side input[aria-label="Framing, left to right"]');
    is('a clip has its own framing', !!own);
    own.value = '50'; own.dispatchEvent(new Event('input', { bubbles: true })); own.dispatchEvent(new Event('change', { bubbles: true }));
    is('only that clip moves', ed.state.edit.clips.at(-1).reframe && !ed.state.edit.clips[0].reframe && at() == null, ed.state.edit.clips);
    ed.seek(28);
    await shot(8);
    ed.select(null);

    // Review, and the export.
    await until('the caption font is made (once per Mac)', () => [...document.fonts].some((f) => /Rubik/.test(f.family) && f.status === 'loaded'), 30);
    press('Review'); await wait(400); ed.seek(5); await shot(9);
    ed.toggleExport(true); await wait(200); await shot(10);
    const res = await desk.edit.run(short, ['render', '--progress', 'json', '--codec', 'h264'], 'export').catch((e) => ({ ok: false, error: String(e) }));
    out.export = { ok: res.ok, error: res.error };
    is('it exports', res.ok, res);
    ed.toggleExport(false);

    // Back to the wide video.
    await d.switchTo(id); await d.setStep('edit'); await ready(id); await wait(500);
    const w = $('.ev-stage').getBoundingClientRect();
    is('the video is still 16:9', Math.abs(w.width / w.height - 16 / 9) < 0.02 && !$('.ev-stage video').style.objectPosition, [w.width, w.height, $('.ev-stage video').style.objectPosition]);
    $('.rl-all').click();
    await until('the shorts have upright pictures', () => $$('.ov-card.child img.tall').filter((i) => i.naturalHeight > i.naturalWidth).length === 3);
    await shot(11);
    out.done = true;
  } catch (e) { out.error = `${e.message || e}`; out.stack = e.stack; await emit({ shot: 99 }, 99); await wait(800); }
  await window.__TAURI__.core.invoke('harness_report', { json: JSON.stringify(out) });
})();
