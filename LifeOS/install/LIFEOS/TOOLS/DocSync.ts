#!/usr/bin/env bun
/**
 * DocSync — which other surfaces restate the part of a system doc that just changed.
 *
 * Ideal state: a change to how a system works reaches every skill guide, intent,
 * command and doc that describes the same thing, in the same turn. On 2026-11-13 the shared-ISA change updated
 * ISAFormat.md and ISASystem.md and missed the ISA skill's CompleteGuide and Scaffold intent, which restate the same
 * Feature-block and frontier rules; nothing listed them.
 *
 * How a consumer is found, with no hand-kept list to rot:
 *   1. The sections a change touched: the H2/H3 heading above each changed hunk (headings inside code fences, which
 *      are examples, never count).
 *   2. Each section's distinctive terms: its backticked tokens that appear in 2–25 corpus files (rarer is noise,
 *      commoner is vocabulary).
 *   3. A consumer is a corpus file that names the changed doc AND either cites the section by its title or carries
 *      at least a tenth of its distinctive terms, and never fewer than two.
 * The corpus is the tracked markdown that describes the system: skills, commands, system docs, rules, the
 * Constitution. Read-only: it never edits a file.
 *
 * Usage:
 *   bun DocSync.ts consumers <doc.md> [--base <rev>] [--head <rev>]
      default base HEAD against the working tree; --head replays a past change against the corpus at that commit
 *
 * @version 1.0.0.0
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
const CORPUS_GLOBS = ["skills/**/*.md", "commands/*.md", "LIFEOS/DOCUMENTATION/**/*.md", "LIFEOS/RULES/*.md", "LIFEOS/CONSTITUTION.md"];
/** A system doc whose change owes its consumers a look. */
export const SOURCE_DOC = /^LIFEOS\/DOCUMENTATION\/.+\.md$/;
const MIN_FREQ = 2;
const MAX_FREQ = 25;
/** Share of a section's distinctive terms a consumer must carry when it does not cite the section by title. */
const SHARE = 0.1;

function git(repo: string, args: string[]): { ok: boolean; out: string } {
  const p = Bun.spawnSync(["git", "-c", "core.quotePath=false", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe", env: GIT_ENV, timeout: 10000 });
  return { ok: p.exitCode === 0, out: p.stdout.toString() };
}

export type Section = { heading: string; title: string; body: string };
export type Consumer = { file: string; section: string; cites: boolean; terms: string[] };

/** H2/H3 headings outside code fences, with each section's body. */
export function sections(text: string): Array<Section & { start: number; end: number }> {
  const lines = text.split("\n");
  const heads: number[] = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
    else if (!fence && /^#{2,3} \S/.test(lines[i])) heads.push(i);
  }
  return heads.map((h, k) => {
    const end = k + 1 < heads.length ? heads[k + 1] : lines.length;
    const heading = lines[h];
    const title = heading
      .replace(/^#+\s*/, "")
      .replace(/\s*\([^)]*\)/g, "")
      .replace(/\s+—.*$/, "")
      .replace(/`/g, "")
      .trim();
    return { heading, title, body: lines.slice(h + 1, end).join("\n"), start: h, end };
  });
}

/** Sections of `after` that a line diff against `before` touches. A doc with no `before` is touched everywhere. */
export function touchedSections(before: string | null, after: string): Section[] {
  const all = sections(after);
  if (before === null) return all;
  const prev = new Set(before.split("\n"));
  const changed = new Set<number>();
  after.split("\n").forEach((l, i) => { if (!prev.has(l) && l.trim()) changed.add(i); });
  // A pure deletion leaves no new line; credit the section whose text lost it.
  const now = new Set(after.split("\n"));
  const lost = before.split("\n").filter((l) => l.trim() && !now.has(l));
  return all.filter((s) => {
    for (const i of changed) if (i > s.start && i < s.end) return true;
    return lost.length > 0 && sections(before).some((b) => b.title === s.title && lost.some((l) => b.body.includes(l)));
  });
}

/** The corpus from the working tree, or as it stood at `rev` (used to replay a past change). */
export function loadCorpus(repo: string, rev?: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!rev) {
    const files = git(repo, ["ls-files", "-z", "--", ...CORPUS_GLOBS]).out.split("\0").filter(Boolean);
    for (const f of files) {
      try { out.set(f, readFileSync(join(repo, f), "utf8")); } catch { /* deleted in the tree */ }
    }
    return out;
  }
  // ls-tree takes no glob pathspecs, so list the tree and match the corpus globs here.
  const globs = CORPUS_GLOBS.map((g) => new Bun.Glob(g));
  const files = git(repo, ["ls-tree", "-r", "-z", "--name-only", rev]).out.split("\0").filter((f) => f && globs.some((g) => g.match(f)));
  const p = Bun.spawnSync(["git", "-C", repo, "cat-file", "--batch"], { stdin: new TextEncoder().encode(files.map((f) => `${rev}:${f}`).join("\n") + "\n"), stdout: "pipe", env: GIT_ENV, timeout: 30000 });
  const buf = Buffer.from(p.stdout);
  let at = 0;
  for (const f of files) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const header = buf.subarray(at, nl).toString();
    const size = Number(header.split(" ")[2]);
    if (!Number.isFinite(size)) { at = nl + 1; continue; }
    out.set(f, buf.subarray(nl + 1, nl + 1 + size).toString("utf8"));
    at = nl + 1 + size + 1;
  }
  return out;
}

export function findConsumers(doc: string, touched: Section[], corpus: Map<string, string>): Consumer[] {
  const name = basename(doc).replace(/\.md$/, "");
  const citers = [...corpus].filter(([f, t]) => f !== doc && t.includes(name));
  const freqCache = new Map<string, number>();
  const freq = (tok: string) => {
    if (!freqCache.has(tok)) { let n = 0; for (const t of corpus.values()) if (t.includes(tok)) n++; freqCache.set(tok, n); }
    return freqCache.get(tok)!;
  };
  const found = new Map<string, Consumer>();
  for (const s of touched) {
    const terms = [...new Set([...s.body.matchAll(/`([^`\n]{3,48})`/g)].map((m) => m[1]))].filter((t) => {
      const n = freq(t);
      return n >= MIN_FREQ && n <= MAX_FREQ;
    });
    // A big section (a registry table) shares a couple of terms with half the corpus, so the bar scales with it.
    const need = Math.max(2, Math.ceil(terms.length * SHARE));
    for (const [f, t] of citers) {
      const cites = s.title.length >= 6 && t.includes(s.title);
      const shared = terms.filter((k) => t.includes(k));
      if (!cites && shared.length < need) continue;
      const key = `${f}\0${s.title}`;
      if (!found.has(key)) found.set(key, { file: f, section: s.title, cites, terms: shared.slice(0, 4) });
    }
  }
  return [...found.values()];
}

/** The doc as it stood at `base` (null when it did not exist there). */
export function docAt(repo: string, base: string, doc: string): string | null {
  const r = git(repo, ["show", `${base}:${doc}`]);
  return r.ok ? r.out : null;
}

/** Consumers of the change from `base` to the working tree, or to `head` when given (a replay of a past change). */
export function consumersOf(repo: string, doc: string, base: string, corpus?: Map<string, string>, head?: string): Consumer[] {
  let after: string | null;
  if (head) after = docAt(repo, head, doc);
  else after = existsSync(join(repo, doc)) ? readFileSync(join(repo, doc), "utf8") : null;
  if (after === null) return [];
  const touched = touchedSections(docAt(repo, base, doc), after);
  return findConsumers(doc, touched, corpus ?? loadCorpus(repo, head));
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const base = flag("--base") ?? "HEAD";
  const head = flag("--head");
  const rest = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
  if (rest[0] !== "consumers" || !rest[1]) {
    console.error("usage: DocSync.ts consumers <doc.md> [--base <rev>]");
    process.exit(2);
  }
  const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"]).out.trim() || process.cwd();
  const doc = rest[1].startsWith(repo + "/") ? rest[1].slice(repo.length + 1) : rest[1];
  const found = consumersOf(repo, doc, base, undefined, head);
  if (found.length === 0) { console.log(`no other surface restates the changed sections of ${doc}`); process.exit(0); }
  const byFile = new Map<string, Consumer[]>();
  for (const c of found) byFile.set(c.file, [...(byFile.get(c.file) ?? []), c]);
  for (const [f, cs] of byFile) console.log(`${f}\n${cs.map((c) => `    § ${c.section}${c.cites ? " (cites it)" : ""}${c.terms.length ? ` · ${c.terms.join(", ")}` : ""}`).join("\n")}`);
}
