#!/usr/bin/env bun
/**
 * Team — the CLI of the Team track (the Agents system's second track).
 *
 *   Team.ts start --ask "<verbatim>" --isa <path> --member name:Agent:ISC-1,ISC-2[:lane] ... --member name:Agent:proves[:lane] [--title t] [--session id] [--transcript path] [--ceiling tokens]
 *   Team.ts list [--json]
 *   Team.ts status [<run>|--latest] [--json]
 *   Team.ts brief <run|--latest> <member>
 *   Team.ts room open <run> --title t --members a,b,c [--id C-n]
 *   Team.ts ask <run> --from <name> --question q --option a --option b [--pick n] [--why w] [--room C-n]
 *   Team.ts answer <run> <D-n> <option number|text> [--other]
 *   Team.ts end <run>
 *
 * There is no command that writes a message (ISA ISC-1): messages are SendMessage calls in transcripts,
 * and `status` reads them from there. The team is composed per ask by the lead from the ISA: each builder holds
 * named criteria and a prover runs the ISA's evals. Library: lib/TeamRecord.ts. ISA: LIFEOS/AGENTS/ISA.md (maintainer-side; not in the public release).
 *
 * @version 1.1.0.2
 */
import { TeamError, parseMemberSpec, answerDecision, askDecision, brief, endRun, latestRunId, listRuns, openRoom, startRun, viewRun, type TeamOpts } from "./lib/TeamRecord";
import { NON_CLAUDE_AGENTS, attachArm, cleanRace, listRaces, scoreRace, startRace, viewRace } from "./lib/TeamRace";
import type { TeamView } from "./lib/TeamTypes";

export const COMMANDS = ["start", "list", "status", "brief", "room", "ask", "answer", "end", "race", "help"] as const;

interface Parsed { pos: string[]; flags: Map<string, string[]>; bool: Set<string> }
const BOOLEAN_FLAGS = new Set(["json", "latest", "other", "help", "force"]);

function parse(argv: string[]): Parsed {
  const p: Parsed = { pos: [], flags: new Map(), bool: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (BOOLEAN_FLAGS.has(k)) { p.bool.add(k); continue; }
      const v = argv[++i];
      if (v === undefined) throw new TeamError(`--${k} needs a value`);
      p.flags.set(k, [...(p.flags.get(k) ?? []), v]);
    } else p.pos.push(a);
  }
  return p;
}
const one = (p: Parsed, k: string) => p.flags.get(k)?.[p.flags.get(k)!.length - 1];

const HELP = `Team.ts — the Team track
  start --ask "<verbatim>" --isa <path> --member name:Agent:ISC-1,ISC-2[:lane] ... --member name:Agent:proves[:lane] [--title t] [--session id] [--transcript path] [--ceiling tokens]
  list [--json]
  status [<run>|--latest] [--json]
  brief <run|--latest> <member>
  room open <run> --title t --members a,b,c [--id C-n]
  ask <run> --from <name> --question q --option a --option b [--pick n] [--why w] [--room C-n]
  answer <run> <D-n> <option number|text> [--other]
  end <run>
  race start --ask "<verbatim>" --isa <path in repo> [--checks <dir>] [--repo path] [--commit sha]
  race attach <race> --track team --run <run>
  race attach <race> --track native --agent <agent id> --session <session id>
  race score <race> [--timeout seconds]
  race status [<race>|--latest] [--json]
  race list [--json]
  race clean <race>
`;

const ago = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${(ms / 3_600_000).toFixed(1)}h`);

function formatStatus(v: TeamView): string {
  const out: string[] = [];
  const crit = v.criteria ? `  criteria ${v.criteria.checked}/${v.criteria.total}` : "";
  out.push(`${v.run.id}  ${v.run.ended ? "ended" : "live"}  ${ago(v.totals.elapsedMs)}${crit}`);
  out.push(v.run.title);
  out.push("");
  for (const m of v.members) {
    const held = m.criteria?.held.length ? `  holds ${m.criteria.closed}/${m.criteria.held.length}` : m.proves ? "  proves" : "";
    const tok = m.tokens.total ? `${(m.tokens.total / 1000).toFixed(0)}k tok` : "-";
    out.push(`${m.name.padEnd(10)} ${m.state.padEnd(11)} ${(m.model ?? "-").padEnd(18)} ${tok.padStart(9)}  ${String(m.tools).padStart(3)} tools  ${m.files.length} files${held}${m.lastTool ? `  last: ${m.lastTool.name} ${m.lastTool.summary.slice(0, 50)}` : ""}`);
  }
  out.push("");
  for (const r of v.rooms) out.push(`[${r.id}] ${r.title}  ${r.messages} messages`);
  out.push("");
  for (const msg of v.messages) {
    out.push(`${msg.id} [${msg.room}] ${msg.from} -> ${msg.to}  ${msg.at}`);
    for (const l of msg.text.split("\n")) out.push(`    ${l}`);
  }
  if (v.decisions.length) {
    out.push("");
    for (const d of v.decisions) out.push(`${d.id} ${d.answered ? `answered: ${d.answer}` : "PENDING"}  ${d.question}  [${d.options.map((o, i) => `${i + 1}=${o}${d.pick === i ? "*" : ""}`).join("; ")}]`);
  }
  for (const a of v.alerts) out.push("", `ALERT ${a.kind}: ${a.detail}`);
  if (v.leadEdits.length) out.push("", `lead edited ${v.leadEdits.length} product file(s): ${v.leadEdits.join(", ")}`);
  return out.join("\n") + "\n";
}

function formatRace(r: ReturnType<typeof viewRace>): string {
  const out = [`${r.id}  ${r.scored ? "scored " + r.scored : "not scored"}  (${r.askRaces} race${r.askRaces === 1 ? "" : "s"} of this ask)`, r.ask, ""];
  for (const a of r.arms) {
    const c = a.checks ? `${a.checks.passed}/${a.checks.total} checks` : "checks -";
    out.push(`${a.track.padEnd(7)} ${c}  ${a.wallMs === null ? "-" : ago(a.wallMs)}  ${a.tokens === null ? "-" : (a.tokens / 1000).toFixed(0) + "k tok"}${a.contaminated ? "  CONTAMINATED" : ""}${a.uncounted.length ? "  uncounted: " + a.uncounted.join(",") : ""}`);
  }
  if (r.simultaneous !== null) out.push(`arms ran ${r.simultaneous ? "at the same time" : "one after the other"}`);
  return out.join("\n") + "\n";
}

export interface CliResult { code: number; stdout: string; stderr: string }

export function cli(argv: string[], opts: TeamOpts = {}, env: Record<string, string | undefined> = process.env): CliResult {
  const ok = (stdout: string): CliResult => ({ code: 0, stdout, stderr: "" });
  try {
    const cmd = argv[0] ?? "help";
    if (!(COMMANDS as readonly string[]).includes(cmd)) return { code: 2, stdout: "", stderr: `unknown command: ${cmd}\n${HELP}` };
    const p = parse(argv.slice(1));
    const runArg = () => {
      const r = p.pos[0];
      if (!r) throw new TeamError(`${cmd} needs a run id`);
      return r;
    };
    switch (cmd) {
      case "help": return ok(HELP);
      case "start": {
        const ask = one(p, "ask");
        if (!ask) throw new TeamError("start needs --ask");
        const sessionId = one(p, "session") ?? env.CLAUDE_CODE_SESSION_ID ?? "";
        const ceilingRaw = one(p, "ceiling");
        const members = (p.flags.get("member") ?? []).map(parseMemberSpec);
        const { manifest, unheld, event } = startRun({ ask, title: one(p, "title"), isa: one(p, "isa") ?? null, members, sessionId, transcript: one(p, "transcript"), ceiling: ceilingRaw === undefined ? undefined : Number(ceilingRaw) }, opts);
        const team = manifest.roster.filter((r) => r.role === "member").map((r) => r.proves ? `${r.name} (proves)` : `${r.name} ${(r.holds ?? []).join(",")}`).join(" · ");
        const vendors = manifest.roster.filter((r) => r.role === "member" && [...NON_CLAUDE_AGENTS].some((a) => a.toLowerCase() === r.agent.toLowerCase())).map((r) => `${r.name} (${r.agent})`);
        const note = vendors.length ? `note: ${vendors.join(", ")} will run as a Claude model that calls the vendor's tool; a team member is always a Claude model (AgentSystem.md § Tracks)\n` : "";
        return ok(`${manifest.id}\nteam: ${team}\n${note}${unheld.length ? `open criteria no member holds: ${unheld.join(", ")}\n` : ""}${event.ok ? "" : `replay event not written: ${event.problem}\n`}`);
      }
      case "list": {
        const runs = listRuns(opts);
        if (p.bool.has("json")) return ok(JSON.stringify(runs, null, 2) + "\n");
        return ok(runs.length ? runs.map((r) => `${r.id}  ${r.live ? "live " : "ended"}  ${r.title}`).join("\n") + "\n" : "no team runs yet; start one with: Team.ts start --ask \"<the request>\"\n");
      }
      case "status": {
        const id = p.bool.has("latest") || !p.pos[0] ? latestRunId(opts) : p.pos[0]!;
        if (!id) throw new TeamError("no team runs yet");
        const v = viewRun(id, opts);
        return ok(p.bool.has("json") ? JSON.stringify(v, null, 2) + "\n" : formatStatus(v));
      }
      case "brief": {
        const latest = p.bool.has("latest");
        const member = latest ? p.pos[0] : p.pos[1];
        if (!member) throw new TeamError("brief needs <run|--latest> <member>");
        const run = latest ? latestRunId(opts) : runArg();
        if (!run) throw new TeamError("no team runs yet");
        return ok(brief(run, member, opts));
      }
      case "room": {
        if (p.pos[0] !== "open") throw new TeamError("usage: room open <run> --title t --members a,b");
        const run = p.pos[1];
        if (!run) throw new TeamError("room open needs a run id");
        const members = (one(p, "members") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        const room = openRoom(run, { title: one(p, "title") ?? "", members, id: one(p, "id") }, opts);
        return ok(`${room.id} ${room.title}\n`);
      }
      case "ask": {
        const pickRaw = one(p, "pick");
        const pick = pickRaw === undefined ? null : Number(pickRaw) - 1;
        const d = askDecision(runArg(), { from: one(p, "from") ?? "", question: one(p, "question") ?? "", options: p.flags.get("option") ?? [], pick, why: one(p, "why") ?? null, room: one(p, "room") ?? null }, opts);
        return ok(`${d.id}\n`);
      }
      case "answer": {
        const id = p.pos[1], choice = p.pos.slice(2).join(" ");
        if (!id || !choice) throw new TeamError("answer needs <run> <D-n> <option number|text>");
        const d = answerDecision(runArg(), id, choice, { other: p.bool.has("other") }, opts);
        return ok(`${d.id} answered: ${d.answer}\n`);
      }
      case "race": {
        const sub = p.pos[0];
        const racesOf = () => listRaces(opts);
        const raceArg = () => {
          if (p.bool.has("latest") || !p.pos[1]) { const r = racesOf()[0]; if (!r) throw new TeamError("no races yet"); return r.id; }
          return p.pos[1]!;
        };
        if (sub === "start") {
          const race = startRace({ ask: one(p, "ask") ?? "", isa: one(p, "isa"), checks: one(p, "checks"), repo: one(p, "repo"), commit: one(p, "commit") }, opts);
          return ok(`${race.id}\nnative: ${race.arms[0].worktree}\nteam:   ${race.arms[1].worktree}\n`);
        }
        if (sub === "attach") {
          const track = one(p, "track");
          if (track !== "native" && track !== "team") throw new TeamError("--track must be native or team");
          attachArm(p.pos[1] ?? "", { track, run: one(p, "run"), agent: one(p, "agent"), session: one(p, "session") }, opts);
          return ok("attached\n");
        }
        if (sub === "score") {
          const t = one(p, "timeout");
          const r = scoreRace(p.pos[1] ?? "", { ...opts, checkTimeoutSec: t === undefined ? undefined : Number(t) });
          return ok(formatRace(r));
        }
        if (sub === "status") { const r = viewRace(raceArg(), opts); return ok(p.bool.has("json") ? JSON.stringify(r, null, 2) + "\n" : formatRace(r)); }
        if (sub === "list") {
          const rs = racesOf();
          if (p.bool.has("json")) return ok(JSON.stringify(rs, null, 2) + "\n");
          return ok(rs.length ? rs.map((r) => `${r.id}  ${r.scored ? "scored" : "open  "}  ${r.ask.slice(0, 60)}`).join("\n") + "\n" : "no races yet; start one with: Team.ts race start --ask ... --isa <path>\n");
        }
        if (sub === "clean") {
          const c = cleanRace(p.pos[1] ?? "", opts, { force: p.bool.has("force") });
          return ok([...c.removed.map((w) => `removed ${w}`), ...c.held.map((w) => `held ${w}: it has unsaved work; commit it, or run race clean <id> --force to throw it away`)].join("\n") + "\n");
        }
        throw new TeamError("usage: race start|attach|score|status|list|clean");
      }
      case "end": {
        const { manifest, event } = endRun(runArg(), opts);
        return ok(`${manifest.id} ended ${manifest.ended}\n${event.ok ? "" : `replay event not written: ${event.problem}\n`}`);
      }
    }
    return ok(HELP);
  } catch (e) {
    if (e instanceof TeamError) return { code: 1, stdout: "", stderr: `Team: ${e.message}\n` };
    throw e; // an InvariantViolation or a programmer error fails loud
  }
}

if (import.meta.main) {
  const r = cli(process.argv.slice(2));
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.code);
}
