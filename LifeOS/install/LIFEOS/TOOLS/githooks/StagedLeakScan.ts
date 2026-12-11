#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * StagedLeakScan.ts — the pre-commit leak check for SYSTEM files (ISA 20261024-native-security).
 *
 * Replaces the per-call SystemFileGuard and BashSystemWriteGuard: instead of judging every Write, Edit
 * and shell command, it judges what is actually committed, once, from any tool. Each staged file's
 * staged bytes go through the same core (hooks/lib/system-file-guard-core.ts evaluateWrite), so a USER
 * zone file passes and a SYSTEM file carrying a deny-list pattern refuses the commit.
 *
 * Output names the file and the hit count only, never the pattern or the matched text (both are
 * identity data). Fail-closed: a listing or read that fails refuses the commit.
 *
 * EXIT: 0 clean · 1 leak found or scan could not complete.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { evaluateWrite, type GuardDecision } from "../../../hooks/lib/system-file-guard-core";
import { detectDevTree } from "../../../skills/LifeOS/Tools/InstallEngine";

function git(args: string[], cwd: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || "").trim().split("\n")[0]}`);
  return r.stdout;
}

// ── Installer-rendered identity (public issue #2424, @udeepji) ──
// On an install, RenderIdentity (and the update overlay) write the principal's and DA's names into SYSTEM files and
// record each write in this manifest (skills/LifeOS/Tools/InstallEngine.ts RENDER_MANIFEST_REL, held in step by a
// test). A derived-hash hit is subtracted only when every hit sits in bytes the manifest records for that file, at
// that offset, still hashing to the value written; anything else in the file still refuses. Never in the maintainer
// tree (InstallEngine.detectDevTree, the installer's own dev-tree test, imported so the two never drift), never for a deny-list pattern hit (names the
// user listed in DENY_LIST.txt always block), and never with a manifest written for another root.
export const RENDER_MANIFEST_REL = "LIFEOS/USER/CONFIG/identity-render-manifest.json";
interface RenderSpan { token: string; offset: number; length: number; sha256: string }

/** The manifest's spans by file, or null when this repo is not an install's config root holding its own manifest. */
export function installRenderSpans(top: string): Map<string, RenderSpan[]> | null {
  if (detectDevTree(top)) return null;
  let raw: { version?: unknown; configRoot?: unknown; files?: unknown };
  try {
    raw = JSON.parse(readFileSync(join(top, RENDER_MANIFEST_REL), "utf8"));
  } catch {
    return null;
  }
  if (raw.version !== 1 || raw.configRoot !== realpathSync(top) || !raw.files || typeof raw.files !== "object") return null;
  // The manifest is only a claim about what the render wrote. A span counts only when its hash and length match the
  // value this install's own config resolves for that token, so a hand-written manifest cannot launder any other
  // private name. If the identity values cannot be resolved, nothing is subtracted.
  let vars: Record<string, string>;
  try {
    const { resolveIdentityVars } = require("../../../skills/LifeOS/Tools/OverlaySystem") as typeof import("../../../skills/LifeOS/Tools/OverlaySystem");
    const root = realpathSync(top);
    vars = resolveIdentityVars(root, root).vars as Record<string, string>;
  } catch {
    return null;
  }
  const rendered = (token: string): string | null => {
    const v = vars[`{{${token}}}`];
    return typeof v === "string" && v.length > 0 ? v : null;
  };
  const matchesRender = (s: RenderSpan): boolean => {
    const v = rendered(s.token);
    return v !== null && v.length === s.length && createHash("sha256").update(v, "utf8").digest("hex") === s.sha256;
  };
  const out = new Map<string, RenderSpan[]>();
  const valueOf = new Map<string, string>();
  for (const [rel, spans] of Object.entries(raw.files as Record<string, unknown>)) {
    if (!Array.isArray(spans)) continue;
    const ok = spans.filter((s): s is RenderSpan =>
      !!s && typeof s === "object" && typeof s.token === "string" && /^[A-Z0-9_]+$/.test(s.token) && Number.isInteger(s.offset) && s.offset >= 0
      && Number.isInteger(s.length) && s.length > 0 && typeof s.sha256 === "string" && /^[0-9a-f]{64}$/.test(s.sha256));
    // A render gives each token one value: a manifest naming two values for one token is not one the render wrote.
    for (const s of ok) if ((valueOf.get(s.token) ?? s.sha256) !== s.sha256) return null; else valueOf.set(s.token, s.sha256);
    out.set(rel, ok.filter(matchesRender));
  }
  return out;
}

/** Blank (same length, so offsets hold) each recorded span whose bytes still hash to the value the render wrote. */
export function blankRenderedSpans(content: string, spans: readonly RenderSpan[]): string {
  let out = content;
  for (const s of spans) {
    const bytes = out.slice(s.offset, s.offset + s.length);
    if (bytes.length !== s.length || createHash("sha256").update(bytes, "utf8").digest("hex") !== s.sha256) continue;
    out = out.slice(0, s.offset) + " ".repeat(s.length) + out.slice(s.offset + s.length);
  }
  return out;
}

/** evaluateWrite, then (install config root only) the same verdict on the content with the rendered spans blanked. */
export function judgeStaged(top: string, rel: string, content: string, rendered: Map<string, RenderSpan[]> | null): GuardDecision {
  const d = evaluateWrite(join(top, rel), content);
  // Only a derived-hash hit is ever reconsidered: evaluateWrite reports a deny-list pattern hit first, so reaching the
  // hash scan means no DENY_LIST.txt pattern matched anywhere in this file.
  if (!d.block || !rendered || d.hits.length !== 1 || !d.hits[0]!.pattern.startsWith("derived:")) return d;
  const spans = rendered.get(rel);
  if (!spans?.length) return d;
  return evaluateWrite(join(top, rel), blankRenderedSpans(content, spans));
}

function main(): number {
  const top = git(["rev-parse", "--show-toplevel"], process.cwd()).trim();
  const staged = git(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMRT"], top).split("\0").filter(Boolean);
  const rendered = installRenderSpans(top);
  const leaks: string[] = [];
  for (const rel of staged) {
    const content = git(["show", `:${rel}`], top);
    if (content.includes("\0")) continue; // binary: no text pattern to match
    const d = judgeStaged(top, rel, content, rendered);
    if (d.block) leaks.push(`${rel} (${d.hits.length} hit${d.hits.length === 1 ? "" : "s"})`);
  }
  if (leaks.length === 0) return 0;
  process.stderr.write(
    "✗ lifeos-leak-scan: SYSTEM file(s) carry user-identifying content (deny-list match):\n" +
      leaks.map((l) => `    ${l}\n`).join("") +
      "  Move the personal content into a USER-zone file (LIFEOS/USER/…) and reference it from there.\n",
  );
  return 1;
}

if (import.meta.main) {
  try {
    process.exit(main());
  } catch (err) {
    process.stderr.write(`✗ lifeos-leak-scan: scan could not complete (${(err as Error).message}); refusing to commit unchecked.\n`);
    process.exit(1);
  }
}
