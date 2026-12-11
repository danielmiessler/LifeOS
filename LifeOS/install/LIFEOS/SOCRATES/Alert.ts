/**
 * How a failing Socrates question reads on the principal's phone: the check's name, what kind of check it is,
 * and the actual thing at risk, never the question id or tick counts.
 *
 * A question may carry `alert: { name, says }`. `says` is a template over the failing instance and the last
 * value: {instance}, {value}, and {value:days} (a day count read as "expires in N days" / "expired N days ago").
 * A question without one still reads plainly: "<domain> check", the instance, and the question with its reading.
 */
import type { Question } from "./Registry";

export interface AlertQuestion { id: string; domain: string; text: string; ideal: string; alert?: Question["alert"] }

function days(v: string): string | null {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const d = Math.round(n);
  if (d < 0) return `expired ${-d} day${d === -1 ? "" : "s"} ago`;
  if (d === 0) return "expires today";
  return `expires in ${d} day${d === 1 ? "" : "s"}`;
}

/** The finding as one plain sentence fragment, e.g. "example.io expired 42 days ago". */
export function alertSays(q: AlertQuestion, instance: string | null, value: string | null): string {
  const tpl = q.alert?.says;
  if (tpl) {
    const out = tpl
      .replace(/\{instance\}/g, instance ?? "")
      .replace(/\{value:days\}/g, value != null ? (days(value) ?? `reads ${value}`) : "is failing")
      .replace(/\{value\}/g, value ?? "?")
      .replace(/\s+/g, " ").trim();
    if (out) return out;
  }
  const ask = q.text.replace(/\?\s*$/, "");
  const reading = value != null ? ` (reads ${value})` : "";
  return instance ? `${instance}: ${ask}${reading}` : `${ask}${reading}`;
}

/** The check's spoken name, e.g. "domain expiry check". */
export function alertName(q: AlertQuestion): string {
  return q.alert?.name ?? `${q.domain} check`;
}

/** Title and body for the text. The title is the check's name alone, on top beside the emoji; the body, on the line under it, says what failed and what it should be. */
export function alertText(q: AlertQuestion, instance: string | null, value: string | null): { title: string; body: string } {
  const dot = (s: string) => s.replace(/\.?\s*$/, ".");
  return {
    title: `Socrates ${alertName(q)}`,
    body: `${dot(alertSays(q, instance, value))} Should be: ${dot(q.ideal)}`,
  };
}
