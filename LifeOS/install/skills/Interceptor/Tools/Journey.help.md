# Journey.ts

Turns a recorded Interceptor flow into a journey: a bash script that replays the flow with no model, only in the pinned test profile, and exits non-zero when the page no longer matches. A journey is an ordinary Test Strategy row (`bash journeys/<name>.sh`), so Bunker runs it after each deploy and in the daily page sweep.

```bash
bun skills/Interceptor/Tools/Journey.ts save --session <monitor session id> --name <name> --expect "<text>" [--out journeys]
bun skills/Interceptor/Tools/Journey.ts save --from <plan.sh> --name <name> --expect "<text>" [--out journeys]
```

| Flag | Meaning |
|------|---------|
| `--session` | Monitor session to export with `interceptor monitor export <sid> --plan` |
| `--from` | A plan file already exported |
| `--name` | Lowercase hyphenated name; the script is `<out>/<name>.sh` |
| `--expect` | Text the page must show at the end (required; `read --text-only` must contain it) |
| `--out` | Directory for the script (default `journeys`, relative to the current directory) |

What the script does that the raw plan does not: every verb carries `--context "$INTERCEPTOR_TEST_CONTEXT_ID"` and the script exits 3 when that is empty; `tab new` becomes `open --no-reuse`; lines aimed at another tab, autonomous-fetch notes, a `navigate` straight after a click and repeated `wait-stable` are dropped; each `role:name` click or act is preceded by an exact-name check (`find` must report it at score 100); it stops on the first error and ends on the `--expect` text.

Exit: 0 written (path on stdout, warnings on stderr) · 2 usage, a `# TODO` in the plan, no `--expect`, or a plan that never opens a page · 3 the monitor export failed.
