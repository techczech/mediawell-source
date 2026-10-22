import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Command as CommandIcon, Search } from 'lucide-react';
import type { Command } from './session-types';

type Prefs={dark:boolean;dimensions:number;includeFrames:boolean;bindings:Record<string,string>};
type Change={key:keyof Prefs;before:unknown;after:unknown;at:string};
const defaults:Prefs={dark:false,dimensions:768,includeFrames:true,bindings:{}};
export function usePreferences(){
  const [prefs,setPrefs]=useState<Prefs>(()=>{try{return {...defaults,...JSON.parse(localStorage.getItem('session-search-preferences')||'{}')}}catch{return defaults}});
  const [history,setHistory]=useState<Change[]>(()=>{try{return JSON.parse(localStorage.getItem('session-search-preference-history')||'[]')}catch{return []}});
  function change<K extends keyof Prefs>(key:K,value:Prefs[K]){setHistory(h=>[{key,before:prefs[key],after:value,at:new Date().toISOString()},...h].slice(0,30));setPrefs(p=>({...p,[key]:value}))}
  useEffect(()=>{localStorage.setItem('session-search-preferences',JSON.stringify(prefs));document.documentElement.dataset.theme=prefs.dark?'dark':'light'},[prefs]);
  useEffect(()=>localStorage.setItem('session-search-preference-history',JSON.stringify(history)),[history]);
  return {prefs,change,history};
}

export function chord(event:KeyboardEvent|React.KeyboardEvent){
  const parts=[];if(event.metaKey)parts.push('Meta');if(event.ctrlKey)parts.push('Control');if(event.altKey)parts.push('Alt');if(event.shiftKey)parts.push('Shift');
  let key=event.key.toLowerCase();if(['meta','control','alt','shift'].includes(key))return '';
  if(event.code==='Slash')key='/';if(event.code==='Comma')key=',';
  return [...parts,key].join('+');
}
export const keyLabel=(key:string)=>key?key.replaceAll('Meta+','⌘').replaceAll('Control+','⌃').replaceAll('Alt+','⌥').replaceAll('Shift+','⇧').toUpperCase():'Unassigned';
export function Modal({open,onClose,title,children,afterClose}:{open:boolean;onClose:()=>void;title:string;children:React.ReactNode;afterClose?:()=>boolean}){
 return <Dialog.Root open={open} onOpenChange={o=>!o&&onClose()}><Dialog.Portal><Dialog.Overlay className="overlay"/><Dialog.Content className="modal" aria-describedby={undefined} onCloseAutoFocus={e=>{if(afterClose?.())e.preventDefault()}}><div className="modal-heading"><Dialog.Title>{title}</Dialog.Title><Dialog.Close className="icon-button" aria-label="Close dialog"><X size={20}/></Dialog.Close></div>{children}</Dialog.Content></Dialog.Portal></Dialog.Root>
}

export function CommandPanel({panel,setPanel,commands,preferences}:{panel:string|null;setPanel:(v:string|null)=>void;commands:Command[];preferences:ReturnType<typeof usePreferences>}){
 const {prefs,change,history}=preferences;
 const [filter,setFilter]=useState('');const [rebind,setRebind]=useState<string|null>(null);const [error,setError]=useState('');
 const queued=useRef<(()=>void)|null>(null);
 function execute(c:Command){if(panel){queued.current=c.run;setPanel(null)}else c.run()}
 function afterClose(){const run=queued.current;queued.current=null;if(run){requestAnimationFrame(run);return true}return false}
 useEffect(()=>{setFilter('');setRebind(null);setError('')},[panel]);
 const effective=commands.map(c=>({...c,shortcut:prefs.bindings[c.id]??c.shortcut}));
 const visible=effective.filter(c=>(panel!=='context'||c.context)&&c.label.toLowerCase().includes(filter.toLowerCase()));
 useEffect(()=>{function onKey(e:KeyboardEvent){if(rebind)return;const c=effective.find(c=>c.shortcut&&c.shortcut===chord(e));if(c){e.preventDefault();execute(c)}}window.addEventListener('keydown',onKey);return()=>window.removeEventListener('keydown',onKey)},[effective,rebind,panel]);
 function saveBinding(id:string,event:React.KeyboardEvent){event.preventDefault();event.stopPropagation();if(event.key==='Escape'){setRebind(null);return}const next=event.key==='Backspace'?'':chord(event);if(!next&&event.key!=='Backspace')return;
   const reserved:Record<string,string>={'Meta+Shift+p':'palette','Meta+k':'context','Meta+p':'inspector','Meta+Shift+f':'search','Meta+,':'settings','Meta+/':'help','Meta+Shift+k':'library'};
   if((reserved[next]&&reserved[next]!==id)||next==='Meta+f'||next==='Meta+Shift+,'){setError('This shortcut is reserved for its standard action.');return}
   if(next&&!event.metaKey&&!event.ctrlKey&&!event.altKey){setError('Include Command, Control or Option.');return}
   if(next&&effective.some(c=>c.id!==id&&c.shortcut===next)){setError('Another command already uses this shortcut.');return}
   change('bindings',{...prefs.bindings,[id]:next});setRebind(null);setError('');
 }
 return <Modal open={!!panel} onClose={()=>setPanel(null)} afterClose={afterClose} title={panel==='settings'?'Settings':panel==='help'?'Keyboard shortcuts':panel==='context'?'Source actions':'Commands'}>
   <label className="filter-input"><Search size={17}/><input autoFocus placeholder={panel==='settings'?'Find a setting or command…':'Find a command…'} value={filter} onChange={e=>setFilter(e.target.value)}/></label>
   <div className="modal-body">
   {panel==='settings'&&<section className="preference-list">
    {(!filter||'appearance dark mode'.includes(filter.toLowerCase()))&&<label>Dark appearance<input type="checkbox" checked={prefs.dark} onChange={e=>change('dark',e.target.checked)}/></label>}
    {(!filter||'answer frames images'.includes(filter.toLowerCase()))&&<label>Include source frames in answers<input type="checkbox" checked={prefs.includeFrames} onChange={e=>change('includeFrames',e.target.checked)}/></label>}
    {(!filter||'embedding dimensions'.includes(filter.toLowerCase()))&&<label>Search dimensions<select value={prefs.dimensions} onChange={e=>change('dimensions',Number(e.target.value))}>{[768,512,256,128].map(n=><option key={n}>{n}</option>)}</select></label>}
    <p className="muted small">Models and archive content stay on this Mac. Only preferences are stored in this browser.</p>
   </section>}
   {visible.map(c=><div className="command-row" key={c.id} onKeyDown={e=>{if(e.metaKey&&e.shiftKey&&e.code==='Comma'){e.preventDefault();setRebind(c.id)}}}>
     <button onClick={()=>execute(c)}><CommandIcon size={16}/>{c.label}</button>
     <button className="key-button" aria-label={'Rebind '+c.label} onClick={()=>setRebind(c.id)}>{keyLabel(c.shortcut)}</button>
     {rebind===c.id&&<input autoFocus readOnly placeholder="Press shortcut; Backspace clears" onKeyDown={e=>saveBinding(c.id,e)} aria-label={'New shortcut for '+c.label}/>}
   </div>)}
   {error&&<p role="alert" className="error-message">{error}</p>}
   {panel==='settings'&&history.length>0&&<section><h3>Recent setting changes</h3>{history.map((h,i)=><div className="setting-history" key={i}><span>{h.key==='bindings'?'Keyboard shortcuts':h.key==='includeFrames'?'Source frames':h.key==='dimensions'?'Search dimensions':'Appearance'}<small>{new Date(h.at).toLocaleString()} · {typeof h.before==='object'?'Custom bindings':String(h.before)} → {typeof h.after==='object'?'Custom bindings':String(h.after)}</small></span><button onClick={()=>change(h.key,h.before as never)}>Reset</button></div>)}</section>}
   </div>
 </Modal>
}
