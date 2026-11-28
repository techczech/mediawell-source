import { useEffect,useState } from 'react';
import { ArrowUpRight,Copy,Image as ImageIcon,Play,Radio,Video } from 'lucide-react';
import { framePreviewUrl,imagePreviewUrl,stamp,type Passage } from './session-types';
import type { MediaWellController } from './mediawell-controller';
export function MediaIcon({ kind }: {
  kind: string;
}) {
  const Icon=kind==='image'? ImageIcon:kind==='audio'? Radio:Video;
  return <span className={`mw-media-icon mw-${kind}`}>
    <Icon size={16} />
  </span>;
}
export function EvidenceList({ app,items=app.results }: {
  app: MediaWellController;
  items?: Passage[];
}) {
  return <div className="mw-evidence-list">
    {items.map(p => {
      const preview = framePreviewUrl(p);
      return <button
        key={p.id}
        className={`mw-evidence-row ${p.id===app.selected?.id? 'selected':''}`}
        onClick={() => app.choose(p)}>

        {preview? <img src={preview} alt="" loading="lazy" />:<MediaIcon kind={p.media_kind} />}
        <span>
          <strong className="mw-name" title={p.title}>
            {p.title}
          </strong>
          <small>
            {p.media_kind==='image'? `Image · ${p.width??'Unknown'} × ${p.height??'Unknown'}`:`${stamp(p.start)}–${stamp(p.end)}`}
          </small>
          <span>
            {p.text||(p.media_kind==='image'? 'Visual image evidence':'Sampled visual evidence; no transcript in this interval.')}
          </span>
        </span>
      </button>;
    })}
  </div>;
}
export function SourceInspection({ app,large=false }: {
  app: MediaWellController;
  large?: boolean;
}) {
  const p=app.selected;
  const [mediaError,setMediaError]=useState(false);
  const setTime=app.setPlaybackTime;
  useEffect(() => { setMediaError(false); },[p?.id,p?.media_url]);
  useEffect(() => {
    const player=app.player.current;
    if(player&&p&&p.media_kind!=='image'&&player.readyState>=1)
      player.currentTime=p.start??0;
  },[p?.id,p?.start,large]);
  if(!p)
    return <section className="mw-source-empty">
      <MediaIcon kind={app.source?.media_kind||'video'} />
      <h2>
        {app.sourceLoading? 'Opening source…':'Choose a source'}
      </h2>
      <p>
        {app.source? `${app.source.title}: ${app.source.status}.`:'Select a library item or cited evidence to inspect its original.'}
      </p>
      {app.source?.error&&<p role="alert">
        {app.source.error}
      </p>}
    </section>;
  const missing=app.source?.source_available===false||p.source_available===false;
  const image=p.media_kind==='image';
  const sourcePassages=app.passages.filter(hit => hit.recording_id===p.recording_id);
  const frames=sourcePassages.filter(hit => hit.has_frame&&hit.frame_url);
  const seek=(hit: Passage) => { app.choose(hit); setTime(hit.start??0); };
  return <div className={`mw-inspection ${large? 'mw-inspection-large':''}`}>

    <div className="mw-source-title">
      <MediaIcon kind={p.media_kind} />
      <div>
        <h2 className="mw-name" title={p.title}>
          {p.title}
        </h2>
        <small>
          {image? `${p.width??'Unknown'} × ${p.height??'Unknown'} · ${p.mime_type||'Image'}`:`${p.media_kind} · ${p.start===null? 'Full original source':`interval ${stamp(p.start)}–${stamp(p.end)}`}`}
        </small>
      </div>
    </div>
    {missing||mediaError? <div className="error-message" role="alert">The original source is unavailable or changed. Reselect its current location using Add media.<button onClick={() => app.desktop.execute('desktop-import-files')}>Add media</button>
      <button onClick={() => void app.selectSource(p.recording_id)}>Retry source</button>
    </div>:<div className="mw-original">

      {image? <img
        className="source-image"
        src={imagePreviewUrl(p, p.recording_id, p.media_url)}
        alt={p.title}
        onError={() => setMediaError(true)} />:p.media_kind==='audio'? <audio
          ref={el => { app.player.current=el; }}
          controls
          src={p.media_url}
          preload="metadata"
          onLoadedMetadata={() => {
            if(app.player.current)
              app.player.current.currentTime=p.start??0;
          }}
          onTimeUpdate={e => setTime(e.currentTarget.currentTime)}
          onError={() => setMediaError(true)} />:<video
        ref={el => { app.player.current=el; }}
        controls
        src={p.media_url}
        preload="metadata"
        onLoadedMetadata={() => {
          if(app.player.current)
            app.player.current.currentTime=p.start??0;
        }}
        onTimeUpdate={e => setTime(e.currentTarget.currentTime)}
        onError={() => setMediaError(true)} />}
    </div>}
    <div className="mw-source-actions">

      {!image&&<button
        disabled={missing||mediaError}
        onClick={() => app.commands.find(c => c.id==='play')?.run()}>
        <Play size={14} />Play interval</button>}
      <button onClick={() => app.commands.find(c => c.id==='copy')?.run()}>
        <Copy size={14} />Copy citation</button>
      <a href={p.media_url} target="_blank" rel="noreferrer">
        <ArrowUpRight size={14} />Open original</a>
    </div>
    {image? <p className="mw-source-note">Still image · {p.width??'Unknown'} × {p.height??'Unknown'}. The original image is the evidence; its visual index is derived.</p>:<>

      {large&&<section className="mw-timeline" aria-label="Source timeline">
        <h3>Hits on this source</h3>
        <div className="mw-hit-markers">
          {app.results.filter(hit => hit.recording_id===p.recording_id&&hit.start!==null).map(hit => <button key={hit.id} aria-label={`Jump to match at ${stamp(hit.start)}`} onClick={() => seek(hit)}>
            {stamp(hit.start)}
          </button>)}
        </div>
        {frames.length>0? <div className="mw-frame-strip">
          {frames.map(frame => <button
            key={frame.id}
            aria-label={`Sampled frame at ${stamp(frame.start)}`}
            onClick={() => seek(frame)}>
            <img src={frame.frame_url!} alt="Sampled frame" />
            <span>
              {stamp(frame.start)}
            </span>
          </button>)}
        </div>:<p className="small muted">
          {p.media_kind==='audio'? 'Audio source: no frame strip.':'No sampled frames are available for this source.'}
        </p>}
      </section>}
      {!large&&<section className="mw-transcript" aria-label="Source transcript">
        <h3>Transcript <small>
          {p.transcript_source||'No transcript attribution available'}
        </small>
        </h3>
        <p>
          <time>
            {stamp(p.start)}
          </time>
          {p.text||'No speech was transcribed in this interval. Available sampled frames remain inspectable.'}
        </p>
        <p className="mw-source-note">Transcripts can contain errors. Video frames are sampled; motion between frames is not analysed.</p>
      </section>}
    </>}
    {p.sha256&&<details className="mw-provenance">
      <summary>Source provenance</summary>
      <p>SHA-256: {p.sha256}
      </p>
      <p>
        {p.transcript_source||'No transcript attribution'}
      </p>
    </details>}
  </div>;
}
