const test=require('node:test');
const assert=require('node:assert/strict');


test('selected task CLI, native projection and selection refusals', async () => {
const {createBrowseAuthority}=await import('../mediawell-browse.mjs');
const {parseContentArgs}=await import('../mediawell-content-cli.mjs');
const id='a'.repeat(32),calls=[];
const runtime={state:{status:'ready'},request:async(path,options)=>{
 calls.push({path,options});
 return new Response(JSON.stringify({operationId:id,state:'reviewed',catalogueIds:['A','B'],attempts:0,requirements:{},destinations:{embedding:{provider:'local',consent:false,token:'secret'}},outcome:{binding:'secret'}}));
}};
const authority=createBrowseAuthority({runtime});
const parsed=parseContentArgs(['browse','task-plan','--sources','["A","B"]']);
const result=await authority.dispatch(parsed);
assert.equal(calls[0].path,'/api/desktop/tasks/plan');assert(!JSON.stringify(result).includes('secret'));
assert.deepEqual(result.catalogueIds,['A','B']);
await assert.rejects(authority.dispatch({action:'browse-task-plan',input:{catalogueIds:['A','A']}}));
await assert.rejects(authority.dispatch({action:'browse-task-action',input:{operationId:'bad',action:'start'}}));
assert.equal(calls.length,1);
const {taskOutcome}=await import('../../shared/mediawell-tasks.mjs');
const complete={...result,state:'complete',outcome:{completed:2,queued:2,failures:0,completedIds:['A','B'],failedIds:[]}};
assert.deepEqual(taskOutcome(complete).outcome.completedIds,['A','B']);
assert.throws(()=>taskOutcome({...complete,outcome:{completedIds:['C']}}));

});

test('renderer task IPC shares native admission and keeps issued scope after selection changes', async () => {
 const {createBrowseAuthority,installBrowseIpc}=await import('../mediawell-browse.mjs');
 const handlers=new Map(), calls=[];let leased=0;
 const receipt={operationId:'a'.repeat(32),state:'reviewed',catalogueIds:['A','B'],attempts:0,requirements:{},destinations:{},outcome:{}};
 const authority=createBrowseAuthority({runtime:{state:{status:'ready'},request:async(route,options)=>{
   calls.push({route,input:options.body});
   return new Response(JSON.stringify(receipt));
 }},leased:async work=>{leased++;return work();}});
 installBrowseIpc({ipcMain:{handle:(name,work)=>handlers.set(name,work)},validateMain:event=>{assert.equal(event,'trusted');},authority});
 const task=handlers.get('mediawell:task');
 const result=await task('trusted',{action:'browse-task-plan',input:{catalogueIds:['A','B']}});
 assert.deepEqual(result.catalogueIds,['A','B']);
 // A subsequent gallery selection is never supplied to the action endpoint.
 await task('trusted',{action:'browse-task-action',input:{operationId:result.operationId,action:'start'}});
 assert.deepEqual(calls[1].input,{operationId:result.operationId,action:'start'});
 assert.equal(leased,2);
 assert.throws(()=>task('foreign',{action:'browse-task-plan',input:{catalogueIds:['C']}}));
 assert.throws(()=>task('trusted',{action:'browse-open',input:{path:'/private'}}));
 assert.throws(()=>task('trusted',{action:'browse-task-plan',input:{catalogueIds:['C']},privateRoot:'/private'}));
 assert.equal(calls.length,2);
 receipt.catalogueIds=['C'];
 await assert.rejects(task('trusted',{action:'browse-task-plan',input:{catalogueIds:['A','B']}}),/mismatched task scope/);
});

test('task preparation binds review, roles and issued job; stale task refuses before any preparation', async () => {
 const fs=require('node:fs/promises'), path=require('node:path');
 const {buildWheel,manifestOf}=require('./fixtures/runtime-wheels.cjs');
 const base=path.resolve(__dirname,'../../.build/ticket06/interface');
 await fs.mkdir(base,{recursive:true});const dir=await fs.mkdtemp(path.join(base,'native-'));
 let setup;
 try {
   let setupModule;
   if(process.env.MEDIAWELL_SELECTED_MUTATION==='detach'){
     const source=await fs.readFile(path.resolve(__dirname,'../mediawell-runtime-setup.mjs'),'utf8');
     const {pathToFileURL}=require('node:url');
     const mutated=source.replace('const task = await taskBinding(taskOperationId);','const task = null;').replace(/from '([.][^']+)'/g,(_,relative)=>"from '"+pathToFileURL(path.resolve(__dirname,'..',relative)).href+"'");
     setupModule=await import('data:text/javascript;base64,'+Buffer.from(mutated).toString('base64'));
   }else setupModule=await import('../mediawell-runtime-setup.mjs');
   const {createRuntimeSetup}=setupModule;
   const {RuntimeEnvironments}=require('../mediawell-runtime-environments.cjs');
   const resources=path.join(dir,'resources'),support=path.join(dir,'support');
   await fs.mkdir(path.join(resources,'runtime'),{recursive:true});
   await fs.copyFile(path.resolve(__dirname,'../resources/runtime/manifest-runtime.json'),path.join(resources,'runtime/manifest-runtime.json'));
   const wheel=await buildWheel(dir,{name:'mw-fixture-base',module:'mw_fixture_base'});
   const search=await buildWheel(dir,{name:'mw-fixture-search',module:'mw_fixture_search'});
   const manifest=manifestOf({base:[wheel],local_search:[search]});
   let stale=false, creations=0;
   const receipt={operationId:'a'.repeat(32),state:'reviewed',catalogueIds:['A','B'],attempts:0,destinations:{embedding:{provider:'local',consent:false}},requirements:{embedding:{model:{repo:'fixture/embedding',revision:'b'.repeat(40),size_bytes:10},packages:['local_search'],readiness:{status:'absent',packages_ready:false}}},outcome:{}};
   const environments=new RuntimeEnvironments({resources,support,spawnProcess:()=>{throw new Error('No Python or package process permitted in planning fixture');}});
   const runtime={state:{status:'ready'},token:'synthetic-native-one',resources,environments,selection:{kind:'bundled-base',groups:['base']},environmentState:()=>({kind:'bundled-base',groups:['base'],identity:'base-fixture'}),request:async(route,request)=>{
     assert.equal(route,'/api/desktop/tasks/action');assert.deepEqual(request.body,{operationId:receipt.operationId,action:'status'});
     return new Response(JSON.stringify(stale?{detail:'changed'}:receipt),{status:stale?409:200});
   }};
   setup=await createRuntimeSetup({runtime,support,catalogue:{manifest,models:{embedding:{repo:'fixture/embedding',revision:'b'.repeat(40),files:['model.safetensors'],licence:'CC0-1.0'}}},settings:()=>({inference_mode:'local'}),measure:{computer:async()=>({os:'darwin',architecture:'arm64',osVersion:'26.5',pythonAbi:'cp312',backends:['cpu','mlx'],memoryBytes:17179869184,memoryPressure:'normal',libraryAvailable:true}),destination:async()=>({destinationRootId:'fixture',writable:true,freeBytes:1e12})}});
   const records=new Map();
   setup.preparation.create=async()=>{creations++;const record={id:'c'.repeat(32),state:'queued',groups:['base','local_search'],artifacts:[]};records.set(record.id,record);return record;};
   setup.preparation.save=async()=>{};setup.preparation.run=async()=>{};
   setup.preparation.load=async id=>records.get(id);
   const plan=await setup.dispatch({operation:'inspect',roles:['embedding'],taskOperationId:receipt.operationId});
   assert.equal(creations,0);
   stale=true;
   const refused=await setup.respond({operation:'begin',plan:plan.plan,review:plan.review,acknowledge:plan.acknowledge});
   assert.equal(creations,0,'stale task admitted preparation');assert.equal(refused.refused.code,'taskChanged');assert.deepEqual(plan.task.catalogueIds,['A','B']);
   stale=false;
   runtime.token='synthetic-native-two';
   const restarted=await setup.respond({operation:'begin',plan:plan.plan,review:plan.review,acknowledge:plan.acknowledge});
   assert.equal(creations,0,'runtime change admitted preparation');assert.equal(restarted.refused.code,'planChanged');
   runtime.token='synthetic-native-one';
   await assert.rejects(setup.dispatch({operation:'inspect',roles:['generation'],taskOperationId:receipt.operationId}),/captured task roles/);
   const result=await setup.dispatch({operation:'begin',plan:plan.plan,review:plan.review,acknowledge:plan.acknowledge});
   assert.equal(creations,1);assert.deepEqual(result.selectedTask,{operationId:receipt.operationId,catalogueIds:['A','B']});
   const {parseContentArgs}=await import('../mediawell-content-cli.mjs');
   assert.deepEqual(parseContentArgs(['runtime-setup','inspect','--role','embedding','--task',receipt.operationId]).input,{operation:'inspect',roles:['embedding'],taskOperationId:receipt.operationId});
 } finally {await setup?.close();await fs.rm(dir,{recursive:true,force:true});}
});

 test('native task response cannot cross an actual runtime capability change',async()=>{
 const {createBrowseAuthority}=await import('../mediawell-browse.mjs');
 const runtime={token:'synthetic-before',epoch:0,state:{status:'ready'},request:async()=>{
 runtime.token='synthetic-after';return new Response(JSON.stringify({operationId:'a'.repeat(32),state:'reviewed',catalogueIds:['A'],attempts:0,requirements:{},destinations:{},outcome:{}}));}};
 await assert.rejects(createBrowseAuthority({runtime}).dispatch({action:'browse-task-plan',input:{catalogueIds:['A']}}),/engine restarted/);
 });
