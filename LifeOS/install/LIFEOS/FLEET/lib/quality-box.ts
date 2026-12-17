import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Pair, TestPlan } from "../jobs/quality-checks";
import { FLEET_PATH } from "./probe";
import { checkLimits, gitSource } from "./repo";
import { loadRoster, runOn, sshTransport } from "./roster";
import { cleanup, pickWorkerHost, remoteDir, stage } from "./worker";

export type BoxContext = { checkout: string; base?: string; host?: string };
export type BoxTests = (context: BoxContext, plan: TestPlan) => Promise<Pair[] | null>;

/** Recreate the build on its registered base. The normal stage links the workspace dependency cache
 * before any patch is applied. No model or account is needed to run the check supervisor. */
async function runOnBox({ checkout, base, host }: BoxContext, plan: TestPlan): Promise<Pair[] | null> {
  const source = gitSource(checkout, undefined, base);
  if (!source.ok) return null;
  const git = source.src;
  const options = { linuxOnly: true, runner: "claude" as const, repoKey: git.key };
  const id = "quality-" + randomUUID();
  const roster = loadRoster();
  const exclude = [...(roster.exclude ?? [])];
  let target = host ?? "auto";
  while (true) {
    const pick = pickWorkerHost(target, { ...options, roster: { ...roster, exclude } });
    if (!pick.ok && target === "auto") return null;
    target = "auto";
    if (!pick.ok) continue;
    exclude.push(pick.host.name);
    const box = pick.host;
    try {
      await stage({ host: box, id, cwd: checkout, git, runner: "claude", prompt: "Run pre-PR quality checks" });
      try {
        const dir = remoteDir(id);
        const put = await runOn(sshTransport, box, `cat > ${dir}/quality-checks.ts`, 30_000,
          Bun.file(join(import.meta.dir, "../jobs/quality-checks.ts")));
        if (put.code !== 0) continue;
        const limits = checkLimits(git.url, box.name);
        const r = await runOn(sshTransport, box, `export PATH=${FLEET_PATH}; bun ${dir}/quality-checks.ts ${dir}`,
          7_200_000, new Blob([JSON.stringify({ plan, limits })]));
        if (r.code !== 0) continue;
        const pairs = JSON.parse(r.out);
        if (Array.isArray(pairs) && pairs.length === plan.files.length) return pairs;
      } finally { await cleanup({ host: box, id }).catch(() => {}); }
    } catch { /* Placement or transport lost. Try normal placement, never the coordinator. */ }
  }
}

// A missing roster or failed placement is also retryable.
export const boxTests: BoxTests = (context, plan) => runOnBox(context, plan).catch(() => null);
