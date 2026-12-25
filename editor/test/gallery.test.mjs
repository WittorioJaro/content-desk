import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { galleryList, publishDesign, savedScenes } from '../lib/gallery.mjs';
import { materializeMotionGraphic } from '../lib/motion-library.mjs';
import { inventory } from '../lib/assets.mjs';

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'motion-fixture-'));
  const prev=process.env.CONTENT_DESK_HOME;
  process.env.CONTENT_DESK_HOME=path.join(root,'.home');
  t.after(()=>{
    if(prev)process.env.CONTENT_DESK_HOME=prev;else delete process.env.CONTENT_DESK_HOME;
    fs.rmSync(root,{recursive:true,force:true});
  });
  return root;
}

test('reusable custom scenes enter the index after a clean final render without copying project props', t=>{
  const root=fixture(t),cfg={libraryId:'signal-test',props:{title:'private'}};
  const source=path.join(root,'scene.mjs');
  fs.writeFileSync(source,"// Compare signal strength\nexport const meta = {duration:4,layer:'full',label:'Signal'};\nexport const defaults = {title:'Example'};\nexport default function render(){}");
  publishDesign(root,cfg,{file:null});
  publishDesign(root,cfg,{file:'x',qa:{warnings:['clipping']}});
  assert.equal(fs.existsSync(savedScenes()),false);
  assert.equal(publishDesign(root,cfg,{file:'x',qa:{errors:[],warnings:[]}}),'signal-test');
  assert.equal(galleryList().find(i=>i.id==='signal-test').props.title,'Example');
  assert.equal(materializeMotionGraphic(root,'next','signal-test').cfg.props.title,'Example');
  // A clean preview is enough; one with QA findings isn't.
  const fromPreview={libraryId:'signal-preview'};
  assert.equal(publishDesign(root,fromPreview,{file:null,preview:'p',qa:{errors:['NO_MOTION'],warnings:[]}}),undefined);
  assert.equal(publishDesign(root,fromPreview,{file:null,preview:'p',qa:{errors:[],warnings:['EDGE_CLIP']}}),undefined);
  assert.equal(publishDesign(root,fromPreview,{file:null,preview:'p',qa:{errors:[],warnings:[]}}),'signal-preview');
  assert.throws(()=>publishDesign(root,{libraryId:'../escape'},{file:'x'}));
  fs.appendFileSync(source,'\n// /Users/name/document');
  assert.throws(()=>publishDesign(root,{libraryId:'another'},{file:'x'}),/portable/);
});

test('project inventory ignores backed up edit output, still finds added project images',async t=>{
  const root=fixture(t);
  for (const dir of ['Previous edit 2026','B-roll']) {
    fs.mkdirSync(path.join(root,dir));
    fs.writeFileSync(path.join(root,dir,'image.png'),'');
  }
  fs.writeFileSync(path.join(root,'Previous edit 2026/edit.json'),'{}');
  const files=await inventory({root,recordings:path.join(root,'Recordings'),rel:f=>path.relative(root,f)},null);
  assert.deepEqual(files.map(f=>f.rel),['B-roll/image.png']);
});
