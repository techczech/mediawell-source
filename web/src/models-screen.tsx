// Process and triage reuses vault task authority and record proposal operations.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AppWindow } from './app-window';
import type { FolderShell } from './folder-screen';
import type { VaultSession } from './vault-session';
import { PlaceSwitch, Switcher } from './vault-frame';
import type { ModelWork } from './models-session';
import { taskBridge, starterCount, timeWords, type Starter, type TaskRow, type TaskSpec, type ReviewItem, type ReviewPage, type ReviewOffset, type TaskBridge } from './tasks-api';
import './folder-screen.css';
import './vault-screens.css';
import './models-screens.css';
import './process-triage.css';

type Choice = {task?: TaskRow; spec: TaskSpec};
const specOf = (task: TaskRow): TaskSpec => ({name:task.name,instruction:task.instruction,model:{...task.model},output:{...task.output} as TaskSpec['output'],scope:structuredClone(task.scope),review:task.review,schedule:task.schedule});
const newSpec = (): TaskSpec => ({name: 'New task', instruction: '', model: {source: 'multiwell', id: 'generation'}, output: {kind: 'description'}, scope: {type: 'vault'}, review: true, schedule: 'manual'});

function Proposal({item, proposal, busy, decide}: {item: ReviewItem; proposal: ReviewItem['proposals'][number]; busy: boolean; decide: (action: 'accept'|'edit'|'reject', text?: string) => void}) {
  const [text, setText] = useState(proposal.edited_text ?? proposal.text);
  const accepted = item.entries[proposal.field]?.active;
  return <article className="pt-proposal">
    <h3>{item.path}</h3>
    <div className="pt-compare">
      <section><b>In the record</b><small>{accepted ? `${accepted.model}${accepted.provider ? ` · ${accepted.provider}` : ' · local'}` : 'No accepted description for this field'}</small><p>{accepted?.text ?? 'Nothing accepted yet.'}</p></section>
      <section><b>Candidate · {proposal.field}</b><small>{proposal.model} · {proposal.provider ?? 'local'} · {proposal.generated_at}<br/>Instruction version: {proposal.instruction_version}</small><textarea aria-label={`Edit candidate for ${item.path}`} value={text} onChange={e => setText(e.target.value)} maxLength={32000}/></section>
    </div>
    <div className="pt-actions"><button disabled={busy || text !== (proposal.edited_text ?? proposal.text)} onClick={() => decide('accept')}>Accept into record</button><button disabled={busy || !text.trim() || text === (proposal.edited_text ?? proposal.text)} onClick={() => decide('edit', text)}>Save edit for review</button><button disabled={busy} onClick={() => decide('reject')}>Reject</button></div>
  </article>;
}

function TaskPanel({vault, choice, work, close}: {vault: string; choice: Choice; work: ModelWork; close: () => void}) {
  const bridge = taskBridge()!;
  const [spec, setSpec] = useState(choice.spec), [saved, setSaved] = useState(choice.task);
  const [savedSpec,setSavedSpec] = useState<TaskSpec|undefined>(choice.task ? choice.spec : undefined);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [page, setPage] = useState<ReviewPage|null>(null), [offset, setOffset] = useState<ReviewOffset>(0);
  const [previous, setPrevious] = useState<ReviewOffset[]>([]);
  const [sample, setSample] = useState<Awaited<ReturnType<TaskBridge['sampleResults']>>|null>(null);
  const [sampleId, setSampleId] = useState<string|null>(null), [alternative, setAlternative] = useState('');
  const alive = useRef(true), locked = useRef(false);
  useEffect(() => {alive.current = true;return () => {alive.current = false;};}, []);
  const act = async (fn: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError('');
    try {await fn();} catch (e) {if(alive.current) setError(e instanceof Error ? e.message : 'The task could not be changed.');}
    finally {locked.current = false; if(alive.current) {setBusy(false); void work.reload();}}
  };
  const read = async (at: ReviewOffset = offset) => {if(saved && bridge.reviewItems) {const value = await bridge.reviewItems(vault, saved.id, at); if(alive.current) setPage(value);}};
  const refresh = async () => {setPrevious([]); if(offset !== 0) {setOffset(0);setPage(null);} else await read(0);};
  useEffect(() => {void act(() => read());}, [saved?.id, offset]);
  useEffect(() => {
    if(!sampleId || sample?.runId === sampleId && ['finished','stopped','refused'].includes(sample.state)) return;
    let current = true;
    const load = async () => {try {const value = await bridge.sampleResults(vault, sampleId); if(current) setSample(value);} catch(e) {if(current) setError(String(e));}};
    void load(); const timer = setInterval(() => void load(), 3000);
    return () => {current = false; clearInterval(timer);};
  }, [sampleId, vault, sample?.state]);
  const dirty = !saved || JSON.stringify(spec) !== JSON.stringify(savedSpec);
  const scopeKinds = spec.scope.type === 'kind' ? (spec.scope as {kinds:string[]}).kinds : spec.scope.type === 'vault' ? Object.keys(work.cover.kinds) : null;
  const scopeCount = scopeKinds ? scopeKinds.reduce((sum,kind)=>sum+(work.cover.kinds[kind as keyof typeof work.cover.kinds]?.items ?? 0),0) : null;
  const persist = async () => {
    const value = saved ? dirty ? await bridge.edit(vault, saved.id, spec) : saved : await bridge.create(vault, spec);
    if(alive.current) {setSaved(value);setSavedSpec(spec);} return value;
  };
  const candidates = alternative.trim() ? [{model: spec.model, instruction: spec.instruction}, {model: spec.model, instruction: alternative}] : undefined;
  return <aside className="pt-panel" aria-label="Configure and review task">
    <div className="pt-actions"><h2>{spec.name}</h2><button onClick={close}>Close</button></div>
    <label>Name<input value={spec.name} onChange={e => setSpec({...spec,name:e.target.value})}/></label>
    <label>Instructions<textarea value={spec.instruction} onChange={e => setSpec({...spec,instruction:e.target.value})}/></label>
    <label>Works on<select value={spec.scope.type === 'kind' ? String((spec.scope as {kinds:string[]}).kinds[0]) : spec.scope.type === 'vault' ? 'vault' : 'captured'} onChange={e => setSpec({...spec,scope:e.target.value === 'vault' ? {type:'vault'} : {type:'kind', kinds:[e.target.value as never]}})}><option value="vault">Every item in this vault</option>{!['vault','kind'].includes(spec.scope.type) && <option value="captured" disabled>Saved {spec.scope.type} scope</option>}{[['image','Pictures'],['pdf','PDFs'],['text','Text files'],['document','Documents'],['audio','Audio'],['video','Video']].map(([id,name]) => <option key={id} value={id}>{name}</option>)}</select></label>
    <label>Model<select value={`${spec.model.source}:${spec.model.id}`} onChange={e => {const [source,...id] = e.target.value.split(':');setSpec({...spec,model:{source,id:id.join(':')}});}}><option value="multiwell:generation">Qwen2.5-VL 3B · this Mac</option>{work.offered.filter(m => !(m.source === 'multiwell' && ['generation','embedding','transcription'].includes(m.id))).map(m => <option key={`${m.source}:${m.id}`} value={`${m.source}:${m.id}`}>{m.name} · {m.runs === 'this-mac' ? 'this Mac' : m.provider ?? m.runs}{m.issue ? ` · ${m.issue}` : ''}</option>)}</select></label>
    {!saved && <label>Produces<select value={spec.output.kind} onChange={e => setSpec({...spec,output:{kind:e.target.value as 'description'|'tags'}})}><option value="description">Description</option><option value="tags">Category tags</option></select></label>}
    <p>{work.loaded && scopeCount !== null ? `${scopeCount} items in scope. ` : 'Scope count not available. '}{spec.scope.type === 'vault' ? 'Scope: this vault, all connected folders.' : `Scope: ${JSON.stringify(spec.scope)} in this vault.`} Time has not been measured. Missing packages or models can refuse the run. External runs still require the native transfer confirmation.</p>
    <label><input type="checkbox" checked={spec.review} onChange={e => setSpec({...spec,review:e.target.checked})}/> Review results before they enter the record</label>
    <label>Alternative instructions for side-by-side sample<textarea value={alternative} onChange={e => setAlternative(e.target.value)} placeholder="Optional: compare a second instruction using the same model"/></label>
    <div className="pt-actions"><button disabled={busy || !spec.instruction.trim() || !spec.name.trim()} onClick={() => void act(async () => {await persist();})}>Save task</button><button disabled={busy || !spec.instruction.trim()} onClick={() => void act(async () => {const task = await persist(); if(!alive.current)return; setSample(null); const run = await bridge.sample(vault,task.id,candidates); if(alive.current && run.runId) setSampleId(run.runId);})}>Try sample</button><button disabled={busy || !spec.instruction.trim()} onClick={() => void act(async () => {const task = await persist(); if(!alive.current)return; await work.run(task);})}>Run on scope</button></div>
    {dirty && <small>Saving or running uses the configuration shown above. Saving alone runs nothing.</small>}
    {error && <p role="alert">{error}</p>}
    {sample && <section><h3>Sample comparison · {sample.state}</h3><p>Samples stay outside the record. {sample.done} complete, {sample.failed} failed.</p>{[...new Set(sample.items.map(i => i.path))].map(path => <article key={path}><b>{path}</b><div className="pt-compare">{sample.candidates.map((candidate,column) => {const item = sample.items.find(i => i.path === path && i.candidate === column);return <section key={column}><b>{candidate.model.source} · {candidate.model.id}</b><small>{candidate.instruction}</small><p>{item?.result?.text ?? item?.reason ?? item?.state ?? 'Waiting'}</p></section>;})}</div></article>)}{!['finished','stopped','refused'].includes(sample.state) && <button onClick={() => void act(async () => {await bridge.stop(vault,sample.runId);})}>Stop sample</button>}</section>}
    <section aria-label="Review candidates"><div className="pt-actions"><h3>Review candidates</h3><button disabled={busy || !saved} onClick={() => void act(refresh)}>Refresh</button></div>
      {!bridge.reviewItems && <p>Record review is unavailable in this engine.</p>}
      {page?.unreadable ? <p role="alert">{page.unreadable} records could not be read.</p> : null}
      {page?.items.length === 0 && !page.blocked?.length && page.nextOffset == null && <p>No pending candidates for this task.</p>}
      {page?.blocked?.map(item => <article key={`${item.path}:${item.proposalId}`}><b>{item.path}</b><p role="alert">{item.reason}</p><button disabled={busy} onClick={() => void act(async () => {if(!bridge.decideProposal) throw new Error('Record decisions are unavailable.');await bridge.decideProposal(vault,saved!.id,item.path,item.proposalId,'reject',item.revision);await refresh();})}>Reject without accepting</button></article>)}
      {page?.items.map(item => item.proposals.map(proposal => <Proposal key={`${item.path}:${proposal.id}:${proposal.edited_text ?? ''}`} item={item} proposal={proposal} busy={busy} decide={(action,text) => void act(async () => {if(!bridge.decideProposal) throw new Error('Record decisions are unavailable.');await bridge.decideProposal(vault,saved!.id,item.path,proposal.id,action,item.revision,text);await refresh();})}/>))}
      <div className="pt-actions">{previous.length > 0 && <button disabled={busy} onClick={() => {setPage(null);setOffset(previous[previous.length-1]);setPrevious(previous.slice(0,-1));}}>Previous</button>}{page?.nextOffset != null && <button disabled={busy} onClick={() => {setPage(null);setPrevious([...previous,offset]);setOffset(page.nextOffset!);}}>Next</button>}</div>
    </section>
  </aside>;
}

export function ModelsScreen({session,shell,work,itemsLine,onVaults,onNew,onSwitch,onFiles,onShelf,onProcessing,onExplore,onSelected,selectedCount,status}: {
  session: VaultSession; shell: FolderShell; work: ModelWork; itemsLine: string|null;
  onVaults:()=>void; onNew:()=>void; onSwitch:(id:string)=>void; onFiles:()=>void; onShelf:(id?:string)=>void; onProcessing:()=>void; onExplore?:()=>void; onSelected?:()=>void; selectedCount?:number; status?:ReactNode;
}) {
  const vault = session.current!.view;
  const [choice,setChoice] = useState<Choice|null>(null), [search,setSearch] = useState(false);
  const starterTasks = new Map<string, TaskRow>();
  const starterTaskIds = new Set<string>();
  for (const starter of work.starters.filter(s => s.id !== 'faces')) {
    const task = work.tasks.find(t => t.name === starter.name && !starterTaskIds.has(t.id));
    if (task) {starterTasks.set(starter.id, task); starterTaskIds.add(task.id);}
  }
  const select = (starter: Starter) => {if(starter.viaProcessing) {onProcessing();return;} if(!starter.spec)return;const task=starterTasks.get(starter.id);setChoice(task ? {task,spec: specOf(task)} : {spec:structuredClone(starter.spec)});setSearch(false);};
  const row = (name:string,model:string,scope:string,detail:string,open:()=>void,identity=name) => <button type="button" className="pt-row" disabled={!work.available || !work.loaded} key={identity} onClick={open}><span><b>{name}</b><small>{model}</small></span><span>{scope}</span><span>{detail}</span><span>Configure / review</span></button>;
  return <AppWindow back={{label:'Your vaults',onBack:onVaults}} location={<><h1 ref={shell.heading} tabIndex={-1} className="fo-name vf-h1"><Switcher name={vault.name} session={session} onVaults={onVaults} onNew={onNew} onSwitch={onSwitch}/></h1><span className="fo-count">{itemsLine}</span></>} find={null} bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings} status={status ?? (work.busy ? 'Working…' : 'Process and triage')}>
    <div className="pt-stage"><div className="mx-fbar"><PlaceSwitch place="models" onFiles={onFiles} onModels={()=>{}} onExplore={onExplore}/><span className="mx-sp"/><label><input type="checkbox" checked={vault.localOnly} disabled={!!session.opening} onChange={()=>void session.setLocalOnly(!vault.localOnly)}/> Local only</label><button className="vs-btn" onClick={()=>void window.archiveDesktop?.openSettings?.('models')}>Models in Settings…</button></div>
    <div className="pt-body"><main className="pt-list"><h2>Process and triage</h2>
      {[work.error,work.readError,session.error].filter(Boolean).map(message=><p role="alert" key={message}>{message}</p>)}{work.note && <p role="status">{work.note}</p>}
      {!work.available && <p role="alert">Task work is unavailable in this window.</p>}
      {!work.loaded && <p role="status">Reading this vault's task coverage…</p>}
      {work.starters.filter(s=>['transcribe','describe','scans'].includes(s.id)).map(starter=> {const task=starterTasks.get(starter.id);const line=work.view?.lines.find(l=>l.task.id===task?.id);return row(line?.task.name ?? starter.name,line?.modelName ?? starter.model,line?.works ?? (work.loaded?starterCount(starter,work.cover):'Counting scope…'),line ? `${line.last}${line.waitingCount ? ` ${line.waitingCount} awaiting review` : ''}` : 'Not run yet',()=>select(starter),`starter:${starter.id}`);})}
      {row('Make searchable by meaning',work.plan?.model.name ?? 'EmbeddingGemma 2',work.plan ? `${work.plan.coverage.total.embedded} of ${work.plan.coverage.total.items} searchable` : 'Coverage unknown',work.plan?.blocked ?? 'Configure before running',()=>{setSearch(true);setChoice(null);})}
      {work.view?.lines.filter(line=>!starterTaskIds.has(line.task.id)).map(line=>row(line.task.name,line.modelName,line.works,`${line.last} ${line.waitingCount ? `${line.waitingCount} awaiting review` : ''}`,()=>{setSearch(false);setChoice({task:line.task,spec:specOf(line.task)});},`task:${line.task.id}`))}
      <div className="pt-actions">{onSelected && !!selectedCount && <button className="vs-btn" onClick={onSelected}>Process {selectedCount} selected sources…</button>}<button className="vs-btn" disabled={!work.available} onClick={()=>{setSearch(false);setChoice({spec:newSpec()});}}>New task…</button>{work.starters.filter(s=>s.id==='topics').map(s=><button className="vs-btn" key={s.id} onClick={()=>select(s)}>Organise with category tags…</button>)}</div>
      {work.view?.lines.filter(line=>line.state==='running'||line.state==='paused').map(line=><div className="pt-actions" key={line.task.id}><b>{line.task.name}: {line.progress ? `${line.progress.done} of ${line.progress.of}` : 'Paused'}</b><button disabled={!!work.busy} onClick={()=>void (line.state==='running'?work.pause(line.task.lastRun!.runId):work.run(line.task))}>{line.state==='running'?'Pause':'Resume'}</button><button disabled={!!work.busy} onClick={()=>void work.stop(line.task.lastRun!.runId)}>Stop</button></div>)}
    </main>
    {choice && <TaskPanel key={choice.task?.id ?? choice.spec.name} vault={vault.vaultId} choice={choice} work={work} close={()=>setChoice(null)}/>}
    {search && <aside className="pt-panel"><div className="pt-actions"><h2>Make searchable by meaning</h2><button onClick={()=>setSearch(false)}>Close</button></div>{work.plan ? <><p>Scope: every supported item in all connected folders of this vault. {work.plan.coverage.total.embedded} of {work.plan.coverage.total.items} searchable.</p><p>{work.plan.model.name} · runs on this Mac. Nothing leaves it.</p><p>Time: {timeWords(work.plan.time)}.</p><p>{work.plan.model.status === 'ready' ? 'Model files are on this Mac.' : `Model download: ${(work.plan.model.downloadBytes/1e9).toFixed(1)} GB. Not ready yet.`}</p>{work.plan.blocked && <p role="alert">{work.plan.blocked}</p>}<button className="vs-btn" disabled={!!work.busy || !!work.plan.blocked || work.plan.model.status !== 'ready'} onClick={()=>void work.makeSearchable()}>Run on this vault</button></> : <p role="status">{work.planError || 'Reading the search plan…'}</p>}</aside>}
    </div></div>
  </AppWindow>;
}
