// Run with WD_BENCH_JS on a disposable setup-playback fixture, with at least two clips.
(async () => {
  const d = window.__desk, ed = d.editStep;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const result = {};
  const require = (condition, message) => { if (!condition) throw Error(message); };
  try {
    const id = 'P0000000-0000-4000-8000-000000000001';
    require(d.snap.state.articles.some(a => a.id === id && a.title === 'Test Project'), 'Wrong fixture');
    await d.switchTo(id);
    await d.setStep('edit');
    for (let i = 0; i < 100 && ed.state.view !== 'editor'; i++) await wait(100);
    const original = ed.state.lay, fps = ed.state.edit.fps;
    require(ed.state.S.folder.endsWith('/projects/Test Project') && original.clips.length > 1, 'Expected disposable timeline');
    document.querySelector('.ev-modes button:last-child').click();
    const t = original.clips[1].start;
    const frame = 1 / fps;
    require(Math.abs(t * fps - Math.round(t * fps)) < 0.0001, 'Expected a frame-aligned cut');
    result.before = original.duration;
    ed.seek(t); ed.key('i');
    ed.seek(t + frame); ed.key('o'); ed.key('Backspace');
    result.after = ed.state.lay.duration;
    require(Math.abs(result.before - result.after - frame) < 0.001, 'One-frame edit failed');
    ed.key('z', { metaKey: true });
    result.undo = ed.state.lay.duration;
    require(result.undo === result.before, 'Undo failed');
    ed.key('z', { metaKey: true, shiftKey: true });
    result.redo = ed.state.lay.duration;
    require(result.redo === result.after, 'Redo failed');
    await wait(1200);
    await window.__TAURI__.core.invoke('harness_report', { progress: true, json: JSON.stringify(result), snapshot: 30 });
    await wait(1600);
  } catch (e) { result.error = String(e); }
  await window.__TAURI__.core.invoke('harness_report', { json: JSON.stringify(result) });
})();
