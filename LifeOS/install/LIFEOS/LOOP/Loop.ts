#!/usr/bin/env bun
/**
 * Loop — the CLI for the Loop (LoopSystem.md).
 *
 *   bun LIFEOS/LOOP/Loop.ts hours [--json]    one hours-speed tick: conditions, calendar, moves, Replay rows
 *   bun LIFEOS/LOOP/Loop.ts weeks [--json]    one weeks-speed run over the daily reconcile's tiers
 *   bun LIFEOS/LOOP/Loop.ts arc [--json]      one arc-speed run over the pursuit graph and the sensors
 *   bun LIFEOS/LOOP/Loop.ts morning [--json]  the one daily text of what moved and whether every lane ran (Morning.ts)
 *   bun LIFEOS/LOOP/Loop.ts lanes             the four lanes, their workflows and one number each, as JSON (Lanes.ts)
 *   bun LIFEOS/LOOP/Loop.ts items [--json] [--fresh]   the whole-picture comparison: every ideal item judged
 *                                             against the current state, one counts row to Replay
 *
 * Exit codes: 0 the run finished (problems, if any, are in its output and on its Replay heartbeat),
 * 2 usage, anything else a crash. A problem never fails the workflow: a failed-run streak would
 * reach the principal as a text.
 *
 * @version 0.0.3.0
 */
import { tick } from "./Tick";
import { arc } from "./Arc";
import { weeks } from "./Weeks";
import { itemsSafe } from "./Items";
import { morning } from "./Morning";
import { lanesReport, liveSources } from "./Lanes";

const [cmd, ...rest] = process.argv.slice(2);
const json = rest.includes("--json");

switch (cmd) {
  case "hours": {
    const r = tick();
    if (json) console.log(JSON.stringify(r));
    else console.log(`hours tick ${r.now} (${r.mode}): ${r.conditions} condition(s), ${r.events} event(s), ${r.moves} gap(s), ${r.written} written, ${r.skipped} already moved, ${r.texts} text(s)${r.problems.length ? `\nproblems: ${r.problems.join("; ")}` : ""}`);
    process.exit(0);
  }
  case "weeks": {
    const r = weeks();
    if (json) console.log(JSON.stringify(r));
    else console.log(`weeks run ${r.now}: ${r.rows} bound row(s), ${r.moves} move(s), ${r.written} written, ${r.skipped} unchanged${r.problems.length ? `\nproblems: ${r.problems.join("; ")}` : ""}`);
    process.exit(0);
  }
  case "arc": {
    const r = arc();
    if (json) console.log(JSON.stringify(r));
    else console.log(`arc run ${r.now}: ${r.rows} row(s), ${r.upgrades} needing a move, ${r.written} written, ${r.skipped} unchanged${r.problems.length ? `\nproblems: ${r.problems.join("; ")}` : ""}`);
    process.exit(0);
  }
  case "morning": {
    const r = await morning();
    if (json) console.log(JSON.stringify(r));
    else console.log(`morning ${r.now} (${r.mode}): ${r.written ? "written" : r.skipped ? "already written today" : "not written"}: ${r.text}${r.problems.length ? `\nproblems: ${r.problems.join("; ")}` : ""}`);
    process.exit(0);
  }
  case "lanes": {
    console.log(JSON.stringify(lanesReport(await liveSources()), null, 2));
    process.exit(0);
  }
  case "items": {
    const r = await itemsSafe({ fresh: rest.includes("--fresh") });
    if (json) console.log(JSON.stringify(r));
    else console.log(`items run ${r.now}: ${r.totals.items} ideal item(s), ${r.totals.pct === null ? "—" : `${r.totals.pct}%`} shown, ${r.totals.have} have · ${r.totals.partial} partial · ${r.totals.missing} missing · ${r.totals.unknown} unknown · ${r.totals.unjudged} unjudged, ${r.calls} judge call(s)${r.problems.length ? `\nproblems: ${r.problems.join("; ")}` : ""}`);
    process.exit(0);
  }
  default:
    console.error("usage: bun LIFEOS/LOOP/Loop.ts hours|weeks|arc|morning|lanes|items [--json] [--fresh]");
    process.exit(2);
}
