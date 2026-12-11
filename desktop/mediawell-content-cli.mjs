import { identifier } from './mediawell-research.cjs';
// Desktop verbs: flags each verb accepts, and how many positional arguments it takes.
const DESKTOP = {
  library: { flags: ['--media-kind'], positional: 0 },
  coverage: { flags: ['--mode', '--media-kind', '--source'], positional: 0 },
  source: { flags: [], positional: 1 },
  passages: { flags: [], positional: 1 },
  'import-analyse': { flags: ['--path'], positional: 0 },
  'import-preview': { flags: ['--path'], positional: 0 },
  'import-confirm': { flags: [], positional: 1 },
  'import-cancel': { flags: [], positional: 1 },
  process: { flags: [], positional: 1 },
  'processing-state': { flags: [], positional: 0 },
  'model-download': { flags: ['--accept-licence'], positional: 1 },
  'model-cancel': { flags: [], positional: 1 },
  teaching: { flags: [], positional: [1, 2] },
};
function parseDesktop(action, rest) {
  const spec = DESKTOP[action], values = {}, positional = [], paths = [];
  let agent;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--json') continue;
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    if ((arg !== '--agent' && !spec.flags.includes(arg)) || i + 1 === rest.length || rest[i + 1].startsWith('--')) throw new Error('Invalid content option.');
    const value = rest[++i];
    if (arg === '--path') paths.push(value);
    else if (arg === '--agent') { if (agent !== undefined) throw new Error('Invalid content option.'); agent = value; }
    else { if (Object.hasOwn(values, arg)) throw new Error('Invalid content option.'); values[arg] = value; }
  }
  const [min, max] = Array.isArray(spec.positional) ? spec.positional : [spec.positional, spec.positional];
  if (positional.length < min || positional.length > max) throw new Error('Unexpected content argument.');
  // Attributed like the research verbs: the CLI is never recorded as the person.
  const request = { action, agent: agent ?? 'cli' };
  const input = {};
  if (values['--media-kind'] !== undefined) input.media_kind = values['--media-kind'];
  if (values['--mode'] !== undefined) input.mode = values['--mode'];
  if (values['--source'] !== undefined) { if (!identifier(values['--source'])) throw new Error('Invalid source.'); input.source = values['--source']; }
  if (['import-analyse', 'import-preview'].includes(action)) { if (!paths.length) throw new Error('Name at least one --path.'); input.paths = paths; }
  if (['source', 'passages', 'import-confirm', 'import-cancel'].includes(action)) request.id = positional[0];
  if (action === 'process') input.action = positional[0];
  if (action === 'model-download') { input.id = positional[0]; input.licence = values['--accept-licence']; }
  if (action === 'model-cancel') input.id = positional[0];
  if (action === 'teaching') {
    if (positional[0] === 'state') { if (positional.length !== 1) throw new Error('Unexpected content argument.'); return { ...request, action: 'teaching-state' }; }
    input.action = positional[0];
    if (positional[0] === 'tried') input.chapter = positional[1];
    else if (positional[0] === 'open' && positional.length === 2 && ['teaching', 'newspaper'].includes(positional[1])) input.kind = positional[1];
    else if (positional.length !== 1) throw new Error('Unexpected content argument.');
  }
  return Object.keys(input).length ? { ...request, input } : request;
}
// mediawell content runtime-setup state | inspect --role R [--role R] | recheck PLAN |
// begin PLAN --review REVIEW [--acknowledge CODE]... | pause|resume|cancel|discard|activate JOB
function parseRuntimeSetup(rest) {
  const [operation, ...more] = rest, roles = [], acknowledge = [], positional = [];
  let review, agent, taskOperationId;
  for (let i = 0; i < more.length; i++) {
    const arg = more[i];
    if (arg === '--json') continue;
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    if (!['--role', '--review', '--acknowledge', '--agent', '--task'].includes(arg) || i + 1 === more.length || more[i + 1].startsWith('--')) throw new Error('Invalid runtime setup option.');
    const value = more[++i];
    if (arg === '--task') { if(taskOperationId !== undefined) throw new Error('Choose one task.'); taskOperationId=value; }
    else if (arg === '--role') roles.push(value);
    else if (arg === '--acknowledge') acknowledge.push(value);
    else if (arg === '--review') { if (review !== undefined) throw new Error('Invalid runtime setup option.'); review = value; }
    else { if (agent !== undefined) throw new Error('Invalid runtime setup option.'); agent = value; }
  }
  const request = { action: 'runtime-setup', agent: agent ?? 'cli' };
  const only = (count, flags) => { if (taskOperationId !== undefined && operation !== 'inspect' || positional.length !== count || (!flags.includes('role') && roles.length) || (!flags.includes('review') && review !== undefined) || (!flags.includes('acknowledge') && acknowledge.length)) throw new Error('Unexpected runtime setup argument.'); };
  if (operation === 'state') { only(0, []); return { ...request, input: { operation } }; }
  if (operation === 'inspect') { only(0, ['role']); return { ...request, input: { operation, roles, ...(taskOperationId ? {taskOperationId} : {}) } }; }
  if (operation === 'recheck') { only(1, []); return { ...request, input: { operation, plan: positional[0] } }; }
  if (operation === 'begin') { only(1, ['review', 'acknowledge']); return { ...request, input: { operation, plan: positional[0], review, acknowledge } }; }
  if (['pause', 'resume', 'cancel', 'discard', 'activate'].includes(operation)) { only(1, []); return { ...request, input: { operation, job: positional[0] } }; }
  throw new Error('Unknown runtime setup operation.');
}
// mediawell content browse open --path DIR | state|stop|resume|close LOCATION |
// list LOCATION [--cursor C] [--limit N] | inspect|preview|text LOCATION ITEM --revision R |
// read LOCATION ITEM --revision R --offset N --length N |
// associate-text LOCATION ITEM --revision R --text-location L --text-item I --text-revision R --confirm yes |
// association|associated-text|unlink-text LOCATION ITEM --revision R
const LINK = ['--revision', '--text-location', '--text-item', '--text-revision', '--confirm'];
const BROWSE = {
  'task-plan': { flags: ['--sources'], positional: 0 },
  'task-action': { flags: ['--action'], positional: 1 },
  'registration-review': { flags: ['--selection'], positional: 0 },
  'registration-confirm': { flags: ['--confirmation'], positional: 1 },
  'registration-cancel': { flags: ['--confirmation'], positional: 1 },
  'registration-outcome': { flags: [], positional: 1 },
  'workspace-preview': { flags: ['--location'], positional: 2 },
  'save-view': { flags: ['--view'], positional: 1 }, recover: { flags: ['--location','--offset','--limit'], positional: 1 },
  workspaces: { flags: ['--offset','--limit'], positional: 0 }, workspace: { flags: ['--offset','--limit','--generation'], positional: 1 },
  remember: { flags: ['--workspace','--view'], positional: 1 }, relink: { flags: ['--path','--offset','--limit'], positional: 1 },
  open: { flags: ['--path'], positional: 0 }, state: { flags: [], positional: 1 }, list: { flags: ['--cursor', '--limit'], positional: 1 },
  inspect: { flags: ['--revision'], positional: 2 }, preview: { flags: ['--revision'], positional: 2 }, text: { flags: ['--revision'], positional: 2 },
  read: { flags: ['--revision', '--offset', '--length'], positional: 2 }, stop: { flags: [], positional: 1 }, resume: { flags: [], positional: 1 }, close: { flags: [], positional: 1 },
  'associate-text': { flags: LINK, positional: 2 }, association: { flags: ['--revision'], positional: 2 },
  'associated-text': { flags: ['--revision'], positional: 2 }, 'unlink-text': { flags: ['--revision'], positional: 2 },
};
const REQUIRED = { 'task-plan':['--sources'], 'task-action':['--action'], 'registration-review': ['--selection'], 'registration-confirm': ['--confirmation'], 'registration-cancel': ['--confirmation'], open: ['--path'], inspect: ['--revision'], preview: ['--revision'], text: ['--revision'], read: ['--revision', '--offset', '--length'],
  'associate-text': LINK, association: ['--revision'], 'associated-text': ['--revision'], 'unlink-text': ['--revision'] };
function parseBrowse(rest) {
  const [verb, ...more] = rest, spec = Object.hasOwn(BROWSE, verb) ? BROWSE[verb] : null, values = {}, positional = [];
  if (!spec) throw new Error('Unknown browse operation.');
  let agent;
  for (let i = 0; i < more.length; i++) {
    const arg = more[i];
    if (arg === '--json') continue;
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    if ((arg !== '--agent' && !spec.flags.includes(arg)) || i + 1 === more.length || more[i + 1].startsWith('--')) throw new Error('Invalid browse option.');
    const value = more[++i];
    if (arg === '--agent') { if (agent !== undefined) throw new Error('Invalid browse option.'); agent = value; }
    else { if (Object.hasOwn(values, arg)) throw new Error('Invalid browse option.'); values[arg] = value; }
  }
  if (positional.length !== spec.positional || (REQUIRED[verb] || []).some(flag => values[flag] === undefined)) throw new Error('Unexpected browse argument.');
  const integer = value => { if (!/^(0|[1-9][0-9]{0,15})$/.test(value)) throw new Error('Use a whole number.'); return Number(value); };
  const input = {};
  if (verb === 'open') input.path = values['--path'];
  else input.location = positional[0];
  if (['workspace','relink','save-view','recover','workspace-preview'].includes(verb)) { delete input.location; input.workspace = positional[0]; }
  if (values['--view'] !== undefined) input.view = JSON.parse(values['--view']);
  if (values['--location'] !== undefined) input.location = values['--location'];
  if (verb === 'workspaces') delete input.location;
  if (verb === 'relink') input.path = values['--path'];
  if (values['--workspace'] !== undefined) input.workspace = values['--workspace'];
  if (values['--generation'] !== undefined) input.generation = values['--generation'];
  if (positional.length === 2) input.item = positional[1];
  if (values['--revision'] !== undefined) input.revision = values['--revision'];
  if (values['--cursor'] !== undefined) input.cursor = values['--cursor'];
  if (values['--limit'] !== undefined) input.limit = integer(values['--limit']);
  if (values['--offset'] !== undefined) input.offset = integer(values['--offset']);
  if (values['--length'] !== undefined) input.length = integer(values['--length']);
  if (verb === 'associate-text') {
    // The person's explicit confirmation of this pair; no other spelling creates a link.
    if (values['--confirm'] !== 'yes') throw new Error('Confirm the link with --confirm yes.');
    Object.assign(input, { textLocation: values['--text-location'], textItem: values['--text-item'], textRevision: values['--text-revision'], confirm: true });
  }
  if(verb==='task-plan'||verb==='task-action') {
    for(const key of Object.keys(input))delete input[key];
    if(verb==='task-plan')input.catalogueIds=JSON.parse(values['--sources']);
    else Object.assign(input,{operationId:positional[0],action:values['--action']});
  }
  if (verb.startsWith('registration-')) {
    delete input.location;
    if (verb === 'registration-review') input.selection = JSON.parse(values['--selection']);
    else input.operationId = positional[0];
    if (values['--confirmation'] !== undefined) input.confirmation = values['--confirmation'];
  }
  return { action: `browse-${verb}`, agent: agent ?? 'cli', input };
}
export function parseContentArgs(args) {
  const [action,...rest]=args, input={agent:'cli',source_ids:[]}, positional=[];
  if(action==='runtime-setup')return parseRuntimeSetup(rest);
  if(action==='browse')return parseBrowse(rest);
  if(Object.hasOwn(DESKTOP,action))return parseDesktop(action,rest);
  const options={'--query':'question','--instructions':'instructions','--source':'source_ids','--agent':'agent','--mode':'mode','--media-kind':'media_kind','--limit':'limit','--dimensions':'dimensions'};
  const seen=new Set();
  for(let i=0;i<rest.length;i++) {
    const arg=rest[i];if(arg==='--json')continue;
    if(!arg.startsWith('--')) {positional.push(arg);continue;}
    const key=options[arg];if(!key||i+1===rest.length||rest[i+1].startsWith('--')||key!=='source_ids'&&seen.has(key))throw new Error('Invalid content option.');
    seen.add(key);const value=rest[++i];
    if(key==='source_ids') {if(!identifier(value))throw new Error('Invalid source.');input.source_ids.push(value);}
    else input[key]=['limit','dimensions'].includes(key)?Number(value):value;
  }
  if(!['search','ask','summarise-source','summarise-selected','results','result','evidence','cancel','resume','export'].includes(action))throw new Error('Unknown content operation.');
  if(['search','ask','summarise-source','summarise-selected'].includes(action)) {
    if(positional.length)throw new Error('Unexpected content argument.');
    if(action==='search') {
      if(input.source_ids.length>1||seen.has('instructions'))throw new Error('Search supports one source filter.');
      const {question,source_ids,...other}=input;
      return {action,input:{...other,query:question,recording_id:source_ids[0]||null}};
    }
    return {action,input};
  }
  if(seen.size&&[...seen].some(k=>k!=='agent')||positional.length!==(action==='results'?0:action==='evidence'?2:1)||positional.some(p=>!identifier(p)))throw new Error('Invalid result identifier or option.');
  return {action,...(positional[0]?{id:positional[0]}:{}),...(positional[1]?{evidence_id:positional[1]}:{}),agent:input.agent};
}
