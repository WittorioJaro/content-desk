// Run only against setup-playback.mjs's disposable project. Never launch a real edit.
(async () => {
  const d = window.__desk, ed = d.editStep, wait = ms => new Promise(resolve => setTimeout(resolve,ms));
  const report = (obj,progress=false,snapshot) => window.__TAURI__.core.invoke('harness_report',{json:JSON.stringify(obj),progress,snapshot});
  const get = selector => document.querySelector(selector);
  const check = (v,msg) => { if (!v) throw Error(msg); };
  try {
    await d.switchTo('P0000000-0000-4000-8000-000000000001');
    await d.setStep('edit');
    for(let i=0;i<100 && !ed.state.engineReady;i++) await wait(100);
    check(ed.state.S.folder.endsWith('/projects/Test Project'),'Expected disposable fixture');
    check(ed.state.review && !get('.ev-tl').offsetWidth && !get('.ev-side').offsetWidth,'Expected Review');
    check(!ed.state.strips.length,'Unexpected filmstrips');
    while (get('.ev-pending .ev-icon')) get('.ev-pending .ev-icon').click();
    const modes = get('.chrome.top .ev-modes');
    check(modes?.offsetWidth && modes.nextElementSibling.id === 'motion-gallery','Workspace controls in toolbar');
    check(modes.getBoundingClientRect().left >= get('.steps').getBoundingClientRect().right,'Workspace overlaps steps');
    const clips = document.querySelectorAll('.ev-segment.clip');
    const visuals = document.querySelectorAll('.ev-segment.motion, .ev-segment.footage');
    check(clips.length === ed.state.lay.clips.length && visuals.length === ed.state.ovs.length,'Overview counts');
    const zooms = document.querySelectorAll('.ev-segment.zoom');
    check(zooms.length === ed.state.zms.length,'Zoom count');
    zooms.forEach((b,i) => {
      const z = ed.state.zms[i];
      b.click();
      check(Math.abs(ed.state.T-z.start)<.01,'Zoom seek');
      check(Math.abs(parseFloat(b.style.width)*ed.state.lay.duration/100-(z.end-z.start))<.01,'Zoom range');
      check(b.getAttribute('aria-label').includes('%'),'Zoom scale');
      ed.seek(Math.max(0,z.start-.2));
      if (z.start>.2 && !ed.state.ovs.some(o => o.start>z.start-.2 && o.start<z.start)) {
        get('.ev-visual-steps button:last-child').click();
        check(Math.abs(ed.state.T-z.start)<.01,'Step to zoom');
      }
    });
    const preview = get('.ev-stage').getBoundingClientRect();
    check(preview.width <= 1521 && preview.left >= 10,'Preview bounds');
    check(get('.ev-map-legend').scrollWidth <= get('.ev-map-legend').clientWidth+1,'Legend overflow');
    if (clips.length > 1) {
      clips[1].click();
      check(Math.abs(ed.state.T-ed.state.lay.clips[1].start)<.01,'Clip jump');
    }
    for (const [kind,isFootage] of [['motion',false],['footage',true]]) {
      const o = ed.state.ovs.find(o => ['broll','screen','image'].includes(o.kind) === isFootage);
      if (!o) continue;
      get('.ev-segment.'+kind).click();
      check(Math.abs(ed.state.T-o.start)<.01,'Visual jump '+kind);
    }
    ed.seek(0);
    const next = [...ed.state.ovs,...ed.state.zms].sort((a,b)=>a.start-b.start).find(o => o.start>.01);
    if (next) {
      get('.ev-visual-steps button:last-child').click();
      check(Math.abs(ed.state.T-next.start)<.01,'Next visual');
    }
    await report({clips:clips.length,visuals:visuals.length,zooms:zooms.length,window:[innerWidth,innerHeight],preview:preview.width,toolbar:true},true);
    const rail = get('.ev-rail input');
    rail.value = 36;
    rail.dispatchEvent(new Event('input'));
    ed.key('m');
    const input = get('.ev-note input');
    check(input === document.activeElement,'M should focus note');
    input.value = 'Hold on this shot until I finish the sentence.';
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
    ed.addNote('Let the screen recording play a little longer.',193);
    ed.seek(70);
    get('.ev-pin').click();
    check(Math.abs(ed.state.T-36)<0.1,'Marker seek');
    await wait(800);
    await report({review:true,notes:ed.state.notes.length,engine:ed.state.engine,at:ed.state.T},true,41);
    await wait(750);
    const msg = get('.ev-compose textarea');
    msg.value = 'Keep the pacing natural throughout.';
    msg.dispatchEvent(new Event('input'));
    get('.ev-modes button:last-child').click();
    await wait(600);
    check(get('.ev-tl').offsetWidth && get('.ev-side').offsetWidth && !ed.state.review,'Timeline hidden');
    await report({timeline:true,at:ed.state.T},true,42);
    await wait(550);
    get('.ev-modes button').click();
    check(msg.value && Math.abs(ed.state.T-36)<.1,'Draft or time lost');
    ed.play(); await wait(1100); ed.pause();
    check(ed.state.T>36.4,'Playback stalled');
    let args;
    const mock = async (...values) => { args=values; return {ok:false,error:'Synthetic failure'}; };
    window.desk.edit.start = mock;
    check(window.desk.edit.start===mock,'Mock required');
    await ed.sendRevision();
    check(args && args[2] && args[4]===false && args[1].includes(msg.value) && args[1].includes('At 0:36') && args[1].includes('At 3:13'),'Full revision with message and pins');
    check(ed.state.notes.length===2 && msg.value,'Failed launch kept drafts');
    await report({ok:true,at:ed.state.T,fullRevision:true,draftRetained:true});
  } catch(e) { await report({error:String(e),stack:e.stack}); }
})();
