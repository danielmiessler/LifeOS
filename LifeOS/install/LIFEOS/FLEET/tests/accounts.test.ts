import { idleLoad } from "./box-state";
import { describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as accounts from "../lib/accounts";
import { closePark, dueRuns, limitHit, markExhausted, mergeReadings, park, parkedRuns, pickAccount, rowsFromProbe, signInPath, updateAccounts, type AccountRow, type AccountsState } from "../lib/accounts";

const NOW = Date.parse("2026-12-14T19:00:00Z");
const iso = (h: number) => new Date(NOW + h * 3600_000).toISOString();
const row = (slug: string, five: number, week: number, weekResetH: number, o: Partial<AccountRow> = {}): AccountRow => ({
  host: "box", lane: "claude", slug, readAt: new Date(NOW - 60_000).toISOString(),
  fiveHour: { pct: five, resetsAt: iso(2) }, sevenDay: { pct: week, resetsAt: iso(weekResetH) }, ...o,
});

test("a turn codex gave up on HTTP 429 counts as rate limited, and a retry it got past does not", async () => {
  const { limitHit, rateLimitedTurn } = await import("../lib/accounts");
  const message = "exceeded retry limit, last status: 429 Too Many Requests";
  const failed = JSON.stringify({ type: "turn.failed", error: { message } });
  expect(rateLimitedTurn(failed)).toBe(true);
  expect(rateLimitedTurn(JSON.stringify({ type: "error", message }) + "\n" + JSON.stringify({ type: "turn.completed" }))).toBe(false);
  expect(rateLimitedTurn(JSON.stringify({ type: "turn.failed", error: { message: "bad request" } }))).toBe(false);
  expect(limitHit("", failed)).toBe(false);
});

describe("pickAccount", () => {
  test("a box never probed runs on its default sign-in", () => {
    expect(pickAccount({ accounts: [] }, "box", "claude", NOW)).toMatchObject({ ok: true, slug: "default" });
  });
  test("Mac Codex quarantine also excludes stale and default choices, without affecting other pools", () => {
    const options = { quarantined: new Set(["default"]) };
    const mac = { host: accounts.MAC, lane: "codex" as const, readAt: null };
    const spare = row("spare", 70, 75, 12, mac);
    const pool = { accounts: [row("default", 0, 0, 1, mac), spare] };
    expect(pickAccount(pool, mac.host, mac.lane, NOW, options)).toMatchObject({ ok: true, slug: "spare" });
    expect(pickAccount({ accounts: [] }, mac.host, mac.lane, NOW, options)).toMatchObject({ ok: false, wakeAt: null });
    expect(pickAccount({ accounts: [] }, "box", mac.lane, NOW, options)).toMatchObject({ ok: true, slug: "default" });
    expect(pickAccount({ accounts: [] }, mac.host, "claude", NOW, options)).toMatchObject({ ok: true, slug: "default" });
    spare.exhaustedUntil = iso(2);
    expect(pickAccount(pool, mac.host, mac.lane, NOW, options)).toMatchObject({ ok: false, wakeAt: iso(2) });
  });
  test("reset-first: the account whose week resets soonest wins among those with room", () => {
    const s = { accounts: [row("a", 10, 20, 100), row("b", 10, 70, 10), row("c", 10, 90, 1)] };
    expect(pickAccount(s, "box", "claude", NOW)).toMatchObject({ ok: true, slug: "b" });
  });
  test("an exhausted account is never picked, even with the soonest reset", () => {
    const s = { accounts: [row("a", 10, 20, 100), row("b", 10, 20, 1, { exhaustedUntil: iso(3) })] };
    expect(pickAccount(s, "box", "claude", NOW)).toMatchObject({ ok: true, slug: "a" });
  });
  test("every account exhausted: park until the first one frees", () => {
    const s = { accounts: [row("a", 0, 0, 1, { exhaustedUntil: iso(5) }), row("b", 0, 0, 1, { exhaustedUntil: iso(2) })] };
    expect(pickAccount(s, "box", "claude", NOW)).toEqual({ ok: false, wakeAt: iso(2), why: expect.stringContaining("at its limit") });
  });
  test("an exhausted mark that lapsed counts as live again", () => {
    const s = { accounts: [row("a", 10, 10, 5, { exhaustedUntil: iso(-1) })] };
    expect(pickAccount(s, "box", "claude", NOW)).toMatchObject({ ok: true, slug: "a" });
  });
  test("none above the headroom floor: least used still runs", () => {
    const s = { accounts: [row("a", 95, 10, 5), row("b", 88, 10, 5)] };
    expect(pickAccount(s, "box", "claude", NOW)).toMatchObject({ ok: true, slug: "b" });
  });
  test("all reading 100%: park until the full window resets", () => {
    const s = { accounts: [row("a", 100, 40, 50), row("b", 30, 100, 9)] };
    expect(pickAccount(s, "box", "claude", NOW)).toMatchObject({ ok: false, wakeAt: iso(2) });
  });
  test("signed-out accounts and other lanes and boxes are ignored", () => {
    const s = { accounts: [row("a", 0, 0, 1, { why: "signed out" }), row("b", 0, 0, 1, { lane: "codex" }), row("c", 0, 0, 1, { host: "other" }), row("d", 50, 50, 99)] };
    expect(pickAccount(s, "box", "claude", NOW)).toMatchObject({ ok: true, slug: "d" });
  });
  test("stale readings still pick, never park", () => {
    const s = { accounts: [row("a", 100, 100, 1, { readAt: iso(-5) })] };
    expect(pickAccount(s, "box", "claude", NOW)).toMatchObject({ ok: true, slug: "a" });
  });
});

describe("readings", () => {
  test("mergeReadings replaces one box and keeps a live exhausted mark", () => {
    const s: AccountsState = { accounts: [row("a", 0, 0, 1, { exhaustedUntil: iso(2) }), row("z", 0, 0, 1, { host: "other" })] };
    mergeReadings(s, "box", [row("a", 5, 5, 1), row("b", 5, 5, 1)], NOW);
    expect(s.accounts.map((r) => `${r.host}/${r.slug}/${r.exhaustedUntil ?? "-"}`).sort()).toEqual([`box/a/${iso(2)}`, "box/b/-", "other/z/-"]);
  });
  test("markExhausted with no reset time holds the account five hours", () => {
    const s: AccountsState = { accounts: [] };
    expect(markExhausted(s, { host: "box", lane: "codex", slug: "x" }, null, "limit", NOW)).toBe(iso(5));
  });
  test("rowsFromProbe reads Claude headers, Codex windows and sign-outs", () => {
    const json = JSON.stringify([
      { lane: "claude", slug: "default", status: 200, headers: {
        "anthropic-ratelimit-unified-5h-utilization": "0.42", "anthropic-ratelimit-unified-5h-reset": String(NOW / 1000 + 3600),
        "anthropic-ratelimit-unified-7d-utilization": "0.9", "anthropic-ratelimit-unified-7d-reset": String(NOW / 1000 + 86400) } },
      { lane: "codex", slug: "work", status: 200, payload: { rate_limit: {
        primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: NOW / 1000 + 600 },
        secondary_window: { used_percent: 33, limit_window_seconds: 604800, reset_at: NOW / 1000 + 7200 } } } },
      { lane: "claude", slug: "old", status: 401 },
      { lane: "claude", slug: "Bad Slug", status: 200 },
    ]);
    const rows = rowsFromProbe("box", json, NOW);
    expect(rows.map((r) => [r.slug, r.fiveHour?.pct ?? null, r.sevenDay?.pct ?? null, r.why])).toEqual([
      ["default", 42, 90, null], ["work", 12, 33, null], ["old", null, null, "signed out"]]);
    expect(rows[1]!.sevenDay!.resetsAt).toBe(iso(2));
  });
  test("one account signed in under two slugs counts once, and the copy is never picked", () => {
    const h = { "anthropic-ratelimit-unified-7d-utilization": "0.1", "anthropic-ratelimit-unified-7d-reset": String(NOW / 1000 + 3600) };
    const rows = rowsFromProbe("box", JSON.stringify([
      { lane: "claude", slug: "zz", status: 200, headers: h, id: "aaaaaaaaaaaa" },
      { lane: "claude", slug: "default", status: 200, headers: h, id: "aaaaaaaaaaaa" },
      { lane: "claude", slug: "other", status: 200, headers: { ...h, "anthropic-ratelimit-unified-7d-reset": String(NOW / 1000 + 60) }, id: "bbbbbbbbbbbb" },
      { lane: "claude", slug: "bad", status: 200, headers: h, id: "not-a-hash" },
    ]), NOW);
    expect(rows.map((r) => [r.slug, r.sameAs ?? null])).toEqual([["zz", "default"], ["default", null], ["other", null], ["bad", null]]);
    const only = { accounts: rows.filter((r) => r.slug !== "other" && r.slug !== "bad") };
    expect(pickAccount(only, "box", "claude", NOW)).toMatchObject({ ok: true, slug: "default" });
    only.accounts.find((r) => r.slug === "default")!.exhaustedUntil = iso(1);
    expect(pickAccount(only, "box", "claude", NOW).ok).toBe(false);
  });
  test("updateAccounts refuses to write token material", () => {
    const f = join(mkdtempSync(join(tmpdir(), "fleet-acct-")), "accounts.json");
    updateAccounts((s) => { s.accounts.push(row("a", 1, 1, 1)); }, f);
    expect(() => updateAccounts((s) => { s.accounts[0]!.why = "sk-ant-oat01-abc"; }, f)).toThrow(/token material/);
    expect(readFileSync(f, "utf8")).not.toContain("sk-ant");
  });
});

describe("limits and parking", () => {
  test("limitHit knows both CLIs' wording and ignores ordinary text", () => {
    for (const t of ["Claude AI usage limit reached|1765738800", "You've hit your limit · resets 5pm", "You've hit your usage limit.", '{"type":"error","error":{"type":"rate_limit_error"}}', "usage_limit_reached"]) expect(limitHit(t)).toBe(true);
    for (const t of ["the rate limiter test passed", "limit the output to 10 lines", "all good"]) expect(limitHit(t)).toBe(false);
  });
  test("only the selected runner's error fields count as quota diagnostics", () => {
    const message = "rate_limit_error";
    const events = [{ type: "item.completed", item: { aggregated_output: message } },
      { type: "result", result: message, is_error: false }, { type: "assistant", message },
      { type: "turn.failed", error: { message: "parse error", tool_output: message } }]
      .map(event => JSON.stringify(event)).join("\n");
    for (const runner of ["claude", "codex"] as const) expect(limitHit("", events, runner)).toBe(false);
    const claude = JSON.stringify({ type: "result", is_error: true, errors: [message] });
    const codex = JSON.stringify({ type: "turn.failed", error: { code: "usage_limit_reached" } });
    expect(limitHit("", claude, "claude")).toBe(true);
    expect(limitHit("", claude, "codex")).toBe(false);
    expect(limitHit("", codex, "codex")).toBe(true);
    expect(limitHit("", codex, "claude")).toBe(false);
  });
  test("a parked run stays listed until it is resumed, and only due ones come back", () => {
    const f = join(mkdtempSync(join(tmpdir(), "fleet-park-")), "parked.jsonl");
    park({ id: "r1", wakeAt: iso(1), reason: "all out", entry: "/x/CodexProgress.ts", argv: ["--slug", "x"], cwd: "/w", host: "box", lane: "claude", prompt: "the brief" }, f, NOW);
    park({ id: "r2", wakeAt: iso(-1), reason: "all out", entry: "/x/CodexProgress.ts", argv: [], cwd: null }, f, NOW);
    expect(parkedRuns(f).map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(dueRuns(f, NOW).map((r) => r.id)).toEqual(["r2"]);
    closePark("r2", "resumed", f, NOW);
    expect(parkedRuns(f).map((r) => r.id)).toEqual(["r1"]);
    expect(dueRuns(f, NOW + 2 * 3600_000).map((r) => r.id)).toEqual(["r1"]);
    expect(readFileSync(parkedRuns(f)[0]!.promptFile!, "utf8")).toBe("the brief");
    expect(readFileSync(f, "utf8")).not.toContain("the brief");
  });
  test("a parked run is due early once its box has a free account, and not before", () => {
    const f = join(mkdtempSync(join(tmpdir(), "fleet-park-")), "parked.jsonl");
    park({ id: "r1", wakeAt: iso(4), reason: "all out", entry: "/x", argv: [], cwd: null, host: "box", lane: "claude" }, f, NOW);
    expect(dueRuns(f, NOW, { accounts: [row("a", 0, 0, 1, { exhaustedUntil: iso(4) })] })).toEqual([]);
    expect(dueRuns(f, NOW, { accounts: [row("a", 10, 10, 1)] }).map((r) => r.id)).toEqual(["r1"]);
  });
  test("a park id that could leave the folder is refused", () => {
    const f = join(mkdtempSync(join(tmpdir(), "fleet-park-")), "parked.jsonl");
    expect(() => park({ id: "../x", wakeAt: null, reason: "", entry: "/x", argv: [], cwd: null, prompt: "p" }, f, NOW)).toThrow(/bad park id/);
  });
  test("signInPath refuses a slug that could leave the folder", () => {
    expect(signInPath("claude", "work")).toBe("$HOME/.config/fleet/claude-tokens/work");
    expect(signInPath("codex", "default")).toBe("$HOME/.codex/auth.json");
    expect(() => signInPath("claude", "../x")).toThrow();
  });
});

describe("reset timing", () => {
  test("401 and 403 are fresh until the normal probe deadline", () => {
    for (const status of [401, 403]) {
      const signedOut = rowsFromProbe("box", JSON.stringify([{ lane: "claude", slug: "b", status }]), NOW);
      const pool = { accounts: [row("a", 10, 10, 1), ...signedOut] };
      expect(accounts.needsRefresh(pool, "box", "claude", NOW)).toBe(false);
      expect(pickAccount(pool, "box", "claude", NOW)).toMatchObject({ slug: "a" });
      const alone = { accounts: signedOut };
      expect(accounts.needsRefresh(alone, "box", "claude", NOW + accounts.STALE_MS - 1)).toBe(false);
      expect(accounts.needsRefresh(alone, "box", "claude", NOW + accounts.STALE_MS)).toBe(true);
    }
  });

  test("an undated full window sets the probe deadline regardless of the other reset", () => {
    for (const hours of [0.1, 9]) {
      const a = row("a", 100, 100, hours, { fiveHour: { pct: 100, resetsAt: null } });
      const wakeAt = new Date(NOW + accounts.STALE_MS).toISOString();
      expect(pickAccount({ accounts: [a] }, "box", "claude", NOW)).toMatchObject({ ok: false, wakeAt });
      expect(accounts.blockingReset(a, NOW)).toBe(wakeAt);
    }
  });

  test("a failed refresh cannot revive a stale or expired full account", () => {
    const full = [row("a", 100, 0, 2, { readAt: iso(-3) }), row("b", 0, 101, -1)];
    const pick = (accounts: AccountRow[]) => pickAccount({ accounts }, "box", "claude", NOW, { refreshFailed: true });
    expect(pick(full).ok).toBe(false);
    expect(pick([...full, row("c", 20, 10, 2, { readAt: iso(-3) })])).toMatchObject({ slug: "c" });
    const pool = { accounts: full };
    mergeReadings(pool, "box", rowsFromProbe("box", JSON.stringify([{ lane: "claude", slug: "a", error: "timeout" }]), NOW), NOW);
    expect(pickAccount(pool, "box", "claude", NOW).ok).toBe(false);
  });

  test("a refreshable 401 on a Codex login carries no old ceiling: a run may take it and refresh it, with no 30-minute wait", () => {
    const codex = (slug: string, resetH: number) => row(slug, 100, 100, resetH, { host: "mac", lane: "codex", readAt: iso(-6), fiveHour: { pct: 100, resetsAt: iso(resetH) } });
    for (const resetH of [-1, 3]) {
      const pool: AccountsState = { accounts: [codex("c1", resetH)] };
      mergeReadings(pool, "mac", rowsFromProbe("mac", JSON.stringify([{ lane: "codex", slug: "c1", status: 401, refreshable: true }]), NOW), NOW);
      const [r] = pool.accounts;
      expect([r!.fiveHour, r!.sevenDay]).toEqual([null, null]);
      expect(r!.why).toStartWith("needs refresh");
      expect(pickAccount(pool, "mac", "codex", NOW)).toMatchObject({ ok: true, slug: "c1" });
    }
    // A reading that failed still keeps the old full one.
    const failed: AccountsState = { accounts: [codex("c1", 3)] };
    mergeReadings(failed, "mac", rowsFromProbe("mac", JSON.stringify([{ lane: "codex", slug: "c1", error: "timeout" }]), NOW), NOW);
    expect(pickAccount(failed, "mac", "codex", NOW)).toMatchObject({ ok: false, wakeAt: iso(3) });
  });

  test("wake at the earliest account's last blocking reset, including explicit limits", () => {
    const a = row("a", 100, 100, 9), b = row("b", 10, 10, 1, { exhaustedUntil: iso(4) });
    expect(pickAccount({ accounts: [a] }, "box", "claude", NOW)).toMatchObject({ ok: false, wakeAt: iso(9) });
    expect(pickAccount({ accounts: [a, b] }, "box", "claude", NOW)).toMatchObject({ ok: false, wakeAt: iso(4) });
    expect(accounts.blockingReset(a, NOW)).toBe(iso(9));
  });

  test("expired readings are unknown, while another unexpired full window still blocks", () => {
    const a = row("a", 10, 100, 0);
    expect(pickAccount({ accounts: [a] }, "box", "claude", NOW)).toMatchObject({ ok: true, slug: "a" });
    expect(pickAccount({ accounts: [a, row("b", 30, 30, 2)] }, "box", "claude", NOW)).toMatchObject({ slug: "b" });
    expect(pickAccount({ accounts: [row("a", 100, 100, -1)] }, "box", "claude", NOW)).toMatchObject({ ok: false, wakeAt: iso(2) });
  });

  test("one fresh reading cannot mask a stale or reset peer in the lane", () => {
    const fresh = row("a", 10, 10, 1);
    const refresh = (peer: AccountRow) => accounts.needsRefresh({ accounts: [fresh, peer] }, "box", "claude", NOW);
    expect(refresh(row("b", 10, 10, 1, { readAt: iso(-1) }))).toBe(true);
    expect(refresh(row("b", 10, 10, 0))).toBe(true);
    expect(refresh(row("b", 10, 10, -1, { lane: "codex" }))).toBe(false);
    expect(refresh(row("b", 10, 10, 2))).toBe(false);
  });
});

function journal() {
  const dir = mkdtempSync(join(tmpdir(), "fleet-resume-"));
  const agents = join(dir, ".claude/LIFEOS/DOCUMENTATION/Agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "AgentSystem.md"), "# Agents\n\n## Agent card\n\nA test worker.\n");
  const file = join(dir, "parked.jsonl"), entry = join(dir, "resume.ts");
  const add = (id: string, cwd = dir) => park({ id, entry, cwd, argv: ["--timeout-ms=1000"], prompt: "the brief", wakeAt: null, reason: "limit" }, file);
  return { dir, file, entry, add };
}

describe("resume ownership", () => {
  test("two resume commands dispatch once, keep the claim through launch and pass the brief and id", async () => {
    const { dir, file, entry, add } = journal();
    const out = join(dir, "started");
    writeFileSync(entry, `import { appendFileSync, existsSync } from "node:fs";
      appendFileSync("started", JSON.stringify([process.ppid, process.argv.slice(2), await Bun.stdin.text()])+"\\n");
      for (let i=0; i<200 && !existsSync("done"); i++) await Bun.sleep(20);`);
    const p = add("task");
    appendFileSync(file, '{"type":"clai');
    const launch = () => Bun.spawn([process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "offline.ts"), join(import.meta.dir, "../Fleet.ts"), "resume"], {
      env: { PATH: process.env.PATH, FLEET_PARKED: file, FLEET_ACCOUNTS: join(dir, "empty") }, stdout: "pipe", stderr: "pipe",
    });
    try {
      const both = [launch(), launch()];
      expect(await Promise.all(both.map(c => c.exited))).toEqual([0, 0]);
      for (let i = 0; i < 100 && !await Bun.file(out).exists(); i++) await Bun.sleep(10);
      const lines = readFileSync(out, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      const [pid, args, prompt] = JSON.parse(lines[0]!);
      expect(args).toEqual([...p.argv, "--park-id", p.id]);
      expect(prompt).toBe("the brief");
      expect(parkedRuns(file)[0]?.claim?.pid).toBe(pid);
      expect(dueRuns(file)).toEqual([]);
      expect(accounts.resumePark(p, file)).toBeNull();
      expect(dueRuns(file, Date.now() + 901_100)).toHaveLength(0);
      expect(dueRuns(file, Date.now() + 1_801_100)).toHaveLength(1);
    } finally {
      writeFileSync(join(dir, "done"), "");
    }
    for (let i = 0; i < 100 && !dueRuns(file).length; i++) await Bun.sleep(10);
    expect(dueRuns(file)).toHaveLength(1);
    rmSync(dir, { recursive: true });
  });

  test("a live claim lasts for the timeout, check budget and 30 minutes", () => {
    const { dir, file, add } = journal();
    try {
      const p = add("checks");
      appendFileSync(file, JSON.stringify({ type: "claimed", id: p.id, pid: process.pid, at: iso(0), checkBudgetMs: 600_000 }) + "\n");
      const expiry = NOW + 1000 + 600_000 + 30 * 60_000;
      expect(dueRuns(file, expiry - 1)).toHaveLength(0);
      expect(dueRuns(file, expiry)).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true }); }
  });

  test("CodexProgress releases an unavailable claim and reparks the same unit when all windows are full", () => {
    const { dir, file } = journal();
    const cwd = join(dir, "work"), root = join(dir, "install", "LIFEOS");
    mkdirSync(cwd);
    const roster = join(dir, "roster.json"), state = join(dir, "check.json"), pool = join(dir, "accounts.json");
    const entry = join(import.meta.dir, "../../TOOLS/CodexProgress.ts");
    const argv = ["--slug=task", "--host=box", "--runner=claude", "--cwd", cwd];
    const p = park({ id: "original", entry, argv, cwd, prompt: "the brief", wakeAt: null, reason: "limit" }, file);
    const run = () => {
      appendFileSync(file, JSON.stringify({ type: "claimed", id: p.id, pid: process.pid, at: new Date().toISOString() }) + "\n");
      const r = Bun.spawnSync([process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "offline.ts"), entry, ...argv, "--park-id", p.id], {
        cwd, stdin: Bun.file(p.promptFile!), env: { PATH: process.env.PATH, HOME: dir, FLEET_TEST_OFFLINE: "1", LIFEOS_DIR: root, FLEET_PARKED: file,
          FLEET_STATE: state, FLEET_ROSTER: roster, FLEET_ACCOUNTS: pool },
      });
      expect(r.stdout.length, r.stderr.toString()).toBeGreaterThan(0);
      return JSON.parse(r.stdout.toString());
    };
    try {
      expect(run().verdict).toBe("unavailable");
      expect(dueRuns(file).map(r => [r.id, r.claim, r.promptFile])).toEqual([["original", undefined, p.promptFile]]);
      const at = new Date().toISOString(), reset = new Date(Date.now() + 3600_000).toISOString();
      writeFileSync(roster, JSON.stringify({ machines: [{ name: "box", ssh: "box", enrolled: at, owned: true, os: "linux" }] }));
      writeFileSync(state, JSON.stringify({ at, machines: [{ at, name: "box", reachable: true, capabilities: { jobs: true },
        facts: { os: "linux", cores: 8, ramGb: 16, load: idleLoad, bwrapOk: true, tools: { claude: "1" }, logins: { claude: true } } }] }));
      writeFileSync(pool, JSON.stringify({ accounts: [row("a", 100, 100, 1, { readAt: at, fiveHour: null, sevenDay: { pct: 100, resetsAt: reset } })] }));
      expect(run()).toMatchObject({ verdict: "parked", park_id: "original", wake_at: reset });
      expect(parkedRuns(file).map(r => [r.id, r.claim, r.promptFile])).toEqual([["original", undefined, p.promptFile]]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("nonterminal results stay pending, reparking keeps one id, and only the owner can finish", () => {
    const { dir, file, add } = journal();
    const p = add("single");
    const claim = () => appendFileSync(file, JSON.stringify({ type: "claimed", id: p.id, pid: process.pid, at: new Date().toISOString() }) + "\n");
    claim();
    for (const verdict of ["parked", "unavailable", "refused"]) {
      accounts.finishPark(p.id, verdict, file, process.pid);
      expect(dueRuns(file)).toHaveLength(1);
      claim();
    }
    const { type, at, promptFile, ...rec } = p;
    park({ ...rec, reason: "another limit", prompt: "the brief" }, file, Date.now(), process.pid);
    expect(dueRuns(file).map(r => [r.id, r.reason])).toEqual([[p.id, "another limit"]]);
    claim();
    accounts.finishPark(p.id, "success", file, process.pid + 1);
    expect(parkedRuns(file)).toHaveLength(1);
    accounts.finishPark(p.id, "error", file, process.pid);
    expect(parkedRuns(file)).toEqual([]);
    rmSync(dir, { recursive: true });
  });

  test("both parent descriptors close even when spawning throws", () => {
    const { dir, file, add } = journal();
    const p = add("broken");
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("launch failed"); });
    try {
      expect(() => accounts.resumePark(p, file)).toThrow("launch failed");
      const [input, log] = (spawn.mock.calls[0]![1] as { stdio: number[] }).stdio;
      for (const fd of [input, log]) expect(() => fstatSync(fd!)).toThrow(/bad file descriptor|EBADF/i);
      expect(dueRuns(file)).toHaveLength(1);
    } finally {
      spawn.mockRestore();
      rmSync(dir, { recursive: true });
    }
  });

  test("missing prompt and bad cwd are reported per record and later launches still run", async () => {
    const { dir, file, entry, add } = journal();
    writeFileSync(entry, 'await Bun.write("worked", await Bun.stdin.text());');
    unlinkSync(add("missing").promptFile!);
    add("bad", join(dir, "absent"));
    add("good");
    const r = Bun.spawnSync([process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "offline.ts"), join(import.meta.dir, "../Fleet.ts"), "resume"], {
      env: { PATH: process.env.PATH, FLEET_PARKED: file, FLEET_ACCOUNTS: join(dir, "empty") },
    });
    expect(r.stderr.toString()).toMatch(/missing.*prompt/);
    expect(r.stderr.toString()).toContain("bad");
    expect(r.stdout.toString()).toContain("good");
    expect(r.exitCode).toBe(1);
    for (let i = 0; i < 100 && !await Bun.file(join(dir, "worked")).exists(); i++) await Bun.sleep(10);
    expect(readFileSync(join(dir, "worked"), "utf8")).toBe("the brief");
    expect(dueRuns(file).map(r => r.id)).toEqual(expect.arrayContaining(["missing", "bad"]));
    rmSync(dir, { recursive: true });
  });
});
