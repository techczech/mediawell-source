'use strict';
const {app,BrowserWindow,ipcMain}=require('electron'),fs=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..'),fixture=process.env.MEDIAWELL_PREP_FIXTURE;
assert(fixture?.startsWith(path.join(root,'.build/r6-prep-')));
app.setPath('userData',path.join(fixture,'profile'));app.setPath('sessionData',path.join(fixture,'session'));
let win,lost=true;
const call=async(route,body)=>{const r=await fetch(process.env.MEDIAWELL_PREP_BROKER+route,{method:'POST',body:JSON.stringify(body)});const value=await r.json();if(!r.ok)throw Error(value.error);return value;};
app.whenReady().then(async()=>{app.dock?.hide();try{
 const validate=e=>{assert.equal(e.sender,win.webContents);assert.equal(e.senderFrame,win.webContents.mainFrame);};
 ipcMain.handle('mediawell:runtime-setup',async(e,body)=>{validate(e);const value=await call('/setup',body);if(body.operation==='begin'&&lost){lost=false;throw Error('deliberately lost committed begin reply');}return value;});
 // Retain production browse IPC validation/projection, forwarding only the native dispatcher across the test broker.
 const {installBrowseIpc}=await import('../mediawell-browse.mjs');installBrowseIpc({ipcMain,authority:{task:body=>call('/task',body)},validateMain:validate});
 win=new BrowserWindow({show:false,width:1440,height:900,webPreferences:{preload:path.join(root,'desktop/archive-preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 const js=async s=>{try{return await win.webContents.executeJavaScript(s);}catch(e){throw Error(s+' : '+e.message);}},sleep=()=>new Promise(r=>setTimeout(r,50));
 const wait=async(fn,label)=>{for(let i=0;i<400;i++){if(await fn())return;await sleep();}throw Error('Timeout '+label);};
 const idle=()=>wait(()=>js('!taskBrowse.task.busy'),'panel idle');
 const click=async text=>{console.log('CLICK',text);await js(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(text)});if(!b||b.disabled)throw Error('Disabled/missing '+${JSON.stringify(text)});b.click();})()`);await idle();};
 const shot=async name=>fs.writeFile(path.join(process.env.MEDIAWELL_PREP_EVIDENCE,name+'.png'),(await win.webContents.capturePage()).toPNG());
 const zero=async()=>{assert.equal((await js('taskBrowse.task.task')).attempts,0);const summary=await call('/control',{action:'summary'});assert(summary.rows.every(r=>r.status==='pending'),'No processing before explicit Start');};
 await win.loadFile(path.join(fixture,'index.html'),{query:{ids:'["A","B","C"]'}});
 await wait(()=>js('!!window.taskBrowse'),'mount');
 await js('taskBrowse.task.open([taskBrowse.active.items[1],taskBrowse.active.items[0]])');await idle();
 const old=await js('taskBrowse.task.task.operationId');assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),['B','A']);
 assert.match(await js('document.body.textContent'),/required packages absent/);
 await js("taskBrowse.select('C',true);taskBrowse.setQuery('Synthetic');taskBrowse.setSort('name')");
 await click('Close task');await js('taskBrowse.task.reopen()');await sleep();assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),['B','A']);await shot('missing-resources');
 await click('Review package preparation for this task');
 // Detect omitted renderer task identity before any preparation can be admitted.
 const linked=await call('/setup',{operation:'state'});assert.equal(linked.jobs.length,0);
 assert.equal(await js('!!taskBrowse.task.preparation'),true,'PREPARATION_TASK_BINDING_REQUIRED');
 // The actual begin receipt must carry the captured task; the native planner's public review has no private binding.
 await js("document.querySelectorAll('[aria-label=\"Preparation review\"] input').forEach(b=>b.click())");await sleep();await shot('native-review');
 await click('Start reviewed preparation');await wait(()=>js('taskBrowse.task.preparationUncertain'),'lost reply');
 await click('Check linked preparation');assert.equal(await js('taskBrowse.task.preparationUncertain'),false,'PREPARATION_TASK_BINDING_REQUIRED');
 assert.deepEqual(await js('taskBrowse.task.job.selectedTask?.catalogueIds'),['B','A'],'PREPARATION_TASK_BINDING_REQUIRED');
 await wait(async()=> (await call('/control',{action:'blocked'})).blocked,'real held wheel');
 await click('Pause preparation');await wait(async()=>{await click('Check preparation');return await js('taskBrowse.task.job.state==="paused"');},'pause settled');await zero();await shot('paused');
 const first=await js('taskBrowse.task.job.job');await click('Cancel preparation and retain downloads');await call('/control',{action:'assert-cancelled',job:first});await zero();
 await click('Review package preparation for this task');assert((await js('taskBrowse.task.preparation.packages.reusedBytes'))>0);await call('/control',{action:'reset'});
 await js("document.querySelectorAll('[aria-label=\"Preparation review\"] input').forEach(b=>b.click())");await sleep();await click('Start reviewed preparation');
 await wait(async()=> (await call('/control',{action:'blocked'})).blocked,'held second wheel');await click('Pause preparation');await wait(async()=>{await click('Check preparation');return await js('taskBrowse.task.job.state==="paused"');},'second pause settled');await call('/control',{action:'release'});await click('Resume preparation');
 await wait(async()=>{await click('Check preparation');return await js('taskBrowse.task.job.state==="verified"');},'verified real installation');await zero();await shot('verified');
 await click('Activate prepared packages');await zero();await call('/control',{action:'assert-old',id:old,job:await js('taskBrowse.task.job.job')});assert.equal(await js('taskBrowse.task.needsReview'),true);await shot('activated-fresh-review-required');
 await click('Review same canonical sources again');assert.notEqual(await js('taskBrowse.task.task.operationId'),old);assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),['B','A']);await zero();
 console.log('BEFORE_START',await js('JSON.stringify({task:taskBrowse.task.task,job:taskBrowse.task.job,needs:taskBrowse.task.needsReview,message:taskBrowse.task.message})'));await click('Start reviewed processing');
 await wait(()=>js(`(() => {
   if (taskBrowse.task.task.state === 'complete') return true;
   [...document.querySelectorAll('button:not(:disabled)')].find(b => b.textContent === 'Check captured task')?.click();
   return false;
 })()`),'actual worker');
 assert.deepEqual(await js('taskBrowse.task.task.outcome.completedIds'),['B','A']);const summary=await call('/control',{action:'summary'});assert.equal(summary.begins,2);assert.equal(summary.rows.find(r=>r.id==='C').status,'pending');
 await click('Open result for Synthetic B');assert.equal(await js('openedResult'),'B');await shot('captured-B-result');console.log('JOINED_RENDERER_PREPARATION_PASSED');
 }finally{win?.destroy();app.quit();}}).catch(e=>{console.error(e);app.exit(1);});
