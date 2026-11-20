// Deterministic synthetic renderer fixture. Never imported by the application entry.
import { createRoot } from 'react-dom/client';
import App from './session-app';
import type { SettingsState } from '@app-patterns/settings';
import type { DesktopState } from './archive-desktop-api';
import type { Passage,Recording } from './session-types';
import type { ResearchInput,ResearchResult } from './mediawell-research';
import type { TeachingState } from './mediawell-onboarding';
import './session-styles.css';
import './archive-desktop.css';
const artwork='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"><rect width="480" height="320" fill="#eee6d4"/><circle cx="240" cy="160" r="125" fill="#286758"/><circle cx="240" cy="160" r="95" fill="#eee6d4"/><circle cx="240" cy="160" r="70" fill="#24456a"/><circle cx="240" cy="160" r="40" fill="#bc5739"/><circle cx="240" cy="160" r="20" fill="#f1bc5f"/></svg>');
const rows: Recording[]=[
  { id: 'audio',title: 'Synthetic radio discussion',media_kind: 'audio',duration: 8,width: null,height: null,mime_type: 'audio/wav',has_video: false,status: 'indexed',passages: 2,has_audio: true,transcript_source: 'Synthetic transcript',source_available: true },
  { id: 'video',title: 'Synthetic gallery visit',media_kind: 'video',duration: 8,width: 480,height: 320,mime_type: 'video/webm',has_video: true,status: 'indexed',passages: 2,has_audio: false,transcript_source: 'Synthetic transcript',source_available: true },
  { id: 'image',title: 'Synthetic artwork photograph',media_kind: 'image',duration: null,width: 480,height: 320,mime_type: 'image/heic',has_video: false,status: 'indexed',passages: 1,has_audio: false,transcript_source: null,source_available: true },
  { id: 'pending',title: 'Synthetic pending photograph',media_kind: 'image',duration: null,width: 480,height: 320,mime_type: 'image/heif',has_video: false,status: 'pending',passages: 0,has_audio: false,transcript_source: null,source_available: true },
  { id: 'failed',title: 'Synthetic missing recording',media_kind: 'audio',duration: 8,width: null,height: null,mime_type: 'audio/wav',has_video: false,status: 'error',error: 'Original source moved.',passages: 0,has_audio: true,transcript_source: null,source_available: false },
  { id: 'unsupported',title: 'Synthetic unsupported source',media_kind: 'video',duration: null,width: null,height: null,mime_type: 'video/unknown',has_video: true,status: 'unsupported',passages: 0,has_audio: null,transcript_source: null,source_available: true },
];
const passage=(id: string,n=0): Passage => {
  const r=rows.find(r => r.id===id)!;
  const row = { ...r,id: `${id}-${n}`,recording_id: id,start: r.media_kind==='image'? null:n*4,end: r.media_kind==='image'? null:n*4+4,text: r.media_kind==='image'? 'Synthetic image evidence.':n? 'The second interval describes the colour study.':'The first interval introduces the exhibition and its circles of colour.',has_frame: r.media_kind!=='audio',frame_url: r.media_kind==='audio'? null:artwork,media_url: r.media_kind==='image'? artwork:`/synthetic-${id}.`+(id==='video'? 'webm':'wav'),sha256: 'a'.repeat(64) };
  const scope = '?vault=' + '1'.repeat(32);
  return r.media_kind === 'image' ? { ...row, frame_url: '/api/frames/' + row.id + scope, media_url: '/api/media/' + id + scope } : row;
};
const coverage={ total: 6,searchable: 3,omitted: 3,pending: 1,failed: 1,ineligible: 1,media_kind: null,mode: 'combined' };
const state: DesktopState={ version: 'synthetic-engine',models: ['embedding','transcription','generation'].map(id => ({ id,name: id,purpose: id,status: 'ready',size_bytes: 100 })),settings: { inference_mode: 'local',remote_url: '',remote_consent: false,remote_token_set: false },processing_ready: true,pending_recordings: 1,job: { state: 'paused',queued: 3,completed: 1 },role_destinations: { transcription: { provider: 'local',transfers: [] },embedding: { provider: 'local',transfers: [] },generation: { provider: 'ollama',model: 'synthetic:fixture',url: 'http://127.0.0.1:11434',consent: true,transfers: ['text'] } },history: [] };
const commandListeners=new Set<(id: string) => void>();
const calls: {
  path: string;
  body?: Record<string,unknown>;
}[]=[];
const settings={ settings: {},keys: {},changes: [] } as unknown as SettingsState;
const listeners=new Set<(s: SettingsState) => void>();
let research: ResearchResult|null=null;
let empty=false,failLibrary=false,staleEvidence=false,progressReads=0,sourceFailure=false,slowCoverage=false,coverageReads=0;
let example: TeachingState={ revision: 0,example: 'absent',project: 'library',hidden: false,tried: [] };
let releaseStart: (() => void)|null=null;
let holdStart=false,teachingFailing=false;
const native: string[]=[];
window.archiveDesktop={
  version: 'synthetic-renderer',shellState: async () => settings as SettingsState&{
    version: string;
  },
  onShellChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  onCommand: listener => { commandListeners.add(listener); return () => { commandListeners.delete(listener); }; },commandContext: async () => { },
  openSettings: async (section) => { native.push(`settings:${section||''}`); return true; },
  rebindCommand: async (id,chord) => { settings.keys[id]=chord; listeners.forEach(listener => listener({ ...settings })); return { ok: true }; },
  frameCommand: async (id) => { native.push(id); },chooseSources: async (kind) => { native.push(kind); return ['/synthetic/selected-source']; },
  saveExport: async () => { native.push('export'); return { saved: true }; },
  saveResearch: async (id) => { native.push(`save:${id}`); return { saved: true }; },
};
window.fetch=(async (input,options) => {
  const path=String(input).replace(/^\/api\//,'');
  const body=options?.body? JSON.parse(String(options.body)):undefined;
  calls.push({ path,body });
  const respond=(value: unknown,status=200) => new Response(JSON.stringify(value),{ status,headers: { 'Content-Type': 'application/json' } });
  if(path==='recordings')
    return failLibrary? respond({ detail: 'Synthetic library unavailable' },503):respond(empty? []:rows);
  if(path.startsWith('status?')) {
    coverageReads++;
    if(slowCoverage)
      await new Promise(resolve => setTimeout(resolve,400));
  }
  if(path==='status'||path.startsWith('status?'))
    return respond({ recordings: empty? 0:6,indexed: 3,coverage,errors: 1,duration: 24,indexed_duration: 16,passages: 5,visual_passages: 3,silent_recordings: 1,progress: { state: 'paused' } });
  if(path==='desktop/state')
    return respond(state);
  if(path==='desktop/import/preview')
    return respond({ confirmation_id: 'synthetic-review',imported: 1,duplicate: 1,repaired: 1,rejected: 1,items: [{ ...rows[2],name: rows[2].title,action: 'import',size_bytes: 480 }],errors: [{ name: 'bad.file',reason: 'Unsupported format' }] });
  if(path==='desktop/import'||path==='desktop/import/cancel')
    return respond(path.endsWith('cancel')? { cancelled: true }:state);
  if(path==='desktop/process') {
    state.job.state=body.action==='pause'? 'paused':'processing';
    return respond(state);
  }
  if(/^recordings\/.+\/passages$/.test(path)) {
    if(sourceFailure)
      return respond({ detail: 'Synthetic source error' },404);
    const id=path.split('/')[1];
    return respond(['image','pending','failed','unsupported'].includes(id)? []:[passage(id),passage(id,1)]);
  }
  if(/^recordings\/.+\/source$/.test(path))
    return respond(passage(path.split('/')[1]));
  if(path==='research/search')
    return respond({ hits: ['audio','video','image'].map(id => passage(id)),coverage,seconds: .02 });
  if(path==='research/results')
    return respond(research? [research]:[]);
  if(path==='research/operations') {
    if(holdStart)
      await new Promise<void>(resolve => { releaseStart=resolve; });
    research={ id: 'synthetic-result',created: 1,updated: 1,state: 'running',request: body as ResearchInput,message: 'Reading the declared scope.',claims: [],evidence: [],coverage: { eligible_chunks: 3,judged_chunks: 1,indexed: 3,pending: 1,failed: 1,missing: 0,unsupported: 1,omissions: [{ source_id: 'pending',reason: 'pending' }],filtered: 1,exclusions: [{ source_id: 'unsupported',reason: 'excluded-by-media-filter' }] },provenance: { prompt_version: 'fixture/1',inference: { provider: 'ollama',destination: 'http://127.0.0.1:11434',model: { name: 'synthetic:fixture' } } } } as ResearchResult;
    return respond(research);
  }
  if(path.endsWith('/control')) {
    research!.state=body.action==='cancel'? 'cancelled':'running';
    return respond(research);
  }
  if(path.endsWith('/progress')) {
    progressReads++;
    return respond(research);
  }
  if(path.includes('/evidence/'))
    return respond({ current: !staleEvidence,passage: staleEvidence? null:passage('video',1),message: 'The original or index changed. Saved evidence is no longer current.' });
  if(path==='research/results/synthetic-result')
    return respond(research);
  return respond({ detail: `Unimplemented synthetic fixture: ${path}` },404);
}) as typeof fetch;
createRoot(document.getElementById('root')!).render(<App />);
// The Folder screen is the opening window. These checks cover the earlier pages, so they open Browse by its command
// as soon as the app has registered its command listener.
const earlierBrowse = (listeners: Set<(id: string) => void>) => {
  const open = () => { if (listeners.size) listeners.forEach(listener => listener('view-browse')); else requestAnimationFrame(open); };
  open();
};
earlierBrowse(commandListeners);
Object.assign(window,{
  mediaWellFixture: {
    calls,native,settings,rows,
    setButtonPreference: (visible: boolean) => { settings.settings.getStartedVisible = visible; listeners.forEach(listener => listener({ ...settings })); },
    coverageReads: () => coverageReads,
    update: (change: Record<string,boolean>) => { slowCoverage=change.slowCoverage??slowCoverage; empty=change.empty??empty; failLibrary=change.failLibrary??failLibrary; staleEvidence=change.staleEvidence??staleEvidence; sourceFailure=change.sourceFailure??sourceFailure; holdStart=change.holdStart??holdStart; },
    release: () => { releaseStart?.(); holdStart=false; },
    finish: () => { research!.state='complete'; research!.coverage.judged_chunks=3; research!.claims=[{ text: 'Synthetic provisional finding covering the declared evidence.',evidence_ids: ['fixture-evidence'],confidence: 'medium',uncertainty: 'Synthetic fixture only.' }]; research!.evidence=[{ id: 'fixture-evidence',source_id: 'video',passage_id: 'video-1',title: rows[1].title,media_kind: 'video',start: 4,end: 8 }]; },
    progressReads: () => progressReads,
    // Like the native adapter, visibility changes write the shared getStartedVisible
    // setting and the shell snapshot reports it; `failing` rejects later changes.
    installTeaching: (mode: 'working'|'failing-state'='working') => {
      const visible=(next: boolean) => { settings.settings.getStartedVisible=next; listeners.forEach(listener => listener({ ...settings })); };
      window.archiveDesktop!.teaching={
        state: async () => {
          if(mode==='failing-state')
            throw new Error('Get started records are unavailable.');
          return example;
        },change: async (request) => {
          if(teachingFailing)
            throw new Error('Synthetic transient native failure.');
          example={ ...example,revision: example.revision+1 };
          if(request.action==='open') {
            example.example='open';
            example.project='example';
          }
          if(request.action==='remove') {
            example.example='removed';
            example.project='library';
            visible(false);
          }
          if(request.action==='hide')
            visible(false);
          if(request.action==='show')
            visible(true);
          if(request.action==='tried')
            example.tried=[...new Set([...example.tried,request.chapter])];
          example.hidden=settings.settings.getStartedVisible===false;
          return { ...example };
        }
      };
      listeners.forEach(listener => listener({ ...settings }));
    },
    failTeaching: (value: boolean) => { teachingFailing=value; },
  }
});
