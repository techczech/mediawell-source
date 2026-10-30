import {useState} from 'react';
import {useArchiveDesktop,DesktopPanel} from './archive-desktop';
import {createRoot} from 'react-dom/client';
import {useBrowse} from './mediawell-browse-controller';
import {MediaBrowser} from './mediawell-browser';
const ids=JSON.parse(new URLSearchParams(location.search).get('ids')||'["A","B","C"]');
const rows=(new URLSearchParams(location.search).has('uncatalogued')?[]:ids).map((id:string,i:number)=>({id,title:`Synthetic ${['A','B','C'][i]}`,media_kind:['audio','video','image'][i],status:'pending',source_available:true,width:8,height:6,duration:0})) as any;
function Fixture(){const browse=useBrowse(rows);(window as any).taskBrowse=browse;return <MediaBrowser browse={browse} onOpenSource={id=>{(window as any).openedResult=id;}} onManageLibrary={()=>{}}/>;}
function ModelsFixture(){
 const [panel,setPanel]=useState<string|null>('models');
 const desktop=useArchiveDesktop(setPanel,async()=>{});(window as any).modelController=desktop;
 return <><style>{'.modal{position:fixed;inset:30px;background:white;overflow:auto}.overlay{display:none}'}</style><DesktopPanel desktop={desktop} panel={panel} setPanel={setPanel} recordings={[]}/></>;
}
if(new URLSearchParams(location.search).has('models')){
 const state:any={version:'fixture',models:[{id:'embedding',name:'Synthetic',purpose:'Search',status:'absent',size_bytes:123,licence:'Exact A'}],settings:{inference_mode:'local',remote_url:'',remote_consent:false,remote_token_set:false},job:{state:'idle'},history:[]};
 (window as any).modelFixture=state;(window as any).modelDownloads=[];
 window.fetch=async(url,options)=>{
  if(String(url)==='/api/desktop/models/download'){(window as any).modelDownloads.push(JSON.parse(options?.body as string));state.models[0].status='downloading';}
  else if(String(url)!=='/api/desktop/state')throw Error('Unexpected fixture request: '+url);
  return new Response(JSON.stringify(state),{status:200,headers:{'Content-Type':'application/json'}});
 };
 createRoot(document.getElementById('root')!).render(<ModelsFixture/>);
}else createRoot(document.getElementById('root')!).render(<Fixture/>);
