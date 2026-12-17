export const FINISHED_BYTES = 20 * 1024 ** 3;
export const TOOLCHAIN_BYTES = 8 * 1024 ** 3;
export const DEPS_CACHE_BYTES = 40 * 1024 ** 3;
export const LEASE_MINUTES = 24 * 60;
/** Written by the coordinator after durable publication and any required login return. */
export const HANDED_BACK = "handed-back";

// Serialized into the box's GC command, so it names the handback marker itself. Every terminal unit counts toward the
// results budget; only one the coordinator has collected may be evicted. An interrupted or uncollected unit can still
// have the only copy of a build. Every budget is trimmed even when an earlier one stays over; the return names each
// budget that protected entries alone keep over its ceiling, and staging refuses a new run on it.
export function retainBoxFiles(remove: (path: string) => void, versions: number, results: number, leaseMinutes: number): string | null {
  const fs = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const home = process.env.HOME!, cache = join(home, "fleet-cache"), worker = join(home, "fleet/worker");
  const now = Date.now(), day = 86_400_000;
  const stat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
  for (const p of [join(home, "fleet"), worker, cache, ...["node", "npm", "deps", "deps-locks"].map(d => join(cache, d))]) {
    if (stat(p)?.isSymbolicLink()) throw new Error("Refusing linked Fleet directory " + p);
  }
  const dirs = (p: string) => stat(p)?.isDirectory() ? fs.readdirSync(p, { withFileTypes: true })
    .filter(e => e.isDirectory()).map(e => join(p, e.name)) : [];
  const bytes = (p: string) => {
    const du = Bun.spawnSync(["du", "-sk", p]);
    const n = parseInt(du.stdout.toString(), 10);
    if (du.exitCode || !Number.isFinite(n)) throw new Error("Cannot measure " + p);
    return n * 1024;
  };
  function ended(d: string) {
    // A supervisor can exit before systemd records the unit outcome.
    const names = stat(join(d, "run-caps.ts")) ? ["unit.result", "exit"] : ["unit.result", "exit", "ended"];
    return names.map(name => stat(join(d, name))).find(s => s?.isFile())?.mtimeMs;
  }
  function finished(d: string) {
    const marker = ended(d);
    if (marker === undefined || !stat(join(d, "handed-back"))?.isFile() || now - (stat(join(d, "lease"))?.mtimeMs ?? 0) < leaseMinutes * 60_000) return;
    const pid = join(d, "play.pid");
    if (stat(pid)?.isFile()) {
      const n = Number(fs.readFileSync(pid, "utf8"));
      if (Number.isSafeInteger(n) && n > 0) {
        try { process.kill(n, 0); return; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return; }
      }
    }
    return marker;
  }
  type Entry = { path: string; time: number; size: number };
  const size = (n: number) => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + " GiB" : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + " MiB" : Math.ceil(n / 1024) + " KiB";
  function trim(what: string, entries: Entry[], days: number, limit: number, eligible: (entry: Entry) => boolean) {
    let total = entries.reduce((n, e) => n + e.size, 0);
    for (const e of entries.sort((a, b) => a.time - b.time)) {
      if (total <= limit && now - e.time < days * day) break;
      if (!eligible(e)) continue;
      remove(e.path);
      total -= e.size;
    }
    return total > limit ? `${what} hold ${size(total)}, over the ${size(limit)} ceiling` : null;
  }
  const records = dirs(worker).flatMap(path => {
    const time = ended(path);
    return time === undefined ? [] : [{ path, time, size: bytes(path) }];
  });
  const over = [trim("finished runs not yet handed back (or still leased or live)", records, 7, results, e => finished(e.path) === e.time)];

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
    .map(path => ({ path, time: stat(path)!.mtimeMs, size: bytes(path) }));
  over.push(trim("Node and npm versions pinned by unfinished runs", tools, 30, versions, e => !pinned(e.path) && stat(e.path)?.mtimeMs === e.time));
  const left = over.filter(Boolean);
  return left.length ? "Fleet disk ceiling exceeded by protected entries: " + left.join("; ") : null;
}
