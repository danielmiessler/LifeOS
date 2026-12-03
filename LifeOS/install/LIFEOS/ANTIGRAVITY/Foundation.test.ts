import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mount, unmount, inspect } from './Foundation';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lifeos-agy-test-'));
  const workspace = join(root, 'project espaço-漢'); const install = join(root, 'install espaço-漢');
  mkdirSync(workspace, {recursive:true}); mkdirSync(join(install,'skills','Development'),{recursive:true});
  mkdirSync(join(install,'LIFEOS','TOOLS'),{recursive:true});
  writeFileSync(join(install,'LIFEOS','TOOLS','Cortex.ts'),'synthetic');
  writeFileSync(join(install,'LIFEOS','LIFEOS_SYSTEM_PROMPT.md'),'synthetic');
  writeFileSync(join(install,'skills','Development','SKILL.md'),'---\nname: Development\ndescription: Synthetic coding workflow\n---\nInstructions');
  return {root,workspace,install};
}
function junctionAvailable():boolean {
  const f=fixture(); const target=join(f.root,'probe-target'); mkdirSync(target);
  try {symlinkSync(target,join(f.root,'probe-link'),process.platform==='win32'?'junction':'dir'); return true;} catch {return false;}
}
const supportsJunction=junctionAvailable();
test('fresh mount and repeat are idempotent and discoverable paths are project scoped',()=>{
  const f=fixture(); mount(f); const a=inspect(f); expect(a.state).toBe('configured');
  expect(a.runtimeVerified).toBe(false); expect(mount(f).changed).toBe(false);
  expect(existsSync(join(f.workspace,'.agents','rules','lifeos-foundation.md'))).toBe(true);
  expect(existsSync(join(f.workspace,'.agents','skills','lifeos-development','SKILL.md'))).toBe(true);
});
test('preserves existing user settings, instructions, hooks and commands',()=>{
  const f=fixture(); mkdirSync(join(f.workspace,'.agents','commands'),{recursive:true});
  const paths=['AGENTS.md','.agents/hooks.json','.agents/settings.json','.agents/commands/mine'];
  for(const p of paths) writeFileSync(join(f.workspace,p),'user bytes');
  mount(f); unmount(f); for(const p of paths) expect(readFileSync(join(f.workspace,p),'utf8')).toBe('user bytes');
});
test('unmount refuses changed owned file and preserves it',()=>{
  const f=fixture(); mount(f); const p=join(f.workspace,'.agents','rules','lifeos-foundation.md');
  writeFileSync(p,'user change'); expect(()=>unmount(f)).toThrow(); expect(readFileSync(p,'utf8')).toBe('user change');
});
test('invalid ownership record is rejected without modifying files',()=>{
  const f=fixture(); mount(f); const p=join(f.workspace,'.agents','lifeos-foundation','manifest.json');
  writeFileSync(p,'{invalid'); expect(()=>unmount(f)).toThrow(); expect(readFileSync(p,'utf8')).toBe('{invalid');
});
test('pre-existing managed path blocks mount without modifying it',()=>{
  const f=fixture(); const p=join(f.workspace,'.agents','rules','lifeos-foundation.md');
  mkdirSync(join(f.workspace,'.agents','rules'),{recursive:true}); writeFileSync(p,'foreign');
  expect(()=>mount(f)).toThrow(); expect(readFileSync(p,'utf8')).toBe('foreign');
});
test('pre-existing empty skill directory is neither adopted nor removed',()=>{
  const f=fixture(); const p=join(f.workspace,'.agents','skills','lifeos-development'); mkdirSync(p,{recursive:true});
  expect(()=>mount(f)).toThrow(); expect(existsSync(p)).toBe(true);
});
test('pre-existing state directory is not adopted or removed',()=>{
  const f=fixture(); const p=join(f.workspace,'.agents','lifeos-foundation'); mkdirSync(p,{recursive:true});
  expect(()=>mount(f)).toThrow(); expect(existsSync(p)).toBe(true);
});
test('unmount removes only owned files and is repeatable',()=>{
  const f=fixture(); mount(f); const p=join(f.workspace,'.agents','skills','lifeos-development','other.txt');
  writeFileSync(p,'keep'); unmount(f); expect(readFileSync(p,'utf8')).toBe('keep'); expect(unmount(f).changed).toBe(false);
});
test('foreign skill directory is preserved without reporting drift',()=>{
  const f=fixture(); const p=join(f.workspace,'.agents','skills','other-skill'); mkdirSync(p,{recursive:true}); writeFileSync(join(p,'SKILL.md'),'user skill');
  mount(f); expect(inspect(f).state).toBe('configured'); unmount(f); expect(readFileSync(join(p,'SKILL.md'),'utf8')).toBe('user skill');
});
test('missing dependencies fail before writing',()=>{
  const f=fixture(); expect(()=>mount({...f,install:join(f.root,'missing')})).toThrow(); expect(existsSync(join(f.workspace,'.agents'))).toBe(false);
});
test('rule is below 24000 bytes and generated wrappers preserve source paths',()=>{
  const f=fixture(); mount(f); const r=readFileSync(join(f.workspace,'.agents','rules','lifeos-foundation.md'),'utf8');
  const s=readFileSync(join(f.workspace,'.agents','skills','lifeos-development','SKILL.md'),'utf8');
  expect(Buffer.byteLength(r)).toBeLessThan(24000); expect(s).toContain(f.install.replaceAll('\\','/'));
});
test('tampered ownership paths cannot escape workspace',()=>{
  const f=fixture(); mount(f); const p=join(f.workspace,'.agents','lifeos-foundation','manifest.json');
  const m=JSON.parse(readFileSync(p,'utf8')); m.files[0].path='../../escape'; writeFileSync(p,JSON.stringify(m));
  expect(()=>unmount(f)).toThrow();
});
test.skipIf(!supportsJunction)('symlinked discovery directories are rejected',()=>{
  const f=fixture(); const target=join(f.root,'target'); mkdirSync(target); mkdirSync(join(f.workspace,'.agents'));
  symlinkSync(target,join(f.workspace,'.agents','rules'),process.platform==='win32'?'junction':'dir');
  expect(()=>mount(f)).toThrow();
});
test('interrupted mount with a missing owned file can be repaired',()=>{
  const f=fixture(); mount(f); const p=join(f.workspace,'.agents','rules','lifeos-foundation.md'); unlinkSync(p);
  expect(inspect(f).state).toBe('drift'); expect(mount(f).changed).toBe(true); expect(inspect(f).state).toBe('configured');
});
test('lock contention refuses a concurrent operation',()=>{
  const f=fixture(); mount(f); const p=join(f.workspace,'.agents','lifeos-foundation','lock'); writeFileSync(p,'busy');
  expect(()=>mount(f)).toThrow(); expect(()=>unmount(f)).toThrow(); expect(inspect(f).state).toBe('configured');
});
test('malformed user settings are left unchanged',()=>{
  const f=fixture(); mkdirSync(join(f.workspace,'.agents'),{recursive:true}); const p=join(f.workspace,'.agents','settings.json');
  writeFileSync(p,'{malformed'); mount(f); unmount(f); expect(readFileSync(p,'utf8')).toBe('{malformed');
});
test('legacy plain descriptions with a colon are supported',()=>{
  const f=fixture(); writeFileSync(join(f.install,'skills','Development','SKILL.md'),'---\nname: Development\ndescription: Help with tasks: build and test\n---\nInstructions');
  expect(()=>mount(f)).not.toThrow();
});
test('upstream skill catalog can be mounted without hooks or manifests',()=>{
  const f=fixture(); const install=resolve(import.meta.dir,'..','..'); mount({workspace:f.workspace,install});
  expect(existsSync(join(f.workspace,'.agents','hooks.json'))).toBe(false);
  expect(existsSync(join(f.workspace,'.agents','skills.json'))).toBe(false);
  expect(existsSync(join(f.workspace,'.agents','skills','lifeos-development','SKILL.md'))).toBe(true);
});
test('simultaneous processes leave a valid recoverable mount',async()=>{
  const f=fixture(); const module=join(import.meta.dir,'Foundation.ts');
  const script='import {mount} from '+JSON.stringify(module)+';try{mount('+JSON.stringify({workspace:f.workspace,install:f.install})+')}catch(e){process.exitCode=1}';
  const a=Bun.spawn([process.execPath,'-e',script],{stdout:'ignore',stderr:'ignore'});
  const b=Bun.spawn([process.execPath,'-e',script],{stdout:'ignore',stderr:'ignore'});
  const codes=await Promise.all([a.exited,b.exited]); expect(codes).toContain(0);
  expect(inspect(f).state).toBe('configured'); unmount(f);
});
