#!/usr/bin/env bun
/**
 * SubrouterView — which lists the status line's usage section draws open. The section has four areas, each collapsed
 * (one summary row) or open (every row): the Claude subscription accounts, the Team seats, the Anthropic API credits,
 * and the Fleet machines. Every area is collapsed by default, and a collapsed area draws no email address (ISC-227). Three shortcuts flip them:
 * `slc` the Claude accounts, `sla` the API credits, `slt` all three together. SubRouter ISA ISC-116, ISC-117, ISC-182
 * to ISC-184. `slt` takes the Team seats with it (ISC-246).
 *
 * State: MEMORY/STATE/subrouter-view.json (LIFEOS_SUBROUTER_VIEW_FILE overrides), `{claude, team, api, fleet, at}`. A missing
 * or unreadable file reads collapsed, an area the file does not name included; a file from before the areas existed
 * (`{expanded}`) reads as all four. Every status
 * line picks the change up on its next draw.
 *
 * Usage: bun LIFEOS/TOOLS/SubrouterView.ts [toggle|open|close|status] [claude|team|api|fleet|all]
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { invariant } from "./Invariant.ts";
import { lifeosPath } from "./Paths.ts";

export type Area = "claude" | "team" | "api" | "fleet";
export const AREAS: readonly Area[] = ["claude", "team", "api", "fleet"];
export type View = Record<Area, boolean>;
export const SHUT: View = { claude: false, team: false, api: false, fleet: false };
type Env = Record<string, string | undefined>;

export const viewFile = (env: Env = process.env): string =>
  env.LIFEOS_SUBROUTER_VIEW_FILE || lifeosPath("MEMORY", "STATE", "subrouter-view.json");

/** An area is open only when the file says so; anything else, a missing file included, is collapsed. */
export function readView(env: Env = process.env): View {
  try {
    const raw = JSON.parse(readFileSync(viewFile(env), "utf8")) as Record<string, unknown>;
    const all = raw.expanded === true;
    const one = (a: Area): boolean => raw[a] === true || (raw[a] === undefined && all);
    return { claude: one("claude"), team: one("team"), api: one("api"), fleet: one("fleet") };
  } catch { return { ...SHUT }; }
}

export function writeView(view: View, env: Env = process.env): void {
  const path = viewFile(env);
  invariant(path.length > 0, "the subrouter view file has a path");
  invariant(AREAS.every((a) => typeof view[a] === "boolean"), "every area is open or collapsed");
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp.${process.pid}`;
  writeFileSync(temp, `${JSON.stringify({ claude: view.claude, team: view.team, api: view.api, fleet: view.fleet, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

/** One area flips by itself. `all` flips the four together: any open area collapses them all, and none open opens them all. */
export function applyVerb(view: View, verb: "toggle" | "open" | "close", area: Area | "all"): View {
  if (area === "all") {
    const open = verb === "open" || (verb === "toggle" && !AREAS.some((a) => view[a]));
    return { claude: open, team: open, api: open, fleet: open };
  }
  return { ...view, [area]: verb === "toggle" ? !view[area] : verb === "open" };
}

const AREA_NAME: Record<Area, string> = { claude: "Claude accounts", team: "Team seats", api: "API credits", fleet: "Fleet" };
export const describeView = (view: View): string => `Status line: ${AREAS.map((a) => `${AREA_NAME[a]} ${view[a] ? "open" : "collapsed"}`).join(" · ")}.`;

if (import.meta.main) {
  const verb = process.argv[2] ?? "toggle", area = process.argv[3] ?? "all";
  if (!["toggle", "open", "close", "status"].includes(verb) || !["all", ...AREAS].includes(area)) {
    console.error("usage: SubrouterView.ts [toggle|open|close|status] [claude|team|api|fleet|all]");
    process.exit(2);
  }
  if (verb !== "status") writeView(applyVerb(readView(), verb as "toggle" | "open" | "close", area as Area | "all"));
  console.log(describeView(readView()));
}
