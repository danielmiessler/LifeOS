/**
 * A count and its noun in agreement (Pulse ISA F67, wave 9: "1 sections", "1 findings", "1 accounts" drew on first-boot
 * pages). Every page that writes "<n> <thing>" takes its words from here, so one never reads "1 sections" or "0 section".
 *
 *   countWord(1, "section")            → "1 section"
 *   countWord(3, "section")            → "3 sections"
 *   countWord(1200, "entry", "entries") → "1,200 entries"
 *   noun(2, "person", "people")        → "people"
 */

/** The noun alone, singular for exactly one and plural for every other count (0, 2, 1.5, -1). */
export function noun(n: number, one: string, many: string = one + "s"): string {
  return n === 1 ? one : many;
}

/** The count written with en-US grouping, then its noun in agreement. */
export function countWord(n: number, one: string, many: string = one + "s"): string {
  return `${n.toLocaleString("en-US")} ${noun(n, one, many)}`;
}
