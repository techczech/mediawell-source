const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path');
const {buildWheel,manifestOf}=require('./fixtures/runtime-wheels.cjs');
const barrier=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function fixture(t){
 const base=path.resolve(__dirname,'../../.build/task-preparation-lifecycle-repairs');
 await fs.mkdir(base,{recursive:true});const dir=await fs.mkdtemp(path.join(base,'native-'));let setup;
 t.after(async()=>{await setup?.close();await fs.rm(dir,{recursive:true,force:true});});
   const {createRuntimeSetup}=await import('../mediawell-runtime-setup.mjs');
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
   const runtime=Object.assign(new (require('node:events').EventEmitter)(),{state:{status:'ready'},epoch:0,token:'synthetic-native-one',resources,environments,selection:{kind:'bundled-base',groups:['base']},environmentState:()=>({kind:'bundled-base',groups:['base'],identity:'base-fixture'}),request:async(route,request)=>{
     assert.equal(route,'/api/desktop/tasks/action');assert.deepEqual(request.body,{operationId:receipt.operationId,action:'status'});
     return new Response(JSON.stringify(stale?{detail:'changed'}:receipt),{status:stale?409:200});
   }});
   const options={runtime,support,teaching:{guard:work=>work(),exclusive:work=>work()},catalogue:{manifest,models:{embedding:{repo:'fixture/embedding',revision:'b'.repeat(40),files:['model.safetensors'],licence:'CC0-1.0'}}},settings:()=>({inference_mode:'local'}),measure:{computer:async()=>({os:'darwin',architecture:'arm64',osVersion:'26.5',pythonAbi:'cp312',backends:['cpu','mlx'],memoryBytes:17179869184,memoryPressure:'normal',libraryAvailable:true}),destination:async()=>({destinationRootId:'fixture',writable:true,freeBytes:1e12})}};setup=await createRuntimeSetup(options);
   const records=new Map();
   setup.preparation.create=async args=>{creations++;const {environmentIdentity}=require('../mediawell-runtime-environments.cjs');const record={id:'c'.repeat(32),identity:environmentIdentity(args),state:'queued',groups:['base','local_search'],artifacts:[]};records.set(record.id,record);return record;};
   setup.preparation.save=async()=>{};setup.preparation.run=async()=>{};
   setup.preparation.load=async id=>records.get(id);

 setup.preparation.list=async()=>[];
 let runs=0;setup.preparation.run=async()=>{runs++;};
 const inspect=()=>setup.dispatch({operation:'inspect',roles:['embedding'],taskOperationId:receipt.operationId});
 const begin=p=>setup.respond({operation:'begin',plan:p.plan,review:p.review,acknowledge:p.acknowledge});
 return {setup,runtime,environments,records,inspect,begin,recreate:()=>createRuntimeSetup(options),runs:()=>runs};
}
for(const operation of ['create','save','resume']) for(const change of ['starting','crashed','capability','transient','silent']) test(`task ${operation} barrier refuses ${change}`,{timeout:5000},async t=>{
 const f=await fixture(t);const p=await f.inspect();
 if(operation==='resume'){await f.begin(p);f.records.get('c'.repeat(32)).state='paused';}
 const entered=barrier(),release=barrier();t.after(()=>release.resolve());
 const method=operation==='create'?'create':'save',original=f.setup.preparation[method].bind(f.setup.preparation);
 let once=true;f.setup.preparation[method]=async(...args)=>{const r=await original(...args);if(once){once=false;entered.resolve();await release.promise;}return r;};
 const before=f.runs();const work=operation==='resume'?f.setup.respond({operation:'resume',job:'c'.repeat(32)}):f.begin(p);
 await entered.promise;
 if(change==='capability')f.runtime.token='synthetic-other';else{f.runtime.state.status=['transient','silent'].includes(change)?'starting':change;if(change!=='silent')f.runtime.emit('state',f.runtime.state);if(change==='transient'){f.runtime.state.status='ready';f.runtime.emit('state',f.runtime.state);}}
 release.resolve();const result=await work;
 assert.equal(result.refused?.code,'taskChanged');assert.equal(f.runs(),before);assert.equal(f.records.get('c'.repeat(32)).state,'paused');
});
test('ready task begins and resumes',async t=>{const f=await fixture(t);await f.begin(await f.inspect());assert.equal(f.runs(),1);f.records.get('c'.repeat(32)).state='paused';await f.setup.dispatch({operation:'resume',job:'c'.repeat(32)});assert.equal(f.runs(),2);});
test('close waits admitted notification read, suppresses emission and detaches both listeners',{timeout:5000},async t=>{
 const f=await fixture(t);const entered=barrier(),release=barrier();t.after(()=>release.resolve());let reads=0,lists=0,emissions=0;
 f.environments.readRecord=async()=>{reads++;entered.resolve();await release.promise;return null;};f.setup.preparation.list=async()=>{lists++;return [];};
 f.setup.on('changed',()=>emissions++);f.runtime.emit('state');await entered.promise;
 let settled=false;const closing=f.setup.close().then(()=>settled=true);await Promise.resolve();assert.equal(settled,false);
 assert.equal(f.runtime.listenerCount('state'),0);assert.equal(f.setup.preparation.listenerCount('progress'),0);
 release.resolve();await closing;assert.equal(emissions,0);const counts=[reads,lists];f.runtime.emit('state');f.setup.preparation.emit('progress');await Promise.resolve();assert.deepEqual([reads,lists],counts);await f.setup.close();
});
test('recreated setup has independent listener ownership',async t=>{const f=await fixture(t);await f.setup.close();const next=await f.recreate();t.after(()=>next.close());assert.equal(f.runtime.listenerCount('state'),1);let oldReads=0;f.setup.preparation.list=async()=>{oldReads++;return [];};const read=barrier();next.preparation.list=async()=>{read.resolve();return [];};f.runtime.emit('state');await read.promise;assert.equal(oldReads,0);await next.close();assert.equal(f.runtime.listenerCount('state'),0);});
for(const boundary of ['verification','intent']) test(`activation refuses nonready during ${boundary}`,{timeout:5000},async t=>{
 const f=await fixture(t);await f.begin(await f.inspect());const record=f.records.get('c'.repeat(32));record.state='verified';
 const entered=barrier(),release=barrier();t.after(()=>release.resolve());let activations=0;
 f.runtime.activateEnvironment=async()=>{activations++;};
 f.environments.staged=async()=>{if(boundary==='verification'){entered.resolve();await release.promise;}return {id:record.id,kind:'staged',identity:record.identity};};
 f.environments.readRecord=async()=>null;let once=true;f.environments.writeRecord=async()=>{if(boundary==='intent'&&once){once=false;entered.resolve();await release.promise;}};
 const work=f.setup.respond({operation:'activate',job:record.id});await entered.promise;f.runtime.state.status='starting';f.runtime.emit('state');release.resolve();const result=await work;assert.ok(result.refused);assert.equal(activations,0);
});
test('close pauses and waits running work without notification deadlock',{timeout:5000},async t=>{const f=await fixture(t);const done=barrier();let paused=0;f.setup.preparation.run=id=>{f.setup.preparation.running.set(id,{promise:done.promise});return done.promise.finally(()=>f.setup.preparation.running.delete(id));};f.setup.preparation.pause=()=>{paused++;done.resolve();};await f.begin(await f.inspect());await f.setup.close();assert.ok(paused);assert.equal(f.setup.preparation.running.size,0);assert.equal((await f.setup.respond({operation:'resume',job:'c'.repeat(32)})).refused.code,'closed');});

for(const operation of ['state','progress']) test(`close waits already admitted ${operation} list read`,{timeout:5000},async t=>{
 const f=await fixture(t);const entered=barrier(),release=barrier();t.after(()=>release.resolve());let emitted=0;
 f.environments.readRecord=async()=>null;f.setup.preparation.list=async()=>{entered.resolve();await release.promise;return [];};f.setup.on('changed',()=>emitted++);
 const work=operation==='state'?f.setup.dispatch({operation:'state'}):(f.setup.preparation.emit('progress'),Promise.resolve());
 await entered.promise;let settled=false;const closing=f.setup.close().then(()=>settled=true);await Promise.resolve();assert.equal(settled,false);release.resolve();await work;await closing;assert.equal(emitted,0);
});

test('returning to ready requires a fresh review before begin',async t=>{
 const f=await fixture(t),old=await f.inspect();f.runtime.state.status='starting';f.runtime.emit('state');f.runtime.state.status='ready';f.runtime.emit('state');
 assert.equal((await f.begin(old)).refused.code,'planChanged');assert.equal(f.runs(),0);
 await f.begin(await f.inspect());assert.equal(f.runs(),1);
});
