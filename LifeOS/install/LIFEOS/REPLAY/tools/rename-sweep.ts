#!/usr/bin/env bun
/**
 * rename-sweep.ts — the STATVS → Replay rename (Replay ISA F20).
 *
 *   bun rename-sweep.ts --plan                 files and line counts that would change, path renames
 *   bun rename-sweep.ts --apply                rename paths (git mv) and rewrite contents in both trees
 *   bun rename-sweep.ts --check                exit 1 when any live surface still names STATVS (ISC-303)
 *   bun rename-sweep.ts --check-history --base <sha> --user-base <sha>
 *                                              exit 1 when the diff since the bases removed a history line (ISC-312)
 *
 * Kept as written (never rewritten):
 *   - the history set: ledgers, changelogs, records (*.jsonl), Errata, Upgrades, Knowledge, Memento, Conduit,
 *     finished work ISAs, rendered ISA pages, dated bullets, ISA Status and Decisions sections, principal quotes;
 *   - slice-3 storage names (ISC-311): STATVS_* env vars, MEMORY/STATVS, USER/STATVS, CUSTOMIZATIONS/STATVS,
 *     lifeos-statvs Workers, the D1 binding, statvs-backup/-state/-views, stream and writer ids in code literals,
 *     work-folder slugs.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import { getClaudeDir } from "../../TOOLS/Paths.ts";

const CLAUDE = getClaudeDir();
const USER = join(homedir(), ".config", "LIFEOS", "USER");

type Tree = { root: string; name: "claude" | "user" };
const TREES: Tree[] = [{ root: CLAUDE, name: "claude" }, { root: USER, name: "user" }];

function git(root: string, args: string[]): string {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${root}: ${r.stderr}`);
  return r.stdout;
}

const CLAUDE_SKIP = [
  /^LIFEOS\/(MEMORY|USER)(\/|$)/, /CHANGELOG/i, /\.html$/, /^Plugins\//, /node_modules\//, /\.lock(b)?$/, /\.jsonl$/,
  /^LIFEOS\/(STATVS|REPLAY)\/tools\/rename-sweep\.ts$/, /\.(png|jpe?g|webp|gif|mp4|mp3|wav|age|pdf|ico)$/i,
  /^projects\//, /\/fixtures\/(?!.*\.ts$)/, /pronounce-f7\.test\.ts$/, /ElevenTTS\.test\.ts$/, /PronounceCore\.ts$/, /^history\//, /^file-history\//, /^LIFEOS\/ALGORITHM\/v(?!8\.45\.0)[\d.]+\.md$/,
];
const USER_SKIP = [
  /^MEMORY\//, /^ERRATA\//, /^CONDUIT\//, /\.jsonl$/, /^STATVS\//, /^CUSTOMIZATIONS\/STATVS\//, /^SECURITY\/ACHILLES\//,
  /^SECURITY\/NeedleSweepAdjudications\.json$/, /^REVIEW\/watches\.json$/, /^PULSE\/Bunker\/monitor-state\.json$/, /PRONUNCIATIONS\.json$/,
  /CHANGELOG/i, /\.html$/, /^Workflows\/migration\/backups\//, /^\.gitignore$/, /\/Suites\/Fixtures\//,
  /\.(png|jpe?g|webp|gif|mp4|mp3|wav|age|pdf|ico)$/i,
];

/** Live work ISAs (phase not complete) are rewritten; finished ones are history. */
function liveWorkIsa(path: string, abs: string): boolean {
  if (!/^MEMORY\/WORK\/[^/]+\/ISA\.md$/.test(path)) return false;
  const m = readFileSync(abs, "utf8").match(/^phase:\s*(\S+)/m);
  return !!m && m[1] !== "complete";
}

/** Files another session has uncommitted changes in are left alone and listed; this run edits only clean files and its own. */
const OWN = new Set(["LIFEOS/STATVS/ISA.md", "LIFEOS/REPLAY/ISA.md"]); // maintainer-tree ISAs, not in the public release; absent paths match nothing
export const PEER_DIRTY: string[] = [];
function dirty(tree: Tree): Set<string> {
  const out = new Set<string>();
  for (const l of git(tree.root, ["status", "--porcelain", "-z"]).split("\0")) if (l.length > 3) out.add(l.slice(3));
  return out;
}

function liveFiles(tree: Tree): string[] {
  const busy = dirty(tree);
  const all = git(tree.root, ["ls-files", "-z"]).split("\0").filter(Boolean).filter((p) => {
    if (!busy.has(p) || OWN.has(p)) return true;
    const abs = join(tree.root, p);
    if (existsSync(abs) && !(tree.name === "claude" ? CLAUDE_SKIP : USER_SKIP).some((r) => r.test(p)) && /statvs/i.test(readFileSync(abs, "utf8"))) PEER_DIRTY.push(`${tree.name}:${p}`);
    return false;
  });
  const skip = tree.name === "claude" ? CLAUDE_SKIP : USER_SKIP;
  return all.filter((p) => {
    const abs = join(tree.root, p);
    if (!existsSync(abs)) return false;
    if (tree.name === "user" && liveWorkIsa(p, abs)) return true;
    return !skip.some((r) => r.test(p));
  });
}

const CODE = /\.(ts|tsx|js|mjs|cjs|jsonc?|sql|sh|toml)$/;

/** Tokens that keep their spelling: replaced by placeholders before the rewrite, restored after. */
const PROTECT: RegExp[] = [
  /STATVS_[A-Z0-9_]+/g, /STATVS_\*/g,
  /\b(?:MEMORY|USER|CUSTOMIZATIONS)\/STATVS\b/g,
  /["'](?:MEMORY|USER|CUSTOMIZATIONS)["'],\s*["']STATVS["']/g,
  /\blifeos-statvs[\w-]*/g, /lifeos\/statvs\b/g, /\bstatvs-(?:backup|state|views)\b/g,
  /\benv\.STATVS\b/g, /\bSTATVS\??:\s*(?:D1Database|bindings)/g, /\["STATVS", "STATVS_READERS"\]/g,
  /\b\d{8}(?:-\d{6})?[_-]statvs[\w-]*/g,
  /"STATVS" → "status"/g,
  // record identifiers held in code outside a leading quote: the stream key, marker and source regexes, writer and anomaly ids, the D1 env key
  /^\s*statvs:(?=\s*\{)/g, /\/\^statvs:/g, /\bSTATVS:(?=\s*\{\s*prepare)/g, /work-events\.statvs-[\w-]+/g, /tool:statvs[\w-]*/g, /stream statvs holds/g, /`statvs:\$\{/g,
  /`statvs`/g, /`statvs:[\w-]+`/g, /`statvs-(?:intake|compare|restore)`/g,
];
const PROTECT_CODE: RegExp[] = [
  /(?<=["'`])statvs(?! [a-z])[\w:.-]*/g, // stream and writer ids, temp-dir prefixes, test hosts (prose like "statvs event failed" is renamed)
  /(?<!(?:LIFEOS|lifeos|lifeosDir|LIFEOS_DIR)"?,\s*)"STATVS"/g, // a bare "STATVS" segment not under LIFEOS (storage dirs, the D1 binding)
];

const QUOTE_LINE = /({{PRINCIPAL_NAME}}|principal)[^.\n]{0,24}20\d\d-\d\d-\d\d/;
const DATED_BULLET = /^\s*(?:[-*]|\d+\.)\s*(?:\*\*)?20\d\d-\d\d-\d\d/;
/** A line that says the system was renamed keeps the old name on purpose. */
const RENAME_NOTE = /STATVS[^\n]{0,80}2026-11-02|2026-11-02[^\n]{0,80}STATVS|renamed (?:from )?STATVS|still named STATVS|named STATVS/i;
const SELF_ISA_LINE = /ISC-30[3-9]\b|ISC-31[0-2]\b|^### F20 ·/;

function rewriteWord(s: string): string {
  return s
    .replace(/((?:LIFEOS|lifeos|lifeosDir|LIFEOS_DIR)"?,\s*)"STATVS"/g, '$1"REPLAY"')
    .replace(/STATVS(?=\/)|(?<=\/)STATVS\b/g, "REPLAY")
    .replace(/Statvs/g, "Replay")
    .replace(/\bSTATVS\b/g, "Replay")
    .replace(/STATVS/g, "Replay")
    .replace(/statvs/g, "replay");
}

function tidyProse(s: string): string {
  return s
    .replace(/\s*\((?:Roman spelling, )?said[ ]+["“]?status["”]?\)/g, "")
    .replace(/Replay, said ["“]?status["”]?,/g, "Replay,")
    .replace(/\(said ["“]status["”]\)\s*/g, "")
    .replace(/\(said ["“]status["”]; /g, "(");
}

function rewriteLine(line: string, code: boolean): string {
  if (!/statvs/i.test(line) || RENAME_NOTE.test(line)) return line;
  const held: string[] = [];
  const hold = (m: string) => { held.push(m); return `\u0000${held.length - 1}\u0000`; };
  let s = line;
  if (QUOTE_LINE.test(s)) s = s.replace(/"[^"\n]*"|“[^”\n]*”/g, (m) => (/statvs/i.test(m) ? hold(m) : m));
  for (const r of PROTECT) s = s.replace(r, hold);
  if (code) for (const r of PROTECT_CODE) s = s.replace(r, hold);
  s = rewriteWord(s);
  if (!code || /^\s*(\/\/|\*|\/\*)/.test(s)) s = tidyProse(s);
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => held[Number(i)]);
}

export function rewriteFile(path: string, text: string): string {
  const code = CODE.test(path);
  const isa = /(^|\/)ISA\.md$/.test(path);
  const md = /\.md$/.test(path);
  let section = "";
  let inFrontmatter = false;
  return text.split("\n").map((line, i) => {
    if (md && i === 0 && line === "---") { inFrontmatter = true; return line; }
    if (inFrontmatter) { if (line === "---") inFrontmatter = false; else if (/^principal_stated_goal/.test(line)) return line; }
    if (md) {
      const h = line.match(/^## (.+)/);
      if (h) section = h[1].trim();
      if (/^(Decisions|Log|Changelog|History)\b/.test(section)) return line;
      if (isa && /^Status\b/.test(section)) return line;
      if (DATED_BULLET.test(line)) return line;
      if (isa && SELF_ISA_LINE.test(line)) return line;
    }
    return rewriteLine(line, code);
  }).join("\n");
}

function renamedPath(p: string): string {
  if (/(^|\/)(USER|MEMORY|CUSTOMIZATIONS)\/STATVS(\/|$)/.test(p)) return p; // storage dirs and their templates move in slice 3
  return p.split("/").map((seg) => (seg === "STATVS" ? "REPLAY" : /statvs/i.test(seg) && !/^\d{8}/.test(seg) ? rewriteWord(seg) : seg)).join("/");
}

type Plan = { tree: Tree; path: string; changed: number; to?: string };

function plan(): Plan[] {
  const out: Plan[] = [];
  for (const tree of TREES) {
    for (const p of liveFiles(tree)) {
      const abs = join(tree.root, p);
      let text: string;
      try { text = readFileSync(abs, "utf8"); } catch { continue; }
      if (text.includes("\u0000")) continue;
      const next = rewriteFile(p, text);
      const a = text.split("\n"), b = next.split("\n");
      const changed = a.filter((l, i) => l !== b[i]).length;
      const to = renamedPath(p);
      if (changed || to !== p) out.push({ tree, path: p, changed, to: to !== p ? to : undefined });
    }
  }
  return out;
}

function apply(): void {
  const items = plan();
  // Contents first, at the old paths, then the renames (directories before the files inside them move with them).
  for (const it of items) {
    if (!it.changed) continue;
    const abs = join(it.tree.root, it.path);
    const next = rewriteFile(it.path, readFileSync(abs, "utf8"));
    invariant(abs.startsWith(it.tree.root + "/"), `rename-sweep writes only inside its tree: ${abs}`);
    invariant(!next.includes("\u0000"), `rename-sweep left a placeholder in ${it.path}`);
    writeFileSync(abs, next);
  }
  for (const tree of TREES) {
    const moves = items.filter((i) => i.tree === tree && i.to).map((i) => [i.path, i.to!] as const);
    const dirMoves = new Map<string, string>();
    for (const [from, to] of moves) {
      const fs = from.split("/"), ts = to.split("/");
      for (let k = 0; k < fs.length - 1; k++) if (fs[k] !== ts[k]) { dirMoves.set(fs.slice(0, k + 1).join("/"), ts.slice(0, k + 1).join("/")); break; }
    }
    for (const [from, to] of dirMoves) if (existsSync(join(tree.root, from))) git(tree.root, ["mv", from, to]);
    for (const [from, to] of moves) {
      let cur = from;
      for (const [d, nd] of dirMoves) if (cur.startsWith(d + "/")) cur = nd + cur.slice(d.length);
      const fromBase = cur.split("/").pop()!, toBase = to.split("/").pop()!;
      if (fromBase !== toBase) git(tree.root, ["mv", cur, cur.slice(0, cur.length - fromBase.length) + toBase]);
    }
  }
}

/** A principal quote naming STATVS on a removed line that no longer appears anywhere in the file was rewritten. */
function quoteLost(root: string, file: string, line: string): boolean {
  const quotes = (line.match(/"[^"\n]*"|“[^”\n]*”/g) ?? []).filter((q) => /statvs/i.test(q) && q.length > 8);
  if (!quotes.length) return false;
  let now = "";
  try { now = readFileSync(join(root, renamedPath(file)), "utf8"); } catch { try { now = readFileSync(join(root, file), "utf8"); } catch { return true; } }
  return quotes.some((q) => !now.includes(q));
}

function checkHistory(base: string, userBase: string): number {
  let bad = 0;
  for (const tree of TREES) {
    const sha = tree.name === "claude" ? base : userBase;
    const diff = git(tree.root, ["diff", "-U0", "-M", sha, "--"]);
    let file = "";
    for (const l of diff.split("\n")) {
      if (l.startsWith("--- a/")) file = l.slice(6);
      if (!l.startsWith("-") || l.startsWith("---")) continue;
      const line = l.slice(1);
      if (!/statvs/i.test(line)) continue;
      if (tree.name === "user" && /^MEMORY\/STATE\//.test(file)) continue; // views rebuilt by their folds, not edited by the rename
      const history = DATED_BULLET.test(line) || /^\s*-\s*acceptance/.test(line) || /^principal_stated_goal/.test(line)
        || (QUOTE_LINE.test(line) && quoteLost(tree.root, file, line))
        || (tree.name === "user" && /^(ERRATA|CONDUIT|MEMORY\/(LEDGER|UPGRADES|KNOWLEDGE|MEMENTO|SYSTEMUPDATES))\//.test(file))
        || /\.jsonl$/.test(file);
      if (history) { bad++; console.log(`${tree.name}:${file}: history line removed: ${line.slice(0, 160)}`); }
    }
  }
  return bad;
}

const args = process.argv.slice(2);
if (!import.meta.main) { /* imported for rewriteFile: no CLI */ }
else if (args.includes("--apply")) { apply(); console.log("applied"); if (PEER_DIRTY.length) console.log(`left for their owners: ${PEER_DIRTY.join(", ")}`); }
else if (args.includes("--check-history")) {
  const base = args[args.indexOf("--base") + 1], userBase = args[args.indexOf("--user-base") + 1];
  if (!base || !userBase) { console.error("--check-history needs --base <sha> --user-base <sha>"); process.exit(2); }
  const bad = checkHistory(base, userBase);
  console.log(bad ? `${bad} history line(s) changed` : "no history line changed");
  process.exit(bad ? 1 : 0);
} else {
  const items = plan();
  const lines = items.reduce((n, i) => n + i.changed, 0);
  if (args.includes("--check")) {
    for (const i of items) console.log(`${i.tree.name}:${i.path}${i.to ? ` → ${i.to}` : ""} (${i.changed})`);
    console.log(items.length ? `${items.length} file(s), ${lines} line(s) still name STATVS` : "no live surface names STATVS");
    process.exit(items.length ? 1 : 0);
  }
  const byDir = new Map<string, number>();
  for (const i of items) { const k = `${i.tree.name}:${i.path.split("/").slice(0, 2).join("/")}`; byDir.set(k, (byDir.get(k) ?? 0) + 1); }
  for (const [k, n] of [...byDir].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(4)}  ${k}`);
  for (const i of items.filter((i) => i.to)) console.log(`mv ${i.tree.name}:${i.path} → ${i.to}`);
  console.log(`${items.length} file(s), ${lines} line(s)`);
  if (PEER_DIRTY.length) console.log(`left for their owners (uncommitted peer changes): ${PEER_DIRTY.join(", ")}`);
}
