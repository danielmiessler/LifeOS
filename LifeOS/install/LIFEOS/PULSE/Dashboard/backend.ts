import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {homedir} from 'node:os';
import {join,isAbsolute,sep} from 'node:path';
import {readFileSync,existsSync,realpathSync} from 'node:fs';
import {feeds,isFeed,userPane,maxUserPanes,type Feed,type UserPane} from './model';
import {parseModules,type ModuleMap} from '../Desktop/commands';
import { getClaudeDir } from '../../TOOLS/Paths';
const run=promisify(execFile);
const pending=new Map<string,Promise<unknown>>();
const origin='http://localhost:31337';
const configRoot=()=>getClaudeDir();
// ── USER-defined panes ──
// An install may add panes in USER/CONFIG/pulse-private-tools.json, under `panes`. Each entry names a
// tool inside the config root and the arguments to run it with; the shipped code names no tool, product
// or argument. The tool runs only here, in the main process; the renderer gets the entry's title and
// width and the tool's text output, never its path or arguments.
/** A `panes` entry with the part only the main process holds: the tool's real path and its arguments. */
export interface PaneSource extends UserPane {tool:string;args:string[]}
/** The real path of a script inside `root`, or null: absolute paths, any `..` segment, a file that does not exist, a non-script extension and a symlink that leaves the root are all refused. */
export function resolveInRoot(root:string,relative:string):string|null{
 if(!relative||relative.includes('\0')||isAbsolute(relative)||relative.split(/[\\/]/).includes('..')||!/\.(?:ts|js|mjs)$/.test(relative))return null;
 try{const base=realpathSync(root);const real=realpathSync(join(base,relative));return real.startsWith(base+sep)?real:null}catch{return null}
}
/** The runnable panes a parsed config holds, in order. An entry with a bad id, title or width, a tool that does not resolve, or an argument list that is not a short list of strings is ignored; the rest stay. */
export function parsePaneSources(raw:unknown,resolveTool:(relative:string)=>string|null):PaneSource[]{
 const list=(raw as {panes?:unknown}|null)?.panes;
 if(!Array.isArray(list))return [];
 const out:PaneSource[]=[];
 for(const entry of list){
  const base=userPane(entry);
  if(!base||out.length>=maxUserPanes||out.some(p=>p.id===base.id))continue;
  const {tool,args}=entry as {tool?:unknown;args?:unknown};
  if(typeof tool!=='string'||!Array.isArray(args)||args.length>16||!args.every(a=>typeof a==='string'&&a.length<=200))continue;
  const path=resolveTool(tool);
  if(path)out.push({...base,tool:path,args:[...args as string[]]});
 }
 return out;
}
/** The panes this install defines, or [] when there is no config file or it holds none. */
export function readPaneSources(root=configRoot()):PaneSource[]{
 const path=join(root,'LIFEOS','USER','CONFIG','pulse-private-tools.json');
 if(!existsSync(path))return [];
 try{return parsePaneSources(JSON.parse(readFileSync(path,'utf8')),relative=>resolveInRoot(root,relative))}catch{return []}
}
/** What the renderer may know of the install's panes. */
export function readUserPanes(root=configRoot()):UserPane[]{return readPaneSources(root).map(({tool:_tool,args:_args,...visible})=>visible)}
// The tool is TypeScript run by bun. In the Electron main process process.execPath is Electron, which
// cannot run it, so resolve bun itself: the running binary under bun, else the standard install
// locations, since an app launched from Finder gets a minimal PATH.
function bunPath():string{
 if(process.versions.bun)return process.execPath;
 const local=process.env.BUN_INSTALL?join(process.env.BUN_INSTALL,'bin','bun'):'';
 for(const c of [local,join(homedir(),'.bun','bin','bun'),'/opt/homebrew/bin/bun','/usr/local/bin/bun'])if(c&&existsSync(c))return c;
 return 'bun';
}
const paneCache=new Map<string,{at:number;data:unknown}>();
/** A pane's text, kept five minutes. A tool that fails or times out answers `unavailable` instead of an error, and the failure is not kept. */
async function readPane(source:PaneSource):Promise<unknown>{
 const kept=paneCache.get(source.id);
 if(kept&&Date.now()-kept.at<300000)return kept.data;
 try{
  const {stdout}=await run(bunPath(),[source.tool,...source.args],{timeout:25000,maxBuffer:200000});
  const data={text:stdout.slice(0,20000),fetchedAt:new Date().toISOString()};
  paneCache.set(source.id,{at:Date.now(),data});return data;
 }catch{return {text:'',fetchedAt:new Date().toISOString(),unavailable:'Not available right now.'}}
}
/** The lane label (`AGENT_LABEL`) the work board config names for you, or '' when there is no config. Pulse's Today page reads the same key. */
export function principalLane(configYaml:string):string{return /^\s*AGENT_LABEL:\s*"?([^"\n#]+?)"?\s*(?:#.*)?$/m.exec(configYaml)?.[1]?.trim()??'';}
function workLane():string{
 const root=configRoot();
 const path=join(root,'LIFEOS','USER','WORK','config.yaml');
 if(!existsSync(path))return '';
 try{return principalLane(readFileSync(path,'utf8'));}catch{return '';}
}
function once<T>(key:string,load:()=>Promise<T>):Promise<T>{
 const running=pending.get(key);if(running)return running as Promise<T>;
 const job=load();pending.set(key,job);
 return job.finally(()=>pending.delete(key));
}
async function getJson(path:string,headers:Record<string,string>={}):Promise<any>{
 const response=await fetch(origin+path,{redirect:'error',headers,signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw new Error(`Pulse returned ${response.status}`);
 return response.json();
}
export function readFeed(id:unknown):Promise<unknown>{
 if(!isFeed(id)){
  const source=typeof id==='string'?readPaneSources().find(p=>p.id===id):undefined;
  return source?once(`pane:${id}`,()=>readPane(source)):Promise.reject(new Error('Unknown feed'));
 }
 if(id==='agents')return Promise.resolve({}); // The original Pulse route owns its own live SSE subscription.
 return once(id,async()=>{
  const value=await getJson(feeds[id as Exclude<Feed,'agents'>],id==='cameras'?{'x-pulse-camera-preview':'1'}:{});
  if(id==='agenda')value.principalLane=workLane();
  return value;
 });
}
/** Which PULSE.toml modules are switched on, or null when Pulse does not answer with a module map (every page then stays listed). */
export function readModules():Promise<ModuleMap|null>{
 return once('modules',async()=>parseModules(await getJson('/api/config/modules')));
}
