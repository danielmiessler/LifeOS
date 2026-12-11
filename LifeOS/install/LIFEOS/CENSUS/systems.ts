/**
 * The component register (Census ISA F13, ISC-75..ISC-80).
 *
 * `systems.json` beside this file lists every LifeOS component: its jobs and the
 * top-level LIFEOS/ entries it owns. This module loads it and checks it against
 * the tree. The check reads only the register, the tree, the register's own git
 * history (which entries were there at the first commit, and every key ever
 * committed) and the Upgrades records an entry cites. There is no
 * acknowledgement file (ISC-80).
 *
 * Doc: LIFEOS/DOCUMENTATION/Census/CensusSystem.md § The component register.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { principalTimezone } from "../TOOLS/lib/Timezone";
import { GENERA, KEY_GRAMMARS } from "./genera";
import { frontmatter } from "./sources/common";

export const REGISTER_REL = "LIFEOS/CENSUS/systems.json";

export interface SystemEntry {
  key: string;
  title: string;
  state: string;
  jobs: string[];
  roots: string[];
  doc?: string;
  /** `baseline`, or the id of an Upgrades record the principal accepted. */
  ratified: string;
  /** For a retired entry: the id of the accepted Upgrades record that retired it. */
  retiredBy?: string;
  /**
   * Keys this component was known by before a rename (Census ISA ISC-136). A key that left the file is not a
   * removal when a current entry names it here; the entry inherits that key's baseline, and `system:<old>` stays
   * an alias of the renamed RES, so recorded rows under the old id still resolve.
   */
  renamedFrom?: string[];
  /**
   * Declared links to the components and things it talks to (Census ISA ISC-130). Links code can derive (the Replay
   * streams whose registered owner sits under the component's roots) are added by derivedLinks(), never written here.
   */
  links?: SystemLink[];
  /** Why a live component writes nothing to Replay, when that is by design; without it, writing nothing is a finding. */
  replay?: string;
  /** YYYY-MM-DD: the `replay` reason is a pending onboarding that passes through this local day and blocks after it (ISC-133). */
  replayUntil?: string;
}

/** How one component connects to another thing: what it writes, who it emits to, what runs and measures it. */
export const LINK_RELS = ["writes", "reads", "emits-to", "scheduled-by", "measured-by", "depends-on"] as const;
export type LinkRel = (typeof LINK_RELS)[number];
export interface SystemLink {
  rel: LinkRel;
  /** A RES id: `system:<key>`, `stream:<name>`, `workflow:<name>`, an Assay suite, and so on. */
  to: string;
}

export interface Stray {
  root: string;
  reason: string;
  /** YYYY-MM-DD; the stray passes until the end of this day in the principal's time zone. */
  until: string;
}

export interface Register {
  systems: SystemEntry[];
  strays: Stray[];
  ignore: string[];
}

export interface SystemFinding {
  code: "shape" | "unowned" | "twice-owned" | "twice-claimed-job" | "unratified" | "removed" | "stray-expired" | "stray-stale" | "unverified";
  detail: string;
  blocking: boolean;
}

/** What the register's git history says, or why it could not be read. */
export type History = { baseline: ReadonlySet<string>; ever: ReadonlySet<string> } | { unverified: string };

export interface CheckInput {
  register: Register;
  /** Names directly under LIFEOS/. */
  entries: readonly string[];
  history: History;
  /** An Upgrades record's status, or null when there is no such record. */
  proposalStatus: (id: string) => string | null;
  now: Date;
  /** IANA zone the stray dates are read in. */
  timeZone: string;
}

const STATES = new Set(GENERA.system.states);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

export function parseRegister(text: string): Register {
  const raw = JSON.parse(text) as Partial<Register>;
  return {
    systems: Array.isArray(raw.systems) ? raw.systems : [],
    strays: Array.isArray(raw.strays) ? raw.strays : [],
    ignore: Array.isArray(raw.ignore) ? raw.ignore : [],
  };
}

export function loadRegister(file: string): Register {
  return parseRegister(readFileSync(file, "utf8"));
}

/** "The Record of  what happened." and "the record of what happened" are one job. */
export function jobKey(job: string): string {
  return job.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.!?;:,]+$/, "").trim();
}

/** YYYY-MM-DD of `now` in `timeZone`. */
export function localDay(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function realDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Every finding for one register against one tree. Pure: all outside state comes in through `input`. */
export function checkRegister(input: CheckInput): SystemFinding[] {
  const { register, entries, history, proposalStatus, now, timeZone } = input;
  const out: SystemFinding[] = [];
  const accepted = (id: unknown) => {
    const status = isStr(id) ? proposalStatus(id) : null;
    return { ok: status === "accepted" || status === "applied", status };
  };

  // Shape first; a malformed entry is reported once and kept out of the passes below.
  const valid: SystemEntry[] = [];
  const seenKeys = new Set<string>();
  register.systems.forEach((s, i) => {
    if (!s || typeof s !== "object") {
      out.push({ code: "shape", detail: `systems[${i}] is not an object`, blocking: true });
      return;
    }
    const where = isStr(s.key) ? `system:${s.key}` : `systems[${i}]`;
    const problems: string[] = [];
    if (!isStr(s.key) || !KEY_GRAMMARS.slug.test(s.key)) problems.push("key is not a slug");
    else if (seenKeys.has(s.key)) problems.push("key listed twice");
    if (!STATES.has(s.state)) problems.push(`state "${String(s.state)}" is not one of ${[...STATES].join(", ")}`);
    if (!isStr(s.title)) problems.push("no title");
    if (!Array.isArray(s.jobs) || s.jobs.length === 0 || !s.jobs.every(isStr)) problems.push("jobs must be a non-empty list of strings");
    if (!Array.isArray(s.roots) || !s.roots.every(isStr)) problems.push("roots must be a list of strings");
    if (s.renamedFrom !== undefined && (!Array.isArray(s.renamedFrom) || !s.renamedFrom.every((k) => isStr(k) && KEY_GRAMMARS.slug.test(k) && k !== s.key))) problems.push("renamedFrom must be a list of other slug keys");
    if (problems.length) {
      out.push({ code: "shape", detail: `${where}: ${problems.join("; ")}`, blocking: true });
      return;
    }
    seenKeys.add(s.key);
    valid.push(s);
  });

  // ISC-76: baseline only for entries in the register's first commit; anything later cites an accepted proposal.
  if ("unverified" in history) {
    out.push({ code: "unverified", detail: `baseline ratifications not checked: ${history.unverified}`, blocking: false });
  }
  for (const s of valid) {
    const where = `system:${s.key}`;
    if (s.ratified === "baseline") {
      if ("baseline" in history && !history.baseline.has(s.key) && !(s.renamedFrom ?? []).some((k) => history.baseline.has(k))) {
        out.push({ code: "unratified", detail: `${where}: says baseline but was not in the register's first commit; cite the Upgrades proposal the principal accepted`, blocking: true });
      }
    } else {
      const a = accepted(s.ratified);
      if (!a.ok) out.push({ code: "unratified", detail: `${where}: ratified by "${String(s.ratified ?? "")}", which is ${a.status ? `a ${a.status} proposal` : "no Upgrades record"}; it needs one the principal accepted`, blocking: true });
    }
    if (s.state === "retired" && !accepted(s.retiredBy).ok) {
      out.push({ code: "unratified", detail: `${where}: retired without retiredBy naming an Upgrades proposal the principal accepted`, blocking: true });
    }
  }

  // A component leaves the register only by being retired, never by deletion. A rename keeps it (ISC-136).
  const renamed = new Map<string, string>();
  for (const s of valid) for (const old of s.renamedFrom ?? []) {
    if (seenKeys.has(old)) out.push({ code: "shape", detail: `system:${s.key}: renamedFrom "${old}" is still a current key`, blocking: true });
    else if (renamed.has(old)) out.push({ code: "shape", detail: `system:${s.key}: "${old}" is already renamed to system:${renamed.get(old)}`, blocking: true });
    else renamed.set(old, s.key);
  }
  if ("ever" in history) {
    for (const key of [...history.ever].sort()) {
      if (!seenKeys.has(key) && !renamed.has(key)) out.push({ code: "removed", detail: `system:${key} was in the register and is gone; set its state to retired with retiredBy instead`, blocking: true });
    }
  }

  // ISC-78: one owner per job.
  const jobOwner = new Map<string, string>();
  for (const s of valid) {
    if (s.state === "retired") continue;
    for (const job of new Set(s.jobs.map(jobKey))) {
      const prev = jobOwner.get(job);
      if (prev) out.push({ code: "twice-claimed-job", detail: `job "${job}" is claimed by system:${prev} and system:${s.key}`, blocking: true });
      else jobOwner.set(job, s.key);
    }
  }

  // ISC-77: every top-level entry has exactly one owner that is not retired.
  const rootOwners = new Map<string, string[]>();
  for (const s of valid) {
    if (s.state === "retired") continue;
    for (const r of new Set(s.roots)) rootOwners.set(r, [...(rootOwners.get(r) ?? []), s.key]);
  }
  const ignore = new Set(register.ignore);
  const strays = new Map(register.strays.filter((x) => x && isStr(x.root)).map((x) => [x.root, x]));
  const today = localDay(now, timeZone);
  const present = new Set(entries);

  for (const name of [...entries].sort()) {
    if (ignore.has(name)) continue;
    const owners = rootOwners.get(name) ?? [];
    if (owners.length > 1) {
      out.push({ code: "twice-owned", detail: `LIFEOS/${name} is owned by ${owners.map((k) => `system:${k}`).join(" and ")}`, blocking: true });
      continue;
    }
    if (owners.length === 1) {
      if (strays.has(name)) out.push({ code: "stray-stale", detail: `LIFEOS/${name} is owned by system:${owners[0]} and still listed as a stray; remove the stray`, blocking: false });
      continue;
    }
    const stray = strays.get(name);
    if (!stray) {
      out.push({ code: "unowned", detail: `LIFEOS/${name} is owned by no component: give it to the component whose job it does, or raise it as a component proposal in Upgrades`, blocking: true });
    } else if (!realDate(stray.until) || !isStr(stray.reason)) {
      out.push({ code: "shape", detail: `stray LIFEOS/${name} needs a reason and a real until date (YYYY-MM-DD)`, blocking: true });
    } else if (stray.until < today) {
      out.push({ code: "stray-expired", detail: `LIFEOS/${name} has no owner and its stray date ${stray.until} has passed (${stray.reason})`, blocking: true });
    } else {
      out.push({ code: "unowned", detail: `LIFEOS/${name} has no owner until ${stray.until}: ${stray.reason}`, blocking: false });
    }
  }
  for (const [root, owners] of rootOwners) {
    if (!present.has(root)) out.push({ code: "stray-stale", detail: `system:${owners[0]} owns LIFEOS/${root}, which does not exist`, blocking: false });
  }
  for (const root of strays.keys()) {
    if (!present.has(root)) out.push({ code: "stray-stale", detail: `stray LIFEOS/${root} does not exist; remove it from the register`, blocking: false });
  }
  return out;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

/** The register's first-commit keys and every key it has ever held, or why that could not be read. */
export function historyFromGit(root: string, rel = REGISTER_REL): History {
  try {
    if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true") return { unverified: "the repository is a shallow clone" };
    const shas = git(root, ["log", "--format=%H", "--", rel]).trim().split("\n").filter(Boolean);
    if (!shas.length) return { unverified: "the register is not committed yet" };
    const ever = new Set<string>();
    let baseline = new Set<string>();
    shas.forEach((sha, i) => {
      let text: string;
      try {
        text = git(root, ["show", `${sha}:${rel}`]);
      } catch {
        return; // a commit that deleted the file
      }
      const keys = parseRegister(text).systems.map((s) => s?.key).filter(isStr);
      for (const k of keys) ever.add(k);
      if (i === shas.length - 1) baseline = new Set(keys);
    });
    return { baseline, ever };
  } catch (e) {
    return { unverified: `git could not be read (${String(e).slice(0, 80)})` };
  }
}

/** Status of an Upgrades record from its frontmatter only, or null when no record has that id. */
export function proposalStatusFrom(upgradesDir: string): (id: string) => string | null {
  return (id) => {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
    const file = join(upgradesDir, "records", `${id}.md`);
    if (!existsSync(file)) return null;
    return frontmatter(readFileSync(file, "utf8"))?.status ?? null;
  };
}

/** The live check /ic runs. */
/** A registered stream as the connection check needs it: its name and the path its owner names. */
export interface StreamOwner { name: string; owner: string }

/** A workflow definition as the connection check needs it: its name and its YAML text. */
export interface WorkflowDef { name: string; text: string }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Links code can derive (ISC-130, ISC-133): the Replay streams whose registered owner sits under the component's roots
 * (`writes`), and every workflow whose definition runs a script under them (`scheduled-by`). A workflow run is a Replay
 * row (Workflows writes one per run), so a scheduled component reaches the record through its runs.
 */
export function derivedLinks(entry: SystemEntry, streams: readonly StreamOwner[], workflows: readonly WorkflowDef[] = []): SystemLink[] {
  const roots = entry.state === "retired" || !Array.isArray(entry.roots) ? [] : entry.roots.map((r) => `LIFEOS/${r}`);
  const writes = streams
    .filter((s) => roots.some((r) => s.owner === r || s.owner.startsWith(`${r}/`)))
    .map((s) => ({ rel: "writes" as const, to: `stream:${s.name}` }));
  // Only a script path the definition executes counts, never a mention in a description.
  const runs = roots.length === 0 ? null : new RegExp(`LIFEOS/(?:${roots.map((r) => escapeRe(r.slice(7))).join("|")})/[^\\s'"]+\\.(?:ts|sh)\\b`);
  const scheduled = runs ? workflows.filter((w) => runs.test(w.text)).map((w) => ({ rel: "scheduled-by" as const, to: `workflow:${w.name}` })) : [];
  return [...writes, ...scheduled];
}

/** Every link of a component: declared ones first, then derived ones not already declared. */
export function allLinks(entry: SystemEntry, streams: readonly StreamOwner[], workflows: readonly WorkflowDef[] = []): SystemLink[] {
  const declared = Array.isArray(entry.links) ? entry.links : [];
  const seen = new Set(declared.map((l) => `${l.rel} ${l.to}`));
  return [...declared, ...derivedLinks(entry, streams, workflows).filter((l) => !seen.has(`${l.rel} ${l.to}`))];
}

/** The workflow definitions under LIFEOS/USER/WORKFLOWS. */
export function workflowDefs(root: string): WorkflowDef[] {
  const dir = join(root, "LIFEOS/USER/WORKFLOWS");
  let names: string[] = [];
  try { names = readdirSync(dir).filter((f) => f.endsWith(".workflow.yaml")); } catch { return []; }
  return names.map((f) => ({ name: f.slice(0, -".workflow.yaml".length), text: readFileSync(join(dir, f), "utf8") }));
}

export interface ConnectionFinding {
  code: "link-shape" | "link-dangling" | "unconnected" | "replay-overdue";
  detail: string;
  blocking: boolean;
}

/**
 * ISC-132, ISC-133: every component is connected and says how. A malformed declared link, or one naming a component
 * or stream that does not exist, blocks. A live or building component with roots must reach Replay: it writes a
 * registered stream or a workflow runs it (each run is a Replay row), derived or declared, or it gives a `replay`
 * reason. Without either it is `unconnected` and blocks. A `replay` reason with a
 * `replayUntil` date is a pending onboarding: it passes through that local day and blocks after it, as a stray does.
 */
export function checkConnections(register: Register, streams: readonly StreamOwner[], workflows: readonly WorkflowDef[] = [], opts: { now?: Date; timeZone?: string } = {}): ConnectionFinding[] {
  const out: ConnectionFinding[] = [];
  const keys = new Set(register.systems.map((s) => s?.key));
  const streamIds = new Set(streams.map((s) => `stream:${s.name}`));
  const today = localDay(opts.now ?? new Date(), opts.timeZone ?? "UTC");
  for (const s of register.systems) {
    if (!s || typeof s !== "object" || !isStr(s.key)) continue;
    const where = `system:${s.key}`;
    if (s.links !== undefined && !Array.isArray(s.links)) { out.push({ code: "link-shape", detail: `${where}: links must be a list`, blocking: true }); continue; }
    for (const l of s.links ?? []) {
      if (!l || !(LINK_RELS as readonly string[]).includes(l.rel) || !isStr(l.to) || !/^[a-z][a-z0-9-]*:\S+$/.test(l.to)) {
        out.push({ code: "link-shape", detail: `${where}: link ${JSON.stringify(l)} needs rel in ${LINK_RELS.join("|")} and to as <kind>:<key>`, blocking: true });
        continue;
      }
      if (l.to.startsWith("system:") && !keys.has(l.to.slice(7))) out.push({ code: "link-dangling", detail: `${where}: ${l.rel} ${l.to}, which the register does not list`, blocking: true });
      if (l.to.startsWith("stream:") && !streamIds.has(l.to)) out.push({ code: "link-dangling", detail: `${where}: ${l.rel} ${l.to}, which streams.ts does not register`, blocking: true });
    }
    if (s.replayUntil !== undefined && (!isStr(s.replay) || !/^\d{4}-\d{2}-\d{2}$/.test(String(s.replayUntil)))) {
      out.push({ code: "link-shape", detail: `${where}: replayUntil needs a YYYY-MM-DD date and a replay reason`, blocking: true });
      continue;
    }
    if (!((s.state === "live" || s.state === "building") && Array.isArray(s.roots) && s.roots.length > 0)) continue;
    if (isStr(s.replay)) {
      if (isStr(s.replayUntil) && today > s.replayUntil) out.push({ code: "replay-overdue", detail: `${where}: its Replay onboarding was due ${s.replayUntil} (${s.replay})`, blocking: true });
      continue;
    }
    const reaches = allLinks(s, streams, workflows).some((l) => (l.rel === "writes" && l.to.startsWith("stream:")) || (l.rel === "scheduled-by" && l.to.startsWith("workflow:")));
    if (!reaches) out.push({ code: "unconnected", detail: `${where} reaches Replay through no stream or workflow and gives no replay reason`, blocking: true });
  }
  return out;
}

/** The registered streams with their owners, read from Replay's registry. */
export async function streamOwners(): Promise<StreamOwner[]> {
  const { allStreams } = await import("../REPLAY/streams");
  return Object.entries(allStreams()).map(([name, d]) => ({ name, owner: d.owner }));
}

export async function checkConnectedLive(root: string): Promise<{ findings: ConnectionFinding[]; systems: number; connected: number }> {
  const register = loadRegister(join(root, REGISTER_REL));
  let timeZone = "UTC";
  try { timeZone = principalTimezone(); } catch {}
  const findings = checkConnections(register, await streamOwners(), workflowDefs(root), { timeZone });
  const live = register.systems.filter((s) => s.state === "live" || s.state === "building");
  return { findings, systems: live.length, connected: live.length - findings.filter((f) => f.code === "unconnected" || f.code === "replay-overdue").length };
}

export function checkLive(root: string, upgradesDir: string, now = new Date()): { findings: SystemFinding[]; systems: number; entries: number } {
  const register = loadRegister(join(root, REGISTER_REL));
  const entries = readdirSync(join(root, "LIFEOS"));
  let timeZone = "UTC";
  try {
    timeZone = principalTimezone();
  } catch {}
  const findings = checkRegister({ register, entries, history: historyFromGit(root), proposalStatus: proposalStatusFrom(upgradesDir), now, timeZone });
  return { findings, systems: register.systems.length, entries: entries.length };
}
