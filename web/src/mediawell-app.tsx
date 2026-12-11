import { useEffect,useRef,useState } from 'react';
import { registry } from '../../shared/mediawell-shell.mjs';
import { DesktopPanel } from './archive-desktop';
import { CommandPanel } from './session-commands';
import type { Command } from './session-types';
import { useMediaWell,type MediaWellController } from './mediawell-controller';
import { useTeaching } from './mediawell-onboarding';
import { EXAMPLE_VAULTS,exampleName,type ExampleKind } from './example-vaults';
import { SetupPanel } from './mediawell-setup-panel';
import { EarlierPages,earlierLinks } from './mediawell-earlier-pages';
import { FolderScreen } from './folder-screen';
import { desktopApi } from './archive-desktop-api';
import { useRememberOpenedFolders } from './start-screen';
import { VaultsScreen } from './vaults-screen';
import { NewVaultScreen } from './new-vault-screen';
import { VaultScreen } from './vault-screen';
import { useVaultSession } from './vault-session';
import { pathIn, UNCONFIRMED } from './vault-api';
import { ModelsScreen } from './models-screen';
import { VaultStatus, WORKLIST, type ProcessView } from './process-worklist';
import { WorkLine } from './process-work-line';
import { ShelfScreen } from './model-shelf';
import { SelectionScreen } from './selection-screen';
import { FindScreen, locate, type FindStart, type SearchMethod } from './find-screen';
import { anchorHit, PlaylistStatus, openSaved, type Anchor } from './playlists';
import { useModelWork } from './models-session';
import { vaultItemsLine } from './vault-frame';
import { isReadableDocument } from './document-screen';
import type { CollectionItem } from './mediawell-browse-state';
import { STARTERS,type FindHit } from './tasks-api';
import type { SourceRoutes } from './source-record';
import { ScopeReview,type ScopeAsk } from './files-scope-review';
import './mediawell-views.css';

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

type Place='files'|'models'|'shelf'|'find'|'selection';
export default function MediaWellApp() {
  const app=useMediaWell();
  const teaching=useTeaching(app);
  const bindings=registry.bindingsOf(app.preferences.prefs.bindings);
  const exampleOpen=teaching.state.example==='open';
  const exampleActive=teaching.state.project==='example';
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
  /** Opening an example: the same one just returns to it; the other one replaces the open one, which is removed first. */
  function openExample(kind: ExampleKind) {
    const held=exampleOpen? teaching.state.kind??'teaching':null;
    if(held===kind&&exampleActive)
      return app.setAtStart(false);
    void (async () => {
      const gate=held===kind? true:leaveExample();
      if(gate!==true&&!(await gate))
        return;
      await teaching.change({ action: 'open',kind });
    })();
  }
  const removeExample=() => { void teaching.change({ action: 'remove' }).then(done => { if(done)
      app.setAtStart(true); }); };
  useRememberOpenedFolders(app.browse);
  const session=useVaultSession(app.browse);
  const [creating,setCreating]=useState(false);
  // Inside a vault: Files (the folder screen), Models, the Model shelf, or Find. Leaving or changing vault returns to Files.
  const [place,setPlace]=useState<Place>('files');
  const [selection, setSelection] = useState<{ vault: string; id: string } | null>(null);
  const [shelfFocus,setShelfFocus]=useState<string|null>(null);
  const [findQuery,setFindQuery]=useState('');
  /** The method Explore opens with: Exact words from Make searchable, otherwise by meaning. */
  const [findMethod,setFindMethod]=useState<SearchMethod>('meaning');
  /** A playlist or gallery Explore opens with, from an item's record panel; forgotten once Explore is left. */
  const [findStart,setFindStart]=useState<FindStart|null>(null);
  const openedId=session.current?.view.vaultId;
  // Keep task progress alive while moving among vault screens.
  const vaultWork=useModelWork(openedId ?? '',session.current?.view.localOnly);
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
  const [pageXmlCommands,setPageXmlCommands]=useState<Command[]>([]);
  const placeCommands: Command[]=inVault? [
    ...(place==='models'? triageCommands:place==='files'? pageXmlCommands:[]),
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
  const [readingAnchor, setReadingAnchor] = useState<SourceRoutes['readingAnchor']>(null);
  const openSelection = (entry: { id: string }) => {
    if (!openedId || session.current?.view.localOnlyLocked || session.opening) return;
    setSelection({ vault: openedId, id: entry.id });
    app.browse.setMode('gallery');
    setPlace('selection');
  };
  const waitingTasks=(vaultWork.view?.lines??[]).filter(line => line.task.review&&line.waitingCount>0);
  const sourceRoutes: SourceRoutes={
    readingAnchor: cameFrom === 'find' ? readingAnchor : null,
    // At the task the item's waiting results came from; a record that does not say (an older engine) opens at the only task waiting, if one.
    onReview: taskId => openProcess({ at: 'triage',taskId: taskId??(waitingTasks.length===1? waitingTasks[0].task.id:undefined) }),
    returnTo: !cameFrom? null:{ label: cameFrom==='find'? 'Back to Explore':'Back to Process and triage',go: () => { app.browse.setMode('gallery'); setPlace(cameFrom); } },
    // A link's other end opens at its place, keeping the way back the item in view had.
    onOpenAnchor: (anchor: Anchor) => { if(openedId) void openSaved(openedId,anchor,findHere,(item,hit) => showItem(item,hit,cameFrom)); },
    onOpenOrganisation: entry => { if (entry.type === 'selection') { openSelection(entry); return; } setFindQuery(''); setFindMethod('meaning'); setFindStart(entry.type==='gallery'? { gallery: entry }:{ playlist: entry.id }); app.browse.setMode('gallery'); setPlace('find'); },
    onPageXmlCommands: setPageXmlCommands,
  };
  useEffect(() => { if(place!=='find') setFindStart(null); },[place]);
  const showItem=(item: CollectionItem,hit: FindHit|null,from: 'find'|'models'|null=null,page?: number) => {
    setCameFrom(from);
    setPlace('files');
    const kind=item.kind;
    const revision = hit?.match?.readingRevision;
    setReadingAnchor(revision ? { itemId: item.id, page: hit?.place.page, revision } : null);
    if(kind==='audio'||kind==='video')
      app.browse.openRecording(item.id,hit?.place.start);
    else if(kind==='image')
      app.browse.openPicture(item.id);
    else if(isReadableDocument(item))
      app.browse.openDocument(item.id,page??hit?.place.page??hit?.place.slide, typeof hit?.place.figure === 'number' ? hit.place.figure : undefined);
    else
      app.browse.select(item.id,true);
  };
  const atHome=app.view==='folder'&&app.atStart&&app.panel!=='get-started';
  // Your vaults is read again each time it is shown, and New vault reads the names already used.
  useEffect(() => { if(atHome||creating)
    void session.reload(); },[atHome,creating]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Save the starters that already have a model. Read text opens from the worklist once a model can be chosen. */
  const saveStarters=async (vaultId: string,ids: string[]) => {
    const bridge=window.archiveDesktop?.tasks;
    const failed: string[]=[];
    for(const starter of STARTERS.filter(entry => ids.includes(entry.id)&&entry.spec?.model.id)) {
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
  // Switching engines reloads this renderer. The active project survives the reload.
  useEffect(() => { if(exampleActive) app.setAtStart(false); },[exampleActive]);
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
        examples={EXAMPLE_VAULTS.map(example => ({ ...example,disabled: !teaching.available||teaching.pending,
          isOpen: exampleOpen&&(teaching.state.kind??'teaching')===example.kind,onRemove: removeExample,onOpen: () => openExample(example.kind) }))} />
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
    const pictures = place === 'models' && processView.at === 'task' ? session.current.view.folders.flatMap(folder => {
      const collection = folder.location ? app.browse.state.collections[folder.location.locationId] : undefined;
      if (!collection || collection.root === 'unavailable') return [];
      return collection.items.filter(item => (item.kind === 'image' || isReadableDocument(item) && item.name.toLowerCase().endsWith('.pdf')) && item.availability === 'available')
        .map(item => ({ path: pathIn(folder.folderId, item), name: [folder.name, item.folder, item.name].filter(Boolean).join(' / ') }));
    }) : [];
    return <div className="mw-app mw-view-folder">
      {place==='models'&&<ModelsScreen
        pictures={pictures}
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
          return item? { name: item.name,previewUrl: item.previewUrl,item,open: page => showItem(item,null,'models',page) }:null; }} />}
      {place==='shelf'&&<ShelfScreen shell={here} focusId={shelfFocus} onBack={() => setPlace('models')} onProcessing={processing} />}
      {place==='selection' && selection && selection.vault === openedId && !session.current.view.localOnlyLocked && !session.opening &&
        <SelectionScreen key={`${selection.vault}:${selection.id}`} session={session} browse={app.browse}
          shell={here} id={selection.id} onBack={() => setPlace('files')}
          onOpen={(item, anchor) => showItem(item, anchorHit(selection.vault, anchor, item))} />}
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
        onOpenSelection={openSelection}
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
  const setupPanel=app.panel==='get-started'? null:<SetupPanel
    setup={app.setup}
    desktopState={app.desktop.state}
    openSettings={section => void app.desktop.bridge?.openSettings?.(section)}
    openModels={() => app.desktop.execute('desktop-models')}
    workBlock={setupWorkBlock(app)} />;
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
        aside={setupPanel} />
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
        aside={setupPanel}
        status={teaching.state.project==='example'? <><span className="mw-example-label">{exampleName(teaching.state.kind)}</span><button type="button" className="fo-textbtn" disabled={teaching.pending} onClick={removeExample}>Remove example</button></>:null} />
      {overlays}
    </div>;
  return <EarlierPages app={app} teaching={teaching} bindings={bindings} overlays={overlays} setupPanel={setupPanel} />;
}
