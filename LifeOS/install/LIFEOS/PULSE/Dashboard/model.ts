export const feeds = { agents: '/api/algorithm', spotlight: '/api/algorithm', agenda: '/api/work', health: '/api/life/health', cameras: '/api/house/cameras', local: '/api/local-intelligence', system: '/healthz', goals: '/api/life/goals' } as const;
export type Feed = keyof typeof feeds;
export const titles: Record<Feed,string> = {agents:'Agent work',spotlight:'Live climb',agenda:'Your next priorities',health:'Health',cameras:'Cameras',local:'Around you',system:'LifeOS status',goals:'Your direction'};
// Panes backed by a live Pulse route rendered in a sandboxed native view. The route
// owns its own data and stream; the shell only positions the view.
export const embeds: Partial<Record<Feed,string>> = {agents:'/agents?wall=lanes',spotlight:'/agents?wall=spotlight'};
/** The Pulse route a pane embeds, or undefined for a feed pane or a USER-defined pane. */
export const embedOf=(id:string):string|undefined=>Object.hasOwn(embeds,id)?embeds[id as Feed]:undefined;
/** A pane id: a built-in feed, or the id a USER-defined pane carries. */
export type PaneId=string;
export interface Pane {id: PaneId; width:number; height:number}
/** A pane the install defines in LIFEOS/USER/CONFIG/pulse-private-tools.json (`panes`). This is the renderer-safe part: the tool path and its arguments never leave the main process. */
export interface UserPane {id:string;title:string;width:number;empty?:string;replaces?:string[]}
export const maxUserPanes=4;
const idPattern=/^[a-z][a-z0-9-]{0,31}$/;
/** One `panes` entry reduced to what the renderer may hold, or null when it is malformed: an id that is not lower-case words, one that collides with a built-in pane, a missing title, a width off the 12-column grid. */
export function userPane(value:unknown):UserPane|null{
 const v=value as Record<string,unknown>|null;
 if(!v||typeof v!=='object')return null;
 const {id,title,width,empty,replaces}=v;
 if(typeof id!=='string'||!idPattern.test(id)||Object.hasOwn(feeds,id)||id in Object.prototype||id==='page')return null;
 if(typeof title!=='string'||!title.trim()||title.length>60)return null;
 const w=width===undefined?4:width;
 if(typeof w!=='number'||!Number.isInteger(w)||w<2||w>12)return null;
 if(empty!==undefined&&(typeof empty!=='string'||empty.length>120))return null;
 if(replaces!==undefined&&(!Array.isArray(replaces)||replaces.length>4||!replaces.every(r=>typeof r==='string'&&idPattern.test(r))))return null;
 return {id,title:title.trim(),width:w,...(typeof empty==='string'&&empty.trim()?{empty:empty.trim()}:{}),...(replaces?.length?{replaces:[...replaces as string[]]}:{})};
}
/** The panes a list holds, in order: malformed entries and repeated ids are dropped, and at most `maxUserPanes` are kept. */
export function userPanes(value:unknown):UserPane[]{
 if(!Array.isArray(value))return [];
 const out:UserPane[]=[];
 for(const entry of value){const p=userPane(entry);if(p&&out.length<maxUserPanes&&!out.some(x=>x.id===p.id))out.push(p)}
 return out;
}
// Default composition: the top half is the cards, two full 12-column rows, priorities first;
// the bottom half is the agent board, full width left to right. Cameras are an optional pane
// (Add pane) because they need a camera source that a fresh install does not have. A pane the
// install defines sits after the cards and before the board (defaultLayout).
const pane=(id:PaneId,width:number,height:number):Pane=>({id,width,height});
export const defaults: Pane[] = [pane('agenda',4,1),pane('spotlight',4,1),pane('health',2,1),pane('system',2,1),pane('goals',6,1),pane('local',6,1),pane('agents',12,2)];
/** The default layout for an install that defines `extra` panes: each takes the width its entry gives, after the fixed cards and before the agent board. */
export function defaultLayout(extra:readonly UserPane[]=[]):Pane[]{
 return structuredClone([...defaults.slice(0,-1),...extra.map(p=>pane(p.id,p.width,1)),defaults.at(-1)!]);
}
// Two earlier default compositions, with the board on the left (7/12 then 8/12). A saved layout
// equal to one of them takes the current defaults. Every other arrangement survives, including
// the later default that put the board at the bottom: it is a layout someone may have kept. Panes
// whose feed no longer exists are dropped before the comparison, so a layout saved by an older
// build keeps every pane that is still available.
const formerIds:Feed[]=['agents','spotlight','agenda','health','cameras','local','system'];
const formerDefaults: Pane[][] = [[7,5,3,2,2,3,2],[8,4,2,2,2,2,2]].map(widths=>formerIds.map((id,i)=>pane(id,widths[i],i===0?4:1)));
const sameLayout=(a:Pane[],b:Pane[])=>a.length===b.length&&a.every((p,i)=>p.id===b[i].id&&p.width===b[i].width&&p.height===b[i].height);
/** A saved id an earlier build used for a pane an install now defines under a new id (its `replaces`) becomes that pane's id; a repeat of an id already seen is dropped. */
function renamed(saved:unknown[],extra:readonly UserPane[]):unknown[]{
 const seen=new Set<unknown>();
 return saved.flatMap(x=>{
  const item=x as {id?:unknown}|null;
  const owner=typeof item?.id==='string'&&!isPane(item.id,extra)?extra.find(p=>p.replaces?.includes(item.id as string)):undefined;
  const mapped=owner?{...item,id:owner.id}:x;
  const id=(mapped as {id?:unknown}|null)?.id;
  if(typeof id==='string'&&seen.has(id))return [];
  seen.add(id);return [mapped];
 });
}
export function restoreLayout(value:unknown,extra:readonly UserPane[]=[]):Pane[]{
 const known=Array.isArray(value)?renamed(value,extra).filter(x=>isPane((x as {id?:unknown}|null)?.id,extra)):value;
 if(!validLayout(known,extra))return defaultLayout(extra);
 return structuredClone(formerDefaults.some(f=>sameLayout(known,f))?defaultLayout(extra):known);
}
export function isFeed(value: unknown): value is Feed {return typeof value==='string' && Object.hasOwn(feeds,value)}
/** A pane this install can show: a built-in feed or one of its own `extra` panes. */
export function isPane(value: unknown,extra:readonly UserPane[]=[]): value is PaneId {return isFeed(value)||(typeof value==='string'&&extra.some(p=>p.id===value))}
export function validLayout(value: unknown,extra:readonly UserPane[]=[]): value is Pane[] {
 return Array.isArray(value)&&value.length<=Object.keys(feeds).length+extra.length&&new Set(value.map(x=>x?.id)).size===value.length&&value.every(x=>x&&isPane(x.id,extra)&&Number.isInteger(x.width)&&x.width>=2&&x.width<=12&&Number.isInteger(x.height)&&x.height>=1&&x.height<=4);
}
export function invariant(condition:unknown,message:string): asserts condition {if(!condition)throw new Error(`Invariant: ${message}`)}
export interface Rect {x:number;y:number;width:number;height:number}
export function boardBounds(rect:Rect,viewport:{width:number;height:number},zoom=1){const left=Math.round(rect.x*zoom),top=Math.round(rect.y*zoom),right=Math.round((rect.x+rect.width)*zoom),bottom=Math.round((rect.y+rect.height)*zoom);const x=Math.max(0,left),y=Math.max(0,top);return {x,y,width:Math.max(0,Math.min(viewport.width,right)-x),height:Math.max(0,Math.min(viewport.height,bottom)-y)}}
/** A native-view placement request from the shell renderer. `page` views carry the Pulse href they show. */
export interface ViewRequest {id:string;rect:Rect;hidden:boolean;href?:string}
export function validView(value:unknown):value is ViewRequest{
 const v=value as ViewRequest;
 return !!v&&typeof v.id==='string'&&(v.id==='page'||(isFeed(v.id)&&!!embeds[v.id]))&&!!v.rect&&['x','y','width','height'].every(k=>Number.isFinite((v.rect as any)[k])&&Math.abs((v.rect as any)[k])<20000)&&typeof v.hidden==='boolean'&&(v.href===undefined||typeof v.href==='string');
}
export interface Issue {number:number;title:string;url:string;state:string;labels:string[];column:string;updatedAt:string;assignees?:string[]}
export function priority(issue:Issue){return Math.min(4,...issue.labels.map(l=>Number(l.match(/^(?:Priority:)?P([0-3])(?:\b|$)/i)?.[1]??4)))}
// Sweep mirrors (auto-sweep / auto-native) are session ISAs reflected onto the board and
// carry zero board weight, the same rule the work digest applies.
const mirror=(i:Issue)=>i.labels.some(l=>/^auto-(sweep|native)$/i.test(l));
export function agenda(items:Issue[],principalLane=''):Issue[] {
 const personal=(i:Issue)=>i.labels.some(l=>l.toLowerCase()===principalLane.toLowerCase()||/^Status:needs-human$/i.test(l));
 // A fire (P0/P1) outranks everything; then your assignments and human decisions; then priority.
 const fire=(i:Issue)=>priority(i)<=1;
 return items.filter(i=>i.state.toLowerCase()==='open'&&!mirror(i)&&!/^(blocked|complete|done)$/i.test(i.column)&&!i.labels.some(l=>/^(?:Status:)?(?:blocked|done|complete)$/i.test(l))&&(personal(i)||!i.labels.some(l=>/^agent:/i.test(l))))
 .sort((a,b)=>Number(fire(b))-Number(fire(a))||Number(personal(b))-Number(personal(a))||priority(a)-priority(b)||(a.column==='In-Progress'?-1:0)-(b.column==='In-Progress'?-1:0)||a.number-b.number).slice(0,6);
}
/** The plain-words reason a source answers when it was never set up (`configured:false`), or null when the source answered with data or failed. */
export function notSetUp(value:unknown):string|null{
 const v=value as {configured?:unknown;reason?:unknown}|null;
 if(!v||typeof v!=='object'||v.configured!==false)return null;
 return typeof v.reason==='string'&&v.reason.trim()?v.reason.trim():'This source is not set up yet.';
}
export function safeLink(raw:unknown):string|null {try {const u=new URL(String(raw));return u.protocol==='https:'&&!u.username&&!u.password?u.href:null}catch{return null}}
/** One story of a USER-defined pane's text output: a `(n) Title` line, then `URL:` and `Summary:` lines, blocks separated by a blank line. */
export interface Story {title:string;url:string|undefined;summary:string}
export function stories(text:unknown):Story[]{
 return String(text??'').split(/\n\n/).filter(block=>/^\(\d+\)/.test(block)).map(block=>{
  const lines=block.split('\n');
  return {title:lines[0].replace(/^\(\d+\) /,''),url:lines.find(l=>l.trim().startsWith('URL:'))?.trim().slice(5),summary:lines.find(l=>l.trim().startsWith('Summary:'))?.trim().slice(9)||''};
 });
}
