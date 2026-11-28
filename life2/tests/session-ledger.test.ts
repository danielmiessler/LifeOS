import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOutputs, main } from "../tools/SessionLedger.ts";
import { loadProfile } from "../lib/profile.ts";
import { HOOK_FILES } from "../lib/plan.ts";
import { cpSync } from "node:fs";
import { dirname } from "node:path";

const FX = join(import.meta.dir, "fixtures");
const REPO = join(import.meta.dir, "..");
const exportText = readFileSync(join(FX, "export-v6.ndjson"), "utf8");
const apiFile = (name: string) => JSON.parse(readFileSync(join(FX, "api", name), "utf8"));
const fakeApi = () => ({
  async get(path: string): Promise<unknown> {
    const p = path.split("?")[0]!;
    if (p === "/api/v1/version") return { version: "0.30.0" };
    if (p === "/api/v1/settings") return apiFile("settings.json");
    let m = p.match(/^\/api\/v1\/sessions\/([^/]+)\/tool-calls$/);
    if (m) return apiFile(`tool-calls-${m[1]}.json`);
    m = p.match(/^\/api\/v1\/sessions\/([^/]+)\/messages$/);
    if (m) return apiFile(`messages-${m[1]}.json`);
    m = p.match(/^\/api\/v1\/sessions\/([^/]+)$/);
    if (m) return apiFile(`session-${m[1]}.json`);
    throw new Error("unexpected " + path);
  },
});

const LADDER =
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n| M-AA-01 | Build | Export | a | doing | |\n| M-AA-02 | Build | Import | b | todo | |\n";
const PROJECT = (work: string) =>
  `---\nstatus: active\nupdated: 2026-07-01\nwork_paths:\n  - '${work}'\n---\n# Alpha\n\n## Current Status\n**Alpha is in build.** · Updated 2026-07-01 by X\n\n## Milestones\n${LADDER}\n## Next Actions\n1. First step\n2. Second step\n\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n| 2026-07-01 | Codex | [M-AA-01] did it |\n`;

let home: string;
let user: string;
let profilePath: string;

function writeProfile(bin: string) {
  const p = JSON.parse(readFileSync(join(REPO, "profile", "example.profile.json"), "utf8"));
  p.sessions.agentsview_bin = bin;
  p.sessions.agentsview_url = "http://127.0.0.1:9";
  p.sessions.agentsview_version = "0.30.0";
  mkdirSync(join(user, "CONFIG", "LIFE2"), { recursive: true });
  writeFileSync(profilePath, JSON.stringify(p, null, 2));
}

function run(argv: string[], env: Record<string, string> = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, { HOME: home, ...env });
  const out: string[] = [];
  const err: string[] = [];
  return main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) })
    .then((code) => ({ code, out: out.join("\n"), err: err.join("\n") }))
    .finally(() => {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ledger-"));
  user = join(home, "cfg", "LIFEOS", "USER");
  profilePath = join(user, "CONFIG", "LIFE2", "profile.json");
  mkdirSync(join(user, "PROJECTS", "alpha"), { recursive: true });
  writeFileSync(join(user, "PROJECTS", "alpha", "PROJECT.md"), PROJECT("/Users/a/code/alpha"));
  writeProfile(join(home, "no-such-agentsview"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("buildOutputs", () => {
  test("with the fixture export the ledger is ok and holds no title or path", async () => {
    const profile = loadProfile(profilePath);
    const { ledger, html } = await buildOutputs({
      userRoot: user, profile, exportText, api: fakeApi(), configText: "", now: new Date("2026-07-04T12:00:00Z"),
    });
    expect(ledger.source).toBe("agentsview");
    expect(ledger.projects.map((p) => p.slug)).toEqual(["alpha"]);
    expect(ledger.unassigned + ledger.system + ledger.projects[0]!.sessions).toBe(3);
    expect(html).toContain("<h2>Sessions</h2>");
    const json = JSON.stringify(ledger);
    expect(ledger.projects[0]!.sessions).toBe(1);
    for (const leak of [user, "LEAK", "/Users/a/code", "C:/Users/w"]) {
      expect(json).not.toContain(leak);
      expect(html).not.toContain(leak);
    }
  });
  test("an unreachable agentsview gives not tracked with since", async () => {
    const profile = loadProfile(profilePath);
    const { ledger, html } = await buildOutputs({ userRoot: user, profile, now: new Date("2026-07-04T12:00:00Z") });
    expect(ledger.source).toBe("not tracked");
    expect(ledger.source_since).toBeTruthy();
    expect(html).toContain("Sessions unavailable since");
  });
});

describe("SessionLedger build", () => {
  test("a dry run prints the ledger JSON and writes nothing", async () => {
    const r = await run(["build", "--user", user, "--profile", profilePath]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).source).toBe("not tracked");
    expect(existsSync(join(user, "STATE"))).toBe(false);
    expect(existsSync(join(user, "PULSE"))).toBe(false);
  });
  test("--apply writes the ledger and the page, atomically, and a second run overwrites them", async () => {
    const r = await run(["build", "--apply", "--user", user, "--profile", profilePath]);
    expect(r.code).toBe(0);
    const state = JSON.parse(readFileSync(join(user, "STATE", "life2-sessions.json"), "utf8"));
    expect(state.source).toBe("not tracked");
    expect(readFileSync(join(user, "PULSE", "pages", "sessions.html"), "utf8")).toContain("Sessions unavailable since");
    const again = await run(["build", "--apply", "--user", user, "--profile", profilePath]);
    expect(again.code).toBe(0);
    expect(readdirSync(join(user, "STATE"))).toEqual(["life2-sessions.json"]);
    expect(readdirSync(join(user, "PULSE", "pages"))).toEqual(["sessions.html"]);
  });
  test("defaults come from CLAUDE_CONFIG_DIR", async () => {
    const r = await run(["build", "--apply"], { CLAUDE_CONFIG_DIR: join(home, "cfg") });
    expect(r.code).toBe(0);
    expect(existsSync(join(user, "STATE", "life2-sessions.json"))).toBe(true);
  });
  test("a missing profile is an error and writes nothing", async () => {
    rmSync(profilePath);
    const r = await run(["build", "--apply", "--user", user, "--profile", profilePath]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("profile");
    expect(existsSync(join(user, "STATE"))).toBe(false);
  });
  test("it refuses a user root inside ~/.claude", async () => {
    const protectedUser = join(home, ".claude", "LIFEOS", "USER");
    mkdirSync(join(protectedUser, "CONFIG", "LIFE2"), { recursive: true });
    const r = await run(["build", "--apply", "--user", protectedUser, "--profile", profilePath]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("protected");
    expect(existsSync(join(protectedUser, "STATE"))).toBe(false);
  });
  test("it refuses to write through a symlinked STATE folder", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ledger-out-"));
    try {
      require("node:fs").symlinkSync(outside, join(user, "STATE"), "dir");
      const r = await run(["build", "--apply", "--user", user, "--profile", profilePath]);
      expect(r.code).toBe(1);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("SessionLedger receipt", () => {
  const receipt = (extra = "") => `RECEIPT\nproject: alpha\nmilestone: M-AA-02\nagent: Codex\ndate: 2026-07-02\ndid: Imported the ledger\n${extra}`;
  const file = () => join(home, "receipt.txt");
  const project = () => readFileSync(join(user, "PROJECTS", "alpha", "PROJECT.md"), "utf8");

  test("preview prints the diff and the hash and writes nothing", async () => {
    writeFileSync(file(), receipt());
    const before = project();
    const r = await run(["receipt", "--file", file(), "--user", user]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(true);
    expect(out.sha256_before).toMatch(/^[0-9a-f]{64}$/);
    expect(out.diff).toContain("*(receipt)*");
    expect(project()).toBe(before);
  });
  test("--apply needs --sha, then applies once", async () => {
    writeFileSync(file(), receipt("status: M-AA-02 doing\n"));
    const sha = JSON.parse((await run(["receipt", "--file", file(), "--user", user])).out).sha256_before;
    const noSha = await run(["receipt", "--file", file(), "--apply", "--user", user]);
    expect(noSha.code).toBe(2);
    expect(project()).not.toContain("*(receipt)*");
    const done = await run(["receipt", "--file", file(), "--apply", "--sha", sha, "--user", user]);
    expect(done.code).toBe(0);
    expect(JSON.parse(done.out).changed).toBe(true);
    expect(project()).toContain("| 2026-07-02 | Codex | [M-AA-02] Imported the ledger *(receipt)* |");
    const twice = await run(["receipt", "--file", file(), "--apply", "--sha", sha, "--user", user]);
    expect(JSON.parse(twice.out).changed).toBe(false);
    expect(project().split("*(receipt)*").length - 1).toBe(1);
  });
  test("a wrong hash is refused", async () => {
    writeFileSync(file(), receipt());
    const r = await run(["receipt", "--file", file(), "--apply", "--sha", "0".repeat(64), "--user", user]);
    expect(r.code).toBe(1);
    expect(project()).not.toContain("*(receipt)*");
  });
  test("an invalid receipt exits 1 with the errors", async () => {
    writeFileSync(file(), receipt().replace("Codex", "Bard"));
    const r = await run(["receipt", "--file", file(), "--user", user]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).errors.join(" ")).toContain("agent must be one of");
  });
  test("it refuses to apply under ~/.claude", async () => {
    const protectedUser = join(home, ".claude", "LIFEOS", "USER");
    mkdirSync(join(protectedUser, "PROJECTS", "alpha"), { recursive: true });
    writeFileSync(join(protectedUser, "PROJECTS", "alpha", "PROJECT.md"), PROJECT("/Users/a/code/alpha"));
    writeFileSync(file(), receipt());
    const r = await run(["receipt", "--file", file(), "--apply", "--sha", "0".repeat(64), "--user", protectedUser]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("protected");
  });
});

describe("SessionLedger brief", () => {
  test("prints status, next actions, open milestones and session counts without titles", async () => {
    const r = await run(["brief", "alpha", "--user", user, "--profile", profilePath]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("alpha");
    expect(r.out).toContain("Alpha is in build.");
    expect(r.out).toContain("M-AA-01");
    expect(r.out).toContain("M-AA-02");
    expect(r.out).toContain("1. First step");
    expect(r.out).toContain("not tracked");
  });
  test("an unknown slug is an error", async () => {
    const r = await run(["brief", "nope", "--user", user, "--profile", profilePath]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("unknown project");
  });
});

describe("installed layout", () => {
  function install(): string {
    const root = join(home, "installed", "hooks", "life2");
    for (const f of HOOK_FILES) {
      mkdirSync(dirname(join(root, f.to)), { recursive: true });
      cpSync(join(REPO, f.from), join(root, f.to));
    }
    return root;
  }
  const env = () => ({ ...process.env, HOME: home, LIFE2_USER: user, LIFE2_PROFILE: profilePath });

  test("the copied tool runs from hooks/life2/tools", () => {
    const root = install();
    const p = Bun.spawnSync(["bun", join(root, "tools", "SessionLedger.ts"), "build", "--apply", "--user", user, "--profile", profilePath], { env: env(), stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(existsSync(join(user, "STATE", "life2-sessions.json"))).toBe(true);
  });
  test("the copied hook finds the tool beside it and writes the outputs", () => {
    const root = install();
    const p = Bun.spawnSync(["bun", join(root, "SessionReceipt.hook.ts")], { env: env(), stdin: new TextEncoder().encode("{}"), stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(existsSync(join(user, "PULSE", "pages", "sessions.html"))).toBe(true);
    expect(existsSync(join(user, "STATE", "life2-sessions.log"))).toBe(false);
  });
  test("the repo-layout hook finds ../tools", () => {
    const p = Bun.spawnSync(["bun", join(REPO, "hooks", "SessionReceipt.hook.ts")], { env: env(), stdin: new TextEncoder().encode("{}"), stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(existsSync(join(user, "STATE", "life2-sessions.json"))).toBe(true);
  });
  test("on any error the hook logs one line, no content, and still exits 0", () => {
    const root = install();
    rmSync(profilePath);
    const p = Bun.spawnSync(["bun", join(root, "SessionReceipt.hook.ts")], { env: env(), stdin: new TextEncoder().encode("{}"), stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    const log = readFileSync(join(user, "STATE", "life2-sessions.log"), "utf8");
    expect(log.trim().split("\n")).toHaveLength(1);
    expect(log).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(log).toContain("profile");
  });
  test("a hook whose tool is missing logs and exits 0", () => {
    const root = install();
    rmSync(join(root, "tools"), { recursive: true });
    const p = Bun.spawnSync(["bun", join(root, "SessionReceipt.hook.ts")], { env: env(), stdin: new TextEncoder().encode("{}"), stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(readFileSync(join(user, "STATE", "life2-sessions.log"), "utf8")).toContain("SessionLedger.ts not found");
  });
});
