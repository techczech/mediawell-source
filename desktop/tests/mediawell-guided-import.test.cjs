'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {spawn}=require('node:child_process');
const root=path.resolve(__dirname,'../..');
test('guided import in the actual hidden renderer', {timeout:90000},async()=>{
  const base=path.join(root,'.build/mediawell-guided-import');
  await fs.mkdir(base,{recursive:true});
  const scratch=await fs.mkdtemp(path.join(base,'renderer-'));
  try {
    const {build}=await import('../../web/node_modules/esbuild/lib/main.js');
    await build({entryPoints:[path.join(root,'web/src/mediawell-views.test.tsx')],outfile:path.join(scratch,'fixture.js'),bundle:true,platform:'browser',format:'iife',jsx:'automatic',conditions:['browser','style'],define:{'process.env.NODE_ENV':'"production"'}});
    await fs.writeFile(path.join(scratch,'index.html'),'<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
    const child=spawn(require('electron'),[path.join(__dirname,'mediawell-guided-import.electron.cjs')],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:'',MEDIAWELL_IMPORT_TEST_ROOT:scratch},stdio:['ignore','pipe','pipe']});
    let output=''; child.stdout.on('data',b=>output+=b); child.stderr.on('data',()=>{});
    const timer=setTimeout(()=>child.kill('SIGKILL'),70000);
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);}).finally(()=>clearTimeout(timer));
    assert.equal(code,0,output);assert.match(output,/GUIDED_IMPORT_OK/);process.stdout.write(output);
  } finally {await fs.rm(scratch,{recursive:true,force:true});}
});
