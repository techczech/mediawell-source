import { useEffect, useRef, useState } from 'react';
import { api, type Passage } from './session-types';
export type ResearchOperation = 'ask' | 'summarise-source' | 'summarise-selected';
export type ResearchInput = {operation:ResearchOperation;question?:string;instructions?:string;source_ids:string[];agent:string;mode?:'text'|'frame'|'combined';media_kind?:'audio'|'video'|'image'|null;dimensions?:number;include_frames?:boolean};
export type ResearchEvidence = {id:string;source_id:string;passage_id:string;title:string;media_kind:string;start:number|null;end:number|null};
export type ResearchResult = {id:string;state:string;created:number;updated:number;request:ResearchInput;message:string;abstention?:string|null;claims:{text:string;evidence_ids:string[];confidence:string;uncertainty:string}[];evidence:ResearchEvidence[];coverage:{eligible_chunks:number;judged_chunks:number;indexed?:number;pending?:number;failed?:number;missing?:number;unsupported?:number;filtered?:number;exclusions?:{source_id:string;reason:string}[];omissions:{source_id:string;reason:string}[];limitation?:string};provenance:{prompt_version?:string;inference?:{provider:string;destination:string;model:Record<string,string>}}};
type History = Pick<ResearchResult,'id'|'state'|'created'|'updated'|'request'|'coverage'>;
const running=(result:ResearchResult|null)=>!!result&&['queued','running'].includes(result.state);
export const researchApi = {
  start:(input:ResearchInput)=>api<ResearchResult>('research/operations',input),
  result:(id:string)=>api<ResearchResult>('research/results/'+encodeURIComponent(id)),
  progress:(id:string)=>api<Pick<ResearchResult,'id'|'state'|'coverage'|'message'|'updated'>>('research/results/'+encodeURIComponent(id)+'/progress'),
  list:()=>api<History[]>('research/results'),
  control:(id:string,action:'cancel'|'resume')=>api<ResearchResult>('research/results/'+encodeURIComponent(id)+'/control',{action,agent:'human'}),
  evidence:(id:string,eid:string)=>api<{current:boolean;passage:Passage|null;message:string}>('research/results/'+encodeURIComponent(id)+'/evidence/'+encodeURIComponent(eid)),
};
export function useResearch(enabled:boolean) {
  const [result,setResult]=useState<ResearchResult|null>(null),[history,setHistory]=useState<History[]>([]);
  const [pending,setPending]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState('');
  const active=useRef(0),mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;active.current++;}},[]);
  const refresh=async()=>{if(enabled){const rows=await researchApi.list();if(mounted.current)setHistory(rows);return rows;}return [];};
  useEffect(()=>{if(!enabled)return;void refresh().then(rows=>{if(rows[0]&&!active.current)void inspect(rows[0].id);}).catch(()=>setError('Saved research could not be loaded. Refresh research after the engine is ready.'));},[enabled]);
  useEffect(()=>{
    if(!running(result))return;
    const token=active.current;let disposed=false;let timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{try{
      const progress=await researchApi.progress(result!.id);
      const next=['queued','running'].includes(progress.state)?null:await researchApi.result(result!.id);
      if(!disposed&&mounted.current&&token===active.current){
        setResult(current=>next||(current?{...current,...progress}:current));setError('');if(next)void refresh();
      }
    }catch{if(!disposed)setError('Research status is unavailable. This result will refresh when the engine reconnects.');}
    finally{if(!disposed)timer=setTimeout(poll,750);}};
    void poll();return()=>{disposed=true;clearTimeout(timer);};
  },[result?.id,result?.state]);
  async function inspect(id:string) {const token=id===result?.id?active.current:++active.current;setPending(true);setError('');setSaved('');try{const value=await researchApi.result(id);if(mounted.current&&token===active.current)setResult(value);}catch(e){setError((e as Error).message);}finally{if(token===active.current)setPending(false);}}
  async function start(input:ResearchInput) {if(pending||running(result))return;const token=++active.current;setPending(true);setError('');setSaved('');try{const value=await researchApi.start(input);if(mounted.current&&token===active.current)setResult(value);void refresh();}catch(e){setError((e as Error).message);}finally{if(token===active.current)setPending(false);}}
  async function control(action:'cancel'|'resume') {if(!result||pending)return;setPending(true);setError('');try{await researchApi.control(result.id,action);setSaved(action==='cancel'?'Cancellation requested. The current model call finishes before research stops.':'Research resumed.');setResult(await researchApi.result(result.id));}catch(e){setError((e as Error).message);}finally{setPending(false);}}
  async function save() {if(!result||pending)return;setPending(true);setSaved('');try{const value=await window.archiveDesktop!.saveResearch!(result.id);setSaved(value.saved?'Research saved as Markdown.':'Save cancelled.');}catch{setError('Research could not be saved. Choose a new Markdown filename in a real folder.');}finally{setPending(false);}}
  async function openEvidence(id:string,choose:(p:Passage)=>void){if(!result)return;try{const value=await researchApi.evidence(result.id,id);if(value.current&&value.passage)choose(value.passage);else setError(value.message);}catch(e){setError((e as Error).message);}}
  return {enabled,result,history,pending,error,saved,busy:pending||running(result),start,inspect,control,save,openEvidence,refresh};
}
export function ResearchPanel({research,choose}:{research:ReturnType<typeof useResearch>;choose:(p:Passage)=>void}) {
  if(!research.enabled)return null;
  const r=research.result;
  return <section className="research-panel" aria-label="Saved research">
    <label>Saved research <select aria-label="Saved research" value={r?.id||''} disabled={research.busy} onChange={e=>{if(e.target.value)void research.inspect(e.target.value);}}><option value="">Choose a result</option>{research.history.map(h=><option key={h.id} value={h.id}>{h.request.operation==='ask'?'Answer':h.request.operation==='summarise-source'?'Source summary':'Selected summary'} · {new Date(h.created*1000).toLocaleString()} · {h.state}</option>)}</select></label>
    {research.error&&<p role="alert" className="error-message">{research.error}</p>}
    {r&&<article className="answer-card research-card" aria-busy={research.busy}>
      <h2>{r.request.operation==='ask'?'Retrieved-source answer':r.request.operation==='summarise-source'?'Whole-source summary':'Selected-library summary'}</h2>
      <p role="status">{r.state} · {r.coverage.judged_chunks} of {r.coverage.eligible_chunks} eligible spans read. {r.message}</p>
      <p>{r.request.question || (r.request.operation === 'ask' ? '' : 'Summary of the declared source scope')}</p>
      {r.request.instructions && <p className="small muted">Instructions: {r.request.instructions}</p>}
      <p className="small muted">Scope: {r.request.source_ids.length?r.request.source_ids.map(id=>r.evidence.find(e=>e.source_id===id)?.title||'Unavailable source').join(', '):'Ranked evidence across the library'}. {r.coverage.limitation}</p>
      <p className="small muted">{r.coverage.indexed||0} indexed · {r.coverage.pending||0} pending · {r.coverage.failed||0} failed · {r.coverage.missing||0} missing · {r.coverage.unsupported||0} unsupported · {r.coverage.filtered||0} excluded by the selected filter.</p>
      {r.coverage.omissions.length>0&&<details><summary>{r.coverage.omissions.length} omissions</summary><ul>{r.coverage.omissions.map((o,i)=><li key={i}>{r.evidence.find(e=>e.source_id===o.source_id)?.title||'Requested source'}: {o.reason.replaceAll('-',' ')}</li>)}</ul></details>}
      {!!r.coverage.exclusions?.length && <details><summary>{r.coverage.exclusions.length} explicit exclusions</summary><ul>{r.coverage.exclusions.map((o,i)=><li key={i}>{o.reason.replaceAll('-',' ')}</li>)}</ul></details>}
      {r.claims.map((c,i)=><div className="research-claim" key={i}><p>{c.text} {c.evidence_ids.map((id,n)=><button key={id} className="citation" aria-label={'Open cited evidence '+(n+1)} onClick={()=>void research.openEvidence(id,choose)}>[{n+1}]</button>)}</p><p className="small muted">Confidence: {c.confidence}. {c.uncertainty}</p></div>)}
      {r.abstention&&<p>{r.abstention}</p>}
      <p className="answer-note">Generated interpretation. Meaning and support are provisional model judgements; check the sources. {r.provenance.inference&&<>Generated by {r.provenance.inference.provider} at {r.provenance.inference.destination==='this-mac'?'this Mac':r.provenance.inference.destination} · {Object.values(r.provenance.inference.model).join(' · ')}.</>}</p>
      <div className="source-actions">{running(r)&&<button onClick={()=>void research.control('cancel')} disabled={research.pending}>Cancel research</button>}{['interrupted','cancelled','partial'].includes(r.state)&&<button onClick={()=>void research.control('resume')} disabled={research.pending}>Resume research</button>}<button disabled={research.busy} onClick={()=>void research.inspect(r.id)}>Refresh research</button><button disabled={research.busy} onClick={()=>void research.save()}>Save research as Markdown</button></div>
      {research.saved&&<p role="status">{research.saved}</p>}
    </article>}
  </section>;
}
