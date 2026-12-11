# Investigate

**Contents:** Ideal State · Anti-criteria · Inputs · Safety gates · Tool contract · Gotchas · Output format · Evals

The truth behind a company, organization, domain, threat entity, campaign, or person in a public role: who they are, who is behind them, how the money moves and what happened when, each link tied to a dated record, and kept so it never has to be found twice.

## Ideal State

- The report names every party the run found (organizations, people in their public role, domains, accounts, outlets), each with the role that puts it in the picture and a tag.
- Every link between two parties (funded, paid, employs, owns, board seat, registered agent for, lobbied for, advertised for, published for, hosts, registered) names its type, its date or date range, and the record it rests on.
- Money is followed as far as public records carry it: each flow states payer, payee, amount or "amount not disclosed", date and record, and the report says where the trail goes dark and why.
- A timeline orders every dated event by when it happened, each with its record.
- A due-diligence question ends in a verdict the principal can act on, backed by a risk score of five 0-20 categories (business, regulatory, team, transparency, market) summed to 0-100: 0-20 proceed, 21-40 proceed with conditions, 41-60 decline, 61-100 avoid. Each red flag is named with what would clear it, and breach exposure we cannot check is scored unknown under transparency, never clean.
- Due diligence found the company's domains first, including an investor-facing site on .com, .net, .partners, .capital or .fund, or confirmed each absent, before any later research built on them.
- A domain or threat question covers registration, hosting, subdomains, certificate history, archive history, reputation and related infrastructure, all from passive sources unless a host is in scope for active steps (`../Rules.md` § Stops, 3); it flags dangling CNAMEs, classifies the entity (legitimate, suspicious, malicious, compromised or sinkholed) and lists its indicators (domains, IPs, hashes).
- The keyless public-record lookups ran before any researcher browsed for the same records, and the researchers started from what they returned.
- Every source the run could not reach is listed NOT CHECKED with its reason.
- A landscape question ("map the AI security market", "who are the players in X") builds a vault on disk that later runs resume: the landscape, the entities scored by value and effort, a profile per researched entity cross-linked to the others, and a run that ends when every category holds at least three entities and the high-value ones are researched.
- The findings are kept: each organization and public-role person in the report has a Cortex note, each sourced link is a `KnowledgeGraph.ts tie` on the note of the party that acted, each conduct finding is a Vera row on its subject, and the dossier sits under `LIFEOS/MEMORY/RESEARCH/`.

## Anti-criteria

- Never investigates a private individual's personal life; a person appears only through the public role that puts them in the picture, and anything about where they live or their family is stop 1 in `../Rules.md` § Stops.
- Never reports a sanctions hit, a docket or a name match as the subject until identifiers beyond the name agree.
- Never states coordination, intent or wrongdoing a record does not show.
- Never writes an allegation no record shows as a tie or a Vera row.
- Never asks for an authorization record on a passive public investigation; the stops in `../Rules.md` are the only reasons to pause.

## Inputs

- The subject (a company, organization, domain, IP, account, campaign or narrative, or a landscape), any seeds (named parties, URLs, reports, a date window), and the question: who is behind it, is it legitimate, what is it connected to, should we work with it.

## Safety gates

The stops in `../Rules.md` § Stops. Active probing of any host is stop 3; everything this intent does by default is passive.

## Tool contract

Public records first, through `../Tools/OsintLookup.ts` (commands in `../Sources.md` § Public records). Domains and infrastructure through `../Sources.md` § Domains and infrastructure. Funding, ad spend and public roles through treg (`../Sources.md` § Companies, people and markets).

The researcher fleet runs through `workflows/ResearchFanout.js`, with `stakes: "company"` for claims about real companies and `"people"` when public-role people are in scope, so every merged claim goes to three skeptics and stays only on a majority:

```text
Workflow({name: "ResearchFanout", args: {question, researchers: [{key, prompt, agentType}], tier: 5, stakes: "company"}})
```

The run writes its own researcher prompts from the areas the subject needs, and every prompt ends with this line, verbatim, because a subagent never sees `Rules.md`:

```text
For any source that needs a key, paid plan or login, or blocks automated access, write `<source>: NOT CHECKED (<reason>)` and move on; never report it as clean or negative. Never fetch LinkedIn, Instagram, TikTok, Facebook or X pages directly. Stay passive: never connect to the subject's own servers beyond reading public pages.
```

Saving findings:

```bash
bun LIFEOS/TOOLS/KnowledgeGraph.ts tie <from> <type> <to> --date <YYYY[-MM[-DD]]> --source <record url> [--until D] [--confidence high|medium|low] [--amount "..."]
bun LIFEOS/TOOLS/KnowledgeGraph.ts connect <a> <b> --ties --json     # proves the chain reads back
bun LIFEOS/VERA/Vera.ts ingest <rows.jsonl>                           # rows name "company": <slug> or "person": <slug>
```

`tie` refuses a missing note, so a party gets its Cortex note first. A link backed by one record goes in with `--confidence low`; an allegation no record shows is never written. Tie types: `funded`, `paid`, `employs`, `owns`, `board-member-of`, `agent-for`, `lobbied-for`, `advertised-for`, `published-for`, `founded`, `member-of`, `published-about`, `short-position-in`, `lobbied-on`, `regulates`, `elects-directors-of`.

A landscape vault lives at `LIFEOS/MEMORY/RESEARCH/<yyyy-mm>/<yyyy-mm-dd>_<topic>/` as `LANDSCAPE.md`, `ENTITIES.md` (each entity with category, VALUE, EFFORT, status PENDING, RESEARCHED or SKIP), `INDEX.md`, one profile per entity under its category folder, and `SUMMARY.md` when both coverage checks pass. A run reads the vault first and continues where it stopped.

### Intent-to-Flag Mapping

| The question | Lookups first | Researchers cover |
|--------------|---------------|-------------------|
| Who is behind this company, is it legitimate | `sec`, `lei`, `sanctions`, `courts`, `contracts`, `history <domain>` | registries, filings, funding, leadership in role, news, reviews |
| Who is this nonprofit, NGO, agency or foundation | `nonprofit`, `contracts`, `lei`, `fara` | filings, grants, leadership in role, funders, coverage |
| Who funds this campaign, where does the money go | `fara`, `nonprofit`, `sec`, `lei` on each party | outlets and their registrants, ad libraries, lobbying disclosures, 990s, reporting on the campaign |
| Who owns this domain, what else do they run | `history <domain>`, RDAP, certificate transparency, Shodan index | hosting, related domains, reputation, archive pages |
| Is this IP or actor malicious | Shodan `--host`, RDAP for the IP | threat reporting, abuse records, public advisories |
| Who is this public figure, in their role | `courts`, `sanctions`, `sec` (insider filings) | published work, roles, statements, coverage |
| Map this market or space | none | the landscape angles, then entity deep dives |

## Gotchas

- SEC refuses requests without a declared contact User-Agent; `OsintLookup.ts` reads it from the Research USER config and reports EDGAR NOT CHECKED without it.
- crt.sh often returns 502; the Cert Spotter and HackerTarget fallbacks in `../Sources.md` answer instead.
- `fpds.gov` is retired (federal contracts are USAspending), and the UK OFSI list moved to the FCDO UK Sanctions List.
- `OsintLookup.ts sec` name search covers only companies with a ticker; pass a CIK for any other filer.
- Form 990 Schedule B donors are usually redacted; Schedule I lists grants out. The Senate LDA API can be down; report lobbying as NOT CHECKED then.
- A campaign run can trace many findings and funders and still show no direction: shared funders and timing are reported as that, never as a coordinated campaign.

## Output format

```
## Summary     what the records show, and what they do not
## Parties     name · kind · role · tag · key records
## Links       from · type · to · date · record · tag
## Money       payer · payee · amount · date · record; then where the trail goes dark
## Timeline    dated events in order, each with its record
## Verdict     due diligence: risk score by category and band; threats: classification and indicators
## Gaps        NOT CHECKED sources, single-source links, contradictions
## Sources
## Kept        the Cortex notes, ties and Vera rows written
```

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.
- suite: research-find
