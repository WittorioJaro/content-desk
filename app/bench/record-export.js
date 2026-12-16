// Run after the recording audit on the three-excerpt fixture from record-export.py.
(async () => {
  const d = window.__desk, ed = d.editStep;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (test, seconds, message) => {
    const end = Date.now() + seconds * 1000;
    while (!test()) {
      if (Date.now() > end) throw Error(message);
      await wait(100);
    }
  };
  const emit = (obj, snapshot) => window.__TAURI__.core.invoke('harness_report',
    { json: JSON.stringify(obj), progress: snapshot !== undefined, snapshot });
  const result = {};
  try {
    const a = d.snap.state.articles[0];
    if (!['USB Monitor Test', 'Test Project'].includes(a.title) || a.id !== 'P0000000-0000-4000-8000-000000000001') throw Error('Wrong fixture');
    await d.switchTo(a.id);
    document.querySelector('#steps [data-step="edit"]').click();
    await until(() => ed.state.view === 'editor' && ed.state.lay?.clips.length === 3, 25, 'Editor did not load');
    await wait(2000);
    result.duration = ed.state.lay.duration;
    result.engine = ed.state.engine;
    result.clips = ed.state.lay.clips.length;
    document.querySelector('.ev-play').click();
    await until(() => ed.state.T > 1, 10, 'Play did not start');
    await emit({ playing: ed.state.T }, 20);
    await until(() => ed.state.T > result.duration - 1, 40, 'Playback failed across cuts');
    result.played = ed.state.T;
    ed.pause();
    document.querySelector('.export-btn').click();
    const button = document.querySelector('.ev-pop.export .ev-btn.primary');
    if (!button || button.disabled) throw Error('Export unavailable');
    button.click();
    await wait(500);
    await emit({ phase: 'export' }, 21);
    await until(() => !document.querySelector('.export-btn').classList.contains('busy'), 600, 'Export timed out');
    await wait(1000);
    result.output = ed.state.S.exports?.[0]?.path;
    if (!result.output) throw Error(document.querySelector('.ev-pop.export .ev-warn')?.textContent || 'No exported video');
    await emit({ output: result.output }, 22);
    await wait(1500);
  } catch (e) { result.error = String(e); }
  await emit(result);
})();
