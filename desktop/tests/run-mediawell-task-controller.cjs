'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),{spawn}=require('node:child_process');
const root=path.resolve(__dirname,'../..'),base=path.join(root,process.env.MEDIAWELL_CONTROLLER_EVIDENCE||'.build/ticket06/panel-qualification');
(async()=>{await fs.mkdir(base,{recursive:true});const scratch=await fs.mkdtemp(path.join(base,'renderer-'));let child;
try{
 const {build}=await import('../../web/node_modules/esbuild/lib/main.js');
 const plugins=process.env.MEDIAWELL_READINESS_MUTATION==='1'?[{name:'readiness-negative-control',setup(build){build.onLoad({filter:/mediawell-task-panel\.tsx$/},async({path:file})=>({contents:(await fs.readFile(file,'utf8')).replace("if(['start','resume'].includes(action) && !taskResourcesReady(held))","if(false)"),loader:'tsx'}));}}]:process.env.MEDIAWELL_PREPARATION_REPLAY_MUTATION==='1'?[{name:'preparation-replay-negative-control',setup(build){build.onLoad({filter:/mediawell-task-panel\.tsx$/},async({path:file})=>({contents:(await fs.readFile(file,'utf8')).replace("preparationUncertain.current && action!=='state'","false"),loader:'tsx'}));}}]:[];
 await build({entryPoints:[path.join(root,'web/src/mediawell-task.test.tsx')],outfile:path.join(scratch,'fixture.js'),bundle:true,platform:'browser',format:'iife',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},nodePaths:[path.join(root,'web/node_modules')],plugins,logLevel:'silent'});
 await fs.writeFile(path.join(scratch,'index.html'),'<!doctype html><html><head><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}#root{display:flex}</style><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script src="fixture.js"></script></body></html>');
 child=spawn(require('electron'),[path.join(__dirname,'mediawell-task-controller.electron.cjs')],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:'',MEDIAWELL_SELECTED_FIXTURE:scratch,HOME:scratch,TMPDIR:scratch},stdio:'inherit'});
 const timer=setTimeout(()=>child.kill('SIGTERM'),60000);const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);}).finally(()=>clearTimeout(timer));if(code!==0)throw Error('Controller renderer failed: '+code);
}finally{if(child&&child.exitCode===null)child.kill('SIGKILL');await fs.rm(scratch,{recursive:true,force:true});}})().catch(error=>{console.error(error);process.exitCode=1;});
