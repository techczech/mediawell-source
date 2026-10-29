// Runtime registration DTO boundary shared by native and renderer clients.
const refuse = () => { throw new Error('MediaWell returned an invalid registration response.'); };
const object = v => v && typeof v === 'object' && !Array.isArray(v) ? v : refuse();
const text = (v, pattern) => typeof v === 'string' && pattern.test(v) ? v : refuse();
const id = v => text(v, /^[0-9a-f]{32}$/);
const count = v => Number.isSafeInteger(v) && v >= 0 && v <= 512 ? v : refuse();
const list = (v, project) => Array.isArray(v) && v.length <= 512 ? v.map(project) : refuse();
const ref = v => { object(v); return {locationId:id(v.locationId),itemId:id(v.itemId),revision:text(v.revision,/^[0-9a-f]{64}$/)}; };
const failure = v => { object(v); if(typeof v.reason !== 'string' || !v.reason.length || v.reason.length > 4096) refuse(); return {source:ref(v.source),reason:v.reason}; };
export function registrationReview(value) {
 const v=object(value), selection=list(v.selection,ref), ready=count(v.ready);
 if(!selection.length || ready > selection.length || typeof v.expiresAt !== 'number' || !Number.isFinite(v.expiresAt) || v.expiresAt <= 0) refuse();
 return {operationId:id(v.operationId),confirmation:text(v.confirmation,/^[0-9a-f]{64}$/),expiresAt:v.expiresAt,selection,ready,failures:list(v.failures,failure)};
}
export function registrationOutcome(value) {
 const v=object(value); if(!['reviewed','admitted','cancelled','interrupted','failed','committed'].includes(v.state)) refuse();
 const mapping=list(v.mapping,m=>{object(m);if(!['added','duplicate','repaired'].includes(m.action)) refuse();return {source:ref(m.source),catalogueId:text(m.catalogueId,/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/),action:m.action};});
 const c=object(v.counts),counts={added:count(c.added),duplicates:count(c.duplicates),repaired:count(c.repaired)};
 if(v.state === 'committed' && (!mapping.length || counts.added !== mapping.filter(m=>m.action==='added').length || counts.duplicates !== mapping.filter(m=>m.action==='duplicate'||m.action==='repaired').length || counts.repaired !== mapping.filter(m=>m.action==='repaired').length)) refuse();
 if(v.state !== 'committed' && (mapping.length || counts.added || counts.duplicates || counts.repaired)) refuse();
 return {operationId:id(v.operationId),state:v.state,jobId:v.jobId===null?null:id(v.jobId),mapping,counts,failures:list(v.failures,failure)};
}
