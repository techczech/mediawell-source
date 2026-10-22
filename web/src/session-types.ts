export type Recording = {id:string;title:string;duration:number;status:string;passages:number;transcript_source:string|null;has_audio:boolean;error?:string|null};
export type Passage = {id:string;recording_id:string;title:string;start:number;end:number;text:string;score?:number;has_frame:boolean;frame_url:string|null;media_url:string;transcript_source:string};
export type Status = {recordings:number;indexed:number;duration:number;indexed_duration:number;errors:number;passages:number;visual_passages:number;silent_recordings:number;progress:{state:string;phase?:string;completed?:number;queued?:number}};
export type Answer = {answer:string;hits:Passage[];citations:number[];citation_warning?:boolean;truncated?:boolean;seconds:number;used_frames?:boolean};
export type Command = {id:string;label:string;shortcut:string;run:()=>void;context?:boolean};
export const stamp=(seconds:number)=>{const s=Math.floor(seconds);return `${s>=3600?Math.floor(s/3600)+':':''}${String(Math.floor(s/60)%60).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`};
export async function api<T>(path:string, data?:unknown):Promise<T> {
  const response=await fetch('/api/'+path, data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  if(!response.ok){let message='The local app could not complete this request. Try again.';try{const body=await response.json();if(typeof body.detail==='string')message=body.detail}catch{};throw new Error(message)}
  return response.json();
}
