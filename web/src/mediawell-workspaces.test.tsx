import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useReducer } from 'react';
import { useWorkspaces } from './mediawell-workspaces';
import { browseApi } from './mediawell-browse-api';
import { browseReducer, initialBrowseState } from './mediawell-browse-state';
const api = browseApi as any;
const w = window as any;
const deferred = () => { let resolve: any, reject: any; const promise = new Promise<any>((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const page = (id='a') => ({workspaceId:id.repeat(32),items:[],generation:'000000000001',nextOffset:null,root:{name:id,discovery:'complete',inventoryComplete:true,foundCount:0},view:{filter:'',sort:'name',selection:[],anchor:null,layout:'grid'}});
const assert = (ok: boolean, message: string) => { if (!ok) throw Error(message); };
w.run = async () => {
 const results: string[]=[];
 let hook:any, state:any, dispatch:any;
 api.workspaces=async()=>({workspaces:[],nextOffset:null});
 async function fixture(test:(root:any)=>Promise<void>) {
  const host=document.createElement('div');document.body.append(host); const root=createRoot(host);
  function App(){[state,dispatch]=useReducer(browseReducer,initialBrowseState);hook=useWorkspaces(state,dispatch,{current:{anchorId:null,offset:0}});return null;}
  flushSync(()=>root.render(<App/>));
  try { await test(root); } finally { flushSync(()=>root.unmount());host.remove(); }
 }
 const act=(action:any)=>flushSync(()=>dispatch(action));
 const choose=(key:string)=>act({type:'workspace',collection:{key,items:[],title:key},view:{selectedIds:[],activeId:null,anchorId:null}});
 const settle=async(p:Promise<any>)=>{await p;await new Promise(r=>setTimeout(r,0));};
 for(const kind of ['success','failure','ABA','newer failure','newer action','cancel','unmount','page append']) await fixture(async root=>{
  choose('A');const old=deferred();api.workspace=()=>old.promise;
  let work!:Promise<any>;flushSync(()=>{work=hook.load('a'.repeat(32));});
  if(kind==='ABA'){choose('B');act({type:'activate',key:'A'});}
  else if(kind==='newer failure') act({type:'failed',key:'A',message:'newer failure'});
  else if(kind==='newer action'){api.workspace=async()=>{throw Error('new request failed');};await settle(hook.load('b'.repeat(32)));}
  else if(kind==='cancel')flushSync(()=>hook.cancel());
  else if(kind==='unmount')flushSync(()=>root.unmount());
  else if(kind==='page append')act({type:'page',page:{locationId:'A',engineEpoch:'epoch',items:[],cursor:null,discovery:'complete',inventoryComplete:true,foundCount:0}});
  else choose('B');
  const message=hook.message;
  if(kind==='failure')old.reject(Error('old failure'));else old.resolve(page());
  await settle(work);
  if(kind==='page append')assert(state.activeKey==='saved:'+'a'.repeat(32),'page append cancelled legitimate load');
  else {assert(state.activeKey===(['success','failure'].includes(kind)?'B':'A'),kind+' changed collection');assert(hook.message===message,kind+' changed status');}
  results.push(kind);
 });
 for(const kind of ['context','cancel','unmount']) await fixture(async root=>{
  choose('A');const old=deferred(),closed:string[]=[];
  w.archiveDesktop={browse:{reconnect:()=>old.promise,recoverPage:async()=>({bindings:[],nextOffset:null}),close:async(id:string)=>{closed.push(id);}}};
  let work!:Promise<any>;flushSync(()=>{work=hook.reconnect('a'.repeat(32));});
  if(kind==='context')choose('B');else if(kind==='cancel')flushSync(()=>hook.cancel());else flushSync(()=>root.unmount());
  old.resolve({opened:true,location:{locationId:'fresh-'+kind}});await settle(work);
  assert(closed.join() === 'fresh-'+kind,'late reconnect grant not closed: '+kind);results.push('reconnect '+kind);
 });
 for(const kind of ['context','cancel','unmount']) await fixture(async root=>{
  choose('A');const pending=deferred(),closed:string[]=[];
  w.archiveDesktop={browse:{reconnect:async()=>({opened:true,location:{locationId:'pending'}}),recoverPage:async()=>({bindings:[],nextOffset:null}),close:async(id:string)=>{closed.push(id);}}};
  api.page=()=>pending.promise;
  const work=hook.reconnect('a'.repeat(32));await new Promise(r=>setTimeout(r,0));
  if(kind==='context')choose('B');else if(kind==='cancel')flushSync(()=>hook.cancel());else flushSync(()=>root.unmount());
  assert(closed.join()==='pending','in-flight grant retained until slow page resolves: '+kind);
  pending.resolve({items:[],cursor:null,discovery:'complete'});await settle(work);
  assert(closed.length===1,'grant closed twice');results.push('pending reconnect '+kind);
 });
 await fixture(async()=>{
  const closed:string[]=[];let grant=0;
  w.archiveDesktop={browse:{reconnect:async()=>({opened:true,location:{locationId:'grant'+(++grant)}}),recoverPage:async()=>({bindings:[],nextOffset:null}),close:async(id:string)=>{closed.push(id);}}};
  api.page=async()=>({items:[],cursor:null,discovery:'complete'});api.workspace=async()=>page();
  await settle(hook.reconnect('a'.repeat(32)));
  const old=deferred();api.availability=()=>old.promise;const check=hook.recheck();
  await settle(hook.reconnect('a'.repeat(32)));old.reject(Error('old unavailable'));await settle(check);
  assert(state.collections['saved:'+'a'.repeat(32)].root!=='unavailable','old availability overwrote fresh grant');
  assert(closed.includes('grant1')&&!closed.includes('grant2'),'grant replacement ownership');results.push('availability versus reconnect');
 });
 return results;
};
