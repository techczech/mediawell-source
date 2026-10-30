'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),{spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'../..');
test('uncatalogued Browse joins explicit registration and exact real selected worker; bundled mutation detects missing gate',()=>{
 for(const mutation of [false,true]){
  const run=spawnSync(process.execPath,[path.join(__dirname,'run-mediawell-selected-interface.cjs')],{cwd:root,env:{...process.env,MEDIAWELL_REGISTRATION_JOURNEY:'1',MEDIAWELL_SELECTED_REAL:'1',MEDIAWELL_SELECTED_EVIDENCE:'.build/ticket06/registration-journey',MEDIAWELL_REGISTRATION_GATE_MUTATION:mutation?'1':'0'},encoding:'utf8',timeout:240000});
  console.log(JSON.stringify({mutation,status:run.status,signal:run.signal}));console.log(run.stdout+run.stderr);
  if(mutation){assert.notEqual(run.status,0);assert.match(run.stdout+run.stderr,/REGISTRATION_GATE_REQUIRED/);}else{assert.equal(run.status,0,run.stdout+run.stderr);assert.match(run.stdout,/REGISTRATION_JOURNEY:/);assert.match(run.stdout,/SYNTHETIC_SOURCES_PRESERVED_C_PENDING/);}
 }
});
