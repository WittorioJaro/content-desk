// Run by publish.sh on its disposable project.
(async () => {
  const WORK = '__WORK__', REMOTE = '__MODE__' === 'remote';
  const d = window.__desk, ed = d.editStep, pub = d.publishStep;
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const emit = (obj, snapshot) => window.__TAURI__.core.invoke('harness_report', { json: JSON.stringify(obj), progress: snapshot !== undefined || obj.clipboard !== undefined, snapshot });
  const out = { steps: [] };
  const t0 = Date.now();
  const until = async (what, test, secs = 15) => {
    for (const end = Date.now() + secs * 1000; Date.now() < end;) { const v = await test(); if (v) return v; await wait(80); }
    throw Error(`${what} · ${$('#publish-view .pb-archive')?.innerText} · ${$('.ev-toast')?.textContent} · ${$('#toast')?.textContent}`);
  };
  const is = (what, ok, saw) => { if (!ok) throw Error(`${what}: ${JSON.stringify(saw)}`); out.steps.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${what}`); };
  const shot = async (n) => { if (n > 5 && n < 10) $('.pb-side').scrollTop = 9999; await wait(500); await emit({ shot: n }, n); await wait(700); };
  const clipboard = async (what) => { await emit({ clipboard: what }); await wait(1100); };
  // Where the archive test put things, for publish.sh to clean up.
  desk.edit.onRun(({ tag, line }) => { if (tag === 'archive' && line.includes('"trashed"')) emit({ trashed: JSON.parse(line).trashed, clipboard: 'none' }); });
  const data = (...files) => { const t = new DataTransfer(); for (const f of files) t.items.add(f); return t; };
  const paste = (el, t) => el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: t, bubbles: true, cancelable: true }));
  const drop = (el, t) => el.dispatchEvent(new DragEvent('drop', { dataTransfer: t, bubbles: true, cancelable: true }));
  const type = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
  const press = (text, root = document) => { const b = $$('button', root).find((x) => x.textContent.trim() === text && !x.disabled); if (!b) throw Error(`No button “${text}”`); b.click(); };
  const has = (text, root = document) => $$('button', root).some((x) => x.textContent.trim() === text && !x.disabled);
  try {
    const a = d.snap.state.articles[0], id = a.id;
    is('fixture', id === 'P0000000-0000-4000-8000-000000000001', a);
    // Left over from an earlier run.
    for (const k of Object.keys(localStorage)) if (k.includes(id)) localStorage.removeItem(k);
    await d.switchTo(id);
    await d.setStep('edit');
    await until('the editor opens', () => ed.state.view === 'editor' && ed.state.S?.folder);
    const folder = ed.state.S.folder;
    is('works on the disposable project', folder.includes('/desk-publish-') && folder.includes('/fixture/projects/'), folder);
    is(REMOTE ? 'edits on the other Mac' : 'edits here', !!ed.state.S.remote === REMOTE, ed.state.S.remote);

    // Chat: a video copied in Finder, a picture that is only on the clipboard, and text.
    const box = $('.ev-compose textarea');
    const chips = () => $$('.ev-compose .ev-attach:not(.busy) span:not(.ic)').map((x) => x.textContent);
    await clipboard('video');
    paste(box, data(new File(['x'], 'B-roll żółw.mov', { type: 'video/quicktime' })));
    await until('a copied video becomes media', () => chips().length === 1);
    await clipboard('none');
    const c = document.createElement('canvas'); c.width = 1280; c.height = 720;
    const g = c.getContext('2d'); g.fillStyle = '#5A8CFF'; g.fillRect(0, 0, 1280, 720);
    const png = await new Promise((r) => c.toBlob(r, 'image/png'));
    paste(box, data(new File([png], 'image.png', { type: 'image/png' })));
    await until('a pasted picture becomes media', () => chips().length === 2);
    is('the picture gets a name', /^Pasted \d{4}-\d\d-\d\d at .*\.png$/.test(chips()[1]), chips());
    const media = (await desk.files.list(id, 'Media')).entries;
    const video = media.find((e) => e.name.endsWith('.mov'));
    is('both are in the project’s Media folder', media.length === 2 && video.size > 100000 && video.path.startsWith(folder), media);
    const got = await fetch(`${(await desk.files.list(id, 'Media')).mediaBase}${video.path.split('/').map(encodeURIComponent).join('/')}`, { headers: { Range: 'bytes=0-99' } });
    is('the window can play them', got.status === 206, got.status);
    type(box, 'Use the turtle clip in the middle.');
    await shot(1);
    await ed.sendRevision();
    await until('the message is sent', () => ed.state.S.job?.brief?.includes('Attached media'));
    is('the agent is told which files', ed.state.S.job.brief.includes('- Media/B-roll żółw.mov\n- Media/Pasted '), ed.state.S.job.brief.slice(0, 600));
    await until('the stand-in agent ends', () => !ed.state.S.running, 20);
    is('the chat shows them', $$('.ev-request .ev-attach').length === 2 && chips().length === 0 && !$('.ev-request').textContent.includes('Attached media'), $('.ev-request')?.innerText);
    await shot(2);

    await ed.exportNow();
    ed.toggleExport(true);
    await until('export', () => ed.state.S.exports?.length, 5);
    await shot(3);
    press('Next: publish');

    // Publish
    await until('the Publish page opens', () => d.step === 'publish' && $('#publish-view .pb-main'));
    $$('.pb-title input').forEach((x, i) => type(x, ['How I built a desk', 'I built a desk in a day', 'This desk took one day'][i]));
    await clipboard('thumbs');
    drop($('.pb-thumbs'), data(new File(['x'], 'thumb one.png', { type: 'image/png' })));
    await until('two thumbnails', () => $$('.pb-thumb img').length === 2 && $$('.pb-thumb img').every((i) => i.naturalWidth));
    is('a small one is flagged', $('#publish-view .pb-sec .ev-warn').textContent.includes('B is smaller than 1280×720'), $('#publish-view .pb-sec .ev-warn').textContent);
    const kept = (await desk.files.list(id, 'Publish')).entries.map((e) => e.name);
    is('thumbnails are kept with the project', kept.includes('thumb one.png') && kept.includes('thumb two.png'), kept);
    press('Write it for me');
    await until('description and timestamps', () => pub.state.description.includes('How we build') && !pub.state.drafting);
    is('timestamps start at 0:00', pub.state.stamps.startsWith('0:00 Start\n0:'), pub.state.stamps);
    const stamps = $('#publish-view textarea.mono');
    type(stamps, `${stamps.value}\nnot a time`);
    await until('a bad timestamp is explained', () => $$('#publish-view .ev-warn').some((x) => x.textContent.includes('Can’t read')));
    press('Write again');
    await wait(100);
    type(stamps, '0:00 Start\n0:14 Middle\n0:27 End');
    await until('my own timestamps are saved', () => !pub.state.drafting && !Object.keys(pub.state.pending).length && pub.state.kit.chapterText === '0:00 Start\n0:14 Middle\n0:27 End');
    await shot(4);
    await d.setStep('write'); await d.setStep('publish');
    await until('it is all there again', () => $$('.pb-title input')[2]?.value === 'This desk took one day' && $$('.pb-thumb img').length === 2);

    // Files window
    const { openFiles, showProjectFolder } = await import('./files.js');
    if (REMOTE) { $('#project-folder').click(); } else openFiles(id);
    await until('the files window lists the project', () => $$('#overlay-files .fl-file b').some((x) => x.textContent === 'Publish'));
    $$('#overlay-files .fl-file').find((x) => x.textContent.includes('Publish')).click();
    await until('thumbnails show', () => $$('#overlay-files .fl-th img').filter((i) => i.naturalWidth).length === 2);
    paste(document.body, data(new File(['x'], 'thumb one.png', { type: 'image/png' })));
    await until('files paste into the open folder', () => $$('#overlay-files .fl-file b').filter((x) => x.textContent.includes('(2).png')).length === 2);
    await shot(5);
    d.closeAll();
    is('pasting there leaves the test alone', $$('.pb-thumb img').length === 2, 0);

    // Archive
    const box2 = () => $('#publish-view .pb-archive');
    await until('nothing is set up to begin with', () => has('Choose a folder', box2()));
    press('Choose a folder', box2());
    type($('input', box2()), `${WORK}/archive`);
    press('Save', box2());
    await until('ready to archive', () => has('Archive now', box2()));
    is('posting does nothing until you choose', $('select', box2()).value === 'off', $('select', box2()).value);
    $('.pb-side').scrollTop = 9999;
    is('the side panel scrolls', $('.pb-side').scrollTop > 50, $('.pb-side').scrollTop);
    await shot(6);
    press('Archive now', box2());
    await until('archived', () => box2().textContent.includes('Local files are still here'), 30);
    press('Free up space…', box2());
    await shot(7);
    press('Move to Trash', box2());
    await until('local media in the Trash', () => has('Restore', box2()), 30);
    const left = (await desk.files.list(id, '')).entries.map((e) => e.name);
    is('the script and this page stay', left.includes('Publish') && !left.includes('Recordings') && !left.includes('Edit'), left);
    await until('titles and thumbnails still show', () => $$('.pb-title input')[0]?.value === 'How I built a desk' && $$('.pb-thumb img').every((i) => i.naturalWidth));
    await shot(8);
    await d.setStep('edit');
    await until('Edit says where it went', () => $('.ev-empty h2')?.textContent === 'This project is archived');
    await d.setStep('publish');
    await until('restore', () => has('Restore', box2()));
    press('Restore', box2());
    await until('restored', () => has('Archive again', box2()), 30);

    // Marking it posted does what was chosen
    const select = $('select', box2());
    select.value = 'offload'; select.dispatchEvent(new Event('change', { bubbles: true }));
    await until('saved', () => $('select', box2())?.value === 'offload');
    press('Mark as posted');
    await until('posting archives and frees space', () => has('Restore', box2()), 20);
    is('marked as posted', !!d.snap.state.articles[0].posted?.youtube, d.snap.state.articles[0].posted);
    await shot(9);
    press('Restore', box2());
    await until('restored again', () => has('Archive again', box2()), 30);
    out.done = true;
  } catch (e) { out.error = `${e?.message || e}`; out.at = e?.stack; await shot(99).catch(() => {}); }
  await emit(out);
})();
