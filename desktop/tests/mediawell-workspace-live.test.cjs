const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const path=require('node:path');const {spawn}=require('node:child_process');const {ArchiveRuntime}=require('../archive-runtime.cjs');
const root=path.resolve(__dirname,'../..'),scratch=path.join(root,'.build/ticket04/interface/live');
const HEX32=/^[0-9a-f]{32}$/;const browse=()=>import('../mediawell-browse.mjs');
const fixture=async fn=>{await fs.mkdir(scratch,{recursive:true});const dir=await fs.mkdtemp(path.join(scratch,'run-'));try{return await fn(dir);}finally{await fs.rm(dir,{recursive:true,force:true});}};
const BUNDLED = path.join(root, 'desktop/resources/runtime');
test('end to end: the real engine admits grants only from the runtime that started it', { skip: !require('node:fs').existsSync(path.join(BUNDLED, 'base-engine/manifest-base-engine.json')) && 'bundled base runtime is not staged', timeout: 180_000 }, async t => fixture(async dir => {
  // Resources: the staged bundled runtime and an engine folder whose source is this checkout.
  const resources = path.join(dir, 'r');
  await fs.mkdir(path.join(resources, 'engine/web/dist'), { recursive: true });
  await fs.symlink(BUNDLED, path.join(resources, 'runtime'));
  await fs.symlink(path.join(root, 'rag_worker'), path.join(resources, 'engine/rag_worker'));
  await fs.writeFile(path.join(resources, 'engine/web/dist/index.html'), '<!doctype html><title>MediaWell</title>');
  await fs.copyFile(path.join(root, 'desktop/resources/engine/requirements-desktop.txt'), path.join(resources, 'engine/requirements-desktop.txt'));
  const photos = path.join(dir, 'photos'); await fs.mkdir(photos);
  const outside = path.join(dir, 'outside'); await fs.mkdir(outside);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201e2219bc70000000049454e44ae426082', 'hex');
  await fs.writeFile(path.join(photos, 'one.png'), png);
  await fs.writeFile(path.join(outside, 'secret.png'), png);
  const support = path.join(dir, 's');
  const runtime = new ArchiveRuntime({ resources, support, version: 'browse-e2e', spawnProcess: (executable, args, options) => spawn(executable, executable.includes('python') && !args.includes('-B') ? ['-B', ...args] : args, { ...options, env: { ...options.env, HOME: dir, TMPDIR:dir, PYTHONPYCACHEPREFIX:path.join(dir,'pycache'), PYTHONDONTWRITEBYTECODE: '1' } }) });
  t.after(() => runtime.close().catch(() => {}));
  await runtime.initialise();
  assert.equal(runtime.state.status, 'installed', JSON.stringify(runtime.state));
  await runtime.start();
  assert.equal(runtime.state.status, 'ready', JSON.stringify(runtime.state));
  const { createBrowseAuthority } = await browse();
  const authority = createBrowseAuthority({ runtime });
  // A renderer-like caller with the ordinary engine credential cannot create a grant.
  const ordinary = await fetch(`${runtime.origin}/api/browse-control/grant`, { method: 'POST', headers: { Authorization: `Bearer ${runtime.token}`, Origin: runtime.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: outside, device: '1', inode: '1' }) });
  assert.equal(ordinary.status, 403);
  const location = await authority.dispatch({ action: 'browse-open', input: { path: photos } });
  assert.match(location.locationId, HEX32);
  let page;
  for (let i = 0; i < 200; i++) { page = await authority.dispatch({ action: 'browse-list', input: { location: location.locationId, limit: 250 } }); if (page.inventoryComplete) break; await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.deepEqual(page.items.map(row => row.name), ['one.png']);
  const ref = { location: location.locationId, item: page.items[0].itemId, revision: page.items[0].revision };
  const preview = await authority.dispatch({ action: 'browse-preview', input: ref });
  assert.equal(preview.mime, 'image/jpeg');
  assert.ok(Buffer.from(preview.data, 'base64').subarray(0, 2).equals(Buffer.from([0xff, 0xd8])));
  const read = await authority.dispatch({ action: 'browse-read', input: { ...ref, offset: 0, length: 1048576 } });
  assert.ok(Buffer.from(read.data, 'base64').equals(png));
  let saved = await authority.dispatch({action:'browse-remember',input:{location:location.locationId}});
  assert.equal(saved.inventoryNextOffset,null);
  const workspace=saved.workspaceId;
  const storedPreview=await authority.dispatch({action:'browse-workspace-preview',input:{workspace,item:page.items[0].itemId,location:location.locationId}});assert.equal(storedPreview.representation,'saved-preview');
  const {startContentBroker}=await import('../mediawell-content.mjs');
  const cliSupport=path.relative(root,path.join(dir,'cli-support'));
  await fs.mkdir(cliSupport,{mode:0o700});
  const broker=await startContentBroker({support:cliSupport,runtime,browse:authority});
  try {
    const child=spawn(process.execPath,['--input-type=module','-e',`import {requestContent} from './desktop/mediawell-content.mjs';import {parseContentArgs} from './desktop/mediawell-content-cli.mjs';console.log(JSON.stringify({workspace:await requestContent(process.env.WORKSPACE_CLI_SUPPORT,parseContentArgs(['browse','workspace',process.env.WORKSPACE_CLI_ID])),preview:await requestContent(process.env.WORKSPACE_CLI_SUPPORT,parseContentArgs(['browse','workspace-preview',process.env.WORKSPACE_CLI_ID,process.env.WORKSPACE_CLI_ITEM]))}));`],{cwd:root,env:{...process.env,WORKSPACE_CLI_SUPPORT:cliSupport,WORKSPACE_CLI_ID:workspace,WORKSPACE_CLI_ITEM:page.items[0].itemId},stdio:['ignore','pipe','pipe']});
    let output='',errors='';child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>errors+=x);
    const code=await new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
    assert.equal(code,0,errors);assert.equal(JSON.parse(output).workspace.workspaceId,workspace);
    assert.equal(JSON.parse(output).workspace.items[0].availability,'offline');assert.equal(JSON.parse(output).preview.data,storedPreview.data);
  } finally {await broker.close();}
  const offline=await authority.dispatch({action:'browse-workspace',input:{workspace}});
  assert.equal(offline.items.length,1); assert.equal(offline.items[0].availability,'offline');
  assert.equal(offline.items[0].sourceNames,undefined);
  await runtime.activateEnvironment(runtime.selection);
  assert.equal(runtime.state.status,'ready');
  const after=await authority.dispatch({action:'browse-workspace',input:{workspace}});
  assert.equal(after.items[0].itemId,offline.items[0].itemId);
  assert.equal((await authority.dispatch({action:'browse-workspace-preview',input:{workspace,item:page.items[0].itemId}})).data,storedPreview.data);
  let canceled=true;
  const native=createBrowseAuthority({runtime,dialog:{showOpenDialog:async()=>({canceled,filePaths:[photos]})}});
  assert.deepEqual(await native.recoverWorkspace(workspace),{opened:false});
  canceled=false;
  const recovered=await native.recoverWorkspace(workspace);
  assert.equal(recovered.opened,true);
  let fresh;
  for(let i=0;i<200;i++){
    fresh=await authority.dispatch({action:'browse-list',input:{location:recovered.location.locationId,limit:250}});
    if(fresh.inventoryComplete)break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  const restored=await native.recoverPage(workspace,recovered.location.locationId,0);
  assert.equal(restored.bindings.length,1);
  await fs.writeFile(path.join(photos,'one.png'),Buffer.from('changed'));
  const changed=await native.recoverPage(workspace,recovered.location.locationId,0);
  assert.equal(changed.bindings.length,0);
  await native.releaseOwned();
  // Switching the engine's library (a new engine) revokes every grant; old references are unknown.
  await runtime.switchProject({ data: path.join(support, 'other-data'), importRoot: null });
  assert.equal(runtime.state.status, 'ready');
  await assert.rejects(authority.dispatch({ action: 'browse-state', input: { location: location.locationId } }), /not open/);
  await assert.rejects(authority.dispatch({ action: 'browse-read', input: { ...ref, offset: 0, length: 16 } }), /not open/);
  const text = JSON.stringify([location, page, read]);
  for (const secret of [runtime.origin, runtime.token]) assert.ok(!text.includes(secret));
}));

