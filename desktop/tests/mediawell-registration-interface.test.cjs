const { test } = require('node:test');
const assert = require('node:assert/strict');
const ref = { locationId: 'a'.repeat(32), itemId: 'b'.repeat(32), revision: 'c'.repeat(64) };
test('registration native adapter admits only fixed issued references and enumerated authority', async () => {
  const { createBrowseAuthority } = await import('../mediawell-browse.mjs');
  const calls = [];
  const authority = createBrowseAuthority({ runtime: { state: { status: 'ready' }, request: async (...args) => { calls.push(args); return new Response(JSON.stringify(args[0].endsWith('/review') ? { operationId: ref.locationId, selection: [ref], ready: 1, failures: [], confirmation: ref.revision, expiresAt: 100, secret: 'excluded' } : {operationId:ref.locationId,state:'reviewed',jobId:null,mapping:[],counts:{added:0,duplicates:0,repaired:0},failures:[]})); } } });
  const dispatch = (action, input) => authority.dispatch({ action: `browse-registration-${action}`, input });
  const review = await dispatch('review', { selection: [ref] });
  assert.equal(review.secret, undefined);
  assert.equal(calls[0][0], '/api/browse/registration/review');
  for (const input of [{ selection: [] }, { selection: [ref], path: '/outside' }, { selection: [{ ...ref, path: '/outside' }] }, { selection: Array(513).fill(ref) }, { selection: [{ ...ref, revision: 7 }] }]) await assert.rejects(dispatch('review', input));
  assert.equal(calls.length, 1);
  await assert.rejects(dispatch('confirm', { operationId: ref.locationId, confirmation: 'bad' }));
  await dispatch('outcome', { operationId: ref.locationId });
  assert.equal(calls.at(-1)[0], `/api/browse/registration/${ref.locationId}`);
});
test('CLI preserves selection and operation authority without paths', async () => {
  const { parseContentArgs } = await import('../mediawell-content-cli.mjs');
  assert.deepEqual(parseContentArgs(['browse','registration-review','--selection',JSON.stringify([ref])]).input, { selection: [ref] });
  assert.deepEqual(parseContentArgs(['browse','registration-confirm',ref.locationId,'--confirmation',ref.revision]).input, { operationId: ref.locationId, confirmation: ref.revision });
  assert.throws(() => parseContentArgs(['browse','registration-review','--path','/outside']));
});
test('native browse sender checks precede picker and adapter calls', async () => {
  const { installBrowseIpc } = await import('../mediawell-browse.mjs');
  const handlers = new Map(); let called = false;
  installBrowseIpc({ ipcMain: { handle: (id, handler) => handlers.set(id, handler) }, validateMain: () => { throw new Error('foreign sender'); }, authority: { openFolder: () => { called = true; } } });
  assert.throws(() => handlers.get('mediawell:browse-open')({}, '/outside'), /foreign sender/);
  assert.equal(called, false);
});
test('packaging includes the native registration adapter and its local import closure', async () => {
  const fs = require('node:fs'), path = require('node:path');
  const root = path.resolve(__dirname, '../..');
  const files = require('../archive-builder.cjs').files;
  const seen = new Set();
  function visit(name) { if (seen.has(name)) return; seen.add(name); assert.ok(files.includes(name), name); const source = fs.readFileSync(path.join(root, name), 'utf8'); for (const match of source.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) visit(path.posix.normalize(path.posix.join(path.posix.dirname(name), match[1]))); }
  visit('desktop/mediawell-browse.mjs');
});

test('registration boundary rejects malformed authority and projects nested DTOs', async () => {
 const {registrationReview,registrationOutcome}=await import('../../shared/mediawell-registration.mjs');
 const valid={operationId:'d'.repeat(32),confirmation:'e'.repeat(64),expiresAt:100,selection:[{...ref,path:'private'}],ready:1,failures:[{source:{...ref,secret:'private'},reason:'unsupported',path:'private'}]};
 assert.deepEqual(registrationReview(valid).selection,[ref]);
 assert.deepEqual(registrationReview(valid).failures,[{source:ref,reason:'unsupported'}]);
 for(const patch of [{operationId:3},{confirmation:null},{expiresAt:Infinity},{ready:-1},{selection:[]},{failures:[{source:ref,reason:null}]}]) assert.throws(()=>registrationReview({...valid,...patch}));
 const outcome={operationId:valid.operationId,state:'committed',jobId:'f'.repeat(32),mapping:[{source:{...ref,path:'private'},catalogueId:'legacy-ID_1',action:'repaired',secret:'private'}],counts:{added:0,duplicates:1,repaired:1,secret:'private'},failures:[]};
 assert.deepEqual(registrationOutcome(outcome).mapping,[{source:ref,catalogueId:'legacy-ID_1',action:'repaired'}]);
 for(const patch of [{state:'invented'},{counts:{added:-1,duplicates:0,repaired:0}},{mapping:[{...outcome.mapping[0],action:'guess'}]},{jobId:7}]) assert.throws(()=>registrationOutcome({...outcome,...patch}));
 const {createBrowseAuthority}=await import('../mediawell-browse.mjs');
 const authority=createBrowseAuthority({runtime:{state:{status:'ready'},request:async()=>new Response(JSON.stringify({...valid,confirmation:null}))}});
 await assert.rejects(authority.dispatch({action:'browse-registration-review',input:{selection:[ref]}}),/invalid registration/);
});
