// Run by sounds.sh on its disposable project.
(async () => {
  const REMOTE = '__MODE__' === 'remote';
  const d = window.__desk, ed = d.editStep;
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const emit = (obj, snapshot) => window.__TAURI__.core.invoke('harness_report', { json: JSON.stringify(obj), progress: snapshot !== undefined, snapshot });
  const out = { steps: [], heard: [] };
  const until = async (what, test, secs = 15) => { for (const end = Date.now() + secs * 1000; Date.now() < end;) { const v = await test(); if (v) return v; await wait(60); } throw Error(`${what} · toast: ${$('.ev-toast')?.textContent} · library: ${JSON.stringify({ ...ed.state.soundLibrary, items: ed.state.soundLibrary?.items?.length })} · visible ${ed.visible} edit ${ed.state.edit?.sounds?.length} ${ed.state.view} ${ed.state.sounds.length} ${JSON.stringify(ed.state.soundState)}`); };
  const is = (what, ok, saw) => { if (!ok) throw Error(`${what}: ${JSON.stringify(saw)}`); out.steps.push(what); };
  const shot = async (n) => { await wait(350); await emit({ shot: n }, n); await wait(500); };
  const press = (text, root = document) => { const b = $$('button', root).find((x) => x.textContent.trim() === text && !x.disabled); if (!b) throw Error(`No button “${text}”`); b.click(); };
  const point = (el, type, x, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
  const mid = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const drag = async (el, [x, y], [x1, y1]) => { point(el, 'pointerdown', x, y); for (const p of [0.3, 0.7, 1]) { point(window, 'pointermove', x + (x1 - x) * p, y + (y1 - y) * p); await wait(20); } point(window, 'pointerup', x1, y1); await wait(80); };
  const input = (el, v, type = 'input') => { el.value = v; el.dispatchEvent(new Event(type, { bubbles: true })); };
  const block = (id) => $(`.tl-block.sound[data-id="${id}"]`);
  const sound = (id) => ed.state.sounds.find((s) => s.id === id);
  const saved = () => ed.state.edit.sounds || [];
  try {
    const id = d.snap.state.articles[0].id;
    is('fixture', id === 'P0000000-0000-4000-8000-000000000001');
    for (const k of ['editSideTab', 'editSnap', 'editTimelineExtra', 'soundFavorites']) localStorage.removeItem(k);
    await d.switchTo(id);
    await d.setStep('edit');
    await until('the editor opens', () => ed.state.view === 'editor' && ed.state.S?.folder);
    is(REMOTE ? 'edits on the other Mac' : 'edits here', !!ed.state.S.remote === REMOTE, ed.state.S.remote);
    press('Timeline');
    await until('the words load', () => ed.state.words > 20);
    ed.captions.openTab('library'); // development builds share window storage: another check may have left the Captions tab open
    await until('the library is made on first use', () => $$('.ev-snd').length > 30, 40);
    // Cleared under the open panel (the project was opened again while it couldn't redraw): it asks again by itself.
    ed.sounds.reset(); ed.setPps(20); is('a cleared library loads again', !!ed.sounds.library?.busy); ed.setPps(1);
    await until('the library is back', () => ed.sounds.library?.items?.length > 30 && $$('.ev-snd').length > 30);
    press('Add music or sound effects');
    await shot(1); // the empty row and the library

    // Listen, then find one.
    const first = $('.ev-snd-main'); first.click();
    is('a click plays it', $$('.ev-snd.on').length === 1); await wait(500);
    first.click(); is('another stops it', !$$('.ev-snd.on').length);
    const search = $('.ev-sounds input[type=search]');
    input(search, 'calm'); is('search', $$('.ev-snd').length >= 1 && $$('.ev-snd').length < 15, $$('.ev-snd').length);

    // Music from the + button, at the start.
    ed.seek(0);
    $('.ev-snd[data-id="calm-drift"] button[title^="Add at"]').click();
    const m = await until('music is added', () => ed.state.sounds.find((s) => s.kind === 'music'));
    is('it runs to the end, under the voice', m.toEnd && m.duck && m.start === 0 && Math.abs(m.end - ed.state.lay.duration) < 0.01, m);
    is('its file is in the project', m.file.startsWith('Edit/sounds/'), m.file);
    await until('it loads', () => ed.state.soundState.loaded === 1);

    // An effect dragged onto a graphic: attached, and it goes where the graphic goes.
    ed.select(null); input($('.ev-sounds input[type=search]'), 'pop');
    $('.ev-snds').scrollIntoView({ block: 'center' }); await wait(700); // the save's own refresh redraws both
    const graphic = () => $('.tl-block.ovl[data-id="g1"]'), g = graphic(), item = $('.ev-snd-main');
    await drag(item, mid(item), mid(g));
    const s = await until('an effect is added', () => ed.state.sounds.find((q) => q.kind === 'sfx'));
    is('on the graphic it was dropped on', s.on === 'g1', s);
    await wait(700);
    const before = s.start, at = mid(graphic()); await drag(graphic(), at, [at[0] - 60, at[1]]);
    is('it moves with its graphic', sound(s.id).start < before - 0.5, [before, sound(s.id).start]);
    ed.key('z', { metaKey: true }); is('undo puts both back', Math.abs(sound(s.id).start - before) < 0.01, sound(s.id));
    ed.select({ type: 'sound', id: s.id }); await shot(2);

    // The music: fade handle, trim, volume, undo.
    ed.select({ type: 'sound', id: m.id }); await wait(80);
    const fade = $('.grip.fade.out', block(m.id)), f0 = sound(m.id).fadeOut;
    await drag(fade, mid(fade), [mid(fade)[0] - 40, mid(fade)[1]]);
    is('the fade grows', sound(m.id).fadeOut > f0 + 0.3, [f0, sound(m.id).fadeOut]);
    const right = $('.grip.r', block(m.id));
    await drag(right, mid(right), [mid(right)[0] - 120, mid(right)[1]]);
    is('trimmed at the end', !sound(m.id).toEnd && sound(m.id).end < ed.state.lay.duration - 1, sound(m.id));
    ed.key('z', { metaKey: true }); is('undo', sound(m.id).toEnd);
    ed.key('Backspace'); is('deleted', !sound(m.id)); ed.key('z', { metaKey: true }); is('undo brings it back', !!sound(m.id));
    ed.select({ type: 'sound', id: m.id }); await until('its waveform', () => ed.state.soundState.loaded === 2); await shot(3);

    // Playing: on the voice's clock, down under speech, up in the pause (12.6–17.2 s).
    const mix = ed.sounds;
    const listen = async (at, ms) => { ed.seek(at); await wait(250); ed.play(); await wait(ms); const st = ed.state.soundState, l = st.live.find((q) => q.id === m.id); out.heard.push({ at, T: ed.state.T, clock: st.T, gain: l?.gain }); return { st, l }; };
    let a = await listen(6, 900);
    is('music plays', a.st.running && a.l, a.st);
    is('in step with the picture', Math.abs(a.st.T - ed.state.T) < 0.12, [a.st.T, ed.state.T]);
    is('at the level the export has', Math.abs(a.l.gain / mix.gainOf(m.id, a.st.T) - 1) < 0.1, [a.l.gain, mix.gainOf(m.id, a.st.T)]);
    const low = a.l.gain;
    ed.editSound(m.id, (q) => { q.gain = -10; }); await wait(350);
    is('louder while it plays', ed.state.soundState.live.find((q) => q.id === m.id)?.gain > low * 1.5, ed.state.soundState);
    ed.key('z', { metaKey: true });
    a = await listen(14, 700);
    is('it comes up in the pause', a.l.gain > low * 1.8, [low, a.l.gain]);
    ed.key('l'); ed.key('l'); await wait(500); is('at a higher speed too', ed.state.rate > 1 && ed.state.soundState.running, [ed.state.rate, ed.state.soundState]);
    ed.pause(); await wait(60); is('silent when paused', !ed.state.soundState.running && !ed.state.soundState.live.length, ed.state.soundState);

    // Your own file: into the library, named, starred, and away again.
    const r = await desk.edit.run(id, ['sound', 'import', 'Media/My ding.wav', '--json', 'compact'], 'test');
    is('import', r.ok, r); const mine = JSON.parse(r.out.trim().split('\n').pop());
    ed.select(null); ed.sounds.reload(); input($('.ev-sounds input[type=search]'), '');
    const row = () => $(`.ev-snd[data-id="${mine.id}"]`);
    await until('it shows', row); $('button[title^="Name, tags"]', row()).click();
    input($$('.ev-snd-more input', row())[0], 'Desk bell', 'change');
    await until('renamed', () => row()?.querySelector('b').textContent === 'Desk bell');
    $('.star', row()).click(); await until('starred', () => $('.star.on', row())); row().scrollIntoView({ block: 'center' }); await shot(4);
    press('Delete from library', row()); press('Really delete it?', row()); await until('deleted', () => !row());

    if (REMOTE) { const bad = await desk.edit.run(id, ['sound', 'import', '/etc/hosts'], 'bad'); is('no paths outside the project from another Mac', !bad.ok, bad); }
    // Leave while it plays: nothing keeps sounding.
    ed.seek(3); ed.play(); await wait(500); await d.setStep('write'); await wait(100);
    is('silent after leaving', !ed.state.soundState.running, ed.state.soundState);
    await d.setStep('edit'); await until('back', () => ed.state.view === 'editor' && ed.state.soundState.loaded === 2);
    is('both are saved', saved().length === 2, saved());
    out.done = true;
  } catch (e) { out.error = String(e?.message || e); await emit({ failed: out.error }, 9); }
  await emit(out);
})();
