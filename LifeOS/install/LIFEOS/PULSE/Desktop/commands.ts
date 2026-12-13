import {paletteEntries} from '../Observability/src/lib/palette/nav-manifest';
import {PRIVATE_MODULES} from '../lib/private-modules';
// ⌘1-⌘3 open the pages every install has: Home, Today and Life.
const pageShortcuts:Record<string,string>={'/':'⌘1','/today':'⌘2','/life':'⌘3'};
export const pages=paletteEntries.map(p=>({
  id:p.href,
  title:p.label==='TELOS'?p.label:p.label.charAt(0)+p.label.slice(1).toLowerCase(),
  shortcut:pageShortcuts[p.href],
  module:p.module,
}));
// PULSE.toml [modules] switched off hide their tabs and palette pages here as they do in the web header
// (use-enabled-modules.ts), with the same fail-open rule: no map, or a page with no module key, stays visible, except a page
// backed by a private module, which waits for the map because a public install never has it (public issue #3301).
export type ModuleMap=Record<string,boolean>;
export function pageEnabled(page:{module?:string},modules:ModuleMap|null){if(!page.module)return true;if(!modules)return !PRIVATE_MODULES.has(page.module);return modules[page.module]!==false;}
export function enabledPages<T extends {module?:string}>(list:readonly T[],modules:ModuleMap|null){return list.filter(p=>pageEnabled(p,modules));}
// The /api/config/modules body, or null for anything that is not {modules:{name:boolean}}.
export function parseModules(body:unknown):ModuleMap|null{
  const m=(body as {modules?:unknown}|null)?.modules;
  if(!m||typeof m!=='object'||Array.isArray(m))return null;
  const out:ModuleMap=Object.create(null);
  for(const [k,v] of Object.entries(m)){if(typeof v!=='boolean')return null;out[k]=v;}
  return out;
}
export const nativeCommands=[
  {id:'reload',label:'Reload current view',shortcut:'⌘R'},
  {id:'reconnect',label:'Reconnect to Pulse',shortcut:'⇧⌘R'},
  {id:'back',label:'Go back',shortcut:'⌘['},
  {id:'forward',label:'Go forward',shortcut:'⌘]'},
  {id:'zoom-in',label:'Zoom in',shortcut:'⌘+'},
  {id:'zoom-out',label:'Zoom out',shortcut:'⌘−'},
  {id:'zoom-reset',label:'Actual size',shortcut:'⌘0'},
  {id:'fullscreen',label:'Toggle full screen',shortcut:'⌃⌘F'},
] as const;
export type Command={id:string;label:string;group:string;detail?:string;shortcut?:string;run?:()=>void|Promise<void>};
export function filterCommands(commands:Command[],query:string){
  const terms=query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return commands.filter(c=>terms.every(t=>`${c.label} ${c.group} ${c.detail||''} ${c.shortcut||''}`.toLocaleLowerCase().includes(t)));
}
export function nativeCommandAllowed(id:unknown){return typeof id==='string'&&nativeCommands.some(c=>c.id===id);}
