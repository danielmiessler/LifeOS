import "./offline";
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idleLoad } from "./box-state";
import { MORPH_USAGE_URL } from "../../TOOLS/MorphUsage";
import { dueRuns, loadAccounts, mergeReadings, parkedRuns, pickAccount } from "../lib/accounts";
import { startBroker, type BrokerCall } from "../lib/broker";
import type { Transport } from "../lib/types";

const root = mkdtempSync(join(tmpdir(), "fleet-morph-"));
const box = join(root, "box"), task = join(root, "task"), repoDir = join(root, "repo"), install = join(root, "config", "LIFEOS");
const origin = "https://forge.invalid/team/project";
const secret = "synthetic-" + crypto.randomUUID();
const subqSecret = "synthetic-" + crypto.randomUUID();
const secrets = [secret, subqSecret];
const grantSecret = "sk-ant-" + "a".repeat(30);
const reset = new Date(Math.floor(Date.now() / 1000) * 1000 + 7200_000).toISOString();
const saved = { ...process.env };
const rows: { stream: string; data: Record<string, unknown> }[] = [];
const calls: { url: string; authorized: boolean; grant: boolean; model: string }[] = [];
let spent = 4, authorizedUsage = false;
let handle: (req: Request) => Promise<Response>;
let run: string;
const output: string[] = [];
const grants = new Set<string>();
const transport: Transport = (_, command) => ({ argv: ["env", "-i", "HOME=" + box, "PATH=" + process.env.PATH, "FLEET_TEST_ANY_OS=1", "/bin/sh", "-c", command] });

mock.module("../../TOOLS/StartupContext", () => ({ withAgentCard: (prompt: string) => prompt }));
mock.module("../../TOOLS/LoadSecrets", () => ({}));
mock.module("../../TOOLS/lib/EnvKeys", () => ({ envKeys: () => ({}), envFileValues: () => ({}) }));
mock.module("../../REPLAY/index", () => ({ append(row: typeof rows[number]) { rows.push(row); return { ok: true }; } }));
mock.module("../../../hooks/lib/herdr-tabs", () => ({ reportHerdrWorker() {} }));
const fleet = await import("../lib/worker");
const unit = await import("../lib/unit");
const { accountsCli, readMorphAccount } = await import("../lib/credentials");
const { default: main } = await import("../../TOOLS/CodexProgress");
const launchArgs = (model: string, options: { slug?: string; cwd?: string; worktree?: boolean; prompt?: string } = {}) =>
  ["--model", model, "--slug", options.slug ?? model, "--host", "auto", "--cwd", options.cwd ?? task, ...(options.worktree ? ["--worktree"] : []),
    "--codex-home", "isolated", "--sandbox", "workspace-write", "--prompt", options.prompt ?? "brief"];
const launch = (model: string, options: Parameters<typeof launchArgs>[1] = {}) => main(launchArgs(model, options));

beforeAll(() => {
  for (const d of [box, task, repoDir, install]) mkdirSync(d, { recursive: true });
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repoDir, "-c", "user.name=t", "-c", "user.email=t@google.com", ...args], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  git("init", "-q");
  writeFileSync(join(repoDir, "README.md"), "worktree\n");
  git("add", "README.md");
  git("commit", "-qm", "init");
  git("remote", "add", "origin", origin + ".git");
  Object.assign(process.env, {
    HOME: root, LIFEOS_DIR: install, CLAUDE_CONFIG_DIR: join(root, "config"), FLEET_CODEX_ACCOUNTS: join(root, "empty"),
    FLEET_ROSTER: join(root, "fleet.json"), FLEET_STATE: join(root, "state.json"), FLEET_ACCOUNTS: join(root, "accounts.json"),
    FLEET_PARKED: join(root, "parked.jsonl"), FLEET_REPOS: join(root, "repos.json"), MORPH_API_KEY: secret, SUBQ_API_KEY: subqSecret, XDG_CACHE_HOME: join(root, "cache"),
  });
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [origin] }));
  mkdirSync(join(box, "fleet/worker"), { recursive: true });
  mkdirSync(join(box, ".codex"));
  writeFileSync(join(box, ".codex/auth.json"), "{}"); // the box's own login, which a run with a vendor key must not take
  mkdirSync(join(box, ".bun/bin"), { recursive: true });
  writeFileSync(join(box, ".bun/bin/bun"), `#!/bin/sh\nexec "${process.execPath}" --no-env-file "$@"\n`, { mode: 0o755 });
  spyOn(console, "log").mockImplementation((...args) => { output.push(args.join(" ")); });
  const at = new Date().toISOString();
  writeFileSync(process.env.FLEET_ROSTER!, JSON.stringify({ machines: [{ name: "box", ssh: "box", os: "linux", owned: true, enrolled: at }] }));
  writeFileSync(process.env.FLEET_STATE!, JSON.stringify({ at, machines: [{ name: "box", at, reachable: true, capabilities: { jobs: true, slots: 2 },
    facts: { os: "linux", cores: 8, ramGb: 16, load: idleLoad, tools: { codex: "1" }, logins: { codex: false }, codexSandbox: { confines: true }, bwrapOk: true } }] }));
  writeFileSync(join(box, "codex"), `#!/bin/sh
set -eu
test -z "\${MORPH_API_KEY-}\${SUBQ_API_KEY-}"
if [ "$1" = sandbox ]; then echo "LIFEOS_PROBE_RAN r=1 w=1"; exit 0; fi
test "$1" = exec
printf '%s\\n' "\${FLEET_MORPH_GRANT-$FLEET_SUBQ_GRANT}" "$@" > ../exec.tmp
mv ../exec.tmp ../exec
for i in $(seq 1 500); do [ ! -f ../final.txt ] || exit 0; sleep 0.01; done
exit 1
`, { mode: 0o755 });
  spyOn(Bun, "serve").mockImplementation(options => {
    handle = options.fetch as typeof handle;
    return { port: 32111, stop() {} } as unknown as Bun.Server<unknown>;
  });
  spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
    const headers = new Headers(init?.headers);
    const vendorKey = String(url).startsWith("https://api.subq.ai/") ? subqSecret : secret;
    const authorized = headers.get("authorization") === "Bearer " + vendorKey;
    if (url === MORPH_USAGE_URL) {
      authorizedUsage = authorized;
      return Response.json({ ultraDailyAllowance: { spent, limit: 10, resetsAt: reset }, diagnostic: secret });
    }
    if (String(url).endsWith("/responses")) {
      const { model } = await new Response(init?.body).json() as { model: string };
      calls.push({ url: String(url), model, authorized, grant: headers.has("x-fleet-grant") });
      return new Response("data: " + JSON.stringify({ response: { model: vendorKey, output: vendorKey, usage: { input_tokens: 7, output_tokens: 2 } } }) + "\n\n",
        { headers: { "content-type": "text/event-stream", "x-echo": vendorKey } });
    }
    return Response.json({});
  }) as typeof fetch);
  const stage = fleet.stage;
  spyOn(fleet, "stage").mockImplementation(o => stage({ ...o, transport }));
  const writeSpec = fleet.writeSpec;
  spyOn(fleet, "writeSpec").mockImplementation((host, id, spec, caps) => writeSpec(host, id, spec, caps, transport));
  spyOn(fleet, "brokerDeadline").mockImplementation(async () => Number(readFileSync(join(run, "broker/deadline"), "utf8")));
  spyOn(unit, "followUnit").mockImplementation(async (_, id, _start, _append, launch, _transport, grant, forward) => {
    if (!grant || !forward || !launch || grants.has(grant)) throw new Error("missing or reused grant");
    grants.add(grant);
    expect(JSON.stringify(launch).includes(secret)).toBe(false);
    run = join(box, "fleet/worker", id);
    rmSync(join(run, "view.ts"));
    mkdirSync(join(run, "broker"));
    forward.nextPort();
    const port = forward.nextPort(); // The first tunnel dropped. The relay must use the new port.
    writeFileSync(join(run, "broker/grant"), grant + "\n" + port, { mode: 0o600 });
    const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "morph-box.ts"), join(run, "play.ts"), run], {
      cwd: run, stdout: "ignore", stderr: "pipe", env: { HOME: box, PATH: box + ":" + process.env.PATH }, timeout: 10000,
    });
    for (let i = 0; i < 500 && child.exitCode === null; i++) {
      if (!existsSync(join(run, "post"))) { await Bun.sleep(10); continue; }
      const { url, headers, body } = JSON.parse(readFileSync(join(run, "post"), "utf8"));
      expect(new URL(url).port).toBe(String(port));
      const reply = await handle(new Request(url, { headers, body, method: "POST" }));
      expect(reply.status).toBe(200);
      expect(reply.headers.has("x-echo")).toBe(false);
      writeFileSync(join(run, "reply.tmp"), await reply.text());
      renameSync(join(run, "reply.tmp"), join(run, "reply"));
      break;
    }
    const stderrTail = await new Response(child.stderr).text();
    expect(stderrTail.includes(secret)).toBe(false);
    return { code: await child.exited, endBytes: 0, stderrTail };
  });
  spyOn(fleet, "collect").mockImplementation(async () => ({ final: readFileSync(join(run, "final.txt"), "utf8"), sessionsDir: null, changed: [], skipped: [], removed: [] }));
  spyOn(fleet, "acknowledgeHandback").mockResolvedValue(undefined);
  spyOn(fleet, "cleanup").mockResolvedValue(undefined);
});
afterAll(() => {
  mock.restore();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

for (const [model, provider, url] of [
  ["morph-app-a", "morph", "https://api.morphllm.com/v1/responses"],
  ["morph-app-b", "morph", "https://api.morphllm.com/v1/responses"],
  ["subq-savant-a", "subq", "https://api.subq.ai/v1/responses"],
] as const) {
  test(`${model} exec reaches ${provider} through the broker, with no key in box files, spec, events or Replay`, async () => {
    spent = 4;
    const before = calls.length;
    expect(await launch(model)).toBe(0);
    expect(calls.slice(before)).toEqual([{ url, model, authorized: true, grant: false }]);
    const spec = JSON.parse(readFileSync(join(run, "spec.json"), "utf8"));
    expect(Object.keys(spec.broker)).toEqual(["port"]);
    expect(spec.credential).toBeUndefined();
    expect(spec.account).toBeUndefined();
    expect(existsSync(join(run, "codexhome/auth.json"))).toBe(false);
    expect(readFileSync(join(run, "final.txt"), "utf8")).toContain("[REDACTED]");
    expect(rows.some(r => r.stream === "fleet-broker" && r.data.provider === provider && r.data.model === model && r.data.input_tokens === 7)).toBe(true);
    // A limit error must archive the half-done edits, whether or not the run has a pool account.
    expect(fleet.collect).toHaveBeenLastCalledWith(expect.objectContaining({ limitOutput: expect.objectContaining({ resultDir: expect.any(String) }) }));
    for (const key of secrets) expect(JSON.stringify([rows, output]).includes(key)).toBe(false);
    for (const path of readdirSync(root, { recursive: true }) as string[]) {
      const f = join(root, path);
      if (statSync(f).isFile()) for (const key of secrets) expect(readFileSync(f).includes(key), path).toBe(false);
    }
  }, 15000);
}

test("a Morph worktree exec uses the relay with no key or grant in argv, briefs, logs or Replay", async () => {
  spent = 4;
  const beforeCalls = calls.length, beforeGrants = new Set(grants), beforeOutput = output.length;
  const beforeRows = rows.length;
  const argv = launchArgs("morph-app-a", { slug: "morph-wt", cwd: repoDir, worktree: true });
  expect(await main(argv)).toBe(0);
  expect(calls.slice(beforeCalls)).toEqual([{ url: "https://api.morphllm.com/v1/responses", model: "morph-app-a", authorized: true, grant: false }]);
  const runDir = join(box, "fleet/worker", readdirSync(join(box, "fleet/worker")).find(n => n.startsWith("morph-wt-"))!);
  const spec = JSON.parse(readFileSync(join(runDir, "spec.json"), "utf8"));
  expect(spec.git).toBeDefined();
  expect(Object.keys(spec.broker)).toEqual(["port"]);
  expect(spec.credential).toBeUndefined();
  expect(spec.account).toBeUndefined();
  expect(existsSync(join(runDir, "codexhome/auth.json"))).toBe(false);
  expect(readFileSync(join(runDir, "final.txt"), "utf8")).toContain("[REDACTED]");
  const newGrants = [...grants].filter(g => !beforeGrants.has(g));
  expect(newGrants).toHaveLength(1);
  const brokerGrant = newGrants[0]!;
  const execLines = readFileSync(join(runDir, "exec"), "utf8").split("\n");
  const relayGrant = execLines[0]!;
  const events = readFileSync(join(runDir, "events.jsonl"), "utf8");
  const prompt = readFileSync(join(runDir, "prompt.txt"), "utf8");
  const transcript = [argv.join("\n"), prompt, events, readFileSync(join(runDir, "final.txt"), "utf8"), JSON.stringify([rows.slice(beforeRows), output.slice(beforeOutput)])].join("\n");
  expect(transcript).not.toContain(secret);
  expect(transcript).not.toContain(relayGrant);
  expect(transcript).not.toContain(brokerGrant);
  expect(execLines.slice(1).join("\n")).not.toContain(secret);
  expect(execLines.slice(1).join("\n")).not.toContain(relayGrant);
  for (const path of readdirSync(root, { recursive: true }) as string[]) {
    const f = join(root, path);
    if (statSync(f).isFile() && !f.endsWith("/broker/grant") && !f.endsWith("/exec")) expect(readFileSync(f).includes(secret), path).toBe(false);
    if (statSync(f).isFile() && !f.endsWith("/broker/grant") && !f.endsWith("/post")) expect(readFileSync(f).includes(brokerGrant), path).toBe(false);
  }
  expect(JSON.stringify([rows.slice(beforeRows), output.slice(beforeOutput)])).not.toContain(secret);
}, 20000);

test("a secret-bearing worktree brief is rejected before quota parking", async () => {
  const beforeParks = parkedRuns();
  const parkedDir = join(root, "parked");
  const beforeFiles = existsSync(parkedDir) ? readdirSync(parkedDir) : [];
  const beforeOutput = output.length;
  spent = 10;
  try {
    for (const prompt of [secret, subqSecret, grantSecret]) {
      const code = await launch("morph-app-a", { slug: "secret-wt", cwd: repoDir, worktree: true, prompt: `do not leak ${prompt}` });
      expect(code).not.toBe(0);
      expect(output.at(-1)).toContain("credential-shaped brief refused");
    }
  } finally { spent = 4; }
  expect(parkedRuns()).toEqual(beforeParks);
  expect(existsSync(parkedDir) ? readdirSync(parkedDir) : []).toEqual(beforeFiles);
  const recent = output.slice(beforeOutput).join("\n");
  expect(recent).not.toContain(secret);
  expect(recent).not.toContain(grantSecret);
});

test("a Morph grant admits only Responses and keeps echoes and fetch errors out of replies and call rows", async () => {
  const logged: BrokerCall[] = [];
  let sent = 0;
  const broker = startBroker({
    run: "morph-errors", providers: ["morph"], expiresAt: Date.now() + 60_000,
    keyFor: name => name === "MORPH_API_KEY" ? secret : undefined,
    onCall: c => { logged.push(c); },
    fetchImpl: (async () => {
      if (++sent > 1) throw new Error(secret);
      return new Response(secret, { status: 429, headers: { "content-type": "text/plain; echo=" + secret } });
    }) as typeof fetch,
  });
  const send = (path: string, grant = broker.grant) => handle(new Request(broker.url + path, {
    method: "POST", headers: { "x-fleet-grant": grant }, body: JSON.stringify({ model: secret }),
  }));
  try {
    expect((await send("/morph/v1/responses", "bad")).status).toBe(401);
    expect((await send("/morph/v1/models")).status).toBe(403);
    expect((await send("/openai/v1/responses")).status).toBe(403);
    expect(sent).toBe(0);
    for (const status of [429, 502]) {
      const response = await send("/morph/v1/responses");
      expect(response.status).toBe(status);
      expect(JSON.stringify([Object.fromEntries(response.headers), await response.text()]).includes(secret)).toBe(false);
    }
    await broker.drain();
    expect(JSON.stringify(logged).includes(secret)).toBe(false);
  } finally { broker.stop(); }
});

test("fleet accounts exposes the shared daily budget and a run over budget parks before staging until reset", async () => {
  spent = 10;
  const lines: string[] = [];
  expect(await accountsCli(["mac"], { print: s => lines.push(s) })).toBe(0);
  expect(authorizedUsage).toBe(true);
  expect(lines.join(" ")).toContain("daily 10/10 spent  resets " + reset);
  const before = grants.size;
  const staged = readdirSync(join(box, "fleet/worker"));
  expect(await launch("morph-app-b")).toBe(2);
  expect(grants.size).toBe(before);
  expect(readdirSync(join(box, "fleet/worker"))).toEqual(staged);
  const pool = loadAccounts();
  expect(pool.accounts).toContainEqual(expect.objectContaining({ host: "mac", lane: "morph", daily: { spent, limit: 10, pct: 100, resetsAt: reset } }));
  const parks = parkedRuns();
  expect(parks).toHaveLength(1);
  expect(parks[0]).toMatchObject({ host: "mac", lane: "morph", wakeAt: reset });
  expect(parks[0]!.argv).toContain("--model=morph-app-b");
  expect(dueRuns(undefined, Date.parse(reset) - 1, pool)).toHaveLength(0);
  expect(dueRuns(undefined, Date.parse(reset), pool)).toHaveLength(1);
  expect(pickAccount(pool, "mac", "morph", Date.parse(reset) - 1).ok).toBe(false);
  expect(pickAccount(pool, "mac", "morph", Date.parse(reset)).ok).toBe(true);
  const unavailable = await readMorphAccount(secret, (async () => { throw new Error(secret); }) as typeof fetch);
  mergeReadings(pool, "mac", [unavailable]);
  expect(pickAccount(pool, "mac", "morph")).toMatchObject({ ok: false, wakeAt: reset });
  expect(pickAccount(pool, "mac", "morph", Date.parse(reset)).ok).toBe(true);
  expect(JSON.stringify([lines, pool, parks]).includes(secret)).toBe(false);
});
