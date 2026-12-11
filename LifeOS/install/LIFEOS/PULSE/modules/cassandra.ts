/**
 * Cassandra Pulse module — the read-only surface of the risk register (Cassandra ISA F4; Pulse ISA ISC-78).
 *
 * Every number comes from Cassandra.ts; this module only serves it. Nothing here writes the register.
 *
 * Routes:
 *   GET /api/cassandra            → { generated_at, observer, tree, unparented, unmapped, totals, coverage, hot, validation };
 *                                   an install with no risk written anywhere adds `configured: false, reason` and no validation errors
 *   GET /api/cassandra/show/<id>  → one risk (Rn or R-NNN) with every resolved link
 *   GET /api/cassandra/relations/<id> → nodes and edges tying the risk to findings, questions, assets and work (ISC-545)
 *
 * Observer mode (the stream-safe switch, LIFEOS/TOOLS/Obfuscate.ts, or `?observer=1`) strips health and
 * finance title and scenario text server-side, so a page cannot leak it by forgetting a marker (ISC-35).
 * Every response passes through Cassandra's scrub, so no secret-shaped value leaves (ISC-6).
 */
import { coverage, hot, loadSources, observerRedact, relations, scrub, show, tree, validate, type Sources, type WorkIssue } from "../../CASSANDRA/Cassandra";
import { estatePath, readEstate } from "../../CASSANDRA/Estate";
import { obfuscation } from "../../TOOLS/Obfuscate";
import { scaffoldOnly } from "../lib/scaffold";
import { registerNeverWritten } from "./threatmodel";
import { cachedIssues } from "./work";

const MODULE_NAME = "cassandra";
const CACHE_TTL_MS = 15_000;
const state: { running: boolean; cache: { src: Sources; registerUnset: boolean; expiresAt: number } | null } = { running: false, cache: null };

function sources(): { src: Sources; registerUnset: boolean } {
  const now = Date.now();
  if (!state.cache || state.cache.expiresAt <= now) {
    state.cache = { src: loadSources(new Date(now).toISOString()), registerUnset: registerNeverWritten(readEstate(estatePath())), expiresAt: now + CACHE_TTL_MS };
  }
  return state.cache;
}

export function observerOn(req: Request, isOn: () => boolean = () => obfuscation().on): boolean {
  if (new URL(req.url).searchParams.get("observer") === "1") return true;
  try { return isOn(); } catch { return true; } // an unreadable switch errs private
}

function json(value: unknown, status = 200): Response {
  return new Response(scrub(JSON.stringify(value)), { status, headers: { "content-type": "application/json" } });
}

/** What the page says on an install with no TELOS risks written and no estate register: a set-up state, not a failing register. */
export const NO_REGISTER_REASON = "No risks are recorded yet. Write your life risks in TELOS (the ## Risks section) and add estate risks with the ThreatModel skill, and this page ranks them and shows what covers each.";

/**
 * True when nothing a risk page reads was ever set up (Pulse ISA F67): no life risk written in TELOS, or only the release's
 * "(sample)" placeholder risks, and an estate register that is absent or still the release's template
 * (`registerUnset`, from threatmodel's registerNeverWritten; by default only an absent file counts). Any risk of the
 * reader's own, or a register they wrote, even one they later emptied, makes the page theirs.
 */
export function neverSetUp(src: Sources, registerUnset: boolean = src.estate.state === "absent"): boolean {
  const lifeUnset = src.life.risks.length === 0 || scaffoldOnly(src.life.risks.map((r) => r.title));
  return lifeUnset && registerUnset;
}

/** The page payload, exported so tests call it without a server. */
export function payload(src: Sources, observer: boolean, registerUnset: boolean = src.estate.state === "absent"): Record<string, unknown> {
  const t = tree(src);
  const setUp = !neverSetUp(src, registerUnset);
  const body = {
    generated_at: src.now, observer,
    tree: t.risks, unparented: t.unparented, unmapped: t.unmapped, totals: t.totals,
    coverage: coverage(src), hot: hot(src).risks,
    // With nothing written there is nothing to validate: a missing TELOS file is a set-up state, not a register problem.
    validation: setUp ? validate(src) : [],
    ...(setUp ? {} : { configured: false, reason: NO_REGISTER_REASON }),
  };
  return observer ? observerRedact(body, src) : body;
}

/** One route answer over given sources, exported for tests. */
export function answer(req: Request, pathname: string, src: Sources, observer: boolean, work: () => WorkIssue[] = () => [], registerUnset: boolean = src.estate.state === "absent"): Response | null {
  if (pathname !== "/api/cassandra" && !pathname.startsWith("/api/cassandra/")) return null;
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  if (pathname === "/api/cassandra") return json(payload(src, observer, registerUnset));
  const rel = pathname.match(/^\/api\/cassandra\/relations\/(R\d+|R-\d{3})$/);
  if (rel) {
    const v = relations(rel[1], src, work());
    if (!v) return json({ error: `no risk ${rel[1]}` }, 404);
    return json(observer ? observerRedact(v, src) : v);
  }
  const m = pathname.match(/^\/api\/cassandra\/show\/(R\d+|R-\d{3})$/);
  if (!m) return json({ error: "not found" }, 404);
  const v = show(m[1], src);
  if (!v) return json({ error: `no risk ${m[1]}` }, 404);
  return json(observer ? observerRedact(v, src) : v);
}

export function start(): void {
  state.running = true;
  console.log(`[${MODULE_NAME}] Started — serving /api/cassandra`);
}

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  if (pathname !== "/api/cassandra" && !pathname.startsWith("/api/cassandra/")) return null;
  let read: { src: Sources; registerUnset: boolean };
  try { read = sources(); } catch (err) { return json({ error: String(err) }, 500); }
  return answer(req, pathname, read.src, observerOn(req), () => { try { return cachedIssues(); } catch { return []; } }, read.registerUnset);
}

export function health(): { running: boolean } {
  return { running: state.running };
}
