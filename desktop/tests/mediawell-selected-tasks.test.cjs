const test=require('node:test');
const assert=require('node:assert/strict');


test('selected task CLI, native projection and selection refusals', async () => {
const {createBrowseAuthority}=await import('../mediawell-browse.mjs');
const {parseContentArgs}=await import('../mediawell-content-cli.mjs');
const id='a'.repeat(32),calls=[];
const runtime={state:{status:'ready'},request:async(path,options)=>{
 calls.push({path,options});
 return new Response(JSON.stringify({operationId:id,state:'reviewed',catalogueIds:['A','B'],attempts:0,requirements:{},destinations:{embedding:{provider:'local',consent:false,token:'secret'}},outcome:{binding:'secret'}}));
}};
const authority=createBrowseAuthority({runtime});
const parsed=parseContentArgs(['browse','task-plan','--sources','["A","B"]']);
const result=await authority.dispatch(parsed);
assert.equal(calls[0].path,'/api/desktop/tasks/plan');assert(!JSON.stringify(result).includes('secret'));
assert.deepEqual(result.catalogueIds,['A','B']);
await assert.rejects(authority.dispatch({action:'browse-task-plan',input:{catalogueIds:['A','A']}}));
await assert.rejects(authority.dispatch({action:'browse-task-action',input:{operationId:'bad',action:'start'}}));
assert.equal(calls.length,1);
const {taskOutcome}=await import('../../shared/mediawell-tasks.mjs');
const complete={...result,state:'complete',outcome:{completed:2,queued:2,failures:0,completedIds:['A','B'],failedIds:[]}};
assert.deepEqual(taskOutcome(complete).outcome.completedIds,['A','B']);
assert.throws(()=>taskOutcome({...complete,outcome:{completedIds:['C']}}));

});
