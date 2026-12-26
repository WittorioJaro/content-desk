// Run by workspace.sh on its disposable workspace.
(async () => {
  const REMOTE = '__MODE__' === 'remote', PART = '__PART__';
  const d = window.__desk, ed = d.editStep, v = d.videos;
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const emit = (obj, snapshot) => window.__TAURI__.core.invoke('harness_report', { json: JSON.stringify(obj), progress: snapshot !== undefined, snapshot });
  const out = { steps: [] }, t0 = Date.now();
  const id = (n) => `P0000000-0000-4000-8000-00000000000${n}`;
  const NAMES = { 1: 'How I plan a week of videos', 2: 'The desk setup tour', 3: 'Three habits for clear writing', 4: 'Why I stopped multitasking', 5: 'Filming everything with a phone', 6: 'Notes on pricing' };
  const until = async (what, test, secs = 15) => {
    for (const end = Date.now() + secs * 1000; Date.now() < end;) { const x = await test(); if (x) return x; await wait(60); }
    throw Error(`${what} · ${$('.ev-toast')?.textContent} · ${$('#toast')?.textContent} · ${JSON.stringify(Object.keys(NAMES).map((n) => said(n)))}`);
  };
  const is = (what, ok, saw) => { if (!ok) throw Error(`${what}: ${JSON.stringify(saw)}`); out.steps.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${what}`); };
  const shot = async (n) => { await wait(350); await emit({ shot: n }, n); await wait(500); };
  const press = (text, root = document) => { const b = $$('button', root).find((x) => x.textContent.trim() === text && !x.disabled); if (!b) throw Error(`No button “${text}”`); b.click(); };
  const go = (area) => $(`#steps [data-step="${area}"]`).click();
  const railText = () => $$('#rail .rl-item').map((x) => x.innerText.replace(/\n+/g, ' · '));
  const said = (n) => $(`#rail .rl-item[data-id="${id(n)}"]`)?.title.split('\n')[1] ?? $(`.ov-card[data-id="${id(n)}"] .vd-status`)?.textContent ?? null;
  const onlyMine = (n) => { const S = ed.state.S, others = Object.entries(NAMES).filter(([k]) => k !== String(n)).map(([, x]) => x); const text = JSON.stringify([S.log, S.job?.message, S.edit?.title]); return S.folder.endsWith(NAMES[n]) && !others.some((x) => text.includes(x)); };
  const pick = async (n) => { $(`#rail .rl-item[data-id="${id(n)}"]`).click(); await until(`opens ${n}`, () => ed.state.S?.folder?.endsWith(NAMES[n])); };
  try {
    is('fixture', d.snap.state.articles.length === 7 && d.snap.state.articles.every((a) => a.id.startsWith('P0000000-')), d.snap.state.articles.length);
    if (PART === 'again') {
      await until('the lists fill', () => v.info.supported);
      go('edit');
      await until('the video that waited says so', () => said(6) === 'Not started');
      is('the one that ran says it was stopped, or interrupted', ['Stopped', 'Interrupted', 'Needs attention', 'Ready'].includes(said(4)), said(4));
      is('nothing started by itself', !Object.keys(NAMES).some((n) => v.get(id(n))?.running), railText());
      await d.openIn('edit', null);
      await until('all videos', () => $('.ov-card') && v.info.limit === 1);
      await shot(1);
      await d.openIn('edit', id(6));
      await until('its page says what happened', () => $('.ev-queued'));
      await shot(2);
      press('Start now', $('.ev-queued'));
      await until('it starts', () => ed.state.S?.running);
      await until('it ends', () => said(6) === 'Ready', 40);
      await until('and opens', () => ed.state.view === 'editor');
      await shot(3);
      go('record'); await wait(700); await shot(4);
      go('write'); await wait(300); await shot(5);
      go('publish'); await wait(1200); await shot(6);
      go('brand'); await wait(300); await shot(7);
      go('home'); await wait(300); await shot(8);
      $('#steps [data-step="write"]').click();
      out.done = true;
      return;
    }
    for (const k of Object.keys(localStorage)) localStorage.removeItem(k);
    for (const k of ['record', 'edit', 'publish']) d.areas.set(k, null);

    // Areas
    go('edit');
    await until('Edit opens on all videos', () => $$('.ov-card').length === 6 && document.body.classList.contains('all-videos'));
    is('with the short under its video', $$('.ov-card')[1].classList.contains('child') && $$('.ov-card')[1].innerText.includes('The Monday list'), $$('.ov-card')[1].innerText);
    is('without the posted one, or the one that’s only words', !$('#videos-view').innerText.includes('Last month') && !$('#videos-view').innerText.includes('pricing'), 0);
    is('each says where it is', said(1) === 'Ready' && said(3) === 'No edit yet' && said(5) === 'Needs attention', [said(1), said(3), said(5)]);
    await until('pictures', () => $$('.ov-pic img').filter((x) => x.naturalWidth).length === 6, 20);
    await shot(1);

    // One brief, four edits, three at once.
    for (const n of [1, 3, 4, 5]) $(`.ov-card[data-id="${id(n)}"] .ov-check`).click();
    await shot(2);
    press('Edit…', $('.ov-bar'));
    const ta = $('.ov-brief textarea'); ta.value = 'Keep the intro long'; ta.dispatchEvent(new Event('input', { bubbles: true }));
    await shot(3);
    press('Start 4 edits', $('.ov-brief'));
    await until('three are edited, one waits', () => [1, 3, 4, 5].filter((n) => v.get(id(n))?.running).length === 3 && [1, 3, 4, 5].filter((n) => said(n) === 'Queued').length === 1);
    await until('with how far they are', () => $$('.ov-card .vd-bar').length >= 3);
    await shot(4);
    const again = await desk.edit.start(id(1), 'x', false, null, false, 'claude', null);
    is('a second edit of the same video is refused', again.ok === false, again);

    // Work on another video while they run.
    $(`.ov-card[data-id="${id(2)}"] .ov-open`).click();
    await until('the editor opens', () => ed.state.view === 'editor' && ed.state.S?.folder.endsWith(NAMES[2]));
    ed.seek(4); ed.toggleExport(false);
    $$('.ev-modes button').at(-1)?.click();
    await wait(200);
    const over = await ed.addElement('title', { at: 2 });
    ed.addNote('Slower here', 3);
    $('.ev-note input').value = 'half a note';
    await until('a change in it', () => ed.state.edit.overlays.length === 1);
    ed.select({ type: 'overlay', id: ed.state.edit.overlays[0].id });
    ed.seek(5);
    await wait(300);
    const mine = { overlays: ed.state.edit.overlays.length, T: ed.state.T, sel: ed.state.sel?.id, review: ed.state.review };
    await shot(5);
    for (const n of [1, 3, 4, 5, 3, 1]) { await pick(n); await wait(250); is(`${n} shows only its own`, onlyMine(n) && $('.ev-note input').value === '' && ed.state.notes.length === 0 && !ed.state.edit?.overlays?.length, [ed.state.S.folder, ed.state.notes, ed.state.S.log]); }
    await shot(6);
    d.stepVideo(1);
    await until('⌃Tab goes to the next in the list', () => !ed.state.S?.folder.endsWith(NAMES[1]) && ed.state.S);
    await pick(2);
    await until('the editor is back', () => ed.state.view === 'editor');
    const back = { overlays: ed.state.edit.overlays.length, T: ed.state.T, sel: ed.state.sel?.id, review: ed.state.review };
    is('the video I left is as I left it', JSON.stringify(back) === JSON.stringify(mine) && $('.ev-note input').value === 'half a note' && ed.state.notes.length === 1, [mine, back, $('.ev-note input').value]);
    const before = ed.state.undo; ed.undo();
    await wait(200);
    is('and still undoes', ed.state.edit.overlays.length === 0, [ed.state.edit.overlays, ed.state.undo, before]);
    await ed.settled();
    ed.play();
    await until('it plays', () => ed.state.playing);
    await pick(3);
    is('switching stops what was playing', !ed.state.playing && $$('video, audio').every((m) => m.paused), $$('video, audio').map((m) => m.paused));
    for (const n of [2, 3, 2]) $(`#rail .rl-item[data-id="${id(n)}"]`).click();
    await until('back and forth in one go ends on the last', () => ed.state.S?.folder.endsWith(NAMES[2]) && ed.state.view === 'editor');
    await wait(400);
    await ed.addElement('title', { at: 1 });
    await ed.settled();
    is('and it still saves there', ed.state.edit.overlays.length === 1 && $('.ev-note input').value === 'half a note' && !$('.ev-toast.error'), [ed.state.edit.overlays.length, $('.ev-note input').value]);
    ed.undo();
    await ed.settled();

    // Writing another one meanwhile.
    go('write');
    await until('Write has its own video', () => d.currentId && $('#title').value);
    $(`#rail .rl-item[data-id="${id(6)}"]`).click();
    await until('writes 6', () => d.currentId === id(6));
    is('Edit stays on its own', d.areas.get('edit') === id(2), d.areas.get('edit'));
    await shot(7);
    await until('all four edits end, the fourth by itself', () => [1, 3, 4, 5].every((n) => v.get(id(n))?.timeline && !v.get(id(n)).running && v.get(id(n)).job.state === 'done'), 45);
    for (const n of [1, 3, 4, 5]) {
      const s = (await desk.edit.state(id(n))).state;
      is(`${n} got its own edit`, s.edit.title === NAMES[n] && s.edit.notes === `Edited ${NAMES[n]}` && s.brief.includes('Keep the intro long'), [s.edit.title, s.edit.notes]);
    }

    // Exports: three asked for, two at a time, and nothing lost by leaving.
    go('edit'); $('.rl-all').click();
    await until('back on all videos', () => $('.ov-card'));
    for (const n of [1, 2, 3]) $(`.ov-card[data-id="${id(n)}"] .ov-check`).click();
    let most = 0, lined = false;
    const watch = setInterval(() => { const x = [1, 2, 3].map((n) => v.get(id(n))?.exporting); most = Math.max(most, x.filter((e) => e && !e.waiting && e.part < 1).length); lined ||= x.some((e) => e?.waiting); }, 40);
    press('Export', $('.ov-bar'));
    await until('they export', () => most > 0);
    await shot(8);
    await d.openIn('edit', id(3));
    await until('every export ends', () => [1, 2, 3].every((n) => v.get(id(n))?.exported && !v.get(id(n)).exporting), 60);
    clearInterval(watch);
    is('two at a time, the third waited', most === 2 && lined, [most, lined]);
    for (const n of [1, 2, 3]) { const s = (await desk.edit.state(id(n))).state; is(`${n} exported once`, s.exports.length === 1 && s.exports[0].path.startsWith(s.folder), s.exports); }
    is('a note typed on 2 isn’t in 3', $('.ev-note input').value === '', $('.ev-note input').value);
    ed.toggleExport(true);
    await shot(9);
    ed.toggleExport(false);

    // Carry on with the same one.
    $('.rl-next').click();
    await until('Publish this', () => d.step === 'publish' && d.areas.get('publish') === id(3) && $('.pb-main'));
    is('only what can be published is listed', !railText().some((x) => x.includes('pricing')), railText());
    await shot(10);

    if (!REMOTE) {
      // A take for the wrong video.
      const used = await desk.rec.moveTake(id(1), id(6), 'TAKE_20260101_100000');
      is('a take its edit uses stays', used.ok === false && used.error, used);
      go('record');
      await until('Record', () => d.step === 'record' && $('#rail .rl-item'));
      await d.openIn('record', id(4));
      d.record._mock({ recording: true });
      $(`#rail .rl-item[data-id="${id(3)}"]`).click();
      await wait(200);
      is('no switching while it records', d.areas.get('record') === id(4) && $('#toast').textContent.startsWith('Stop recording first'), [d.areas.get('record'), $('#toast').textContent]);
      d.record._mock({ recording: false });
      $(`#rail .rl-item[data-id="${id(3)}"]`).click();
      await until('Record switches between takes', () => d.areas.get('record') === id(3) && d.step === 'record');
      await d.openIn('record', id(4));
      $('#rv-tabs [data-tab="takes"]').click();
      d.record._mock({ link: { status: 'connected', attached: true }, audio: { devices: [], levels: [-30, -30], running: true }, settings: { transcribe: true, minPause: 3, snapSensitivity: 0.5, languages: [], language: 'en-US' }, recording: false, phone: null,
        takes: ['100000', '110000'].map((t) => ({ id: `TAKE_20260104_${t}`, status: 'done', label: 'Ready', inProject: true })) });
      await wait(300);
      await shot(11);
      const sel = $$('.rv-move select').at(-1);
      sel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      is('the other videos are offered', [...sel.options].some((o) => o.value === id(6)) && ![...sel.options].some((o) => o.value === id(4)), [...sel.options].map((o) => o.text));
      sel.value = id(6); sel.dispatchEvent(new Event('change', { bubbles: true }));
      await until('the take is moved', async () => v.get(id(6))?.takes === 1 && v.get(id(4))?.takes === 1);
      is('and listed there', said(6) === '1 take', railText());

      // Leave with one running and one in line.
      await v.setLimit(1);
      const a = await desk.edit.start(id(4), '# Edit brief\n\nx', false, null, false, 'claude', null), b = await desk.edit.start(id(6), '# Edit brief\n\nx', false, null, false, 'claude', null);
      is('one runs, one waits', a.ok && b.ok && b.state.queued?.state === 'queued', [a.error, b.error, b.state?.queued]);
      await wait(800);
    }
    out.done = true;
  } catch (e) { out.error = `${e.message}\n${e.stack}`; await emit({ shot: 99 }, 99).catch(() => {}); await wait(600); }
  finally { out.toasts = $('#toast')?.textContent; emit(out); }
})();
