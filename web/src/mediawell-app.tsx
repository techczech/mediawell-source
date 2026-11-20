import { useEffect,useRef,useState,type ReactNode } from 'react';
import { Film,FolderOpen,HelpCircle,Images,LayoutList,Library,ListChecks,MessageSquare,Plus,Radio,Search,Settings2,Wrench,X } from 'lucide-react';
import { registry } from '../../shared/mediawell-shell.mjs';
import { DesktopPanel } from './archive-desktop';
import { CommandPanel } from './session-commands';
import { ResearchPanel } from './mediawell-research';
import { framePreviewUrl,imagePreviewUrl,stamp,type Command,type MediaKind } from './session-types';
import { useMediaWell,type MediaWellController } from './mediawell-controller';
import { EvidenceList,MediaIcon,SourceInspection } from './mediawell-evidence';
import { TeachingPage,useTeaching } from './mediawell-onboarding';
import { SetupPanel } from './mediawell-setup-panel';
import { MediaBrowser } from './mediawell-browser';
import { FolderScreen,type EarlierLink } from './folder-screen';
import { desktopApi } from './archive-desktop-api';
import { useRememberOpenedFolders } from './start-screen';
import { VaultsScreen } from './vaults-screen';
import { NewVaultScreen } from './new-vault-screen';
import { VaultScreen } from './vault-screen';
import { useVaultSession } from './vault-session';
import { UNCONFIRMED } from './vault-api';
import { ModelsScreen } from './models-screen';
import { VaultStatus, WORKLIST, type ProcessView } from './process-worklist';
import { WorkLine } from './process-work-line';
import { ShelfScreen } from './model-shelf';
import { FindScreen, locate, type FindStart, type SearchMethod } from './find-screen';
import { PlaylistStatus, openSaved, type Anchor } from './playlists';
import { useModelWork } from './models-session';
import { vaultItemsLine } from './vault-frame';
import { isReadableDocument } from './document-screen';
import type { CollectionItem } from './mediawell-browse-state';
import { STARTERS,type FindHit } from './tasks-api';
import type { SourceRoutes } from './source-record';
import { ScopeReview,type ScopeAsk } from './files-scope-review';
import './mediawell-views.css';
import logo from './assets/mediawell-logo';
function LibraryTable({ app }: {
  app: MediaWellController;
}) {
  return <section className="mw-library-table" aria-label="Media library">

    <div className="mw-table-tools">
      <strong>
        {app.visible.length} items{app.searchLabel? ` · ${app.results.length} ranked matches`:''}
      </strong>
      <label>Sort <select aria-label="Sort library" value={app.sort} onChange={e => app.setSort(e.target.value)}>
        <option value="title">Name</option>
        <option value="duration">Length</option>
        <option value="status">State</option>
      </select>
      </label>
    </div>
    <table>
      <thead>
        <tr>
          <th>
            <span className="mw-sr-only">Summary selection</span>
          </th>
          <th scope="col">Name</th>
          <th scope="col">Length / dimensions</th>
          <th scope="col">State</th>
        </tr>
      </thead>
      <tbody>
        {app.visible.map(r => {
          const hits=app.results.filter(p => p.recording_id===r.id);
          return <tr key={r.id} className={app.sourceId===r.id? 'selected':''}>
            <td>
              <input
                type="checkbox"
                checked={app.summarySelection.includes(r.id)}
                aria-label={`Select ${r.title} for summary`}
                disabled={app.busy}
                onChange={() => app.toggleSummary(r.id)} />
            </td>
            <td>

              <button
                className="recording-row"
                title={r.title}
                onClick={() => { app.setScope(r.id); void app.selectSource(r.id); }}>
                <MediaIcon kind={r.media_kind} />
                <span>
                  <strong>
                    {r.title}
                  </strong>
                  <small>
                    {r.mime_type||r.media_kind} · {r.passages} passages{r.source_available===false? ' · Original missing':''}
                  </small>
                </span>
              </button>
              {hits.length>0&&<div className="mw-row-hits">
                {hits.map(p => {
                  const preview = framePreviewUrl(p);
                  return <button key={p.id} aria-pressed={p.id===app.selected?.id} onClick={() => app.choose(p)}>
                    {preview&&<img src={preview} alt="" />}
                    <span>
                      <strong>
                        {p.media_kind==='image'? 'Image match':`${stamp(p.start)}–${stamp(p.end)}`}
                      </strong>
                      <span>
                        {p.text||'Visual match'}
                      </span>
                    </span>
                  </button>;
                })}
              </div>}
            </td>
            <td>
              {r.media_kind==='image'? `${r.width??'Unknown'} × ${r.height??'Unknown'}`:r.duration===null? 'Unknown duration':stamp(r.duration)}
            </td>
            <td>
              <span className={`mw-state mw-state-${r.status}`}>
                {r.source_available===false? 'Source missing':r.status==='error'? 'Failed':r.status}
              </span>
              {r.error&&<small>
                {r.error}
              </small>}
              {(r.status==='error'||r.source_available===false)&&<button
                className="mw-recover"
                onClick={() => app.desktop.execute(r.source_available===false? 'desktop-import-files':'desktop-archive')}>Repair / retry</button>}
            </td>
          </tr>;
        })}
      </tbody>
    </table>
    {!app.visible.length&&<div className="mw-empty">
      <Library size={26} />
      <h2>
        {app.loading? 'Loading library…':app.recordings.length? 'No items match these filters':'Your library is empty'}
      </h2>
      <p>
        {app.recordings.length? 'Change the type or title filter to see more items.':'Add audio, video or images, review the import, then prepare and process them.'}
      </p>
      <button onClick={() => app.desktop.execute('desktop-archive')}>
        <Plus size={16} />Add media</button>
    </div>}
  </section>;
}
/** Why a prepared runtime cannot be switched to right now; the backend still decides. */
function setupWorkBlock(app: MediaWellController) {
  const job=app.desktop.state?.job.state;
  if(app.busy)
    return 'Wait for the current search or answer to finish, then switch.';
  if(job&&['importing','processing','pausing'].includes(job))
    return 'Pause or finish processing first, then switch.';
  if(app.desktop.state?.models.some(model => model.status==='downloading'))
    return 'Wait for the model download to finish, then switch.';
  return null;
}
function OperationalState({ app }: {
  app: MediaWellController;
}) {
  const { state,pending,readiness,execute }=app.desktop;
  const job=state?.job;
  return <section className="mw-operations" aria-label="Processing and destinations">
    <h3>Processing queue</h3>
    <p role="status">
      {pending||(job? `${job.state} · ${job.completed} of ${job.queued} completed`:'Connecting to engine…')}
    </p>
    {job?.phase&&<p>
      {job.phase}
    </p>}
    {job&&job.queued>0&&<progress value={job.completed} max={job.queued} />}
    {job?.error&&<p role="alert">
      {job.error}
    </p>}
    <div>
      <button disabled={!!pending||!state} onClick={() => execute('desktop-archive')}>
        <ListChecks size={14} />Manage queue</button>
      {job?.state==='processing'? <button disabled={!!pending} onClick={() => execute('desktop-process-pause')}>Pause</button>:job?.state==='paused'? <button disabled={!!pending||!readiness} onClick={() => execute('desktop-process-resume')}>Resume</button>:null}
    </div>
    <h3>Model destinations</h3>
    {state?.role_destinations? Object.entries(state.role_destinations).map(([role,route]) => <p key={role}>
      <strong>
        {role==='embedding'? 'Search':role==='transcription'? 'Transcription':'Answers'}
      </strong>: {route?.error||(route?.provider==='local'? 'This Mac':`${route?.provider==='ollama'? 'Ollama':'Matching worker'} · ${route?.url||'Address unavailable'}${route?.model? ` · ${route.model}`:''}`)}
      {route?.provider!=='local'&&!route?.error&&!route?.consent? ' · consent required':''}
    </p>):<p>
      {state? 'Review saved destinations in Settings.':'Checking saved routes…'}
    </p>}
    <button onClick={() => app.setup.openPanel()}>Processing setup</button>
    <button onClick={() => execute('desktop-models')}>Prepare models</button>
    <button onClick={() => execute('desktop-inference')}>Role Settings</button>
  </section>;
}
function QueryTools({ app }: {
  app: MediaWellController;
}) {
  const c=app.coverage;
  return <div className="mw-query-tools">

    <form onSubmit={e => { e.preventDefault(); void app.search(); }}>
      <div className="query-box">
        <Search size={18} />
        <input
          ref={app.queryInput}
          aria-label="Search question"
          value={app.query}
          maxLength={2000}
          onChange={e => app.setQuery(e.target.value)}
          placeholder="Search speech and visual evidence…" />
        {app.query&&<button type="button" aria-label="Clear query" onClick={() => app.setQuery('')}>
          <X size={15} />
        </button>}
        <button type="submit" disabled={app.busy||!app.query.trim()||!app.desktop.state}>Search</button>
      </div>
    </form>
    <details className="mw-query-details" open={app.view!=='media'}>
      <summary>Scope, summary and coverage</summary>
      <div className="mw-query-options">
        <label>Scope <select aria-label="Search scope" value={app.scope} onChange={e => app.setScope(e.target.value)}>
          <option value="">All library sources</option>
          {app.recordings.map(r => <option key={r.id} value={r.id}>
            {r.title}
          </option>)}
        </select>
        </label>
        <select aria-label="Search evidence" value={app.mode} onChange={e => app.setMode(e.target.value)}>
          <option value="combined">Speech + visuals</option>
          <option value="text">Speech</option>
          <option value="frame">Visuals</option>
        </select>
        <button
          className="answer-button"
          disabled={app.busy||!app.query.trim()||!app.desktop.state}
          onClick={() => void app.startResearch('ask')}>
          <MessageSquare size={14} />Ask a question</button>
      </div>
      <div className="mw-summary-tools">
        <label>Instructions <input
          aria-label="Summary instructions"
          value={app.instructions}
          maxLength={2000}
          onChange={e => app.setInstructions(e.target.value)}
          placeholder="Focus or themes (optional)" />
        </label>
        <button
          aria-label="Summarise whole source"
          disabled={!app.scope||app.busy||!app.desktop.state}
          onClick={() => void app.startResearch('summarise-source')}>Summarise source</button>
        <button
          aria-label="Summarise selected sources"
          disabled={!app.summarySelection.length||app.busy||!app.desktop.state}
          onClick={() => void app.startResearch('summarise-selected')}>Summarise {app.summarySelection.length} selected</button>
      </div>
      <p className="search-coverage" role="status">
        {c? `${c.searchable} searchable · ${c.omitted} omitted in this scope (${c.pending} pending, ${c.failed} failed, ${c.ineligible} without matching evidence).`:'Checking coverage for this scope…'} Ranked matches are incomplete.</p>
      {app.searchLabel&&<p className="mw-search-label">Results for “{app.searchLabel}” · {app.results.length} ranked matches · {app.searchSnapshot?.scope} · {app.searchSnapshot?.mediaKind}{app.searchSnapshot?.coverage ? ` · ${app.searchSnapshot.coverage.searchable} searchable, ${app.searchSnapshot.coverage.omitted} omitted at search time` : ''}{!app.results.length? '. No matches returned; this does not establish absence.':''}
      </p>}
    </details>
  </div>;
}
/** Everything the window shows above its screens: the palette, the cheat sheet and the desktop panels. */
function Overlays({ app,commands }: {
  app: MediaWellController;
  commands: Command[];
}) {
  return <>
    <CommandPanel
      panel={app.panel}
      setPanel={app.setPanel}
      commands={commands}
      preferences={app.preferences}
      selected={app.commandSelected}
      disabled={app.commandDisabled}
      query={app.query}
      busy={app.busy}
      desktopState={app.desktop} />
    <DesktopPanel
      desktop={app.desktop}
      onProcessingSetup={() => app.commands.find(command => command.id === 'desktop-processing-setup')?.run()}
      panel={app.panel}
      setPanel={app.setPanel}
      recordings={app.recordings} />
  </>;
}
/** Waits until the engine answers again after the example was removed (removal restarts it); gives up quietly after about 20 seconds. */
async function engineAnswers() {
  for(let attempt=0;attempt<40;attempt++) {
    try {
      await desktopApi.state();
      return;
    }
    catch { await new Promise(resolve => setTimeout(resolve,500)); }
  }
}
/** The earlier pages, one click from the new window until ticket 16 removes them. Same routes as their commands. */
function earlierLinks(app: MediaWellController,from: 'start'|'folder'): EarlierLink[] {
  return [
    { id: 'research',label: 'Search and ask',run: () => app.switchView('research') },
    { id: 'library',label: 'Library',run: () => app.switchView('library') },
    { id: 'media',label: 'Media',run: () => app.switchView('media') },
    { id: 'processing',label: 'Processing',run: () => { if(from==='start')
          app.setAtStart(false);
        app.setup.openPanel(); } },
    { id: 'browse',label: 'Browse',run: () => app.switchView('browse') },
    { id: 'get-started',label: 'Get started',run: () => app.setPanel('get-started') },
  ];
}
type Place='files'|'models'|'shelf'|'find';
export default function MediaWellApp() {
  const app=useMediaWell();
  const teaching=useTeaching(app);
  const bindings=registry.bindingsOf(app.preferences.prefs.bindings);
  const exampleOpen=teaching.state.example==='open';
  /** Choosing a real folder leaves the example first: remove it, wait for the engine, then carry on. False when removal failed. */
  function leaveExample(): Promise<boolean>|true {
    if(!exampleOpen)
      return true;
    return (async () => {
      if(!(await teaching.change({ action: 'remove' })))
        return false;
      await engineAnswers();
      return true;
    })();
  }
  const removeExample=() => { void teaching.change({ action: 'remove' }).then(done => { if(done)
      app.setAtStart(true); }); };
  useRememberOpenedFolders(app.browse);
  const session=useVaultSession(app.browse);
  const [creating,setCreating]=useState(false);
  // Inside a vault: Files (the folder screen), Models, the Model shelf, or Find. Leaving or changing vault returns to Files.
  const [place,setPlace]=useState<Place>('files');
  const [shelfFocus,setShelfFocus]=useState<string|null>(null);
  const [findQuery,setFindQuery]=useState('');
  /** The method Explore opens with: Exact words from Make searchable, otherwise by meaning. */
  const [findMethod,setFindMethod]=useState<SearchMethod>('meaning');
  /** A playlist or gallery Explore opens with, from an item's record panel; forgotten once Explore is left. */
  const [findStart,setFindStart]=useState<FindStart|null>(null);
  const openedId=session.current?.view.vaultId;
  // Keep task progress alive while moving among vault screens.
  const vaultWork=useModelWork(openedId ?? '');
  // Where Process and triage is: its worklist or one of its views. Opening the place shows the worklist; other places open a view directly.
  const [processView,setProcessView]=useState<ProcessView>(WORKLIST);
  const openProcess=(view: ProcessView=WORKLIST) => { setProcessView(view); setPlace('models'); };
  // Choose files (`scope`): a view of the Files place that fronts a vault task and the catalogue route. It is gone once Files is left.
  const [scopeAsk,setScopeAsk]=useState<(ScopeAsk&{ route?: ProcessView })|null>(null);
  const chooseFiles=(ask: ScopeAsk&{ route?: ProcessView }) => { setScopeAsk(ask); setPlace('files'); };
  useEffect(() => { if(place!=='files') setScopeAsk(null); },[place]);
  // Another vault's Process, where the job holding the worker is shown (the global work line's Show job).
  const openVaultProcess=(id: string) => { openOn.current='models'; void session.enter(id).then(done => { if(!done) openOn.current=null; }); };
  // Files keeps its own record bar (ticket 03); Process and Explore show the drawn status line. Both carry the work line.
  // Play in order, a link waiting for its second place, and an original that changed since it was saved: the bottom status only.
  const findHere=(path: string) => session.current? locate(app.browse,session.current.view as never,path):null;
  const playing=<PlaylistStatus vault={openedId} find={findHere} show={(item,hit) => showItem(item,hit,'find')} />;
  const vaultProgress=<>{vaultWork.searched && <span>{vaultWork.searched.total.embedded} of {vaultWork.searched.total.items} searchable by meaning</span>}{session.current && <WorkLine vaultId={session.current.view.vaultId} vaultName={session.current.view.name} work={vaultWork} onWork={openProcess} onOpenVault={openVaultProcess} />}{playing}</>;
  const vaultStatus=<><VaultStatus session={session} work={vaultWork} onWork={openProcess} onOpenVault={openVaultProcess} />{playing}</>;
  /** Where the next vault opens: Models, right after New vault saved starter tasks. */
  const openOn=useRef<Place|null>(null);
  useEffect(() => { setPlace(openOn.current??'files'); setProcessView(WORKLIST); setScopeAsk(null); openOn.current=null; },[openedId]);
  const inVault=app.view==='folder'&&!app.atStart&&!creating&&app.panel!=='get-started'&&!!session.current;
  /** The three places of an open vault, as commands (View menu and palette), keyless by default. */
  // Accept, Reject and Next, offered by the triage view while it shows and can act.
  const [triageCommands,setTriageCommands]=useState<Command[]>([]);
  const placeCommands: Command[]=inVault? [
    ...(place==='models'? triageCommands:[]),
    { id: 'place-files',label: 'Show Files',shortcut: '',run: () => setPlace('files') },
    { id: 'place-process',label: 'Show Process and triage',shortcut: '',run: () => openProcess() },
    { id: 'place-explore',label: 'Show Explore',shortcut: '',run: () => { setFindQuery(''); setFindMethod('meaning'); setPlace('find'); } },
  ]:[];
  const commands=[...app.commands.map(command => command.id==='browse-process-selected'&&inVault? { ...command,run: () => chooseFiles({ purpose: 'catalogue',items: [...app.browse.selection],from: 'files' }) }:command.id==='browse-open'&&exampleOpen? { ...command,run: () => { const gate=leaveExample();
        if(gate===true)
          command.run();
        else
          void gate.then(done => { if(done)
            command.run(); }); } }:command),...teaching.commands,...placeCommands];
  const overlays=<Overlays app={app} commands={commands} />;
  /** A result of a vault that was not open: waits for that vault's folders to be listed, then opens it at its moment or page. */
  const pendingHit=useRef<{ vaultId: string; hit: FindHit; until: number }|null>(null);
  // An item opened from Explore or triage: its record panel offers the way back there. Back in the gallery forgets it.
  const [cameFrom,setCameFrom]=useState<'find'|'models'|null>(null);
  useEffect(() => { if(app.browse.mode==='gallery') setCameFrom(null); },[app.browse.mode]);
  useEffect(() => setCameFrom(null),[openedId]);
  const waitingTasks=(vaultWork.view?.lines??[]).filter(line => line.task.review&&line.waitingCount>0);
  const sourceRoutes: SourceRoutes={
    // At the task the item's waiting results came from; a record that does not say (an older engine) opens at the only task waiting, if one.
    onReview: taskId => openProcess({ at: 'triage',taskId: taskId??(waitingTasks.length===1? waitingTasks[0].task.id:undefined) }),
    returnTo: !cameFrom? null:{ label: cameFrom==='find'? 'Back to Explore':'Back to Process and triage',go: () => { app.browse.setMode('gallery'); setPlace(cameFrom); } },
    // A link's other end opens at its place, keeping the way back the item in view had.
    onOpenAnchor: (anchor: Anchor) => { if(openedId) void openSaved(openedId,anchor,findHere,(item,hit) => showItem(item,hit,cameFrom)); },
    onOpenOrganisation: entry => { setFindQuery(''); setFindMethod('meaning'); setFindStart(entry.type==='gallery'? { gallery: entry }:{ playlist: entry.id }); app.browse.setMode('gallery'); setPlace('find'); },
  };
  useEffect(() => { if(place!=='find') setFindStart(null); },[place]);
  const showItem=(item: CollectionItem,hit: FindHit|null,from: 'find'|'models'|null=null) => {
    setCameFrom(from);
    setPlace('files');
    const kind=item.kind;
    if(kind==='audio'||kind==='video')
      app.browse.openRecording(item.id,hit?.place.start);
    else if(kind==='image')
      app.browse.openPicture(item.id);
    else if(isReadableDocument(item))
      app.browse.openDocument(item.id,hit?.place.page??hit?.place.slide);
    else
      app.browse.select(item.id,true);
  };
  const atHome=app.view==='folder'&&app.atStart&&app.panel!=='get-started';
  // Your vaults is read again each time it is shown, and New vault reads the names already used.
  useEffect(() => { if(atHome||creating)
    void session.reload(); },[atHome,creating]); // eslint-disable-line react-hooks/exhaustive-deps
  /** The starters ticked in New vault are saved as tasks of the new vault. Transcribe speech is not a task the engine can run, so it is not saved. */
  const saveStarters=async (vaultId: string,ids: string[]) => {
    const bridge=window.archiveDesktop?.tasks;
    const failed: string[]=[];
    for(const starter of STARTERS.filter(entry => ids.includes(entry.id)&&entry.spec)) {
      try { await bridge?.create(vaultId,starter.spec!); }
      catch { failed.push(starter.name); }
    }
    if(failed.length)
      session.say(`MultiWell could not save ${failed.join(', ')}. Choose it again in Process and triage.`);
  };
  const toVaults=() => { session.leave(); setCreating(false); app.setAtStart(true); };
  /** Opening a vault leaves the example first, as opening a folder did. */
  const openVault=(id: string) => { const gate=leaveExample();
    const go=() => void session.enter(id).then(done => { if(done)
        app.setAtStart(false); });
    if(gate===true)
      go();
    else
      void gate.then(done => { if(done)
        go(); }); };
  useEffect(() => {
    const wait=pendingHit.current;
    const open=session.current;
    if(!wait||!open||open.view.vaultId!==wait.vaultId)
      return;
    const item=locate(app.browse,open.view as never,wait.hit.path);
    if(item) {
      pendingHit.current=null;
      showItem(item,wait.hit,'find');
    }
    else if(Date.now()>wait.until)
      pendingHit.current=null;
  });
  // The example opens through the teaching verbs; Start is left once the example reports itself open.
  const exampleAsked=useRef(false);
  useEffect(() => { if(exampleAsked.current&&teaching.state.example==='open') {
    exampleAsked.current=false;
    app.setAtStart(false);
  } },[teaching.state.example]);
  const shell={ bindings,onPalette: () => app.setPanel('commands'),onCheat: () => app.setPanel('help'),onSettings: () => void app.desktop.bridge?.openSettings?.(),heading: app.heading };
  const banners=<>
    {app.error&&<div className="error-message" role="alert">
      {app.error}
      <button onClick={() => void app.refresh()}>Refresh library</button>
    </div>}
    {app.desktop.error&&<div className="error-message" role="alert">
      {app.desktop.error}
      <button onClick={() => app.desktop.execute('desktop-refresh')}>Retry connection</button>
    </div>}
    {app.preferences.storageError&&<p role="alert">
      {app.preferences.storageError}
    </p>}
    {teaching.error&&<p className="error-message" role="alert">
      {teaching.error}
    </p>}
  </>;
  if(app.view==='folder'&&creating&&app.panel!=='get-started')
    return <div className="mw-app mw-view-folder">
      <NewVaultScreen
        shell={shell}
        existing={session.vaults??[]}
        onBack={toVaults}
        onCreated={(vault,starters) => { setCreating(false);
          openOn.current=starters.length&&window.archiveDesktop?.tasks? 'models':null;
          void session.enter(vault.vaultId).then(async done => { session.say(vault.durabilityUnconfirmed&&UNCONFIRMED);
            if(done)
              await saveStarters(vault.vaultId,starters);
            else
              openOn.current=null;
            app.setAtStart(!done); }); }} />
      {overlays}
    </div>;
  if(app.view==='folder'&&app.atStart&&app.panel!=='get-started')
    return <div className="mw-app mw-view-folder">
      <VaultsScreen
        session={session}
        shell={shell}
        banners={banners}
        earlier={earlierLinks(app,'start')}
        onNew={() => { const gate=leaveExample();
          if(gate===true)
            setCreating(true);
          else
            void gate.then(done => { if(done)
              setCreating(true); }); }}
        onOpen={openVault}
        example={{ disabled: !teaching.available||teaching.pending,isOpen: exampleOpen,onRemove: removeExample,onOpen: () => {
          if(exampleOpen)
            return app.setAtStart(false);
          exampleAsked.current=true;
          void teaching.change({ action: 'open' });
        } }} />
      {overlays}
    </div>;
  if(app.view==='folder'&&app.panel!=='get-started'&&session.current&&place!=='files') {
    const here={ ...shell,findInput: app.queryInput };
    // The catalogue route (transcription and image indexing) keeps its panels; Choose files comes first.
    const selectedProcessing=() => chooseFiles({ purpose: 'catalogue',items: [...app.browse.selection],from: 'process' });
    const processing=() => {
      const captured=session.current!.view.folders.flatMap(folder=>folder.location ? app.browse.state.collections[folder.location.locationId]?.items ?? [] : []).filter(item=>item.kind==='audio'||item.kind==='video');
      chooseFiles({ purpose: 'catalogue',items: captured,from: 'process' });
    };
    return <div className="mw-app mw-view-folder">
      {place==='models'&&<ModelsScreen
        work={vaultWork}
        view={processView}
        onView={setProcessView}
        selectedCount={app.browse.selection.length}
        onSelected={selectedProcessing}
        status={vaultStatus}
        onExplore={() => { setFindQuery(''); setFindMethod('meaning'); setPlace('find'); }}
        onExploreWords={() => { setFindQuery(''); setFindMethod('words'); setPlace('find'); }}
        onOpenGallery={entry => { setFindQuery(''); setFindMethod('meaning'); setFindStart({ gallery: entry }); setPlace('find'); }}
        key={session.current.view.vaultId}
        session={session}
        shell={here}
        itemsLine={vaultItemsLine(app.browse)}
        onVaults={toVaults}
        onNew={() => setCreating(true)}
        onSwitch={id => void session.enter(id)}
        onOpenProcess={id => { openOn.current='models'; void session.enter(id).then(done => { if(!done) openOn.current=null; }); }}
        onFiles={() => setPlace('files')}
        onShelf={id => { setShelfFocus(id??null); setPlace('shelf'); }}
        onProcessing={processing}
        onCommands={setTriageCommands}
        onChooseFiles={chooseFiles}
        onScope={route => chooseFiles({ purpose: 'task',items: [],paths: route.edits?.scope.type==='selection'&&Array.isArray(route.edits.scope.paths)? route.edits.scope.paths as string[]:[],from: 'process',route })}
        onRetry={({ taskId,runId,paths }) => chooseFiles({ purpose: 'task',items: [],paths,from: 'process',route: processView,retry: { taskId,runId } })}
        original={path => { const item=locate(app.browse,session.current!.view as never,path);
          return item? { name: item.name,previewUrl: item.previewUrl,open: () => showItem(item,null,'models') }:null; }} />}
      {place==='shelf'&&<ShelfScreen shell={here} focusId={shelfFocus} onBack={() => setPlace('models')} onProcessing={processing} />}
      {place==='find'&&<FindScreen
        session={session}
        browse={app.browse}
        shell={here}
        initial={findQuery}
        initialMethod={findMethod}
        start={findStart}
        status={vaultStatus}
        itemsLine={vaultItemsLine(app.browse)}
        onVaults={toVaults}
        onNew={() => setCreating(true)}
        onSwitch={id => void session.enter(id)}
        onFiles={() => setPlace('files')}
        onModels={() => openProcess()}
        onOpenHere={(item,hit,searched) => { if(searched) { setFindQuery(searched.query); setFindMethod(searched.method); } showItem(item,hit,'find'); }}
        onOpenElsewhere={(id,hit) => { pendingHit.current={ vaultId: id,hit,until: Date.now()+30000 };
          void session.enter(id).then(done => { if(!done)
            pendingHit.current=null; }); }}
        onMakeSearchable={() => openProcess({ at: 'searchable' })}
        onReviewCategories={taskId => openProcess({ at: 'triage',taskId })} />}
      {overlays}
    </div>;
  }
  if(app.view==='folder'&&app.panel!=='get-started'&&session.current&&scopeAsk) {
    const ask=scopeAsk;
    return <div className="mw-app mw-view-folder">
      <ScopeReview
        key={session.current.view.vaultId}
        session={session}
        browse={app.browse}
        shell={{ ...shell,findInput: app.queryInput }}
        ask={ask}
        status={vaultStatus}
        onVaults={toVaults}
        onNew={() => setCreating(true)}
        onSwitch={id => void session.enter(id)}
        onConfirm={({ paths,items }) => {
          setScopeAsk(null);
          // A retry runs the task again on the confirmed failed items only, then shows the worklist with that run.
          if(ask.retry) {
            openProcess(WORKLIST);
            if(paths.length)
              void vaultWork.retry(ask.retry.taskId,ask.retry.runId,paths);
          }
          else if(ask.purpose==='task')
            openProcess({ ...(ask.route??{ at: 'task' }),at: 'task',scope: { type: 'selection',paths } });
          else { app.browse.registration.close(); void app.browse.task.open(items); }
        }}
        onCancel={() => { setScopeAsk(null); if(ask.from==='process')
          openProcess(ask.route??processView); }}
        onFiles={() => setScopeAsk(null)}
        onProcess={() => openProcess()}
        onExplore={() => { setFindQuery(''); setFindMethod('meaning'); setPlace('find'); }} />
      {overlays}
    </div>;
  }
  if(app.view==='folder'&&app.panel!=='get-started'&&session.current)
    return <div className="mw-app mw-view-folder">
      <VaultScreen
        session={session}
        browse={app.browse}
        shell={{ ...shell,findInput: app.queryInput }}
        onVaults={toVaults}
        onNew={() => setCreating(true)}
        onSwitch={id => void session.enter(id)}
        status={vaultProgress}
        onModels={() => openProcess()}
        files={{ running: vaultWork.view?.running ? { name: vaultWork.view.running.task.name, done: vaultWork.view.running.run.done, of: vaultWork.view.running.of } : null, onProcessSelected: () => chooseFiles({ purpose: 'task', items: [...app.browse.selection], from: 'files' }), onProcess: () => openProcess() }}
        onFind={query => { setFindQuery(query); setFindMethod('meaning'); setPlace('find'); }}
        routes={sourceRoutes}
        onOpenSource={id => { void app.selectSource(id); app.switchView('media'); }}
        banners={banners}
        aside={<SetupPanel
          setup={app.setup}
          desktopState={app.desktop.state}
          openSettings={section => void app.desktop.bridge?.openSettings?.(section)}
          openModels={() => app.desktop.execute('desktop-models')}
          workBlock={setupWorkBlock(app)} />} />
      {overlays}
    </div>;
  if(app.view==='folder'&&app.panel!=='get-started')
    return <div className="mw-app mw-view-folder">
      <FolderScreen
        browse={app.browse}
        shell={{ ...shell,findInput: app.queryInput }}
        onStart={() => app.setAtStart(true)}
        earlier={earlierLinks(app,'folder')}
        onOpenSource={id => { void app.selectSource(id); app.switchView('media'); }}
        banners={banners}
        aside={<SetupPanel
          setup={app.setup}
          desktopState={app.desktop.state}
          openSettings={section => void app.desktop.bridge?.openSettings?.(section)}
          openModels={() => app.desktop.execute('desktop-models')}
          workBlock={setupWorkBlock(app)} />}
        status={teaching.state.project==='example'? <><span className="mw-example-label">Synthetic teaching example</span><button type="button" className="fo-textbtn" disabled={teaching.pending} onClick={removeExample}>Remove example</button></>:null} />
      {overlays}
    </div>;
  return <EarlierPages app={app} teaching={teaching} bindings={bindings} overlays={overlays} />;
}
/** The four earlier pages (Browse, Library, Research Desk, Media) and Get started, reached by command until they are removed. */
function EarlierPages({ app,teaching,bindings,overlays }: {
  app: MediaWellController;
  teaching: ReturnType<typeof useTeaching>;
  bindings: ReturnType<typeof registry.bindingsOf>;
  overlays: ReactNode;
}) {
  const name=app.view==='browse'? 'Browse':app.view==='library'? 'Library':app.view==='research'? 'Research Desk':app.view==='media'? 'Media':'Folder';
  const page=app.panel==='get-started';
  const views=[{ id: 'browse',label: 'Browse',Icon: FolderOpen },{ id: 'library',label: 'Library',Icon: LayoutList },{ id: 'research',label: 'Research Desk',Icon: MessageSquare },{ id: 'media',label: 'Media',Icon: Film }] as const;
  const viewButtons=views.map(({ id,label,Icon }) => <button
    key={id}
    aria-current={app.view===id? 'page':undefined}
    onClick={() => app.switchView(id)}>
    <Icon size={17} />
    {label}
  </button>);
  return <div className={`mw-app mw-view-${app.view}`}>

    <header className="mw-titlebar">
      <img src={logo} alt="MultiWell" />
      <strong>MultiWell <span>— {page? 'Get started':name}
      </span>
      </strong>
      {teaching.state.project==='example'&&<span className="mw-example-label">Synthetic teaching example</span>}
      {app.view==='browse'&&!page&&<nav className="mw-viewtabs" aria-label="Workspace views">
        {viewButtons}
      </nav>}
      <div className="mw-title-actions">
        <button onClick={() => { app.switchView('folder'); app.setAtStart(!(app.browse.active?.source==='folder')); }}>
          <FolderOpen size={14} />New window
        </button>
        {teaching.visible&&<button
          onClick={() => teaching.state.example==='open'? void teaching.change({ action: 'remove' }):app.setPanel('get-started')}
          disabled={teaching.pending}>
          <HelpCircle size={14} />
          {teaching.state.example==='open'? 'Remove example':'Get started'}
        </button>}
        <button
          data-setup-trigger
          aria-expanded={app.setup.open}
          onClick={() => app.setup.openPanel()}>
          <Wrench size={14} />Processing{app.setup.running? ' · preparing':''}
        </button>
        <button onClick={() => app.setPanel('commands')}>
          <Search size={14} />Commands <kbd>
            {bindings.palette||'Unassigned'}
          </kbd>
        </button>
        <button aria-label="Settings" onClick={() => void app.desktop.bridge?.openSettings?.()}>
          <Settings2 size={17} />
        </button>
      </div>
    </header>
    {page? <TeachingPage app={app} teaching={teaching} />:<>

      <div className={`mw-workspace${app.setup.open? ' mw-setup-open':''}`}>

        {app.view!=='browse'&&<aside className="mw-rail">
          <h2>Workspace</h2>
          <nav aria-label="Workspace views">
            {viewButtons}
          </nav>
          <>
          <h3>Library</h3>
          <label className="mw-filter">
            <Search size={14} />
            <input
              ref={app.libraryInput}
              aria-label="Find a recording"
              placeholder="Filter library…"
              value={app.filter}
              onChange={e => app.setFilter(e.target.value)} />
          </label>
          <select
            className="mw-sr-only"
            aria-label="Media type"
            value={app.mediaKind}
            onChange={e => app.setMediaKind(e.target.value as MediaKind|'')}>
            <option value="">All media</option>
            <option value="audio">Audio</option>
            <option value="video">Video</option>
            <option value="image">Images</option>
          </select>
          {([{ id: '',label: 'All items',Icon: Library },{ id: 'audio',label: 'Audio',Icon: Radio },{ id: 'video',label: 'Video',Icon: Film },{ id: 'image',label: 'Images',Icon: Images }] as const).map(({ id,label,Icon }) => <button key={id} aria-pressed={app.mediaKind===id} onClick={() => app.setMediaKind(id)}>
            <Icon size={15} />
            {label}
            <span>
              {app.recordings.filter(r => !id||r.media_kind===id).length}
            </span>
          </button>)}
          {app.view==='media'&&<div className="mw-source-picker">
            {app.visible.map(r => <button key={r.id} aria-pressed={app.sourceId===r.id} onClick={() => void app.selectSource(r.id)}>
              <MediaIcon kind={r.media_kind} />
              {r.title}
            </button>)}
          </div>}
          </>
          <OperationalState app={app} />
          <button className="mw-add" onClick={() => app.desktop.execute('desktop-archive')}>
            <Plus size={16} />Add media</button>
        </aside>}
        <main className="mw-primary">
          <h1 ref={app.heading} tabIndex={-1} className={app.view==='browse'? 'mw-sr-only':'mw-view-heading'}>
            {name}
          </h1>
          {app.view!=='browse'&&<QueryTools app={app} />}
          {app.error&&<div className="error-message" role="alert">
            {app.error}
            <button onClick={() => void app.refresh()}>Refresh library</button>
          </div>}
          {app.desktop.error&&<div className="error-message" role="alert">
            {app.desktop.error}
            <button onClick={() => app.desktop.execute('desktop-refresh')}>Retry connection</button>
          </div>}
          {app.preferences.storageError&&<p role="alert">
            {app.preferences.storageError}
          </p>}
          {app.busy&&<p className="mw-working" role="status">
            {app.research.busy? 'Research is reading and reconciling the declared evidence scope…':'Finding ranked evidence…'}
          </p>}
          {app.view==='browse'&&<MediaBrowser browse={app.browse} onManageLibrary={() => app.desktop.execute('desktop-archive')} onOpenSource={id => { void app.selectSource(id); app.switchView('media'); }} />}
          {app.view!=='browse'&&<div className="mw-primary-scroll">

            {app.view==='library'&&<LibraryTable app={app} />}
            {app.view==='research'&&<>
              <ResearchPanel research={app.research} choose={app.choose} />
              {!app.research.result&&<div className="mw-empty">
                <MessageSquare size={26} />
                <h2>No saved research selected</h2>
                <p>Ask a question, summarise a whole source, or select sources in Library for a summary.</p>
                <button onClick={() => app.switchView('library')}>Choose sources in Library</button>
              </div>}
              <EvidenceList app={app} />
            </>}
            {app.view==='media'&&<>
              <div className="source-panel mw-media-stage">
                <SourceInspection app={app} large />
              </div>
              <section className="mw-contact-sheet" aria-label="Image contact sheet">
                {app.recordings.filter(r => r.media_kind==='image'&&(!app.mediaKind||app.mediaKind==='image')).map(r => <button key={r.id} onClick={() => void app.selectSource(r.id)}>
                  {r.source_available !== false ? <img src={imagePreviewUrl(r, r.id)} alt={r.title} loading="lazy" /> : <MediaIcon kind="image" />}
                  <span>
                    {r.title}
                  </span>
                  <small>
                    {r.width??'Unknown'} × {r.height??'Unknown'}
                  </small>
                </button>)}
              </section>
              <h3 className="mw-jump-heading">Jump points in matching sources</h3>
              <EvidenceList app={app} />
            </>}
          </div>}
        </main>
        <SetupPanel
          setup={app.setup}
          desktopState={app.desktop.state}
          openSettings={section => void app.desktop.bridge?.openSettings?.(section)}
          openModels={() => app.desktop.execute('desktop-models')}
          workBlock={setupWorkBlock(app)} />
        {app.inspector&&app.view!=='browse'&&<aside className="source-panel mw-evidence">
          <h2 className="mw-panel-heading">
            {app.view==='media'? app.selected?.media_kind==='image'? 'Image evidence':'Transcript and evidence':'Evidence'}
          </h2>
          {app.view==='media'? <>
            <div className="mw-transcript-side">
              {app.selected?.media_kind!=='image'&&app.passages.map(p => <button
                key={p.id}
                aria-pressed={p.start!==null&&app.playbackTime>=p.start&&(p.end===null||app.playbackTime<p.end)}
                onClick={() => app.choose(p)}>
                <time>
                  {stamp(p.start)}
                </time>
                {p.text||'No transcript in this interval.'}
              </button>)}
              {app.selected?.media_kind==='image'&&<p>Still image · {app.selected.width} × {app.selected.height}. No playback timeline.</p>}
            </div>
            <EvidenceList app={app} />
          </>:<SourceInspection app={app} />}
          {app.view==='library'&&<ResearchPanel research={app.research} choose={app.choose} />}
        </aside>}
      </div>
      <footer className="mw-footer">
        <span>
          {app.status? `${app.status.coverage?.searchable??app.status.indexed} of ${app.recordings.length} sources searchable`:'Loading library…'}
        </span>
        <span>
          {app.desktop.state?.job.state||'Connecting'} · {app.summarySelection.length} sources selected for summary</span>
        <button onClick={() => app.setPanel('help')}>Keyboard shortcuts <kbd>
          {bindings.cheat||'Unassigned'}
        </kbd>
        </button>
      </footer>
    </>}
    {overlays}
  </div>;
}
