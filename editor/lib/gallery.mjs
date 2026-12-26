// The gallery only receives encoded media. No project JavaScript runs in its webview.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadMotionIndex, materializeMotionGraphic, motionDir, parseTemplateFile } from './motion-library.mjs';
import { dataRoot, kitForEdit, project } from './config.mjs';
import { renderScene } from './scene/render.mjs';
import { brandItems } from './brands.mjs';
import { UserError, readJSON } from './util.mjs';

export const savedScenes = () => path.join(dataRoot(), 'editor', 'motion', 'saved');
const samples = {
  list: { items: [{label:'Capture the take'}, {label:'Edit the story'}, {label:'Publish'}] },
  system: { hub:'server', satellites:['laptop','phone','cloud','film'], label:'One *home server*' },
  products: { items:['ChatGPT','Gemini','Claude'] },
  'product-handoff': { items:['OpenBot','T3 Code'] },
  'lower-third':{text:'Alex Morgan'}, text:{text:'Make room for *ideas*'},
  title:{text:'The cost of *context*'}, chapter:{index:3,text:'A quieter *workflow*'},
  number:{value:128,unit:'GB'}, callout:{value:24,unit:'hours'},
};
/** The gallery shows the brand of the project it was opened from. */
function galleryKit() {
  const dir = process.env.CDEDIT_PROJECT, file = dir && project(dir).timeline;
  return kitForEdit(file && fs.existsSync(file) ? readJSON(file, null) : null);
}
function entry(t, kit = galleryKit()) {
  const key = createHash('sha256').update('gallery-2'+t.hash+JSON.stringify(samples[t.id])+(kit.theme?.key || '')).digest('hex').slice(0,20);
  const dir = path.join(motionDir(), 'previews', key);
  const ready = ['ready','preview.mp4','poster.jpg'].every(f => fs.existsSync(path.join(dir,f)));
  return { id:t.id, label:t.label, category:t.category, layer:t.layer, duration:t.duration, tags:t.tags,
    props:samples[t.id] || t.defaults, custom:t.source==='custom', ready,
    poster:path.join(dir,'poster.jpg'), video:path.join(dir,'preview.mp4') };
}
export function galleryList() {
  const kit = galleryKit();
  return Object.values(loadMotionIndex().templates).map((t) => entry(t, kit));
}
export async function preview(id) {
  const index = loadMotionIndex(), t = index.templates[id];
  if (!t?.path) throw new UserError('Unknown motion template');
  const item = entry(t);
  if (item.ready) return item;
  const dir = path.dirname(item.video), base=path.dirname(dir);
  fs.mkdirSync(base,{recursive:true});
  const tmp = fs.mkdtempSync(path.join(base,'.work-'));
  try {
    const props = { ...item.props };
    if (['products','product-handoff'].includes(id)) props.items = await brandItems(props.items, tmp, tmp);
    if (['image','screen'].includes(id)) {
      fs.writeFileSync(path.join(tmp,'study.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="760"><rect width="1200" height="760" fill="#ece4d6"/><circle cx="780" cy="320" r="248" fill="#f35d22"/><path d="M0 620L290 310L770 760H0" fill="#454f51"/><path d="M0 760L760 420L1200 700V760" fill="#192122"/><path d="M680 760L1200 390V760" fill="#a59b85"/></svg>');
      props.image = 'study.svg';
    }
    const made = materializeMotionGraphic({ graphics:tmp }, 'sample', id, { index, props });
    for (const f of fs.readdirSync(tmp)) if(f!=='sample') fs.renameSync(path.join(tmp,f),path.join(made.dir,f));
    const kit = galleryKit();
    await renderScene(made.dir, {kit, width:768,height:432,previewWidth:768,fps:24,layer:'full',quick:true,gallery:true});
    for(const f of ['preview.mp4','poster.jpg']) fs.renameSync(path.join(made.dir,f),path.join(tmp,f));
    fs.rmSync(made.dir,{recursive:true});
    fs.writeFileSync(path.join(tmp,'ready'),'');
    if (!fs.existsSync(dir)) {
      try { fs.renameSync(tmp,dir); }
      catch(e) { if (!entry(t).ready) throw e; }
    } else if (!entry(t).ready) {
      for (const f of ['poster.jpg','preview.mp4','ready']) fs.renameSync(path.join(tmp,f),path.join(dir,f));
    }
    return entry(t);
  } finally { fs.rmSync(tmp,{force:true,recursive:true}); }
}

// Publish only reusable, self-contained designs. Raw project props, paths and footage stay in the project.
export function publishDesign(dir, cfg, result) {
  if (!(result.preview || result.file) || result.qa?.errors?.length || result.qa?.warnings?.length) return;
  if (cfg.template && !cfg.libraryId) return;
  const ext = cfg.html ? 'html' : 'mjs', src=path.join(dir,'scene.'+ext);
  const code=fs.readFileSync(src,'utf8');
  const meta=parseTemplateFile(src,{source:'custom',rootDir:dir});
  if (!cfg.libraryId && (!meta.description || !Object.keys(meta.defaults).length)) return;
  const slug=meta.label.toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,30);
  const id = cfg.libraryId || 'design-'+slug+'-'+meta.hash.slice(0,8);
  if (!/^[a-z][a-z0-9-]{1,48}$/.test(id)) throw new UserError('Use a lowercase library name with letters, digits and hyphens.');
  if (/(?:\/Users\/|\/Volumes\/|file:\/\/|Edit\/|Recordings\/)/.test(code)) throw new UserError('Use portable sample defaults before saving a design.');
  if (!meta?.description || !Object.keys(meta.defaults || {}).length) throw new UserError('Include a description and sample defaults in the scene to save it.');
  fs.mkdirSync(savedScenes(),{recursive:true});
  const dest=path.join(savedScenes(),id+'.'+ext);
  const existing=loadMotionIndex().templates[id];
  if (existing && existing.path!==dest) throw new UserError('That library name is already in use.');
  if (fs.existsSync(dest) && fs.readFileSync(dest,'utf8')===code) return id;
  fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL);
  return id;
}
