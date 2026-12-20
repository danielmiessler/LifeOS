/**
 * @version 1.0.1.0
 * AgyCatalog — which Gemini models the Antigravity plan serves, read from the plan itself (`agy models`) and kept for a
 * day, so no tool sends a model to the plan that the plan does not serve, and a model the plan gains or drops is picked up
 * with no code change (Harness model usage ISA ISC-1, ISC-2).
 *
 * Before this, AgyCall carried a table written on 2026-11-23. Google later made Gemini 4 Argon and Gemini 3.8 Flash
 * Enterprise-only (antigravity.google/docs/models, read 2026-12-09), so every plan call on those families failed in three
 * to five seconds and then ran on the API key: 527 of 527 on 2026-12-03 (a private work record).
 *
 * The ask runs the way the status line's plan row asks for its quota: in a throwaway copy of the workers' home, under the
 * read-only worker Seatbelt, in an empty folder, with the sign-in on a one-shot pipe, in its own process group with no
 * stdin, killed as a group at its time limit, on an abort, or when this process exits. It spends no model turn.
 *
 * One ask at a time per machine: a lock file taken with O_EXCL, and one promise per process. A failed ask is remembered for
 * ten minutes, so an outage or a signed-out home costs one ask, not one per call. While the catalog is unknown, callers
 * guess as they did before, but only for the Gemini chat families the plan has ever served; an image or embedding model
 * never starts agy (Neon audit of a051931fd8, 2026-12-09).
 *
 * Loads no secret (Router R366): nothing here imports LoadSecrets or a module that does. No top-level await: the Workflows
 * cloud bundle reaches this module (e7fc3a8883).
 */
import { spawn } from "node:child_process";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agyBin, agyHome, closeRunHome, makeRunHome, signedInLaunch, signInFile } from "./AgyHome";
import { agyEnv, agyProfile, darwinUserCacheDir } from "./AgySandbox";
import { cacheDir } from "./CacheDir";
import { invariant } from "../Invariant";

export type PlanLevel = "low" | "medium" | "high" | "xhigh" | "max";
export const PLAN_LEVELS: readonly PlanLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** What the plan served when it was last asked. `ids` are agy's model ids (gemini-4-neon-high, gemini-pro-orchestrator). */
export interface PlanCatalog { at: number; ids: string[] }

/** How long one reading stands before the plan is asked again. */
export const CATALOG_TTL_MS = 24 * 60 * 60_000;
/** How long a failed ask is remembered, so an outage is not asked about on every call. */
export const FAIL_TTL_MS = 10 * 60_000;
/** A lock older than this was left by a process that died mid-ask. */
const LOCK_STALE_MS = 2 * 60_000;
const ASK_TIMEOUT_MS = 30_000;
const CATALOG_FILE = "plan-models.json", FAIL_FILE = "plan-models.failed", LOCK_FILE = "plan-models.lock";
/** A clock stepped back by less than this still reads a fresh reading as fresh. */
const CLOCK_SLACK_MS = 5 * 60_000;

const ID = /^[a-z0-9][a-z0-9._-]*$/;
/** A reading that names no Gemini model is a banner or an error, never a catalog. */
const looksLikeCatalog = (ids: readonly string[]): boolean => ids.some((id) => id.startsWith("gemini-"));

/** The ids in `agy models` output: one `<id>\t<label>` line each, after a "Fetching…" line. Pure. */
export function parseCatalog(stdout: string): string[] {
  const ids = new Set<string>();
  for (const line of stdout.split("\n")) {
    const id = line.split("\t")[0]!.trim();
    if (line.includes("\t") && ID.test(id) && id !== "model" && id !== "id") ids.add(id);
  }
  return looksLikeCatalog([...ids]) ? [...ids] : [];
}

/** The API model's family name without the API's own suffixes (models/gemini-4-argon-preview → gemini-4-argon). Pure. */
export const familyOf = (apiModel: string): string => apiModel.replace(/^models\//, "").replace(/-(preview|latest|exp)(-[\w.-]*)?$/, "");

/** The levels the plan serves a family at, lowest first; [] when it serves none. Pure. */
export function servedLevels(family: string, ids: readonly string[]): PlanLevel[] {
  const out = new Set<PlanLevel>();
  for (const id of ids) {
    const m = id.startsWith(`${family}-`) ? id.slice(family.length + 1) : null;
    if (m && (PLAN_LEVELS as string[]).includes(m)) out.add(m as PlanLevel);
  }
  return PLAN_LEVELS.filter((l) => out.has(l));
}

/** Levels to try for a request, nearest first: the level asked, then the next one up, then down (medium → high → low), so a
 *  missing level is never silently answered at the lowest one; xhigh and max step down first. Pure. */
export function nearestLevels(want: PlanLevel): PlanLevel[] {
  invariant((PLAN_LEVELS as string[]).includes(want), `not a plan level: ${String(want)}`);
  switch (want) {
    case "low": return ["low", "medium", "high", "xhigh", "max"];
    case "medium": return ["medium", "high", "low", "xhigh", "max"];
    case "high": return ["high", "medium", "xhigh", "low", "max"];
    case "xhigh": return ["xhigh", "high", "max", "medium", "low"];
    case "max": return ["max", "xhigh", "high", "medium", "low"];
  }
}

/** The families the plan has served, the only ones worth guessing at while the catalog is unknown. */
const GUESSABLE = /^gemini-\d+(?:\.\d+)?-(neon|carbon|argon|hydrogen|flash|pro)$/;

/**
 * The plan's model id for an API model at a level, and the level it actually runs at. With a catalog: an exact id the plan
 * lists, else the nearest level the plan serves for that family, else null. With no catalog (the ask failed): the asked
 * level for a Gemini chat family the plan has served (xhigh and max lowered to high on a family Google documents without
 * them), and null for anything else, an image model included. Pure.
 */
export function planModelFor(apiModel: string, level: PlanLevel, ids: readonly string[] | null): { id: string; level: PlanLevel } | null {
  const family = familyOf(apiModel);
  if (ids?.includes(family)) return { id: family, level };
  if (!ids) {
    if (!GUESSABLE.test(family)) return null;
    const lvl: PlanLevel = (level === "xhigh" || level === "max") && !/^gemini-4-(neon|hydrogen)$/.test(family) ? "high" : level;
    return { id: `${family}-${lvl}`, level: lvl };
  }
  const have = servedLevels(family, ids);
  const pick = nearestLevels(level).find((l) => have.includes(l));
  return pick ? { id: `${family}-${pick}`, level: pick } : null;
}

/** Why the plan will not serve this model, or null when it does or the catalog is unknown. Pure. */
export function notServed(apiModel: string, catalog: PlanCatalog | null): string | null {
  if (!catalog) return GUESSABLE.test(familyOf(apiModel)) ? null : `the plan has never served ${familyOf(apiModel)}`;
  if (planModelFor(apiModel, "high", catalog.ids)) return null;
  return `the plan does not serve ${familyOf(apiModel)} (agy models, ${new Date(catalog.at).toISOString().slice(0, 10)})`;
}

/** The reading on disk, or null when there is none, it does not parse, it names no Gemini model, or it is stale. */
export function readCatalog(dir: string, now = Date.now()): PlanCatalog | null {
  try {
    const c = JSON.parse(readFileSync(join(dir, CATALOG_FILE), "utf8")) as Partial<PlanCatalog>;
    if (typeof c.at !== "number" || !Array.isArray(c.ids) || !c.ids.every((x) => typeof x === "string" && ID.test(x)) || !looksLikeCatalog(c.ids)) return null;
    const age = now - c.at;
    return age < CATALOG_TTL_MS && age > -CLOCK_SLACK_MS ? { at: c.at, ids: c.ids } : null;
  } catch { return null; }
}

/** Writes a file by rename from a fresh exclusive temp name, so a reader never sees half a file and nothing is followed. */
function writeAtomic(dir: string, name: string, text: string): void {
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { writeSync(fd, text); } finally { closeSync(fd); }
  try { renameSync(tmp, join(dir, name)); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

export function writeCatalog(dir: string, c: PlanCatalog): void {
  invariant(Number.isFinite(c.at) && c.ids.length > 0 && c.ids.every((x) => ID.test(x)) && looksLikeCatalog(c.ids), "a plan catalog holds a time and at least one Gemini model id");
  writeAtomic(dir, CATALOG_FILE, `${JSON.stringify(c)}\n`);
}

/** Whether a failed ask is recent enough that the plan is not asked again yet. */
function recentlyFailed(dir: string, now: number): boolean {
  try { const at = Number(readFileSync(join(dir, FAIL_FILE), "utf8")); return Number.isFinite(at) && now - at < FAIL_TTL_MS && now - at > -CLOCK_SLACK_MS; } catch { return false; }
}

/** The machine-wide ask lock, or null when another process holds a fresh one. A stale lock is taken over. */
function takeLock(dir: string, now: number): (() => void) | null {
  const path = join(dir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      closeSync(fd);
      return () => { try { unlinkSync(path); } catch { /* gone */ } };
    } catch {
      try { if (now - statSync(path).mtimeMs < LOCK_STALE_MS) return null; unlinkSync(path); } catch { return null; }
    }
  }
  return null;
}

/** One live `agy models` in the workers' home, under the read-only worker Seatbelt; its stdout, or null. */
async function askPlan(bin: string, signal?: AbortSignal): Promise<string | null> {
  let persistent: string;
  // A home never created (never signed in here) is signed out too; realpath would throw and crash the caller's fallback.
  try { persistent = realpathSync(agyHome()); if (!statSync(signInFile(persistent)).isFile()) return null; } catch { return null; } // signed out: nothing to ask with
  let dir = "", runHome = "";
  try {
    dir = mkdtempSync(join(realpathSync(tmpdir()), "agy-models-"));
    const work = join(dir, "work"), tmp = join(dir, "tmp");
    mkdirSync(work); mkdirSync(tmp);
    runHome = realpathSync(makeRunHome(persistent));
    const sb = ["-D", `TARGET_DIR=${work}`, "-D", `TMP_DIR=${tmp}`, "-D", `HOME_DIR=${runHome}`, "-D", `CACHE_DIR=${darwinUserCacheDir()}`];
    for (let k = 0; k < 5; k++) sb.push("-D", `INCLUDE_DIR_${k}=/dev/null`);
    const launch = signedInLaunch(persistent, "/usr/bin/sandbox-exec", [...sb, "-p", agyProfile(homedir(), runHome, true, true), bin, "models"]);
    return await new Promise<string | null>((resolve) => {
      const child = spawn(launch.cmd, launch.args, { cwd: work, env: agyEnv(runHome, tmp), detached: true, stdio: ["ignore", "pipe", "ignore"] });
      const out: Buffer[] = [];
      let done = false;
      const killGroup = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } };
      const finish = (v: string | null) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort); process.removeListener("exit", killGroup); resolve(v); };
      const onAbort = () => { killGroup(); finish(null); };
      const timer = setTimeout(() => { killGroup(); finish(null); }, ASK_TIMEOUT_MS);
      process.once("exit", killGroup);
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout!.on("data", (b: Buffer) => { out.push(b); });
      child.once("error", () => finish(null));
      child.once("close", (code: number | null) => finish(code === 0 ? Buffer.concat(out).toString("utf8") : null));
    });
  } catch { return null; } finally {
    if (runHome) { try { closeRunHome(runHome, persistent); } catch { /* the next run's sweep removes it */ } }
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* the OS clears it */ } }
  }
}

export interface CatalogDeps { dir: () => string; bin: () => string | null; ask: (bin: string, signal?: AbortSignal) => Promise<string | null>; now: () => number; env: Record<string, string | undefined> }
const live: CatalogDeps = { dir: () => cacheDir("lifeos-agy-catalog"), bin: agyBin, ask: askPlan, now: Date.now, env: process.env };

/** The ask this process has in flight, shared by every caller that arrives while it runs. */
let inFlight: Promise<PlanCatalog | null> | null = null;

/**
 * What the plan serves: the day-old reading when there is one, else one fresh ask that is saved, else null. Never under
 * bun test or LIFEOS_AGY_OFF=1, where nothing may start agy, never while a failed ask is under ten minutes old or another
 * process is asking, and never throws.
 */
export function planCatalog(deps: Partial<CatalogDeps> = {}, signal?: AbortSignal): Promise<PlanCatalog | null> {
  const d = { ...live, ...deps };
  if (d.env.LIFEOS_AGY_OFF === "1" || (d.env.NODE_ENV === "test" && !deps.ask)) return Promise.resolve(null);
  let dir: string;
  try { dir = d.dir(); } catch { return Promise.resolve(null); }
  const cached = readCatalog(dir, d.now());
  if (cached) return Promise.resolve(cached);
  if (deps.ask === undefined && inFlight) return inFlight;
  const run = (async (): Promise<PlanCatalog | null> => {
    const started = d.now();
    if (recentlyFailed(dir, started)) return null;
    const bin = d.bin();
    if (!bin) return null;
    const unlock = takeLock(dir, started);
    if (!unlock) return null; // another process is asking; this call guesses as before
    try {
      const again = readCatalog(dir, d.now()); // it may have finished while this one waited for the lock
      if (again) return again;
      const out = await d.ask(bin, signal);
      if (signal?.aborted) return null;
      const ids = out ? parseCatalog(out) : [];
      if (!ids.length) { try { writeAtomic(dir, FAIL_FILE, String(started)); } catch { /* asked again next call */ } return null; }
      const c = { at: started, ids };
      try { writeCatalog(dir, c); } catch { /* a reading not saved is asked for again next time */ }
      return c;
    } finally { unlock(); }
  })();
  if (deps.ask !== undefined) return run;
  inFlight = run;
  void run.finally(() => { if (inFlight === run) inFlight = null; });
  return run;
}

if (import.meta.main) {
  void planCatalog().then((c) => {
    process.stdout.write(`${JSON.stringify(c ?? { at: null, ids: [], reason: "the plan could not be asked" })}\n`);
    process.exit(c ? 0 : 1);
  });
}
