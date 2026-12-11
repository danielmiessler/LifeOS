/**
 * VendorSkills — the top-level skill directories git ignores. Those are vendor-owned installs (the harness's
 * claude.ai sync under skills/synced/, an app's own skill such as the Moshi app's), written and rewritten by
 * their owner, kept in no repo and never shipped, so the skill checks that hold our own skills to the standard
 * leave them out. A skill becomes vendor-owned only by a .gitignore line, which names it and says why.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export function vendorSkillDirs(skillsDir: string): string[] {
  if (!existsSync(skillsDir)) return [];
  // A linked directory counts too: an RC snapshot carries the vendor dirs as links to the install's own.
  const isDir = (e: import("node:fs").Dirent): boolean => e.isDirectory() || (e.isSymbolicLink() && (() => { try { return statSync(join(skillsDir, e.name)).isDirectory(); } catch { return false; } })());
  const dirs = readdirSync(skillsDir, { withFileTypes: true }).filter(isDir);
  if (!dirs.length) return [];
  // git refuses a trailing slash on a link ("beyond a symbolic link"), so a link is asked about by its bare name.
  const names = dirs.map((e) => (e.isSymbolicLink() ? e.name : `${e.name}/`));
  try {
    const out = execFileSync("git", ["-C", skillsDir, "check-ignore", "--stdin"], { input: names.join("\n"), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    return out.split("\n").filter(Boolean).map((s) => s.replace(/\/$/, "")).sort();
  } catch (e: any) {
    if (e?.status === 1) return []; // none ignored
    if (/not a git repository/i.test(String(e?.stderr ?? ""))) return []; // outside a repo nothing is declared vendor-owned
    throw new Error(`git check-ignore failed, so the vendor-owned skills are unknown: ${String(e?.stderr || e?.message || "").trim().slice(0, 200)}`);
  }
}
