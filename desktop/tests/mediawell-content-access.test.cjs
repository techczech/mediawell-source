'use strict';
// Review repairs: owner-only socket folder before listen, request envelope covering every
// typed maximum, optional broker refusal, and durable export images before Markdown.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const fixture = async fn => { const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mw-c-'))); try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); } };
const recorder = () => { const seen=[]; return { seen, runtime:{ state:{status:'ready'}, request:async(route,options)=>{ seen.push({route,options}); return new Response(JSON.stringify({id:'research-one',state:'queued'})); } } }; };

test('content socket is only ever bound inside an owner-only folder', async () => fixture(async dir => {
  const { startContentBroker } = await import('../mediawell-content.mjs');
  // Support may be traversable by others (only writes are barred); the socket must not be.
  const support = path.join(dir,'s'); await fs.mkdir(support); await fs.chmod(support,0o755);
  const listen = net.Server.prototype.listen, modes=[];
  net.Server.prototype.listen = function(target,...rest) {
    if (typeof target === 'string') modes.push(fss.lstatSync(path.dirname(target)).mode & 0o777);
    return listen.call(this,target,...rest);
  };
  let broker;
  try { broker = await startContentBroker({support,runtime:recorder().runtime}); }
  finally { net.Server.prototype.listen = listen; }
  try {
    assert.deepEqual(modes,[0o700]);
    assert.equal(path.dirname(broker.socketPath),path.join(support,'cli'));
    assert.equal((await fs.lstat(broker.socketPath)).mode&0o777,0o600);
  } finally { await broker.close(); }
  await assert.rejects(fs.lstat(broker.socketPath),{code:'ENOENT'});
}));

test('an existing permissive or symlinked content folder is refused, not repaired', async () => fixture(async dir => {
  const { startContentBroker, ContentAccessUnavailable } = await import('../mediawell-content.mjs');
  const support = path.join(dir,'s'); await fs.mkdir(support,{mode:0o700});
  const folder = path.join(support,'cli');
  await fs.mkdir(folder); await fs.chmod(folder,0o755);
  await assert.rejects(startContentBroker({support,runtime:recorder().runtime}),ContentAccessUnavailable);
  assert.equal((await fs.stat(folder)).mode&0o777,0o755);
  assert.deepEqual(await fs.readdir(folder),[]);
  await fs.rmdir(folder);
  const elsewhere = path.join(dir,'elsewhere'); await fs.mkdir(elsewhere,{mode:0o700}); await fs.symlink(elsewhere,folder);
  await assert.rejects(startContentBroker({support,runtime:recorder().runtime}),ContentAccessUnavailable);
  assert.deepEqual(await fs.readdir(elsewhere),[]);
  // The CLI side reports unavailability distinctly rather than following the link.
  const { requestContent } = await import('../mediawell-content.mjs');
  await assert.rejects(requestContent(support,{action:'results'}),{code:'MEDIAWELL_CONTENT_UNAVAILABLE'});
}));

test('socket accepts the largest valid typed request and still refuses an oversized one', async () => fixture(async dir => {
  const { startContentBroker, requestContent, MAX_REQUEST_BYTES } = await import('../mediawell-content.mjs');
  const support = path.join(dir,'s'); await fs.mkdir(support,{mode:0o700});
  const { seen, runtime } = recorder();
  const broker = await startContentBroker({support,runtime});
  try {
    // ResearchInput maxima: 2,000-character question and instructions, 120-character
    // agent, 512 distinct 100-character identifiers. Control characters are valid text
    // and each JSON-escapes to six bytes, the worst case.
    const ids = Array.from({length:512},(_,n)=>('s'+String(n).padStart(4,'0')).padEnd(100,'x'));
    const input = { question:'\u0001'.repeat(2000), instructions:'\u0002'.repeat(2000), source_ids:ids, mode:'combined', media_kind:'image', limit:6, dimensions:768, include_frames:true, agent:'é'.repeat(119)+'"' };
    const envelope = { action:'summarise-selected', input, agent:'\\'.repeat(120) };
    const size = Buffer.byteLength(JSON.stringify(envelope));
    assert.ok(size > 32768 && size <= MAX_REQUEST_BYTES, String(size));
    assert.deepEqual(await requestContent(support,envelope),{id:'research-one',state:'queued'});
    assert.deepEqual(seen[0].options.body,{...input,operation:'summarise-selected'});
    await assert.rejects(requestContent(support,{action:'ask',input:{question:'x'.repeat(MAX_REQUEST_BYTES)}}));
    assert.equal(seen.length,1);
  } finally { await broker.close(); }
}));

test('export images are synced, with their folder, before the Markdown that references them', async () => fixture(async dir => {
  const research = require('../mediawell-research.cjs');
  const events = [], open = fs.open, link = fs.link;
  fs.open = async (file,...rest) => {
    const handle = await open(file,...rest), sync = handle.sync.bind(handle);
    handle.sync = async () => { events.push('sync '+path.basename(file)); return sync(); };
    return handle;
  };
  fs.link = async (from,to) => { events.push('link '+path.basename(to)); return link(from,to); };
  const bytes = Buffer.from('synthetic-prepared-image'), name = crypto.createHash('sha256').update(bytes).digest('hex')+'.png';
  try {
    await research.writeResearchExport(path.join(dir,'note.md'),'research-one',{markdown:'![Evidence](research-one.assets/'+name+')\n',assets:[{name,data:bytes.toString('base64')}]});
  } finally { fs.open = open; fs.link = link; }
  const at = entry => events.indexOf(entry);
  assert.ok(at('sync '+name) >= 0 && at('sync research-one.assets') > at('sync '+name), events.join(', '));
  assert.ok(at('link note.md') > at('sync research-one.assets'), events.join(', '));
  assert.deepEqual(await fs.readFile(path.join(dir,'research-one.assets',name)),bytes);
  assert.equal((await fs.stat(path.join(dir,'research-one.assets',name))).mode&0o777,0o600);
  // Exclusive create and owned cleanup are unchanged: a second export is refused whole.
  await assert.rejects(research.writeResearchExport(path.join(dir,'note.md'),'research-one',{markdown:'x\n',assets:[{name,data:bytes.toString('base64')}]}));
  assert.deepEqual(await fs.readdir(path.join(dir,'research-one.assets')),[name]);
}));

test('read-only import analysis uses the same typed content path', async () => fixture(async dir => {
  const {parseContentArgs}=await import('../mediawell-content-cli.mjs');
  const {contentDispatch}=await import('../mediawell-content.mjs');
  const source=path.join(dir,'source.png');await fs.writeFile(source,'synthetic');
  const request=parseContentArgs(['import-analyse','--path',source,'--json']);
  const calls=[];
  const runtime={state:{status:'ready'},request:async(route,options)=>{calls.push({route,options});return new Response(JSON.stringify({counts:{image:1}}));}};
  assert.deepEqual(await contentDispatch(runtime,dir,request),{counts:{image:1}});
  assert.deepEqual(calls,[{route:'/api/desktop/import/analyse',options:{method:'POST',body:{paths:[source]}}}]);
}));

test('HEIC and HEIF pass the native file selection and the typed import allowlist', async () => fixture(async dir => {
  const { chooseImportSources, contentDispatch } = await import('../mediawell-content.mjs');
  const files = [path.join(dir, 'phone.HEIC'), path.join(dir, 'second.heif')];
  for (const file of files) await fs.writeFile(file, 'synthetic media selection');
  const window = {};
  const chosen = await chooseImportSources({ async showOpenDialog(parent, options) {
    assert.equal(parent, window);
    assert.deepEqual(options.properties, ['openFile', 'multiSelections']);
    assert.ok(options.filters[0].extensions.includes('heic'));
    assert.ok(options.filters[0].extensions.includes('heif'));
    assert.ok(!options.filters[0].extensions.includes('zip'));
    return { canceled: false, filePaths: files };
  } }, window, 'files');
  assert.deepEqual(chosen, files);
  const { runtime, seen } = recorder();
  await contentDispatch(runtime, dir, { action: 'import-analyse', input: { paths: chosen } });
  assert.deepEqual(seen, [{ route: '/api/desktop/import/analyse', options: { method: 'POST', body: { paths: files } } }]);
}));

const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const cli = (support, args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['desktop/mediawell-cli.mjs', 'content', ...args], { cwd: root, env: { ...process.env, MEDIAWELL_SUPPORT: support } });
  let stdout='', stderr=''; child.stdout.on('data', c=>stdout+=c); child.stderr.on('data', c=>stderr+=c);
  child.once('error', reject); child.once('exit', code=>resolve({ code, stdout, stderr }));
});
test('headless CLI uses the running app socket, bounded typed operations and owned Markdown capture', async () => fixture(async dir => {
  const { startContentBroker } = await import('../mediawell-content.mjs');
  const support = path.join(dir,'s'); await fs.mkdir(support,{mode:0o700});
  const seen=[];
  const runtime={state:{status:'ready'},request:async(route,options)=>{
    seen.push({route,options});
    return new Response(JSON.stringify(route.endsWith('/markdown')?{markdown:'# Synthetic research\n',filename:'research-one.md'}:route.endsWith('/operations')?{id:'research-one',state:'queued',request:options.body}:{hits:[],coverage:{omitted:2}}));
  }};
  const broker=await startContentBroker({support,runtime});
  try {
    const ask=await cli(support,['ask','--query','What happened?','--source','one','--agent','test-agent','--json']);
    assert.equal(ask.code,0,ask.stderr); assert.equal(JSON.parse(ask.stdout).request.agent,'test-agent');
    assert.equal(seen[0].route,'/api/research/operations'); assert.equal(seen[0].options.body.operation,'ask');
    assert.deepEqual(seen[0].options.body.source_ids,['one']);
    const search=await cli(support,['search','--query','evidence','--json']); assert.equal(search.code,0,search.stderr);
    assert.equal(seen[1].route,'/api/research/search');
    const capture=await cli(support,['export','research-one','--json']); assert.equal(capture.code,0,capture.stderr);
    assert.equal(await fs.readFile(path.join(support,'research-exports/research-one.md'),'utf8'),'# Synthetic research\n');
    const again=await cli(support,['export','research-one','--json']); assert.equal(again.code,1);
    const before=seen.length;
    for(const args of [['result','../keys'],['ask','--url','https://external'],['ask','--query','x','--token','forbidden']]) assert.equal((await cli(support,args)).code,1);
    assert.equal(seen.length,before);
    assert.equal((await fs.stat(broker.socketPath)).mode&0o777,0o600);
    assert.deepEqual((await fs.readdir(support)).sort(),['cli','research-exports']);
    assert.equal((await fs.stat(path.join(support,'cli'))).mode&0o777,0o700);
  } finally { await broker.close(); }
  assert.equal((await cli(support,['results','--json'])).code,1);
}));
test('Markdown native save is cancellable, exclusive and refuses symlinks and hardlinks', async () => fixture(async dir => {
  const { saveResearch }=require('../mediawell-research.cjs');
  const runtime={state:{status:'ready'},request:async()=>new Response(JSON.stringify({markdown:'# Research\n'}))};
  let target=path.join(dir,'capture.md'), canceled=true;
  const dialog={showSaveDialog:async()=>({canceled,filePath:target})};
  assert.deepEqual(await saveResearch({runtime,dialog,resultId:'research-one'}),{saved:false});
  canceled=false; assert.deepEqual(await saveResearch({runtime,dialog,resultId:'research-one'}),{saved:true});
  await assert.rejects(()=>saveResearch({runtime,dialog,resultId:'research-one'}));
  target=path.join(dir,'link.md'); await fs.symlink(path.join(dir,'capture.md'),target);
  await assert.rejects(()=>saveResearch({runtime,dialog,resultId:'research-one'}));
  target=path.join(dir,'hard.md'); await fs.link(path.join(dir,'capture.md'),target);
  await assert.rejects(()=>saveResearch({runtime,dialog,resultId:'research-one'}));
  target=path.join(dir,'keys.json'); await assert.rejects(()=>saveResearch({runtime,dialog,resultId:'research-one'}));
  await assert.rejects(()=>saveResearch({runtime,dialog,resultId:'../keys'}));
  assert.equal(await fs.readFile(path.join(dir,'capture.md'),'utf8'),'# Research\n');
}));

test('portable Markdown assets are exact bounded files and reject path injection without overwriting', async () => fixture(async dir => {
  const { writeResearchExport }=require('../mediawell-research.cjs');
  const crypto=require('node:crypto'), bytes=Buffer.from('synthetic-prepared-image');
  const name=crypto.createHash('sha256').update(bytes).digest('hex')+'.png';
  const data={markdown:'![Evidence](research-one.assets/'+name+')\n',assets:[{name,data:bytes.toString('base64')}]};
  await writeResearchExport(path.join(dir,'note.md'),'research-one',data);
  assert.deepEqual(await fs.readFile(path.join(dir,'research-one.assets',name)),bytes);
  await assert.rejects(()=>writeResearchExport(path.join(dir,'other.md'),'research-two',{...data,assets:[{name:'../keys',data:'eA=='}]}));
  assert.equal((await fs.readdir(dir)).includes('other.md'),false);
  assert.equal((await fs.readdir(dir)).includes('research-two.assets'),false);
  await assert.rejects(()=>writeResearchExport(path.join(dir,'note.md'),'research-one',data));
}));
