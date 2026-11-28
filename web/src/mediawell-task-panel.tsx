import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { selectedTaskApi } from './mediawell-browse-api';
import { refOf } from './mediawell-browse-text';
import type { CollectionItem } from './mediawell-browse-state';
import type { SelectedTask, RegistrationOutcome } from './mediawell-browse-types';
import type { PlanView, JobProgress, Role } from '../../desktop/mediawell-runtime-setup.mjs';
import { taskOutcome } from '../../shared/mediawell-tasks.mjs';

/** Gallery changes never change this captured scope. Unmount revokes delivery only;
 * issued engine operations remain queryable and are never automatically replayed. */
export function useSelectedTask() {
  const [items,setItems]=useState<CollectionItem[]>([]), [task,setTask]=useState<SelectedTask|null>(null);
  const [shown,setShown]=useState(false), [busy,setBusy]=useState(false), [message,setMessage]=useState('');
  const [preparation,setPreparation]=useState<PlanView|null>(null), [job,setJob]=useState<JobProgress|null>(null), [ack,setAck]=useState<string[]>([]);
  const [needsReview,setNeedsReview]=useState(false);
  const uncertain=useRef(false);
  const [ambiguous,setAmbiguous]=useState(false), [preparationAmbiguous,setPreparationAmbiguous]=useState(false);
  const preparationUncertain=useRef(false);
  const pendingPreparation=useRef<{action:string;job?:string;before:string[]}|null>(null);
  const scope=useRef<CollectionItem[]>([]), ids=useRef<string[]>([]), current=useRef<SelectedTask|null>(null);
  const alive=useRef(false), epoch=useRef(0), lock=useRef(false);
  useLayoutEffect(()=>{alive.current=true;return()=>{alive.current=false;epoch.current++;};},[]);
  const adopt=(value:unknown, expected:string[], operation?:string)=>{
    const result=taskOutcome(value) as SelectedTask;
    if(JSON.stringify(result.catalogueIds)!==JSON.stringify(expected)||operation && result.operationId!==operation) throw new Error('The task response does not match the captured sources.');
    current.current=result;setTask(result);
  };
  async function run(work:(valid:()=>boolean)=>Promise<void>) {
    if(lock.current)return;
    lock.current=true;setBusy(true);setMessage('');const token=epoch.current;
    const valid=()=>alive.current&&token===epoch.current;
    try{await work(valid);}catch(error){if(valid())setMessage(error instanceof Error?error.message:'The task could not be checked.');}
    finally{if(valid()){lock.current=false;setBusy(false);}}
  }
  async function plan(canonical:string[]) {
    ids.current=[...canonical];
    await run(async valid=>{const value=await selectedTaskApi.plan(canonical);if(valid())adopt(value,canonical);});
  }
  async function open(selection:CollectionItem[]) {
    if(lock.current)return;
    // A live or ambiguous operation must be resolved before replacing its scope.
    if(uncertain.current || preparationUncertain.current || current.current && ['running','paused'].includes(current.current.state)){setShown(true);setMessage('Finish or cancel the captured task before choosing another selection.');return;}
    scope.current=selection.map(item=>({...item}));setItems(scope.current);setShown(true);current.current=null;setTask(null);setPreparation(null);setJob(null);setNeedsReview(false);ids.current=[];epoch.current++;
    if(!selection.length||selection.length>512||selection.some(item=>item.availability!=='available'||!['image','audio','video'].includes(item.kind))){setMessage('Choose 1 to 512 available images or recordings. Document processing and OCR are unavailable.');return;}
    if(selection.some(item=>!item.catalogueId)){setMessage('Review and explicitly confirm registration of these captured sources before a task can be planned.');return;}
    await plan([...new Set(selection.map(item=>item.catalogueId!))]);
  }
  async function registered(outcome:RegistrationOutcome|null) {
    if(!outcome || outcome.state!=='committed') {setMessage('Registration must be committed before processing can be reviewed.');return;}
    const canonical:string[]=[];
    for(const item of scope.current){
      if(item.catalogueId){canonical.push(item.catalogueId);continue;}
      const ref=refOf(item), match=outcome.mapping.find(row=>ref&&row.source.locationId===ref.locationId&&row.source.itemId===ref.itemId&&row.source.revision===ref.revision);
      if(!match){setMessage('The committed registration does not cover every captured source. Review the same sources again.');return;}
      canonical.push(match.catalogueId);
    }
    scope.current=scope.current.map((item,index)=>({...item,catalogueId:canonical[index]}));setItems(scope.current);
    await plan([...new Set(canonical)]);
  }
  async function action(action:'start'|'resume'|'pause'|'cancel'|'status') {
    const held=current.current;if(!held || (needsReview || uncertain.current || preparationUncertain.current) && action !== 'status')return;
    if(['start','resume'].includes(action) && !taskResourcesReady(held)) {setMessage('Processing requirements are not ready. Review model status or remote consent in Settings.');return;}
    await run(async valid=>{
      let value:SelectedTask;
      if(action !== 'status'){uncertain.current=true;setAmbiguous(true);}
      try{value=await selectedTaskApi.action(held.operationId,action);}
      catch(error){
        if(action==='status')throw error;
        // A lost response is resolved by the issued ID, never by a second start.
        value=await selectedTaskApi.action(held.operationId,'status');
        if(valid())setMessage('The requested step was not confirmed. The issued task was checked. Wait for current work to finish; review these same sources again if its requirements changed.');
      }
      if(valid()){adopt(value,held.catalogueIds,held.operationId);uncertain.current=false;setAmbiguous(false);}
    });
  }
  async function prepare(action:'inspect'|'begin'|'pause'|'resume'|'cancel'|'activate'|'state') {
    const bridge=window.archiveDesktop?.runtimeSetup, held=current.current;
    if(!bridge || !held || action==='inspect'&&!Object.keys(held.requirements).some(role=>held.destinations[role]?.provider==='local') || preparationUncertain.current && action!=='state' || action==='begin'&&!preparation || ['pause','resume','cancel','activate'].includes(action)&&!job)return;
    await run(async valid=>{
      let result;
      const recovering=preparationUncertain.current;
      const mutating=['begin','pause','resume','cancel','activate'].includes(action);
      if(mutating){
        const before=action==='begin'?await bridge.state():null;
        if(!valid())return;
        if(before && 'refused' in before)throw new Error(before.refused.message);
        pendingPreparation.current={action,job:action==='begin'?undefined:job?.job,before:before?.jobs.map(value=>value.job)??[]};
        preparationUncertain.current=true;setPreparationAmbiguous(true);
      }
      try {
      if(action==='inspect') result=await bridge.inspect(Object.keys(held.requirements) as Role[],held.operationId);
      else if(action==='begin' && preparation) result=await bridge.begin(preparation.plan,preparation.review,ack);
      else if(action==='state') result=await bridge.state();
      else if(job && ['pause','resume','cancel','activate'].includes(action)) result=await bridge[action as 'pause'|'resume'|'cancel'|'activate'](job.job);
      } catch(error){
        if(valid() && mutating)setMessage('Preparation reply was lost. Check linked preparation before any further action. No action has been replayed.');
        throw error;
      }
      if(!valid() || !result)return;
      if('refused' in result){preparationUncertain.current=false;setPreparationAmbiguous(false);throw new Error(result.refused.message);}
      if(action==='inspect'){setPreparation(result as PlanView);setAck([]);return;}
      if(action==='begin'){
        const next=result as JobProgress;
        if(next.selectedTask?.operationId!==held.operationId || JSON.stringify(next.selectedTask.catalogueIds)!==JSON.stringify(held.catalogueIds))throw new Error('Preparation did not match this captured task.');
        setJob(next);setPreparation(null);
      }
      if(action==='activate'){setNeedsReview(true);setMessage('Runtime activation finished. Review these same canonical sources and destination again before explicitly starting processing.');}
      const state=await bridge.state();
      if(!valid())return;
      if('refused' in state)throw new Error(state.refused.message);
      const matches=state.jobs.filter(value=>value.selectedTask?.operationId===held.operationId&&JSON.stringify(value.selectedTask.catalogueIds)===JSON.stringify(held.catalogueIds));
      const pending=pendingPreparation.current;
      const recovered=pending?.action==='begin'?matches.filter(value=>!pending.before.includes(value.job)):matches.filter(value=>value.job===(pending?.job??job?.job));
      const resolved=recovered.length===1;
      if(mutating || resolved){preparationUncertain.current=false;setPreparationAmbiguous(false);}
      if(action==='state' && recovering && resolved){setPreparation(null);setNeedsReview(true);setMessage('Linked preparation recovered. Review the same canonical sources before processing.');}
      setJob(previous=>{
        if(action==='state' && resolved)return recovered[0];
        if(previous)return state.jobs.find(value=>value.job===previous.job)??previous;
        const matches=state.jobs.filter(value=>value.selectedTask?.operationId===held.operationId&&JSON.stringify(value.selectedTask.catalogueIds)===JSON.stringify(held.catalogueIds));
        return recovered.length===1?recovered[0]:matches.length===1&&!preparationUncertain.current?matches[0]:null;
      });
    });
  }
  useEffect(()=>{if(task?.state!=='running')return;const timer=setInterval(()=>void action('status'),1500);return()=>clearInterval(timer);},[task?.operationId,task?.state]);
  return {items,task,shown,busy,message,uncertain:ambiguous,preparationUncertain:preparationAmbiguous,open,registered,action,preparation,job,ack,needsReview,prepare,toggleAck:(code:string)=>setAck(values=>values.includes(code)?values.filter(value=>value!==code):[...values,code]),close:()=>setShown(false),reopen:()=>setShown(true),
    captured:()=>scope.current.map(item=>({...item})),rereview:async()=>{if(preparationUncertain.current){await prepare('state');return;}if(uncertain.current){await action('status');return;}const previous=current.current?.operationId;await plan(ids.current);if(current.current?.operationId!==previous)setNeedsReview(false);}};
}

export function taskResourcesReady(task:SelectedTask) {
  return Object.entries(task.requirements).every(([role,r])=>task.destinations[role]?.provider==='worker' ? task.destinations[role]?.consent===true : task.destinations[role]?.provider==='local' && r.readiness.packages_ready && r.readiness.status==='ready');
}

/** A byte count as a person reads it; the exact count stays in Details. */
const sizeWords=(bytes:number)=>bytes>=1e9?`${(bytes/1e9).toFixed(1)} GB`:bytes>=1e6?`${(bytes/1e6).toFixed(1)} MB`:bytes>=1e3?`${Math.round(bytes/1e3)} kB`:`${bytes} bytes`;

export function SelectedTaskPanel({controller:c,onRegister,onResult}:{controller:ReturnType<typeof useSelectedTask>;onRegister:(items:CollectionItem[])=>void;onResult:(id:string)=>void}) {
  if(!c.shown)return null;
  const task=c.task;
  return <section className="mw-registration mw-selected-task" aria-label="Process captured sources">
    <div className="mw-selected-task-content"><h2>Process selected sources</h2>
    <p>{c.items.length} captured sources. Browsing elsewhere keeps this task fixed.</p>
    <ul>{c.items.map(item=><li key={item.id}><span className="mw-name" title={item.name}>{item.name}</span></li>)}</ul>
    <p>Index images and transcribe recordings with the existing engine. OCR and document processing are unavailable.</p>
    {c.message&&<p role="alert">{c.message}</p>}
    {c.preparationUncertain&&<p role="alert">Preparation outcome is unresolved. Check linked preparation; starting another preparation is disabled.</p>}
    {c.uncertain&&<p role="alert">Processing outcome is unresolved. Check captured task before retrying.</p>}
    {c.busy&&<p role="status">Checking this task…</p>}
    {!task&&c.items.some(item=>!item.catalogueId)&&<button disabled={c.busy||!c.items.length||c.items.length>512||c.items.some(item=>item.availability!=='available'||!['image','audio','video'].includes(item.kind))} onClick={()=>onRegister(c.captured())}>Review registration of captured sources</button>}
    {!task&&c.items.length>0&&c.items.every(item=>item.catalogueId)&&<button disabled={c.busy} onClick={()=>void c.rereview()}>Review captured canonical sources again</button>}
    {task&&<>
      <button disabled={c.busy} onClick={()=>void c.prepare('state')}>Check linked preparation</button>
      <button disabled={c.busy||c.preparationUncertain||task.state!=='reviewed'||!Object.keys(task.requirements).some(role=>task.destinations[role]?.provider==='local')} onClick={()=>void c.prepare('inspect')}>Review package preparation for this task</button>
      {c.preparation&&<div aria-label="Preparation review"><p>Package download: {sizeWords(c.preparation.packages.downloadBytes)}. Verified reuse: {sizeWords(c.preparation.packages.reusedBytes)}. Destination: {c.preparation.destination.label}.</p>
        <p>Memory qualification: {c.preparation.memory.qualification}. No inference suitability test is claimed.</p>
        <details className="mw-details"><summary>Details</summary>
        <p>Package download: {c.preparation.packages.downloadBytes.toLocaleString('en-GB')} bytes, exact. Verified reuse: {c.preparation.packages.reusedBytes.toLocaleString('en-GB')} bytes.</p>
        <p>Installed space: {c.preparation.packages.installedBytes.exact===null?'unknown':c.preparation.packages.installedBytes.exact+' bytes'}.</p>
        <p>Peak additional space: {c.preparation.totals?.peakAdditionalBytes.exact==null?'unknown':c.preparation.totals.peakAdditionalBytes.exact+' bytes'}. Package archive total: {c.preparation.packages.archiveBytes?.exact==null?'unknown':c.preparation.packages.archiveBytes.exact+' bytes'}.</p>
        <ul>{c.preparation.packages.components.map(value=><li key={value.name}>{value.name} {value.version} · {value.state} · {value.bytes} bytes</li>)}</ul>
        </details>
        {c.preparation.reasons.map(reason=><p key={reason.code}>{reason.detail}</p>)}
        {c.preparation.acknowledge.map(code=><label key={code}><input type="checkbox" checked={c.ack.includes(code)} onChange={()=>c.toggleAck(code)}/>I have reviewed: {code}</label>)}
        <button disabled={c.busy||c.preparationUncertain||!c.preparation.canBegin||c.preparation.acknowledge.some(code=>!c.ack.includes(code))} onClick={()=>void c.prepare('begin')}>Start reviewed preparation</button>
        <p>Preparation downloads packages only. Models require a separate explicit licence action. Processing will require an explicit reviewed start.</p>
      </div>}
      {c.job&&<div role="status"><p>Preparation {c.job.state}: {c.job.packages.verified} of {c.job.packages.total} packages verified. No processing result is claimed.</p>
        <button disabled={c.busy} onClick={()=>void c.prepare('state')}>Check preparation</button>
        <button disabled={c.busy||c.preparationUncertain} onClick={()=>void c.prepare('pause')}>Pause preparation</button>
        <button disabled={c.busy||c.preparationUncertain||!['paused','interrupted','failed'].includes(c.job.state)} onClick={()=>void c.prepare('resume')}>Resume preparation</button>
        <button disabled={c.busy||c.preparationUncertain} onClick={()=>void c.prepare('cancel')}>Cancel preparation and retain downloads</button>
        <button disabled={c.busy||c.preparationUncertain||c.job.state!=='verified'} onClick={()=>void c.prepare('activate')}>Activate prepared packages</button>
      </div>}
      <p role="status">Processing {task.state}. {task.outcome.completed??0} completed; {task.outcome.failures??0} failed. Attempt {task.attempts} of 3.</p>
      {!!task.outcome.failedIds?.length&&<div aria-label="Failed captured sources"><h3>Sources that failed</h3>
        <ul>{task.outcome.failedIds.map(id=><li key={id}>{[...new Set(c.items.filter(item=>item.catalogueId===id).map(item=>item.name))].join(', ')||'A captured source'}</li>)}</ul>
        <details className="mw-details"><summary>Details</summary><ul>{task.outcome.failedIds.map(id=><li key={id}>{id}</li>)}</ul></details>
        <p>Resume retries this captured task. Completed results are retained.</p>
      </div>}
      {Object.entries(task.requirements).map(([role,requirement])=><div key={role}><h3>{role}</h3>
        <p>Destination: {task.destinations[role]?.provider==='worker'?'Configured remote worker':task.destinations[role]?.provider==='local'?'This Mac':'unknown'}. Remote consent: {task.destinations[role]?.consent?'granted':'not granted'}.</p>
        {task.destinations[role]?.provider==='worker'?<p>Remote readiness: {requirement.readiness.status}. Compatibility and readiness are checked before processing. No local packages or model weights are prepared for this role.</p>:<>
        <p>Packages: {requirement.packages.join(', ')} · {requirement.readiness.packages_ready===true?'installed and available':requirement.readiness.packages_ready===false?'required packages absent or unavailable':'unknown'}. Model weights: {requirement.readiness.status}. Package readiness does not establish model readiness.</p>
        <details className="mw-details"><summary>Details</summary>
        <p>Model: {requirement.model.repo}, revision {requirement.model.revision}.</p>
        <p>Estimated model catalogue size: {requirement.model.size_bytes.toLocaleString('en-GB')} bytes. Actual download, installed space, peak space and memory requirement: unknown.</p>
        </details>
        </>}
      </div>)}
      <p>Linked accompanying text is not automatically embedded. OCR, document extraction and extracted-text search are unavailable here.</p>
      <button onClick={()=>void window.archiveDesktop?.openSettings?.('inference')}>Open inference settings</button>
      <p>Results remain in the current MultiWell library under these canonical source identities. Model downloads require a separate explicit licence action in Models → Manage models on this Mac in the menu bar. No local hardware suitability test is claimed.</p>
      <button disabled={c.busy} onClick={()=>void c.action('status')}>Check captured task</button>
      {task.state==='reviewed'&&<button disabled={c.busy||c.uncertain||c.preparationUncertain||c.needsReview||!taskResourcesReady(task)||!!c.job&&!['active','cancelled','failed'].includes(c.job.state)} onClick={()=>void c.action('start')}>Start reviewed processing</button>}
      {task.state==='running'&&<button disabled={c.busy||c.uncertain||c.preparationUncertain||c.needsReview} onClick={()=>void c.action('pause')}>Pause processing</button>}
      {['paused','failed'].includes(task.state)&&<button disabled={c.busy||c.uncertain||c.preparationUncertain||c.needsReview||!taskResourcesReady(task)||task.attempts>=3} onClick={()=>void c.action('resume')}>Resume captured processing</button>}
      {!['complete','cancelled'].includes(task.state)&&<button disabled={c.busy||c.uncertain||c.preparationUncertain||c.needsReview} onClick={()=>void c.action('cancel')}>Cancel processing</button>}
      <button disabled={c.busy||task.state==='running'} onClick={()=>void c.rereview()}>Review same canonical sources again</button>
      {task.outcome.completedIds?.map(id=><button key={id} onClick={()=>onResult(id)}>Open result for {c.items.find(item=>item.catalogueId===id)?.name??id}</button>)}
    </>}
    </div><button onClick={c.close}>Close task</button>
  </section>;
}
