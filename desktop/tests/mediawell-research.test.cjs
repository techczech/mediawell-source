'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const fixture = async fn => { const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mw-r-'))); try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); } };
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
