import { useEffect,useRef,useState } from 'react';
import { api,type Command,type Coverage,type MediaKind,type Passage,type Recording,type Status } from './session-types';
import { useArchiveDesktop } from './archive-desktop';
import { usePreferences } from './session-commands';
import { useResearch,type ResearchOperation } from './mediawell-research';
import { useRuntimeSetup } from './mediawell-setup';
import { useBrowse } from './mediawell-browse-controller';
// 'folder' is the window people see. The other four are the earlier pages, kept reachable by command until they are removed.
export type LibraryView='folder'|'browse'|'library'|'research'|'media';
export function useMediaWell() {
  const preferences=usePreferences();
  const [view,setView]=useState<LibraryView>('folder');
  // Start is the opening view until a folder (or the example) is open; Back from the Folder root returns to it.
  const [atStart,setAtStart]=useState(true);
  const [panel,setPanel]=useState<string|null>(null);
  const [status,setStatus]=useState<Status|null>(null);
  const [recordings,setRecordings]=useState<Recording[]>([]);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState('');
  const [mediaKind,setMediaKind]=useState<MediaKind|''>('');
  const [mode,setMode]=useState('combined');
  const [scope,setScope]=useState('');
  const [sort,setSort]=useState('title');
  const [results,setResults]=useState<Passage[]>([]);
  const [passages,setPassages]=useState<Passage[]>([]);
  const [selected,setSelected]=useState<Passage|null>(null);
  const [sourceId,setSourceId]=useState('');
  const [playbackTime,setPlaybackTime]=useState(0);
  const [sourceLoading,setSourceLoading]=useState(false);
  const [coverage,setCoverage]=useState<Coverage|null>(null);
  const [searchLabel,setSearchLabel]=useState('');
  const [searchSnapshot, setSearchSnapshot] = useState<{ scope: string; mode: string; mediaKind: string; coverage?: Coverage } | null>(null);
  const [searchPending,setSearchPending]=useState(false);
  const [summarySelection,setSummarySelection]=useState<string[]>([]);
  const [instructions,setInstructions]=useState('');
  const [inspector,setInspector]=useState(true);
  const research=useResearch(true);
  const browse=useBrowse(recordings);
  const openKey=browse.active?.source==='folder'? browse.active.key:null;
  useEffect(() => { if(openKey)
    setAtStart(false); },[openKey]);
  const busy=searchPending||research.busy;
  const queryInput=useRef<HTMLInputElement>(null);
  const libraryInput=useRef<HTMLInputElement>(null);
  const heading=useRef<HTMLHeadingElement>(null);
  const player=useRef<HTMLMediaElement|null>(null);
  const refreshLock=useRef(false),searchLock=useRef(false),selectionEpoch=useRef(0);
  const alive=useRef(true);
  async function refresh() {
    if(refreshLock.current)
      return;
    refreshLock.current=true;
    try {
      const [s,rows]=await Promise.all([api<Status>('status'),api<Recording[]>('recordings')]);
      if(alive.current) {
        setStatus(s);
        setRecordings(rows);
        setError('');
      }
    }
    catch {
      if(alive.current)
        setError('The library could not be loaded. Refresh to reconnect.');
    }
    finally {
      refreshLock.current=false;
      if(alive.current)
        setLoading(false);
    }
  }
  const desktop=useArchiveDesktop(setPanel,refresh,busy);
  // After the engine switches, reload the library and the engine's own status once.
  const setup=useRuntimeSetup(() => { void refresh(); desktop.execute('desktop-refresh'); });
  useEffect(() => {
    alive.current=true;
    void refresh();
    const timer=setInterval(() => void refresh(),10000);
    return () => { alive.current=false; clearInterval(timer); selectionEpoch.current++; };
  },[]);
  useEffect(() => { document.title='MultiWell'; },[desktop.state]);
  const coverageScope=useRef('');
  useEffect(() => {
    let current=true;
    // A new scope never shows the previous scope's counters; an unchanged scope keeps
    // them until the refreshed counts arrive, so status polls do not blank the line.
    const key=`${mode}|${mediaKind}|${scope}`;
    if(coverageScope.current!==key) {
      coverageScope.current=key;
      setCoverage(null);
    }
    void api<Status>(`status?mode=${mode}${mediaKind? `&media_kind=${mediaKind}`:''}${scope? `&recording_id=${encodeURIComponent(scope)}`:''}`)
      .then(s => {
        if(current)
          setCoverage(s.coverage||null);
      }).catch(() => { });
    return () => { current=false; };
  },[mode,mediaKind,scope,status]);
  function switchView(next: LibraryView) {
    setView(next);
    if(next==='folder')
      setAtStart(false);
    setPanel(null);
    requestAnimationFrame(() => heading.current?.focus());
  }
  async function selectSource(id: string,evidence?: Passage) {
    const epoch=++selectionEpoch.current;
    setPlaybackTime(evidence?.start??0);
    setSourceId(id);
    setSelected(evidence||null);
    setPassages([]);
    setSourceLoading(true);
    setInspector(true);
    setError('');
    try {
      const list=await api<Passage[]>(`recordings/${encodeURIComponent(id)}/passages`);
      // The source route also supports an original before an index exists.
      const initial=evidence||list[0]||await api<Passage>(`recordings/${encodeURIComponent(id)}/source`);
      if(alive.current&&epoch===selectionEpoch.current) {
        setPassages(list);
        setSelected(initial);
      }
    }
    catch {
      if(epoch===selectionEpoch.current)
        setError('This source could not be opened. Reselect its original using Add media, or retry.');
    }
    finally {
      if(epoch===selectionEpoch.current)
        setSourceLoading(false);
    }
  }
  function choose(p: Passage) {
    if(p.recording_id!==sourceId)
      void selectSource(p.recording_id,p);
    else {
      setSelected(p);
      setPlaybackTime(p.start??0);
      setInspector(true);
    }
  }
  async function search() {
    if(!query.trim()||busy||searchLock.current||!desktop.state)
      return;
    searchLock.current=true;
    setSearchPending(true);
    setError('');
    const snapshot={ query: query.trim(),mode,recording_id: scope||null,media_kind: mediaKind||null,limit: 12,dimensions: preferences.prefs.dimensions,agent: 'human' };
    try {
      const value=await api<{
        hits: Passage[];
        coverage?: Coverage;
        seconds: number;
      }>('research/search',snapshot);
      if(!alive.current)
        return;
      setResults(value.hits);
      setSearchLabel(snapshot.query);
      setSearchSnapshot({scope: snapshot.recording_id ? recordings.find(r => r.id === snapshot.recording_id)?.title || 'Selected source' : 'All library sources', mode: snapshot.mode, mediaKind: snapshot.media_kind || 'all media', coverage: value.coverage});
      if(value.hits[0])
        choose(value.hits[0]);
    }
    catch(e) {
      setError((e as Error).message);
    }
    finally {
      searchLock.current=false;
      if(alive.current)
        setSearchPending(false);
    }
  }
  async function startResearch(operation: ResearchOperation) {
    if(busy||!desktop.state)
      return;
    const ids=operation==='summarise-selected'? summarySelection:scope? [scope]:[];
    if(operation==='ask'&&!query.trim()||operation!=='ask'&&!ids.length)
      return;
    await research.start({
      operation,question: operation==='ask'? query:'',instructions,source_ids: ids,
      mode: mode as 'text'|'frame'|'combined',media_kind: operation==='ask'? mediaKind||null:null,
      dimensions: preferences.prefs.dimensions,include_frames: preferences.prefs.includeFrames,agent: 'human'
    });
  }
  const toggleSummary=(id: string) => setSummarySelection(ids => ids.includes(id)? ids.filter(value => value!==id):[...ids,id]);
  const source=recordings.find(r => r.id===sourceId);
  const visible=recordings.filter(r => (!mediaKind||r.media_kind===mediaKind)&&`${r.title} ${r.status} ${r.mime_type||''}`.toLowerCase().includes(filter.toLowerCase()))
    .sort((a,b) => sort==='duration'? (b.duration??-1)-(a.duration??-1):sort==='status'? a.status.localeCompare(b.status)||a.title.localeCompare(b.title):a.title.localeCompare(b.title));
  // The selection that source commands act on belongs to the active view. In Browse it is the
  // gallery's selection, never the Library's: a source chosen earlier in another view cannot be
  // inspected, copied or put into a summary from here.
  // The Folder screen and the earlier Browse page share one browse controller, so both act on its selection.
  const browsing=view==='folder'||view==='browse';
  const gallery=browsing? browse.selected:null;
  const commandSelected=browsing? !!gallery:!!selected;
  const folderItem=gallery?.source==='folder';
  const several=browsing&&browse.selection.length>1;
  const commandDisabled: Record<string,string>=folderItem? {
    copy: 'Folder items have no library reference yet. Register the source first.',
    'summary-select': 'Folder items cannot be summarised until they are in the library.'
  }:several? {
    copy: 'Several sources are selected. Select one source to copy its reference.',
    'summary-select': 'Several sources are selected. Select one source to add it to a summary.'
  }:{};
  // Gallery, Picture and strip and inspector actions act on the one shared browse selection and ordering.
  const browseCommands: Command[]=browsing&&browse.active? [
    ...(browse.active.locationId ? [{ id: 'browse-remember', label: 'Remember workspace', shortcut: '', run: () => void browse.workspaces.remember() }] : []),
    { id: 'browse-save-view', label: 'Save workspace view', shortcut: '', run: () => void browse.workspaces.saveView() },
    ...(browse.active.key.startsWith('saved:') ? [{ id: 'browse-reconnect', label: 'Reconnect saved workspace', shortcut: '', run: () => void browse.workspaces.reconnect(browse.active!.key.slice(6)) }] : []),
    ...(browse.mode==='picture-strip'? [{ id: 'browse-gallery',label: 'Show gallery',shortcut: '',run: () => browse.setMode('gallery') }]:[]),
    ...(browse.mode==='gallery'&&browse.selected? [{ id: 'browse-picture',label: 'Show picture and strip',shortcut: '',run: () => browse.setMode('picture-strip') }]:[]),
    ...(browse.order.length? [
      { id: 'browse-previous',label: 'Show previous source',shortcut: '',run: () => browse.move(-1) },
      { id: 'browse-next',label: 'Show next source',shortcut: '',run: () => browse.move(1) },
    ]:[]),
    ...(browse.selection.length? [
      { id: 'browse-details',label: 'Show source details',shortcut: '',run: () => browse.setInspector('details') },
      { id: 'browse-text',label: 'Show source text',shortcut: '',run: () => browse.setInspector('text') },
      { id: 'browse-process-selected', label: 'Process selected sources…', shortcut: '', context: true, run: () => { browse.registration.close(); void browse.task.open(browse.selection); } },
      { id: 'browse-register', label: 'Add selected to library…', shortcut: '', context: true, run: () => void browse.registration.start(browse.selection) },
      { id: 'browse-clear-selection',label: 'Clear selection',shortcut: '',context: true,run: browse.clearSelection },
    ]:[]),
    ...(browse.linkable&&!browse.text.link? [{ id: 'browse-link-text',label: 'Link accompanying text…',shortcut: '',context: true,run: browse.openLink }]:[]),
    ...(browse.linkable&&browse.text.link? [{ id: 'browse-unlink-text',label: 'Remove linked text',shortcut: '',context: true,run: () => void browse.unlinkText() }]:[]),
  ]:[];
  const galleryCommands: Command[]=gallery? [
    { id: 'inspect',label: 'Inspect selected source',shortcut: '',context: true,run: () => {
      if(gallery.source==='folder')
        browse.setInspector('details');
      else {
        void selectSource(gallery.catalogueId??gallery.id);
        switchView('media');
      }
    } },
    ...(gallery.source==='catalogue'? [
      { id: 'copy',label: 'Copy source reference',shortcut: '',context: true,run: () => { void navigator.clipboard.writeText(`${gallery.name} · ${gallery.kind==='image'? `${gallery.width} × ${gallery.height}`:`${Math.round(gallery.duration??0)} seconds`}`).catch(() => setError('The source reference could not be copied.')); } },
      { id: 'summary-select',label: 'Select current source for summary',shortcut: '',context: true,run: () => toggleSummary(gallery.catalogueId??gallery.id) },
    ]:[]),
  ]:[];
  const commands: Command[]=[
    { id: 'palette',label: 'Open command palette',shortcut: '',run: () => setPanel('commands') },
    { id: 'help',label: 'Show keyboard shortcuts',shortcut: '',run: () => setPanel('help') },
    { id: 'context',label: 'Show source actions',shortcut: '',run: () => setPanel('context') },
    { id: 'settings',label: 'Open settings',shortcut: '',run: () => void desktop.bridge?.openSettings?.() },
    { id: 'desktop-processing-setup',label: 'Processing setup',shortcut: '',run: () => { setPanel(current => current==='get-started'? null:current); setup.openPanel(); } },
    { id: 'search',label: 'Search all recordings',shortcut: '',run: () => { setPanel(null); requestAnimationFrame(() => queryInput.current?.focus()); } },
    { id: 'library',label: 'Find a recording',shortcut: '',run: () => { setPanel(null); setView('library'); requestAnimationFrame(() => libraryInput.current?.focus()); } },
    { id: 'view-folder',label: 'Show folder',shortcut: '',run: () => switchView('folder') },
    ...(['browse','library','research','media'] as const).map(value => ({ id: `view-${value}`,label: `Show ${value} view`,shortcut: '',run: () => switchView(value) })),
    { id: 'run',label: 'Find matching passages',shortcut: '',run: () => void search() },
    { id: 'ask',label: 'Answer from sources',shortcut: '',run: () => void startResearch('ask') },
    { id: 'clear',label: 'Clear recording filter',shortcut: '',run: () => setScope('') },
    { id: 'refresh',label: 'Refresh archive coverage',shortcut: '',run: () => void refresh() },
    { id: 'inspector',label: 'Show or hide source player',shortcut: '',run: () => browsing? browse.toggleInspector():setInspector(v => !v) },
    ...(browse.canOpen? [{ id: 'browse-open',label: 'Open folder',shortcut: '',run: () => { if(!(view==='folder'&&atStart))
          switchView(view==='browse'? 'browse':'folder');
        void browse.openFolder(); } }]:[]),
    ...(browse.active?.source==='folder'&&browse.active.discovery==='running'? [{ id: 'browse-stop',label: 'Stop looking for files',shortcut: '',run: () => void browse.stop() }]:[]),
    ...(browse.active?.source==='folder'&&browse.active.discovery==='stopped'&&!browse.active.inventoryComplete&&!browse.active.disconnected? [{ id: 'browse-resume',label: 'Resume looking for files',shortcut: '',run: () => void browse.resume() }]:[]),
    ...browseCommands,
    ...(browsing? galleryCommands:selected? [
      { id: 'inspect',label: 'Inspect selected source',shortcut: '',run: () => { setInspector(true); switchView('media'); },context: true },
      { id: 'copy',label: 'Copy source reference',shortcut: '',run: () => { void navigator.clipboard.writeText(`${selected.title} · ${selected.media_kind==='image'? `${selected.width} × ${selected.height}`:`${selected.start}–${selected.end} seconds`}`).catch(() => setError('The source reference could not be copied.')); },context: true },
      ...(selected.media_kind!=='image'? [{
        id: 'play',label: 'Play selected passage',shortcut: '',run: () => {
          if(player.current) {
            player.current.currentTime=selected.start??0;
            void player.current.play().catch(() => setError('Playback could not start. Check the original source.'));
          }
        },context: true
      }]:[]),
    ]:[]),
    ...(scope? [{ id: 'summarise-source',label: 'Summarise whole source',shortcut: '',run: () => void startResearch('summarise-source') }]:[]),
    ...(summarySelection.length? [{ id: 'summarise-selected',label: 'Summarise selected sources',shortcut: '',run: () => void startResearch('summarise-selected') }]:[]),
    ...(!browsing&&sourceId? [{ id: 'summary-select',label: 'Select current source for summary',shortcut: '',run: () => toggleSummary(sourceId),context: true }]:[]),
    ...(research.result? [
      { id: 'research-refresh',label: 'Refresh research',shortcut: '',run: () => void research.inspect(research.result!.id) },
      ...(!research.busy? [{ id: 'research-export',label: 'Save research as Markdown',shortcut: '',run: () => void research.save() }]:[]),
      ...(['queued','running'].includes(research.result.state)? [{ id: 'research-cancel',label: 'Cancel research',shortcut: '',run: () => void research.control('cancel') }]:[]),
      ...(['partial','interrupted','cancelled'].includes(research.result.state)? [{ id: 'research-resume',label: 'Resume research',shortcut: '',run: () => void research.control('resume') }]:[]),
    ]:[]),...desktop.commands,
  ];
  return {
    preferences,view,switchView,atStart,setAtStart,panel,setPanel,heading,status,recordings,visible,loading,error,setError,
    query,setQuery,queryInput,filter,setFilter,libraryInput,mediaKind,setMediaKind,mode,setMode,scope,setScope,sort,setSort,
    results,passages,selected,source,sourceId,playbackTime,setPlaybackTime,sourceLoading,selectSource,choose,coverage,searchLabel,searchSnapshot,search,busy,
    summarySelection,toggleSummary,instructions,setInstructions,startResearch,inspector,player,desktop,research,setup,commands,refresh,browse,commandSelected,commandDisabled
  };
}
export type MediaWellController=ReturnType<typeof useMediaWell>;
