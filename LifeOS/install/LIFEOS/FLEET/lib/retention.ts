export const FINISHED_BYTES = 20 * 1024 ** 3;
export const TOOLCHAIN_BYTES = 8 * 1024 ** 3;
export const DEPS_CACHE_BYTES = 40 * 1024 ** 3;
export const TOOL_CACHE_BYTES = 20 * 1024 ** 3;
export const LEASE_MINUTES = 24 * 60;
/** Written by the coordinator after durable publication and any required login return. */
export const HANDED_BACK = "handed-back";

/** Serialized into the box's GC command. Other runs delete their files while this one measures, so what vanished counts as
 *  nothing; du exits 1 for it like for any other error. */
export function diskBytes(path: string): number {
  const du = Bun.spawnSync(["du", "-sk", path], { env: { ...process.env, LC_ALL: "C" } });
  const errors = du.stderr.toString().trim().split("\n").filter(Boolean), n = parseInt(du.stdout.toString(), 10);
  if (!require("node:fs").lstatSync(path, { throwIfNoEntry: false })) return 0;
  const real = errors.filter(line => !/No such file or directory$/.test(line));
  if (real.length || !Number.isFinite(n) || (du.exitCode !== 0 && !errors.length)) throw new Error("Cannot measure " + path + ": " + (real.at(-1) ?? "du gave no total"));
  return n * 1024;
}

// Serialized into the box's GC command, so it names the handback marker itself. Every terminal unit counts toward the
// results budget; only one the coordinator has collected may be evicted. An interrupted or uncollected unit can still
// have the only copy of a build. Every budget is trimmed even when an earlier one stays over; the return names each
// budget that protected entries alone keep over its ceiling, and staging refuses a new run on it.
export async function retainBoxFiles(remove: (path: string) => void, versions: number, results: number, leaseMinutes: number,
  toolLimit: number, lock: typeof import("./toolchain").withLock, bytes: typeof diskBytes, clean = false): Promise<string | null> {
  const fs = require("node:fs") as typeof import("node:fs");
  const { basename, dirname, join } = require("node:path") as typeof import("node:path");
  const home = process.env.HOME!, cache = join(home, "fleet-cache"), worker = join(home, "fleet/worker");
  const now = Date.now(), day = 86_400_000;
  const stat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
  for (const p of [join(home, "fleet"), worker, cache, ...["node", "npm", "deps", "deps-locks"].map(d => join(cache, d))]) {
    if (stat(p)?.isSymbolicLink()) throw new Error("Refusing linked Fleet directory " + p);
  }
  const dirs = (p: string) => stat(p)?.isDirectory() ? fs.readdirSync(p, { withFileTypes: true })
    .filter(e => e.isDirectory()).map(e => join(p, e.name)) : [];
  function ended(d: string) {
    // A supervisor can exit before systemd records the unit outcome.
    const names = stat(join(d, "run-caps.ts")) ? ["unit.result", "exit"] : ["unit.result", "exit", "ended"];
    return names.map(name => stat(join(d, name))).find(s => s?.isFile())?.mtimeMs;
  }
  function leasedOrLive(d: string) {
    if (now - (stat(join(d, "lease"))?.mtimeMs ?? 0) < leaseMinutes * 60_000) return true;
    const pid = join(d, "play.pid");
    if (stat(pid)?.isFile()) {
      const n = Number(fs.readFileSync(pid, "utf8"));
      if (Number.isSafeInteger(n) && n > 0) {
        try { process.kill(n, 0); return true; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return true; }
      }
    }
    return false;
  }
  function finished(d: string) {
    const marker = ended(d);
    if (marker === undefined || !stat(join(d, "handed-back"))?.isFile() || leasedOrLive(d)) return;
    return marker;
  }
  type Entry = { path: string; time: number; size: number; cacheMeta?: string };
  const size = (n: number) => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + " GiB" : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + " MiB" : Math.ceil(n / 1024) + " KiB";
  async function trim(what: string, entries: Entry[], days: number, limit: number, eligible: (entry: Entry) => boolean) {
    // Counts only what is still there: another collector may remove entries at any moment.
    const total = () => entries.reduce((n, e) => stat(e.path) ? n + e.size : n, 0);
    for (const e of entries.sort((a, b) => a.time - b.time)) {
      if (total() <= limit && now - e.time < days * day) break;
      if (!eligible(e)) continue;
      const evict = () => {
        remove(e.path);
        if (e.cacheMeta) fs.rmSync(e.cacheMeta + ".base", { force: true });
      };
      if (e.cacheMeta) await lock(e.cacheMeta + ".lock", false, evict);
      else evict();
    }
    const left = total();
    return left > limit ? `${what} hold ${size(left)}, over the ${size(limit)} ceiling` : null;
  }
  function isPrime(path: string) {
    if (!/^prime-[a-f0-9-]{36}$/.test(basename(path))) return false;
    if (stat(join(path, "prime"))?.isFile()) return true;
    // Detached primes staged before the marker was added identify themselves in the spec.
    const spec = join(path, "spec.json");
    if (!stat(spec)?.isFile()) return false;
    try { return JSON.parse(fs.readFileSync(spec, "utf8")).prime === true; }
    catch { return false; }
  }
  /** A checks run hands nothing back, so one its coordinator lost would never count as collected. */
  function isChecks(path: string) {
    if (!/^checks-[a-f0-9-]{36}$/.test(basename(path))) return false;
    try { return JSON.parse(fs.readFileSync(join(path, "spec.json"), "utf8")).checksOnly === true; }
    catch { return false; }
  }
  const records = dirs(worker).flatMap(path => {
    const time = ended(path);
    if (clean && isChecks(path) && !leasedOrLive(path)) { remove(path); return []; }
    // A prime has no patch to hand back. Leave its output in place for a delayed follower until explicit clean.
    if (isPrime(path)) {
      if (time === undefined) {
        if (!leasedOrLive(path)) remove(path);
      } else if (clean) remove(path);
      else {
        for (const name of ["work", "home", "tmp", "toolchain-path.sh", "toolchain-pins"]) remove(join(path, name));
      }
      return [];
    }
    return time === undefined ? [] : [{ path, time, size: bytes(path) }];
  });
  const over = [await trim("finished runs not yet handed back (or still leased or live)", records, 7, results, e => finished(e.path) === e.time)];

  function pinned(path: string) {
    const bin = join(path, "bin");
    return dirs(worker).some(d => {
      if (finished(d) !== undefined) return false;
      for (const name of ["toolchain-path.sh", "toolchain-pins"]) {
        const file = join(d, name);
        if (!stat(file)?.isFile()) continue;
        const line = fs.readFileSync(file, "utf8").trim();
        const paths = name === "toolchain-pins" ? line : /^export PATH='(.*)':"\$PATH"$/.exec(line)?.[1];
        if (paths?.split(":").includes(bin)) return true;
      }
      return false;
    });
  }
  const versionsAndInstalls = ["node", "npm"].flatMap(tool => dirs(join(cache, tool)));
  // Fleet stops a toolchain install at 20 minutes. A killed installer can miss its exit trap.
  for (const path of versionsAndInstalls) {
    if (/\/\.install-[\w.-]+$/.test(path) && now - (stat(path)?.mtimeMs ?? now) > 60 * 60_000) remove(path);
  }
  const tools = versionsAndInstalls
    .filter(p => /\/\d+\.\d+\.\d+$/.test(p))
    .flatMap(path => { const time = stat(path)?.mtimeMs; return time === undefined ? [] : [{ path, time, size: bytes(path) }]; });
  over.push(await trim("Node and npm versions pinned by unfinished runs", tools, 30, versions, e => !pinned(e.path) && stat(e.path)?.mtimeMs === e.time));
  // Serialize collectors. Only the per-cache lock conflicts with a running check.
  await lock(join(cache, "tools.lock"), false, async () => {
    const entries = dirs(cache).filter(p => /\/[a-f0-9]{16}$/.test(p)).flatMap(dirs)
      .filter(p => /\/[A-Za-z0-9][\w.-]{0,63}$/.test(p))
      .map(path => ({ path, time: stat(path)!.mtimeMs, size: bytes(path), cacheMeta: join(dirname(path), "." + basename(path)) }));
    // A cache a live check holds can't be evicted; fleet check reports the overage, so it must not refuse staging.
    await trim("tool caches", entries, Infinity, toolLimit, () => true);
  });
  const left = over.filter(Boolean);
  return left.length ? "Fleet disk ceiling exceeded by protected entries: " + left.join("; ") : null;
}
