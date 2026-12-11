import {copyFileSync,existsSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
// The brand faces (Advocate display, Concourse text, Triplicate labels) are commercially licensed and are not in the
// public release: an install that has the files bundles them, and style-v3.css draws the next face in each stack
// for any that are missing.
export const brandFontSources:[string,string][]=[['advocate_34_narr_reg.woff2','display.woff2'],['concourse_t3_regular-webfont.woff','body.woff'],['concourse_t3_bold.otf','bold.otf'],['triplicate_a_code_regular.woff2','mono.woff2']];
// The two faces Pulse itself hosts (Observability/public/fonts): Jura after Advocate and Concourse, Geist Mono after Triplicate.
export const shippedFontSources:[string,string][]=[['Jura-0.woff2','jura.woff2'],['GeistMono-0.woff2','geist-mono.woff2']];
/** Every face style-v3.css loads, by source file in Observability/public/fonts and the name it is copied to under dist/fonts. */
export const fontSources:[string,string][]=[...brandFontSources,...shippedFontSources];
/** Copy each face of `sources` that exists in `fontsDir` into `destDir`; a missing file is skipped. Returns the destination names copied. */
export function copyPresentFonts(fontsDir:string,destDir:string,sources:[string,string][]=fontSources):string[]{
 mkdirSync(destDir,{recursive:true});
 const copied:string[]=[];
 for(const [source,dest] of sources){
  const from=join(fontsDir,source);
  if(!existsSync(from))continue;
  copyFileSync(from,join(destDir,dest));
  copied.push(dest);
 }
 return copied;
}
/** The app icon: the one Pulse Desktop was built with when it exists, else the logo the dashboard ships. */
export function iconSource(root:string,has:(path:string)=>boolean=existsSync):string|null{
 return [join(root,'../Desktop/assets/icon.png'),join(root,'../Observability/public/lifeos-logo.png')].find(has)??null;
}
