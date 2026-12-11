import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Cache } from "../Cache";
import type { RefreshJob } from "./Background";
import { invariant } from "../../TOOLS/Invariant";
import { agyBin, agyHome, closeRunHome, makeRunHome, signedInLaunch } from "../../TOOLS/lib/AgyHome";
import { agyEnv, agyProfile } from "../../TOOLS/lib/AgySandbox";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";

/**
 * The Antigravity subscription's Gemini limits, for the SUBROUTER section's AN row (SubRouter ISA ISC-210..212).
 * Antigravity's CLI prints them for `agy -p /quota`, a local command that spends no model turn: one line per model group
 * and window, `<group>\t<window> Limit Remaining\t<pct>%\t<reset ISO>`. The refresher asks at most every five minutes
 * into one cache file; the render reads only that file. With no `agy` on the machine there is no job and no row.
 * It asks in the workers' Antigravity home (lib/AgyHome.ts), the one the Neon workers and every plan call spend, and keeps
 * the account that home is signed in to, read from agy's own log of that call, so the row names who pays.
 */
export const ANTIGRAVITY_QUOTA_FILE = "antigravity-quota.json";
/** Seconds between asks. */
export const ANTIGRAVITY_QUOTA_TTL = 300;
const ASK_TIMEOUT_MS = 30_000;

/** One reading of the Gemini group, percents left and reset times in epoch seconds. */
export interface AntigravityQuota { at: number; fiveLeft: number | null; fiveResetAt: number | null; weekLeft: number | null; weekResetAt: number | null; email?: string | null }

/** The signed-in account from agy's log (`applyAuthResult: email=…`), the last one named; null when none is. Pure. */
export function parseEmail(log: string): string | null {
  const all = [...log.matchAll(/applyAuthResult: email=([^,\s]+@[^,\s]+)/g)];
  return all.length ? all[all.length - 1]![1]! : null;
}

const pct = (s: string | undefined): number | null => { const m = /^(\d+(?:\.\d+)?)%$/.exec((s ?? "").trim()); return m ? Number(m[1]) : null; };
const secs = (s: string | undefined): number | null => { const t = Date.parse((s ?? "").trim()); return Number.isFinite(t) ? Math.floor(t / 1000) : null; };

/** The Gemini group's two windows from `/quota` output, or null when the output carries neither. Pure. */
export function parseQuota(out: string, at: number): AntigravityQuota | null {
  const q: AntigravityQuota = { at, fiveLeft: null, fiveResetAt: null, weekLeft: null, weekResetAt: null };
  for (const line of out.split("\n")) {
    const [group, window, left, reset] = line.split("\t");
    if (!group || !/^gemini/i.test(group.trim())) continue;
    if (/five hour/i.test(window ?? "")) { q.fiveLeft = pct(left); q.fiveResetAt = secs(reset); }
    else if (/weekly/i.test(window ?? "")) { q.weekLeft = pct(left); q.weekResetAt = secs(reset); }
  }
  return q.fiveLeft === null && q.weekLeft === null ? null : q;
}

/** The cached reading, or null when there is none or it does not parse. */
export function readAntigravityQuota(cache: Cache): AntigravityQuota | null {
  const r = cache.json(ANTIGRAVITY_QUOTA_FILE) as Partial<AntigravityQuota> | null;
  return r && typeof r.at === "number" && ("fiveLeft" in r || "weekLeft" in r) ? (r as AntigravityQuota) : null;
}

/** What one ask returned: the quota lines, and agy's log of the call when it could be read. */
export type QuotaAnswer = string | { out: string; log: string } | null;

const QUOTA_ARGS = ["-p", "/quota", "--print-timeout", "25s"];

/** `workersHome` is the run's throwaway copy of the workers' home and `persistent` the shared home whose sign-in it is fed. */
export interface QuotaLaunch { workersHome: string | null; persistent?: string; realHome: string; work: string; tmp: string; cache: string; env?: NodeJS.ProcessEnv }

/**
 * The command for one `/quota` ask (SubRouter ISC-226). In the workers' home agy runs under the worker Seatbelt,
 * read-only, in an empty directory: agy shells out to /usr/bin/security to save a refreshed login, and with HOME swapped
 * and no sandbox that home has no keychain, so macOS raised a "Keychain Not Found" dialog on every refresh (2026-11-25).
 * Inside the sandbox the write fails at once and agy keeps its token file. A machine with no workers' home yet asks
 * bare in the real one, where the real keychain is. Either way agy gets agyEnv, never this process's environment. Pure.
 */
export function quotaLaunch(bin: string, p: QuotaLaunch): { cmd: string; args: string[]; env: Record<string, string>; cwd: string; log: string } {
  const log = join(p.tmp, "cli.log");
  const ask = [...QUOTA_ARGS, "--log-file", log];
  if (!p.workersHome) return { cmd: bin, args: ask, env: agyEnv(p.realHome, p.tmp, p.env), cwd: p.work, log };
  const args = ["-D", `TARGET_DIR=${p.work}`, "-D", `TMP_DIR=${p.tmp}`, "-D", `HOME_DIR=${p.workersHome}`, "-D", `CACHE_DIR=${p.cache}`];
  for (let k = 0; k < 5; k++) args.push("-D", `INCLUDE_DIR_${k}=/dev/null`);
  args.push("-p", agyProfile(p.realHome, p.workersHome, true, true), bin, ...ask);
  // agy reads its sign-in once from a pipe on fd 3, so nothing it runs can read the file (lib/AgyHome.ts).
  const launch = signedInLaunch(p.persistent ?? agyHome(), "/usr/bin/sandbox-exec", args);
  return { cmd: launch.cmd, args: launch.args, env: agyEnv(p.workersHome, p.tmp, p.env), cwd: p.work, log };
}

/** One live ask from an empty directory, so no workspace's settings load: stdout and agy's log, or null on failure. */
async function liveAsk(bin: string): Promise<QuotaAnswer> {
  let dir = "", persistent = "", runHome = "";
  try {
    dir = mkdtempSync(join(realpathSync(tmpdir()), "agy-quota-"));
    const work = join(dir, "work"), tmp = join(dir, "tmp");
    mkdirSync(work); mkdirSync(tmp);
    const wh = agyHome();
    const cache = realpathSync(execFileSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8" }).trim());
    // The ask runs in a throwaway copy of the workers' home, as every plan run does, so its sign-in is only a pipe.
    if (existsSync(wh)) { persistent = realpathSync(wh); runHome = makeRunHome(persistent); }
    const run = quotaLaunch(bin, { workersHome: runHome ? realpathSync(runHome) : null, persistent: persistent || undefined, realHome: homedir(), work, tmp, cache });
    return await new Promise<QuotaAnswer>((resolve) => {
      execFile(run.cmd, run.args, { cwd: run.cwd, timeout: ASK_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 1 << 20, env: run.env },
        (err, stdout) => {
          let text = "";
          try { text = readFileSync(run.log, "utf8"); } catch { /* no log, no account */ }
          resolve(err ? null : { out: String(stdout), log: text });
        });
    });
  } catch { return null; } finally {
    try { if (dir) rmSync(dir, { recursive: true, force: true }); } catch { /* the OS clears it */ }
    try { if (runHome) closeRunHome(runHome, persistent); } catch { /* the next run's sweep removes it */ }
  }
}

export interface AntigravityDeps { bin: () => string | null; ask: (bin: string) => Promise<QuotaAnswer> }

export function antigravityQuotaRefresh(cache: Cache, deps: AntigravityDeps = { bin: agyBin, ask: liveAsk }): RefreshJob | null {
  const prev = readAntigravityQuota(cache);
  if (prev && cache.now - prev.at < ANTIGRAVITY_QUOTA_TTL) return null;
  const bin = deps.bin();
  if (!bin) return null;
  return {
    name: "antigravity-quota",
    async run() {
      const ans = await deps.ask(bin);
      const out = ans === null ? null : typeof ans === "string" ? ans : ans.out;
      const q = out === null ? null : parseQuota(out, cache.now);
      // The account: from this call's log, else the last one seen, so a log that could not be read never blanks it.
      if (q) q.email = (typeof ans === "object" && ans ? parseEmail(ans.log) : null) ?? prev?.email ?? null;
      // A failed or unreadable answer keeps the last reading; the render marks it stale by age.
      if (!q) return;
      for (const v of [q.fiveLeft, q.weekLeft]) invariant(v === null || (v >= 0 && v <= 100), "antigravity quota percent out of range");
      invariant(Number.isFinite(q.at), "antigravity quota reading has no time");
      cache.put(ANTIGRAVITY_QUOTA_FILE, `${JSON.stringify(q)}\n`);
    },
  };
}
