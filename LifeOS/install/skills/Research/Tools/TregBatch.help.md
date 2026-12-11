# TregBatch

Rails for looping one treg endpoint over many inputs. treg bills per call, so a batch run samples first, caps every call, stops hard before a run ceiling, and reduces each result in code so raw JSON never reaches a model's context.

    bun skills/Research/Tools/TregBatch.ts --id treg.companies.search --in rows.jsonl --out results.jsonl --fields name,domain

## Input and output

- **Input** (--in): JSONL, one JSON object per line. Each object is the --data body for one call. Blank lines are ignored; a line that is not a JSON object is a usage error.
- **Output** (--out): one JSON line per call: {"input", "result", "call_id", "charged_micro", "http_status"}. result is projected to --fields when given (successful calls only; an error body is kept whole). charged_micro is millionths of a USD, summed over a retry.
- **stdout**: the sampled results, a projection line, and a final JSON summary line. Raw results of non-sampled rows never reach stdout.
- Identical rows (same keys and values, any key order) are called once.

## Flags

| Flag | Default | Meaning |
|------|---------|---------|
| --id <endpoint> | required | treg catalog endpoint id, such as treg.companies.search |
| --in <file> | required | JSONL file of request bodies |
| --out <file> | required (not with --dry-run) | JSONL results file, appended to. An existing non-empty file is refused unless --resume |
| --sample <N> | 5 | calls made before the loop; each sampled result is printed |
| --fields <a,b.c> | whole result | comma-separated dotted paths kept from each result. Output keys are the paths; a missing path is null; an array index is a number (items.0.name); a non-numeric key over an array maps across its elements |
| --ceiling <USD> | default_run_ceiling_usd from LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Treg/Config.md, else 1.00 | total this invocation may spend |
| --max-cost-per-call <USD> | 0.05 | sent on every call as the header X-Treg-Route-Max-Cost; also the worst case the ceiling check assumes for the next call |
| --resume | off | skip rows whose input hash already appears in --out |
| --dry-run | off | make no calls: print row counts and run treg catalog get <id> to show the listed price |
| --json | off | stdout is one JSON line: the summary plus a sample array |
| --call-timeout <sec> | 120 | kill a call that runs longer; it counts as a failed attempt |
| --help, -h | | print this file |

Environment: TREG_BIN names the treg binary (default treg). TREG_BATCH_CONFIG overrides the config path. TREG_BATCH_RETRY_MS overrides the 2000 ms retry wait (tests only). TREG_TELEMETRY=0 is always set on the child.

## How a run goes

1. Read rows, dedupe, drop rows already in --out when --resume.
2. Make --sample calls. Each is: treg --json call <id> --data <json> --header 'X-Treg-Route-Max-Cost: <v>', spawned with an argument array, never a shell.
3. Projected total = mean charged per sampled call x remaining rows. If projected total + spend so far exceeds the ceiling, stop (stopped_reason "projection", exit 4). The sample is kept in --out.
4. Loop the rest. Before every call, if spend so far + --max-cost-per-call would pass the ceiling, stop (stopped_reason "ceiling", exit 4). The header makes that worst case a hard bound, so the ceiling is never exceeded. Partial results stay in --out. A ceiling below --max-cost-per-call therefore stops before the first call.
5. Spend counts this invocation only; a --resume run starts its own count.

Failures: a provider 4xx other than 429 is recorded and never retried. A 429 or 5xx, or a call with no usable answer, is retried once after 2 s. A row that still fails with an answer is recorded with its status and counted failed. A row with no usable answer is not recorded (--resume retries it) and counted failed; if treg has given no usable answer at all yet in the run, the run exits 3. Rows recorded as failed are skipped by --resume; delete their lines from --out to retry them.

## Summary line

Last stdout line, JSON: rows_in, rows_unique, called, ok, failed, skipped_resume, charged_usd, ceiling_usd, stopped_reason (null, "ceiling" or "projection"), projected_usd (null before a projection). Dry runs add dry_run, would_call, listed_price. An exit 3 run adds error.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | done (all rows called or skipped; per-row failures are in the summary, not the exit code) |
| 2 | usage error: bad flag, unreadable or malformed --in, --out already has results without --resume |
| 3 | treg unavailable or not signed in |
| 4 | stopped at the ceiling or by the projection; partial results kept |
| 70 | internal bug, including a violated invariant |

## Intent-to-Flag Mapping

| User says | Flag | Effect |
|-----------|------|--------|
| "try it on a few first" | --sample 3 | fewer or more sampled calls before the loop |
| "what will this cost" | --dry-run | no calls; row counts and the catalog's listed price |
| "don't spend more than $2" | --ceiling 2 | stops with exit 4 before a call that could pass $2 |
| "never pay more than 2 cents a call" | --max-cost-per-call 0.02 | header on every call; gateway refuses costlier routes |
| "just give me the name and domain" | --fields name,domain | each result reduced to those paths |
| "keep it out of my context" | --json | stdout is one summary line plus the sample |
| "pick up where it stopped" | --resume | skips rows already in --out |
| "same list again" | (none) | duplicate rows are called once |
| "write the results to a file" | --out results.jsonl | appended, one line per call |
| "a slow call hangs" | --call-timeout 60 | kills a call after 60 s |
