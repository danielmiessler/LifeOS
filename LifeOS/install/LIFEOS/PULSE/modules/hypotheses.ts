// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * Hypotheses — Pulse API module for the proactive deriver review queue.
 *
 * The deriver loop (LearningPatternSynthesis.ts --hypothesize, run nightly via
 * com.lifeos.deriver launchd) writes hypothesis notes to:
 *
 *   ~/.claude/LIFEOS/MEMORY/WISDOM/FRAMES/_hypotheses/YYYY-MM-DD_<slug>.md
 *
 * This module reads them, parses the YAML frontmatter + body sections, and
 * serves them as JSON. Rendering happens in the Observability Next.js app's
 * Review queue (/review), where they appear as source=autonomous; /hypotheses
 * itself is a retired path the server redirects there.
 *
 * Constraint on this module
 *
 *   - Zero string literals resembling hypothesis content live in this file.
 *   - Every byte served comes from a markdown file under HYPOTHESES_DIR.
 *   - Empty directory → empty array, never a fabricated placeholder.
 *
 * Routes:
 *   GET  /api/hypotheses              → { hypotheses: [...] } (status=hypothesis)
 *   GET  /api/hypotheses/:slug        → full hypothesis detail
 *   POST /api/hypotheses/:slug/graduate → { ok, slug, target_frame }
 *   POST /api/hypotheses/:slug/reject   → { ok, slug }
 */

import { existsSync, readFileSync, readdirSync, writeFileSync, unlinkSync, mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "node:os";
import { claudeChildEnv } from "../../TOOLS/lib/ClaudeChildEnv";
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts";
import { lifeosDirFor } from "../../TOOLS/Paths";

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = lifeosDirFor(process.env, HOME);
const FRAMES_DIR = join(LIFEOS_DIR, "MEMORY", "WISDOM", "FRAMES");
const HYPOTHESES_DIR = join(FRAMES_DIR, "_hypotheses");
const ARCHIVE_DIR = join(HYPOTHESES_DIR, "_archive");
const STATE_FILE = join(HYPOTHESES_DIR, ".state.json");
const MODULE = "hypotheses";

interface Hypothesis {
  slug: string;
  filename: string;
  status: string;
  target_frame: string;
  confidence: number;
  generated: string;
  expires: string;
  evidence_signals: string[];
  falsifier: string;
  claim: string;
  evidence: string;
  suggested_action: string;
  raw_body: string;
  expires_in_days: number;
  // Deriver v3 (healing-fixture proposals — data, not code)
  source: string; // "ratings" | "observability"
  enforcement_surface: string; // context | hook | rule | settings | skill
  class_id: string | null;
  proposed_patch: string; // the "## Proposed Healing Fixture" section (rationale + JSON), "" if none
  has_patch: boolean;     // true when a pending healing fixture is attached
  pending_slug: string | null; // test/regression/pending/<slug> when has_patch
}

interface ModuleState {
  running: boolean;
  startedAt: Date | null;
}

const moduleState: ModuleState = {
  running: false,
  startedAt: null,
};

// ── Parsing ────────────────────────────────────────────────────────────────

function parseFrontmatter(content: string): { fm: Record<string, any>; body: string } {
  const m = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) return { fm: {}, body: content };
  const fmRaw = m[1];
  const body = m[2];

  const fm: Record<string, any> = {};
  const lines = fmRaw.split("\n");
  let currentArrayKey: string | null = null;
  for (const line of lines) {
    if (currentArrayKey && /^\s+-\s/.test(line)) {
      fm[currentArrayKey].push(line.replace(/^\s+-\s/, "").trim());
      continue;
    }
    currentArrayKey = null;
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (val === "") {
      fm[key] = [];
      currentArrayKey = key;
    } else if (val.startsWith('"') && val.endsWith('"')) {
      fm[key] = val.slice(1, -1).replace(/\\"/g, '"');
    } else if (/^\d+(\.\d+)?$/.test(val)) {
      fm[key] = parseFloat(val);
    } else {
      fm[key] = val;
    }
  }
  return { fm, body };
}

function extractSection(body: string, heading: string): string {
  // (?![\s\S]) is true end-of-string — a bare `$` under the m flag matches at
  // EVERY line end, which silently truncated multi-line sections to their
  // first line (found when
  // has_patch probed for a ```diff fence deeper in the section).
  const re = new RegExp(`^##\\s+${heading}\\s*\\n([\\s\\S]*?)(?=^##\\s+|(?![\\s\\S]))`, "m");
  const m = body.match(re);
  return m ? m[1].trim() : "";
}

function loadHypothesis(filename: string): Hypothesis | null {
  const fp = join(HYPOTHESES_DIR, filename);
  if (!existsSync(fp)) return null;
  const content = readFileSync(fp, "utf-8");
  const { fm, body } = parseFrontmatter(content);
  if (!fm.slug || !fm.status) return null;

  const expiresMs = fm.expires ? new Date(fm.expires).getTime() : 0;
  const expiresInDays = expiresMs > 0 ? Math.round((expiresMs - Date.now()) / 86400000) : 0;

  return {
    slug: String(fm.slug),
    filename,
    status: String(fm.status),
    target_frame: String(fm.target_frame || "new"),
    confidence: Number(fm.confidence || 0),
    generated: String(fm.generated || ""),
    expires: String(fm.expires || ""),
    evidence_signals: Array.isArray(fm.evidence_signals) ? fm.evidence_signals : [],
    falsifier: String(fm.falsifier || ""),
    claim: extractSection(body, "Claim"),
    evidence: extractSection(body, "Evidence"),
    suggested_action: extractSection(body, "Suggested Action"),
    raw_body: body,
    expires_in_days: expiresInDays,
    source: String(fm.source || "ratings"),
    enforcement_surface: String(fm.enforcement_surface || "context"),
    class_id: fm.class_id ? String(fm.class_id) : null,
    proposed_patch: extractSection(body, "Proposed Healing Fixture (RED — proves the gap is real)"),
    has_patch: /pending_slug:/.test(body) || /pending:\s*`test\/regression\/pending\//.test(body),
    pending_slug: (body.match(/pending:\s*`test\/regression\/pending\/([^/`]+)\//) ?? [])[1] ?? null,
  };
}

// ── Healing-fixture promotion (deriver v3 — no code path) ───────────────────
// Graduating a healing-fixture hypothesis attempts to PROMOTE its pending
// fixture into the blocking corpus — which only succeeds if the class is
// already fixed (the fixture is green). It NEVER writes code: the promoter
// only moves a data-only fixture dir + records the registry row. A still-red
// fixture stays pending (the fix hasn't been done yet). The HTTP response
// carries the truth.

// ASYNC, never sync (same class as modules/bunker.ts): execFileSync parked
// Pulse's single-threaded event loop for the whole promoter run — up to
// the full 120s timeout — so /healthz, the dashboard and hook validation all
// stalled behind one graduate POST, long enough for the supervisor to SIGKILL
// the daemon. The kill timer bounds the child exactly as the old `timeout`
// option did; draining stdout AND stderr concurrently avoids the held-pipe
// deadlock stdio: "pipe" would otherwise reintroduce.
// ported from public PR #1736
const PROMOTE_TIMEOUT_MS = 120_000;

async function runPromoteFixture(pendingSlug: string): Promise<{ promoted: boolean; detail: string; unavailable?: boolean }> {
  const promoter = join(LIFEOS_DIR, "TOOLS", "PromoteFixture.ts"); // maintainer-side; absent on a public install, guarded next
  if (!existsSync(promoter)) return { promoted: false, unavailable: true, detail: "PromoteFixture.ts is maintainer-side; not in the public release; graduation is unavailable on this install" };
  const env = claudeChildEnv(process.env); // public issue #2525
  try {
    const proc = Bun.spawn(["bun", promoter, pendingSlug], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", env,
    });
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } }, PROMOTE_TIMEOUT_MS);
    const [out, errTxt, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (code !== 0) {
      const detail = (out + errTxt).trim().split("\n").slice(0, 3).join(" · ");
      return { promoted: false, detail: detail || `fixture promoter exited ${code}` };
    }
    return { promoted: true, detail: out.trim().split("\n")[0] ?? "promoted" };
  } catch (e: any) {
    return { promoted: false, detail: String(e?.message ?? e) };
  }
}

export function listPending(): Hypothesis[] {
  if (!existsSync(HYPOTHESES_DIR)) return [];
  const files = readdirSync(HYPOTHESES_DIR)
    .filter(f => f.endsWith(".md") && f !== "README.md");
  const results: Hypothesis[] = [];
  for (const f of files) {
    const h = loadHypothesis(f);
    if (h && h.status === "hypothesis") results.push(h);
  }
  // Newest first
  return results.sort((a, b) => b.generated.localeCompare(a.generated));
}

// ── Mutations (graduate / reject) ──────────────────────────────────────────

function archiveHypothesis(slug: string, newStatus: "graduated" | "rejected", note?: string): { ok: boolean; reason?: string } {
  if (!existsSync(HYPOTHESES_DIR)) return { ok: false, reason: "directory_missing" };
  const files = readdirSync(HYPOTHESES_DIR).filter(f => f.endsWith(".md") && f !== "README.md");
  const target = files.find(f => {
    const h = loadHypothesis(f);
    return h && h.slug === slug && h.status === "hypothesis";
  });
  if (!target) return { ok: false, reason: "not_found_or_already_archived" };

  mkdirSync(ARCHIVE_DIR, { recursive: true });
  const src = join(HYPOTHESES_DIR, target);
  const content = readFileSync(src, "utf-8");
  const stamp = new Date().toISOString();
  const noteLine = note ? `\n- ${stamp} — ${newStatus} with note: ${note}` : `\n- ${stamp} — ${newStatus}`;
  const newContent = content.replace(/^status:\s*hypothesis/m, `status: ${newStatus}`) + noteLine + "\n";
  writeFileSync(join(ARCHIVE_DIR, target), newContent);
  unlinkSync(src);

  // Update state sidecar (best-effort, never blocks the move)
  if (existsSync(STATE_FILE)) {
    try {
      const st = JSON.parse(readFileSync(STATE_FILE, "utf-8"));
      if (st.claim_hashes && st.claim_hashes[slug]) {
        st.claim_hashes[slug].archived_at = stamp;
        st.claim_hashes[slug].status = newStatus;
        writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
      }
    } catch {
      // sidecar update failures are non-fatal
    }
  }

  return { ok: true };
}

// Graduation writes what the SessionStart reader reads: loadWisdomFrames()
// only surfaces `### <name> [CRYSTAL: N%]` headers with N >= 85, and before
// this fix neither graduation branch emitted one — a person could work the
// review queue, click Graduate, get a real frame on disk, and see nothing at
// session start indefinitely, with their own action as camouflage (public
// issue #1712; format mismatch). The
// human Graduate click IS the crystallization event, so the header is written
// at the reader's floor (85) explicitly — emitting a defaulted lower number
// would recreate the invisible-output bug with correct formatting.
const CRYSTAL_ON_GRADUATION = 85;

function principleTitle(slug: string): string {
  return slug.split(/[-_]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
}

// public issue #2675: report a missing target frame instead of
// returning silently, so callers refuse before archiving the hypothesis as graduated.
function graduateToFrame(slug: string, target_frame: string, claim: string): { ok: true } | { ok: false; reason: "frame_missing" } {
  // Append a section to the target frame, or create a new frame.
  const principle = `### ${principleTitle(slug)} [CRYSTAL: ${CRYSTAL_ON_GRADUATION}%]\n\n${claim}\n`;
  if (target_frame === "new") {
    const newFramePath = join(FRAMES_DIR, `${slug}.md`);
    if (!existsSync(newFramePath)) {
      const stamp = new Date().toISOString();
      const seed = `# Frame: ${slug}\n\n## Meta\n- **Domain:** ${slug}\n- **Confidence:** crystallized (human-graduated)\n- **Crystallized:** ${stamp}\n- **Source:** Graduated from hypothesis ${slug}\n\n## Principles\n\n${principle}`;
      writeFileSync(newFramePath, seed);
    }
    return { ok: true };
  }
  const framePath = join(FRAMES_DIR, `${target_frame}.md`);
  if (!existsSync(framePath)) return { ok: false, reason: "frame_missing" }; // target frame missing — nothing to append
  const stamp = new Date().toISOString();
  const append = `\n\n## Hypothesis-Sourced (${stamp})\n\nGraduated from \`_hypotheses/${slug}\`:\n\n${principle}`;
  writeFileSync(framePath, readFileSync(framePath, "utf-8") + append);
  return { ok: true };
}

// ── Exported actions (consumed by modules/upgrades.ts — the unified queue) ──

// Async because runPromoteFixture is (public PR #1736) — callers must
// await. The only caller is modules/upgrades.ts's accept verb.
export async function graduateHypothesis(slug: string, note?: string): Promise<{ ok: boolean; detail?: string; reason?: string }> {
  const items = listPending();
  const h = items.find(x => x.slug === slug);
  if (!h) return { ok: false, reason: "not_found" };
  if (h.has_patch && h.pending_slug && h.enforcement_surface !== "context") {
    const promo = await runPromoteFixture(h.pending_slug);
    if (!promo.promoted) return { ok: false, reason: promo.unavailable ? "promoter_unavailable" : "patch_still_red", detail: promo.detail };
    const result = archiveHypothesis(slug, "graduated", note);
    return result.ok ? { ok: true, detail: promo.detail } : { ok: false, reason: result.reason };
  }
  const framed = graduateToFrame(slug, h.target_frame, h.claim);
  if (!framed.ok) return { ok: false, reason: framed.reason }; // public issue #2675
  const result = archiveHypothesis(slug, "graduated", note);
  return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}

export function rejectHypothesis(slug: string, note?: string): { ok: boolean; reason?: string } {
  return archiveHypothesis(slug, "rejected", note);
}

// ── HTTP handler ───────────────────────────────────────────────────────────

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function summarizeForList(h: Hypothesis) {
  return {
    slug: h.slug,
    claim: h.claim,
    confidence: h.confidence,
    target_frame: h.target_frame,
    evidence_count: h.evidence_signals.length,
    generated: h.generated,
    expires_in_days: h.expires_in_days,
    source: h.source,
    enforcement_surface: h.enforcement_surface,
    has_patch: h.has_patch,
    pending_slug: h.pending_slug,
  };
}

/**
 * `peerAddress` is the socket's remote address (Bun's server.requestIP). Every route serves or decides on private
 * hypothesis records, so each runs the module caller gate (lib/module-caller.ts) before it reads or writes anything.
 */
export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null): Promise<Response | null> {
  if (!pathname.startsWith("/api/hypotheses")) return null;
  const refusal = moduleCallerRefusal(req, peerAddress);
  if (refusal) return callerRefusedResponse(refusal);
  // API: list
  if (pathname === "/api/hypotheses" && req.method === "GET") {
    const items = listPending().map(summarizeForList);
    return jsonResponse({ hypotheses: items });
  }

  // API: detail or action
  const detail = pathname.match(/^\/api\/hypotheses\/([^/]+)$/);
  const action = pathname.match(/^\/api\/hypotheses\/([^/]+)\/(graduate|reject)$/);

  if (detail && req.method === "GET") {
    const slug = decodeURIComponent(detail[1]);
    const items = listPending();
    const found = items.find(h => h.slug === slug);
    if (!found) return jsonResponse({ error: "not_found" }, 404);
    return jsonResponse(found);
  }

  if (action && req.method === "POST") {
    const slug = decodeURIComponent(action[1]);
    const verb = action[2] as "graduate" | "reject";
    let note: string | undefined;
    try {
      const body = await req.json() as { note?: string };
      note = body?.note;
    } catch {
      // empty body OK
    }

    if (verb === "graduate") {
      const items = listPending();
      const h = items.find(x => x.slug === slug);
      if (!h) return jsonResponse({ error: "not_found" }, 404);

      // Deriver v3 routing: a healing-fixture hypothesis on a code surface
      // graduates by trying to PROMOTE its pending fixture — which succeeds only
      // if the class is already fixed (fixture is green). No code is ever
      // written; the promoter just moves a data fixture into the corpus. A
      // still-red fixture stays pending as a task.
      if (h.has_patch && h.pending_slug && h.enforcement_surface !== "context") {
        const promo = await runPromoteFixture(h.pending_slug);
        if (promo.promoted) {
          const result = archiveHypothesis(slug, "graduated", note);
          if (!result.ok) return jsonResponse({ error: result.reason }, 409);
        }
        return jsonResponse({
          ok: true, slug,
          new_status: promo.promoted ? "graduated" : "hypothesis",
          enforcement_surface: h.enforcement_surface,
          patch: promo.promoted ? "promoted" : promo.unavailable ? "promoter-unavailable" : "still-red-pending",
          patch_detail: promo.detail,
        });
      }

      const framed = graduateToFrame(slug, h.target_frame, h.claim);
      if (!framed.ok) return jsonResponse({ ok: false, error: framed.reason, reason: framed.reason }, 409); // public issue #2675
      const result = archiveHypothesis(slug, "graduated", note);
      if (!result.ok) return jsonResponse({ error: result.reason }, 409);
      return jsonResponse({ ok: true, slug, new_status: "graduated", target_frame: h.target_frame });
    }

    if (verb === "reject") {
      const result = archiveHypothesis(slug, "rejected", note);
      if (!result.ok) return jsonResponse({ error: result.reason }, result.reason === "not_found_or_already_archived" ? 404 : 500);
      return jsonResponse({ ok: true, slug, new_status: "rejected" });
    }
  }

  return null;
}

export function start() {
  // No background polling — this module is read-on-demand.
  moduleState.running = true;
  moduleState.startedAt = new Date();
  // Touch the module name so it's not considered unused if Pulse audits.
  void MODULE;
}
