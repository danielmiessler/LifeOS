/**
 * Input coverage (Replay ISA F21, ISC-415): every live input source, the stream it writes, and whether Vigil reads that
 * stream. An input source is what arrives from people and the world (a text, a mail) as opposed to what LifeOS does;
 * a stream declares the sources it carries in `streams.ts` (`inputs: { <source>: <reader file> }`).
 *
 * Every answer comes from a declaration, never a list kept here:
 *   - which sources exist, and which reader writes each: the `inputs` of each stream in Replay's registry;
 *   - whether the source is live: the Census component whose roots hold the reader (LIFEOS/CENSUS/systems.json) is
 *     `live` or `building`; a reader no component owns counts as live, so an unregistered reader cannot hide;
 *   - whether Vigil reads it: the Census `vigil` component declares `{ rel: "reads", to: "stream:<name>" }`.
 * A live source whose stream Vigil does not read is `unread`, and `/ic input-coverage` fails on it, as it does on a
 * declared reader file that is missing. Rows on the record are counted only on request (`rows: true`), by `kind`, which
 * a source's rows carry as the source name.
 *
 * Read-only. Imports nothing from LIFEOS/VIGIL (the record never depends on its reader).
 *
 * @version 1.0.0.0
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Register, SystemEntry } from "../../CENSUS/systems";
import type { StreamDef } from "./types";

export const VIGIL_KEY = "vigil";
const LIVE_STATES = new Set(["live", "building"]);

export interface InputSourceRow {
  source: string;
  stream: string;
  reader: string;
  reader_exists: boolean;
  /** The Census component whose roots hold the reader, or null when none does. */
  system: string | null;
  state: string | null;
  live: boolean;
  vigil_reads: boolean;
  /** Rows of this source on this machine's record in the window, when counted. */
  rows?: number;
  last?: string | null;
}

export interface InputCoverage {
  sources: InputSourceRow[];
  /** Live sources whose stream Vigil does not read. */
  unread: InputSourceRow[];
  /** Declarations that cannot be checked: a missing reader file, a Census register with no vigil component. */
  problems: string[];
}

/** The live component whose roots hold `path` (a LIFEOS/… file), or null. Retired components own nothing. */
export function ownerOf(path: string, systems: readonly SystemEntry[]): SystemEntry | null {
  for (const s of systems) {
    if (!s || s.state === "retired" || !Array.isArray(s.roots)) continue;
    if (s.roots.some((r) => path === `LIFEOS/${r}` || path.startsWith(`LIFEOS/${r}/`))) return s;
  }
  return null;
}

/** The streams Vigil declares it reads in the Census register. */
export function vigilReads(register: Register): Set<string> {
  const vigil = register.systems.find((s) => s?.key === VIGIL_KEY);
  return new Set((vigil?.links ?? []).filter((l) => l?.rel === "reads" && typeof l.to === "string" && l.to.startsWith("stream:")).map((l) => l.to.slice("stream:".length)));
}

/** Pure: the coverage of every declared input source against a register. `exists` says whether a reader file is there. */
export function inputCoverage(register: Register, streams: Record<string, StreamDef>, exists: (rel: string) => boolean): InputCoverage {
  const reads = vigilReads(register);
  const problems: string[] = [];
  if (!register.systems.some((s) => s?.key === VIGIL_KEY)) problems.push("the Census register has no vigil component, so no stream counts as read");
  const sources: InputSourceRow[] = [];
  for (const [stream, def] of Object.entries(streams).sort(([a], [b]) => a.localeCompare(b))) {
    for (const [source, reader] of Object.entries(def.inputs ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const owner = ownerOf(reader, register.systems);
      const readerExists = exists(reader);
      if (!readerExists) problems.push(`${source} on ${stream}: reader ${reader} does not exist`);
      sources.push({
        source, stream, reader, reader_exists: readerExists,
        system: owner?.key ?? null, state: owner?.state ?? null,
        live: owner === null || LIVE_STATES.has(owner.state),
        vigil_reads: reads.has(stream),
      });
    }
  }
  return { sources, unread: sources.filter((s) => s.live && !s.vigil_reads), problems };
}

/** The coverage of this tree: its Census register and Replay's registry, optionally with each source's recent rows. */
export async function inputCoverageLive(root: string, opts: { rows?: boolean; days?: number } = {}): Promise<InputCoverage> {
  const { loadRegister, REGISTER_REL } = await import("../../CENSUS/systems");
  const { allStreams } = await import("../streams");
  const cov = inputCoverage(loadRegister(join(root, REGISTER_REL)), allStreams(), (rel) => existsSync(join(root, rel)));
  if (opts.rows) {
    const { scanEach } = await import("./record");
    const days = Math.max(1, opts.days ?? 7);
    const fromDate = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const streamNames = [...new Set(cov.sources.map((s) => s.stream))];
    // Counted a row at a time: a week of some streams is more than memory should hold (ISC-552).
    const seen = new Map<string, { n: number; last: string }>();
    scanEach({ streams: streamNames, fromDate }, (r) => {
      const k = `${r.stream}\t${r.kind ?? ""}`;
      const e = seen.get(k);
      if (e) { e.n++; e.last = r.ts; } else seen.set(k, { n: 1, last: r.ts });
    });
    for (const s of cov.sources) {
      const e = seen.get(`${s.stream}\t${s.source}`);
      s.rows = e?.n ?? 0;
      s.last = e?.last ?? null;
    }
  }
  return cov;
}
