# Airlock — Cloudflare credential-scoped cf runner

**Single purpose.** Run one cf CLI command with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` read from `~/.claude/.env` and injected into that child process only. The parent shell is untouched. The verb allowlist is hard-coded; anything outside it exits 2 and points back to the Deploy intent.

**Not a generic wrapper.** If you want to call it from outside the Deploy, Query or Troubleshoot intents, the intent needs a new branch, not a bigger allowlist.

## Usage

```bash
bun ~/.claude/LIFEOS/TOOLS/Airlock.ts <cf args>        # a leading "cf" is accepted and ignored
bun ~/.claude/LIFEOS/TOOLS/Airlock.ts deploy [--dry-run] [--prebuilt] [--message <why>] [--direct "<reason>"] [--appeal "<why a blocker is wrong>"]
bun ~/.claude/LIFEOS/TOOLS/Airlock.ts secret put NAME --name <worker> [--from-env [ENV_KEY]]
```

## Allowed verbs

`analytics`, `auth`, `build`, `cache`, `d1`, `deploy`, `dns`, `kv`, `observability`, `observability-default`, `pages`, `queues`, `r2`, `secret`, `vectorize`, `workers`, `zero-trust` (Access and the two org/identity-provider list reads only), `zones`

## Behavior worth knowing

- **Two Cloudflare accounts.** A project deployed to another account (a client's) can put an `airlock.json` at its root: `{ "credentials": { "token": "CLOUDFLARE_CLIENT_API_TOKEN", "account": "CLOUDFLARE_CLIENT_ACCOUNT_ID" } }`. Airlock then reads those two names from `.env` and hands the values to cf as `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, so every check in the run uses the same account. Only `CLOUDFLARE_*` names are accepted, a named pair that is missing from `.env` stops the run rather than falling back to the default pair, and a project with no `airlock.json` reads the default names exactly as before (public discussion #3082).
- `secret put` becomes `cf workers secrets update`, with the value sent in the request body on stdin (`--body @/dev/stdin`). The value is never an argument, never printed, and never returned. `--from-env` reads it from `.env`; otherwise it comes from Airlock's stdin. `--dry-run` is refused for every `secret put`, before stdin or any credential is read, because cf's dry-run prints the body.
- A non-dry-run `deploy` or `pages deploy` first runs `LIFEOS/TOOLS/Review.ts` on the deploying directory; exit 1 stops the deploy. `--appeal` is forwarded to it: under the principal's ship approval it sends a blocked review's blockers to a second lab (predeploy-review ISC-81).
- The test step (`AirlockStage.ts`): a deploy of a Worker that is already live, from a directory with an `ISA.md`, uploads the new version with no traffic and adds it to the deployment at 0%. It then runs the ISA's asserts against that version, with every `curl` carrying the `Cloudflare-Workers-Version-Overrides` header (a curl row using `-q` or `--disable` skips `.curlrc`, so it does not reach the hidden version). A marker request with the same header goes to a curl-row host this Worker serves (named in its config, or its workers.dev host) just before and just after the asserts, and Workers Logs must show one served by the new version: a pass with no marker seen is reported unverified, a fail with none seen counts no row as old backlog, and if only the after-marker reached it the asserts run again. That proof waits up to 45 s after the after-marker for the logs (they lag 20 to 25 s); the before-marker's delay overlaps the asserts. A row fails "already on live" only when reach is proven and the row's ISA line is unchanged since the commit that shipped the live version (the deploy ledger's `head`). A failing row under an unticked criterion describes work not built yet, so it never blocks either. A pass promotes that exact version id and applies triggers. A fail leaves the live version serving everything, takes the new one out of the deployment, and exits 1. Unresolved rows are not a fail: the version is promoted, reported as unverified, and never rolled back. If the probes after promotion fail, Airlock rolls back to the previous version and writes a Replay event that texts the principal. It refuses to stage a Worker whose preview URLs are on, or one that is live as a split of two versions, or one whose deployment changed since Airlock read it. The step adds about 16 s for the upload, the switch and the settle waits, plus the log delay after the after-marker (20 to 25 s, whatever the asserts' length), plus one more assert run when the new version took over mid-test (measured 2026-10-29).
- A first deploy (nothing live yet) skips the test step, and so does `--direct "<reason>"`. That flag is the principal's call, for an upload `versions create` can't carry, such as a Durable Object migration. The ledger's `stage` field records which happened and why.
- Every cf call runs the pinned `CF_PACKAGE` from its installed bin under `~/.cache/lifeos/cf` (`CfBin.ts`), never through `bunx` and never the global `cf`.
- A real deploy, success or failure, appends one line to `LIFEOS/MEMORY/STATE/deploys.jsonl` and records the Ledger estate event through `LIFEOS/TOOLS/LedgerDeployEvent.ts`; a failed Ledger record only warns.
- Exit code mirrors cf's. Two exceptions: 10 means a version is live but a check after the deploy failed, and 1 also covers a deploy refused at the test step or rolled back. Probes whose only open rows are manual or gated ones awaiting evidence do not fail: the deploy exits clean and reads unverified. After a real deploy that is live and not rolled back, Airlock also runs the ISA's page-driving rows as a report; a page row never rolls a deploy back. `--prebuilt` (a Build Output tree uploaded as is) scopes the review from the bundle's provenance and stops the deploy if the output changed after that review was scoped.

## Why this shape

1. **Raw `cf` from the agent shell** runs on whatever token the shell exports (for example a shell profile that exports `.env`) or on a stale OAuth login, outside Airlock's allowlist, code review and post-deploy probes.
2. **`source ~/.claude/.env` in the shell** leaks every secret into every later child process.
3. **A generic credential wrapper** gives prompt injection a one-call path to the whole Cloudflare API.

Discovery commands (`cf cli search`, `cf schema`, `--help`) need no credentials and run as plain `cf`.
