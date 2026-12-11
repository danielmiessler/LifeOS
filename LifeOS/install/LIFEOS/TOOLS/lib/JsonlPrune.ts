/**
 * JsonlPrune — the race-safe pieces that retire old rows from an append-only JSONL log.
 *
 * Appenders open the file by path for every row, so a rewrite that reads, transforms and
 * overwrites would drop whatever landed in between. Everything here either backs off when the
 * file changed under it (safeRewrite) or moves the file aside first (pruneWindow).
 *
 * These lived inside the Bunker harness, which a public install does not ship, so
 * ObservabilityPrune could not run there and tool-activity.jsonl grew without limit. They use only
 * node:fs, zlib and Invariant, so they ship with the tools. Bunker's ledger.ts imports and
 * re-exports them unchanged.
 *
 * public issue #2320, @gjaworski86
 */
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { invariant } from "../Invariant";

export type RewriteOutcome = "written" | "changed" | "unchanged";

export function fingerprint(path: string): string | null {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  return `${st.size}:${st.mtimeMs}`;
}

export const joinLines = (lines: Iterable<string>) => { const out = [...lines]; return out.length ? out.join("\n") + "\n" : ""; };

// Rewrites are read → transform → write temp → replace only if the file is
// unchanged since the read. Appenders open by path for every row, so a row
// appended mid-rewrite makes the rewrite back off instead of being dropped.
export function safeRewrite(path: string, transform: (text: string) => string | null, opts: { afterRead?: () => void; mode?: number } = {}): RewriteOutcome {
  const before = fingerprint(path);
  const text = before === null ? "" : readFileSync(path, "utf8");
  const mode = (opts.mode ?? 0o600) & (before === null ? 0o600 : statSync(path).mode);
  opts.afterRead?.();
  const next = transform(text);
  if (next === null || (next === text && before !== null)) return "unchanged";
  const tmp = `${path}.rewrite-${randomUUID()}`;
  writeFileSync(tmp, next, { flag: "wx", mode });
  invariant(statSync(tmp).size === Buffer.byteLength(next), `short temp write: ${tmp}`);
  if (fingerprint(path) !== before) { unlinkSync(tmp); return "changed"; }
  renameSync(tmp, path);
  return "written";
}

/** A row's own top-level `ts` (or `timestamp`) in ms, or NaN; a nested timestamp never counts, and an unparseable row is kept. */
export function rowTime(line: string): number {
  try {
    const row = JSON.parse(line);
    const v = row?.ts ?? row?.timestamp;
    return typeof v === "string" ? Date.parse(v) : NaN;
  } catch {
    return NaN;
  }
}

/**
 * Moves rows older than `cutoff` from any timestamped JSONL log into a gzipped
 * archive, safely under concurrent appenders. Rows without a parseable ts or
 * timestamp are kept.
 */
export function pruneWindow(path: string, opts: { cutoff: number; apply: boolean; archiveDir: string; afterAside?: () => void }): { archivedRows: number; archivedBytes: number; outcome: RewriteOutcome } {
  const cutoff = opts.cutoff;
  let old: string[] = [];
  let outcome: RewriteOutcome = "unchanged";
  const split = (text: string): string | null => {
    const keep: string[] = [];
    old = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const t = rowTime(line);
      (Number.isFinite(t) && t < cutoff ? old : keep).push(line);
    }
    return old.length ? joinLines(keep) : null;
  };
  const ledgerPath = path;
  if (!existsSync(ledgerPath)) return { archivedRows: 0, archivedBytes: 0, outcome };
  if (!opts.apply) {
    split(readFileSync(ledgerPath, "utf8"));
  } else if (split(readFileSync(ledgerPath, "utf8")) !== null) {
    // The main ledger takes a row about every second and is hundreds of MB, so a
    // read-then-replace would always back off. Move it aside instead (rename is
    // atomic; appenders open by path, so new rows start a fresh file), let any
    // append already holding the old inode finish, then put the kept rows back.
    mkdirSync(opts.archiveDir, { recursive: true, mode: 0o700 });
    const archiveStat = lstatSync(opts.archiveDir);
    invariant(archiveStat.isDirectory(), "the archive path must be a directory");
    chmodSync(opts.archiveDir, archiveStat.mode & 0o700);
    const mode = statSync(ledgerPath).mode & 0o600;
    const stamp = new Date(cutoff).toISOString().slice(0, 10);
    const archive = join(opts.archiveDir, `${basename(ledgerPath, ".jsonl")}.before-${stamp}.${Date.now()}-${randomUUID()}.jsonl.gz`);
    const aside = `${ledgerPath}.pruning-${process.pid}-${Date.now()}`;
    renameSync(ledgerPath, aside);
    opts.afterAside?.();
    Bun.sleepSync(250);
    const keepText = split(readFileSync(aside, "utf8")) ?? "";
    writeFileSync(archive, gzipSync(joinLines(old)), { flag: "wx", mode });
    invariant(statSync(archive).size > 0, `empty archive written: ${archive}`);
    let put: RewriteOutcome = "changed";
    for (let tries = 0; tries < 5 && put === "changed"; tries++) {
      put = safeRewrite(ledgerPath, (fresh) => keepText + fresh, { mode });
    }
    // Still racing after five tries: append instead. Row order in these logs is
    // history only; Bunker close reads the revision files.
    if (put === "changed") appendFileSync(ledgerPath, keepText, { mode });
    unlinkSync(aside);
    outcome = "written";
  }
  return { archivedRows: old.length, archivedBytes: old.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0), outcome };
}
