import { useEffect,useRef,useState } from 'react';
import { ArrowLeft,BookOpen,Check,ExternalLink } from 'lucide-react';
import { registry,schema,makeCommandContext } from '../../shared/mediawell-shell.mjs';
import { valueOf } from '@app-patterns/settings';
import type { Command } from './session-types';
import type { MediaWellController } from './mediawell-controller';
export type ChapterId='import'|'models'|'process'|'retrieve'|'research'|'commands';
import type { ExampleKind } from './example-vaults';
export type TeachingState={
  revision: number;
  example: 'absent'|'open'|'removed';
  project: 'library'|'example';
  /** Which example is held (open or kept), null when none; absent from records written before the second example. */
  kind?: ExampleKind|null;
  hidden: boolean;
  tried: ChapterId[];
  // Native recovery text, fixed and path-free (for example after an interrupted switch).
  notice?: string;
};
export type TeachingRequest={
  action: 'open';
  /** Which example to open; the teaching example when absent. */
  kind?: ExampleKind;
}|{
  action: 'remove'|'hide'|'show';
}|{
  action: 'tried';
  chapter: ChapterId;
};
// The sensitive parcel supplies this adapter through the existing guarded bridge.
// It owns persistence and isolated example switching. No media arrays or paths cross it.
export type TeachingAdapter={
  state(): Promise<TeachingState>;
  change(request: TeachingRequest): Promise<TeachingState>;
};
/** Whether the committed teaching state is the one this request asks for. */
const asked=(request: TeachingRequest,s: TeachingState) => {
  if(request.action==='tried')
    return s.tried.includes(request.chapter);
  if(request.action==='remove')
    return s.example!=='open';
  if(request.action==='open')
    return s.example==='open'&&s.project==='example'&&(request.kind===undefined||(s.kind??'teaching')===request.kind);
  return request.action==='hide'? s.hidden:!s.hidden;
};
/** After a rejected change: the native state when it already shows the requested outcome, otherwise null. The engine may still be restarting, so a few reads. */
export async function settledState(adapter: TeachingAdapter,request: TeachingRequest,attempts=3,wait=400): Promise<TeachingState|null> {
  for(let attempt=0;attempt<attempts;attempt++) {
    try {
      const s=await adapter.state();
      return asked(request,s)? s:null;
    }
    catch { await new Promise(resolve => setTimeout(resolve,wait)); }
  }
  return null;
}
const initial: TeachingState={ revision: 0,example: 'absent',project: 'library',hidden: false,tried: [] };
export function useTeaching(app: MediaWellController) {
  const adapter=app.desktop.bridge?.teaching;
  const [state,setState]=useState<TeachingState>(initial);
  const [pending,setPending]=useState(false),[error,setError]=useState('');
  // Native records that could not be loaded leave the example unavailable; the
  // button and task progress then behave as in the unbridged demo, for this session.
  const [nativeFailed,setNativeFailed]=useState(false);
  const session=!adapter||nativeFailed;
  const [settingVisible,setSettingVisible]=useState(true);
  const [sessionHidden,setSessionHidden]=useState(false);
  const previousSetting=useRef<boolean|null>(null);
  useEffect(() => {
    let active=true;
    // The live shared Settings value is the only visibility authority when managed.
    const adopt=(s: Parameters<typeof valueOf>[0]) => {
      if(!active)
        return;
      const visible=!!valueOf(s,schema,'getStartedVisible');
      setSettingVisible(visible);
      if(previousSetting.current===false&&visible)
        setSessionHidden(false);
      previousSetting.current=visible;
    };
    const off=app.desktop.bridge?.onShellChanged?.(adopt);
    void app.desktop.bridge?.shellState?.().then(adopt).catch(() => { });
    setNativeFailed(false);
    if(adapter)
      void adapter.state().then(s => {
        if(active)
          setState(s);
      }).catch(() => {
        if(active)
          setNativeFailed(true);
      });
    return () => { active=false; off?.(); };
  },[adapter]);
  /** Resolves true once the change settled (or needs no native call); false when it was refused, failed or already pending. */
  async function change(request: TeachingRequest): Promise<boolean> {
    if(pending)
      return false;
    setError('');
    if(session) {
      if(request.action==='hide')
        setSessionHidden(true);
      else if(request.action==='show') {
        setSessionHidden(false);
        setSettingVisible(true);
      }
      else if(request.action==='tried')
        setState(s => ({ ...s,tried: [...new Set([...s.tried,request.chapter])] }));
      return true;
    }
    if (request.action === 'open' || request.action === 'remove') app.browse.registration.invalidate();
    setPending(true);
    try {
      const next=await adapter!.change(request);
      setState(next);
      // The committed state reports the shared setting at that moment; later
      // Settings changes replace it through the shell snapshot.
      setSettingVisible(!next.hidden);
      return true;
    }
    catch {
      // Removing or opening the example restarts the engine, and the answer to this request can be lost or
      // refused as a repeat while the change itself committed. The native record decides, not the rejection.
      const now=await settledState(adapter!,request);
      if(now) {
        setState(now);
        setSettingVisible(!now.hidden);
        return true;
      }
      setError('The example action did not complete. Reopen Get started to check its state, then retry.');
      return false;
    }
    finally {
      setPending(false);
    }
  }
  const commands: Command[]=[
    { id: 'get-started',label: 'Get started',shortcut: '',run: () => app.setPanel('get-started') },
    { id: 'how-it-works',label: 'How this app works',shortcut: '',run: () => { app.setPanel('get-started'); requestAnimationFrame(() => document.getElementById('mw-how')?.scrollIntoView()); } },
    { id: 'return-to-work',label: 'Return to library work',shortcut: '',run: () => app.setPanel(null) },
    { id: 'hide-get-started',label: 'Hide Get started button',shortcut: '',run: () => void change({ action: 'hide' }) },
    { id: 'show-get-started',label: 'Show Get started button again',shortcut: '',run: () => { void change({ action: 'show' }); app.setPanel('get-started'); } },
    ...(!session? [{ id: state.example==='open'? 'example-remove':'example-open',label: state.example==='open'? 'Remove example':'Open example',shortcut: '',run: () => void change({ action: state.example==='open'? 'remove':'open' }) }]:[]),
  ];
  return {
    state,pending,error,change,commands,available: !session,nativeFailed,
    visible: settingVisible&&!(session&&sessionHidden)
  };
}
export type TeachingController=ReturnType<typeof useTeaching>;
const chapters: {
  id: ChapterId;
  title: string;
  text: string;
  commands: string[];
}[]=[
    { id: 'import',title: 'Import and review media',text: 'Add audio, video or images. Review new items, duplicates, rejected files and repaired locations before confirming. Originals stay in place; ZIP imports are copied.',commands: ['desktop-import-files','desktop-import-folder','desktop-import-zip'] },
    { id: 'models',title: 'Prepare models and choose destinations',text: 'Prepare the models each role needs. In Settings, choose each role destination and review its transfers. Allow transfers explicitly. Ollama supports generation only in this preview.',commands: ['desktop-models','desktop-inference','desktop-test'] },
    { id: 'process',title: 'Process and recover',text: 'Start the queue after preparing models. Pause at a safe source boundary, then resume. Retry failures. If an original moved, add its new location to reconnect it.',commands: ['desktop-archive','desktop-process-start','desktop-process-pause','desktop-process-resume','desktop-process-retry'] },
    { id: 'retrieve',title: 'Retrieve and inspect sources',text: 'Search indexed speech or sampled visuals. Ranked matches can miss evidence. Inspect images at their original dimensions, or play cited audio and video intervals. Change views without losing your question or selection.',commands: ['search','view-library','view-media','inspect'] },
    { id: 'research',title: 'Ask, summarise and save',text: 'Ask about retrieved evidence, summarise one whole source or check several sources for a summary. Research records its original question and evidence snapshot. Check citations, omissions and uncertainty. Save the result as Markdown.',commands: ['view-research','ask','summarise-source','summarise-selected','research-export'] },
    { id: 'commands',title: 'Use commands, Settings and agent access',text: 'The palette lists every command, including unbound ones. Rebind keys in the palette or Settings. Settings has its own window. While the app runs, the mediawell content CLI offers the same typed operations: library and coverage, source details, import review and confirmation, processing, model downloads, search, research and this Get started lifecycle.',commands: ['palette','help','settings'] },
  ];
export function TeachingPage({ app,teaching }: {
  app: MediaWellController;
  teaching: TeachingController;
}) {
  const bindings=registry.bindingsOf(app.preferences.prefs.bindings);
  const all=[...app.commands,...teaching.commands];
  const context=makeCommandContext({
    selected: app.commandSelected,extraDisabled: app.commandDisabled,query: app.query,busy: app.busy,desktop: app.desktop,
    available: all.map(c => c.id==='help'? 'cheat':c.id)
  });
  const commandRows=registry.paletteList(context);
  function tryCommand(chapter: ChapterId,id: string) {
    const command=all.find(c => (c.id==='help'? 'cheat':c.id)===id);
    if(!command)
      return;
    void teaching.change({ action: 'tried',chapter });
    command.run();
  }
  return <main className="mw-teaching" aria-label="Get started">

    <div className="mw-teaching-top">
      <button onClick={() => app.setPanel(null)}>
        <ArrowLeft size={16} />Return to {app.view==='browse'? 'Browse':app.view==='library'? 'Library':app.view==='media'? 'Media':'Research Desk'}
      </button>
      <button onClick={() => void teaching.change({ action: 'hide' })}>Hide title-bar button</button>
    </div>
    <h1>
      <BookOpen size={25} />Get started with MultiWell</h1>
    <p>Work through these six tasks with your own media or explicitly open the synthetic teaching example.</p>
    <section className="mw-example">
      <h2>Synthetic teaching example</h2>
      <p>The example is separate from your library. It contains invented teaching material.</p>
      <button
        disabled={!teaching.available||teaching.pending}
        onClick={() => void teaching.change({ action: teaching.state.example==='open'? 'remove':'open' })}>
        {teaching.state.example==='open'? 'Remove example':'Open example'}
      </button>
      {!teaching.available&&!teaching.nativeFailed&&<p>The example is unavailable in this preview. Button visibility and task progress are kept for this session.</p>}
      {teaching.nativeFailed&&<p role="status">The example is unavailable because MultiWell could not open its Get started records. Hiding the button here lasts for this session; turn it off in Settings to keep it hidden. Restart MultiWell to try the records again.</p>}
      {teaching.available&&<p>Opening it switches MultiWell to the example's own catalogue; your library is untouched. Remove example deletes only the example's files and returns to your library.</p>}
      {teaching.state.notice&&<p role="status">
        {teaching.state.notice}
      </p>}
      {teaching.error&&<p role="alert">
        {teaching.error}
      </p>}
    </section>
    <p role="status">
      {teaching.state.tried.length} of 6 tasks tried</p>
    <div className="mw-chapters">
      {chapters.map(ch => <section key={ch.id}>
        <h2>
          {teaching.state.tried.includes(ch.id)&&<Check size={16} />}
          {ch.title}
        </h2>
        <p>
          {ch.text}
        </p>
        <div className="mw-chapter-commands">
          {ch.commands.map(id => {
            const registryId=id==='help'? 'cheat':id;
            const definition=registry.defs.find(d => d.id===registryId);
            const handler=all.find(c => c.id===id);
            return <button
              key={id}
              disabled={!handler||teaching.pending||!!commandRows.find(row => row.def.id===registryId)?.reason}
              onClick={() => tryCommand(ch.id,registryId)}>
              {definition?.label||handler?.label}
              <kbd>
                {bindings[registryId]||'Unassigned'}
              </kbd>
            </button>;
          })}
        </div>
      </section>)}
    </div>
    <section id="mw-how">
      <h2>How this app works</h2>
      <p>MultiWell keeps originals separate from transcripts, sampled frames, the search index and generated research. An image has dimensions and no playback time. Video search uses speech and sampled frames; it does not analyse every moment of motion.</p>
      <p>Search covers eligible indexed sources in the declared scope. Pending, failed, missing and unsupported sources are reported. Ranked retrieval is incomplete. Whole-source and selected-source summaries read the declared eligible evidence rather than only the highest ranked hits.</p>
      <p>Generated claims remain provisional. Each saved operation keeps its question, source snapshot, citations, model destination and omissions. Source changes can invalidate evidence or prevent resuming. Original source files remain the evidence.</p>
      <p>Transcription, embeddings and generation can use different destinations. Settings records the saved routes and explicit transfer consent. There is no automatic fallback. Models and connections must be prepared before processing.</p>
      <p>Settings and command bindings use one shared store. The command palette, menu and keyboard sheet show the effective keys. Choose Get started in the folder menu to open this page again. The running app provides the typed content commands listed by <code>mediawell content --help</code>; agent access depends on the available local content endpoint.</p>
      <button onClick={() => void app.desktop.bridge?.openSettings?.('onboarding')}>
        <ExternalLink size={16} />Open onboarding Settings</button>
    </section>
  </main>;
}
