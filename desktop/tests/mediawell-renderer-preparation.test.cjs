'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),{spawn}=require('node:child_process'),{once}=require('node:events');
const {buildWheel,manifestOf,writeCatalogue,root}=require('./fixtures/runtime-wheels.cjs');
const {RuntimeEnvironments}=require('../mediawell-runtime-environments.cjs');
const wait=async check=>{for(let i=0;i<600;i++){const value=await check();if(value)return value;await new Promise(r=>setTimeout(r,25));}throw Error('bounded fixture wait expired');};
async function journey(mutation){
 const dir=await fs.mkdtemp(path.join(root,'.build/r6-prep-'));let setup,engine,server,broker,child;let output='';
 const runtime={token:'synthetic-preparation-one',epoch:0,state:{status:'ready'},selection:{kind:'bundled-base',groups:['base']},gate:{close(){},open(){},cancelHeld(){},drain:async()=>true}};
 const runtimeEvents=new (require('node:events').EventEmitter)();runtime.on=runtimeEvents.on.bind(runtimeEvents);
 const data=path.join(dir,'data'),resources=path.join(dir,'resources'),support=path.join(dir,'support');
 const env={...process.env,MEDIAWELL_FIXTURE_SEARCH_READY:'0',SESSION_SEARCH_DESKTOP:'1',SESSION_SEARCH_DATA:data,SESSION_SEARCH_TOKEN:runtime.token,SESSION_SEARCH_PORT:'0',SESSION_SEARCH_VERSION:'preparation-test',HOME:path.join(dir,'home'),TMPDIR:path.join(dir,'tmp'),PYTHONPYCACHEPREFIX:path.join(dir,'pycache'),PYTHONDONTWRITEBYTECODE:'1',PYTHONPATH:[path.join(__dirname,'fixtures/renderer-preparation-inference'),path.join(root,'tests'),root].join(':')};
 const python=path.join(root,'desktop/resources/runtime/python/bin/python3'),uv=path.join(root,'desktop/resources/runtime/bin/uv');
 const safeSpawn=(exe,args,options)=>{
   const safe={...options,env:{...options.env,...Object.fromEntries(Object.entries(env).filter(([k])=>k.startsWith('SESSION_SEARCH_')||['HOME','TMPDIR','PYTHONPYCACHEPREFIX','PYTHONDONTWRITEBYTECODE'].includes(k)))}};
   if(exe===python&&args.includes('-c')){args=[...args];const i=args.indexOf('-c')+1;args[i]="import queue,sysconfig,pathlib; assert pathlib.Path(queue.__file__).resolve()==pathlib.Path(sysconfig.get_path('stdlib')).resolve()/'queue.py'\n"+args[i];}
   return spawn(exe,args,safe);
 };
 async function stop(){if(engine&&engine.exitCode===null){engine.kill('SIGTERM');await once(engine,'exit');assert.equal(engine.exitCode,0,output);}engine=null;}
 let engineOrigin;
 async function boot(){
   engineOrigin=undefined;
   let startup='';
   engine=spawn(path.join(root,'.build/engine-tests/bin/python'),['-B',path.join(__dirname,'fixtures/preparation-engine.py')],
     {cwd:root,env:{...env,SESSION_SEARCH_TOKEN:runtime.token},detached:true,stdio:['ignore','pipe','pipe']});
   engine.stdout.on('data',chunk=>{startup+=chunk;output+=chunk;});
   engine.stderr.on('data',chunk=>output+=chunk);
   await wait(async()=>{
     if(engine.exitCode!==null)throw Error(output);
     const ownedPort=startup.match(/^PREPARATION_FIXTURE_PORT=(\d+)$/m)?.[1];
     if(!ownedPort)return false;
     engineOrigin='http://127.0.0.1:'+ownedPort;
     try{return(await runtime.request('/api/recordings')).ok;}catch{return false;}
   });
 }
 runtime.request=(route,options={})=>fetch(engineOrigin+route,{method:options.method,
   headers:{Authorization:'Bearer '+runtime.token,Origin:engineOrigin,'Content-Type':'application/json'},
   ...(options.body?{body:JSON.stringify(options.body)}:{})});
 runtime.environmentState=()=>({...runtime.selection,identity:runtime.selection.identity||'fixture-base'});
 runtime.stopEngine=stop;runtime.update=(status)=>{runtime.state={status};runtimeEvents.emit('state');};
 runtime.start=async()=>{env.MEDIAWELL_FIXTURE_SEARCH_READY='1';runtime.token='synthetic-preparation-two';await boot();runtime.update('ready');};
 runtime.activateEnvironment=require('../archive-runtime.cjs').ArchiveRuntime.prototype.activateEnvironment;
 try{
 for(const p of [data,env.HOME,env.TMPDIR,path.join(resources,'runtime'),support])await fs.mkdir(p,{recursive:true,mode:0o700});
 await fs.copyFile(path.join(root,'desktop/resources/runtime/manifest-runtime.json'),path.join(resources,'runtime/manifest-runtime.json'));
 await boot();const {createBrowseAuthority}=await import('../mediawell-browse.mjs');const authority=createBrowseAuthority({runtime});
 const task=await authority.dispatch({action:'browse-task-plan',input:{catalogueIds:['B','A']}});
 const before=await Promise.all(['A','B','C'].map(async id=>{const f=path.join(data,'sources',id+'.png');return{f,bytes:await fs.readFile(f),ino:(await fs.stat(f)).ino};}));
 const wheels=[await buildWheel(dir,{name:'mw-fixture-base',module:'mw_fixture_base'}),await buildWheel(dir,{name:'mw-fixture-search',module:'mw_fixture_search'})];
 let block=true,blocked=false;const requests=[];
 server=http.createServer(async(req,res)=>{const wheel=wheels.find(w=>'/'+w.filename===req.url);assert(wheel);requests.push(wheel.filename);res.writeHead(200,{'Content-Length':wheel.data.length});if(block&&wheel===wheels[1]){blocked=true;res.write(wheel.data.subarray(0,8));req.on('close',()=>res.destroy());}else res.end(wheel.data);});server.listen(0,'127.0.0.1');await once(server,'listening');const origin='http://127.0.0.1:'+server.address().port;
 // Catalogue URLs stay pinned. This fixture-only transport maps exactly those URLs to loopback.
 const transport=async(url,{signal})=>{const wheel=wheels.find(w=>w.source===url);assert(wheel);const response=await fetch(origin+'/'+wheel.filename,{signal});return{length:Number(response.headers.get('content-length')),body:response.body};};
 const manifest=manifestOf({base:[wheels[0]],local_search:[wheels[1]]});const models={embedding:{...task.requirements.embedding.model,files:['fixture.bin'],licence:'CC0-1.0'}};await writeCatalogue(resources,manifest,models);
 const environments=new RuntimeEnvironments({resources,support,spawnProcess:safeSpawn});environments.python=python;runtime.environments=environments;runtime.resources=resources;
 const {createRuntimeSetup}=await import('../mediawell-runtime-setup.mjs');setup=await createRuntimeSetup({runtime,support,catalogue:{manifest,models},settings:()=>({inference_mode:'local'}),transport,preparation:{python,uv,spawnProcess:safeSpawn,groupImports:{base:['mw_fixture_base'],local_search:['mw_fixture_search']}},measure:{computer:async()=>({os:'darwin',architecture:'arm64',osVersion:'26.5',pythonAbi:'cp312',backends:['cpu','mlx'],memoryBytes:17179869184,memoryPressure:'normal',libraryAvailable:true}),destination:async()=>({destinationRootId:'fixture',writable:true,freeBytes:1e12})}});

 const fixture=path.join(dir,'renderer');await fs.mkdir(fixture);
 const evidenceRoot=path.join(root,'.build/ticket06/renderer-preparation');
 await fs.mkdir(evidenceRoot,{recursive:true,mode:0o700});
 const evidence=await fs.mkdtemp(path.join(evidenceRoot,'run-'));
 const {build}=await import('../../web/node_modules/esbuild/lib/main.js');
 const plugins=mutation?[{name:'detach-task-preparation',setup(b){b.onLoad({filter:/mediawell-task-panel\.tsx$/},async({path:file})=>({contents:(await fs.readFile(file,'utf8')).replace('bridge.inspect(Object.keys(held.requirements) as Role[],held.operationId)','bridge.inspect(Object.keys(held.requirements) as Role[])'),loader:'tsx'}));}}]:[];
 await build({plugins,entryPoints:[path.join(root,'web/src/mediawell-task.test.tsx')],outfile:path.join(fixture,'fixture.js'),bundle:true,platform:'browser',format:'iife',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},nodePaths:[path.join(root,'web/node_modules')],logLevel:'silent'});
 await fs.writeFile(path.join(fixture,'index.html'),'<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><style>html,body,#root{height:100%;margin:0}#root{display:flex}</style></head><body><div id="root"></div><script src="fixture.js"></script></body></html>');
 let begins=0,lastPlan;
 broker=http.createServer(async(req,res)=>{try{let raw='';for await(const part of req)raw+=part;const body=raw?JSON.parse(raw):{};let result;
 if(req.url==='/setup'){if(body.operation==='begin')begins++;result=await setup.dispatch(body);if(body.operation==='inspect')lastPlan=result;}
 else if(req.url==='/task')result=await authority.dispatch(body);
 else if(req.url==='/control'){
 if(body.action==='blocked')result={blocked};
 else if(body.action==='release'){block=false;result={};}
 else if(body.action==='reset'){blocked=false;result={};}
 else if(body.action==='assert-cancelled'){const record=await setup.preparation.load(body.job);assert.equal(record.state,'cancelled');assert.deepEqual(await fs.readFile(path.join(setup.preparation.folder(body.job),'wheels',wheels[0].filename)),wheels[0].data);result={};}
 else if(body.action==='assert-old'){for(const action of ['start','resume'])await assert.rejects(authority.dispatch({action:'browse-task-action',input:{operationId:body.id,action}}));await assert.rejects(setup.dispatch({operation:'inspect',roles:['embedding'],taskOperationId:body.id}));await assert.rejects(setup.dispatch({operation:'begin',plan:lastPlan.plan,review:lastPlan.review,acknowledge:lastPlan.acknowledge}));await assert.rejects(setup.dispatch({operation:'resume',job:body.job}));result={};}
 else if(body.action==='summary'){const rows=await(await runtime.request('/api/recordings')).json();result={begins,rows};}
 else throw Error('Unknown control');
 }else throw Error('Unknown route');res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result));}catch(e){res.writeHead(409,{'Content-Type':'application/json'});res.end(JSON.stringify({error:e.message}));}});
 broker.listen(0,'127.0.0.1');await once(broker,'listening');
 child=spawn(require('electron'),[path.join(__dirname,'mediawell-renderer-preparation.electron.cjs')],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:'',MEDIAWELL_PREP_FIXTURE:fixture,MEDIAWELL_PREP_BROKER:'http://127.0.0.1:'+broker.address().port,MEDIAWELL_PREP_EVIDENCE:evidence,HOME:env.HOME,TMPDIR:env.TMPDIR},stdio:['ignore','pipe','pipe']});
 let renderer='';child.stdout.on('data',x=>renderer+=x);child.stderr.on('data',x=>renderer+=x);await once(child,'exit');await fs.writeFile(path.join(evidence,'renderer.log'),renderer);console.log(renderer);
 if(mutation){assert.notEqual(child.exitCode,0);assert.match(renderer,/PREPARATION_TASK_BINDING_REQUIRED/);assert(!renderer.includes('Timeout'));return;}
 assert.equal(child.exitCode,0,renderer);assert.match(renderer,/JOINED_RENDERER_PREPARATION_PASSED/);
 for(const original of before){assert.deepEqual(await fs.readFile(original.f),original.bytes);assert.equal((await fs.stat(original.f)).ino,original.ino);}
 assert(requests.length>=3);
 }finally{if(child&&child.exitCode===null)child.kill('SIGKILL');if(broker){broker.closeAllConnections();await new Promise(r=>broker.close(r));}await setup?.close();await stop();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await fs.rm(dir,{recursive:true,force:true});}
}
test('joined renderer native preparation and task binding mutation',{timeout:180000},async()=>{await journey(false);await journey(true);});
