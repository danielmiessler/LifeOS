# AS3

AS3 is the top rung of the LifeOS Maturity Model (chatbots, then agents, then assistants): the assistant LifeOS is built to become. This directory holds the outcome probes that test whether an AS3 promise is actually true on your install, instead of trusting a document or a label that says it is.

A probe looks at real artifacts (retained answers, health data, scheduled proposals, an interruption ledger, tool source) and answers one question: did the outcome the claim promises hold? A probe that cannot find its evidence fails and says why, so a capability nobody built reads red, never green.

For the thesis behind the target, see [LifeOS Thesis](../DOCUMENTATION/LifeOs/LifeOsThesis.md).

## Files

| File | What it does |
|---|---|
| `Probes.ts` | Five probes and a small command line that runs one of them. Every probe returns `{ ok, reason, observed? }`. |

## Run it

```bash
bun LIFEOS/AS3/Probes.ts <probe> [--json]
```

Exit 0 means the outcome held. Exit 1 means it did not, or the evidence to judge it does not exist. An unknown probe name prints the usage line and exits 2. Without `--json` the output is one line, `PASS` or `FAIL`, the probe name and the reason.

| Probe | The promise it tests | Reads |
|---|---|---|
| `sources` | Every retained answer carries a declared source and a stated confidence. | Knowledge notes under `LIFEOS/MEMORY/KNOWLEDGE/` |
| `health` | Health state is fresh within 24 hours, from device data rather than file age. | `LIFEOS/USER/HEALTH/current.json` |
| `week-proposals` | The coming week is read on a schedule and produces specific proposed changes. | Files under `LIFEOS/MEMORY/STATE/week-proposals/` from the last 7 days |
| `interruptions` | Proactive output stays under a stated daily ceiling. | `LIFEOS/USER/CONFIG/notifications.json` (`interruptions_per_day`) and `LIFEOS/MEMORY/OBSERVABILITY/interruptions.jsonl` |
| `confirmation` | A purchase, booking or other outbound commitment needs explicit confirmation. | Tool source in the directories listed in `LIFEOS_COMMITTING_TOOL_DIRS` (colon-separated) |

## What a pass means

A pass is narrower than it sounds, and each probe says so in its own reason line. `sources` checks that provenance is declared, not that the source supports the answer. `confirmation` is a static read of tool source for a confirmation gate; it does not run the tools, and it lists the files that carry no gate. `health` rejects a measurement day in the future, so a forged date cannot pass.

## What it writes

Nothing. Every probe only reads. Paths come from the install's own layout, so no probe is tied to one machine.
