import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BRIEF_START, nextPrompt, renderBrief } from "../sessions/brief.ts";
import { buildEvidence, buildLedger, type LedgerConfig } from "../sessions/ledger.ts";
import { parseProject } from "../sessions/projects.ts";
import type { SessionRow } from "../sessions/source.ts";

const FX = join(import.meta.dir, "fixtures", "projects");
const GOLDEN = JSON.parse(readFileSync(join(import.meta.dir, "parity", "golden", "brief.json"), "utf8")) as {
  now: string;
  start: string;
  end: string;
  projects: Record<string, { brief: string; next_prompt: string }>;
};
const TODAY = GOLDEN.now.slice(0, 10);
const CFG: LedgerConfig = {
  parallel_days: 7, repeat_days: 14, drift_days: 2, recent_days: 14, now: "2026-11-28T12:00:00.000Z",
  match: { lifeRoots: ["/Users/a/USER"], systemDirs: [], mountNames: [] },
};
const slugs = readdirSync(FX).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
const projects = slugs.map((s) => parseProject(s, readFileSync(join(FX, `${s}.md`), "utf8")));
/** One tracked computer with no sessions: the reference's "no sessions" case. */
const evidence = [buildEvidence("mac", { status: "ok", rows: [], schema_version: 6, fetched_at: CFG.now }, projects, TODAY, CFG)];
const ledger = buildLedger(evidence, projects, TODAY, CFG);
for (const p of ledger.projects) p.flags = []; // the reference golden is built with no flags

describe("renderBrief matches the reference brief", () => {
  test("the golden covers every fixture project", () => expect(Object.keys(GOLDEN.projects).sort()).toEqual(slugs));
  test("the neutral start marker is the one in use", () => expect(BRIEF_START).toBe(GOLDEN.start));
  for (const p of projects)
    test(p.slug, () => {
      // Life2 names the state file from the USER root, so the vault prefix leads the reference's path.
      const want = GOLDEN.projects[p.slug]!.brief.replace(" · state file 40_PROJECTS/", " · state file VAULT/40_PROJECTS/");
      expect(renderBrief(p, ledger, evidence, TODAY, 14)).toBe(want);
      expect(renderBrief(p, ledger, evidence, TODAY, 14, "MINE/40_PROJECTS")).toContain(" · state file MINE/40_PROJECTS/" + p.slug + "/PROJECT.md");
    });
});

describe("renderBrief across computers", () => {
  const p = projects.find((x) => x.slug === "alpha")!;
  const row = (id: string, agent: string): SessionRow => ({
    id, agent, project: "", machine: "m", git_branch: null, started_at: "2026-11-27T10:00:00Z", ended_at: null,
    last_activity_at: "2026-11-27T10:00:00Z", parent_session_id: null, is_automated: false, message_count: 1,
    cost_microdollars: null, input_tokens: null, output_tokens: null, title: "TITLE-LEAK", cwd: "/work/alpha",
    touched_paths: [], written_paths: [], milestone_ids_seen: [],
  });
  test("recent work shows per-computer counts and never a title", () => {
    const mac = buildEvidence("mac", { status: "ok", rows: [row("a", "Claude Code"), row("b", "Codex"), row("c", "Codex")], schema_version: 6, fetched_at: CFG.now }, projects, TODAY, CFG);
    const pc = buildEvidence("pc", { status: "not tracked", code: "no-rows", reason: "x", since: CFG.now }, projects, TODAY, CFG);
    const l = buildLedger([mac, pc], projects, TODAY, CFG);
    const text = renderBrief(p, l, [mac, pc], TODAY, 14);
    expect(text).toContain("RECENT WORK (14 days, all tools)\n  mac: 3 sessions (Codex 2, Claude Code 1)\n  pc: not tracked\n");
    expect(text).not.toContain("TITLE-LEAK");
  });
  test("a profile computer with no evidence file is not tracked in recent work", () => {
    const mac = buildEvidence("mac", { status: "ok", rows: [], schema_version: 6, fetched_at: CFG.now }, projects, TODAY, CFG);
    const l = buildLedger([mac], projects, TODAY, { ...CFG, machines: ["mac", "pc"] });
    expect(renderBrief(p, l, [mac], TODAY, 14)).toContain("RECENT WORK (14 days, all tools)\n  mac: 0 sessions\n  pc: not tracked\n");
  });
  test("no evidence at all is not tracked, never none", () => {
    const text = renderBrief(p, buildLedger([], projects, TODAY, CFG), [], TODAY, 14);
    expect(text).toContain("RECENT WORK (14 days, all tools)\n  not tracked\n");
  });
});

describe("nextPrompt", () => {
  const tail = (s: string) => s.split("\n").slice(s.split("\n").indexOf("") + 1);
  for (const p of projects) {
    const progress = ledger.projects.find((x) => x.slug === p.slug)!;
    test(`${p.slug}: wording follows the reference next prompt`, () => {
      const got = nextPrompt(p, ledger);
      if (!progress.current_step) {
        expect(got).toBeNull();
        return;
      }
      expect(got).not.toBeNull();
      const ours = got!.split("\n");
      const ref = GOLDEN.projects[p.slug]!.next_prompt.split("\n");
      const from = (lines: string[]) => lines.slice(lines.findIndex((l) => l.startsWith("Before making changes")));
      const want = from(ref).map((l) =>
        l
          .replace("open this session in", "open this project's sessions in")
          .replace("milestone: <milestone ID or none>", `milestone: ${progress.current_step!.id}`),
      );
      expect(from(ours)).toEqual(want);
      expect(ours).toContain(`Step: ${progress.current_step!.id} ${progress.current_step!.title} (${progress.current_step!.status})`);
      expect(got!.length).toBeLessThanOrEqual(1600);
      expect(tail(got!)[0]).toBe(`Project: ${p.name} (${p.slug})`);
    });
  }
  test("null when no step is doing or todo", () => {
    const done = parseProject(
      "z",
      "---\nstatus: active\n---\n# Z\n\n## Milestones\n| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n| M-ZZ-01 | Build | A | a | done | 2026-01-01 |\n\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n",
    );
    expect(nextPrompt(done, buildLedger([], [done], TODAY, CFG))).toBeNull();
  });
});
