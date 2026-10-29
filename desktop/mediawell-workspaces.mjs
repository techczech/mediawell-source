// Fixed metadata operations; native recovery is separately controlled by main.
const ID=/^[0-9a-f]{32}$/;
const actions={ 'browse-workspace-preview': [['workspace','item'],['location']], 'browse-workspaces': [[],['offset','limit']], 'browse-workspace': [['workspace'],['offset','limit','generation']],
 'browse-remember': [['location'],['view','workspace']], 'browse-save-view': [['workspace','view'],[]],
 'browse-recover': [['workspace','location'],['offset','limit']],
 'browse-relink': [['workspace','path'],['offset','limit']] };
export const WORKSPACE_ACTIONS=Object.keys(actions);
export function workspaceInput(action,input){
 const [required,optional]=actions[action];
 if(!input||typeof input!=='object'||Array.isArray(input)||required.some(k=>input[k]===undefined)||Object.keys(input).some(k=>![...required,...optional].includes(k)))throw Error('Invalid workspace request.');
 for(const key of ['workspace','location','item'])if(input[key]!==undefined&&(typeof input[key]!=='string'||!ID.test(input[key])))throw Error('Use an issued workspace or location identifier.');
 for(const key of ['offset','limit'])if(input[key]!==undefined&&(!Number.isSafeInteger(input[key])||input[key]<(key==='limit'?1:0)||(key==='limit'&&input[key]>(action==='browse-workspaces'?100:250))))throw Error('Invalid workspace page.');
 if(input.generation!==undefined&&!/^[0-9]{12}$/.test(input.generation))throw Error('Invalid workspace generation.');
 if(input.view!==undefined&&Buffer.byteLength(JSON.stringify(input.view))>120*1024)throw Error('Workspace view exceeds its budget.');
 return input;
}
const pick=(v,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(v,k)).map(k=>[k,v[k]]));
const ref=v=>pick(v,['locationId','itemId','revision']);
const view=v=>({...pick(v,['layout','filter','sort','inspector','scrollOffset']),selection:v.selection.map(ref),anchor:v.anchor?ref(v.anchor):null,active:v.active?ref(v.active):null,scrollAnchor:v.scrollAnchor?ref(v.scrollAnchor):null});
const metadata=v=>({workspaceId:v.workspaceId,view:view(v.view),root:pick(v.root,['name','foundCount','inventoryComplete','discovery']),remembered:true,availability:'offline'});
export async function workspaceRead(runtime,action,input,json,bounded){
 const {workspace,location}=input;
 if(action==='browse-workspace-preview'){
  const response=await runtime.request(`/api/browse/workspaces/${workspace}/previews/${input.item}`,location?{method:'POST',body:{locationId:location}}:{});
  if(!response.ok)await json(response);
  const data=await bounded(response,512*1024);
  if(response.headers.get('content-type')!=='image/jpeg'||data[0]!==255||data[1]!==216)throw Error('Invalid saved preview.');
  return {workspaceId:workspace,itemId:input.item,mime:'image/jpeg',representation:'saved-preview',bytes:data.length,data:data.toString('base64')};
 }
 if(action==='browse-remember')return pick(await json(await runtime.request(workspace?`/api/browse/workspaces/${workspace}/append`:'/api/browse/remember',{method:'POST',body:{locationId:location,view:input.view??{}}})),['workspaceId','remembered','inventoryNextOffset']);
 if(action==='browse-save-view')return pick(await json(await runtime.request(`/api/browse/workspaces/${workspace}/view`,{method:'POST',body:{view:input.view}})),['workspaceId','remembered']);
 const query=new URLSearchParams(Object.fromEntries(['offset','limit','generation'].filter(k=>input[k]!==undefined).map(k=>[k,String(input[k])])));
 const value=await json(await runtime.request(`/api/browse/workspaces${workspace?'/'+workspace:''}?${query}`));
 if(action==='browse-workspaces')return {workspaces:value.workspaces.map(metadata),nextOffset:value.nextOffset};
 if(value.items.length>250)throw Error('Workspace response exceeds its page budget.');
 return {...metadata(value),generation:value.generation,nextOffset:value.nextOffset,items:value.items.map(row=>pick(row,['locationId','itemId','revision','name','folder','kind','availability','sizeBytes','width','height','duration','catalogueId','previewState']))};
}
