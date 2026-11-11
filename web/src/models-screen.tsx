// Process and triage reuses vault task authority and record proposal operations.
import type { ReactNode } from 'react';
import { AppWindow } from './app-window';
import type { FolderShell } from './folder-screen';
import type { VaultSession } from './vault-session';
import { PlaceSwitch, Switcher } from './vault-frame';
import type { ModelWork } from './models-session';
import { timeWords } from './tasks-api';
import { TaskView } from './process-task-view';
import { CompareView } from './process-compare';
import { FailuresView, surfaceOf, Worklist, WORKLIST, type ProcessCalls, type ProcessView } from './process-worklist';
import { BlockerView } from './process-blocker';
import { TriageView, type Original } from './process-triage-queue';
import type { Command } from './session-types';
import './folder-screen.css';
import './vault-screens.css';
import './models-screens.css';
import './process-triage.css';

export function ModelsScreen({session,shell,work,view,onView,itemsLine,onVaults,onNew,onSwitch,onFiles,onProcessing,onExplore,onSelected,selectedCount,status,original,onCommands,onOpenProcess,onScope}: {
  session: VaultSession; shell: FolderShell; work: ModelWork; itemsLine: string|null;
  /** Where this place is: the worklist or one of its views (`ProcessView`). The app holds it, so other places can open a view. */
  view: ProcessView; onView: (view: ProcessView) => void;
  onVaults:()=>void; onNew:()=>void; onSwitch:(id:string)=>void; onFiles:()=>void; onShelf?:(id?:string)=>void; onProcessing:()=>void; onExplore?:()=>void; onSelected?:()=>void; selectedCount?:number; status?:ReactNode;
  /** Open another vault on its Process place: where the job holding the worker is shown (`blocker`). */
  onOpenProcess?:(vaultId:string)=>void;
  /** Triage: the original behind a record path, and the view's own commands (Accept, Reject, Next) while it shows. */
  original?:(path:string)=>Original|null; onCommands?:(commands:Command[])=>void;
  /** Change scope of a task's selection: Choose files in the Files place (`scope`). */
  onScope?:(view:ProcessView)=>void;
}) {
  const vault = session.current!.view;
  const back = () => onView(WORKLIST);
  const surface = surfaceOf(view);
  const calls: ProcessCalls = {
    run: id => {const task = work.tasks.find(entry => entry.id === id); if(task) void work.run(task);},
    pause: id => void work.pause(id), stop: id => void work.stop(id), files: onFiles, processing: onProcessing,
  };
  return <AppWindow back={{label:'Your vaults',onBack:onVaults}} location={<><h1 ref={shell.heading} tabIndex={-1} className="fo-name vf-h1"><Switcher name={vault.name} session={session} onVaults={onVaults} onNew={onNew} onSwitch={onSwitch}/></h1><span className="fo-count">{itemsLine}</span></>} find={null} bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings} status={status ?? (work.busy ? 'Working…' : 'Process and triage')}>
    <div className="pt-stage"><div className="mx-fbar"><PlaceSwitch place="models" onFiles={onFiles} onModels={back} onExplore={onExplore}/><span className="mx-sp"/><label><input type="checkbox" checked={vault.localOnly} disabled={!!session.opening} onChange={()=>void session.setLocalOnly(!vault.localOnly)}/> Local only</label><button className="vs-btn" onClick={()=>void window.archiveDesktop?.openSettings?.('models')}>Models in Settings…</button></div>
    <div className="pt-body">
      {[work.error,work.readError,session.error].filter(Boolean).map(message=><p className="pt-say" role="alert" key={message}>{message}</p>)}{work.note && <p className="pt-say" role="status">{work.note}</p>}
      {surface === 'worklist' && <Worklist vault={vault.vaultId} work={work} go={onView} calls={calls} extra={<>
        {onSelected && !!selectedCount && <button className="vs-btn" onClick={onSelected}>Process {selectedCount} selected sources…</button>}
        <button className="vs-btn" disabled={!work.available} onClick={()=>onView({at:'task', taskId: work.view?.bound.topics, starter: work.view?.bound.topics ? undefined : 'topics'})}>Organise with category tags…</button>
      </>}/>}
      {surface === 'task' && <TaskView vault={vault.vaultId} vaultName={vault.name} work={work} view={view} go={onView} back={back} onScope={onScope}/>}
      {surface === 'compare' && <CompareView key={`${view.taskId ?? view.starter ?? ''}:${view.runId ?? ''}`} vault={vault.vaultId} vaultName={vault.name} work={work} view={view} go={onView} back={back} original={original}/>}
      {surface === 'blocker' && <BlockerView vault={vault.vaultId} vaultName={vault.name} work={work} go={onView} back={back} onOpenVault={onOpenProcess}/>}
      {surface === 'triage' && <TriageView vault={vault.vaultId} work={work} view={view} go={onView} back={back} original={original} onCommands={onCommands} onOrganise={onExplore}/>}
      {surface === 'failures' && <FailuresView key={view.runId} vault={vault.vaultId} work={work} view={view} back={back}/>}
      {surface === 'searchable' && <div className="pt-view"><section className="pt-panel" aria-label="Make searchable by meaning"><div className="pt-actions"><h2>Make searchable by meaning</h2><button onClick={back}>Back to worklist</button></div>{work.plan ? <><p>Scope: every supported item in all connected folders of this vault. {work.plan.coverage.total.embedded} of {work.plan.coverage.total.items} searchable.</p><p>{work.plan.model.name} · runs on this Mac. Nothing leaves it.</p><p>Time: {timeWords(work.plan.time)}.</p><p>{work.plan.model.status === 'ready' ? 'Model files are on this Mac.' : `Model download: ${(work.plan.model.downloadBytes/1e9).toFixed(1)} GB. Not ready yet.`}</p>{work.plan.blocked && <p role="alert">{work.plan.blocked}</p>}{work.plan.blocker && <button className="vs-btn" onClick={()=>onView({at:'blocker'})}>Show which job</button>}<button className="vs-btn" disabled={!!work.busy || !!work.plan.blocked || work.plan.model.status !== 'ready'} onClick={()=>void work.makeSearchable()}>Run on this vault</button></> : <p role="status">{work.planError || 'Reading the search plan…'}</p>}</section></div>}
    </div></div>
  </AppWindow>;
}
