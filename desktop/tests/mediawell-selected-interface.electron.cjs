const {app,BrowserWindow,ipcMain}=require('electron'),fs=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..'),scratch=process.env.MEDIAWELL_SELECTED_FIXTURE;
if(!['interface','panel-qualification'].some(name=>scratch?.startsWith(path.join(root,'.build/ticket06',name,'renderer-'))))throw Error('Owned fixture required');
app.setPath('userData',path.join(scratch,'profile'));app.setPath('sessionData',path.join(scratch,'profile'));
let win;
app.whenReady().then(async()=>{app.dock?.hide();
try{
const {createBrowseAuthority,installBrowseIpc}=await import('../mediawell-browse.mjs');
let receipt=null;const calls=[];const origin=process.env.MEDIAWELL_SELECTED_ORIGIN;
const runtime={state:{status:'ready'},request:async(route,request)=>{calls.push(request.body);
if(origin)return fetch(origin+route,{method:'POST',headers:{Authorization:'Bearer '+process.env.MEDIAWELL_SELECTED_TOKEN,'Content-Type':'application/json',Origin:origin},body:JSON.stringify(request.body)});
if(route.endsWith('/plan'))receipt={operationId:'a'.repeat(32),state:'reviewed',catalogueIds:request.body.catalogueIds,attempts:0,destinations:{},requirements:{},outcome:{}};
else if(request.body.action==='start')receipt={...receipt,state:'complete',attempts:1,outcome:{completed:2,completedIds:['A','B'],failedIds:[],failures:0}};
return new Response(JSON.stringify(receipt));}};
const ids=JSON.parse(process.env.MEDIAWELL_SELECTED_IDS||'["A","B","C"]');
const authority=createBrowseAuthority({runtime});
installBrowseIpc({ipcMain,authority,validateMain:event=>{assert.equal(event.sender,win.webContents);assert.equal(event.senderFrame,win.webContents.mainFrame);}});
win=new BrowserWindow({show:false,width:1440,height:900,webPreferences:{preload:path.join(root,'desktop/archive-preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false}});
await win.loadFile(path.join(scratch,'index.html'),{query:{ids:JSON.stringify(ids)}});
const js=code=>win.webContents.executeJavaScript(code);const settle=()=>new Promise(resolve=>setTimeout(resolve,120));
await settle();
await js(`taskBrowse.select(${JSON.stringify(ids[0])},true)`);await settle();
await js("taskBrowse.task.open(taskBrowse.active.items.slice(0,2))");await settle();
assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),ids.slice(0,2));
await js(`taskBrowse.select(${JSON.stringify(ids[2])},true);taskBrowse.setQuery('Synthetic');taskBrowse.setSort('name')`);await settle();
assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),ids.slice(0,2));
await js('taskBrowse.task.close()');await settle();assert.equal(await js('taskBrowse.state.activeId'),ids[2]);assert.equal(await js('taskBrowse.inspectorShown'),true);
await js('taskBrowse.task.reopen()');await settle();
for(const width of [1000,1440]){win.setSize(width,900);await settle();const bounds=await js(`(()=>{const panel=document.querySelector('[aria-label="Process captured sources"]'),media=document.querySelector('.mw-collection-main');return {panel:panel.getBoundingClientRect().left,media:media.getBoundingClientRect().right,overflow:document.documentElement.scrollWidth>innerWidth};})()`);assert.equal(bounds.panel,bounds.media);assert.equal(bounds.overflow,false);await fs.writeFile(path.join(process.env.MEDIAWELL_SELECTED_SCREENS,`selected-${width}.png`),(await win.webContents.capturePage()).toPNG());}
await js("taskBrowse.task.action('start')");await settle();
if(origin){
 await js("taskBrowse.task.action('pause')");
 for(let i=0;i<100 && await js('taskBrowse.task.task.state')==='running';i++){await js("taskBrowse.task.action('status')");await settle();}
 assert.equal(await js('taskBrowse.task.task.state'),'paused');
 assert.deepEqual(await js('taskBrowse.task.task.catalogueIds'),ids.slice(0,2));
 let settled=false;
 for(let i=0;i<100;i++){if((await (await fetch(origin+'/fixture/settled')).json()).settled){settled=true;break;}await settle();}
 assert(settled,'paused worker did not release admission');
 await js("taskBrowse.task.action('resume')");
 for(let i=0;i<160 && await js('taskBrowse.task.task.state')!=='complete';i++){await js("taskBrowse.task.action('status')");await settle();}assert.equal(await js('taskBrowse.task.task.state'),'complete');}
assert.deepEqual(calls[1],{operationId:await js('taskBrowse.task.task.operationId'),action:'start'});
await js("[...document.querySelectorAll('button')].find(button=>button.textContent==='Open result for Synthetic A').click()");assert.equal(await js('openedResult'),ids[0]);
await js("taskBrowse.task.open(Array.from({length:512},(_,i)=>({...taskBrowse.active.items[0],id:'long-'+i,name:'Synthetic source with a long descriptive filename '+i})))");await settle();
for(const width of [1000,1440]){win.setSize(width,900);await settle();
const list=await js("(()=>{const list=document.querySelector('[aria-label=\"Process captured sources\"] ul');return {height:list.clientHeight,scroll:list.scrollHeight};})()");assert(list.scroll>list.height);assert(list.height<=160);
assert.equal(await js('document.documentElement.scrollWidth>innerWidth'),false);
assert.equal(await js("(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent==='Close task').getBoundingClientRect();return b.bottom<=innerHeight&&b.right<=innerWidth;})()"),true);
await fs.writeFile(path.join(process.env.MEDIAWELL_SELECTED_SCREENS,'selected-512-'+width+'.png'),(await win.webContents.capturePage()).toPNG());}

console.log('MEDIAWELL_SELECTED_INTERFACE: pinned A/B, browse C, adjacent layout, close/reopen, explicit native start and result A passed; engine transport: '+(origin?'real isolated HTTP engine and actual worker':'synthetic responses')+'');
}finally{win?.destroy();app.quit();}}).catch(error=>{console.error(error);app.exit(1);});
