#!/usr/bin/env bun
/**
 * SeedPulse — Interview final step. Seeds Pulse from the now-populated USER
 * tree by regenerating the derived artifacts Pulse reads
 * (PRINCIPAL_TELOS.md, LIFEOS_STATE.json) via the shipped LIFEOS/TOOLS generators.
 * Best-effort: missing generators are reported, not fatal — Pulse simply shows
 * scaffold state until they run. Refuses on a dev tree unless --allow-dev.
 *
 * Usage:
 *   bun SeedPulse.ts [--config-root <dir>] [--config-dir <dir>] [--apply] [--allow-dev]
 */

import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { refuseDevInstallWrites } from "./InstallEngine";
import { assertInstallerPath, expandLeadingHome, installerStat } from "./lib/env-expand";

const OUTPUTS: Record<string, string> = {
  "GenerateTelosSummary.ts": "PRINCIPAL_TELOS.md",
  "UpdateLifeosState.ts": "LIFEOS_STATE.json",
};

function main(): void {
  const a = process.argv.slice(2);
  const get = (f: string): string | undefined => {
    const i = a.indexOf(f);
    return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
  };
  const home = process.env.HOME || homedir(); // public issue #1729, @umair-a11y
  const configRoot = resolve(expandLeadingHome(get("--config-root") || process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), home));
  const configDir = resolve(expandLeadingHome(get("--config-dir") || process.env.LIFEOS_CONFIG_DIR || join(home, ".config", "LIFEOS"), home));
  const apply = a.includes("--apply");
  const allowDev = a.includes("--allow-dev");

  // The generators write under LIFEOS_CONFIG_DIR, so the data home is a target too.
  refuseDevInstallWrites(configRoot, [join(configRoot, "LIFEOS"), configDir], allowDev);

  const toolsDir = join(configRoot, "LIFEOS", "TOOLS");
  const present = Object.keys(OUTPUTS).filter((g) => existsSync(join(toolsDir, g)));
  const missing = Object.keys(OUTPUTS).filter((g) => !present.includes(g));

  if (!apply) {
    // Dry-run must ALSO fail LOUD when no generators are present: a Setup driver that
    // probes dry-run first otherwise sees ok:true on an undeployed runtime (the apply
    // path already fails loud; this closes the same hole on the dry-run path).
    const okDry = present.length > 0;
    const blocker = present.length === 0 ? `no Pulse generators present under ${toolsDir} — was the LIFEOS runtime deployed (DeployCore)?` : undefined;
    console.log(JSON.stringify({ ok: okDry, dryRun: true, willRun: present, missing, toolsDir, blocker }, null, 2));
    process.exit(okDry ? 0 : 1);
  }

  const ran: string[] = [];
  const failed: Array<{ tool: string; error: string }> = [];
  const userDir = join(configRoot, "LIFEOS", "USER");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_CONFIG_DIR: configRoot,
    LIFEOS_CONFIG_DIR: configDir,
    LIFEOS_DIR: join(configRoot, "LIFEOS"),
    LIFEOS_CONFIG_PATH: join(userDir, "CONFIG", "LIFEOS_CONFIG.toml"),
  };
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.LIFEOS_SKILLS_DIR;
  if (env.PROJECTS_DIR) env.PROJECTS_DIR = expandLeadingHome(env.PROJECTS_DIR, home);
  for (const g of present) {
    try {
      const realUser = realpathSync(userDir);
      const output = join(realUser, "TELOS", OUTPUTS[g]);
      refuseDevInstallWrites(configRoot, [output], allowDev);
      assertInstallerPath(output, realUser);
      execFileSync("bun", [join(toolsDir, g)], {
        stdio: "pipe",
        env,
        timeout: 60000,
      });
      if (!installerStat(output)?.isFile()) throw new Error(`generator did not write ${output}`);
      ran.push(g);
    } catch (err) {
      failed.push({ tool: g, error: err instanceof Error ? err.message : String(err) });
    }
  }
  // Fail LOUD when nothing was actually seeded: an empty `present` set (no
  // generators found — runtime not deployed) previously read as ok:true because
  // `failed` was also empty. ok now requires at least one generator to have run.
  const ok = failed.length === 0 && present.length > 0;
  const blocker = present.length === 0 ? `no Pulse generators present under ${toolsDir} — was the LIFEOS runtime deployed (DeployCore)?` : undefined;
  console.log(JSON.stringify({ ok, written: ran.length > 0, ran, failed, missing, blocker }, null, 2));
  process.exit(ok ? 0 : 1);
}

main();
