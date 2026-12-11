/**
 * UsageLedger.ts — the one counting rule for token usage read from Claude Code transcripts.
 *
 * One API call is written to a transcript as SEVERAL JSONL records (one per content block), each carrying
 * a `usage`. Summing every record multiplies real spend. The records are streaming partials, not copies:
 * `output_tokens` grows across a call's records, so keeping only the first under-counts output. The rule is
 * the high-water mark: each record contributes only the part of a value not already counted for its
 * requestId. Idempotent for copies (a reply copied into a resumed session's file), correct for partials.
 * Records with no `requestId` count in full.
 *
 * The ledger belongs to one run, never to the module. Origin: public PR #1894, @asdf8675309 (the key);
 * moved here so TokenXray and AgentTokenRollup share one rule (public issue #2594, @xmasyx).
 */
export function makeUsageLedger() {
  const counted = new Map<string, number>();
  return {
    /** The part of `value` not yet counted for this record's call. */
    delta(o: Record<string, unknown>, field: string, value: number): number {
      const rid = o.requestId;
      if (typeof rid !== "string" || rid.length === 0) return value;
      const key = `${rid}\u0000${field}`;
      const prior = counted.get(key) ?? 0;
      if (value <= prior) return 0;
      counted.set(key, value);
      return value - prior;
    },
    /** True exactly once per call — for counting calls and events, not tokens. */
    firstRecord(o: Record<string, unknown>): boolean {
      return this.delta(o, "\u0000call", 1) === 1;
    },
  };
}

export type UsageLedger = ReturnType<typeof makeUsageLedger>;
