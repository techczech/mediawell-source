'use strict';
const {app,BrowserWindow}=require('electron');
const path=require('node:path');
const fs=require('node:fs/promises');
const http=require('node:http');
const assert=require('node:assert/strict');
const scratch=process.env.MEDIAWELL_IMPORT_TEST_ROOT;
if(!scratch?.startsWith(path.resolve(__dirname,'../../.build/mediawell-guided-import')+'/'))throw Error('Isolated test root required');
app.setPath('userData',path.join(scratch,'profile'));app.setPath('sessionData',path.join(scratch,'profile'));app.enableSandbox();
let win,server;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
app.whenReady().then(async()=>{
 app.dock?.hide();
 server=http.createServer(async(req,res)=>{try {const name=req.url.slice(1)||'index.html';if(!['index.html','fixture.js','fixture.css'].includes(name)){res.writeHead(404).end();return;}res.setHeader('Content-Type',name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html');res.end(await fs.readFile(path.join(scratch,name)));}catch{res.writeHead(500).end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 win=new BrowserWindow({show:false,width:1100,height:760,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
 win.webContents.on('console-message', d=>{if(d.level==='error')process.stdout.write('RENDERER '+d.message+'\n');});
 await win.loadURL(`http://127.0.0.1:${server.address().port}`);
 const js=s=>win.webContents.executeJavaScript(s);
 const wait=async(s)=>{for(let i=0;i<140;i++){if(await js(s))return;await delay(50);}throw Error('Timed out: '+s);};
 const click=async(s)=>{assert(await js(`!!document.querySelector(${JSON.stringify(s)})`),s);await js(`document.querySelector(${JSON.stringify(s)}).click()`);await delay(70);};
 await wait(`!!window.mediaWellFixture && !!document.querySelector('.mw-add')`);
 await js(`(()=>{
 const original=window.fetch; const fixture=window.mediaWellFixture;
 window.importTest={paths:['/synthetic/new.png'],mode:'normal',calls:[],hold:null};
 window.archiveDesktop.chooseSources=async()=>{window.importTest.calls.push('picker');return window.importTest.paths;};
 window.fetch=async(input,options)=>{
 const route=String(input).replace(/^\\/api\\//,'');const test=window.importTest;test.calls.push(route);
 const respond=value=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
 if(route==='desktop/import/analyse'){
 if(test.mode==='error')throw Error('Synthetic selection unavailable');
 if(test.mode==='slow')await new Promise(resolve=>test.hold=resolve);
 if(test.failAfterHold){test.failAfterHold=false;throw Error('Discarded analysis failed late');}
 return respond({counts:{audio:0,video:0,image:test.mode==='empty'?0:1},logical_bytes:123,staging_bytes:0,available_bytes:9999,unsupported:2,rejected:0,complete:true,can_review:test.mode!=='empty',issues:[],limits:{candidates:10000,zip_bytes:107374182400,member_bytes:34359738368}});
 }
 if(route==='desktop/import/preview'&&test.mode==='finishing'&&!test.finishingRefused){test.finishingRefused=true;return new Response(JSON.stringify({detail:'Wait for the current job before reviewing an import.'}),{status:409,headers:{'Content-Type':'application/json'}});}
 if(route==='desktop/import/preview'&&test.mode==='duplicates')return respond({confirmation_id:'duplicate',imported:0,duplicate:1,repaired:0,rejected:0,items:[],errors:[]});
 if(route==='desktop/import') {test.added=true;test.token=JSON.parse(options.body).confirmation_id;if(test.mode==='lost')throw Error('Synthetic response lost after acceptance');return respond({version:'test',models:[],settings:{inference_mode:'local'},job:{import_id:JSON.parse(options.body).confirmation_id,state:'importing',completed:0,queued:1},history:[]});}
 if(route==='desktop/state'&&test.mode==='progress'&&test.stage==='offline')throw Error('Synthetic status connection failed');
 if(route==='desktop/state'&&test.mode==='packages')return respond({version:'test',models:[{id:'embedding',name:'Search',purpose:'Search',status:'absent',size_bytes:1,packages_ready:false}],settings:{inference_mode:'local'},processing_ready:false,required_local_models:['embedding'],pending_recordings:52,job:{state:'idle',completed:0,queued:0},history:[]});
 if(route==='desktop/state'&&test.added&&test.mode==='progress')return respond({version:'test',models:[],settings:{inference_mode:'local'},pending_recordings:0,job:{import_id:test.stage==='superseded'?null:test.token,state:test.stage==='failed'?'error':test.stage==='superseded'?'idle':'importing',phase:test.stage==='superseded'?'process':test.stage==='failed'?'':'hashing',completed:1,queued:2,error:test.stage==='failed'?'Synthetic final validation failed':undefined,import_report:{imported:1,duplicate:0,repaired:0,rejected:0,errors:[]}},history:[]});
 if(route==='desktop/state'&&test.added)return respond({version:'test',models:[],settings:{inference_mode:'local'},pending_recordings:1,job:{import_id:test.token,state:'idle',phase:'import',completed:1,queued:1,import_report:{imported:1,duplicate:0,repaired:0,rejected:0,errors:[]}},history:[]});
 if(route==='desktop/state'){const dto=await (await original(input,options)).json();dto.import_report={imported:7,duplicate:0,rejected:0,errors:[]};return respond(dto);}
 return original(input,options);
 };
 })()`);
 await click('.mw-add');
 await wait(`document.querySelector('[role=dialog]')?.textContent.includes('Manage recordings')`);
 assert.equal(await js(`window.importTest.calls.includes('picker')`),false,'app Add opens manager before Finder');
 await wait(`document.querySelector('[role=dialog]').textContent.includes('Previous import report')`);
 const choose=`[role=dialog] button[data-import-choose=files]`;
 await click(choose);
 await wait(`document.querySelector('[role=dialog]')?.textContent.includes('Selected, not yet added')`);
 assert.equal(await js(`window.importTest.calls.includes('desktop/import/preview')`),false,'no deep verification before Review files');
 assert.equal(await js(`window.importTest.calls.includes('picker')`),true);
 await js(`document.querySelector('.desktop-body').scrollTop=99999`);
 await click('[data-import-review]');
 await wait(`!!document.querySelector('[data-import-confirm]')`);
 assert(await js(`(()=>{const b=document.querySelector('[data-import-confirm]').getBoundingClientRect();return b.top>=0&&b.bottom<innerHeight;})()`),'confirmation in view after scrolled manager');
 await js(`window.importTest.paths=[]`);await click(choose);
 await wait(`document.querySelector('[role=dialog]').textContent.includes('previous review remains')`);
 assert(await js(`!!document.querySelector('[data-import-confirm]')`));
 await click('[data-import-confirm]');
 await wait(`document.querySelector('.desktop-notice')?.textContent.includes('1 added')`);
 assert.match(await js(`document.querySelector('[role=dialog]').textContent`),/1 added/);
 await js(`window.importTest.paths=['/synthetic/other.png'];window.importTest.mode='empty'`);await click(choose);
 await wait(`document.querySelector('[role=dialog]').textContent.includes('No supported media')`);
 assert.equal(await js(`!!document.querySelector('[data-import-confirm]')`),false);
 await js(`window.importTest.mode='error'`);await click(choose);
 await wait(`document.querySelector('[role=dialog]').textContent.includes('Synthetic selection unavailable')`);
 await js(`window.importTest.mode='duplicates'`);await click(choose);await click('[data-import-review]');
 await wait(`document.querySelector('[role=dialog]').textContent.includes('already in the library')`);
 assert.equal(await js(`document.querySelector('[data-import-confirm]').disabled`),true);
 await click('[role=dialog] .import-report button.secondary-button');
 await js(`window.importTest.mode='slow'`);await click(choose);
 await wait(`!!window.importTest.hold`);
 await js(`Array.from(document.querySelectorAll('[role=dialog] button')).find(b=>b.textContent==='Discard selection analysis').click()`);
 await js(`window.importTest.failAfterHold=true;window.importTest.hold();window.importTest.mode='normal'`);
 await delay(180);
 assert.equal(await js(`!!document.querySelector('[aria-label="Selection analysis"]')`),false,'discarded analysis cannot reappear');
 assert.equal(await js(`!!document.querySelector('[role=dialog] .error-message')`),false,'discarded analysis error cannot replace cancellation');
 await js(`window.importTest.mode='lost'`);await click(choose);await click('[data-import-review]');await click('[data-import-confirm]');
 await wait(`document.querySelector('[role=dialog]').textContent.includes('request may still be running')`);
 await wait(`document.querySelector('.desktop-notice')?.textContent.includes('1 added')`);
 assert.equal(await js(`!!document.querySelector('[role=dialog] .error-message')`),false,await js(`document.querySelector('[role=dialog] .error-message')?.textContent`));
 // Prepared counts are not committed additions, even if final validation fails.
 await js(`window.importTest.mode='progress';window.importTest.stage='active'`);
 await click(choose);await click('[data-import-review]');await click('[data-import-confirm]');
 await wait(`document.querySelector('.import-report')?.textContent.includes('1 prepared for addition')`);
 assert.doesNotMatch(await js(`document.querySelector('.import-report').textContent`),/1 added to library/);
 await js(`window.importTest.stage='failed'`);
 await wait(`document.querySelector('[role=dialog] .error-message')?.textContent.includes('Adding stopped')`);
 assert.match(await js(`document.querySelector('.import-report').textContent`),/No completed addition is confirmed/);
 assert.doesNotMatch(await js(`document.querySelector('.import-report').textContent`),/1 added to library/);
 assert.equal(await js(`Array.from(document.querySelectorAll('.desktop-notice')).some(e=>e.textContent.includes('Adding reviewed sources'))`),false);
 // An acknowledged import may finish between polls, before another job takes over.
 await js(`window.importTest.stage='active'`);
 await click(choose);await click('[data-import-review]');await click('[data-import-confirm]');
 await wait(`document.querySelector('.queue-state')?.textContent==='importing'`);
 await js(`window.importTest.stage='superseded'`);
 await wait(`document.querySelector('[role=dialog] .error-message')?.textContent.includes('No matching add outcome')`);
 assert.equal(await js(`Array.from(document.querySelectorAll('.desktop-notice')).some(e=>e.textContent.includes('Adding reviewed sources'))`),false);
 const pickerBefore=await js(`window.importTest.calls.filter(x=>x==='picker').length`);
 await js(`window.importTest.mode='normal'`);await click(choose);
 await wait(`!!document.querySelector('[aria-label="Selection analysis"]')`);
 assert.equal(await js(`window.importTest.calls.filter(x=>x==='picker').length`),pickerBefore+1,'superseded acknowledged import releases selection');
 await click('[role=dialog] .import-report button.secondary-button');
 // Retire the connection error before observing recovered import outcomes.
 for(const [outcome,message] of [['superseded','No matching add outcome'],['failed','Adding stopped']]) {
  await js(`window.importTest.mode='progress';window.importTest.stage='active'`);
  await click(choose);await click('[data-import-review]');await click('[data-import-confirm]');
  await wait(`document.querySelector('.queue-state')?.textContent==='importing'`);
  await js(`window.importTest.stage='offline'`);
  await wait(`document.querySelector('[role=dialog] .error-message')?.textContent.includes('Cannot reach the archive engine')`);
  await js(`window.importTest.stage=${JSON.stringify(outcome)}`);
  await wait(`document.querySelector('[role=dialog] .error-message')?.textContent.includes(${JSON.stringify(message)})`);
  await delay(2200);
  assert.match(await js(`document.querySelector('[role=dialog] .error-message')?.textContent||''`),new RegExp(message),'recovered import outcome warning survives later polls');
  assert.equal(await js(`Array.from(document.querySelectorAll('.desktop-notice')).some(e=>e.textContent.includes('Adding reviewed sources'))`),false);
 }
 // A terminal report may precede the supervisor's release of its writer slot.
 await js(`window.importTest.mode='finishing';window.importTest.finishingRefused=false`);
 await click(choose);await click('[data-import-review]');
 await wait(`document.querySelector('[role=dialog] .error-message')?.textContent.includes('Wait for the current job')`);
 assert(await js(`!!document.querySelector('[aria-label="Selection analysis"]')`),'busy review retains selected paths and analysis');
 await js(`Array.from(document.querySelectorAll('[role=dialog] .error-message button')).find(b=>b.textContent==='Retry action').click()`);
 await wait(`!!document.querySelector('[data-import-confirm]')`);
 assert.equal(await js(`!!document.querySelector('.desktop-body > .error-message')`),false,'review retry clears busy refusal');
 await click('[role=dialog] .import-report button.secondary-button');
 await js(`window.importTest.mode='packages'`);
 await wait(`document.querySelector('[role=dialog]').textContent.includes('local processing packages are missing')`);
 assert.match(await js(`document.querySelector('[role=dialog]').textContent`),/52 recordings awaiting processing/);
 await js(`Array.from(document.querySelectorAll('[role=dialog] button')).find(b=>b.textContent==='Open Processing setup').click()`);
 await wait(`!document.querySelector('[role=dialog]') && !!document.querySelector('[aria-label="Processing setup"]')`);
 assert.equal(win.isVisible(),false);
 process.stdout.write('GUIDED_IMPORT_OK manager-first, metadata selection, visible confirmation, cancelled picker, matched actual outcome, empty, errors, duplicates, stale cancellation, lost response, missing packages and actual setup navigation\n');
}).catch(e=>{process.stdout.write(String(e.stack)+'\n');process.exitCode=1;}).finally(async()=>{win?.destroy();if(server)await new Promise(r=>server.close(r));app.exit(process.exitCode||0);});
