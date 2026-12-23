/**
 * Mac-held subscription credentials (lib/credentials.ts, decided 2026-12-15): the key store, add and import, the Codex
 * login shared by many runs (2026-12-16), delivery in the spec, the pool keyed by account, fleet accounts and check, and no value anywhere.
 * Every value here is fake; the key store is a scratch env file named by CLAUDE_CONFIG_DIR, its existing override.
 */
import { idleLoad, useBoxState } from "./box-state";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import type { Machine, MachineState, Transport } from "../lib/types";
import type { FleetEvent } from "../lib/sink";

const roots: string[] = [];
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };
const root = temp("fleet-creds-");
const keyDir = join(root, "claude-config"), state = join(root, "state");
mkdirSync(keyDir); mkdirSync(state);
writeFileSync(join(keyDir, ".env"), "OTHER_KEY=x\n", { mode: 0o600 });
const saved = { ...process.env };
// Bun loads the dotenv file in its start folder into process.env, so run from the config root the real Mac-held accounts would leak in.
for (const k of Object.keys(process.env)) if (k.startsWith("FLEET_CLAUDE_TOKEN_") || k === "MORPH_API_KEY") delete process.env[k];
Object.assign(process.env, {
  CLAUDE_CONFIG_DIR: keyDir, LIFEOS_SECRETS_PLATFORM: "linux", LIFEOS_SECRETS_SECURITY_BIN: "/nonexistent-security",
  FLEET_ROSTER: join(state, "fleet.json"), FLEET_STATE: join(state, "check.json"), FLEET_ACCOUNTS: join(state, "accounts.json"),
  FLEET_PARKED: join(state, "parked.jsonl"), FLEET_CODEX_ACCOUNTS: join(root, "codex-accounts"),
});
afterAll(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const C = await import("../lib/credentials");
const A = await import("../lib/accounts");
const W = await import("../lib/worker");
const { takeCredential } = await import("../jobs/run-credential");
const { installCodexLogin } = await import("../jobs/worker-play");
const { machineLine } = await import("../lib/line");
const { installStatus } = await import("../lib/manifest");
const { checkAll } = await import("../lib/check");
const { capacityLeft } = await import("../lib/quality");
const { SELF_PROBE } = await import("../lib/probe");
const { finishScript } = await import("../lib/signin");

// Fake values only. Everything any code here prints, writes as a row or puts on a command line is collected in `seen`.
const TOKEN_A = "sk-ant-oat01-" + "Qx7Fake".repeat(13) + "aa";
const TOKEN_B = "sk-ant-oat01-" + "Bv4Fake".repeat(13) + "bb";
const TOKEN_C = "sk-ant-oat01-" + "Mc9Fake".repeat(13) + "cc";
const auth = (n: number, account = "acct-1", at: string | null = `2026-12-1${n}T00:00:00Z`) =>
  JSON.stringify({ tokens: { access_token: `access-fakevalue-${n}`, refresh_token: `refresh-fakevalue-${n}`, account_id: account }, ...(at ? { last_refresh: at } : {}) });
const VALUES = [TOKEN_A, TOKEN_B, TOKEN_C, ...[1, 2, 3, 4, 5, 6, 7].flatMap((n) => [`access-fakevalue-${n}`, `refresh-fakevalue-${n}`])];
const seen: string[] = [];
const sink = { rows: [] as FleetEvent[], write(ev: FleetEvent) { this.rows.push(ev); } };
const print = (s: string) => { seen.push(s); };
const env = () => ({ ...process.env });
const secretsSet = (key: string, value: string) => {
  const r = Bun.spawnSync([process.execPath, "--no-env-file", C.SECRETS_TOOL, "set", key], { stdin: Buffer.from(value), stdout: "pipe", stderr: "pipe", env: env() });
  seen.push(r.stdout.toString(), r.stderr.toString());
  return r.exitCode;
};

// A stand-in box: commands run here through sh with its own HOME, every command line recorded.
const boxHome = temp("fleet-credbox-");
mkdirSync(join(boxHome, ".config", "fleet", "claude-tokens"), { recursive: true });
// Staging runs the box's retention first (ISC-50), with the bun a box keeps in ~/.bun/bin.
mkdirSync(join(boxHome, ".bun", "bin"), { recursive: true });
symlinkSync(process.execPath, join(boxHome, ".bun", "bin", "bun"));
const commands: string[] = [];
const transport: Transport = (_m, command) => { commands.push(command); return { argv: ["/bin/sh", "-c", command], env: { HOME: boxHome } }; };
const box: Machine = { name: "box1", ssh: "box1", os: "linux", owned: true, enrolled: "2026-12-01T00:00:00Z" };
useBoxState(state, box.name);
writeFileSync(process.env.FLEET_ROSTER!, JSON.stringify({ machines: [box] }));
const boxToken = (slug: string) => join(boxHome, ".config", "fleet", "claude-tokens", slug);

// A stand-in for screen that behaves as the real one does for the mint: the session's terminal lives in its own state
// folder (FAKE_SCREEN, never under the Mac's HOME), it appends to screenlog.0 in its start folder only while logging is
// on, and hardcopy writes the terminal to the path named. The code's Enter shows the token; success comes FAKE_SUCCESS_AFTER s later.
const FAKE_SCREEN = `#!/bin/sh
S="$FAKE_SCREEN"; mkdir -p "$S"
emit() { printf '%s' "$1" >> "$S/buffer"; if [ "$(cat "$S/log" 2>/dev/null)" = on ]; then printf '%s' "$1" >> "$(cat "$S/cwd")/screenlog.0"; fi; }
if [ "$1" = -dmS ]; then : > "$S/buffer"; touch "$S/alive"; pwd > "$S/cwd"; echo off > "$S/log"; [ "$3" = -L ] && echo on > "$S/log"
  emit "$(printf 'Use the url below to sign in:\\n\\nhttps://claude.ai/oauth/authorize?code=true&client_id=fake\\n\\nPaste code here if prompted > ')"; exit 0; fi
while [ $# -gt 0 ] && [ "$1" != -X ]; do shift; done; shift
[ -f "$S/alive" ] || exit 1
case "$1" in
  quit) rm -f "$S/alive";;
  log) echo "$2" > "$S/log";;
  stuff) if [ "$2" = "$(printf '\\r')" ]; then emit "$(printf '\\r\\nYour OAuth token (valid for 1 year):\\r\\n\\r\\n%s\\r\\n\\r\\n' "$FAKE_TOKEN")"; touch "$S/emitted"
    (sleep "$FAKE_SUCCESS_AFTER"; emit "$(printf 'Store this token securely. Login successfully\\r\\n')") >/dev/null 2>&1 & fi;;
  hardcopy) cat "$S/buffer" > "$3";;
esac
exit 0
`;
/** A Mac home with the fake screen and a claude whose -p answers only when it is given a token. */
function mintHome(successAfter: number) {
  const mac = temp("fleet-credmac-"), bin = join(mac, ".bun", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "screen"), FAKE_SCREEN, { mode: 0o755 });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n[ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && echo FLEET-OK\n`, { mode: 0o755 });
  const state = join(temp("fleet-credscreen-"), "session");
  return { mac, state, env: { ...env(), HOME: mac, FAKE_SCREEN: state, FAKE_TOKEN: TOKEN_C, FAKE_SUCCESS_AFTER: String(successAfter) } };
}
/** Every file under `dir` whose bytes hold `value`. */
function filesHolding(dir: string, value: string): string[] {
  const r = Bun.spawnSync(["grep", "-rlF", value, dir], { stdout: "pipe", stderr: "ignore" });
  return r.stdout.toString().split("\n").filter(Boolean);
}

describe("1. Claude accounts live in the LifeOS key store", () => {
  test("the key name maps a slug both ways and refuses a bad one", () => {
    expect(C.claudeKey("work-2")).toBe("FLEET_CLAUDE_TOKEN_WORK_2");
    expect(() => C.claudeKey("Bad_Slug")).toThrow();
  });
  test("Secrets.ts set stores the value from stdin and prints none of it; EnvKeys reads it back", () => {
    expect(secretsSet(C.claudeKey("alpha"), TOKEN_A)).toBe(0);
    expect(C.macClaudeToken("alpha")).toBe(TOKEN_A);
    expect(C.storedClaude("alpha")).toBe(true);
    expect(C.macClaudeSlugs()).toEqual(["alpha"]);
    expect(statSync(join(keyDir, ".env")).mode & 0o777).toBe(0o600);
  });
  test("an empty key holds no account", () => {
    writeFileSync(join(keyDir, ".env"), readFileSync(join(keyDir, ".env"), "utf8") + "FLEET_CLAUDE_TOKEN_EMPTY=\n");
    expect(C.macClaudeSlugs()).toEqual(["alpha"]);
    expect(C.storedClaude("empty")).toBe(false);
  });
});

describe("2. fleet account add | import claude", () => {
  test("import pipes a box token straight into the key store and keeps the box copy without --remove", async () => {
    writeFileSync(boxToken("beta"), TOKEN_B, { mode: 0o600 });
    const r = await C.importClaude(box, "beta", { transport, env: env() });
    seen.push(r.why);
    expect(r).toMatchObject({ ok: true, stored: true, removed: false });
    expect(C.macClaudeToken("beta")).toBe(TOKEN_B);
    expect(existsSync(boxToken("beta"))).toBe(true);
  });
  test("import --remove through the CLI deletes the box copy once the key store holds it, and writes a slug-only row", async () => {
    expect(await C.accountCli(["import", "claude", "beta", "--from", "box1", "--remove"], { sink, print, transport, env: env() })).toBe(0);
    expect(existsSync(boxToken("beta"))).toBe(false);
    expect(sink.rows.at(-1)!.meta).toMatchObject({ lane: "claude", slug: "beta", held: "mac", removed: true });
  });
  test("a key store that refuses the value leaves the box copy in place", async () => {
    writeFileSync(boxToken("gamma"), TOKEN_C, { mode: 0o600 });
    writeFileSync(join(keyDir, ".env.age"), "age-encryption.org/v1\n"); // off macOS a sealed store cannot be resealed: set refuses
    try {
      const r = await C.importClaude(box, "gamma", { remove: true, transport, env: env() });
      seen.push(r.why);
      expect(r).toMatchObject({ ok: false, removed: false });
      expect(existsSync(boxToken("gamma"))).toBe(true);
      expect(C.macClaudeToken("gamma")).toBeNull();
    } finally { rmSync(join(keyDir, ".env.age")); }
  });
  test("a box whose shell echoes the token on failure never gets it into a message", async () => {
    const leaky: Transport = (m, c) => { commands.push(c); return { argv: ["/bin/sh", "-c", `echo "cat: ${TOKEN_C}: denied" >&2; exit 1`], env: {} }; };
    const r = await C.importClaude(box, "gamma", { transport: leaky, env: env() });
    seen.push(r.why);
    expect(r.ok).toBe(false);
    expect(r.why).toContain("[REDACTED]");
  });
  test("add claude mints here off the setup-token screen into the key store and tests it, and no file keeps the token", async () => {
    const m = mintHome(1), dir = join(m.mac, ".config", "fleet", "signin");
    const started = await C.addClaudeStart(m.env, 20_000);
    expect(started.url).toBe("https://claude.ai/oauth/authorize?code=true&client_id=fake");
    expect(existsSync(join(dir, "screenlog.0"))).toBe(false); // the log goes as soon as the link is read
    const r = await C.addClaudeFinish("delta", "fakecode-" + "x".repeat(20), m.env, 60_000);
    seen.push(r.out);
    expect(r).toMatchObject({ ok: true, stored: true });
    expect(C.macClaudeToken("delta")).toBe(TOKEN_C);
    expect(filesHolding(m.mac, TOKEN_C)).toEqual([]);
  });
  test("a mint killed while the token is on the screen leaves no file holding it", async () => {
    const m = mintHome(60);
    expect((await C.addClaudeStart(m.env, 20_000)).url).not.toBeNull();
    const script = finishScript("fakecode-" + "y".repeat(20), "epsilon", { bun: process.execPath, secrets: C.SECRETS_TOOL, key: C.claudeKey("epsilon") });
    const p = spawn("/bin/sh", ["-c", script], { env: m.env, detached: true, stdio: "ignore" });
    for (let i = 0; i < 200 && !existsSync(join(m.state, "emitted")); i++) await Bun.sleep(25);
    expect(existsSync(join(m.state, "emitted"))).toBe(true);
    await Bun.sleep(1500); // the finish reads the screen and waits for success
    process.kill(-p.pid!, "SIGKILL");
    await new Promise((resolve) => p.once("exit", resolve));
    expect(filesHolding(m.mac, TOKEN_C)).toEqual([]);
    expect(C.storedClaude("epsilon")).toBe(false);
  });
  test("imports take turns at the key store: one waits while another Fleet write holds it", async () => {
    writeFileSync(boxToken("zeta"), TOKEN_B, { mode: 0o600 });
    const held = tryKernelLock(C.keyStoreLockFile());
    expect(held.status).toBe("held");
    const pending = C.importClaude(box, "zeta", { transport, env: env() });
    await Bun.sleep(1500);
    expect(C.storedClaude("zeta")).toBe(false);
    if (held.status === "held") held.release();
    const r = await pending;
    seen.push(r.why);
    expect(r).toMatchObject({ ok: true, stored: true });
    expect(C.macClaudeToken("zeta")).toBe(TOKEN_B);
  });
  test("--remove asks the key store again once the lock is let go, and keeps the box copy when the key is gone", async () => {
    const lockState: string[] = [];
    const has = (answers: boolean[]) => (slug: string, e: NodeJS.ProcessEnv) => {
      const probe = tryKernelLock(C.keyStoreLockFile(e));
      lockState.push(probe.status === "held" ? "free" : probe.status);
      if (probe.status === "held") probe.release();
      return (answers.shift() ?? false) && C.storedClaude(slug, e);
    };
    writeFileSync(boxToken("eta"), TOKEN_A, { mode: 0o600 });
    const lost = await C.importClaude(box, "eta", { remove: true, transport, env: env(), has: has([true, false]) });
    seen.push(lost.why);
    expect(lockState).toEqual(["busy", "free"]);
    expect(lost).toMatchObject({ ok: false, removed: false });
    expect(existsSync(boxToken("eta"))).toBe(true);
    lockState.length = 0;
    const kept = await C.importClaude(box, "eta", { remove: true, transport, env: env(), has: has([true, true]) });
    seen.push(kept.why);
    expect(lockState).toEqual(["busy", "free"]);
    expect(kept).toMatchObject({ ok: true, removed: true });
    expect(existsSync(boxToken("eta"))).toBe(false);
  });
});

describe("3. Codex: a dedicated login here, shared by every run on it, refreshed only here", () => {
  const fakeHome = temp("fleet-credhome-"), bin = join(fakeHome, "bin");
  mkdirSync(join(fakeHome, ".codex")); mkdirSync(bin);
  writeFileSync(join(fakeHome, ".codex", "auth.json"), "everyday login");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\n[ "$1" = login ] || exit 9\nprintf '%s' "$FAKE_AUTH" > "$CODEX_HOME/auth.json"\n`, { mode: 0o755 });
  const codexEnv = (n: number) => ({ ...env(), HOME: fakeHome, PATH: `${bin}:${process.env.PATH}`, FAKE_AUTH: auth(n) });
  test("add codex logs in with CODEX_HOME set to a private folder for the slug, never ~/.codex", () => {
    const r = C.addCodex("c1", codexEnv(1));
    seen.push(r.why);
    expect(r.ok).toBe(true);
    expect(statSync(C.codexHomeOf("c1")).mode & 0o777).toBe(0o700);
    expect(statSync(join(C.codexHomeOf("c1"), "auth.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(fakeHome, ".codex", "auth.json"), "utf8")).toBe("everyday login");
    expect(C.addCodex("c2", { ...codexEnv(2), FAKE_AUTH: auth(2, "acct-2") }).ok).toBe(true);
    expect(C.macCodexSlugs()).toEqual(["c1", "c2"]);
  });
  test("a slug folder that leads to the everyday login is refused before codex runs", () => {
    symlinkSync(join(fakeHome, ".codex"), join(C.codexAccountsDir(), "evil"));
    const r = C.addCodex("evil", codexEnv(3));
    seen.push(r.why);
    expect(r.ok).toBe(false);
    expect(readFileSync(join(fakeHome, ".codex", "auth.json"), "utf8")).toBe("everyday login");
    rmSync(join(C.codexAccountsDir(), "evil"));
  });
  test("a login is shared, never held: each run already on it costs it 3 points in the pool's ranking", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    const row = (slug: string, used: number, resetH = 24) => ({ host: C.MAC, lane: "codex" as const, slug, readAt: new Date(now - 60_000).toISOString(),
      fiveHour: { pct: used, resetsAt: new Date(now + 3600_000).toISOString() }, sevenDay: { pct: used, resetsAt: new Date(now + resetH * 3600_000).toISOString() } });
    // Room on both and the same weekly reset: the tie goes to the one with fewer runs on it, by headroom less 3 a run.
    const tied = { accounts: [row("c1", 10), row("c2", 12)] };
    expect(A.pickAccount(tied, C.MAC, "codex", now, { inFlight: {} })).toMatchObject({ ok: true, slug: "c1" });
    expect(A.pickAccount(tied, C.MAC, "codex", now, { inFlight: { c1: 1 } })).toMatchObject({ ok: true, slug: "c2" });
    // A run on a login never takes it out of the pool: every run on one login still gets it.
    expect(A.pickAccount({ accounts: [row("c1", 10)] }, C.MAC, "codex", now, { inFlight: { c1: 40 } })).toMatchObject({ ok: true, slug: "c1" });
    // The soonest weekly reset still wins among logins with room; the bias only breaks its ties.
    const resets = { accounts: [row("c1", 10, 12), row("c2", 10, 48)] };
    expect(A.pickAccount(resets, C.MAC, "codex", now, { inFlight: { c1: 5 } })).toMatchObject({ ok: true, slug: "c1" });
    // With none above the headroom floor, runs on a login rank it down.
    const low = { accounts: [row("c1", 90), row("c2", 92)] };
    expect(A.pickAccount(low, C.MAC, "codex", now, { inFlight: { c1: 1 } })).toMatchObject({ ok: true, slug: "c2" });
    // The counts come from each run's mark, which outlives its coordinator and goes when the run is over.
    expect(C.codexInFlight()).toEqual({ c1: 0, c2: 0 });
    C.markCodexInFlight("c1", "run-a"); C.markCodexInFlight("c1", "run-b"); C.markCodexInFlight("c1", "run-a");
    expect(C.codexInFlight()).toEqual({ c1: 2, c2: 0 });
    expect(() => C.markCodexInFlight("c1", "../escape")).toThrow("bad run id");
    C.clearCodexInFlight("c1", "run-a"); C.clearCodexInFlight("c1", "run-b");
    expect(C.codexInFlight()).toEqual({ c1: 0, c2: 0 });
  });
  test("a store override is honoured only in a test run: anywhere else the one protected default is the store", () => {
    const nodeEnv = process.env.NODE_ENV, override = join(root, "codex-accounts"), fake = { HOME: "/srv/fleet-test/someone", FLEET_CODEX_ACCOUNTS: "/tmp/elsewhere" };
    expect(nodeEnv).toBe("test");
    expect(C.codexAccountsDir()).toBe(override);
    expect(C.codexAccountsDir(fake)).toBe("/tmp/elsewhere");
    try {
      for (const mode of ["production", "development", undefined]) {
        if (mode) process.env.NODE_ENV = mode; else delete process.env.NODE_ENV;
        expect(C.codexAccountsDir()).toBe(join(process.env.HOME ?? "", ".config", "fleet", "codex-accounts"));
        expect(C.codexAccountsDir(fake)).toBe("/srv/fleet-test/someone/.config/fleet/codex-accounts");
        // A caller cannot switch the override on by handing in an env that says it is a test.
        expect(C.codexAccountsDir({ ...fake, NODE_ENV: "test" })).toBe("/srv/fleet-test/someone/.config/fleet/codex-accounts");
      }
    } finally { process.env.NODE_ENV = nodeEnv; }
  });
  test("the account id a login must keep is the Mac copy's, else the one recorded when it was added", () => {
    expect(C.codexAccountId("c2")).toBe("acct-2"); // added with account acct-2 above
    const file = join(C.codexHomeOf("c2"), "auth.json"), copy = readFileSync(file, "utf8");
    rmSync(file);
    try {
      expect(C.codexAccountId("c2")).toBe("acct-2");
      writeFileSync(file, auth(2, "acct-copy"), { mode: 0o600 });
      expect(C.codexAccountId("c2")).toBe("acct-copy");
      expect(C.codexAccountId("nobody")).toBeNull();
    } finally { writeFileSync(file, copy, { mode: 0o600 }); }
  });
  test("add codex waits while a rotation holds the slug's refresh lock, and a new sign-in settles one left unresolved", () => {
    const busy = tryKernelLock(C.codexRefreshLock("c1"));
    expect(busy.status).toBe("held");
    try {
      const r = C.addCodex("c1", codexEnv(6));
      seen.push(r.why);
      expect(r).toMatchObject({ ok: false });
      expect(r.why).toContain("being refreshed");
    } finally { if (busy.status === "held") busy.release(); }
    expect(readFileSync(join(C.codexHomeOf("c1"), "auth.json"), "utf8")).toBe(auth(1));
    // A crash left a rotation unresolved: signing in again is its way out.
    writeFileSync(C.codexRefreshIntent("c2"), JSON.stringify({ op: "x", from: "y", at: "z", state: "unrecoverable" }), { mode: 0o600 });
    expect(C.addCodex("c2", { ...codexEnv(2), FAKE_AUTH: auth(2, "acct-2") }).ok).toBe(true);
    expect(existsSync(C.codexRefreshIntent("c2"))).toBe(false);
  });
  test("discovery and delivery never reach the everyday login through a link", async () => {
    const home = process.env.HOME;
    writeFileSync(join(fakeHome, ".codex", "auth.json"), auth(6, "acct-own"));
    symlinkSync(join(fakeHome, ".codex"), join(C.codexAccountsDir(), "evil2"));
    mkdirSync(join(C.codexAccountsDir(), "linked"), { mode: 0o700 });
    symlinkSync(join(fakeHome, ".codex", "auth.json"), join(C.codexAccountsDir(), "linked", "auth.json"));
    process.env.HOME = fakeHome;
    try {
      expect(C.macCodexSlugs()).toEqual(["c1", "c2"]);
      expect(await C.credentialFor("codex", "evil2")).toMatchObject({ ok: false });
      expect(await C.credentialFor("codex", "linked")).toMatchObject({ ok: false });
      expect(readFileSync(join(fakeHome, ".codex", "auth.json"), "utf8")).toBe(auth(6, "acct-own"));
    } finally {
      process.env.HOME = home;
      rmSync(join(C.codexAccountsDir(), "evil2"));
      rmSync(join(C.codexAccountsDir(), "linked"), { recursive: true });
      writeFileSync(join(fakeHome, ".codex", "auth.json"), "everyday login");
    }
  });
});

describe("4. delivery: only in the spec, out of it before the agent starts, gone with the run folder", () => {
  test("a Claude token rides the spec on stdin, lands mode 600, and the play script takes it out", async () => {
    const id = `cred-claude-${Date.now()}`, d = join(boxHome, "fleet", "worker", id);
    mkdirSync(d, { recursive: true });
    const lent = await C.credentialFor("claude", "alpha");
    if (!lent.ok) throw new Error(lent.why);
    const credential = lent.credential;
    expect(credential).toMatchObject({ lane: "claude", slug: "alpha" });
    await W.writeSpec({ name: "box1", ssh: "box1" }, id, { model: "m", effort: "low", sandbox: "read-only", account: "alpha", credential }, undefined, transport);
    expect(statSync(join(d, "spec.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(d, "spec.json"), "utf8")).toContain(TOKEN_A);
    const got = takeCredential(d, "claude", "alpha");
    expect(got).toMatchObject({ lane: "claude", token: TOKEN_A });
    expect(readFileSync(join(d, "spec.json"), "utf8")).not.toContain(TOKEN_A);
    expect(JSON.parse(readFileSync(join(d, "spec.json"), "utf8"))).toMatchObject({ model: "m", account: "alpha" });
    expect(statSync(join(d, "spec.json")).mode & 0o777).toBe(0o600);
    expect(takeCredential(d, "claude", "alpha")).toBeNull(); // no credential: the box's own token file is the sign-in
    await W.cleanup({ host: { name: "box1", ssh: "box1" }, id, transport });
    expect(existsSync(d)).toBe(false);
  });
  test("a spec for a Mac-held account with no credential is refused: the box's own sign-in never stands in", () => {
    const d = temp("fleet-credrun-");
    writeFileSync(join(d, "spec.json"), JSON.stringify({ model: "m", account: "alpha", accountHeld: "mac" }), { mode: 0o600 });
    expect(() => takeCredential(d, "claude", "alpha")).toThrow("the Mac holds account alpha");
  });
  test("a credential for another account is refused, and still taken out of the spec", () => {
    const d = temp("fleet-credrun-");
    writeFileSync(join(d, "spec.json"), JSON.stringify({ model: "m", credential: { lane: "claude", slug: "beta", token: TOKEN_B } }), { mode: 0o600 });
    expect(() => takeCredential(d, "claude", "alpha")).toThrow("not a claude sign-in for account alpha");
    expect(readFileSync(join(d, "spec.json"), "utf8")).not.toContain(TOKEN_B);
  });
  test("a Codex login replaces the staged link in the scratch home, never written through it, and carries no refresh token", async () => {
    const id = `cred-codex-${Date.now()}`, d = join(boxHome, "fleet", "worker", id), own = join(boxHome, ".codex");
    const task = temp("fleet-credtask-");
    writeFileSync(join(task, "a.txt"), "x");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "auth.json"), "box everyday login");
    await W.stage({ host: { name: "box1", ssh: "box1" }, id, cwd: task, prompt: "p", transport, account: "default" });
    expect(lstatSync(join(d, "codexhome", "auth.json")).isSymbolicLink()).toBe(true); // a box-held account links the box's own
    const lent = await C.credentialFor("codex", "c1", "acct-1");
    if (!lent.ok) throw new Error(lent.why);
    const credential = lent.credential;
    expect(await C.credentialFor("codex", "c1", "acct-other")).toMatchObject({ ok: false, why: expect.stringContaining("different account") });
    await W.writeSpec({ name: "box1", ssh: "box1" }, id, { model: "m", effort: "low", sandbox: "read-only", account: "c1", credential }, undefined, transport);
    installCodexLogin(d, "c1");
    const file = join(d, "codexhome", "auth.json");
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...JSON.parse(auth(1)), tokens: { ...JSON.parse(auth(1)).tokens, refresh_token: "" } });
    expect(readFileSync(file, "utf8")).not.toContain("refresh-fakevalue");
    expect(readFileSync(join(own, "auth.json"), "utf8")).toBe("box everyday login");
    expect(readFileSync(join(d, "spec.json"), "utf8")).not.toContain("refresh-fakevalue");
    expect(readFileSync(join(C.codexHomeOf("c1"), "auth.json"), "utf8")).toBe(auth(1)); // the Mac copy keeps its refresh token
    await W.cleanup({ host: { name: "box1", ssh: "box1" }, id, transport });
    expect(existsSync(d)).toBe(false);
  });
  test("a Mac-held run's scratch home gets no link to the box's own login", async () => {
    const id = `cred-held-${Date.now()}`, task = temp("fleet-credtask-");
    writeFileSync(join(task, "a.txt"), "x");
    await W.stage({ host: { name: "box1", ssh: "box1" }, id, cwd: task, prompt: "p", transport, account: "default", macHeld: true });
    expect(existsSync(join(boxHome, "fleet", "worker", id, "codexhome", "auth.json"))).toBe(false);
    await W.cleanup({ host: { name: "box1", ssh: "box1" }, id, transport });
  });
});

describe("5. the pool serves Mac-held accounts on any box, keyed by account", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  const headers = (pct: number) => new Headers({ "anthropic-ratelimit-unified-5h-utilization": String(pct / 100), "anthropic-ratelimit-unified-5h-reset": String(Math.floor(now / 1000) + 3600),
    "anthropic-ratelimit-unified-7d-utilization": String(pct / 100), "anthropic-ratelimit-unified-7d-reset": String(Math.floor(now / 1000) + 86400), "anthropic-organization-id": `org-${pct}` });
  const urls: string[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    const bearer = String((init?.headers as Record<string, string>)?.Authorization ?? "");
    if (String(url).startsWith("https://api.anthropic.com/")) return new Response("{}", { status: 200, headers: headers(bearer.includes("Qx7") ? 10 : 40) });
    return Response.json({ rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18000, reset_at: Math.floor(now / 1000) + 3600 } }, plan_type: "pro" });
  }) as typeof fetch;
  test("one Mac-held account serves two boxes: the pool's host is the Mac for both", () => {
    expect(C.poolHost("box-a", "claude")).toBe(C.MAC);
    expect(C.poolHost("box-b", "claude")).toBe(C.MAC);
  });
  test("readings come from the Mac's own accounts, each token sent only to its issuer, rows under the account", async () => {
    const rows = await C.readMacAccounts(fetcher, now);
    expect(urls.every((u) => u === "https://api.anthropic.com/v1/messages" || u === "https://chatgpt.com/backend-api/codex/usage")).toBe(true);
    expect(rows.map((r) => `${r.host}/${r.lane}/${r.slug}`).sort()).toEqual(["mac/claude/alpha", "mac/claude/beta", "mac/claude/delta", "mac/claude/eta", "mac/claude/zeta", "mac/codex/c1", "mac/codex/c2"]);
    seen.push(JSON.stringify(rows));
    const s = A.updateAccounts((st) => A.mergeReadings(st, C.MAC, rows, now));
    const a = A.pickAccount(s, C.poolHost("box-a", "claude"), "claude", now), b = A.pickAccount(s, C.poolHost("box-b", "claude"), "claude", now);
    expect(a).toMatchObject({ ok: true, slug: "alpha" });
    expect(b).toMatchObject({ ok: true, slug: "alpha" });
  });
  test("a 401 on a Codex login that holds its refresh token reads as needing a refresh, and a run may still pick it", async () => {
    const expired = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).startsWith("https://chatgpt.com/")) return new Response("{}", { status: 401 });
      return fetcher(url, init);
    }) as typeof fetch;
    const rows = (await C.readMacAccounts(expired, now)).filter((r) => r.lane === "codex");
    seen.push(JSON.stringify(rows));
    expect(rows.map((r) => r.slug)).toEqual(["c1", "c2"]);
    for (const r of rows) expect(r.why).toStartWith("needs refresh");
    const pool = { accounts: rows };
    expect(A.needsRefresh(pool, C.MAC, "codex", now)).toBe(true);
    expect(A.pickAccount(pool, C.MAC, "codex", now)).toMatchObject({ ok: true });
    expect(A.rowsFromProbe(C.MAC, JSON.stringify([{ lane: "codex", slug: "x", status: 401 }]), now)[0]!.why).toBe("signed out");
  });
  test("an account that hits its limit is out on every box, and its park wakes by the account's reset", () => {
    const s = A.updateAccounts((st) => { A.markExhausted(st, { host: C.MAC, lane: "claude", slug: "alpha" }, new Date(now + 3600_000).toISOString(), "hit its limit in a run", now); });
    expect(A.pickAccount(s, C.MAC, "claude", now)).toMatchObject({ ok: true, slug: expect.not.stringMatching(/^alpha$/) });
    expect(s.accounts.filter((r) => r.slug === "alpha").map((r) => r.host)).toEqual([C.MAC]);
  });
  test("a review whose best headroom is the Mac's accounts names no machine, so it is placed like any run", () => {
    const left = capacityLeft(A.loadAccounts(), "claude", now);
    expect(left.headroom).toBe(60);
    expect(left.host).toBeUndefined();
  });
});

describe("6. fleet accounts and fleet check", () => {
  test("fleet accounts --held lists where each account is held, never a value", async () => {
    A.updateAccounts((st) => { st.accounts.push({ host: "box1", lane: "claude", slug: "old", readAt: null, fiveHour: null, sevenDay: null }); });
    const out: string[] = [];
    expect(await C.accountsCli(["--held"], { print: (s) => { out.push(s); seen.push(s); } })).toBe(0);
    expect(out.map((l) => l.replace(/\s+/g, " "))).toEqual(["mac claude alpha held mac", "mac claude beta held mac", "mac claude delta held mac",
      "mac claude eta held mac", "mac claude zeta held mac", "mac codex c1 held mac", "mac codex c2 held mac", "box1 claude old held box"]);
  });
  test("a pool row prints where its sign-in is held", () => {
    const line = C.accountLine({ host: "box1", lane: "codex", slug: "x", readAt: null, fiveHour: null, sevenDay: null });
    expect(line.replace(/\s+/g, " ")).toStartWith("box1 codex x held box");
    seen.push(line);
  });
  const facts = (macHeld?: { claude: boolean; codex: boolean }) => ({ load: idleLoad, cores: 8, ramGb: 16, os: "linux", user: "fleet", uid: 1000, tools: { claude: "2.1.0", codex: "0.9.0" }, logins: { claude: false, codex: false },
    sandbox: { confines: false }, modelServer: { installed: [], loaded: [] }, leftoverBytes: 0, bwrapOk: true, ...(macHeld ? { macHeld } : {}),
    install: { readings: {}, record: null } }) as unknown as NonNullable<MachineState["facts"]>;
  const machine = (f: ReturnType<typeof facts>): MachineState => ({ name: "box1", at: new Date().toISOString(), reachable: true, facts: f,
    capabilities: { inference: false, jobs: true, slots: 1, why: {} } } as unknown as MachineState);
  test("a box with no sign-in of its own is fine for a lane the Mac holds accounts for", () => {
    const line = machineLine(machine(facts({ claude: true, codex: false })));
    expect(line).toContain("claude 2.1.0 (accounts held on the Mac)");
    expect(line).toContain("codex 0.9.0 (signed out)");
    const pieces = installStatus(facts({ claude: true, codex: false }))!.pieces;
    expect(pieces.find((p) => p.id === "claude-signin")).toMatchObject({ status: "ok", have: "held on the Mac" });
    expect(pieces.find((p) => p.id === "codex-signin")?.status).toBe("signed-out");
    expect(machineLine(machine(facts()))).toContain("claude 2.1.0 (signed out)");
  });
  test("a worker run is placed on a box with no sign-in of its own only for a lane the Mac holds", () => {
    const m = { ...machine(facts({ claude: true, codex: false })), reachable: true } as MachineState;
    const at = new Date().toISOString();
    expect(W.workerRefusal(box, m, at, Date.now(), "claude")).toBeNull();
    expect(W.workerRefusal(box, machine(facts()), at, Date.now(), "claude")).toContain("signed out");
  });
  test("fleet check records the Mac-held lanes on each box it reads", async () => {
    const probe: Transport = () => ({ argv: ["/bin/sh", "-c", "printf 'os=Linux\\nclaude=2.1.0\\nclaudeLogin=no\\ncodexLogin=no\\n'"], env: {} });
    const s = await checkAll({ deep: false, transport: probe, fetcher: (async () => { throw new Error("offline"); }) as unknown as typeof fetch, host: () => null });
    const m = s.machines.find((x) => x.name === "box1")!;
    expect(m.facts?.macHeld).toEqual({ claude: true, codex: true });
    expect(machineLine(m)).toContain("claude 2.1.0 (accounts held on the Mac)");
  });
});

describe("6b. Fleet keeps out of the everyday Codex login and the Mac's store", () => {
  test("the coordinator's own check runs codex on a scratch CODEX_HOME, never ~/.codex, and removes it", () => {
    const h = temp("fleet-selfprobe-"), log = join(temp("fleet-selfprobe-log-"), "codex-homes"), bin = join(h, ".bun", "bin");
    mkdirSync(bin, { recursive: true }); mkdirSync(join(h, ".codex"));
    writeFileSync(join(bin, "codex"), `#!/bin/sh\nprintf '%s\\n' "\${CODEX_HOME:-unset}" >> ${JSON.stringify(log)}\n[ "$1" = --version ] && echo "codex-cli 0.9.0"\nexit 0\n`, { mode: 0o755 });
    const r = Bun.spawnSync(["/bin/sh", "-c", SELF_PROBE], { env: { HOME: h, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: tmpdir() }, stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString()).toContain("codex=0.9.0");
    const homes = readFileSync(log, "utf8").trim().split("\n");
    expect(homes.length).toBeGreaterThanOrEqual(3); // --version, login status, sandbox
    for (const ch of homes) {
      expect(ch).not.toBe("unset");
      expect(ch.startsWith(join(h, ".codex"))).toBe(false);
      expect(existsSync(ch)).toBe(false);
    }
  });
  test("the Mac's Codex store is a credential store: a sandboxed read of it is denied", async () => {
    const { credentialReadDenies, sandboxProfile } = await import("../../TOOLS/lib/Sandbox");
    const { permissionArgs } = await import("../../TOOLS/CodexProgress");
    const h = temp("fleet-denyhome-"), store = join(h, ".config", "fleet", "codex-accounts");
    mkdirSync(join(store, "c1"), { recursive: true });
    expect(credentialReadDenies(h).subpath).toContain(store);
    expect(credentialReadDenies(h).subpath).toContain(join(h, ".codex"));
    // macOS: the Seatbelt profile every confined lane runs under denies reading it.
    expect(sandboxProfile([], h)).toContain(`(subpath "${store}")`);
    // The coordinator's local read-only codex worker: its permission table denies it on either OS.
    for (const platform of ["linux", "darwin"] as const) {
      const table = permissionArgs({ sandbox: "read-only", home: h, runTmp: join(h, "tmp"), workDir: h, platform, codexHome: join(h, "ch") }).find((a) => a.includes(".filesystem="))!;
      expect(table).toContain(`${JSON.stringify(store)}="deny"`);
    }
    // A store FLEET_CODEX_ACCOUNTS puts anywhere else is denied to a local run too, by its name and its real path.
    const configured = process.env.FLEET_CODEX_ACCOUNTS, real = temp("fleet-store-real-"), link = join(temp("fleet-store-link-"), "accounts");
    symlinkSync(real, link);
    process.env.FLEET_CODEX_ACCOUNTS = link;
    try {
      for (const platform of ["linux", "darwin"] as const) for (const sandbox of ["read-only", "workspace-write"]) {
        const table = permissionArgs({ sandbox, home: h, runTmp: join(h, "tmp"), workDir: h, platform, codexHome: join(h, "ch") }).find((a) => a.includes(".filesystem="))!;
        expect(table).toContain(`${JSON.stringify(link)}="deny"`);
        // realpathSync: on macOS the temp folder lives under /var, a link to /private/var, and the deny names the real path.
        expect(table).toContain(`${JSON.stringify(realpathSync(real))}="deny"`);
      }
    } finally { process.env.FLEET_CODEX_ACCOUNTS = configured; }
  });
  test("fleet signin --code refuses a slug the Mac holds, before reaching the box, unless --box", async () => {
    const bin = temp("fleet-signin-bin-"), sshLog = join(bin, "ssh.log"), path = process.env.PATH;
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\necho called >> ${JSON.stringify(sshLog)}\nexit 255\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    try {
      const code = "fakecode-" + "z".repeat(20);
      const refused = await C.signinBox(box, code, "alpha", false);
      expect(refused).toEqual({ refused: expect.stringContaining("pass --box") });
      expect(existsSync(sshLog)).toBe(false);
      const forced = await C.signinBox(box, code, "alpha", true);
      expect(forced).toMatchObject({ ok: false });
      expect(readFileSync(sshLog, "utf8")).toBe("called\n");
      expect(await C.signinBox(box, code, "not-held", false)).toMatchObject({ ok: false });
      expect(readFileSync(sshLog, "utf8")).toBe("called\ncalled\n");
    } finally { process.env.PATH = path; }
  });
});

describe("7. no value anywhere", () => {
  test("nothing printed, recorded as a row or written to the pool holds a token, a refresh token or a fake value", () => {
    const out = [...seen, ...sink.rows.map((r) => JSON.stringify(r)), readFileSync(process.env.FLEET_ACCOUNTS!, "utf8")].join("\n");
    expect(seen.length).toBeGreaterThan(10);
    expect(sink.rows.length).toBeGreaterThan(0);
    expect(out).not.toContain("sk-ant-");
    expect(out).not.toContain("refresh_token");
    for (const v of VALUES) expect(out).not.toContain(v);
  });
  test("no command line carries a value: only the box's shape check names the token prefix", () => {
    const argv = commands.join("\n");
    expect(argv).not.toContain("refresh_token");
    for (const v of VALUES) expect(argv).not.toContain(v);
    expect(commands.filter((c) => c.includes("sk-ant-")).every((c) => ["beta", "gamma", "zeta", "eta"].some((slug) => c === C.boxTokenCommand(slug)))).toBe(true);
  });
});
