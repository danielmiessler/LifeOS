#!/usr/bin/env bun
/**
 * @version 1.0.0.3
 * DocSyncGate.hook.ts — a system doc change reaches every surface that restates it, in the same turn.
 *
 * Ideal state: when a turn changes how a system works in
 * its doc under LIFEOS/DOCUMENTATION/, every skill guide, intent, command and doc that restates the changed sections
 * was updated or looked at before the turn ends. The shared-ISA change that day updated ISAFormat.md and ISASystem.md
 * and missed the ISA skill's CompleteGuide and Scaffold intent; constitution criterion 9 said to find consumers, and
 * nothing listed them.
 *
 * This turn's work comes from IsaCodeSyncGate's attribution (its own commits and the files its calls named that
 * changed), so a peer session's doc edit never charges this one. Consumers come from LIFEOS/TOOLS/DocSync.ts.
 *
 * BLOCK iff this is not a stop-hook recovery pass and a system doc is this turn's work and a consumer of a section it
 * changed was neither changed nor looked at this turn (a Read of it, or a command or content naming its path).
 * Looking at it is enough: whether it still holds is a judgment, and this gate only makes sure it was made.
 * Fails open on any git or read error.
 */
import { join, resolve } from "path";
import { consumersOf, loadCorpus, SOURCE_DOC, type Consumer } from "../LIFEOS/TOOLS/DocSync";
import { turnMemo } from "./IsaCodeSyncGate.hook";
import { transcriptToolCalls, type ToolCall } from "./lib/transcript-evidence";
import type { HookInput } from "./lib/hook-io";

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };

function git(repo: string, args: string[]): { ok: boolean; out: string } {
  const p = Bun.spawnSync(["git", "-c", "core.quotePath=false", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe", env: GIT_ENV, timeout: 5000 });
  return { ok: p.exitCode === 0, out: p.stdout.toString() };
}

/** Whether any of this turn's calls looked at `rel` in `repo`: read it, or named it in a command or in content. */
export function lookedAt(calls: ToolCall[], repo: string, rel: string): boolean {
  const abs = join(repo, rel);
  return calls.some((c) => {
    if (!c.answered || c.sidechain) return false;
    const i = c.input ?? {};
    for (const p of [i.file_path, i.path, i.notebook_path]) {
      if (typeof p === "string" && (p === abs || resolve(typeof c.cwd === "string" ? c.cwd : repo, p) === abs)) return true;
    }
    return [i.command, i.content, i.new_string].some((t) => typeof t === "string" && (t.includes(abs) || t.includes(rel)));
  });
}

export type DocOwed = { repo: string; doc: string; consumers: Consumer[] };

export function findDocOwed(calls: ToolCall[], memo?: object): DocOwed[] {
  const m = turnMemo(memo, calls);
  const t = m.turn;
  if (!t) return [];
  const owed: DocOwed[] = [];
  for (const repo of t.repos) {
    const work = m.work(repo);
    const docs = [...work.files].filter((f) => SOURCE_DOC.test(f));
    if (docs.length === 0) continue;
    const corpus = loadCorpus(repo);
    for (const doc of docs) {
      // Base: the doc before this turn's oldest commit that touched it, else HEAD.
      const touching = work.commits.filter((c) => git(repo, ["show", "--name-only", "-z", "--format=", c]).out.split("\0").includes(doc));
      const base = touching.length ? `${touching[touching.length - 1]}^` : "HEAD";
      const missing = consumersOf(repo, doc, base, corpus).filter((c) => !work.files.has(c.file) && !lookedAt(calls, repo, c.file));
      if (missing.length) owed.push({ repo, doc, consumers: missing });
    }
  }
  return owed;
}

export async function run(input: HookInput): Promise<object | null> {
  if ((input as { stop_hook_active?: boolean }).stop_hook_active) return null;
  // Scope: the run, for the doc it changed and for the consumer read or updated that answers it. That
  // credit is unordered, so a read in an earlier run of the same prompt would excuse a doc changed after it. A nudge or reminder no longer splits a run, so a read earlier in the same run still counts.
  const turn = transcriptToolCalls(input.transcript_path, "run");
  if (!turn.ok) return null;
  const owed = findDocOwed(turn.calls, input);
  if (owed.length === 0) return null;
  const lines = owed.map((o) => {
    const files = new Map<string, string[]>();
    for (const c of o.consumers) files.set(c.file, [...(files.get(c.file) ?? []), c.section]);
    return `  ${o.doc} changed; these restate what changed:\n${[...files].map(([f, s]) => `    ${f}  (§ ${[...new Set(s)].join(", § ")})`).join("\n")}`;
  });
  return {
    decision: "block",
    reason:
      `DOC SYNC [DocSyncGate]. This turn changed a system doc, but these surfaces restate the sections it changed and were neither updated nor read this turn:\n${lines.join("\n")}\n` +
      `Fix it now, then restate: read each one and bring it in line with the change, or confirm it still holds. A change to how a system works ` +
      `reaches every surface that describes it in the same turn (constitution criterion 9). List them again any time: ` +
      `bun LIFEOS/TOOLS/DocSync.ts consumers <doc> [--base <rev>].`,
  };
}

if (import.meta.main) {
  const { readHookInput } = await import("./lib/hook-io");
  const input = await readHookInput();
  const out = input ? await run(input) : null;
  if (out) console.log(JSON.stringify(out));
  process.exit(0);
}
