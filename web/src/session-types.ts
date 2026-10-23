export type MediaKind = 'audio' | 'video' | 'image';
export type MediaFields = {image_url?:string|null;sha256?:string;source_name?:string;media_kind:MediaKind;duration:number|null;width:number|null;height:number|null;mime_type:string|null;size_bytes?:number|null;source_available?:boolean};
export type Coverage = {total:number;searchable:number;omitted:number;pending:number;failed:number;ineligible:number;media_kind:MediaKind|null;recording_id?:string|null;mode:string};
export type Recording = MediaFields & {id:string;title:string;has_video:boolean;status:string;passages:number;transcript_source:string|null;has_audio:boolean|null;error?:string|null};
export type Passage = MediaFields & {id:string;recording_id:string;title:string;start:number|null;end:number|null;text:string;score?:number;has_frame:boolean;frame_url:string|null;media_url:string;transcript_source:string|null};
export type Status = {coverage?:Coverage;images?:number;recordings:number;indexed:number;duration:number;indexed_duration:number;errors:number;passages:number;visual_passages:number;silent_recordings:number;progress:{state:string;phase?:string;completed?:number;queued?:number}};
export type Answer = {coverage?:Coverage;answer:string;hits:Passage[];citations:number[];citation_warning?:boolean;truncated?:boolean;seconds:number;used_frames?:boolean};
export type Command = {id:string;label:string;shortcut:string;run:()=>void;context?:boolean};
export const stamp=(seconds:number|null)=>{if(seconds===null)return '';const s=Math.floor(seconds);return `${s>=3600?Math.floor(s/3600)+':':''}${String(Math.floor(s/60)%60).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`};
export async function api<T>(path:string, data?:unknown):Promise<T> {
  const response=await fetch('/api/'+path, data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  if(!response.ok){let message='The local app could not complete this request. Try again.';try{const body=await response.json();if(typeof body.detail==='string')message=body.detail}catch{};throw new Error(message)}
  return response.json();
}
