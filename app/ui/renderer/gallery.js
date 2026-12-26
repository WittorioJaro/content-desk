const {core:{invoke},event}=window.__TAURI__;
const $=s=>document.querySelector(s), video=$('video'), grid=$('#grid'), status=$('#status');
const id=window.__TAURI__.window.getCurrentWindow().label.slice('gallery-'.length);
let base, items=[], category='All', selected, loading, placing=false;
const featuredIds=['growth-curve','product-handoff','chapter','gauge-ring','parallel-runs','prompt-card'];
const rank=t=>featuredIds.includes(t.id)?featuredIds.indexOf(t.id):100;
const title=t=>t.label.replace(/[-_]/g,' ').replace(/^./, c=>c.toUpperCase());
const url=p=>base+p.split('/').map(encodeURIComponent).join('/');
async function run(...args) {
  const result=await invoke('edit_run',{id,args:['gallery',...args,'--json','compact'],tag:'gallery-'+id+'-'+args.join('')});
  if(!result.ok) throw Error(result.error || 'Could not load preview');
  return JSON.parse(result.out.trim().split('\n').pop());
}
function display(){
  const q=$('#query').value.toLowerCase().trim();
  const matches=items.slice().sort((a,b)=>rank(a)-rank(b)).filter(t=>(category==='All'||category===t.category||(category==='Saved'&&t.custom))&&
    [t.id,t.label,t.category,...t.tags].join(' ').toLowerCase().includes(q));
  $('#count').textContent=matches.length;
  grid.replaceChildren();
  if(!matches.length) grid.textContent='No matching designs.';
  for(const t of matches){
    const b=document.createElement('button'); b.className='tile'; b.dataset.id=t.id;
    b.setAttribute('aria-current',String(t===selected));
    b.innerHTML='<div class="poster"></div><div class="line"><span></span><small></small></div>';
    if(t.ready){const img=new Image();img.alt='';img.loading='lazy';img.src=url(t.poster);b.firstChild.append(img)}
    b.querySelector('span').textContent=title(t);
    b.querySelector('small').textContent=t.duration+'s';
    b.onclick=()=>choose(t);grid.append(b);
  }
}
const playButton=$('#play'), scrub=$('#scrub');
video.onclick=playButton.onclick=()=> video.paused ? video.play().catch(e=>status.textContent=e.message) : video.pause();
video.onplay=()=>playButton.textContent='Ⅱ';
video.onpause=()=>playButton.textContent='▶';
video.ontimeupdate=()=>{
  scrub.value=video.currentTime/(video.duration||1);
  $('output').textContent=video.currentTime.toFixed(1)+' s';
};
scrub.oninput=()=>{ if(Number.isFinite(video.duration))video.currentTime=+scrub.value*video.duration };
let values;
async function controls(t){
  values=structuredClone(t.props || {});
  const form=$('form'); form.replaceChildren();
  function addFields(obj,prefix=''){
    for(const [key,value] of Object.entries(obj)){
      const name=prefix + (Array.isArray(obj) ? Number(key)+1 : key.replace(/[A-Z]/g,c=>' '+c.toLowerCase()));
      if(value && typeof value==='object'){addFields(value,name+' ');continue}
      const label=document.createElement('label');
      label.textContent=name[0].toUpperCase()+name.slice(1);
      const input=document.createElement('input');
      input.type=typeof value==='number'?'number':typeof value==='boolean'?'checkbox':'text';
      input.value=value;input.checked=value===true;input.step='any';
      input.oninput=()=>{obj[key]=input.type==='checkbox'?input.checked:input.type==='number'?Number(input.value):input.value};
      label.append(input); form.append(label);
    }
  }
  addFields(values);
  const image=['screen','image'].includes(t.id);
  $('details').hidden=!image&&!form.childElementCount;
  $('details').open=image;
  if(!image)return;
  const select=document.createElement('select');
  select.setAttribute('aria-label','Image from project');
  select.add(new Option('Choose a project image…',''));
  select.onchange=()=>{values.image=select.value};
  form.prepend(select);
  try{
    const r=await invoke('edit_run',{id,args:['assets','--no-sync','--no-sheets','--json','compact'],tag:'gallery-files-'+crypto.randomUUID()});
    if(r.ok)for(const item of JSON.parse(r.out).filter(i=>i.type==='image')) select.add(new Option(item.rel,item.file));
    if(select.length===1)select.options[0].text='Add an image to the project folder first';
  }catch(e){if(selected===t)status.textContent=String(e)}
}
function play(){
  video.currentTime=0;
  video.play().catch(e=>{if(e.name!=='AbortError')status.textContent='Press play to start the preview.'});
}
function show(t,autoplay){
  video.poster=url(t.poster); video.src=url(t.video);
  $('#replay').disabled=false;
  status.textContent='';
  if(autoplay)play();
}
function choose(t,autoplay=true){
  selected=t;video.pause();video.removeAttribute('src');video.removeAttribute('poster');video.load();
  for(const b of grid.querySelectorAll('button')) b.setAttribute('aria-current',String(b.dataset.id===t.id));
  $('h2').textContent=title(t);
  $('.meta').textContent=[t.layer==='over'?'Overlay':'Full frame',t.duration+' seconds',t.custom?'Saved':t.category].join('  ·  ');
  controls(t);
  $('#replay').disabled=true;$('#add').disabled=placing;
  if(t.ready)show(t,autoplay);
  else {status.textContent='Preparing preview…'; t.failed=false; prepare()}
}
// A single background job. Selecting another card moves it to the front of the queue.
async function prepare(){
  if(loading) return;
  loading=true;
  try{
    while(true){
      const t=[selected,...items].find(x=>x&&!x.ready&&!x.failed);
      if(!t)break;
      try{Object.assign(t,await run(t.id));display();if(t===selected)show(t,true)}
      catch(e){t.failed=true;if(t===selected)status.textContent=String(e)}
    }
  }finally{loading=false}
}
$('#query').oninput=display;
$('#replay').onclick=play;
$('#add').onclick=async()=>{
  try{
    const props=values;
    if(!props||Array.isArray(props)||typeof props!=='object')throw Error('Use an object of template values.');
    if(['image','screen'].includes(selected.id)&&!props.image)throw Error('Set image to the path of a project image first.');
    placing=true;$('#add').disabled=true;status.textContent='Adding…';
    await event.emitTo('main','motion:add',{id,tpl:selected.id,props});
  }catch(e){placing=false;$('#add').disabled=false;status.textContent=String(e)}
};
try{
  let lastGalleryRemote = null;
  await event.listen('desk:remote-edit', ({ payload }) => {
    const k = payload?.client?.enabled ? (payload.client.url || '') : '';
    if (lastGalleryRemote !== null && k !== lastGalleryRemote) location.reload();
    lastGalleryRemote = k;
  });
  await event.listen('motion:result',({payload})=>{
    if(payload.id!==id)return;
    placing=false;$('#add').disabled=false;status.textContent=payload.message;
  });
  const result=await invoke('edit_state',{id});if(!result.ok)throw Error(result.error);
  base=result.state.mediaBase||'cdmedia://localhost';
  $('#project').textContent=result.state.folder.split('/').pop();
  items=await run();
  for(const c of ['All',...new Set(items.map(t=>t.category).sort()),'Saved']){
    const b=document.createElement('button');b.textContent=c==='ui'?'UI':c[0].toUpperCase()+c.slice(1);
    b.setAttribute('aria-pressed',String(c===category));
    b.onclick=()=>{category=c;for(const btn of $('nav').children)btn.setAttribute('aria-pressed',String(btn===b));display()};
    $('nav').append(b);
  }
  window.addEventListener('focus',async()=>{
    if(loading || !items.length)return;
    try{
      const latest=await run();
      if(latest.map(x=>x.video).join()===items.map(x=>x.video).join())return;
      items=latest;selected=items.find(t=>t.id===selected?.id);display();prepare();
    }catch(e){status.textContent=String(e)}
  });
  display();
  const featured=items.find(t=>t.id==='growth-curve')||items[0];
  choose(featured,false);prepare();
}catch(e){grid.textContent=String(e)}
// The designs are drawn in the video's brand: when that changed while this window was behind, show them again.
let brand;
async function sameBrand(){
  const r=await invoke('edit_state',{id}).catch(()=>null), now=r?.state?.edit?.brand||'';
  if(brand!==undefined&&brand!==now) location.reload();
  brand=now;
}
sameBrand(); addEventListener('focus',sameBrand);
