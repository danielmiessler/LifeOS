import {copyFileSync,existsSync,rmSync} from 'fs';
import {join} from 'path';

/**
 * The brand faces (Advocate display, Concourse text and numbers, Triplicate labels), by file in Observability/public/fonts
 * and the names workspace.css loads them under. They are commercially licensed and are not in the public release, so a
 * missing file is normal.
 */
export const brandFontFiles:Record<string,string>={'concourse_t3_regular-webfont.woff':'body.woff','advocate_34_narr_reg.woff2':'display.woff2','concourse_t3_bold.otf':'body-bold.otf','triplicate_a_code_regular.woff2':'mono.woff2'};
/** The faces Pulse hosts in the same folder: Jura behind Advocate and Concourse, Geist Mono behind Triplicate. */
export const shippedFontFiles:Record<string,string>={'Jura-0.woff2':'jura.woff2','GeistMono-0.woff2':'geist-mono.woff2'};
/** Every face workspace.css loads. */
export const bundledFontFiles:Record<string,string>={...brandFontFiles,...shippedFontFiles};

/**
 * Copy each font from `files` that exists in `fontsDir` into the app assets; a missing file is skipped, any copy of it
 * left by an earlier build is removed so the bundle matches what is installed, and the CSS font stacks fall back to the
 * next face. Returns the destination names that were copied, so the build can say what it bundled.
 */
export function copyOptionalFonts(fontsDir:string,assetsDir:string,files:Record<string,string>):string[]{
  const copied:string[]=[];
  for(const [source,dest] of Object.entries(files)){
    const from=join(fontsDir,source);
    if(!existsSync(from)){rmSync(join(assetsDir,dest),{force:true});continue;}
    copyFileSync(from,join(assetsDir,dest));
    copied.push(dest);
  }
  return copied;
}
