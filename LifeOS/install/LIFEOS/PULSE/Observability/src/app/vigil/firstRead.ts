// Two first-install reads on /vigil. A severity chip with nothing behind it keeps its dot but dims it, so a red dot never sits
// beside a count of 0; and the status line of an install whose Vigil has never ticked says so in words instead of drawing
// "Tick –/5m · 0 of – runs in 24h", whose dashes look like values that failed to load.

export const DIM_DOT = "var(--pewter)";

/** The dot colour for a filter chip: the severity colour while something is counted, the dim colour at 0. */
export function chipDotColor(tone: string, n: number | undefined): string {
  return n === 0 ? DIM_DOT : tone;
}

/** The status line's tick clause when Vigil has never ticked; null once it has (the line then draws its tick and run counts). */
export function neverTickedWords(notStarted: boolean): string | null {
  return notStarted ? "Vigil has not ticked yet" : null;
}
