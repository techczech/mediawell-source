// App-lifetime, same-user Unix socket. No engine origin, token or settings authority
// is written to disk or disclosed to the CLI. This endpoint exposes content only.
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { identifier, boundedJson, writeResearchExport, researchMarkdown, checkedDirectory, MAX_BYTES } from './mediawell-research.cjs';

// Refusals that leave the app usable without headless content access. Fixed text:
// no paths or system detail reach the shell state, logs or CLI.
export class ContentAccessUnavailable extends Error {}
const refuse=message=>{throw new ContentAccessUnavailable(message);};
// Every ResearchInput maximum, at worst-case JSON escaping (\uXXXX = 6 bytes per
// character), inside the CLI envelope: question and instructions 2,000 characters,
// agent 120 characters (envelope and input), 512 source identifiers of at most 100
// unescaped characters plus quotes and comma, and fixed keys/numbers/enums.
export const MAX_REQUEST_BYTES=6*(2000+2000+120+120)+512*(100+3)+4096;
async function privateSupport(support) {
  const stat=await checkedDirectory(support);
  if(stat.uid!==process.getuid() || stat.mode&0o022)throw new Error('MediaWell application support must be owned by this user and protected from other writers.');
}
// The socket lives in an owner-only folder. Connecting needs search permission on
// it, so no other local user can reach the socket at any point, including the
// interval between listen() and chmod(). An existing folder is never loosened or
// "repaired": another user could already hold a working directory inside it.
export const contentFolder=support=>path.join(support,'cli');
const SOCKET='socket'; // short: macOS limits socket paths to 103 bytes
async function ownerOnlyFolder(folder) {
  let stat;
  try { stat=await checkedDirectory(folder); } catch { refuse('MediaWell content access folder is not a private real folder. Remove it to let MediaWell recreate it.'); }
  if(stat.uid!==process.getuid()||(stat.mode&0o777)!==0o700)refuse('MediaWell content access folder is not owner-only. Remove it to let MediaWell recreate it.');
  return stat;
}
export async function contentDispatch(runtime,support,input) {
  if(!input || typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['action','input','id','evidence_id','agent'].includes(k)))throw new Error('Invalid content request.');
  const {action,id,evidence_id}=input;
  if(typeof action!=='string'||!['search','ask','summarise-source','summarise-selected','results','result','evidence','cancel','resume','export'].includes(action))throw new Error('Unknown content operation.');
  if(!['search','ask','summarise-source','summarise-selected','results'].includes(action)&&!identifier(id))throw new Error('Choose a saved research identifier.');
  if(action==='evidence'&&!identifier(evidence_id))throw new Error('Choose a saved evidence identifier.');
  if(runtime.state.status!=='ready')throw new Error('Start MediaWell and prepare its engine before using content commands.');
  if(action==='export') {
    await privateSupport(support);
    const directory=path.join(support,'research-exports');
    await fs.mkdir(directory,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
    await privateSupport(directory);
    const data=await researchMarkdown(runtime,id);
    await writeResearchExport(path.join(directory,id+'.md'),id,data);
    return {saved:true,artifact:'research-exports/'+id+'.md'};
  }
  let route='/api/research/', options;
  if(action==='search') {route+='search';options={method:'POST',body:input.input};}
  else if(['ask','summarise-source','summarise-selected'].includes(action)) {route+='operations';options={method:'POST',body:{...input.input,operation:action}};}
  else if(['cancel','resume'].includes(action)) {route+='results/'+id+'/control';options={method:'POST',body:{action,agent:input.agent}};}
  else route+='results'+(id?'/'+id:'')+(action==='evidence'?'/evidence/'+evidence_id:'');
  return boundedJson(await runtime.request(route,options));
}
export async function startContentBroker({support,runtime}) {
  try { await privateSupport(support); } catch { refuse('MediaWell application support is not a private real folder.'); }
  const folder=contentFolder(support), socketPath=path.join(folder,SOCKET);
  if(Buffer.byteLength(socketPath)>103)refuse('The application support path is too long for private content access.');
  await fs.mkdir(folder,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')refuse('MediaWell could not create its private content access folder.');});
  const container=await ownerOnlyFolder(folder);
  try {
    const stat=await fs.lstat(socketPath);
    if(!stat.isSocket()||stat.uid!==process.getuid()||stat.mode&0o077)refuse('An unsafe content endpoint is in the way.');
    // Never unlink another live app's endpoint. A stale socket is safe to remove
    // only after a connection has explicitly failed with ECONNREFUSED.
    await new Promise((resolve,reject)=>{const probe=http.get({socketPath,path:'/health',timeout:1500},r=>{r.resume();reject(new ContentAccessUnavailable('Another MediaWell is already providing content access.'));});probe.on('error',e=>e.code==='ECONNREFUSED'?resolve():reject(e instanceof ContentAccessUnavailable?e:new ContentAccessUnavailable('The existing content endpoint did not respond.')));probe.on('timeout',()=>probe.destroy(new ContentAccessUnavailable('The existing content endpoint did not respond.')));});
    await fs.unlink(socketPath);
  } catch(e) {if(e.code!=='ENOENT')throw e instanceof ContentAccessUnavailable?e:new ContentAccessUnavailable('The existing content endpoint could not be checked.');}
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
    if(req.method!=='POST'||req.url!=='/content'||req.headers.origin||req.headers.host!=='localhost'||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end('{}');return;}
    let bytes=0,parts=[];
    try {
      for await(const part of req){bytes+=part.length;if(bytes>MAX_REQUEST_BYTES)throw new Error();parts.push(part);}
      const result=await contentDispatch(runtime,support,JSON.parse(Buffer.concat(parts).toString('utf8')));
      const body=JSON.stringify(result);if(Buffer.byteLength(body)>MAX_BYTES)throw new Error();
      res.end(body);
    } catch {res.writeHead(409);res.end(JSON.stringify({error:'MediaWell could not complete the content command. Check its arguments, saved result, engine and destination; exports require a new filename.'}));}
  });
  server.requestTimeout=5000;server.headersTimeout=5000;
  const same=(a,b)=>a.ino===b.ino&&a.dev===b.dev;
  if(!same(container,await ownerOnlyFolder(folder)))refuse('MediaWell content access folder changed while starting.');
  await new Promise((resolve,reject)=>{server.once('error',()=>reject(new ContentAccessUnavailable('MediaWell could not open its content endpoint.')));server.listen(socketPath,resolve);});
  let owned;
  const close=async()=>{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    try {const current=await fs.lstat(socketPath);if(owned&&same(current,owned))await fs.unlink(socketPath);}catch(e){if(e.code!=='ENOENT')throw e;}
  };
  try {
    owned=await fs.lstat(socketPath);
    if(!owned.isSocket()||owned.uid!==process.getuid()||!same(container,await ownerOnlyFolder(folder)))refuse('MediaWell content endpoint could not be verified.');
    await fs.chmod(socketPath,0o600);
  } catch(error) { await close(); throw error instanceof ContentAccessUnavailable?error:new ContentAccessUnavailable('MediaWell content endpoint could not be verified.'); }
  return {socketPath,close};
}
export async function requestContent(support,input) {
  await privateSupport(support);
  const folder=contentFolder(support),socketPath=path.join(folder,SOCKET);
  let stat;
  try { await ownerOnlyFolder(folder); stat=await fs.lstat(socketPath); }
  catch(e) { const error=new Error('MediaWell content access is unavailable.');error.code='MEDIAWELL_CONTENT_UNAVAILABLE';throw error; }
  if(!stat.isSocket()||stat.uid!==process.getuid()||stat.mode&0o077||stat.nlink!==1)throw new Error('Unsafe content endpoint.');
  return new Promise((resolve,reject)=>{
    const body=JSON.stringify(input);
    const req=http.request({socketPath,path:'/content',method:'POST',headers:{Host:'localhost','Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},timeout:35000},res=>{
      const parts=[];let size=0;res.on('data',c=>{size+=c.length;if(size>MAX_BYTES)res.destroy(new Error('Content response too large.'));else parts.push(c);});res.on('error',reject);
      res.on('end',()=>{try{const value=JSON.parse(Buffer.concat(parts).toString('utf8'));if(res.statusCode!==200)throw new Error(value.error);resolve(value);}catch(e){reject(e);}});
    });req.on('error',reject);req.on('timeout',()=>req.destroy(new Error('The content command timed out. Inspect saved results before retrying.')));req.end(body);
  });
}
