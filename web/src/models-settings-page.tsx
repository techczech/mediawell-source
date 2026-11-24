// Settings · Models (contract `models`, states available, missing and lmoff; C2, C3, C6): every model by what it is
// for, usable ones first, each saying whether it is usable now. A model already on this Mac is used as it is.
// Model files on this Mac and runnable processing are told apart. Sizes are the engine's own; nothing is totalled.
import {useEffect,useState} from 'react';
import type {DesktopModelRow,OfferedModel,Shelf,Service} from './tasks-api';
import {shelfBridge,gigabytes,MW_NAMES} from './tasks-api';
import {KeyDialog} from './model-shelf';
import type {DesktopState} from './archive-desktop-api';
import { RecognitionModelSettings, type RecognitionModelsBridge } from './recognition-model-settings';
import { PolyscriptorSettings, type PolyscriptorBridge } from './polyscriptor-settings';
import { TranskribusSettings, type TranskribusBridge } from './transkribus-settings';
import './models-settings-page.css';
declare global {interface Window {mediawellModels:{action(action:'list'|'download'|'cancel'|'remove',id?:string):Promise<DesktopState>; recognition?: RecognitionModelsBridge; polyscriptor?: PolyscriptorBridge; transkribus?: TranskribusBridge}}}

type Purpose = 'pictures'|'text'|'search'|'speech';
export const PURPOSES: {id:Purpose; title:string; says:string}[] = [
  {id:'pictures',title:'Pictures, scanned pages and text',says:'Describe pictures, read scanned text, list topics and answer from sources.'},
  {id:'text',title:'Text and documents',says:'Work with the words of text files, documents and PDFs.'},
  {id:'search',title:'Search by meaning',says:'Find items by what they are about. Writes nothing to the record.'},
  {id:'speech',title:'Speech to text',says:'Turn recordings into text with times.'},
];
const OWN_PURPOSE: Record<string,Purpose> = {generation:'pictures',embedding:'search',transcription:'speech'};
/** One row: a model, whether it is usable now, and its purpose. */
export type ModelLine = {key:string; purpose:Purpose; name:string; usable:boolean; says:string; own?:DesktopModelRow; offer?:OfferedModel};
export function modelLines(models:DesktopModelRow[], offered:OfferedModel[]): ModelLine[] {
  const lines: ModelLine[] = models.map(row => {
    const name = MW_NAMES[row.id] ?? row.name;
    const usable = row.status==='ready' && row.packages_ready!==false;
    const says = usable ? 'Available on this Mac'
      : row.status==='ready' ? `Model files are on this Mac; the processing packages that run it are not ready${row.package_detail ? `: ${row.package_detail}` : ''}`
      : row.status==='downloading' ? `Downloading · ${gigabytes(row.downloaded_bytes??0)} transferred so far`
      : row.status==='error' ? 'Download failed. Check the network and free space, then try again.'
      : 'Not on this Mac yet';
    return {key:`multiwell:${row.id}`, purpose:OWN_PURPOSE[row.id] ?? 'pictures', name, usable, says, own:row};
  });
  for (const offer of offered.filter(entry => ['lmstudio', 'ollama'].includes(entry.source)))
    lines.push({key:`${offer.source}:${offer.id}`, purpose:offer.reads.includes('image') ? 'pictures' : 'text', name:offer.name, usable:!offer.issue, says:offer.issue ?? 'Available on this Mac', offer});
  return lines;
}

export function ModelsSettingsPage({ addEngine = false, addRecognitionApi = false }: { addEngine?: boolean; addRecognitionApi?: boolean } = {}) {
  const [models,setModels]=useState<DesktopModelRow[]>([]),[shelf,setShelf]=useState<Shelf|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[confirm,setConfirm]=useState<string|null>(null),[adding,setAdding]=useState<Service|null>(null);
  const load=async()=>{const [state,offers]=await Promise.all([window.mediawellModels.action('list'),shelfBridge()!.list()]);setModels(state.models as DesktopModelRow[]);setShelf(offers);};
  useEffect(()=>{let alive=true;const read=()=>{if(alive)void load().catch(e=>{if(alive)setError(String(e));});};read();const timer=setInterval(read,3000);return()=>{alive=false;clearInterval(timer);};},[]);
  const act=async(work:()=>Promise<unknown>)=>{if(busy)return;setBusy(true);setError('');try{await work();await load();}catch(e){setError(String(e));}finally{setBusy(false);}};
  const lines=modelLines(models,shelf?.models??[]);
  const lmOff=!!shelf?.states.lmstudio && shelf.states.lmstudio!=='running';
  const ownAction=(model:DesktopModelRow)=>confirm===model.id ? <><p>Remove the shared cached model? Other tools may need to download it again. Records stay in place.</p><button disabled={busy} onClick={()=>void act(async()=>{await window.mediawellModels.action('remove',model.id);setConfirm(null);})}>Remove model</button><button onClick={()=>setConfirm(null)}>Keep model</button></>
    : model.status==='ready' ? <button disabled={busy} onClick={()=>setConfirm(model.id)}>Remove…</button>
    : model.status==='downloading' ? <button disabled={busy} onClick={()=>void act(()=>window.mediawellModels.action('cancel',model.id))}>Cancel download</button>
    : <button disabled={busy} onClick={()=>void act(()=>window.mediawellModels.action('download',model.id))}>Get · {gigabytes(model.size_bytes)}</button>;
  return <section className="mediawell-connection mw-models-page"><h2>Models</h2><p>Models already on this Mac are used as they are; nothing is set up again. Each row says whether the model can run now: model files on this Mac alone do not prove the processing packages are ready.</p>{error&&<p role="alert">{error}</p>}
    {lmOff&&<p className="mw-model-note" role="status">LM Studio not running: built-in models remain available.</p>}
    {PURPOSES.map(purpose=>{const rows=lines.filter(line=>line.purpose===purpose.id).sort((a,b)=>Number(b.usable)-Number(a.usable));
      return rows.length>0&&<section className="mw-model-purpose" key={purpose.id} data-purpose={purpose.id}><h3>{purpose.title}</h3><p>{purpose.says}</p>
        {rows.map(line=><article className="mw-model-setting" key={line.key} data-usable={line.usable}>
          <div>
            <b>{line.name}</b>
            <small>{line.offer ? line.offer.source === 'ollama' ? 'Ollama · ' : 'LM Studio · ' : 'MultiWell · '}{line.says}</small>
            {line.own?.licence && <small>Licence {line.own.licence}.{['absent','error'].includes(line.own.status) && ' Choosing Get accepts this licence.'}</small>}
          </div>
          {line.own && ownAction(line.own)}
        </article>)}
      </section>;})}
    {window.mediawellModels.recognition && <RecognitionModelSettings api={window.mediawellModels.recognition} />}
    {window.mediawellModels.polyscriptor && <PolyscriptorSettings api={window.mediawellModels.polyscriptor} startAdding={addEngine} />}
    {window.mediawellModels.transkribus && <TranskribusSettings api={window.mediawellModels.transkribus} startAdding={addRecognitionApi} />}
    <h3>External services</h3><p>Local only is on by default for each vault. Adding a key does not authorise sending items; each external run asks separately.</p>{shelf?.services.map(service=><article className="mw-model-setting" key={service.id}><b>{service.company}</b><span>{service.key?'Key saved in macOS Keychain':'No key saved'}</span>{service.key?<button disabled={busy} onClick={()=>void act(async()=>{const answer=await shelfBridge()!.removeKey(service.id);if(!answer.ok)throw Error(answer.error??'Key could not be removed.');})}>Remove key</button>:<button disabled={busy} onClick={()=>setAdding(service)}>Add key…</button>}</article>)}
    {adding&&<KeyDialog service={adding} onClose={()=>setAdding(null)} onSaved={()=>{setAdding(null);void act(load);}}/>}
  </section>;
}
