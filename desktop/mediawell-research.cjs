'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(value);
const MAX_BYTES = 64 * 1024 * 1024;
async function boundedJson(response) {
  if (!response.ok) throw new Error('The local content operation was refused. Check the input, research state and engine.');
  const reader = response.body.getReader(), parts=[]; let size=0;
  try { for (;;) { const {done,value}=await reader.read(); if(done)break; size+=value.length; if(size>MAX_BYTES)throw new Error('Research exceeds the export size limit.'); parts.push(value); } }
  finally { await reader.cancel(); }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
async function checkedDirectory(directory) {
  const stat=await fs.lstat(directory);
  if(!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(directory)!==path.resolve(directory)) throw new Error('Choose a real destination folder without symbolic links.');
  return stat;
}
async function writeMarkdown(filename, markdown) {
  if(typeof markdown!=='string'||Buffer.byteLength(markdown)>MAX_BYTES||!path.isAbsolute(filename)||path.extname(filename).toLowerCase()!=='.md'||filename.includes('\0'))throw new Error('Choose a new Markdown filename.');
  const directory=path.dirname(filename), before=await checkedDirectory(directory);
  let temporary;
  try {
    temporary=path.join(directory,'.mediawell-research-'+randomBytes(12).toString('hex')+'.tmp');
    const file=await fs.open(temporary,'wx',0o600);
    try { await file.writeFile(markdown); await file.sync(); } finally { await file.close(); }
    const after=await checkedDirectory(directory);
    if(before.dev!==after.dev||before.ino!==after.ino)throw new Error('The destination folder changed.');
    // link is an atomic create-if-absent: no existing file, symlink, hardlink or
    // source can be overwritten, including a destination created during generation.
    await fs.link(temporary,filename);
  } finally { if(temporary)await fs.rm(temporary,{force:true}); }
}
async function writeResearchExport(filename, resultId, data) {
  if(!identifier(resultId) || !Array.isArray(data.assets||[]))throw new Error('Invalid research export.');
  const assets=data.assets||[], names=new Set();let size=Buffer.byteLength(data.markdown||'');
  const prepared=assets.map(asset=>{
    if(!asset || typeof asset.name!=='string'||! /^[a-f0-9]{64}\.(png|jpg)$/.test(asset.name)||typeof asset.data!=='string'||names.has(asset.name))throw new Error('Invalid research image.');
    names.add(asset.name);size+=asset.data.length;
    if(size>MAX_BYTES||asset.data.length>4*1024*1024)throw new Error('Research export exceeds its size limit.');
    const bytes=Buffer.from(asset.data,'base64');
    if(createHash('sha256').update(bytes).digest('hex')!==asset.name.slice(0,64))throw new Error('Research image identity changed.');
    return {name:asset.name,bytes};
  });
  if(!prepared.length)return writeMarkdown(filename,data.markdown);
  const parent=path.dirname(filename);await checkedDirectory(parent);
  // Refuse before creating sidecars if the Markdown destination already exists.
  try {await fs.lstat(filename);throw new Error('Choose a new Markdown filename.');}catch(e){if(e.code!=='ENOENT')throw e;}
  const directory=path.join(parent,resultId+'.assets');
  await fs.mkdir(directory,{mode:0o700});
  const owned=await fs.lstat(directory);let complete=false;
  try {
    // Images are durable before any Markdown reference to them can exist.
    for(const asset of prepared){const file=await fs.open(path.join(directory,asset.name),'wx',0o600);try{await file.writeFile(asset.bytes);await file.sync();}finally{await file.close();}}
    const folder=await fs.open(directory,'r');try{await folder.sync();}finally{await folder.close();}
    await writeMarkdown(filename,data.markdown);complete=true;
  } finally {
    if(!complete){const current=await fs.lstat(directory);if(current.ino===owned.ino&&current.dev===owned.dev)await fs.rm(directory,{recursive:true});}
  }
}
async function researchMarkdown(runtime,resultId) {
  if(!identifier(resultId))throw new Error('Choose a saved research result.');
  if(runtime.state.status!=='ready')throw new Error('Start MediaWell before saving research.');
  return boundedJson(await runtime.request('/api/research/results/'+resultId+'/markdown'));
}
async function saveResearch({runtime,dialog,window,resultId}) {
  if(!identifier(resultId))throw new Error('Choose a saved research result.');
  const options={title:'Save research as Markdown',defaultPath:resultId+'.md',filters:[{name:'Markdown',extensions:['md']}]};
  const selected=window?await dialog.showSaveDialog(window,options):await dialog.showSaveDialog(options);
  if(selected.canceled||!selected.filePath)return {saved:false};
  const data=await researchMarkdown(runtime,resultId);
  await writeResearchExport(selected.filePath,resultId,data);
  return {saved:true};
}
module.exports={writeResearchExport,identifier,boundedJson,writeMarkdown,researchMarkdown,saveResearch,checkedDirectory,MAX_BYTES};
