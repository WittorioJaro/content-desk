(async()=>{
 const d=window.__desk, ed=d.editStep, wait=ms=>new Promise(r=>setTimeout(r,ms));
 const report=(obj,progress=false,snapshot)=>window.__TAURI__.core.invoke('harness_report',{json:JSON.stringify(obj),progress,snapshot});
 try {
 const id='P0000000-0000-4000-8000-000000000001';
 await d.switchTo(id); await d.setStep('edit');
 for(let i=0;i<100 && !ed.state.engineReady;i++)await wait(100);
 if(!ed.state.S.folder.endsWith('/projects/Test Project'))throw Error('Expected disposable fixture');
    document.querySelector('.ev-modes button:last-child').click();
 const initial=ed.state.edit.overlays.length;
 await report({engine:ed.state.engine,initial},true,31);
 await wait(1000);
 await ed.openGallery();
 for(let i=0;i<160 && ed.state.edit.overlays.length===initial;i++)await wait(100);
 if(ed.state.edit.overlays.length===initial)throw Error('No gallery placement');
 const added=ed.state.edit.overlays.at(-1);
 await report({scene:added.scene},true);
 for(let i=0;i<5;i++){
   const k=await ed.addElement('image',{props:{image:ed.state.S.folder+'/B-roll/photo.png'},at:9+i*6});
   if(!k)throw Error('Placement failed');
   ed.play();await wait(90);ed.seek(0);ed.pause();ed.key('Backspace');
 }
 for(let i=0;i<80;i++)ed.seek((i*17)%90);
 ed.seek(3);ed.play();await wait(1700);ed.pause();
 if(ed.state.T<3.4)throw Error('Playback stalled '+ed.state.T);
 await report({T:ed.state.T,playing:ed.state.playing,overlays:ed.state.edit.overlays.length},true,33);
 await wait(1900);
 await report({ok:true});
 }catch(e){await report({error:String(e)})}
})();
