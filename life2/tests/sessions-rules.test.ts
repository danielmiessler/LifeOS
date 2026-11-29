import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rulesFromProjects } from "../sessions/rules.ts";
import { main, type RuleApi } from "../tools/ProjectRules.ts";

const REPO = join(import.meta.dir, "..");

describe("rulesFromProjects", () => {
  test("one rule per work_paths entry, ~ expanded, longest prefix first", () => {
    const r = rulesFromProjects(
      [
        { slug: "alpha", work_paths: ["~/code/alpha", "C:\\Users\\w\\alpha\\"] },
        { slug: "beta", work_paths: ["/Users/a/code/beta/deep", "/Users/a/code/beta2"] },
      ],
      "m1",
      "/Users/a",
    );
    expect(r.rules.map((x) => x.prefix)).toEqual(["/Users/a/code/beta/deep", "/Users/a/code/alpha", "/Users/a/code/beta2", "C:/Users/w/alpha"]);
    expect(r.rules).toHaveLength(4);
    expect(r.rules.every((x) => x.machine === "m1")).toBe(true);
    expect(r.rules.find((x) => x.prefix === "/Users/a/code/alpha")?.project).toBe("alpha");
    expect(r.overlaps).toEqual([]);
  });

  test("sorts /a/b/c before /a/b and reports the overlap across slugs", () => {
    const r = rulesFromProjects(
      [
        { slug: "alpha", work_paths: ["/a/b"] },
        { slug: "beta", work_paths: ["/a/b/c"] },
      ],
      "m1",
      "/Users/a",
    );
    expect(r.rules.map((x) => x.prefix)).toEqual(["/a/b/c", "/a/b"]);
    expect(r.overlaps).toEqual([{ outer: "/a/b", inner: "/a/b/c" }]);
  });

  test("nesting inside one slug is not an overlap; a sibling prefix is not nesting", () => {
    expect(rulesFromProjects([{ slug: "alpha", work_paths: ["/a/b", "/a/b/c"] }], "m1", "/h").overlaps).toEqual([]);
    expect(
      rulesFromProjects([{ slug: "alpha", work_paths: ["/a/b"] }, { slug: "beta", work_paths: ["/a/bc"] }], "m1", "/h").overlaps,
    ).toEqual([]);
  });

  test("prefixes are case-sensitive like agentsview: /A/x and /a/x are two rules and not an overlap", () => {
    const r = rulesFromProjects([{ slug: "alpha", work_paths: ["/A/x", "/a/x"] }, { slug: "beta", work_paths: ["/a/x/y"] }], "m1", "/h");
    expect(r.rules.map((x) => x.prefix).sort()).toEqual(["/A/x", "/a/x", "/a/x/y"]);
    expect(r.overlaps).toEqual([{ outer: "/a/x", inner: "/a/x/y" }]);
  });

  test("the identical prefix under two slugs is an overlap", () => {
    const r = rulesFromProjects([{ slug: "alpha", work_paths: ["/A/Code"] }, { slug: "beta", work_paths: ["/A/Code/"] }], "m1", "/h");
    expect(r.overlaps).toHaveLength(1);
  });
});

// ---- ProjectRules CLI against a fake API ----------------------------------------------------------------

interface Call { method: string; path: string; body?: unknown }
function fakeApi(existing: unknown[], calls: Call[], echo = "m1"): RuleApi {
  return {
    async get(path: string) {
      calls.push({ method: "GET", path });
      return { machine: echo, machines: [echo], local_machine: echo, rules: existing };
    },
    async send(method, path, body) {
      calls.push({ method, path, body });
      return { id: 99 };
    },
  };
}

let dir: string;
let profilePath: string;
let projectsPath: string;

function writeProjects(list: unknown) {
  writeFileSync(projectsPath, JSON.stringify(list));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rules-"));
  profilePath = join(dir, "profile.json");
  projectsPath = join(dir, "projects.json");
  const p = JSON.parse(readFileSync(join(REPO, "profile", "example.profile.json"), "utf8"));
  p.machines = { m1: { os: "linux", records_roots: [] } };
  writeFileSync(profilePath, JSON.stringify(p));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(argv: string[], api: RuleApi) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) }, { api, home: "/Users/a" });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const existingRule = (o: Record<string, unknown>) => ({
  id: 1, machine: "m1", path_prefix: "/x", layout: "explicit", project: "alpha", original_project: "", enabled: true,
  created_at: "", updated_at: "", source_archive_id: "s", governed_sessions: 0, ...o,
});

describe("ProjectRules", () => {
  test("dry run prints creates, updates and leaves the API untouched", async () => {
    writeProjects([
      { slug: "alpha", work_paths: ["~/code/alpha", "~/code/alpha-old"] },
      { slug: "beta", work_paths: ["~/code/beta"] },
    ]);
    const calls: Call[] = [];
    const api = fakeApi(
      [
        existingRule({ id: 7, path_prefix: "/Users/a/code/alpha", project: "alpha" }), // unchanged
        existingRule({ id: 8, path_prefix: "/Users/a/code/alpha-old", project: "beta" }), // known slug, wrong target: update
        existingRule({ id: 9, path_prefix: "/Users/a/code/beta", project: "someone-elses", enabled: true }), // foreign: left alone
        existingRule({ id: 10, path_prefix: "/elsewhere", project: "other" }), // not ours, untouched
      ],
      calls,
    );
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath], api);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.applied).toBe(false);
    expect(j.overlaps).toEqual([]);
    expect(j.updates).toEqual([{ id: 8, prefix: "/Users/a/code/alpha-old", from_project: "beta", project: "alpha" }]);
    expect(j.creates).toEqual([]);
    expect(j.foreign).toEqual([{ prefix: "/Users/a/code/beta", project: "beta", existing_project: "someone-elses" }]);
    expect(j.unchanged).toBe(1);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(calls[0]!.path).toBe("/api/v1/data/project-rules?machine=m1");
  });

  test("dry run lists a create for a missing rule", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["~/code/alpha"] }]);
    const calls: Call[] = [];
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath], fakeApi([], calls));
    expect(JSON.parse(r.out).creates).toEqual([{ prefix: "/Users/a/code/alpha", project: "alpha" }]);
    expect(calls).toHaveLength(1);
  });

  test("--apply creates and updates through the settings API and never deletes", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["~/code/alpha", "~/code/alpha-old"] }]);
    const calls: Call[] = [];
    const api = fakeApi([existingRule({ id: 8, path_prefix: "/Users/a/code/alpha-old", project: "alpha", enabled: false }), existingRule({ id: 3, path_prefix: "/gone", project: "alpha" })], calls);
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath, "--apply"], api);
    expect(r.code).toBe(0);
    const writes = calls.filter((c) => c.method !== "GET");
    expect(writes).toEqual([
      { method: "POST", path: "/api/v1/settings/worktree-mappings", body: { machine: "m1", path_prefix: "/Users/a/code/alpha", layout: "explicit", project: "alpha", enabled: true } },
      { method: "PUT", path: "/api/v1/settings/worktree-mappings/8", body: { path_prefix: "/Users/a/code/alpha-old", layout: "explicit", project: "alpha", enabled: true } },
    ]);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(JSON.parse(r.out).applied).toBe(true);
  });

  test("--apply with an overlap exits 1 and writes nothing", async () => {
    writeProjects([
      { slug: "alpha", work_paths: ["/a/b"] },
      { slug: "beta", work_paths: ["/a/b/c"] },
    ]);
    const calls: Call[] = [];
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath, "--apply"], fakeApi([], calls));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/overlap/);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  test("an overlap alone does not fail a dry run; it is reported", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["/a/b"] }, { slug: "beta", work_paths: ["/a/b/c"] }]);
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath], fakeApi([], []));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).overlaps).toEqual([{ outer: "/a/b", inner: "/a/b/c" }]);
  });

  test("unknown machine, missing projects file and malformed projects fail with exit 1", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["/a"] }]);
    expect((await run(["--machine", "nope", "--projects", projectsPath, "--profile", profilePath], fakeApi([], []))).code).toBe(1);
    expect((await run(["--machine", "m1", "--projects", join(dir, "none.json"), "--profile", profilePath], fakeApi([], []))).code).toBe(1);
    writeProjects({ slug: "alpha" });
    expect((await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath], fakeApi([], []))).code).toBe(1);
    expect((await run(["--projects", projectsPath], fakeApi([], []))).code).toBe(2);
  });
});

// ---- fix round 1 ----------------------------------------------------------------------------------------

/** A stateful stand-in for agentsview: stores rules the way the server does (project name with - turned into _). */
function statefulApi(echo: string, calls: Call[], failOn = -1): RuleApi {
  const rules: Array<Record<string, unknown>> = [];
  let writes = 0;
  return {
    async get(path: string) {
      calls.push({ method: "GET", path });
      return { machine: echo, machines: [echo], local_machine: echo, rules: rules.filter((r) => r.machine === echo) };
    },
    async send(method, path, body) {
      calls.push({ method, path, body });
      if (writes++ === failOn) throw new Error(`${method} ${path} returned 500`);
      const b = body as Record<string, unknown>;
      if (method === "POST") rules.push({ id: rules.length + 1, ...b, project: String(b.project).replaceAll("-", "_"), enabled: true, layout: "explicit" });
      else {
        const r = rules.find((x) => path.endsWith("/" + x.id))!;
        Object.assign(r, b, { project: String(b.project).replaceAll("-", "_") });
      }
      return { id: 1 };
    },
  };
}

describe("ProjectRules against agentsview's own normalisation", () => {
  const args = () => ["--machine", "m1", "--projects", projectsPath, "--profile", profilePath];

  test("a hyphenated slug matches the underscored name agentsview stores: unchanged, not foreign", async () => {
    writeProjects([{ slug: "my-app", work_paths: ["/w/my-app"] }, { slug: "other-app", work_paths: ["/w/other"] }]);
    const api = fakeApi([existingRule({ id: 5, path_prefix: "/w/my-app", project: "my_app" }), existingRule({ id: 6, path_prefix: "/w/other", project: "my_app" })], []);
    const j = JSON.parse((await run(args(), api)).out);
    expect(j.unchanged).toBe(1);
    expect(j.foreign).toEqual([]);
    expect(j.updates).toEqual([{ id: 6, prefix: "/w/other", from_project: "my_app", project: "other-app" }]);
  });

  test("the listing's machine is used for the POST, and re-apply plans zero creates", async () => {
    writeProjects([{ slug: "my-app", work_paths: ["/w/a", "/w/b"] }]);
    const calls: Call[] = [];
    const api = statefulApi("install-uuid", calls);
    const first = await run([...args(), "--apply"], api);
    expect(first.code).toBe(0);
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts.every((c) => (c.body as { machine: string }).machine === "install-uuid")).toBe(true);
    const second = JSON.parse((await run([...args(), "--apply"], api)).out);
    expect(second.creates).toEqual([]);
    expect(second.updates).toEqual([]);
    expect(second.unchanged).toBe(2);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  test("--agentsview-machine overrides the name sent to agentsview", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["/w/a"] }]);
    const calls: Call[] = [];
    const r = await run([...args(), "--agentsview-machine", "host-1"], fakeApi([], calls, "host-1"));
    expect(r.code).toBe(0);
    expect(calls[0]!.path).toBe("/api/v1/data/project-rules?machine=host-1");
    expect(JSON.parse(r.out).agentsview_machine).toBe("host-1");
  });

  test("an empty machine in the listing is a clear failure", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["/w/a"] }]);
    const r = await run(args(), fakeApi([], [], ""));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/machine/);
  });

  test("a failing request mid-apply reports what was applied and what failed, and exits 1", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["/w/a", "/w/b", "/w/c"] }]);
    const calls: Call[] = [];
    const r = await run([...args(), "--apply"], statefulApi("m1", calls, 1));
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out);
    expect(j.applied).toBe(false);
    expect(j.done).toHaveLength(1);
    expect(j.failed).toMatchObject({ prefix: expect.any(String), error: expect.stringContaining("500") });
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(2);
  });
});
