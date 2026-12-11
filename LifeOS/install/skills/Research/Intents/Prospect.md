# Prospect

A ranked list of targets nobody named yet (likely customers, sponsors, partners, creators, hiring companies, open roles) or an existing list enriched, each row carrying the evidence that put it there and what it cost to find.

## Ideal State

- The run starts from a profile stated in one line before the first paid call: who fits (industry, size, region, technology, stage, role), what signal shows they are ready now (hiring for a role, running ads, raised recently, using a tool, posting about a problem), and how many rows are wanted.
- Every row names the target, why it fits the profile, the buying or readiness signal with its date, and the record or source each rests on; a row with no evidence is cut, never padded in.
- Rows are ranked by fit and signal strength, and the ranking rule is stated in one line.
- People in rows appear only in their public role (title, company, public profile URL), plus a public work email when the principal asked for contact points.
- Duplicates across sources are merged by domain or profile URL before ranking, and rows already on our lists (the Influence roster, Vera, the People store) are marked as known.
- The answer states the total charged and the cost per kept row.
- The list is saved as JSONL and CSV under `LIFEOS/MEMORY/RESEARCH/<yyyy-mm>/<yyyy-mm-dd>_<topic>/`, so the next run can resume, refresh or extend it.
- Enrichment of a list we hold (who are these people, what companies) sends only the identity fields each endpoint needs and stores the answers where `../Rules.md` § Vendors and data says.

## Anti-criteria

- Never sends a vendor anything that says the list is ours or what it is (customers, subscribers, contacts, buyers, a file or batch name that says so).
- Never finds or returns a personal phone, personal email or home address.
- Never sends a message, connection request or email to anyone on the list.
- Never runs a paid loop without a sample first and a cap on every call.

## Inputs

- The profile (or the list to enrich), the count wanted, and the use (sales outreach, sponsor pitch, partnership, a friend's job search), which decides the signals that matter.

## Safety gates

- Spend over `default_run_ceiling_usd` in the Treg Config waits for the principal's yes with the sample and the projected total (`../Rules.md` § Stops, 4).
- Stops 1, 5 and 6 in `../Rules.md` § Stops.

## Tool contract

Endpoints and prices: `../Sources.md` § Which path wins and § Companies, people and markets. Every loop over more than a handful of inputs runs through the batch tool:

```bash
bun skills/Research/Tools/TregBatch.ts --id <endpoint> --in <rows.jsonl> --out <results.jsonl> \
  [--sample 5] [--max-cost-per-call 0.05] [--ceiling <usd>] [--fields a,b.c] [--resume] [--dry-run] [--json]
```

Exit 4 means it stopped on the projection or the ceiling with partial results kept; the sample and projection it printed are what the principal sees with the ask.

### Intent-to-Flag Mapping

| The principal says | Path | Flags |
|--------------------|------|-------|
| "find companies like X", "customers who fit" | `treg.companies.search`, then `predictleads.technologies.users` for a stack | `--fields name,domain,size,industry` |
| "who is hiring for", "companies hiring AI engineers" | `treg.companies.jobs.search` | `--fields company,title,posted,url` |
| "who is running ads", "sponsor prospects" | `meta-ad-library.meta-ads.library.search` (free), Google and TikTok ad rows, YouTube channel sponsorship mentions | `--sample 3` |
| "decision makers at", "who should I talk to" | `treg.people.search`, `getleadsio.people.decision_makers` | `--fields name,title,linkedin_url` |
| "with work emails" | `treg.people.email.find` on the kept rows only | `--max-cost-per-call 0.01` |
| "enrich this list", "who are these people" | the identity endpoint that fits the fields held | `--resume` for long lists |
| "contract roles", "jobs for a friend" | `treg.companies.jobs.search`, the companies' public boards, Hacker News "Who is hiring" threads | `--fields title,company,rate,remote,url` |
| "just check what it would cost" | any of the above | `--dry-run` |

## Gotchas

- treg's cheap Google SERP routes drop `site:` and `-site:` operators; operator-heavy discovery goes through WebSearch with `allowed_domains`.
- A routed call bills on a miss and defaults to a one-dollar hold; the batch tool's per-call cap is what keeps a broken query cheap.
- `fetchinio.linkedin.user.posts` returns authored posts only and repeats posts across pages; dedupe by activity id.
- Routed `treg.companies.jobs.search` by domain alone bills $0.04 a call through PredictLeads even when it returns no job, so empty rows still cost. Search postings by title and join them to the company list, or check the company's own job board.
- Vendor industry tags are loose: a cybersecurity search returned a data-center operator, a consultancy, a tech magazine and a subsidiary carrying its parent's headcount. Each row's fit is confirmed from the company's own site before it is ranked.
- An identity run bills per name looked up, matched or not; price a full list with `--dry-run` before running it.

## Output format

```
Profile: <one line>   Ranked by: <one line>   Rows: <kept> of <found>   Cost: $<total> ($<per row>)

| # | Target | Fit | Signal (date) | Contact in role | Sources |
|---|--------|-----|---------------|-----------------|---------|

Known already: <rows already on our lists>
Not checked: <sources not reached, with reasons>
Saved: <path to the JSONL and CSV>
```

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.
- suite: research-find
