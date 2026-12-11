// An account poll's raw error, as the words a card shows (Pulse ISA F44, ISC-1070): the raw text stays one click away.
// Pure, so tests/glow-usage.test.tsx pins it.

/** An account's binding window ("7d", "5h", "7d_opus") as plain words: "7-day", "5-hour", "7-day opus". Pure. */
export function bindingWindow(binding: string): string {
  const m = /^(\d+)\s*([hd])(.*)$/i.exec(binding.trim());
  return m ? m[1] + "-" + (m[2]!.toLowerCase() === "h" ? "hour" : "day") + m[3]!.replace(/[_-]+/g, " ").trimEnd() : binding.replace(/[_-]+/g, " ");
}

/** The binding window as the account row says it: "7-day limit is closest". Pure. */
export function bindingWords(binding: string): string {
  return bindingWindow(binding) + " limit is closest";
}

export function accountErrorWords(error: string): string {
  const e = error.toLowerCase();
  if (/\b429\b|rate.?limit|too many requests/.test(e)) return "rate-limited; the next poll tries again";
  if (/timeout|timed out|etimedout/.test(e)) return "timed out; the next poll tries again";
  if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|expired/.test(e)) return "sign-in rejected; sign in again";
  if (/\b5\d\d\b|server error|unavailable/.test(e)) return "the service had a problem; the next poll tries again";
  if (/enotfound|econnrefused|network|fetch failed/.test(e)) return "couldn't reach the service; the next poll tries again";
  return "couldn't read its limits just now";
}
