# ReceiptReport.ts — where Assay's measurements come from

A read-only report over the receipt store, run as a `Proof.ts` command. It answers two questions. How many receipts measured an output against a named ideal state (an ISA, a skill intent or the ask), and how many named only a reason? And for every intent with receipts, how often does it pass, and has it stopped measuring?

## Commands

```
bun skills/Assay/Tools/Proof.ts report [--days N] [--json]
```

- `--days N` sets the window (default 30). Receipt files older than the window by mtime are not parsed.
- The text output gives the totals by source (ISA, intent, ask, none, and `unbound` for a receipt with no ideal state at all), the reason-only share, the commonest reasons for `none`, and one row per intent: runs, pass rate, and `saturated` when the intent passed every one of at least 30 runs.
- `--json` prints the same as one object: `days`, `total`, `by_source`, `reason_only_share`, `top_reasons`, `by_intent`.
- Reference receipts (`verdict: reference`) are not outputs and are not counted.

Exit: 0 ok · 64 usage.
