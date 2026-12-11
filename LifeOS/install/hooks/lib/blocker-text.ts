/**
 * blocker-text.ts — notify the principal about a critical blocker when away (Vigil ISA F19).
 * Only a tool permission prompt or an explicitly critical OPEN item wakes a notification.
 * Until USER/CONFIG/blocker-text.json sets live mode, a blocker is recorded without sending.
 * recorded as an info event and a log line, so the would-send count is seen before any text goes out.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename } from "node:path";
import { getDAName } from "./identity";
import { redactLabelled } from "./label-redact";
import { claudeDirFor } from "./paths";
import type { JobEmit } from "../../LIFEOS/VIGIL/Vigil";

export type Trigger = "permission" | "critical";
export type Blocker = { trigger: Trigger; text: string };
export type Mode = "dry-run" | "live";

/** Minutes without keyboard or mouse input on this Mac before {{PRINCIPAL_NAME}} counts as away from it (ISC-483). */
export const IDLE_AWAY_MINUTES = 10;
/** Relay's text shape: one to three sentences, under 400 characters (PREFERENCES § Urgent notifications). */
export const TEXT_MAX_CHARS = 400;

/** The blocker in a Notification hook payload, or null. Only `permission_prompt` is one; `idle_prompt` never is (ISC-482). */
export function blockerFromNotification(input: { notification_type?: unknown; message?: unknown }): Blocker | null {
  if (input.notification_type !== "permission_prompt") return null;
  const text = typeof input.message === "string" && input.message.trim() ? input.message.trim() : "a tool call needs your approval";
  return { trigger: "permission", text };
}

/** The 🚨 items under a final answer's last ❓ OPEN field, marker and number stripped. Plain items are not blockers (ISC-482). */
export function criticalOpenItems(message: string): Blocker[] {
  const at = message.lastIndexOf("❓ OPEN");
  if (at < 0) return [];
  return message
    .slice(at)
    .split("\n")
    .slice(1)
    .map((l) => l.trim().replace(/^\d+\.\s+/, ""))
    .filter((l) => l.startsWith("🚨"))
    .map((l) => ({ trigger: "critical" as const, text: l.replace(/^🚨\s*/u, "").trim() }))
    .filter((b) => b.text.length > 0);
}

/** Away from this Mac: Location sees him on another device, or this Mac has been idle long enough (ISC-483). */
export function awayReason(o: { deviceKind?: string | null; idleMinutes: number | null }): string | null {
  if (o.deviceKind && o.deviceKind !== "this-mac" && o.deviceKind !== "unknown") return `on ${o.deviceKind}`;
  if (o.idleMinutes !== null && o.idleMinutes >= IDLE_AWAY_MINUTES) return `idle ${o.idleMinutes} min`;
  return null;
}

/** The project a session runs in, as {{PRINCIPAL_NAME}} would name it: LifeOS for the config root, else the directory's name. */
export function projectName(cwd: string | undefined, home = homedir(), root = claudeDirFor(process.env, home)): string {
  if (!cwd) return "a session";
  if (cwd === root || cwd.startsWith(`${root}/`)) return "LifeOS";
  return basename(cwd) || "a session";
}

function formatText(b: Blocker, project: string, home: string, da: string): string {
  const lead = b.trigger === "permission" ? `${da} is waiting on your approval in ${project}` : `${da} needs a decision in ${project}`;
  const plain = b.trigger === "critical" ? b.text.replace(/[*_`]/g, "") : b.text;
  const body = plain.split(home).join("~").replace(/\s+/g, " ").trim();
  return `${lead}: ${body}`;
}

/** One plain line for his phone: scrub the complete inputs before the Relay cap (ISC-485). */
export function composeText(b: Blocker, project: string, home = homedir(), da = getDAName()): string {
  const text = redactLabelled(formatText({ ...b, text: redactLabelled(b.text) }, redactLabelled(project), home, redactLabelled(da)));
  return text.length <= TEXT_MAX_CHARS ? text : `${text.slice(0, TEXT_MAX_CHARS - 1).trimEnd()}…`;
}

/** The dedupe key: one text per session per blocker (ISC-484). */
export function blockerKey(sessionId: string, b: Blocker): string {
  const h = createHash("sha256").update(`${sessionId}\n${b.trigger}\n${b.text}`).digest("hex").slice(0, 16);
  return `blocker:${h}`;
}

export type Deps = {
  sessionId: string;
  cwd?: string;
  mode: Mode;
  deviceKind: () => string | null;
  idleMinutes: () => number | null;
  seen: (key: string) => boolean;
  markSeen: (key: string) => void;
  credentialRefusal: (text: string) => string | null;
  writeEvent: (event: Record<string, unknown>) => unknown;
  log: (row: Record<string, unknown>) => void;
  /** Synchronous senders may signal success by returning normally. Vigil always returns its structured outcome. */
  emitLive: (text: string, key: string) => JobEmit["outcome"] | void;
  now?: () => Date;
};

export type Outcome = { key: string; outcome: JobEmit["outcome"] | "dry-run" | "duplicate" | "present" | "refused"; reason?: string };

/** Handle the blockers one hook call found. Never throws for an expected case; the caller still wraps it (ISC-487). */
export function handle(blockers: Blocker[], d: Deps): Outcome[] {
  if (blockers.length === 0) return [];
  const away = awayReason({ deviceKind: d.deviceKind(), idleMinutes: d.idleMinutes() });
  const project = projectName(d.cwd);
  const ts = (d.now ?? (() => new Date()))().toISOString();
  return blockers.map((b): Outcome => {
    const key = blockerKey(d.sessionId, b);
    const seenKey = d.mode === "dry-run" ? `dry-run:${key}` : key;
    if (d.seen(seenKey)) return { key, outcome: "duplicate" };
    if (!away) return { key, outcome: "present" };
    const home = homedir();
    const da = getDAName();
    const refused = d.credentialRefusal(b.text) ?? d.credentialRefusal(formatText(b, project, home, da));
    if (refused) {
      d.log({ ts, key, trigger: b.trigger, outcome: "refused", reason: refused });
      return { key, outcome: "refused", reason: refused };
    }
    let outcome: Outcome["outcome"];
    if (d.mode === "live") {
      const delivery = d.emitLive(composeText(b, project, home, da), key);
      outcome = delivery === undefined ? "sent" : delivery;
    } else {
      const title = `Would text: ${b.trigger === "permission" ? "approval held" : "critical decision"}`;
      d.writeEvent({
        source: "blocker-text", ts, kind: "notification", severity: "info",
        title, summary: "The session is waiting while the user is away.", privacy_class: "personal", dedup_key: key,
        meta: { dry_run: true, trigger: b.trigger, away },
      });
      outcome = "dry-run";
    }
    if (outcome === "sent" || outcome === "queued" || outcome === "claimed" || outcome === "dry-run") d.markSeen(seenKey);
    d.log({ ts, key, trigger: b.trigger, away, mode: d.mode, outcome });
    return { key, outcome };
  });
}

/** Counts for the dry-run report (ISC-488): would-send rows in the window, split by trigger. Pure. */
export function report(rows: Array<{ ts?: string; trigger?: string; outcome?: string }>, days: number, now = new Date()): { days: number; total: number; permission: number; critical: number; perDay: number } {
  const since = now.getTime() - days * 86_400_000;
  const hits = rows.filter((r) => (r.outcome === "dry-run" || r.outcome === "sent") && r.ts && Date.parse(r.ts) >= since);
  const permission = hits.filter((r) => r.trigger === "permission").length;
  return { days, total: hits.length, permission, critical: hits.length - permission, perDay: Math.round((hits.length / days) * 10) / 10 };
}
