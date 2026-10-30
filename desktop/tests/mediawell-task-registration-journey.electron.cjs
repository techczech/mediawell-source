'use strict';
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..'),scratch=process.env.MEDIAWELL_SELECTED_FIXTURE,shots=process.env.MEDIAWELL_SELECTED_SCREENS;
if(!scratch?.startsWith(path.join(root,'.build/ticket06/registration-journey/renderer-')))throw Error('Owned fixture required');
app.setPath('userData',path.join(scratch,'profile'));app.setPath('sessionData',path.join(scratch,'session'));
let win,server; const calls=[]; let held=null,delayConfirm=false,delayReview=false;
app.whenReady().then(async()=>{app.dock?.hide();try{
 const origin=process.env.MEDIAWELL_SELECTED_ORIGIN,token=process.env.MEDIAWELL_SELECTED_TOKEN;
 const request=(route,options={})=>fetch(origin+route,{method:options.method||'GET',headers:{Authorization:'Bearer '+token,Origin:origin,'Content-Type':'application/json',...options.headers},...(options.body?{body:JSON.stringify(options.body)}:{})});
 const runtime={state:{status:'ready'},request:async(route,options)=>{if(route.includes('/tasks/'))calls.push({route,...options});return request(route,options);},browseControl:(operation,body)=>{assert(['grant','revoke'].includes(operation));return request('/api/browse-control/'+operation,{method:'POST',body,headers:{'X-MediaWell-Browse-Control':'a'.repeat(64)}});}};
 const {createBrowseAuthority,installBrowseIpc}=await import('../mediawell-browse.mjs');
 const authority=createBrowseAuthority({runtime,dialog:{showOpenDialog:async()=>({canceled:false,filePaths:[JSON.parse(process.env.MEDIAWELL_SELECTED_IDS).folder]})}});
 installBrowseIpc({ipcMain,authority,validateMain:event=>{assert.equal(event.sender,win.webContents);assert.equal(event.senderFrame,win.webContents.mainFrame);}});
 server=http.createServer(async(req,res)=>{try{
  const url=new URL(req.url,'http://x');
  if(url.pathname.startsWith('/api/')){let body='';for await(const c of req)body+=c;const upstream=await request(url.pathname+url.search,{method:req.method,...(body?{body:JSON.parse(body)}:{})});const bytes=Buffer.from(await upstream.arrayBuffer());
   const send=()=>{res.writeHead(upstream.status,{'Content-Type':upstream.headers.get('content-type')||'application/json'});res.end(bytes);};
   if(delayConfirm&&url.pathname.endsWith('/registration/confirm')||delayReview&&url.pathname.endsWith('/registration/review')){delayConfirm=false;delayReview=false;held=send;}else send();return;}
  const name=url.pathname.slice(1)||'index.html';assert(['index.html','fixture.js','fixture.css'].includes(name));res.writeHead(200,{'Content-Type':name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html'});res.end(await fs.readFile(path.join(scratch,name)));
 }catch(e){res.writeHead(500);res.end(JSON.stringify({detail:e.message}));}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 win=new BrowserWindow({show:false,width:1440,height:900,webPreferences:{preload:path.join(root,'desktop/archive-preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 win.webContents.on('console-message',(_event,level,message)=>console.log('RENDERER',message));
 const js=async s=>{try{return await win.webContents.executeJavaScript(s);}catch(e){throw Error(s+' : '+e.message);}},sleep=()=>new Promise(r=>setTimeout(r,80));
 const wait=async(fn,label)=>{for(let i=0;i<250;i++){if(await fn())return;await sleep();}throw Error('Timeout '+label);};
 const click=async text=>{await js(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(text)});if(!b||b.disabled)throw Error('Missing/enabled button '+${JSON.stringify(text)});b.click();})()`);await sleep();};
 const tile=async(name,toggle=false)=>{await js(`(()=>{const b=[...document.querySelectorAll('.mw-tile')].find(b=>b.title===${JSON.stringify(name)});if(!b)throw Error('Missing tile');b.dispatchEvent(new MouseEvent('click',{bubbles:true,metaKey:${toggle}}));})()`);await sleep();};
 const shot=async name=>process.env.MEDIAWELL_REGISTRATION_GATE_MUTATION==='1'?undefined:fs.writeFile(path.join(shots,name+'.png'),(await win.webContents.capturePage()).toPNG());
 const rows=async()=> (await request('/api/recordings')).json();
 console.log('LOADING');await win.loadURL(`http://127.0.0.1:${server.address().port}/?uncatalogued=1`);
 await wait(()=>js('!!document.querySelector(".mw-open-folder")'),'open');await js('document.querySelector(".mw-open-folder").click()');
 await wait(()=>js('document.querySelectorAll(".mw-tile").length===4'),'uncatalogued browse');assert.deepEqual(await rows(),[]);await shot('uncatalogued-browse');
 console.log('BROWSE_READY');await tile('A.wav');await tile('A-copy.wav',true);await tile('B.mp4',true);
 await click('Process selected sources…');assert.match(await js('document.body.textContent'),/explicitly confirm registration/,'REGISTRATION_GATE_REQUIRED');assert.equal(calls.length,0);
 await click('Review registration of captured sources');await wait(()=>js('!!taskBrowse.registration.review&&!taskBrowse.registration.busy&&!taskBrowse.registration.outcome'),'review');assert.deepEqual(await rows(),[]);assert.equal(calls.length,0);await shot('registration-review');
 await click('Cancel registration');await wait(()=>js('taskBrowse.registration.outcome?.state==="cancelled"'),'cancel');assert.deepEqual(await rows(),[]);assert.equal(calls.length,0);
 await click('Close review');await click('Process selected sources…');await click('Review registration of captured sources');await wait(()=>js('!!taskBrowse.registration.review&&!taskBrowse.registration.busy&&!taskBrowse.registration.outcome'),'review again');
 console.log('REVIEW',await js('JSON.stringify(taskBrowse.registration.review)'));delayConfirm=true;await click('Confirm add to library');await wait(()=>!!held,'held committed reply');
 await tile('C.png');assert.equal(await js('taskBrowse.task.task'),null);assert.equal(calls.length,0,'pending registration must not plan');
 held();held=null;await wait(()=>js('taskBrowse.registration.outcome?.state==="committed"'),'committed');
 const outcome=await js('taskBrowse.registration.outcome');assert.equal(outcome.mapping.length,3);assert.equal(new Set(outcome.mapping.map(m=>m.catalogueId)).size,2);assert.equal((await rows()).length,2);assert.equal(calls.length,0,'commit must not auto plan/start');await shot('registration-committed');
 await click('Review processing for captured sources');await wait(()=>js('taskBrowse.task.task?.state==="reviewed"'),'exact review');
 const ids=await js('taskBrowse.task.task.catalogueIds');assert.equal(ids.length,2);assert.equal(calls.length,1);assert.deepEqual(calls[0].body.catalogueIds,ids);
 // Register unrelated C explicitly without changing the already captured A/B task.
 await click('Add selected to library…');await wait(()=>js('taskBrowse.registration.review?.selection.length===1'),'C review');await click('Confirm add to library');await wait(()=>js('taskBrowse.registration.outcome?.state==="committed"'),'C committed');
 await click('Close review');await shot('scoped-task-review-browse-C');assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),ids);assert.equal(calls.length,1);
 await click('Start reviewed processing');await wait(()=>js('taskBrowse.task.task?.state==="complete"'),'actual worker complete');
 assert.deepEqual(await js('taskBrowse.task.task.outcome.completedIds'),ids);const all=await rows();const c=all.find(r=>r.source_name?.endsWith('C.png'));assert(c);assert.equal(c.status,'pending');
 const resultName=await js(`taskBrowse.task.items.find(i=>i.catalogueId===taskBrowse.task.task.outcome.completedIds[0]).name`);
 await click('Open result for '+resultName);assert.equal(await js('openedResult'),ids[0]);await shot('captured-result-browse-C');

 // Existing canonical sources can be reviewed without a second registration.
 const prior=await js('taskBrowse.task.task.operationId');
 await click('Review same canonical sources again');await wait(()=>js('!taskBrowse.task.busy&&taskBrowse.task.task.operationId!=='+JSON.stringify(prior)),'canonical reuse');
 assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),ids);assert.equal((await rows()).length,3);
 // A changed original must refuse the issued review before any new worker admission.
 const sourceTree=JSON.parse(process.env.MEDIAWELL_SELECTED_IDS).folder;
 const originals=new Map();
 try {for(const name of ['A.wav','A-copy.wav']){const file=path.join(sourceTree,name),bytes=await fs.readFile(file);originals.set(file,bytes);const changed=Buffer.from(bytes);changed[changed.length-1]^=1;await fs.writeFile(file,changed);}
  await click('Start reviewed processing');await wait(()=>js('!taskBrowse.task.busy'),'changed refusal');
  assert.match(await js('taskBrowse.task.message'),/source|original|available|changed/i);assert.notEqual(await js('taskBrowse.task.task.state'),'running');await shot('changed-readable-refusal');
 }finally{for(const [file,bytes] of originals)await fs.writeFile(file,bytes);}
 // Make only owned synthetic originals offline; restore the same inode in finally.
 const tree=JSON.parse(process.env.MEDIAWELL_SELECTED_IDS).folder;
 const moved=['A.wav','A-copy.wav'];
 try {for(const name of moved)await fs.rename(path.join(tree,name),path.join(tree,name+'.offline'));
  await click('Review same canonical sources again');await wait(()=>js('!taskBrowse.task.busy'),'offline refusal');
  assert.match(await js('taskBrowse.task.message'),/source|original|available|changed/i);await shot('offline-readable-refusal');
 }finally{for(const name of moved)await fs.rename(path.join(tree,name+'.offline'),path.join(tree,name));}
 // Hold a real review, then replace the mounted renderer; no old reply can plan a task.
 await click('Close task');await tile('C.png');delayReview=true;await click('Add selected to library…');await wait(()=>!!held,'late review');
 const beforeLate=calls.length;
 await win.loadURL(`http://127.0.0.1:${server.address().port}/?uncatalogued=1&replacement=1`);
 held();held=null;await sleep();await sleep();
 assert.equal(await js('taskBrowse.registration.review'),null);assert.equal(await js('taskBrowse.task.task'),null);assert.equal(calls.length,beforeLate);
 await shot('replacement-rejects-late-review');
 console.log('REGISTRATION_JOURNEY: real native grant, uncatalogued Browse, visible cancel zero rows, delayed committed reply selection change, duplicate canonical mapping, explicit task review/start, actual A/B worker C pending, captured result passed');
 }catch(e){console.error('JOURNEY_FAILURE',e);process.exitCode=1;throw e;}finally{if(held)held();win?.destroy();server?.close();server?.closeAllConnections();process.exit(process.exitCode||0);}}).catch(e=>{console.error(e);process.exit(1);});
