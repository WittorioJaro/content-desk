// Run only on the synthetic fixture in archive.sh.
(async () => {
  const d = window.__desk, ed = d.editStep;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (test, message) => {
    for (let i=0; i<180; i++) { if (test()) return; await wait(100); }
    throw Error(message + ' ' + document.querySelector('.ev-archive')?.innerText);
  };
  const emit = (obj, snapshot) => window.__TAURI__.core.invoke('harness_report',
    { json: JSON.stringify(obj), progress: snapshot !== undefined, snapshot });
  const result = {};
  const button = text => [...document.querySelectorAll('.ev-archive button')].find(b => b.textContent === text);
  try {
    const a = d.snap.state.articles[0];
    if (a.title !== 'Test Project' || a.id !== 'P0000000-0000-4000-8000-000000000001') throw Error('Wrong fixture');
    await d.switchTo(a.id);
    document.querySelector('#steps [data-step="edit"]').click();
    await until(() => ed.state.view === 'editor' && ed.state.S?.folder, 'Editor did not load');
    const folder = ed.state.S.folder;
    if (!/\/desk-archive-[^/]+\/fixture\/projects\/Test Project$/.test(folder)) throw Error('Expected disposable archive fixture');
    ed.toggleExport(true);
    await until(() => button('Set up'), 'No setup');
    if (button('Send project to archive')) throw Error('Review unlocked archiving');
    button('Set up').click();
    button('Find servers').click();
    await until(() => button('Save path'), 'Discovery stalled');
    result.discovery = document.querySelectorAll('.ev-archive .ev-export').length;
    const input = document.querySelector('.ev-archive-path');
    input.value = folder.replace(/\/fixture\/projects\/Test Project$/, '/destination');
    input.dispatchEvent(new Event('input'));
    button('Save path').click();
    await until(() => button('Change'), 'Save failed');
    await ed.exportNow();
    await until(() => button('Send project to archive'), 'No archive button');
    await emit({ phase:'exported' }, 51);
    await wait(1000);
    button('Send project to archive').click();
    await until(() => document.querySelector('.ev-archive')?.textContent.includes('Verified '), 'Archive failed');
    result.verified = true;
    await emit(result, 52);
    await wait(1000);
  } catch (e) { result.error = String(e); }
  await emit(result);
})();
