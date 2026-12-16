// Run with WD_BENCH_JS on the disposable setup-playback fixture only.
(async () => {
  const d = window.__desk, ed = d.editStep;
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
  const report = (data,progress=false) => window.__TAURI__.core.invoke('harness_report',{json:JSON.stringify(data),progress});
  const check = (v,msg) => { if (!v) throw Error(msg); };
  const contexts = [];
  // Meter real decoded samples, muting only this fixture's final output.
  const connect = AudioNode.prototype.connect;
  let meter;
  AudioNode.prototype.connect = function(target,...args) {
    if (!(target instanceof AudioDestinationNode)) return connect.call(this,target,...args);
    contexts.push(this.context);
    meter = this.context.createAnalyser();
    const mute = this.context.createGain();
    mute.gain.value = 0;
    connect.call(this,meter);
    connect.call(meter,mute);
    return connect.call(mute,target);
  };
  async function listen(label) {
    const start = ed.state.T;
    let peak = 0;
    const samples = new Float32Array(2048);
    for(let i=0;i<20;i++) {
      await wait(60);
      meter?.getFloatTimeDomainData(samples);
      for(const v of samples) peak = Math.max(peak,Math.abs(v));
    }
    await report({label,peak,progress:ed.state.T-start,states:contexts.map(c=>c.state)},true);
    check(ed.state.T-start>.5 && peak>.0001,label+' missing audio or stalled');
  }
  try {
    await d.switchTo('P0000000-0000-4000-8000-000000000001');
    await d.setStep('edit');
    for(let i=0;i<100 && !ed.state.engineReady;i++) await wait(100);
    check(ed.state.S.folder.endsWith('/projects/Test Project') && ed.state.engineReady,'fixture');
    ed.seek(36); await wait(500);
    check(!contexts.length && ed.audioStats().aBufSec>0,'idle seek');
    ed.play(); await listen('play');
    ed.pause(); await wait(250); ed.play(); await listen('quick resume');
    check(contexts.length===1,'unnecessary reopen');
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
    await listen('route change');
    check(contexts.length===2 && contexts[0].state==='closed','route restart');
    await contexts[1].suspend();
    await wait(1600);
    await listen('interruption recovery');
    ed.pause(); await wait(2600); ed.seek(36); await wait(400);
    check(ed.audioStats().state==='none' && contexts.every(c=>c.state==='closed'),'idle close');
    await report({label:'idle',state:ed.audioStats().state},true);
    await wait(2200);
    ed.play(); await listen('cold resume');
    ed.pause();
    await report({ok:true});
  } catch(e) { ed.pause(); await report({error:String(e),stats:ed.audioStats()}); }
})();
