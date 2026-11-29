// Process and triage reuses vault task authority and record proposal operations.
import type { ReactNode } from 'react';
import { AppWindow } from './app-window';
import type { FolderShell } from './folder-screen';
import type { VaultSession } from './vault-session';
import { PlaceSwitch, Switcher } from './vault-frame';
import type { ModelWork } from './models-session';
import { TaskView } from './process-task-view';
import type { SamplePicture } from './recognition-sample';
import { CompareView } from './process-compare';
import { surfaceOf, Worklist, WORKLIST, type ProcessCalls, type ProcessView } from './process-worklist';
import { FailuresView, type RetryAsk } from './process-failures';
import { BlockerView } from './process-blocker';
import { RecoveryView, RunningView, type ChangedFilesAsk } from './process-running';
import { SearchableView } from './process-searchable';
import { TriageView, type Original } from './process-triage-queue';
import { CompleteView, LastWorkLine, useReceipts, useReturnLanding } from './process-receipt';
import type { Command } from './session-types';
import type { Organisation } from './tasks-api';
import './folder-screen.css';
import './vault-screens.css';
import './models-screens.css';
import './process-triage.css';

export function ModelsScreen({session,shell,work,view,onView,itemsLine,onVaults,onNew,onSwitch,onFiles,onProcessing,onExplore,onExploreWords,onSelected,selectedCount,status,original,onCommands,onOpenProcess,onScope,onRetry,onChooseFiles,onOpenGallery,pictures}: {
  session: VaultSession; shell: FolderShell; work: ModelWork; itemsLine: string|null;
  /** Where this place is: the worklist or one of its views (`ProcessView`). The app holds it, so other places can open a view. */
  view: ProcessView; onView: (view: ProcessView) => void;
  onVaults:()=>void; onNew:()=>void; onSwitch:(id:string)=>void; onFiles:()=>void; onShelf?:(id?:string)=>void; onProcessing:()=>void; onExplore?:()=>void;
  /** Explore opened on Exact words, from Make searchable. */
  onExploreWords?:()=>void; onSelected?:()=>void; selectedCount?:number; status?:ReactNode;
  /** Open another vault on its Process place: where the job holding the worker is shown (`blocker`). */
  onOpenProcess?:(vaultId:string)=>void;
  /** Triage: the original behind a record path, and the view's own commands (Accept, Reject, Next) while it shows. */
  original?:(path:string)=>Original|null; onCommands?:(commands:Command[])=>void;
  /** Change scope of a task's selection: Choose files in the Files place (`scope`). */
  onScope?:(view:ProcessView)=>void;
  pictures?: SamplePicture[];
  /** Failed items: review the checked ones in Choose files, then retry what is confirmed there. */
  onRetry?:(ask:RetryAsk)=>void;
  /** Choose files over a run's changed originals (recovery, state `changed`). */
  onChooseFiles?:(ask:ChangedFilesAsk)=>void;
  /** Reopen a saved gallery in Explore, from Return later (ticket 17), the way an item's record panel opens one. */
  onOpenGallery?:(entry:Organisation)=>void;
}) {
  const vault = session.current!.view;
  const back = () => {
    onView(WORKLIST);
    if (surface === 'triage' && work.tasks.some(task => task.id === view.taskId && task.output.kind === 'read_text')) {
      void work.reload();
    }
  };
  const surface = surfaceOf(view);
  const receipts = useReceipts(vault.vaultId, work, surface === 'worklist' || surface === 'complete');
  useReturnLanding(vault.vaultId, view, receipts, onView);
  const calls: ProcessCalls = {
    run: (id, runId) => {const task = work.tasks.find(entry => entry.id === id); if(task) void work.run(task, runId);},
    pause: id => void work.pause(id), stop: id => void work.stop(id), files: onFiles, processing: onProcessing,
  };
  return <AppWindow back={{label:'Your vaults',onBack:onVaults}} location={<><h1 ref={shell.heading} tabIndex={-1} className="fo-name vf-h1"><Switcher name={vault.name} session={session} onVaults={onVaults} onNew={onNew} onSwitch={onSwitch}/></h1><span className="fo-count">{itemsLine}</span></>} find={null} bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings} status={status ?? (work.busy ? 'Working…' : 'Process and triage')}>
    <div className="pt-stage"><div className="mx-fbar"><PlaceSwitch place="models" onFiles={onFiles} onModels={back} onExplore={onExplore}/><span className="mx-sp"/><label><input type="checkbox" checked={vault.localOnly} disabled={!!session.opening} onChange={()=>void session.setLocalOnly(!vault.localOnly).then(() => work.reload())}/> Local only</label><button className="vs-btn" onClick={()=>void window.archiveDesktop?.openSettings?.('models')}>Models in Settings…</button></div>
    <div className="pt-body">
      {[work.error,work.readError,session.error].filter(Boolean).map(message=><p className="pt-say" role="alert" key={message}>{message}</p>)}{work.note && <p className="pt-say" role="status">{work.note}</p>}
      {surface === 'complete' && <CompleteView vault={vault.vaultId} vaultName={vault.name} receipts={receipts} work={work} go={onView} back={back} calls={calls} onOpenGallery={onOpenGallery}/>}
      {surface === 'worklist' && <Worklist vault={vault.vaultId} work={work} go={onView} calls={calls} lead={<LastWorkLine receipts={receipts} go={onView}/>} extra={<>
        {onSelected && !!selectedCount && <button className="vs-btn" onClick={onSelected}>Process {selectedCount} selected sources…</button>}
        <button className="vs-btn" disabled={!work.available} onClick={()=>onView({at:'task', taskId: work.view?.bound.topics, starter: work.view?.bound.topics ? undefined : 'topics'})}>Organise with category tags…</button>
      </>}/>}
      {surface === 'task' && <TaskView onCommands={onCommands} localOnlyLocked={vault.localOnlyLocked} vault={vault.vaultId} vaultName={vault.name} work={work} view={view} go={onView} back={back} onScope={onScope} original={original} pictures={pictures}/>}
      {surface === 'compare' && <CompareView key={`${view.taskId ?? view.starter ?? ''}:${view.runId ?? ''}`} vault={vault.vaultId} vaultName={vault.name} work={work} view={view} go={onView} back={back} original={original}/>}
      {surface === 'running' && <RunningView key={view.runId ?? view.taskId} vault={vault.vaultId} vaultName={vault.name} work={work} view={view} go={onView} back={back} calls={calls} onOpenVault={onOpenProcess}/>}
      {surface === 'recovery' && <RecoveryView key={view.runId ?? 'job'} vault={vault.vaultId} vaultName={vault.name} work={work} view={view} go={onView} back={back} calls={calls} folders={vault.folders} onRecheck={()=>session.enter(vault.vaultId)} onChooseFiles={onChooseFiles}/>}
      {surface === 'blocker' && <BlockerView vault={vault.vaultId} vaultName={vault.name} work={work} go={onView} back={back} onOpenVault={onOpenProcess}/>}
      {surface === 'triage' && <TriageView vault={vault.vaultId} work={work} view={view} go={onView} back={back} original={original} onCommands={onCommands} onOrganise={onExplore}/>}
      {surface === 'failures' && <FailuresView key={`${view.taskId ?? ''}:${view.runId ?? ''}`} vault={vault.vaultId} work={work} view={view} back={back} original={original} onRetry={onRetry} onReadText={taskId => onView({ at: 'task', taskId })}/>}
      {surface === 'searchable' && <SearchableView vault={vault.vaultId} vaultName={vault.name} localOnly={vault.localOnly} work={work} go={onView} back={back} onExplore={onExploreWords}/>}
    </div></div>
  </AppWindow>;
}
