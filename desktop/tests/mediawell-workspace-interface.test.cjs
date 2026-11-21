const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const W='a'.repeat(32), L='b'.repeat(32);
test('workspace native choice cancellation grants nothing; failed recovery revokes its fresh grant',async t=>{
 const {createBrowseAuthority}=await import('../mediawell-browse.mjs');
 const base=path.resolve('.build');
 await fs.mkdir(base,{recursive:true});
 const root=await fs.mkdtemp(path.join(base,'workspace-interface-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const calls=[];let canceled=true;
 const runtime={state:{status:'ready'},browseControl:async(op,body)=>{
  calls.push([op,body]);
  if(op==='grant')return Response.json({locationId:L});
  if(op==='workspace-recover')return Response.json({detail:'Recovery refused'},{status:409});
  return Response.json({locationId:L,revoked:true});
 }};
 const authority=createBrowseAuthority({runtime,dialog:{showOpenDialog:async()=>({canceled,filePaths:[root]})}});
 assert.deepEqual(await authority.recoverWorkspace(W),{opened:false});assert.equal(calls.length,0);
 canceled=false;await assert.rejects(authority.recoverWorkspace(W),/Recovery refused/);
 assert.deepEqual(calls.map(x=>x[0]),['grant','workspace-recover','revoke']);
 assert.equal(calls[1][1].locationId,L);assert.equal(calls[1][1].workspaceId,W);
 await assert.rejects(authority.recoverWorkspace('../bad'));assert.equal(calls.length,3);
});
