#!/usr/bin/env bun
// ProjectRules: keep agentsview's path-prefix project rules in step with the project list.
//   ProjectRules --machine <id> --projects <json> [--profile <path>] [--apply]
// `--projects` is a JSON file of [{slug, work_paths}]. The dry run (default) prints JSON: the rules wanted, the
// overlaps between them, and the diff against the rules agentsview already holds for that machine. `--apply`
// refuses (exit 1) while overlaps exist, then creates or updates only rules whose target is a known slug. It never
// deletes a rule and never touches one that points at something else. Applying changes agentsview's archive.
//
// agentsview contract (internal/server/huma_routes_data.go, huma_routes_settings.go):
//   list    GET  /api/v1/data/project-rules?machine=<id>   -> { machine, machines, local_machine, rules: [...] }
//   create  POST /api/v1/settings/worktree-mappings         body { machine, path_prefix, layout, project, enabled }
//   update  PUT  /api/v1/settings/worktree-mappings/{id}    body { path_prefix, layout, project, enabled } (the rule keeps its machine)
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { loadProfile, selectMachine } from "../lib/profile.ts";
import { rulesFromProjects } from "../sessions/rules.ts";
import { defaultProfile, defaultUser } from "./SessionLedger.ts";

export interface RuleApi {
  get(path: string): Promise<unknown>;
  send(method: "POST" | "PUT", path: string, body: unknown): Promise<unknown>;
}

export interface IO {
  out: (s: string) => void;
  err: (s: string) => void;
}

export interface Deps {
  api?: RuleApi;
  /** Home directory `~` expands to. */
  home?: string;
}

class Usage extends Error {}

const LIST_PATH = "/api/v1/data/project-rules";
const MAPPINGS_PATH = "/api/v1/settings/worktree-mappings";
const LAYOUT = "explicit";

/**
 * agentsview stores a rule's project as parser.NormalizeName(project): every "-" becomes "_"
 * (internal/db/worktree_mappings.go normalizeWorktreeMapping, internal/parser/project.go:185). Slugs are compared in
 * that form, so a hyphenated slug is recognised as Life2's own rule and the export's `project` is its underscored form.
 */
const normalizeName = (s: string): string => s.replaceAll("-", "_");

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function httpApi(url: string): RuleApi {
  const base = url.replace(/\/+$/, "");
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const res = await fetch(base + path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${method} ${path} returned ${res.status}`);
    return res.status === 204 ? null : res.json();
  };
  return { get: (p) => call("GET", p), send: (m, p, b) => call(m, p, b) };
}

function parseArgs(argv: string[]): { values: Record<string, string>; apply: boolean } {
  const values: Record<string, string> = {};
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--apply") apply = true;
    else if (a === "--machine" || a === "--projects" || a === "--profile" || a === "--agentsview-machine") {
      const v = argv[++i];
      if (v === undefined) throw new Usage(`${a} needs a value`);
      values[a] = v;
    } else throw new Usage(`unexpected argument ${a}`);
  }
  if (!values["--machine"]) throw new Usage("--machine is required");
  if (!values["--projects"]) throw new Usage("--projects is required");
  return { values, apply };
}

function readProjects(path: string): Array<{ slug: string; work_paths: string[] }> {
  if (!existsSync(path)) throw new Error(`projects file not found: ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`projects file is not valid JSON: ${path}`);
  }
  if (!Array.isArray(raw)) throw new Error("projects file must be a JSON array of {slug, work_paths}");
  return raw.map((p, i) => {
    if (!isObj(p) || typeof p.slug !== "string" || p.slug === "" || !Array.isArray(p.work_paths) || p.work_paths.some((w) => typeof w !== "string"))
      throw new Error(`projects[${i}] must be {slug: string, work_paths: string[]}`);
    return { slug: p.slug, work_paths: p.work_paths as string[] };
  });
}

const USAGE =
  "usage: ProjectRules --machine <profile machine id> --projects <json> [--profile <path>] [--agentsview-machine <name>] [--apply]\n" +
  "--agentsview-machine is the machine name agentsview uses for this computer (default: --machine); aliases such as local are resolved by agentsview.";

export async function main(argv: string[], io: IO = { out: (s) => console.log(s), err: (s) => console.error(s) }, deps: Deps = {}): Promise<number> {
  try {
    const { values, apply } = parseArgs(argv);
    const machine = values["--machine"]!;
    const profilePath = values["--profile"] ?? defaultProfile(defaultUser());
    if (!existsSync(profilePath)) throw new Error(`profile not found: ${profilePath}`);
    const profile = loadProfile(profilePath);
    selectMachine(profile, machine);
    const projects = readProjects(values["--projects"]!);
    const home = deps.home ?? (process.env.HOME || process.env.USERPROFILE || homedir());
    const asked = values["--agentsview-machine"] ?? machine;
    const { rules, overlaps } = rulesFromProjects(projects, asked, home);
    const known = new Set(projects.map((p) => normalizeName(p.slug)));
    const api = deps.api ?? httpApi(profile.sessions.agentsview_url);

    const listing = await api.get(`${LIST_PATH}?machine=${encodeURIComponent(asked)}`);
    // The listing echoes the machine agentsview resolved (aliases included). Rules are created under that name so
    // the next listing returns them; an empty echo means agentsview could not resolve the machine.
    const amachine = isObj(listing) && typeof listing.machine === "string" ? listing.machine.trim() : "";
    if (amachine === "") throw new Error(`agentsview did not resolve machine "${asked}"; pass --agentsview-machine <name>`);
    const existing = (isObj(listing) && Array.isArray(listing.rules) ? listing.rules : []).filter(isObj);
    const byPrefix = new Map<string, Json>();
    for (const r of existing) if (typeof r.path_prefix === "string") byPrefix.set(r.path_prefix, r);

    const creates: Array<{ prefix: string; project: string }> = [];
    const updates: Array<{ id: number; prefix: string; from_project: string; project: string }> = [];
    const foreign: Array<{ prefix: string; project: string; existing_project: string }> = [];
    let unchanged = 0;
    for (const rule of rules) {
      const have = byPrefix.get(rule.prefix);
      if (!have) {
        creates.push({ prefix: rule.prefix, project: rule.project });
        continue;
      }
      const current = typeof have.project === "string" ? have.project : "";
      const same = current === normalizeName(rule.project) && have.layout === LAYOUT && have.enabled === true;
      if (same) unchanged++;
      else if (known.has(normalizeName(current)) && typeof have.id === "number")
        updates.push({ id: have.id, prefix: rule.prefix, from_project: current, project: rule.project });
      else foreign.push({ prefix: rule.prefix, project: rule.project, existing_project: current });
    }

    const report = (extra: Json = {}) => JSON.stringify({ machine, agentsview_machine: amachine, applied: false, rules, overlaps, creates, updates, foreign, unchanged, ...extra }, null, 2);
    if (apply && overlaps.length) {
      io.err(`ProjectRules: refusing to apply, ${overlaps.length} overlap(s) between projects: ${overlaps.map((o) => `${o.outer} contains ${o.inner}`).join("; ")}`);
      io.out(report());
      return 1;
    }
    if (apply) {
      const done: Array<{ op: "create" | "update"; prefix: string; project: string }> = [];
      let step: { op: "create" | "update"; prefix: string; project: string } | null = null;
      try {
        for (const c of creates) {
          step = { op: "create", prefix: c.prefix, project: c.project };
          await api.send("POST", MAPPINGS_PATH, { machine: amachine, path_prefix: c.prefix, layout: LAYOUT, project: c.project, enabled: true });
          done.push(step);
        }
        for (const u of updates) {
          step = { op: "update", prefix: u.prefix, project: u.project };
          await api.send("PUT", `${MAPPINGS_PATH}/${u.id}`, { path_prefix: u.prefix, layout: LAYOUT, project: u.project, enabled: true });
          done.push(step);
        }
      } catch (e) {
        io.err(`ProjectRules: apply stopped after ${done.length} change(s): ${e instanceof Error ? e.message : String(e)}`);
        io.out(report({ done, failed: { ...step, error: e instanceof Error ? e.message : String(e) } }));
        return 1;
      }
    }
    io.out(report({ applied: apply }));
    return 0;
  } catch (e) {
    if (e instanceof Usage) {
      io.err(`ProjectRules: ${e.message}\n${USAGE}`);
      return 2;
    }
    io.err(`ProjectRules: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
