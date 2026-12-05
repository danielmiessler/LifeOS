import { describe, expect, test } from "bun:test";
import { parseProjects } from "../../LifeOS/install/LIFEOS/PULSE/modules/projects.ts";
import { buildEvidence, buildLedger, type LedgerConfig } from "../sessions/ledger.ts";
import { parseProject, type Project } from "../sessions/projects.ts";
import { REGISTRY_BANNER, renderRegistry, renderRetired } from "../sessions/registry.ts";
import type { SessionRow, SourceResult } from "../sessions/source.ts";

const TODAY = "2026-11-28";
const CFG: LedgerConfig = {
  parallel_days: 7,
  repeat_days: 14,
  drift_days: 2,
  recent_days: 14,
  now: "2026-11-28T12:00:00.000Z",
  match: { lifeRoots: ["/Users/a/USER"], systemDirs: [], mountNames: [] },
};
const LADDER5 =
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n" +
  "| M-AA-01 | Build | Export | a | done | 2026-10-01 |\n" +
  "| M-AA-02 | Build | Import | b | done | 2026-10-05 |\n" +
  "| M-AA-03 | Build | Build the parser | c | doing | |\n" +
  "| M-AA-04 | Ship | Ship it | d | todo | |\n" +
  "| M-AA-05 | Run | Cadence | e | dropped | 2026-10-06 |\n";

function project(slug: string, o: { ladder?: string; status?: string; repo?: string; work?: string[]; history?: string; title?: string } = {}): Project {
  const fm = [
    `status: ${o.status ?? "active"}`,
    ...(o.repo ? [`repo: ${o.repo}`] : []),
    ...((o.work ?? [`/work/${slug}`]).length ? ["work_paths:", ...(o.work ?? [`/work/${slug}`]).map((w) => `  - '${w}'`)] : []),
  ].join("\n");
  return parseProject(
    slug,
    `---\n${fm}\n---\n# ${o.title ?? slug[0]!.toUpperCase() + slug.slice(1)}\n\n## Milestones\n${o.ladder ?? LADDER5}\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n${o.history ?? "| 2026-11-27 | Codex | [M-AA-03] did it |\n"}`,
  );
}

function row(id: string, cwd: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id, agent: "Codex", project: "", machine: "m", git_branch: null,
    started_at: "2026-11-27T10:00:00Z", ended_at: "2026-11-27T10:30:00Z", last_activity_at: "2026-11-27T10:30:00Z",
    parent_session_id: null, is_automated: false, message_count: 3, cost_microdollars: null,
    input_tokens: null, output_tokens: null, title: "TITLE-LEAK", cwd, touched_paths: [], written_paths: [], milestone_ids_seen: [], ...over,
  };
}
const ok = (rows: SessionRow[]): SourceResult => ({ status: "ok", rows, schema_version: 6, fetched_at: CFG.now });
const notTracked: SourceResult = { status: "not tracked", code: "no-rows", reason: "agentsview export returned no sessions", since: CFG.now };

const ALPHA = project("alpha", { repo: "https://github.com/OWNER/alpha" });
const BETA = project("beta", { ladder: "| ID | Stage |\n|---|---|\n| M-AA-01 | Build |\n", status: "paused" });
const GAMMA = project("gamma", { ladder: "[FILL-IN: milestone ladder]\n", work: [] });
const OLD = project("old", { status: "archived" });
const ALL = [ALPHA, BETA, GAMMA, OLD];

describe("renderRegistry follows Pulse's Projects tab contract", () => {
  const ev = buildEvidence("pc", ok([row("p1", "/work/alpha", { cost_microdollars: 1_500_000 }), row("p2", "/work/alpha")]), ALL, TODAY, CFG);
  const l = buildLedger([ev], ALL, TODAY, CFG);
  const md = renderRegistry(l, ALL);
  const parsed = parseProjects(md);
  const by = (name: string) => parsed.find((p) => p.name === name)!;

  test("it opens with freshness metadata followed by the GENERATED banner", () => {
    expect(md.split("\n").slice(0, 7)).toEqual([
      "---",
      `last_updated: ${l.generated_at.slice(0, 10)}`,
      "last_updated_by: SessionLedger",
      "convention: lifeos-freshness-v1",
      "generator: hooks/life2/tools/SessionLedger.ts",
      "---",
      REGISTRY_BANNER,
    ]);
    expect(REGISTRY_BANNER).toContain("GENERATED");
    expect(REGISTRY_BANNER).toContain("edit each PROJECT.md, not this file");
  });
  test("Pulse's own parser reads one project per live project, active first; retired are left out", () => {
    expect(parsed.map((p) => p.name)).toEqual(["Alpha", "Gamma", "Beta"]);
  });
  test("path is the project folder under the projects folder, url is the repo link", () => {
    const a = by("Alpha");
    expect(a.path).toBe("VAULT/40_PROJECTS/alpha/");
    expect(a.href).toBe("https://github.com/OWNER/alpha");
    expect(a.deploy).toBe("—");
    expect(by("Beta").href).toBeNull();
    expect(parseProjects(renderRegistry(l, ALL, { projectsRel: "MYVAULT/40_PROJECTS" }))[0]!.path).toBe("MYVAULT/40_PROJECTS/alpha/");
  });
  test("the description carries the metric in fixed order, then Work", () => {
    expect(by("Alpha").stack).toBe(
      "Steps 2/4 · Now: M-AA-03 Build the parser · Next: M-AA-04 Ship it · Last moved 2026-11-27 (Codex, pc) · Cost: $1.50 (partial) · Work: /work/alpha",
    );
  });
  test("no ladder and an unfinished ladder never show 0/0 or 0%", () => {
    expect(by("Beta").stack.startsWith("Steps: ladder needs [FILL-IN] · ")).toBe(true);
    expect(by("Gamma").stack.startsWith("Steps: ladder needs [FILL-IN] · ")).toBe(true);
    expect(by("Gamma").stack).not.toContain("Work:");
    const empty = project("empty", { ladder: "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n" });
    const none = parseProjects(renderRegistry(buildLedger([ev], [empty], TODAY, CFG), [empty]))[0]!;
    expect(none.stack.startsWith("Steps: no ladder · ")).toBe(true);
    const dropped = project("dropped", { ladder: "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n| M-AA-01 | Build | A | a | dropped | 2026-10-01 |\n" });
    const allDropped = parseProjects(renderRegistry(buildLedger([ev], [dropped], TODAY, CFG), [dropped]))[0]!;
    expect(allDropped.stack.startsWith("Steps: all dropped · ")).toBe(true);
    expect(md).not.toContain("0/0");
    expect(md).not.toContain("0%");
  });
  test("unknown cost says not tracked, never $0.00", () => {
    const nt = buildLedger([buildEvidence("pc", notTracked, ALL, TODAY, CFG)], ALL, TODAY, CFG);
    const out = renderRegistry(nt, ALL);
    expect(out).not.toContain("$0.00");
    for (const p of parseProjects(out)) expect(p.stack).toContain("Cost: not tracked");
    const none = renderRegistry(buildLedger([], ALL, TODAY, CFG), ALL);
    expect(none).not.toContain("$0.00");
    expect(parseProjects(none)[0]!.stack).toContain("Cost: not tracked");
  });
  test("a stale computer adds its last report date; zero flags omits Flags", () => {
    const stale = buildLedger([{ ...ev, generated_at: "2026-11-20T08:00:00.000Z" }], ALL, TODAY, CFG);
    const a = parseProjects(renderRegistry(stale, ALL))[0]!;
    expect(a.stack).toContain("pc last reported 2026-11-20");
    expect(a.stack).not.toContain("Flags:");
    expect(by("Alpha").stack).not.toContain("last reported");
  });
  test("a profile computer that never reported is named", () => {
    const l2 = buildLedger([ev], ALL, TODAY, { ...CFG, machines: ["mac", "pc"] });
    const a = parseProjects(renderRegistry(l2, ALL)).find((p) => p.name === "Alpha")!;
    expect(a.stack).toContain(" · mac not reporting · ");
    expect(a.stack).not.toContain("pc not reporting");
  });
  test("flags are named in plain words", () => {
    const mac = buildEvidence("mac", ok([row("m1", "/work/alpha", { agent: "Claude Code", milestone_ids_seen: ["M-AA-03"] })]), ALL, TODAY, CFG);
    const a = parseProjects(renderRegistry(buildLedger([mac], ALL, TODAY, CFG), ALL))[0]!;
    expect(a.stack).toContain(" · Flags: parallel work · ");
  });
  test("pipes, newlines and markup in names and titles cannot break the table", () => {
    const evil = project("evil", { title: "Ev|il **x**", ladder: LADDER5.replace("Build the parser", "**Bold** step"), repo: "javascript:alert(1)" });
    const got = parseProjects(renderRegistry(buildLedger([], [evil], TODAY, CFG), [evil]));
    expect(got).toHaveLength(1);
    expect(got[0]!.name).toBe("Ev|il x");
    expect(got[0]!.stack).toContain("Now: M-AA-03 Bold step");
    expect(got[0]!.href).toBeNull();
  });
  test("long step titles are shortened so the clamped card keeps the metric legible", () => {
    const long = project("long", { ladder: LADDER5.replace("Build the parser", "x".repeat(200)) });
    const got = parseProjects(renderRegistry(buildLedger([], [long], TODAY, CFG), [long]))[0]!;
    expect(got.stack.length).toBeLessThan(260);
    expect(got.stack).toContain("…");
  });
  test("it holds no session title", () => expect(md).not.toContain("TITLE-LEAK"));
});

describe("renderRetired", () => {
  test("archived projects go to PROJECTS_RETIRED.md in the same table", () => {
    const l = buildLedger([], ALL, TODAY, CFG);
    const got = parseProjects(renderRetired(l, ALL)!);
    expect(got.map((p) => p.name)).toEqual(["Old"]);
    expect(got[0]!.path).toBe("VAULT/40_PROJECTS/old/");
  });
  test("no retired project gives no file", () => {
    expect(renderRetired(buildLedger([], [ALPHA], TODAY, CFG), [ALPHA])).toBeNull();
  });
});

describe("client-sensitive projects carry Pulse's sensitive marker", () => {
  const withFm = (slug: string, extra: string): Project =>
    parseProject(slug, `---\nstatus: active\n${extra}---\n# ${slug[0]!.toUpperCase() + slug.slice(1)}\n\n## Milestones\n${LADDER5}\n`);
  const CONF = withFm("alpha", "sensitivity: client_confidential\n");
  const LEGAL = withFm("beta", "sensitivity: legal_sensitive\n");
  const BIZ = withFm("gamma", "context_node: BUSINESS/technology/example\n");
  const PLAIN = withFm("delta", "sensitivity: internal\ncontext_node: PERSONAL/systems/example\n");
  const NEAR = withFm("epsilon", "context_node: PERSONAL/BUSINESS-notes\n");
  const SET = [CONF, LEGAL, BIZ, PLAIN, NEAR];
  const md = renderRegistry(buildLedger([], SET, TODAY, CFG), SET);
  const parsed = parseProjects(md);
  const badges = (name: string) => parsed.find((p) => p.name === name)!.badges;

  test("parseProject reads sensitivity and context_node from the frontmatter", () => {
    expect(CONF.sensitivity).toBe("client_confidential");
    expect(BIZ.context_node).toBe("BUSINESS/technology/example");
    expect(withFm("zeta", "").sensitivity).toBeNull();
    expect(withFm("zeta", "").context_node).toBeNull();
  });
  test("Pulse's own parser marks client_confidential, legal_sensitive and BUSINESS/ rows sensitive", () => {
    expect(badges("Alpha")).toContain("sensitive");
    expect(badges("Beta")).toContain("sensitive");
    expect(badges("Gamma")).toContain("sensitive");
  });
  test("personal rows, and a node that only mentions BUSINESS, are not marked", () => {
    expect(badges("Delta")).not.toContain("sensitive");
    expect(badges("Epsilon")).not.toContain("sensitive");
  });
  test("the marker sits outside the bold name, so Pulse's display name is unchanged", () => {
    expect(md).toContain("| **Alpha** 🚨 |");
    expect(parsed.map((p) => p.name).sort()).toEqual(["Alpha", "Beta", "Delta", "Epsilon", "Gamma"]);
  });
});
