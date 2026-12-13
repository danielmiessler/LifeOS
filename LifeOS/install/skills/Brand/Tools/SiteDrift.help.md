# SiteDrift.ts

Evidence for the UpdateSite intent. It reads `## Site pages`, `## Variables` and `## Retired names` from the Brand config and reports, for the site in `$BLOG_REPO`: pages the build has that the config does not register, registered sources that are gone, and for every living page what moved since it last changed. It changes nothing on the site; it does run `git fetch` in `$BLOG_REPO`.

It reads the published copy of the site: the remote's default branch, fetched first, through `LIFEOS/TOOLS/lib/RemoteTree.ts`. What Cloudflare serves can still differ (a deploy that went live and failed to push); the deploy ledger records that. A checkout that is behind its remote, or that holds an uncommitted edit, is never the evidence. A repo with no remote is read at its last commit. The report's `read` field (and the first line of the text report) names the copy that was read.

| Flag | Effect |
|------|--------|
| (none) | human-readable report |
| `--json` | the same facts as JSON |
| `--page <path>` | one registered page, by its Page cell (`/ideas`) |
| `--links` | also probes every link on each living page twice: `deadLinks` answered 404 or 410, or had no DNS record, both times; `otherLinks` refused a bot (403, 429, 5xx, 999) or timed out, and are not dead |
| `--strict` | exit 3 when a page has no row or a row's source is gone |
| `--no-feed` | skip the blog feed |
| `--worktree` | read the files as they sit on disk, uncommitted edits included (a tree a run is editing) |
| `--repo <dir>` | read another checkout of the same site in place of `$BLOG_REPO` |
| `--ref <ref>` | read this git ref |
| `--no-fetch` | skip the fetch; with `--no-feed`, no network at all |
| `--max-stamp-days <n>` | age past which a dated claim is listed (default 60) |
| `--surfaces <file>`, `--feed-file <file>`, `--now <iso>` | test seams |

Per living page: `lastChanged` (newest git date of its sources), `truthNewer` (truth-source files changed since), `postsSince` and `posts` (feed items published since), `retired` (retired names on the page), `staleStamps` (dated claims such as "as of July 2026" older than the limit), and with `--links` `deadLinks` and `otherLinks`. Every registered text source is read, data files (`.ts`, `.json`, `.vue`) included.

Exit codes: 0 report written · 1 config missing or invalid, or a git read failed · 3 (`--strict`) unregistered page or missing source · 4 the fetch failed, so the remote ref may be stale (the report is still written; `--no-fetch` accepts it).

Every line is a lead to read against the page, never a verdict.
