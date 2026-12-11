// The Life page's Telos card counts what the TELOS page counts. The TELOS overview treats a section that holds only
// the shipped "(sample)" entries as not written yet, so the card leaves those out too (Pulse ISA ISC-950).

export type TelosEntry = { heading?: string; body?: string };

const SAMPLE = /^\(sample\)/i;
const BARE_ID = /^[A-Z]{1,2}\d+[a-z]?$/;

/** The entries the reader wrote: a shipped sample entry is not theirs. */
export function ownEntries<T extends TelosEntry>(entries: readonly T[] | undefined | null): T[] {
  return (entries ?? []).filter((e) => !SAMPLE.test((e.body ?? "").trim()) && !SAMPLE.test((e.heading ?? "").trim()));
}

/** The words to show for an entry: its heading, unless the heading is only its id ("M0"), then its body. */
export function entryText(e: TelosEntry): string {
  const heading = (e.heading ?? "").trim();
  return heading && !BARE_ID.test(heading) ? heading : (e.body ?? "").trim() || heading;
}
