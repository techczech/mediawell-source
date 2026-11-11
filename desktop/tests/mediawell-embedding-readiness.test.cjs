'use strict';
// Runs the real hook with deterministic React hooks and a synthetic bridge. No app, media or model.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const ts=require('../../web/node_modules/typescript');
const source=fs.readFileSync(path.join(__dirname,'../../web/src/models-session.ts'),'utf8');
const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const flush=async()=>{for(let i=0;i<16;i++)await Promise.resolve();};
function harness(){
 let slots=[],cursor=0,pending=[],effects=[],dirty=false,value,vault='one',calls=[],intervals=new Map(),listeners=new Map(),next=0;
 let readiness={blocked:'Another task is running.',blocker:{operation:'import'},model:{name:'Search',status:'ready',sizeBytes:1,downloadBytes:0}};
 let tasks=[],hold=null;
 const react={
  useState(initial){const i=cursor++;if(!(i in slots))slots[i]=initial;return [slots[i],v=>{slots[i]=typeof v==='function'?v(slots[i]):v;dirty=true;}];},
  useRef(initial){const i=cursor++;return slots[i]??(slots[i]={current:initial});},
  useCallback(fn,deps){const i=cursor++;if(!slots[i]||deps.some((d,n)=>d!==slots[i].deps[n]))slots[i]={fn,deps};return slots[i].fn;},
  useEffect(fn,deps){const i=cursor++;if(!slots[i]||deps.some((d,n)=>d!==slots[i].deps[n])){pending.push(()=>{slots[i]?.clean?.();slots[i]={deps,clean:fn()};});}}
 };
 const bridge={list:async id=>{calls.push('list:'+id);return tasks;},coverage:async()=>({kinds:{},unreadable_records:0}),models:async()=>({models:[]}),searchCoverage:async()=>({total:{items:1,embedded:0}}),searchPlan:async id=>{calls.push('plan:'+id);return {items:1,...structuredClone(readiness)};},searchReadiness:async id=>{calls.push('ready:'+id);if(hold)return hold;return structuredClone(readiness);},makeSearchable:async id=>{calls.push('make:'+id);return {state:'queued'};},pauseBlocking:async id=>{calls.push('pauseBlocking:'+id);return {paused:true,vaultName:'Research archive',state:'running'};}};
 const context={exports:{},require(name){if(name==='react')return react;if(name==='./archive-desktop-api')return {desktopApi:{state:async()=>({models:[]})}};if(name==='./vault-api')return {vaultRefusal:(_e,f)=>f};if(name==='./tasks-api')return {ACTIVE:['running'],STARTERS:[],taskBridge:()=>bridge,workView:()=>({})};throw Error(name);},setInterval(fn){const id=++next;intervals.set(id,fn);return id;},clearInterval(id){intervals.delete(id);},window:{addEventListener(k,fn){listeners.set(k,fn);},removeEventListener(k){listeners.delete(k);}},document:{visibilityState:'visible',addEventListener(k,fn){listeners.set(k,fn);},removeEventListener(k){listeners.delete(k);}}};
 vm.runInNewContext(js,context);
 async function settle(){for(let i=0;i<8;i++){if(dirty||!value){dirty=false;cursor=0;value=context.exports.useModelWork(vault);for(const fn of pending.splice(0))fn();}await flush();}}
 return {get value(){return value;},calls,async mount(){await settle();},async poll(){for(const fn of [...intervals.values()])fn();await settle();},async focus(){listeners.get('focus')?.();await settle();},async switch(id){vault=id;dirty=true;await settle();},async settle(){await settle();},set ready(v){readiness=v;},set tasks(v){tasks=v;},set hold(v){hold=v;},unmount(){for(const slot of slots)slot?.clean?.();}};
}
test('global import ending refreshes availability without a local task or reopening',async()=>{
 const h=harness();try{await h.mount();assert.ok(h.value.plan.blocked);h.ready={blocked:null,blocker:null,model:h.value.plan.model};await h.poll();assert.equal(h.value.plan.blocked,null);assert.ok(h.calls.includes('ready:one'));assert.equal(h.calls.filter(c=>c==='plan:one').length,1,'poll does not walk the vault');}finally{h.unmount();}
});
test('focus refresh and vault switch ignore an older in-flight readiness response',async()=>{
 const h=harness();try{await h.mount();let resolve;h.hold=new Promise(r=>resolve=r);await h.poll();h.hold=null;h.ready={blocked:null,blocker:null,model:h.value.plan.model};await h.switch('two');resolve({blocked:'old busy',blocker:{operation:'task'}});await h.settle();assert.equal(h.value.plan.blocked,null);h.ready={blocked:'Model packages unavailable',blocker:null,model:{status:'error'}};await h.focus();assert.equal(h.value.plan.blocked,'Model packages unavailable');}finally{h.unmount();}
});
test('a newer focus response cannot be overwritten by an older poll',async()=>{
 const h=harness();try{await h.mount();let resolve;h.hold=new Promise(r=>resolve=r);await h.poll();h.hold=null;h.ready={blocked:null,blocker:null,model:h.value.plan.model};await h.focus();resolve({blocked:'old busy'});await h.settle();assert.equal(h.value.plan.blocked,null);}finally{h.unmount();}
});

test('a local task finishing updates the plan and coverage without reopening',async()=>{
 const h=harness();try{h.tasks=[{lastRun:{state:'running'}}];await h.mount();h.tasks=[{lastRun:{state:'finished'}}];h.ready={blocked:null,blocker:null,model:h.value.plan.model};await h.poll();assert.equal(h.value.plan.blocked,null);assert.equal(h.calls.filter(c=>c==='plan:one').length,2);}finally{h.unmount();}
});
test('a failed readiness read stays disabled and recovers on the next poll',async()=>{
 const h=harness();try{await h.mount();h.hold=Promise.reject(Error('unavailable'));await h.poll();assert.match(h.value.plan.blocked,/could not check/);h.hold=null;h.ready={blocked:null,blocker:null,model:h.value.plan.model};await h.poll();assert.equal(h.value.plan.blocked,null);}finally{h.unmount();}
});

test('an unknown worker status starts nothing: no queue, no pause, until a fresh read confirms the job',async()=>{
 const h=harness();try{
  h.ready={blocked:'Read scanned text in another vault is running.',blocker:{operation:'task',vaultId:'two',taskName:'Read scanned text',state:'processing',phase:'task',completed:18,queued:120},queueable:true,model:{name:'Search',status:'ready',sizeBytes:1,downloadBytes:0}};
  await h.mount();assert.equal(h.value.mayStart,true);
  h.hold=Promise.reject(Error('unavailable'));await h.poll();
  assert.match(h.value.planError,/could not check/);assert.equal(h.value.plan.blocker,null);assert.equal(h.value.plan.queueable,false);assert.equal(h.value.mayStart,false);
  await h.value.makeSearchable();await h.value.pauseBlocking();await h.settle();
  assert.equal(h.calls.some(c=>c.startsWith('make:')||c.startsWith('pauseBlocking:')),false,'nothing was asked of main while the worker was unknown');
  h.hold=null;await h.poll();assert.equal(h.value.mayStart,true);
  await h.value.pauseBlocking();await h.settle();await h.value.makeSearchable();await h.settle();
  assert.ok(h.calls.includes('pauseBlocking:one')&&h.calls.includes('make:one'),'a confirmed blocker can be paused or queued behind');
  h.ready={blocked:'Recording search cannot run on this Mac yet: its parts are missing.',blocker:null,queueable:false,model:{name:'Search',status:'ready',sizeBytes:1,downloadBytes:0}};
  h.calls.length=0;await h.poll();await h.value.makeSearchable();await h.value.pauseBlocking();await h.settle();
  assert.equal(h.calls.some(c=>c.startsWith('make:')||c.startsWith('pauseBlocking:')),false,'a missing requirement is not queued, and no job means no pause');
 }finally{h.unmount();}
});
