# OsintLookup.ts

Keyless public-records lookups for OSINT work: sanctions screening, SEC filers, legal-entity ownership, court dockets, nonprofit filings, federal contracts, web-archive history and foreign-agent registrations. One public source per subcommand, no API key or account anywhere. Every record carries a `source_url`; a source that fails is reported as `<source>: NOT CHECKED (<reason>)`, never as an empty clean result.

```bash
bun ~/.claude/skills/Research/Tools/OsintLookup.ts sanctions "<name>" [--threshold 80] [--refresh]
bun ~/.claude/skills/Research/Tools/OsintLookup.ts sec <company|ticker|CIK> [--form 10-K] [--refresh]
bun ~/.claude/skills/Research/Tools/OsintLookup.ts lei "<legal name>|<LEI>"
bun ~/.claude/skills/Research/Tools/OsintLookup.ts courts "<query>"
bun ~/.claude/skills/Research/Tools/OsintLookup.ts nonprofit "<name>|<EIN>"
bun ~/.claude/skills/Research/Tools/OsintLookup.ts contracts "<recipient>"
bun ~/.claude/skills/Research/Tools/OsintLookup.ts history <url|domain>
bun ~/.claude/skills/Research/Tools/OsintLookup.ts fara "<registrant name>" [--threshold 80] [--refresh]
bun ~/.claude/skills/Research/Tools/OsintLookup.ts help [--json]
```

Every command also takes `--json`, `--limit N` and `--timeout S`. Multi-word queries may be quoted or left unquoted.

| Command | Source and endpoint | What comes back |
|---------|---------------------|-----------------|
| `sanctions` | OFAC Sanctions List Service `SDN.CSV` and `ALT.CSV` exports (`sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/`), cached for a day under the OS temp dir | `sdn_candidate` rows: score, SDN entry id (`ent_num`), name, type, programs, whether the hit was the primary name or an alias; `source_url` is the entry's page on `sanctionssearch.ofac.treas.gov` |
| `sec` | `www.sec.gov/files/company_tickers.json` (cached a day) and `data.sec.gov/submissions/CIK##########.json` | one `company` row (CIK, name, tickers, SIC, former names), recent `filing` rows (form, date, accession, document URL), and other name candidates as `company_candidate` |
| `lei` | GLEIF `api.gleif.org/api/v1/lei-records` (legal-name filter or LEI), then `/{direct,ultimate}-parent` and, when there is none, `/{direct,ultimate}-parent-reporting-exception` | `lei_entity` rows (re-ranked by name score); for the top match a `lei_parent`, `lei_parent_exception` (e.g. `NATURAL_PERSONS`) or `lei_parent_none` row per relation |
| `courts` | CourtListener `www.courtlistener.com/api/rest/v4/search/?type=r` (anonymous) | `docket` rows: case name, court, date filed, docket number, docket URL; the total match count is in `notes` |
| `nonprofit` | ProPublica Nonprofit Explorer `projects.propublica.org/nonprofits/api/v2/search.json` and `/organizations/{ein}.json` | one `nonprofit` row, its latest `nonprofit_filing` rows newest first (form, revenue, expenses, assets; PDF URL as `source_url`), other search hits as `nonprofit_candidate` |
| `contracts` | USAspending `api.usaspending.gov/api/v2/recipient/` and `/api/v2/search/spending_by_award/` (POST, contract award types A–D) | `recipient` rows (name, UEI, parent/child level, amount) and the largest `award` rows (award id, amount, agency, start date, award page URL) |
| `history` | Wayback Machine CDX `web.archive.org/cdx/search/cdx` | a `capture_summary` row for the exact URL (count, capped at 2000; first and last capture) and `archived_url` rows: the first N distinct URLs under the domain (subdomains included) or URL prefix, in CDX key order |
| `fara` | DOJ FARA eFile `efile.fara.gov/api/v1/Registrants/json/{Active,Terminated}` (cached a day) and `/ForeignPrincipals/json/{Active,Terminated}/{reg_number}`, paced at one request per 2.1s (FARA asks for at most five per ten seconds) | `fara_registrant` rows (score, registration number, name, status, registration and termination dates) and each match's `fara_principal` rows (foreign principal, country, registered and terminated dates). Registrant names only: the API has no foreign-principal name search |

| Flag | Effect |
|------|--------|
| `--json` | one JSON object on stdout: `command`, `query`, `status` (`results`, `no_results`, `not_checked`), `checked`, `not_checked` (each with `source`, `scope`, `reason`, `message`), `records`, `notes`, `generated_at` |
| `--limit N` | rows per list, 1–100 (defaults: sanctions 10, sec 10, lei 5, courts 10, nonprofit 5, contracts 5, history 20, fara 5) |
| `--timeout S` | per-request timeout in seconds, 1–300, overriding the per-source default (OFAC and Wayback 60s, FARA 40s, USAspending 30s, others 20s) |
| `--threshold N` | sanctions and fara: minimum match score 50–100 (default 80) |
| `--form F` | sec only: keep filings of one form type, e.g. `10-K`, `8-K`, `4` |
| `--refresh` | sanctions, sec and fara: bypass the one-day cache |
| `-h`, `--help`, `help` | usage; `help --json` prints the command catalog |

## Reading the results

- **Sanctions hits are candidates, never identifications.** The match is fuzzy over primary names and aliases (order-insensitive, diacritics and legal-form words ignored, one typo tolerated per name part). Confirm date of birth, nationality and identifiers in the SDN entry before treating a candidate as the person or entity. Only the SDN list is covered, not OFAC's consolidated non-SDN lists.
- `sec` name lookups search `company_tickers.json`, which lists companies with a ticker. For any other filer pass its CIK.
- A court docket matched on a party name is not proof it concerns the same person or entity.
- USAspending's recipient amount is its recipient-list figure for contracts; the API contract does not state the period it covers.
- A partial failure keeps what was found: for example, `lei` returns the entity with `GLEIF direct parent: NOT CHECKED (...)` when only the parent call failed.

## Environment

`OSINT_SEC_USER_AGENT` declares the contact User-Agent SEC's fair-access policy requires, as `"<name or org> <contact email>"`. Without it, the tool reads a `SEC_USER_AGENT: <name or org> <contact email>` line from `${CLAUDE_CONFIG_DIR:-~/.claude}/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Research/Config.md` when that file exists. With neither, `sec` returns `SEC EDGAR: NOT CHECKED (no declared contact User-Agent)` with exit 3 and sends nothing to SEC. The other sources get a generic descriptive User-Agent.

## Politeness

Requests run one at a time, each with a timeout. A 429 or 5xx gets exactly one retry after a short backoff (Retry-After honoured between 1 and 10 seconds, 2 seconds otherwise); a timeout, network error or other 4xx is not retried. The OFAC lists and SEC's ticker file are cached for a day under the OS temp dir (`osint-lookup-cache/`), and a body is validated before it is cached.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | results (possibly with some parts NOT CHECKED, listed in `not_checked`) |
| 1 | no results, and every source was checked |
| 2 | usage error |
| 3 | source unavailable: nothing found and at least one source or part NOT CHECKED (network error, timeout, 429, 5xx, unexpected response shape, missing SEC User-Agent) |
| 70 | internal error (a bug; stack trace on stderr) |
