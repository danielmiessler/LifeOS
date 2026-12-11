// The page-tab strip mirrors Pulse's canonical nav manifest — one source of truth
// shared with the web app and Pulse Desktop. DASHBOARD is the pane composition.
import {paletteEntries} from '../Observability/src/lib/palette/nav-manifest';
import {pageEnabled,type ModuleMap} from '../Desktop/commands';
export interface Tab {id:string;href:string|null;title:string}
export const DASHBOARD:Tab={id:'dashboard',href:null,title:'DASHBOARD'};
export const tabs:Tab[]=[DASHBOARD,...paletteEntries.map(p=>({id:p.href,href:p.href,title:p.label.toUpperCase()}))];
const hrefs=new Set(paletteEntries.map(p=>p.href));
const moduleOf=new Map(paletteEntries.map(p=>[p.href,p.module]));
export function isPageHref(value:unknown):value is string{return typeof value==='string'&&hrefs.has(value)}
/** The tabs whose Pulse module is switched on: a page whose module is off opens nothing, so it gets no tab. No module map keeps every tab. */
export function visibleTabs(modules:ModuleMap|null):Tab[]{return tabs.filter(t=>!t.href||pageEnabled({module:moduleOf.get(t.href)},modules))}
export function tabAt(index:number,list:readonly Tab[]=tabs):Tab{return list[((index%list.length)+list.length)%list.length]}
export function neighbour(id:string,delta:number,list:readonly Tab[]=tabs):Tab{const i=Math.max(0,list.findIndex(t=>t.id===id));return tabAt(i+delta,list)}
