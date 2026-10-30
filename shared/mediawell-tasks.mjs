// Strict public selected-task DTO; private source bindings never cross this boundary.
export function taskOutcome(v) {
 const fail=()=>{throw new Error('MediaWell returned an invalid task response.');};
 if(!v || typeof v!=='object' || !/^[a-f0-9]{32}$/.test(v.operationId) || !['reviewed','running','paused','cancelled','failed','complete'].includes(v.state)) fail();
 if(!Array.isArray(v.catalogueIds)||!v.catalogueIds.length||v.catalogueIds.length>512||v.catalogueIds.some(x=>typeof x!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(x))||new Set(v.catalogueIds).size!==v.catalogueIds.length) fail();
 if(!Number.isInteger(v.attempts)||v.attempts<0||v.attempts>3) fail();
 const destinations={};
 for(const [role,r] of Object.entries(v.destinations??{})) {
  if(!['embedding','transcription'].includes(role)||!r||!['local','worker'].includes(r.provider)||typeof r.consent!=='boolean') fail();
  destinations[role]={provider:r.provider,consent:r.consent};
 }
 const requirements={};
 for(const [role,r] of Object.entries(v.requirements??{})) {
  if(!['embedding','transcription'].includes(role)||!r?.model||typeof r.model.repo!=='string'||typeof r.model.revision!=='string'||!Number.isSafeInteger(r.model.size_bytes)||!Array.isArray(r.packages)||r.packages.some(x=>typeof x!=='string'))fail();
  requirements[role]={model:{repo:r.model.repo,revision:r.model.revision,size_bytes:r.model.size_bytes},packages:[...r.packages],readiness:{status:typeof r.readiness?.status==='string'?r.readiness.status:'unknown',packages_ready:typeof r.readiness?.packages_ready==='boolean'?r.readiness.packages_ready:null}};
 }
 const outcome={};for(const k of ['completed','queued','failures'])if(v.outcome?.[k]!==undefined){if(!Number.isInteger(v.outcome[k])||v.outcome[k]<0||v.outcome[k]>512)fail();outcome[k]=v.outcome[k];}
 for(const k of ['completedIds','failedIds'])if(v.outcome?.[k]!==undefined){if(!Array.isArray(v.outcome[k])||v.outcome[k].some(x=>!v.catalogueIds.includes(x)))fail();outcome[k]=[...v.outcome[k]];}
 return {requirements,operationId:v.operationId,state:v.state,catalogueIds:[...v.catalogueIds],attempts:v.attempts,destinations,outcome,unavailable:['ocr','documents'],estimatedBytes:null};
}
