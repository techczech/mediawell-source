const {app,BrowserWindow,ipcMain}=require('electron'),assert=require('node:assert/strict'),path=require('node:path');
const root=path.resolve(__dirname,'../..');let win;
const scratch=process.env.MEDIAWELL_SELECTED_FIXTURE;if(!['panel-qualification','registration-journey','resource-states','interface-review-repairs'].some(name=>scratch?.startsWith(path.join(root,'.build/ticket06',name,'renderer-'))))throw Error('Owned fixture required');app.setPath('userData',path.join(scratch,'profile'));app.setPath('sessionData',path.join(scratch,'profile'));
app.whenReady().then(async()=>{app.dock?.hide();try{
 const {createBrowseAuthority,installBrowseIpc}=await import('../mediawell-browse.mjs');let receipt,calls=[],lose=false,loseAfter=false,requirements={embedding:{packages:['local_search'],model:{repo:'synthetic/model',revision:'pinned',size_bytes:12345},readiness:{packages_ready:true,status:'ready'}}},destinations={embedding:{provider:'local',consent:false}};
 const runtime={token:'synthetic-controller',epoch:0,state:{status:'ready'},request:async(route,request)=>{calls.push(request.body);if(lose)throw Error('synthetic lost reply');if(route.endsWith('/plan'))receipt={operationId:'a'.repeat(32),state:'reviewed',catalogueIds:request.body.catalogueIds,attempts:0,destinations,requirements,outcome:{}};if(loseAfter&&request.body.action==='start'){loseAfter=false;receipt={...receipt,state:'complete',attempts:1,outcome:{completed:2,completedIds:['A','B'],failures:0}};throw Error('lost reply after commit');}return new Response(JSON.stringify(receipt));}};
 installBrowseIpc({ipcMain,authority:createBrowseAuthority({runtime}),validateMain:e=>assert.equal(e.sender,win.webContents)});
 let jobs=[],begins=0,loseState=false;
 // Explicit installation-progress adapter; processing still crosses the actual native authority.
 ipcMain.handle('mediawell:runtime-setup',async(event,request)=>{assert.equal(event.sender,win.webContents);if(request.operation==='inspect')return {plan:'p',review:'r',packages:{downloadBytes:123,reusedBytes:17,archiveBytes:{exact:140,knownLowerBound:140},installedBytes:{exact:null,knownLowerBound:0},components:[]},totals:{peakAdditionalBytes:{exact:null,knownLowerBound:140}},destination:{label:'Synthetic destination'},memory:{qualification:'unknown'},reasons:[],acknowledge:[],canBegin:true};if(request.operation==='begin'){begins++;jobs=[{job:'synthetic-job',state:'downloading',packages:{verified:0,total:2},selectedTask:{operationId:receipt.operationId,catalogueIds:receipt.catalogueIds}}];loseState=true;throw Error('lost preparation begin');}if(request.operation==='state'){if(loseState)throw Error('lost preparation state');return {jobs};}throw Error('unexpected preparation action');});
 win=new BrowserWindow({show:false,width:1000,height:900,webPreferences:{preload:path.join(root,'desktop/archive-preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false}});
 await win.loadFile(path.join(process.env.MEDIAWELL_SELECTED_FIXTURE,'index.html'));const js=s=>win.webContents.executeJavaScript(s);await new Promise(r=>setTimeout(r,200));
 const open=()=>js('taskBrowse.task.open(taskBrowse.active.items.slice(0,2))');await open();
 lose=true;await js("taskBrowse.task.action('start')");
 assert.equal(await js('taskBrowse.task.uncertain'),true,'unresolved reply must be exposed to disable replay');
 const count=calls.length;await js("taskBrowse.task.action('start')");assert.equal(calls.length,count,'unresolved start replayed');
 assert.equal(await js("[...document.querySelectorAll('button')].find(b=>b.textContent==='Start reviewed processing').disabled"),true);
 lose=false;await js("taskBrowse.task.action('status')");assert.equal(await js('taskBrowse.task.uncertain'),false);
 loseAfter=true;await js("taskBrowse.task.action('start')");assert.equal(await js('taskBrowse.task.task.state'),'complete');assert.equal(await js('taskBrowse.task.uncertain'),false);assert.deepEqual(await js('taskBrowse.task.task.outcome.completedIds'),['A','B']);
 receipt={...receipt,state:'failed',outcome:{completed:1,queued:2,failures:1,completedIds:['B'],failedIds:['A']}};
 await js("taskBrowse.task.action('status')");
 assert.match(await js("document.querySelector('[aria-label=\"Failed captured sources\"]')?.textContent??''"),/Synthetic A/,'failed source name must be visible');
 assert.doesNotMatch(await js("document.querySelector('[aria-label=\"Failed captured sources\"]')?.textContent??''"),/Synthetic B/,'successful source must not be labelled failed');
 assert(await js("[...document.querySelectorAll('button')].some(button=>button.textContent==='Open result for Synthetic B')"),'successful partial result remains available');
 await js('taskBrowse.task.open([{...taskBrowse.active.items[0],catalogueId:undefined}])');assert.equal(await js('taskBrowse.task.task'),null);assert.match(await js('taskBrowse.task.message'),/registration/);
 await js("taskBrowse.task.registered({state:'pending',mapping:[]})");assert.equal(await js('taskBrowse.task.task'),null);
 await js('taskBrowse.task.open([{...taskBrowse.active.items[0],availability:"offline"}])');assert.equal(await js('taskBrowse.task.task'),null);assert.match(await js('taskBrowse.task.message'),/available/);
 await js('taskBrowse.task.open([taskBrowse.active.items[0],taskBrowse.active.items[0]])');assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),['A']);
 await js("taskBrowse.task.prepare('inspect')");await js("taskBrowse.task.prepare('begin')");assert.equal(begins,1);assert.equal(await js('taskBrowse.task.preparationUncertain'),true);
 loseState=false;await js("taskBrowse.task.prepare('begin')");assert.equal(begins,1,'lost begin replayed');loseState=true;
 await js("taskBrowse.task.prepare('state')");assert.equal(await js('taskBrowse.task.preparationUncertain'),true);
 loseState=false;await js("taskBrowse.task.prepare('state')");assert.equal(await js('taskBrowse.task.job.job'),'synthetic-job');assert.equal(await js('taskBrowse.task.preparationUncertain'),false);assert.equal(await js('taskBrowse.task.needsReview'),true);
 if(process.env.MEDIAWELL_RESOURCE_STATES==='1') {
 const fs=require('node:fs/promises');const screens=await fs.mkdtemp(path.join(root,'.build/ticket06/resource-states/screens-'));
 const text=()=>js("document.querySelector('.mw-selected-task').innerText");
 const startDisabled=()=>js("[...document.querySelectorAll('button')].find(b=>b.textContent==='Start reviewed processing').disabled");
 // Finish prior ambiguity fixture before exercising independent fresh reviews.
 jobs=[];
 lose=true;await open();assert.equal(await js('taskBrowse.task.task'),null);assert.deepEqual(await js('taskBrowse.task.captured().map(i=>i.catalogueId)'),['A','B']);lose=false;
 for(const packages of [false,true,undefined])for(const status of ['absent','downloading','paused','error','unknown','ready']) {
 requirements={embedding:{packages:['local_search'],model:{repo:'synthetic/model',revision:'pinned',size_bytes:12345},readiness:{packages_ready:packages,status}}};destinations={embedding:{provider:'local',consent:false}};
 await open();assert.match(await text(),new RegExp('Model weights: '+status));assert.match(await text(),packages===undefined?/Packages: local_search · unknown/:packages?/installed and available/:/required packages absent or unavailable/);
 assert.equal(await startDisabled(),!(packages===true&&status==='ready'));
 if(!packages||status!=='ready') {const before=calls.length;await js("taskBrowse.task.action('start')");assert.equal(calls.length,before,'resource gate admitted processing');}
 if(packages&&status==='absent')await fs.writeFile(path.join(screens,'packages-installed-model-absent.png'),await win.webContents.capturePage().then(i=>i.toPNG()));
 }
 await js("taskBrowse.task.prepare('inspect')");await js("document.querySelectorAll('[aria-label=\"Preparation review\"] details').forEach(d=>{d.open=true;})");assert.match(await text(),/Package download: 123 bytes, exact. Verified reuse: 17 bytes/);assert.match(await text(),/Peak additional space: unknown. Package archive total: 140 bytes/);assert.match(await text(),/Installed space: unknown/);
 await js("document.querySelector('[aria-label=\"Preparation review\"]').scrollIntoView()");await new Promise(r=>setTimeout(r,200));await fs.writeFile(path.join(screens,'package-review-exact-unknown.png'),await win.webContents.capturePage().then(i=>i.toPNG()));
 // Native refusal text is readable and does not replace the captured canonical scope.
 const held=[...receipt.catalogueIds];lose=true;await js("taskBrowse.task.action('status')");assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),held);lose=false;
 requirements={embedding:{...requirements.embedding,readiness:{status:'verify-connection'}}};destinations={embedding:{provider:'worker',consent:false}};await open();assert.equal(await startDisabled(),true);let before=calls.length;await js("taskBrowse.task.action('start')");assert.equal(calls.length,before,'consent gate admitted processing');
 destinations={embedding:{provider:'worker',consent:true}};await open();assert.equal(await startDisabled(),false);assert.match(await text(),/No local packages/);
 before=calls.length;await js("taskBrowse.task.prepare('inspect')");assert.equal(calls.length,before);assert.equal(await js('taskBrowse.task.preparation'),null);
 assert.equal(await js("[...document.querySelectorAll('button')].find(b=>b.textContent==='Review package preparation for this task').disabled"),true);
 for(const width of [1000,1440]){win.setSize(width,900);await js('taskBrowse.task.open(Array.from({length:512},(_,i)=>({...taskBrowse.active.items[0],id:String(i),name:"Synthetic source "+i})))');const bounds=await js("(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent==='Close task').getBoundingClientRect();return {top:b.top,bottom:b.bottom,height:innerHeight}})()");assert.ok(bounds.top>=0&&bounds.bottom<=bounds.height);await fs.writeFile(path.join(screens,'remote-'+width+'.png'),await win.webContents.capturePage().then(i=>i.toPNG()));}
 assert.match(await text(),/Linked accompanying text is not automatically embedded/);
 await win.loadFile(path.join(scratch,'index.html'),{query:{models:'1'}});await new Promise(r=>setTimeout(r,200));
 const download=()=>js("modelController.execute('desktop-download-embedding')");
 await download();assert.equal(await js('modelDownloads.length'),0);
 await js("modelController.setLicences({embedding:'Wrong licence'})");await download();assert.equal(await js('modelDownloads.length'),0);
 await js("modelFixture.models[0].licence=undefined;modelController.execute('desktop-refresh')");await new Promise(r=>setTimeout(r,100));await download();assert.equal(await js('modelDownloads.length'),0);
 await js("modelFixture.models[0].licence='Exact A';modelController.execute('desktop-refresh')");await new Promise(r=>setTimeout(r,100));
 await js("modelController.setLicences({embedding:'Exact A'})");await download();await new Promise(r=>setTimeout(r,100));assert.equal(await js('modelDownloads.length'),1);assert.equal(await js('modelController.state.models[0].status'),'downloading');
 await new Promise(r=>setTimeout(r,200));assert.match(await js('document.body.innerText'),/Downloading/);await fs.writeFile(path.join(screens,'model-download-synthetic.png'),await win.webContents.capturePage().then(i=>i.toPNG()));
 console.log('LICENCE_STATES: missing/wrong refused; exact explicit acceptance reaches fake download only');
 console.log('RESOURCE_STATES: 18 local combinations, remote consent gate, remote preparation refusal, 512-source Close geometry at 1000/1440; '+screens);
 }
 console.log('CONTROLLER_QUALIFICATION: ambiguity visible/replay disabled/exact status recovery, registration pending, offline, canonical duplicate gates passed');
 }catch(e){console.error(e);process.exitCode=1;}finally{win?.destroy();app.exit(process.exitCode||0);}});
