import { identifier } from './mediawell-research.cjs';
export function parseContentArgs(args) {
  const [action,...rest]=args, input={agent:'cli',source_ids:[]}, positional=[];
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
