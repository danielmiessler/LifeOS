// The word at the top right of /vigil: whether the page's own read is current. It describes the page's polling, not Vigil,
// so on an install where Vigil has never ticked it must not say "live" beside a page that says Vigil is not running.

export interface LiveReadWords {
  /** "live" | "not updating" | "not started". */
  state: "live" | "late" | "not-started";
  /** The word drawn. */
  word: string;
  /** The verb before the age: the page "read" Vigil's answer, or "checked" an install that has nothing to read yet. */
  verb: string;
}

export function liveReadWords({ late, notStarted }: { late: boolean; notStarted: boolean }): LiveReadWords {
  if (late) return { state: "late", word: "not updating", verb: "read" };
  if (notStarted) return { state: "not-started", word: "not started", verb: "checked" };
  return { state: "live", word: "live", verb: "read" };
}
