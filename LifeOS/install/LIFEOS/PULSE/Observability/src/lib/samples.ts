/**
 * Reading a sampled answer (Pulse ISA F67, ISC-1326). `apiFetch` lays a shipped sample over a source the reader never set
 * up; pages draw it with a SampleMark, and every count, rollup or freshness that spans sources reads through `own()`, so
 * a sample is never counted as the reader's own.
 */
import type { SampleTag } from "../../../samples/registry";
import { isSampleEntry } from "../../../lib/scaffold";

export type { SampleTag };

/**
 * True when one row's text is a placeholder the shipped scaffold seeded (`(sample) …`). A source the reader has set up can
 * still hold some of these beside their own rows; they are the template's, never the reader's, and no SampleMark covers
 * them, so a page drops them from a set-up source's display. One rule, shared with the daemon's `scaffoldOnly()`.
 */
export function isScaffoldRow(text: unknown): boolean {
  return typeof text === "string" && isSampleEntry(text);
}

type Sampled = { sample?: SampleTag | null; observerSample?: SampleTag | null; samples?: Record<string, SampleTag> | null; configured?: unknown };

/** The reader's own answer, or null when the whole answer is a sample. */
export function own<T>(d: T | null | undefined): T | null {
  if (d == null) return null;
  return (d as Sampled).sample ? null : d;
}

/**
 * The sample tag on a whole answer, or null. Observer mode's in-place fill (Pulse ISA F73) tags a real answer whose values
 * a sample partly stands in for with `observerSample`; it reads here too, so every mark follows the fill, while `own()`
 * keeps such an answer the reader's own for counting.
 */
export function sampleOf(d: unknown): SampleTag | null {
  return d && typeof d === "object" ? ((d as Sampled).sample ?? (d as Sampled).observerSample ?? null) : null;
}

/** The sample tag on one part of a composite answer (Today's `samples[part]`), or null. */
export function partSample(d: unknown, part: string): SampleTag | null {
  return d && typeof d === "object" ? ((d as Sampled).samples?.[part] ?? null) : null;
}

/** True when a source was never set up and no sample stands in for it: draw the setup state. */
export function notSetUp(d: unknown): boolean {
  return !!d && typeof d === "object" && (d as Sampled).configured === false && !(d as Sampled).sample;
}
