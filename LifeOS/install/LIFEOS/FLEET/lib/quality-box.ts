import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { safeDataName } from "../jobs/check-recipe";
import type { Pair, TestPlan } from "../jobs/quality-checks";
import { reportDataGap } from "./placement";
import { everyBox, knownGaps, recordGap, type Gap } from "./prerequisites";
import { FLEET_PATH } from "./probe";
import { checkLimits, gitSource, repoTestData } from "./repo";
import { loadRoster, runOn, sshTransport } from "./roster";
import { cleanup, pickWorkerHost, remoteDir, stage } from "./worker";

export type BoxContext = { checkout: string; base?: string; host?: string };
export type BoxResult = Pair[] | { prerequisite: Gap };
export type BoxTests = (context: BoxContext, plan: TestPlan) => Promise<BoxResult | null>;

/** The plan as a box gets it, with the repo's test data folders when it declares any. */
export function withTestData(plan: TestPlan, repoUrl: string): TestPlan {
  const testData = repoTestData(repoUrl);
  return testData.length ? { ...plan, testData } : plan;
}

/** A box's report that it lacks a browser prerequisite or test data, named after the box and kept so placement avoids it
 *  for this repo. An app the repo never starts is no box's fault: recording it would stop quality for every other change too. */
export function boxGap(output: unknown, host: string, repo: string): { prerequisite: Gap } | undefined {
  const p = (output as { prerequisite?: Record<string, unknown> } | null)?.prerequisite;
  if (!p || Array.isArray(output) || !["what", "where", "how"].every(k => typeof p[k] === "string" && p[k])) return;
  const gap: Gap = { host, what: String(p.what), where: String(p.where), how: String(p.how), ...(p.byFleet === true && { byFleet: true }),
    ...(safeDataName(p.data) && { data: String(p.data) }) };
  if (p.app === true) return { prerequisite: everyBox(gap) };
  if (gap.data) {
    // Quality runs also skip boxes short of a browser, so those cannot be the ones that hold the data.
    const skipped = new Map([...knownGaps(repo)].map(([name, g]) => [name, g.what]));
    return { prerequisite: reportDataGap(gap, repo, { runner: "claude", skipped }) };
  }
  recordGap(repo, gap);
  return { prerequisite: gap };
}

/** Recreate the build on its registered base. The normal stage links the workspace dependency cache
 * before any patch is applied. No model or account is needed to run the check supervisor. */
async function runOnBox({ checkout, base, host }: BoxContext, plan: TestPlan): Promise<BoxResult | null> {
  const source = gitSource(checkout, undefined, base);
  if (!source.ok) return null;
  const git = source.src;
  const options = { linuxOnly: true, runner: "claude" as const, repoKey: git.key };
  const id = "quality-" + randomUUID();
  const roster = loadRoster();
  const exclude = [...(roster.exclude ?? [])];
  const gaps = knownGaps(git.key);
  const skipped = new Map([...gaps].map(([name, gap]) => [name, `lacks ${gap.what} for this repo's browser tests`]));
  let target = host ?? "auto";
  while (true) {
    const pick = pickWorkerHost(target, { ...options, roster: { ...roster, exclude }, skipped });
    if (!pick.ok && target === "auto") {
      // Only when every box lacks it is the gap the answer. A busy box is a retry.
      const boxes = roster.machines.filter(m => !m.self && m.os === "linux" && !roster.exclude?.includes(m.name));
      const gap = boxes.length && boxes.every(m => gaps.has(m.name)) ? gaps.get(boxes[0]!.name) : undefined;
      return gap ? { prerequisite: gap } : null;
    }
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
          7_200_000, new Blob([JSON.stringify({ plan: withTestData(plan, git.url), limits })]));
        if (r.code !== 0) continue;
        const pairs = JSON.parse(r.out);
        const missing = boxGap(pairs, box.name, git.key);
        if (missing) return missing;
        if (Array.isArray(pairs) && pairs.length === plan.files.length) return pairs;
      } finally { await cleanup({ host: box, id }).catch(() => {}); }
    } catch { /* Placement or transport lost. Try normal placement, never the coordinator. */ }
  }
}

// A missing roster or failed placement is also retryable.
export const boxTests: BoxTests = (context, plan) => runOnBox(context, plan).catch(() => null);
