/** Project-scoped Antigravity foundation. No hooks, settings, or background processes. */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface Options { workspace: string; install: string }
type Entry = { path: string; hash: string };
type Manifest = { version: 1; install: string; files: Entry[] };
const state = '.agents/lifeos-foundation/manifest.json';
const rule = '.agents/rules/lifeos-foundation.md';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const pathFor = (root: string, p: string) => join(root, ...p.split('/'));
const regular = (p: string) => { try { const s=lstatSync(p); return s.isFile() && !s.isSymbolicLink(); } catch { return false; } };
const isAllowed = (p: string) => p === rule || /^\.agents\/skills\/lifeos-[a-z0-9][a-z0-9-]*\/SKILL\.md$/.test(p);

/** Refuse symlink/junction traversal in all project-owned paths. */
function safeParents(root: string, rel: string): void {
  let dir = root;
  for (const part of rel.split('/').slice(0,-1)) {
    dir=join(dir,part);
    try { const s=lstatSync(dir); if (s.isSymbolicLink() || !s.isDirectory()) throw new Error(`Unsafe directory: ${dir}`); }
    catch(e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
}
function mkdirParents(root: string, rel: string): void {
  let dir = root;
  for(const part of rel.split('/').slice(0,-1)) {
    dir=join(dir,part);
    try { mkdirSync(dir); } catch(e) { if((e as NodeJS.ErrnoException).code!=='EEXIST') throw e; }
    const s=lstatSync(dir); if(s.isSymbolicLink() || !s.isDirectory()) throw new Error(`Unsafe directory: ${dir}`);
  }
}
function load(root: string): Manifest | null {
  safeParents(root,state); const p=pathFor(root,state);
  if(!existsSync(p)) return null;
  if(!regular(p)) throw new Error('Unsafe manifest');
  let m: Manifest; try {m=JSON.parse(readFileSync(p,'utf8'));} catch {throw new Error('Invalid manifest JSON');}
  if(!m || m.version!==1 || typeof m.install!=='string' || !Array.isArray(m.files) ||
    m.files.some(e=>!e || typeof e.path!=='string' || !isAllowed(e.path) || !/^[a-f0-9]{64}$/.test(e.hash)) ||
    new Set(m.files.map(e=>e.path)).size!==m.files.length || !m.files.some(e=>e.path===rule)) throw new Error('Invalid manifest');
  return m;
}
function plan(installInput: string): {manifest:Manifest; contents:Map<string,string>} {
  const install=resolve(installInput), skills=join(install,'skills');
  if(!regular(join(install,'LIFEOS','LIFEOS_SYSTEM_PROMPT.md')) || !regular(join(install,'LIFEOS','TOOLS','Cortex.ts')) || !existsSync(skills)) throw new Error('Missing LifeOS installation dependencies');
  const base=install.replaceAll('\\','/');
  if(/[\r\n`]/.test(base)) throw new Error('Unsupported install path');
  const contents=new Map<string,string>();
  contents.set(rule, `---\ntrigger: always_on\n---\n# LifeOS foundation\n\nLifeOS install: \`${base}\`. For relevant work, read the live LifeOS system prompt at \`${base}/LIFEOS/LIFEOS_SYSTEM_PROMPT.md\`. For algorithm guidance read \`${base}/LIFEOS/ALGORITHM/AlgorithmReference.md\`; use the relevant LifeOS skill for ISA work and record actual verification evidence. These files are not preloaded by this rule.\n\nFor explicitly requested memory searches, use \`bun "${base}/LIFEOS/TOOLS/Cortex.ts" search "<query>"\`. Memory is not automatically loaded or written by this integration. Respect native permissions and project boundaries.\n`);
  for(const name of readdirSync(skills).sort()) {
    const src=join(skills,name,'SKILL.md'); if(!regular(src)) continue;
    if(!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(name)) throw new Error(`Unsupported skill name: ${name}`);
    const doc=readFileSync(src,'utf8'); const fm=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(doc);
    if(!fm) throw new Error(`Missing skill frontmatter: ${name}`);
    const yaml=fm[1].replace(/^description:[ \t]+([^\r\n]+)$/m,(line,value:string)=>
      /^["'|>{\[]/.test(value) || !value.includes(': ') ? line : `description: ${JSON.stringify(value)}`);
    let data: any; try { data=Bun.YAML.parse(yaml); } catch { throw new Error(`Invalid skill frontmatter: ${name}`); }
    const description=typeof data?.metadata?.['short-description']==='string' ? data.metadata['short-description'] : data?.description;
    if(typeof description!=='string' || !description.trim()) throw new Error(`Missing skill description: ${name}`);
    const id=`lifeos-${name.toLowerCase()}`; const p=`.agents/skills/${id}/SKILL.md`;
    if(contents.has(p)) throw new Error(`Duplicate skill name: ${name}`);
    const summary=description.replace(/\s+/g,' ').slice(0,900);
    contents.set(p,`---\nname: ${id}\ndescription: ${JSON.stringify(summary)}\n---\n\n# ${name}\n\nRead and follow the complete live skill at \`${base}/skills/${name}/SKILL.md\`. Resolve its referenced files and tools relative to that original skill directory. Request any required native permissions.\n`);
  }
  if(contents.size===1) throw new Error('No discoverable LifeOS skills');
  for(const [p,s] of contents) if(Buffer.byteLength(s)>24000) throw new Error(`Generated file exceeds 24000 bytes: ${p}`);
  const files=[...contents].map(([path,value])=>({path,hash:hash(value)}));
  return {manifest:{version:1,install,files},contents};
}
function unchanged(root:string, e:Entry): boolean {
  safeParents(root,e.path); const p=pathFor(root,e.path);
  return regular(p) && hash(readFileSync(p,'utf8'))===e.hash;
}
function cleanup(root:string, entries:Entry[]):void {
  for(const e of entries) if(unchanged(root,e)) unlinkSync(pathFor(root,e.path));
  // Only skill directories are exclusive to this mount. Rules is a shared directory.
  const dirs=new Set(entries.filter(e=>e.path!==rule).map(e=>dirname(pathFor(root,e.path))));
  for(const d of dirs) {try {rmdirSync(d);} catch { /* not empty */ }}
}
function lock(root:string):()=>void {
  mkdirParents(root,state); const p=join(root,'.agents','lifeos-foundation','lock');
  writeFileSync(p,'locked\n',{flag:'wx'});
  return ()=>{unlinkSync(p);};
}
export function mount(o:Options):{changed:boolean} {
  const root=resolve(o.workspace); if(!lstatSync(root).isDirectory()) throw new Error('Workspace must be a directory');
  const desired=plan(o.install); const old=load(root);
  if(!old) {try {lstatSync(dirname(pathFor(root,state))); throw new Error('Existing state directory without a valid manifest');} catch(err) {if((err as NodeJS.ErrnoException).code!=='ENOENT') throw err;}}
  if(old && JSON.stringify(old)!==JSON.stringify(desired.manifest)) throw new Error('Existing mount differs; unmount before remounting');
  for(const e of desired.manifest.files) {
    safeParents(root,e.path); const p=pathFor(root,e.path);
    if(!old && e.path!==rule) {try {lstatSync(dirname(p)); throw new Error(`Existing skill directory: ${dirname(p)}`);} catch(err) {if((err as NodeJS.ErrnoException).code!=='ENOENT') throw err;}}
    if(existsSync(p) && (!old || !unchanged(root,e))) throw new Error(`Existing or modified file: ${p}`);
  }
  const release=lock(root); let changed=false;
  try {
    // Revalidate after acquiring the exclusive lock; never adopt a concurrent mount.
    const current=load(root); if(JSON.stringify(current)!==JSON.stringify(old)) throw new Error('Concurrent mount');
    if(!old) {writeFileSync(pathFor(root,state),JSON.stringify(desired.manifest,null,2)+'\n',{flag:'wx'}); changed=true;}
    for(const e of desired.manifest.files) {
      const p=pathFor(root,e.path); if(unchanged(root,e)) continue;
      mkdirParents(root,e.path); writeFileSync(p,desired.contents.get(e.path)!,{flag:'wx'}); changed=true;
    }
  } finally {release();}
  return {changed};
}
export function unmount(o:Options):{changed:boolean} {
  const root=resolve(o.workspace), old=load(root); if(!old) return {changed:false};
  const release=lock(root);
  try {
    if(JSON.stringify(load(root))!==JSON.stringify(old)) throw new Error('Concurrent mount');
    for(const e of old.files) {safeParents(root,e.path); const p=pathFor(root,e.path); if(existsSync(p)&&!unchanged(root,e)) throw new Error(`Modified owned file: ${p}`);}
    cleanup(root,old.files); unlinkSync(pathFor(root,state));
  } finally {release();}
  try {rmdirSync(join(root,'.agents','lifeos-foundation'));} catch {}
  return {changed:true};
}
export function inspect(o:Options):{state:'absent'|'configured'|'drift';runtimeVerified:false;detail:string} {
  const root=resolve(o.workspace), m=load(root);
  if(!m) return {state:'absent',runtimeVerified:false,detail:'No project mount; discovery and runtime unverified'};
  const ok=resolve(o.install)===m.install && m.files.every(e=>unchanged(root,e));
  return {state:ok?'configured':'drift',runtimeVerified:false,detail:'File integrity only; discovery and runtime unverified'};
}
