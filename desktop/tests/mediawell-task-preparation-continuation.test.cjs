'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),{spawn}=require('node:child_process'),{once}=require('node:events');
const {buildWheel,manifestOf,writeCatalogue,root}=require('./fixtures/runtime-wheels.cjs');
const {RuntimeEnvironments}=require('../mediawell-runtime-environments.cjs');
const wait=async check=>{for(let i=0;i<600;i++){const value=await check();if(value)return value;await new Promise(r=>setTimeout(r,25));}throw Error('bounded fixture wait expired');};
test('task-bound real planner and installer retain downloads, activate explicitly and revoke old runtime authority', {timeout:120000}, async()=>{
 const dir=await fs.mkdtemp(path.join(root,'.build/r6-prep-'));let setup,engine,server;let output='';
 const runtime={token:'synthetic-preparation-one',epoch:0,state:{status:'ready'},selection:{kind:'bundled-base',groups:['base']},gate:{close(){},open(){},cancelHeld(){},drain:async()=>true}};
 const runtimeEvents=new (require('node:events').EventEmitter)();runtime.on=runtimeEvents.on.bind(runtimeEvents);
 const data=path.join(dir,'data'),resources=path.join(dir,'resources'),support=path.join(dir,'support');
 const env={...process.env,SESSION_SEARCH_DESKTOP:'1',SESSION_SEARCH_DATA:data,SESSION_SEARCH_TOKEN:runtime.token,SESSION_SEARCH_PORT:'19891',SESSION_SEARCH_VERSION:'preparation-test',HOME:path.join(dir,'home'),TMPDIR:path.join(dir,'tmp'),PYTHONPYCACHEPREFIX:path.join(dir,'pycache'),PYTHONDONTWRITEBYTECODE:'1',PYTHONPATH:[path.join(__dirname,'fixtures/preparation-inference'),path.join(root,'tests'),root].join(':')};
 const python=path.join(root,'desktop/resources/runtime/python/bin/python3'),uv=path.join(root,'desktop/resources/runtime/bin/uv');
 const safeSpawn=(exe,args,options)=>{
   const safe={...options,env:{...options.env,...Object.fromEntries(Object.entries(env).filter(([k])=>k.startsWith('SESSION_SEARCH_')||['HOME','TMPDIR','PYTHONPYCACHEPREFIX','PYTHONDONTWRITEBYTECODE'].includes(k)))}};
   if(exe===python&&args.includes('-c')){args=[...args];const i=args.indexOf('-c')+1;args[i]="import queue,sysconfig,pathlib; assert pathlib.Path(queue.__file__).resolve()==pathlib.Path(sysconfig.get_path('stdlib')).resolve()/'queue.py'\n"+args[i];}
   return spawn(exe,args,safe);
 };
 async function stop(){if(engine&&engine.exitCode===null){engine.kill('SIGTERM');await once(engine,'exit');assert.equal(engine.exitCode,0,output);}engine=null;}
 async function boot(){engine=spawn(path.join(root,'.build/engine-tests/bin/python'),['-B',path.join(__dirname,'fixtures/preparation-engine.py')],{cwd:root,env:{...env,SESSION_SEARCH_TOKEN:runtime.token},detached:true,stdio:['ignore','pipe','pipe']});engine.stdout.on('data',x=>output+=x);engine.stderr.on('data',x=>output+=x);await wait(async()=>{if(engine.exitCode!==null)throw Error(output);try{return(await runtime.request('/api/recordings')).ok;}catch{return false;}});}
 runtime.request=(route,options={})=>fetch('http://127.0.0.1:19891'+route,{method:options.method,headers:{Authorization:'Bearer '+runtime.token,Origin:'http://127.0.0.1:19891','Content-Type':'application/json'},...(options.body?{body:JSON.stringify(options.body)}:{})});
 runtime.environmentState=()=>({...runtime.selection,identity:runtime.selection.identity||'fixture-base'});
 runtime.stopEngine=stop;runtime.update=(status)=>{runtime.state={status};runtimeEvents.emit('state');};
 runtime.start=async()=>{runtime.token='synthetic-preparation-two';await boot();runtime.update('ready');};
 runtime.activateEnvironment=require('../archive-runtime.cjs').ArchiveRuntime.prototype.activateEnvironment;
 try{
 for(const p of [data,env.HOME,env.TMPDIR,path.join(resources,'runtime'),support])await fs.mkdir(p,{recursive:true,mode:0o700});
 await fs.copyFile(path.join(root,'desktop/resources/runtime/manifest-runtime.json'),path.join(resources,'runtime/manifest-runtime.json'));
 await boot();const {createBrowseAuthority}=await import('../mediawell-browse.mjs');const authority=createBrowseAuthority({runtime});
 const task=await authority.dispatch({action:'browse-task-plan',input:{catalogueIds:['B','A']}});
 const before=await Promise.all(['A','B','C'].map(async id=>{const f=path.join(data,'sources',id+'.png');return{f,bytes:await fs.readFile(f),ino:(await fs.stat(f)).ino};}));
 const wheels=[await buildWheel(dir,{name:'mw-fixture-base',module:'mw_fixture_base'}),await buildWheel(dir,{name:'mw-fixture-search',module:'mw_fixture_search'})];
 let block=true,blocked=false;const requests=[];
 server=http.createServer((req,res)=>{
   const wheel=wheels.find(w=>'/'+w.filename===req.url);
   assert(wheel);
   requests.push(wheel.filename);
   // The GET can finish while the response is held. The client's abort closes the response.
   req.resume();
   res.writeHead(200,{'Content-Length':wheel.data.length});
   if(block&&wheel===wheels[1]) res.write(wheel.data.subarray(0,8));
   else res.end(wheel.data);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');const origin='http://127.0.0.1:'+server.address().port;
 // Catalogue URLs stay pinned. This fixture-only transport maps exactly those URLs to loopback.
 const transport=async(url,{signal})=>{
   const wheel=wheels.find(w=>w.source===url);
   assert(wheel);
   const response=await fetch(origin+'/'+wheel.filename,{signal});
   const length=Number(response.headers.get('content-length'));
   if(!block||wheel!==wheels[1]) return {length,body:response.body};
   const body=(async function*(){
     for await(const chunk of response.body){
       yield chunk;
       // Preparation has written the first bytes and is asking for the held remainder.
       blocked=true;
     }
   })();
   return {length,body};
 };
 const manifest=manifestOf({base:[wheels[0]],local_search:[wheels[1]]});const models={embedding:{...task.requirements.embedding.model,files:['fixture.bin'],licence:'CC0-1.0'}};await writeCatalogue(resources,manifest,models);
 const environments=new RuntimeEnvironments({resources,support,spawnProcess:safeSpawn});environments.python=python;runtime.environments=environments;runtime.resources=resources;
 const {createRuntimeSetup}=await import('../mediawell-runtime-setup.mjs');setup=await createRuntimeSetup({runtime,support,catalogue:{manifest,models},settings:()=>({inference_mode:'local'}),transport,preparation:{python,uv,spawnProcess:safeSpawn,groupImports:{base:['mw_fixture_base'],local_search:['mw_fixture_search']}},measure:{computer:async()=>({os:'darwin',architecture:'arm64',osVersion:'26.5',pythonAbi:'cp312',backends:['cpu','mlx'],memoryBytes:17179869184,memoryPressure:'normal',libraryAvailable:true}),destination:async()=>({destinationRootId:'fixture',writable:true,freeBytes:1e12})}});
 const inspect=()=>setup.dispatch({operation:'inspect',roles:['embedding'],taskOperationId:task.operationId});let plan=await inspect();assert(!JSON.stringify(plan).includes('runtimeBinding'));
 await assert.rejects(setup.dispatch({operation:'begin',plan:plan.plan,review:plan.review,acknowledge:[]}),/Confirm each/);
 const begun=await setup.dispatch({operation:'begin',plan:plan.plan,review:plan.review,acknowledge:plan.acknowledge});await wait(()=>blocked);runtime.update('starting');await wait(()=>!setup.preparation.running.has(begun.job));assert.equal((await setup.preparation.load(begun.job)).state,'paused');runtime.update('ready');await setup.dispatch({operation:'pause',job:begun.job});await setup.preparation.running.get(begun.job)?.promise;
 const first=path.join(setup.preparation.folder(begun.job),'wheels',wheels[0].filename);assert.deepEqual(await fs.readFile(first),wheels[0].data);
 await setup.dispatch({operation:'cancel',job:begun.job});assert.deepEqual(await fs.readFile(first),wheels[0].data);assert.equal((await setup.preparation.load(begun.job)).state,'cancelled');
 blocked=false;plan=await inspect();const second=await setup.dispatch({operation:'begin',plan:plan.plan,review:plan.review,acknowledge:plan.acknowledge});await wait(()=>blocked);await setup.dispatch({operation:'pause',job:second.job});await setup.preparation.running.get(second.job)?.promise;block=false;await setup.dispatch({operation:'resume',job:second.job});await wait(async()=>!(setup.preparation.running.has(second.job)));const verified=await setup.preparation.load(second.job);assert.equal(verified.state,'verified',JSON.stringify(verified));assert.equal(verified.health.ok,true);
 assert(!JSON.stringify(await setup.dispatch({operation:'state'})).includes('runtimeBinding'));
 assert.equal((await authority.dispatch({action:'browse-task-action',input:{operationId:task.operationId,action:'status'}})).attempts,0);
 const activated=await setup.dispatch({operation:'activate',job:second.job});assert.equal(activated.outcome,'activated');
 for(const action of ['start','resume'])await assert.rejects(authority.dispatch({action:'browse-task-action',input:{operationId:task.operationId,action}}));
 await assert.rejects(inspect(),/Review a current task/);
 const recovery=await authority.dispatch({action:'browse-task-action',input:{operationId:task.operationId,action:'status'}});assert.equal(recovery.state,'paused');assert.deepEqual(recovery.catalogueIds,['B','A']);assert.equal(recovery.attempts,0);
 const fresh=await authority.dispatch({action:'browse-task-plan',input:{catalogueIds:['B','A']}});assert.equal(fresh.attempts,0);assert.equal(fresh.state,'reviewed');
 await authority.dispatch({action:'browse-task-action',input:{operationId:fresh.operationId,action:'start'}});await wait(async()=>{const result=await authority.dispatch({action:'browse-task-action',input:{operationId:fresh.operationId,action:'status'}});if(result.state==='complete'){assert.deepEqual(result.outcome.completedIds,['B','A']);return true;}return false;});
 const rows=await (await runtime.request('/api/recordings')).json();assert.equal(rows.find(row=>row.id==='C').status,'pending');
 for(const original of before){assert.deepEqual(await fs.readFile(original.f),original.bytes);assert.equal((await fs.stat(original.f)).ino,original.ino);}
 assert(requests.length>=3);
 }finally{await setup?.close();await stop();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await fs.rm(dir,{recursive:true,force:true});}
});
