/** The Fleet supervisors installed as login services, read from their own unit files. FLEET/InstallSupervise.ts writes them; Vigil watches them. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LAUNCH_AGENTS } from "./LaunchAgent";
import { UNIT_DIR } from "./SystemdUser";

/** The label of each repo's supervisor service: this, then the repo's slug. */
export const FLEET_SUPERVISE_PREFIX = "com.lifeos.fleet-supervise.";

/** `repo` and `health` are missing when the unit file is damaged. */
export type InstalledSupervisor = { label: string; slug: string; repo?: string; health?: string };

const unescapeXml = (s: string) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** The health file lies beside the log the unit names, so a service of a LifeOS folder other than this one is found too. */
export function installedSupervisors(dir = process.platform === "linux" ? UNIT_DIR : LAUNCH_AGENTS): InstalledSupervisor[] {
  return (existsSync(dir) ? readdirSync(dir).sort() : []).flatMap(name => {
    const label = name.replace(/\.(?:plist|service)$/, "");
    if (label === name || !label.startsWith(FLEET_SUPERVISE_PREFIX)) return [];
    let text = "";
    try { text = readFileSync(join(dir, name), "utf8"); } catch { /* still installed, so still listed */ }
    const repo = /--repo(?:<\/string>\s*<string>|\s+)([\w.-]+\/[\w.-]+)/.exec(text)?.[1];
    const plistLog = /<key>StandardOutPath<\/key>\s*<string>([^<]+)</.exec(text)?.[1], unitLog = /^StandardOutput=append:(.+)$/m.exec(text)?.[1];
    const log = plistLog ? unescapeXml(plistLog) : unitLog?.replaceAll("%%", "%");
    return [{ label, slug: label.slice(FLEET_SUPERVISE_PREFIX.length), repo, health: log?.replace(/\.log$/, ".health.json") }];
  });
}
