import {mkdirSync,copyFileSync,existsSync,cpSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {invariant} from './model';
import {fontSources,shippedFontSources,copyPresentFonts,iconSource} from './assets';
const root=import.meta.dir,dist=join(root,'dist');
invariant(root.endsWith('/Dashboard'),'build is scoped to Dashboard');
if(existsSync(dist)){invariant(realpathSync(dist)===dist,'dist must not be a symlink');rmSync(dist,{recursive:true})}
mkdirSync(join(dist,'fonts'),{recursive:true});
// Bundle whichever brand faces are installed plus the two Pulse ships; a missing brand file is normal, a missing shipped face is a broken checkout.
const bundledFonts=copyPresentFonts(join(root,'../Observability/public/fonts'),join(dist,'fonts'),fontSources);
for(const [,dest] of shippedFontSources)invariant(bundledFonts.includes(dest),`the shipped face ${dest} is missing from Observability/public/fonts`);
if(bundledFonts.length===shippedFontSources.length)console.warn('No brand fonts found; using the Pulse faces.');
const icon=iconSource(root);invariant(icon,'an app icon exists (the Pulse Desktop icon, or the shipped dashboard logo)');copyFileSync(icon,join(dist,'icon.png'));
copyFileSync(join(root,'index.html'),join(dist,'index.html'));
copyFileSync(join(root,'style-v3.css'),join(dist,'style.css'));
const backend=await Bun.build({entrypoints:[join(root,'main.ts'),join(root,'preload.ts')],outdir:dist,target:'node',format:'cjs',naming:'[name].cjs',external:['electron']});invariant(backend.success,backend.logs.map(String).join('\n'));
const front=await Bun.build({entrypoints:[join(root,'renderer.ts')],outdir:dist,target:'browser',naming:'renderer.js'});invariant(front.success,front.logs.map(String).join('\n'));
if(process.argv.includes('--package')){
 const {packager}=await import('../Desktop/node_modules/@electron/packager');
 const stage=join(root,'stage');if(existsSync(stage))rmSync(stage,{recursive:true});mkdirSync(stage,{recursive:true});cpSync(dist,join(stage,'dist'),{recursive:true});
 await Bun.write(join(stage,'package.json'),JSON.stringify({name:'pulse-dashboard',productName:'Pulse Dashboard',version:'2.0.0',main:'dist/main.cjs'}));
 const icns=join(root,'../Desktop/dist/Pulse.icns');
 const paths=await packager({dir:stage,name:'Pulse Dashboard',platform:'darwin',arch:process.arch as 'arm64'|'x64',electronVersion:'44.3.0',out:join(root,'release'),overwrite:true,prune:false,asar:true,appBundleId:'ai.lifeos.pulse.dashboard',...(existsSync(icns)?{icon:icns}:{})});
 invariant(paths.length===1&&existsSync(join(paths[0],'Pulse Dashboard.app')),'one app bundle built');console.log(paths[0]);
}
console.log('Dashboard build passed');
