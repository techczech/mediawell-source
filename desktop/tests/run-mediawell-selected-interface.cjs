const fs=require('node:fs/promises'),path=require('node:path'),{spawn}=require('node:child_process');
const root=path.resolve(__dirname,'../..'),base=path.join(root,process.env.MEDIAWELL_SELECTED_EVIDENCE||'.build/ticket06/interface');
(async()=>{await fs.mkdir(base,{recursive:true});const scratch=await fs.mkdtemp(path.join(base,'renderer-'));process.env.MEDIAWELL_SELECTED_SCREENS=await fs.mkdtemp(path.join(base,'screens-'));let child,engine,engineProblem;let engineOutput='';
try{
if(process.env.MEDIAWELL_SELECTED_REAL==='1'){
 const hooks=path.join(root,'desktop/tests/fixtures/selected-inference'),token='synthetic-selected-interface-token',port='0';
 const data=path.join(scratch,'data');await fs.mkdir(data);await fs.mkdir(path.join(scratch,'home'));await fs.mkdir(path.join(scratch,'tmp'));
 engine=spawn(path.join(root,'.build/engine-tests/bin/python'),['-B',path.join(root,'desktop/tests/fixtures/selected-interface-server.py')],{cwd:root,env:{...process.env,SESSION_SEARCH_BROWSE_CONTROL:'a'.repeat(64),SESSION_SEARCH_DESKTOP:'1',SESSION_SEARCH_DATA:data,SESSION_SEARCH_TOKEN:token,SESSION_SEARCH_PORT:port,SESSION_SEARCH_VERSION:'interface-test',SESSION_SEARCH_FFPROBE:path.join(root,'desktop/resources/runtime/bin/ffprobe'),SESSION_SEARCH_FFMPEG:path.join(root,'desktop/resources/runtime/bin/ffmpeg'),HOME:path.join(scratch,'home'),TMPDIR:path.join(scratch,'tmp'),PYTHONPYCACHEPREFIX:path.join(scratch,'pycache'),PYTHONDONTWRITEBYTECODE:'1',PYTHONPATH:[hooks,path.join(root,'tests'),root].join(path.delimiter)},stdio:['ignore','pipe','pipe']});
 engine.stdout.on('data',chunk=>engineOutput+=chunk);engine.stderr.on('data',chunk=>engineOutput+=chunk);
 let origin,ready=false;
 for(let i=0;i<600;i++){
  if(engine.exitCode!==null)throw Error(engineOutput);
  const ownedPort=engineOutput.match(/^SELECTED_FIXTURE_PORT=(\d+)$/m)?.[1];
  if(ownedPort){
   origin='http://127.0.0.1:'+ownedPort;
   try{const response=await fetch(origin+'/api/recordings',{headers:{Authorization:'Bearer '+token,Origin:origin}});if(response.ok){ready=true;break;}}catch{}
  }
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 if(!ready)throw Error('Engine not ready: '+engineOutput);
 process.env.MEDIAWELL_SELECTED_IDS=await fs.readFile(path.join(data,'fixture-ids.json'),'utf8');
 process.env.MEDIAWELL_SELECTED_ORIGIN=origin;process.env.MEDIAWELL_SELECTED_TOKEN=token;
}
const {build}=await import('../../web/node_modules/esbuild/lib/main.js');
const plugins=process.env.MEDIAWELL_REGISTRATION_GATE_MUTATION==='1'?[{name:'remove-registration-gate',setup(build){build.onLoad({filter:/mediawell-task-panel\.tsx$/},async({path:file})=>({contents:(await fs.readFile(file,'utf8')).replace('if(selection.some(item=>!item.catalogueId))','if(false)'),loader:'tsx'}));}}]:[];
await build({plugins,entryPoints:[path.join(root,'web/src/mediawell-task.test.tsx')],outfile:path.join(scratch,'fixture.js'),bundle:true,platform:'browser',format:'iife',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},nodePaths:[path.join(root,'web/node_modules')],logLevel:'silent'});
await fs.writeFile(path.join(scratch,'index.html'),'<!doctype html><html><head><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}#root{display:flex}</style><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script src="fixture.js"></script></body></html>');
child=spawn(require('electron'),[path.join(__dirname,process.env.MEDIAWELL_REGISTRATION_JOURNEY==='1'?'mediawell-task-registration-journey.electron.cjs':'mediawell-selected-interface.electron.cjs')],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:'',MEDIAWELL_SELECTED_FIXTURE:scratch,HOME:scratch,TMPDIR:scratch},stdio:'inherit'});
const timer=setTimeout(()=>child.kill('SIGKILL'),180000);const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);}).finally(()=>clearTimeout(timer));if(code!==0)throw new Error('Selected renderer failed: '+code);
}catch(error){console.error('RUNNER_FAILURE',error);throw error;}finally{if(engine){engine.kill('SIGTERM');await new Promise(resolve=>{if(engine.exitCode!==null)return resolve();engine.once('exit',resolve);setTimeout(()=>{engine.kill('SIGKILL');resolve();},5000).unref();});console.log(engineOutput);if(engine.exitCode!==0||!engineOutput.includes('SYNTHETIC_SOURCES_PRESERVED_C_PENDING'))engineProblem=Error('Engine cleanup or synthetic preservation assertion failed');}
if(child&&child.exitCode===null)child.kill('SIGKILL');await fs.rm(scratch,{recursive:true,force:true});if(engineProblem)throw engineProblem;}})().catch(error=>{console.error(error);process.exitCode=1;});
