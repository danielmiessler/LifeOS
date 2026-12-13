# SecurityAudit

Run the full security audit, or read the latest one, and answer "how exposed am I right now?".

## Ideal State

- The principal gets one line first: open critical and high findings, coverage, and the direction since the last audit, taken from the report's `Exposure:` line.
- Then what changed and which finders did not run.
- Every number comes from a report written this run or named by its date, never from memory.

## Anti-criteria

- Never reports a count as complete when the report marks the comparison incomplete.
- Never shares targets or evidence outside the terminal; only counts and entry ids leave it.
- The audit orchestrator never writes the Achilles registry, the estate register or TELOS itself. Findings land only through a finder under its own source (the comprehensive run's legs are the manifest's `threatmodel` finder), a risk changes through the RiskRegister intent, and a finding closes through `achilles close`.
- A comprehensive run never launches penetration-testing tools, scans, exploits, or changes an asset, and never prints a secret value.

## Comprehensive run (`sa`)

`/sa` asks for the whole system, so it covers what the scheduled finders cannot reach on their own. Done looks like:

- Every `run` finder in the manifest ran through the full workflow, and its report exists before the reply.
- The manifest's `threatmodel` finder (mode `manual`) ran in this session: injection surfaces from `Estate.ts injection` ranked by what the reader can do, and register rows overdue or past their review date from `RiskRegister.ts list`.
- The harness's own defenses were measured live: `SecretCanary.ts` against its doors and `Secrets.ts status` to check whether the `.env` is sealed. For each configured Git repository, verify its `pre-push` and `pre-commit` hooks and scan its history for secrets using the history-audit tool named in this skill's USER `PREFERENCES.md`, if configured.
- The security-bearing code in `~/.claude` (hooks and guards, send gates, the Relay bridge, deny rules in `settings.system.json`) got one independent read-only audit from another vendor's lane (Astra `MODE: audit`, or Neon when Astra is down), briefed with this Ideal State and Anti-criteria.
- Each concrete weakness the legs found is filed once in Achilles (`--source threatmodel`, with a `risk_ref`), and each new standing risk lands in the register through the RiskRegister intent.
- The reply opens on the report's `Exposure:` line, then lists each leg as ran, failed or skipped with its reason. Name each finder skipped by its manifest mode and any app code outside the code-sweep targets as uncovered.
- A full run takes about an hour, mostly code-sweep, so the ETA is said up front and the in-session legs run while the workflow does.

## Tool contract

- Full run: `bun LIFEOS/WORKFLOWS/workflow.ts run security-audit --json`. It runs every finder in `LIFEOS/USER/SECURITY/AUDIT/finders.json` in turn, then writes the report under `LIFEOS/USER/SECURITY/AUDITS/` and emits to Vigil. The same workflow runs weekly on its own (`com.lifeos.wf.security-audit`).
- Plan only: `bun LIFEOS/TOOLS/SecurityAudit.ts run --dry-run --json` lists the finders and which of them run now.
- Latest report: the newest `*.md` in `LIFEOS/USER/SECURITY/AUDITS/`, with its `.json` summary beside it.

## Gotchas

- Coverage is finders that ran over every finder in the manifest. A skipped finder (continuous, manual, unbuilt) lowers it on purpose.
- The report is private (USER tree).
