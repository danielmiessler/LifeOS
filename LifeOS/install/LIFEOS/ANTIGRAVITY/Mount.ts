#!/usr/bin/env bun
/** Project-scoped CLI. Never modifies Antigravity global configuration. */
import { resolve } from 'node:path';
import { inspect, mount, unmount } from './Foundation';

const args=process.argv.slice(2);
function value(flag:string):string|undefined {
  const i=args.indexOf(flag); if(i<0) return undefined;
  if(i===args.length-1 || args[i+1].startsWith('--')) throw new Error(`${flag} requires a path`);
  return args[i+1];
}
try {
  if(args.includes('--help')) {
    console.log('bun LIFEOS/ANTIGRAVITY/Mount.ts --workspace <project> [--install <lifeos-root>] [--check | --unmount]');
  } else {
    const workspace=value('--workspace'), install=value('--install') ?? resolve(import.meta.dir,'..','..');
    if(!workspace) throw new Error('--workspace is required');
    if(args.includes('--check') && args.includes('--unmount')) throw new Error('Choose --check or --unmount');
    const known=new Set(['--workspace','--install','--check','--unmount']);
    for(let i=0;i<args.length;i++) {if(!known.has(args[i])) throw new Error(`Unknown argument: ${args[i]}`); if(args[i]==='--workspace'||args[i]==='--install') i++;}
    const opts={workspace,install};
    if(args.includes('--check')) {const result=inspect(opts); console.log(JSON.stringify(result,null,2)); if(result.state!=='configured') process.exitCode=1;}
    else console.log(JSON.stringify(args.includes('--unmount')?unmount(opts):mount(opts),null,2));
  }
} catch(e) {console.error(`Antigravity foundation: ${e instanceof Error?e.message:String(e)}`); process.exitCode=2;}
