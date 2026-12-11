/**
 * Where Fleet's rows go (ISA ISC-24, ISC-25). Only the coordinator writes them; a machine never does. The real sink
 * calls Replay's `writeEvent()` with source "fleet" and kind "infra": a machine down, degraded or refused is `medium`
 * (Vigil's next digest), a refused head result is `high` (Vigil texts). Tests use the memory sink.
 */
import { writeEvent } from "../../REPLAY/lib/event";

export type Severity = "info" | "low" | "medium" | "high" | "critical";

export interface FleetEvent {
  what: string;
  severity: Severity;
  title: string;
  summary: string;
  dedupKey: string;
  meta: Record<string, string | number | boolean | null>;
}

export interface Sink { write(ev: FleetEvent): void }

export class MemorySink implements Sink {
  readonly rows: FleetEvent[] = [];
  write(ev: FleetEvent) { this.rows.push(ev); }
}

/** A refused row is reported on stderr and counted, never dropped silently. */
export class ReplaySink implements Sink {
  refused = 0;
  constructor(private readonly warn: (s: string) => void = (s) => console.error(s)) {}
  write(ev: FleetEvent) {
    const r = writeEvent({
      source: "fleet", ts: new Date().toISOString(), kind: "infra", severity: ev.severity,
      title: ev.title.slice(0, 140), summary: ev.summary.slice(0, 1000),
      privacy_class: "personal", dedup_key: ev.dedupKey,
      meta: { what: ev.what, ...ev.meta },
    } as never);
    if (!r.ok) { this.refused++; this.warn(`fleet: Replay refused a ${ev.what} row: ${(r as { refused?: string }).refused ?? "unknown reason"}`); }
  }
}
