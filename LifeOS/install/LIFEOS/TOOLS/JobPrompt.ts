import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isValidTimezone, principalTimezone } from "./lib/Timezone.ts";
import { utcOffset } from "./lib/ZonedSchedule.ts";

/** Resolve install paths before a model sees a job brief. A model must never
 * guess what a template token or a directory called LifeOS means. */
/** The runner's clock, as the model must see it: the UTC instant plus the local date, time and UTC
 * offset in the principal's current timezone (LIFEOS_TZ, else principalTimezone(), which follows the
 * location service). Jobs use this clock for deliverable dates, idempotency keys and timestamps.
 * A scheduler's timezone can differ from the user's current timezone. */
export function clockLine(now: Date = new Date(), requestedZone: string | undefined = process.env.LIFEOS_TZ): string {
  const tz = requestedZone && isValidTimezone(requestedZone) ? requestedZone : principalTimezone();
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(now);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  const localDate = `${get("year")}-${get("month")}-${get("day")}`;
  const hh = String(Number(get("hour")) % 24).padStart(2, "0");
  return `Now: ${now.toISOString()} (UTC) = ${get("weekday")} ${localDate} ${hh}:${get("minute")} ${tz} (UTC${utcOffset(now, tz)}). Local date: ${localDate}. Use these for every date, subject, timestamp, or "since yesterday" window, and give every clock time in this zone; never infer the date.`;
}

/**
 * The job's hard stop, said so the job budgets to it: past it the run is killed and nothing it did is reported.
 * Starting work that cannot finish in time is the failure; the job records where that work stands and hands it on.
 */
export function deadlineLine(timeoutMs: number, now: Date = new Date()): string {
  const minutes = Math.floor(timeoutMs / 60_000);
  const stop = new Date(now.getTime() + timeoutMs);
  const wrap = new Date(now.getTime() + Math.floor(timeoutMs * 0.75));
  return `DEADLINE: this run is killed at ${stop.toISOString()} (UTC), ${minutes} minutes after it started, and a killed run reports nothing. Check the clock between steps where a tool can read it. By ${wrap.toISOString()} stop starting new work: finish or park what is in flight, record where each unfinished piece stands (branch, last commit, next step) wherever this job records status, so the next run picks it up, then give your final message. Never start a build, review round or background worker you cannot finish and record before then, and never wait on one past it.`;
}

export function buildJobPrompt(prompt: string, brief: string | undefined, root: string, stateDir: string, scripts: readonly string[], now: Date = new Date()): string {
  const expand = (value: string) => value.replaceAll("{{LIFEOS_ROOT}}", root).replaceAll("{{STATE}}", stateDir);
  const tools = scripts.map(script => {
    const path = isAbsolute(script) ? script : join(root, script);
    return `${existsSync(path) ? "AVAILABLE" : "MISSING"}: ${JSON.stringify(path)}`;
  });
  return `${expand(prompt)}\n\n## TOOL CONTRACT\n${clockLine(now)}\nJob state directory (read/write): ${stateDir}\nInstallation root: ${root}\nAllowed script inventory (paths checked on disk):\n${tools.join("\n")}\n${expand(brief ?? "Use each available script with no arguments for its usage.")}\nA missing path is a path error, not proof a capability is unavailable. Use the verified inventory above. Respect any authorization refusal; never route around it. Report completion only after reading back the result.`;
}

/** One rewrite of a text the principal's line would refuse: same content, the flagged spans said in plain words. */
export function plainRewritePrompt(text: string, spans: readonly string[]): string {
  return `REWRITE ONLY. Do not look anything up and do not run any tool. The text below is for the principal's phone, and the principal's text line refuses it because it shows code or machinery: ${spans.slice(0, 8).map((s) => JSON.stringify(s)).join(", ")}. Rewrite it so every one of those is gone or said in plain words (what it is or what it means for the principal, never an id, path, command, flag, hash or file name). Keep everything else the same: the facts, the order, the layout, the emoji and the bold. Reply with the rewritten text only.\n\n---\n${text}`;
}
