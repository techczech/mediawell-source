'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{spawnSync}=require('node:child_process'),path=require('node:path');
const root=path.resolve(__dirname,'../..');
test('hidden task renderer exposes ambiguity and prevents duplicate preparation',()=>{
 const run=spawnSync(process.execPath,[path.join(__dirname,'run-mediawell-task-controller.cjs')],{cwd:root,encoding:'utf8',timeout:70000});
 assert.equal(run.status,0,run.stdout+run.stderr);assert.match(run.stdout,/CONTROLLER_QUALIFICATION/);
});
test('removing preparation replay fence fails its behavioural assertion',()=>{
 const run=spawnSync(process.execPath,[path.join(__dirname,'run-mediawell-task-controller.cjs')],{cwd:root,env:{...process.env,MEDIAWELL_PREPARATION_REPLAY_MUTATION:'1'},encoding:'utf8',timeout:70000});
 assert.notEqual(run.status,0);assert.match(run.stderr,/lost begin replayed/);
});

test('resource readiness and remote consent matrix through preload/native projection',()=>{
 const run=spawnSync(process.execPath,[path.join(__dirname,'run-mediawell-task-controller.cjs')],{cwd:root,env:{...process.env,MEDIAWELL_RESOURCE_STATES:'1',MEDIAWELL_CONTROLLER_EVIDENCE:'.build/ticket06/resource-states'},encoding:'utf8',timeout:70000});
 assert.equal(run.status,0,run.stdout+run.stderr);assert.match(run.stdout,/RESOURCE_STATES/);
});
test('removing resource action gate fails the matrix',()=>{
 const run=spawnSync(process.execPath,[path.join(__dirname,'run-mediawell-task-controller.cjs')],{cwd:root,env:{...process.env,MEDIAWELL_RESOURCE_STATES:'1',MEDIAWELL_READINESS_MUTATION:'1',MEDIAWELL_CONTROLLER_EVIDENCE:'.build/ticket06/resource-states'},encoding:'utf8',timeout:70000});
 assert.notEqual(run.status,0);assert.match(run.stderr,/resource gate admitted processing/);
});
