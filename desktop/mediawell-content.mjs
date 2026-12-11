// App-lifetime, same-user Unix socket. No engine origin, token or settings authority
// is written to disk or disclosed to the CLI. This endpoint exposes content only.
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { identifier, boundedJson, writeResearchExport, researchMarkdown, checkedDirectory, MAX_BYTES } from './mediawell-research.cjs';
import { TeachingRefused, TEACHING_CHANGE_MS } from './mediawell-teaching.mjs';
import { BROWSE_ACTIONS, BROWSE_LIMITS } from './mediawell-browse.mjs';

// Refusals that leave the app usable without headless content access. Fixed text:
// no paths or system detail reach the shell state, logs or CLI.
export class ContentAccessUnavailable extends Error {}
const refuse=message=>{throw new ContentAccessUnavailable(message);};
// Every ResearchInput maximum, at worst-case JSON escaping (\uXXXX = 6 bytes per
// character), inside the CLI envelope: question and instructions 2,000 characters,
// agent 120 characters (envelope and input), 512 source identifiers of at most 100
// unescaped characters plus quotes and comma, and fixed keys/numbers/enums.
const RESEARCH_REQUEST_BYTES=6*(2000+2000+120+120)+512*(100+3)+4096;
// An import preview names at most 32 absolute paths of at most 1,023 UTF-8 bytes
// (macOS PATH_MAX), each escaping to at most six JSON bytes per character.
export const MAX_IMPORT_PATHS=32, MAX_PATH_BYTES=1023;
const IMPORT_REQUEST_BYTES=MAX_IMPORT_PATHS*(6*MAX_PATH_BYTES+3)+6*120+4096;
export const MAX_REQUEST_BYTES=Math.max(RESEARCH_REQUEST_BYTES,IMPORT_REQUEST_BYTES);
const RESEARCH=['search','ask','summarise-source','summarise-selected','results','result','evidence','cancel','resume','export'];
// Desktop content operations reuse the engine's typed routes and DTOs, exactly as the
// managed window calls them. No route, URL, SQL or filesystem location is caller-chosen.
const DESKTOP=['library','coverage','source','passages','import-analyse','import-preview','import-confirm','import-cancel','process','processing-state','model-download','model-cancel','teaching-state','teaching'];
// Processing setup: the same typed operations as the window (mediawell-runtime-setup.mjs).
const SETUP=['runtime-setup'];
const SELECTIONS='selection-list';
// Folder browsing (mediawell-browse.mjs): `browse-open` is the CLI's one explicit folder
// grant; every other browse operation takes issued references only.
export const CONTENT_ACTIONS=[...RESEARCH,...DESKTOP,...SETUP,SELECTIONS,...BROWSE_ACTIONS];
const MEDIA_KINDS=['audio','video','image'], MODES=['text','frame','combined'], PROCESS=['start','pause','resume','reindex'], MODELS=['embedding','transcription','generation'];
const MEDIA_EXTENSIONS=['mp4','mov','mkv','webm','m4v','avi','mp3','wav','m4a','flac','ogg','aac','jpg','jpeg','png','webp','gif','bmp','tif','tiff','heic','heif'];
export const IMPORT_EXTENSIONS=[...MEDIA_EXTENSIONS,'zip'];

export async function chooseImportSources(dialog, window, kind) {
  const properties = kind === 'folder' ? ['openDirectory'] : ['openFile', ...(kind === 'files' ? ['multiSelections'] : [])];
  const filters = kind === 'folder' ? [] : kind === 'archive' ? [{ name: 'ZIP archive', extensions: ['zip'] }] : [{ name: 'Audio, video and images', extensions: MEDIA_EXTENSIONS }];
  const result = await dialog.showOpenDialog(window, { title: kind === 'folder' ? 'Choose media folder' : kind === 'archive' ? 'Choose media archive' : 'Choose media', properties, filters });
  if (result.canceled) return [];
  if (result.filePaths.length > 10_000) throw new Error('Choose fewer recordings at once.');
  for (const filename of result.filePaths) {
    if (!path.isAbsolute(filename) || filename.includes('\0')) throw new Error('The selected path is invalid.');
    const stat = await fs.stat(filename);
    if (kind === 'folder' ? !stat.isDirectory() : !stat.isFile()) throw new Error('Select a supported recording or folder.');
    if (kind !== 'folder' && !filters[0].extensions.includes(path.extname(filename).slice(1).toLowerCase())) throw new Error('Select a supported media file or ZIP archive.');
  }
  return result.filePaths;
}

const CONFIRMATION=/^[a-f0-9]{48}$/;
const agentName=value=>value===undefined||typeof value==='string'&&value.length>0&&value.length<=120&&!/[\u0000-\u001f\u007f]/.test(value);
const only=(value,keys)=>value===undefined||value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>keys.includes(k));
// Read-only metadata only: playback/image routes need the window's engine session.
// Exactly the current public source/passage fields minus their media routes, so a
// field added to the engine DTO later reaches the CLI only when listed here.
export const SOURCE_FIELDS=['id','recording_id','title','media_kind','duration','width','height','mime_type','size_bytes','status','sha256','source_name','start','end','text','transcript_source','has_frame','source_available'];
export const PASSAGE_FIELDS=['id','recording_id','title','start','end','text','media_kind','duration','width','height','mime_type','source_available','has_frame','transcript_source'];
const metadata=(value,fields)=>{if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Invalid catalogue response.');return Object.fromEntries(fields.filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]]));};
// The CLI's named absolute paths authorise only an import preview: never a source,
// media, export or removal lookup. Mutation still needs that preview's confirmation.
export async function previewPaths(paths) {
  if(!Array.isArray(paths)||!paths.length||paths.length>MAX_IMPORT_PATHS||new Set(paths).size!==paths.length)throw new Error('Name between 1 and 32 distinct import paths.');
  for(const value of paths) {
    if(typeof value!=='string'||!path.isAbsolute(value)||value.includes('\0')||Buffer.byteLength(value)>MAX_PATH_BYTES||path.normalize(value)!==value||value==='/'||value.endsWith('/'))throw new Error('Use absolute, normalised import paths.');
    const stat=await fs.lstat(value);
    if(stat.isSymbolicLink()||!(stat.isDirectory()||stat.isFile()&&IMPORT_EXTENSIONS.includes(path.extname(value).slice(1).toLowerCase())))throw new Error('Select supported media files, a folder or a ZIP archive.');
  }
  return paths;
}
async function privateSupport(support) {
  const stat=await checkedDirectory(support);
  if(stat.uid!==process.getuid() || stat.mode&0o022)throw new Error('MultiWell application support must be owned by this user and protected from other writers.');
}
// The socket lives in an owner-only folder. Connecting needs search permission on
// it, so no other local user can reach the socket at any point, including the
// interval between listen() and chmod(). An existing folder is never loosened or
// "repaired": another user could already hold a working directory inside it.
export const contentFolder=support=>path.join(support,'cli');
const SOCKET='socket'; // short: macOS limits socket paths to 103 bytes
async function ownerOnlyFolder(folder) {
  let stat;
  try { stat=await checkedDirectory(folder); } catch { refuse('MultiWell content access folder is not a private real folder. Remove it to let MultiWell recreate it.'); }
  if(stat.uid!==process.getuid()||(stat.mode&0o777)!==0o700)refuse('MultiWell content access folder is not owner-only. Remove it to let MultiWell recreate it.');
  return stat;
}
export async function contentDispatch(runtime,support,input,teaching=null,setup=null,browse=null,tasks=null) {
  if(!input || typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['action','input','id','evidence_id','agent'].includes(k)))throw new Error('Invalid content request.');
  const {action,id,evidence_id}=input;
  if(typeof action!=='string'||!CONTENT_ACTIONS.includes(action))throw new Error('Unknown content operation.');
  if (action === SELECTIONS) {
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) || evidence_id !== undefined || input.input !== undefined || !agentName(input.agent))
      throw new Error('Invalid content request.');
    if (!tasks) throw new Error('Selections are unavailable.');
    return leased(setup?.lease ?? teaching, () => tasks.listSelections(id));
  }
  if(action==='runtime-setup') {
    // Not under the content lease: an activation takes the exclusive boundary itself.
    if(id!==undefined||evidence_id!==undefined||!agentName(input.agent))throw new Error('Invalid content request.');
    if(!setup)throw new Error('Runtime preparation is unavailable.');
    return setup.respond(input.input);
  }
  if(DESKTOP.includes(action))return desktopDispatch(runtime,input,teaching,setup);
  if(BROWSE_ACTIONS.includes(action)) {
    if(id!==undefined||evidence_id!==undefined||!agentName(input.agent))throw new Error('Invalid content request.');
    const refused=message=>{const error=new Error(message);error.name='BrowseRefused';return error;};
    // Browse envelopes are smaller than the socket's research/import maximum.
    if(Buffer.byteLength(JSON.stringify(input))>BROWSE_LIMITS.request)throw refused('The browse request exceeds its size limit.');
    if(!browse)throw refused('Folder browsing is unavailable.');
    return leased(setup?.lease??teaching,()=>browse.dispatch({action,input:input.input}));
  }
  if(!['search','ask','summarise-source','summarise-selected','results'].includes(action)&&!identifier(id))throw new Error('Choose a saved research identifier.');
  if(action==='evidence'&&!identifier(evidence_id))throw new Error('Choose a saved evidence identifier.');
  if(runtime.state.status!=='ready')throw new Error('Start MultiWell and prepare its engine before using content commands.');
  return leased(setup?.lease??teaching,async()=>{
    if(action==='export') {
      await privateSupport(support);
      // Results from the teaching example never share a filename with library results.
      const example=teaching?.project()==='example';
      let directory=path.join(support,'research-exports');
      await fs.mkdir(directory,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
      await privateSupport(directory);
      if(example) { directory=path.join(directory,'example'); await fs.mkdir(directory,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;}); await privateSupport(directory); }
      const data=await researchMarkdown(runtime,id);
      await writeResearchExport(path.join(directory,id+'.md'),id,data);
      return {saved:true,artifact:'research-exports/'+(example?'example/':'')+id+'.md'};
    }
    let route='/api/research/', options;
    if(action==='search') {route+='search';options={method:'POST',body:input.input};}
    else if(['ask','summarise-source','summarise-selected'].includes(action)) {route+='operations';options={method:'POST',body:{...input.input,operation:action}};}
    else if(['cancel','resume'].includes(action)) {route+='results/'+id+'/control';options={method:'POST',body:{action,agent:input.agent}};}
    else route+='results'+(id?'/'+id:'')+(action==='evidence'?'/evidence/'+evidence_id:'');
    return boundedJson(await runtime.request(route,options));
  });
}
// Content commands hold the active-project lease: none runs while the app switches
// between the library and the teaching example, and a switch waits for none.
const leased=(owner,work)=>owner?owner.guard(work):work();
async function desktopDispatch(runtime,request,teaching,setup=null) {
  const {action,id,input,agent,evidence_id}=request;
  if(evidence_id!==undefined||!agentName(agent))throw new Error('Invalid content request.');
  const needsId=['source','passages','import-confirm','import-cancel'].includes(action);
  if(needsId!==(id!==undefined))throw new Error('Invalid content request.');
  if(['source','passages'].includes(action)&&!identifier(id))throw new Error('Choose a catalogue source identifier.');
  if(['import-confirm','import-cancel'].includes(action)&&(typeof id!=='string'||!CONFIRMATION.test(id)))throw new Error('Use the confirmation identifier from an import preview.');
  const inputKeys={library:['media_kind'],coverage:['mode','media_kind','source'],'import-analyse':['paths'],'import-preview':['paths'],process:['action'],'model-download':['id','licence'],'model-cancel':['id'],teaching:['action','chapter','kind']}[action]||[];
  if(!only(input,inputKeys)||!inputKeys.length&&input!==undefined)throw new Error('Invalid content request.');
  const value=input||{};
  if(value.media_kind!==undefined&&!MEDIA_KINDS.includes(value.media_kind)||value.mode!==undefined&&!MODES.includes(value.mode)||value.source!==undefined&&!identifier(value.source))throw new Error('Invalid content scope.');
  if(action==='process'&&!PROCESS.includes(value.action))throw new Error('Choose start, pause, resume or reindex.');
  if(['model-download','model-cancel'].includes(action)&&!MODELS.includes(value.id))throw new Error('Choose a model from the catalogue.');
  if(action==='model-download'&&(typeof value.licence!=='string'||!value.licence||value.licence.length>64))throw new Error('Accept the model licence by name.');
  if(action.startsWith('teaching')) {
    if(!teaching)throw new Error('Get started records are unavailable.');
    if(action==='teaching-state')return teaching.state();
    return teaching.change(value,{agent:agent??null});
  }
  if(['import-analyse','import-preview'].includes(action))await previewPaths(value.paths);
  if(runtime.state.status!=='ready')throw new Error('Start MultiWell and prepare its engine before using content commands.');
  const query=Object.entries({mode:value.mode,media_kind:value.media_kind,recording_id:value.source}).filter(([,v])=>v!==undefined);
  const get=route=>runtime.request(route);
  const post=(route,body)=>runtime.request(route,{method:'POST',body});
  return leased(setup?.lease??teaching,async()=>{
    switch(action) {
      case 'library': return boundedJson(await get('/api/recordings'+(value.media_kind?'?media_kind='+value.media_kind:'')));
      case 'coverage': return boundedJson(await get('/api/status'+(query.length?'?'+new URLSearchParams(query):'')));
      case 'source': return metadata(await boundedJson(await get('/api/recordings/'+id+'/source')),SOURCE_FIELDS);
      case 'passages': { const rows=await boundedJson(await get('/api/recordings/'+id+'/passages')); if(!Array.isArray(rows))throw new Error(); return rows.map(row=>metadata(row,PASSAGE_FIELDS)); }
      case 'import-analyse': return boundedJson(await post('/api/desktop/import/analyse',{paths:value.paths}));
      case 'import-preview': return boundedJson(await post('/api/desktop/import/preview',{paths:value.paths}));
      case 'import-confirm': return boundedJson(await post('/api/desktop/import',{confirmation_id:id}));
      case 'import-cancel': return boundedJson(await post('/api/desktop/import/cancel',{confirmation_id:id}));
      case 'process': return boundedJson(await post('/api/desktop/process',{action:value.action}));
      case 'processing-state': return boundedJson(await get('/api/desktop/state'));
      case 'model-cancel': return boundedJson(await post('/api/desktop/models/cancel',{id:value.id}));
      case 'model-download': {
        // The same explicit licence acceptance the Models panel requires, by name.
        const state=await boundedJson(await get('/api/desktop/state'));
        const model=Array.isArray(state?.models)?state.models.find(row=>row?.id===value.id):null;
        if(!model||model.licence&&model.licence!==value.licence)throw new Error('Read and accept this model licence first.');
        return boundedJson(await post('/api/desktop/models/download',{id:value.id}));
      }
    }
    throw new Error('Unknown content operation.');
  });
}
export async function startContentBroker({support,runtime,teaching=null,setup=null,browse=null,tasks=null}) {
  try { await privateSupport(support); } catch { refuse('MultiWell application support is not a private real folder.'); }
  const folder=contentFolder(support), socketPath=path.join(folder,SOCKET);
  if(Buffer.byteLength(socketPath)>103)refuse('The application support path is too long for private content access.');
  await fs.mkdir(folder,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')refuse('MultiWell could not create its private content access folder.');});
  const container=await ownerOnlyFolder(folder);
  try {
    const stat=await fs.lstat(socketPath);
    if(!stat.isSocket()||stat.uid!==process.getuid()||stat.mode&0o077)refuse('An unsafe content endpoint is in the way.');
    // Never unlink another live app's endpoint. A stale socket is safe to remove
    // only after a connection has explicitly failed with ECONNREFUSED.
    await new Promise((resolve,reject)=>{const probe=http.get({socketPath,path:'/health',timeout:1500},r=>{r.resume();reject(new ContentAccessUnavailable('Another MultiWell is already providing content access.'));});probe.on('error',e=>e.code==='ECONNREFUSED'?resolve():reject(e instanceof ContentAccessUnavailable?e:new ContentAccessUnavailable('The existing content endpoint did not respond.')));probe.on('timeout',()=>probe.destroy(new ContentAccessUnavailable('The existing content endpoint did not respond.')));});
    await fs.unlink(socketPath);
  } catch(e) {if(e.code!=='ENOENT')throw e instanceof ContentAccessUnavailable?e:new ContentAccessUnavailable('The existing content endpoint could not be checked.');}
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
    if(req.method!=='POST'||req.url!=='/content'||req.headers.origin||req.headers.host!=='localhost'||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end('{}');return;}
    let bytes=0,parts=[];
    try {
      for await(const part of req){bytes+=part.length;if(bytes>MAX_REQUEST_BYTES)throw new Error();parts.push(part);}
      const result=await contentDispatch(runtime,support,JSON.parse(Buffer.concat(parts).toString('utf8')),teaching,setup,browse,tasks);
      const body=JSON.stringify(result);if(Buffer.byteLength(body)>MAX_BYTES)throw new Error();
      res.end(body);
    } catch(error) {
      // Get started refusals are fixed, path-free text; everything else stays generic.
      res.writeHead(409);res.end(JSON.stringify({error:error?.name==='TeachingRefused'||error?.name==='RuntimeSetupRefused'||error?.name==='BrowseRefused'||error instanceof TeachingRefused?error.message:'MultiWell could not complete the content command. Check its arguments, saved result, engine and destination; exports require a new filename.'}));
    }
  });
  server.requestTimeout=5000;server.headersTimeout=5000;
  const same=(a,b)=>a.ino===b.ino&&a.dev===b.dev;
  if(!same(container,await ownerOnlyFolder(folder)))refuse('MultiWell content access folder changed while starting.');
  await new Promise((resolve,reject)=>{server.once('error',()=>reject(new ContentAccessUnavailable('MultiWell could not open its content endpoint.')));server.listen(socketPath,resolve);});
  let owned;
  const close=async()=>{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    try {const current=await fs.lstat(socketPath);if(owned&&same(current,owned))await fs.unlink(socketPath);}catch(e){if(e.code!=='ENOENT')throw e;}
  };
  try {
    owned=await fs.lstat(socketPath);
    if(!owned.isSocket()||owned.uid!==process.getuid()||!same(container,await ownerOnlyFolder(folder)))refuse('MultiWell content endpoint could not be verified.');
    await fs.chmod(socketPath,0o600);
  } catch(error) { await close(); throw error instanceof ContentAccessUnavailable?error:new ContentAccessUnavailable('MultiWell content endpoint could not be verified.'); }
  return {socketPath,close};
}
// Get started changes can legitimately run as long as their own bounded switch,
// seed import and rollback; a timeout there is ambiguous, so the caller is told to
// read the committed state rather than retry blindly.
const CONTENT_TIMEOUT_MS=35_000, TEACHING_TIMEOUT_MS=TEACHING_CHANGE_MS+15_000;
export const contentTimeout=input=>String(input?.action).startsWith('teaching')||input?.action==='runtime-setup'&&input?.input?.operation==='activate'?TEACHING_TIMEOUT_MS:CONTENT_TIMEOUT_MS;
export async function requestContent(support,input) {
  await privateSupport(support);
  const folder=contentFolder(support),socketPath=path.join(folder,SOCKET);
  let stat;
  try { await ownerOnlyFolder(folder); stat=await fs.lstat(socketPath); }
  catch(e) { const error=new Error('MultiWell content access is unavailable.');error.code='MEDIAWELL_CONTENT_UNAVAILABLE';throw error; }
  if(!stat.isSocket()||stat.uid!==process.getuid()||stat.mode&0o077||stat.nlink!==1)throw new Error('Unsafe content endpoint.');
  return new Promise((resolve,reject)=>{
    const body=JSON.stringify(input);
    const timeout=contentTimeout(input);
    const req=http.request({socketPath,path:'/content',method:'POST',headers:{Host:'localhost','Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},timeout},res=>{
      const parts=[];let size=0;res.on('data',c=>{size+=c.length;if(size>MAX_BYTES)res.destroy(new Error('Content response too large.'));else parts.push(c);});res.on('error',reject);
      res.on('end',()=>{try{const value=JSON.parse(Buffer.concat(parts).toString('utf8'));if(res.statusCode!==200){const error=new Error(typeof value.error==='string'?value.error.slice(0,400):'Refused.');error.code='MEDIAWELL_CONTENT_REFUSED';throw error;}resolve(value);}catch(e){reject(e);}});
    });req.on('error',reject);req.on('timeout',()=>{const error=new Error(String(input?.action).startsWith('teaching')?'The Get started change may still be finishing. Run mediawell content teaching state to see what was committed before retrying.':'The content command timed out. Inspect saved results before retrying.');error.code='MEDIAWELL_CONTENT_TIMEOUT';req.destroy(error);});req.end(body);
  });
}
