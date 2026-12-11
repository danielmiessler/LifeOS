# Research sources

**Contents:** Optional API keys · Which path wins · Questions and the web · Fetching pages · Communities · Companies, people and markets · Public records · Domains and infrastructure · Accounts, images and products · Tools in this skill

Where each kind of data comes from, which path wins, and the exact commands. The rules every path runs under are `Rules.md`; this file holds only where to look and how to call it. Pick by the data the question needs, cheapest honest path first.

## Optional API keys

Check the key for the route you plan to use with `bun LIFEOS/TOOLS/Secrets.ts has <KEY>`. It reports availability without printing the value. Commands that need a key get it through `Secrets.ts run <KEY> -- '<command>'`.

| Key | Integration |
|-----|-------------|
| `TREG_TOKEN` | treg |
| `PERPLEXITY_API_KEY` | Perplexity search |
| `X_BEARER_TOKEN` | X API |
| `YOUTUBE_API_KEY` | YouTube Data API |
| `XAI_API_KEY` | Grok |
| `SHODAN_API_KEY` | Shodan |
| `EXA_API_KEY` | Direct Exa API |
| `APIFY_TOKEN`, `BRIGHT_DATA_API_KEY`, `HUNTER_API_KEY` | Direct Apify, Bright Data and Hunter APIs |

Gemini and OpenAI run on subscription CLIs (`GeminiSearch.ts`, `codex exec`), so they need no key here.

## Which path wins

| Kind of data | Winning path | Next |
|--------------|--------------|------|
| What we already know | Cortex, `LIFEOS/MEMORY/RESEARCH/`, Vera, `People.ts who` | always first (Rules.md § Keeping what was found) |
| A question about the world | the Answer vendor calls (§ Questions and the web) | Extensive or Deep fan-out for depth |
| One page's content | the fetch ladder (§ Fetching pages) | Interceptor for JavaScript pages |
| Many pages of one site | `crawl4ai.web.extract.batch` or `firecrawl.web.batch-scrape` through treg | the fetch ladder page by page |
| Semantic or lookalike search | treg `web.search` routes (Exa, Tavily, Parallel among them) | WebSearch |
| Google results with `site:` or date operators | WebSearch with `allowed_domains`, or treg's ScrapeCreators Google route | never the cheap treg SERP routes (they drop operators) |
| What people said | Reddit API, X API, YouTube Data API (§ Communities) | treg platform rows for platforms with no API |
| Companies matching a profile | `treg.companies.search` | `predictleads.technologies.users` for a tech stack |
| People in public roles at a company | `treg.people.search`, `getleadsio.people.decision_makers` | the company's own team page |
| A public work email (Prospect only) | `treg.people.email.find` | none: personal contact details are a stop |
| Who is hiring | `treg.companies.jobs.search` | the company's Greenhouse, Ashby or Lever board |
| Funding and investors | `aviato.companies.funding_rounds`, `predictleads.companies.financing_events`, `fundable.deals.investors` | SEC filings through OsintLookup |
| Who is paying for reach | `meta-ad-library.meta-ads.library.search` and `.advertiser` (free), `.political` (free, with spend), Google and TikTok ad rows | the official library pages |
| Local businesses and places | treg `places` and `google-business` rows | the business's own page |
| Reviews and reputation | treg `trustpilot`, `yelp`, `glassdoor`, `app-store`, `google-play`, `amazon` rows | the site's own pages |
| Keyword demand and trends | `treg.google.keywords.volume`, YouTube search suggestions | none |
| Sanctions, filings, ownership, dockets, nonprofits, contracts, archive history, foreign agents | `Tools/OsintLookup.ts` (§ Public records) | the registry's own pages |
| Domains and hosting | RDAP, certificate transparency, Wayback, Shodan index (§ Domains and infrastructure) | VirusTotal and URLScan public pages |
| A username's footprint | Maigret on a pinned site list (§ Accounts, images and products) | WhatsMyName, Namechk |
| What an image or product is | Google Lens through treg (§ Accounts, images and products) | the maker's own page |
| Stock and crypto data | treg `stocks` and `crypto` rows | the exchange or issuer |
| Academic papers | the ArXiv skill | Google Scholar, Semantic Scholar |

## Questions and the web

Each call below is its own tool call, sent together in one message so they run in parallel. Every query that came from outside rides a quoted heredoc, and no line of it may be exactly `QUERY`.

```text
WebSearch: <query>
```

```bash
bun ~/.claude/LIFEOS/TOOLS/GeminiSearch.ts "$(cat <<'QUERY'
<query>
QUERY
)"                                  # Google Search grounding; --neon for a harder read
```

```bash
bun ~/.claude/LIFEOS/TOOLS/PerplexitySearch.ts "$(cat <<'QUERY'
<query>
QUERY
)"
```

```bash
MODEL=$(bun -e 'import {CROSS_VENDOR} from "'$HOME'/.claude/LIFEOS/TOOLS/models.ts"; console.log(CROSS_VENDOR.codexResearcher)')
codex exec --sandbox read-only -c 'web_search="live"' -c 'approval_policy="never"' --model "$MODEL" \
  -c model_reasoning_effort=high --skip-git-repo-check - <<'QUERY'
<query; ask for each finding with its URL>
QUERY
```

```bash
bun ~/.claude/LIFEOS/TOOLS/GrokQuery.ts "$(cat <<'QUERY'
<query; only when the principal names Grok>
QUERY
)"
```

Grok is a side lane that runs only when the principal names it (PREFERENCES § Routing). Its answer about X is a lead; any X post cited is fetched through the official API.

- `PerplexitySearch.ts` flags go before the query: `--recency hour|day|week|month|year`, `--model perplexity|perplexityPro|perplexityReasoning`, `--json`.
- Gemini's citations arrive as grounding redirects; resolve each to its real URL before citing it.
- `--sandbox read-only` is right for the codex call: web search is server-side, and the call reads untrusted pages.
- The researcher agents (`ClaudeResearcher`, `GeminiResearcher`, `CodexResearcher`, `PerplexityResearcher`, and `Grok` when named) are the parallel legs of a wide run; a run with one or two parts uses the tool calls above instead of agents.
- External-API researchers (Gemini, Perplexity, Grok) do not honour a Workflow's structured-output schema. Run schema-gated steps on the default agent (the voters in `DeepVerifiedResearch.mjs`, the collectors in `workflows/ResearchFanout.js`). Use direct agent calls for the other vendors (`References/WorkflowScripts.md`). ResearchFanout uses the named search lane inside the collector so the researcher's turn cap cannot end the schema-gated step mid-search.
- On a technical question whose answer depends on a language or runtime, the brief names the install's stack from `LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md` (`tech_stack`).

## Fetching pages

The ladder, run only as far as a page needs. Every URL passes the robots check first.

```bash
bun skills/Research/Tools/MarkdownPreCheck.ts robots "<url>"   # exit 3: the path is disallowed; stop and report
bun skills/Research/Tools/MarkdownPreCheck.ts check "<url>"    # pre-check: exit 0 prints server-side markdown; 1 goes on; 2 refused a non-public destination, so stop
# Tier 1: pass 1 for a plain request. Tier 2: pass 2 for the ordinary HTML and language headers.
bun -e '
import { safeFetch, SafeFetchRefusal } from "./LIFEOS/TOOLS/lib/SafeFetch.ts";
const [url, tier] = process.argv.slice(1);
const headers = new Headers({ "User-Agent": "LifeOS-Research/1.0" });
if (tier === "2") {
  headers.set("Accept", "text/markdown, text/html;q=0.9, */*;q=0.7");
  headers.set("Accept-Language", "en-US,en;q=0.9");
}
try {
  const res = await safeFetch(url, { headers, redirect: "manual" }, { timeoutMs: 20_000 });
  const next = res.headers.get("location");
  console.error(res.status, next ? new URL(next, url).href : "");
  if (res.ok) process.stdout.write(await res.text());
} catch (error) {
  if (!(error instanceof SafeFetchRefusal)) throw error;
  console.error(error.message);
  process.exitCode = 2;
}
' "<url>" 1
# Tier 3, a real browser, for pages that render with JavaScript (and a page behind the principal's own sign-in when he asks)
interceptor open "<url>" && interceptor read --text-only
# Tier 4, a rendering service, under a cent a page, never on a challenge page
treg --json call treg.web.extract --data '{"url":"<url>"}'
```

- SafeFetch pins each request to a checked public address. For a 3xx, use the reported redirect URL and start again at the robots check. End retrieval on a refusal (exit 2) and allow at most five hops.
- Raw HTML is reduced to text in a `.ts` file before it is read; WebFetch is never a rung, because it returns a summary, not the page.
- Cloudflare's markdown answer can arrive labelled `Content-Type: text/html`; judge by the body (a frontmatter or heading start), as `MarkdownPreCheck.ts` does.
- A block page, CAPTCHA or login wall at any rung ends the retrieval (Rules.md § Never).
- `bun skills/Research/Tools/MarkdownPreCheck.ts label "<url>" <precheck|1|2|3|4> [--why "<reason>"]` prints the tier line for a delivered page; tiers 3 and 4 need `--why`.
- **Crawling many pages.** Every URL passes the robots check before it goes to a batch crawler (crawl APIs do not enforce robots.txt). Up to 20 pages run without asking, more than 20 waits for a yes, 50 is the hard cap per run, and fragment, `mailto:`, `tel:`, `javascript:` and static-asset links (`.css`, `.js`, images, `.pdf`) are never crawled. Requests to one site are paced about a second apart.

## Communities

Walk each platform API first, use a licensed data product where a platform has no API, and use web search last. Direct platform sources distinguish audience responses from secondhand coverage.

**Reddit**, the first stop for what people thought, through its JSON API with a descriptive User-Agent:

- Subreddit top: `https://www.reddit.com/r/{sub}/top.json?t=week&limit=50` (`t=month`, `t=all`)
- Search: `https://www.reddit.com/r/{sub}/search.json?q={q}&restrict_sr=1&sort=top&t=month`, or site-wide `https://www.reddit.com/search.json?q={q}&sort=top&t=month` to find which subreddits hold the conversation
- A thread and its comments: `https://www.reddit.com/r/{sub}/comments/{id}.json`
- `curl -s -A "LifeOS-Research/1.0" "<endpoint>"`; megathreads and top comments by score first; quotes verbatim with the thread URL

**X**, through the X skill's reader first; otherwise recent search on the official API, which reaches the last seven days; older posts come from the principal's own X export when it holds them. With none of these, the answer says X could not be read and asks the principal to paste the post, and researches the rest. The answer always names which X path ran:

```bash
Q=$(jq -sRr 'rtrimstr("\n") | @uri' <<'EVENT'
<search text, verbatim>
EVENT
)
export Q
bun ~/.claude/LIFEOS/TOOLS/Secrets.ts run X_BEARER_TOKEN -- 'curl -s -H "Authorization: Bearer $X_BEARER_TOKEN" "https://api.twitter.com/2/tweets/search/recent?query=$Q&max_results=50&tweet.fields=public_metrics,created_at"'
```

**YouTube**, through the Data API, the key through `Secrets.ts run`; transcripts come from `fabric -y "<url>"`, never a downloader:

```bash
Q=$(jq -sRr 'rtrimstr("\n") | @uri' <<'EVENT'
<search text, verbatim>
EVENT
)
export Q
bun ~/.claude/LIFEOS/TOOLS/Secrets.ts run YOUTUBE_API_KEY -- 'curl -s "https://www.googleapis.com/youtube/v3/search?part=snippet&q=$Q&maxResults=10&type=video&order=viewCount&key=$YOUTUBE_API_KEY"'
read -r VIDEO_ID <<'ID'
<id from the search result>
ID
[[ $VIDEO_ID =~ ^[A-Za-z0-9_-]{11}$ ]] && export VIDEO_ID && bun ~/.claude/LIFEOS/TOOLS/Secrets.ts run YOUTUBE_API_KEY -- 'curl -s "https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&videoId=$VIDEO_ID&maxResults=100&order=relevance&key=$YOUTUBE_API_KEY"'
```

Without the key, or once its daily quota is spent, comments are reported as a gap.

**Bluesky**, keyless: `https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=<q>`.

**TikTok, Instagram, LinkedIn, Facebook** have no reading API we hold; their public posts and profiles come from treg's platform rows (`treg catalog tiktok`, `instagram`, `linkedin`, `facebook`) under Rules.md § Platforms.

## Companies, people and markets

All through treg. Before the first treg call of a run, read the Gotchas of the install's treg skill when it has one (operator-dropping SERP routes, billing on misses, the LinkedIn posts quirks, the telemetry and installer traps). The call shape:

```bash
treg catalog search "<the job, in words>" --limit 10     # find the endpoint
treg catalog get <id>                                     # params, price, a ready call line
treg --json call <id> --data '<json>' --header 'X-Treg-Route-Max-Cost: 0.05'
```

Headers are written `'Name: value'` (`'Name=value'` is refused): `X-Treg-Route-Max-Cost: <usd>` caps a call, `X-Treg-Route-Waterfall: 0` stops at the first miss, `Cache-Control: no-cache` forces a live call. The full call contract, the balance report and the media limits are in that skill's call intent, where the install has one. A routed `treg.<job>` id lets treg pick the provider; read `_treg.served_by` before comparing two runs. Prices seen 2026-11-28: company search by industry, size or technology $0.0019 a result (thecompaniesapi), decision makers at an organization $0.000855 a result, companies using a technology $0.04 a result, Google Lens $0.003 a call, funding rounds $0.01 to $0.06, page extract from $0.00025. A loop over many inputs goes through `Tools/TregBatch.ts` (§ Tools in this skill).

## Public records

`Tools/OsintLookup.ts` calls keyless public APIs only, one source per subcommand, and reports a failed source as NOT CHECKED. Flags, exit codes and how to read each result: `Tools/OsintLookup.help.md`.

```bash
bun skills/Research/Tools/OsintLookup.ts sanctions "<name>"         # OFAC SDN, matched locally: the name goes to no one
bun skills/Research/Tools/OsintLookup.ts sec "<company|ticker|CIK>" # SEC EDGAR filer and filings
bun skills/Research/Tools/OsintLookup.ts lei "<legal name|LEI>"     # GLEIF entity and its parents
bun skills/Research/Tools/OsintLookup.ts courts "<party>"           # CourtListener federal dockets
bun skills/Research/Tools/OsintLookup.ts nonprofit "<name|EIN>"     # ProPublica Form 990s
bun skills/Research/Tools/OsintLookup.ts contracts "<recipient>"    # USAspending federal contracts
bun skills/Research/Tools/OsintLookup.ts history "<domain|url>"     # Wayback capture history
bun skills/Research/Tools/OsintLookup.ts fara "<registrant>"        # DOJ foreign-agent registrations
```

Gotchas from verified runs:

- SEC full-text search (`efts.sec.gov/LATEST/search-index?q="<phrase>"`) returns 403 without a declared contact User-Agent; send the one in the Research USER config.
- Form 990 Schedule B donor lists are usually redacted; Schedule I lists grants out.
- ICIJ Offshore Leaks answers curl with an empty 202 (a bot check): use its bulk CSV or report NOT CHECKED. Appearing in it is not wrongdoing.
- The DoD 1260H list comes from `federalregister.gov/api/v1/documents.json?conditions[term]=1260H&order=newest` (needs `curl -g`).
- FBI Wanted (`api.fbi.gov/wanted/v1/list`) and INTERPOL notices are allegations, not convictions; INTERPOL's JSON API blocks non-browser clients.
- CourtListener's RECAP archive is free; read it before paying PACER's ten cents a page.
- Retired or changed: the CIA World Factbook (2026-02-04), UK OFSI (2026-01-28, now the FCDO UK Sanctions List), FPDS (2026-02-24, now USAspending; SAM.gov award search needs a login), IPinfo's free tier (country only since 2025), BGPView (dead; BGP.Tools instead).
- Known automated-client blocks, reported NOT CHECKED: FCC Covered List, Proff, ASPI, OSHA. The Senate LDA API was down on 2026-11-25.

Not in the tool yet, browsed by hand: Senate LDA and House lobbying disclosures (`lda.senate.gov`), FEC campaign finance (`fec.gov`), SEC full-text search (`efts.sec.gov`), state Secretary of State registries, OpenCorporates, Companies House, the UK sanctions list, OpenSanctions.

## Domains and infrastructure

All passive: nothing reaches the target.

- RDAP first, keyless JSON: `https://rdap.org/domain/<domain>`, `https://rdap.arin.net/registry/ip/<ip>`. A redacted registrant is normal under GDPR, not a finding.
- Certificate transparency: `https://crt.sh/?q=%25.<domain>&output=json`; on a 5xx or timeout, Cert Spotter `https://api.certspotter.com/v1/issuances?domain=<domain>&include_subdomains=true&expand=dns_names`, then HackerTarget `https://api.hackertarget.com/hostsearch/?q=<domain>`. Record which one answered.
- Subdomains, all passive and merged: certificate transparency above, `subfinder` (passive sources), `amass enum -passive`, DNSDumpster; SecurityTrails needs a key we lack (NOT CHECKED). DNS brute force (`amass enum -brute`, `puredns`) and liveness checks (`httpx -silent -u <host>`) are active (Rules.md § Stops, 3). Dangling CNAMEs are flagged as takeover risk.
- Archive history: `OsintLookup.ts history`. The Wayback CDX refuses parallel walks; run one at a time.
- Shodan's index: the install's Shodan client, where an offensive-security skill provides one (a `--search "<filter>"` or a `--host <ip>` lookup); it reads what Shodan already holds and never asks Shodan to scan.
- Reputation: VirusTotal, URLScan and PhishTank public pages.
- Anything that connects to the target's servers is active probing (Rules.md § Stops, 3); offensive work is the Pentest skill's.

## Accounts, images and products

- **Usernames.** Maigret across its full site list on a pinned copy, so the run can be repeated against the same sites (flags read from `maigret --help` on 0.6.6, 2026-10-26):

```bash
uv tool install maigret
cp $(uv tool dir)/maigret/lib/python3.*/site-packages/maigret/resources/data.json "$RUN/sites.json"
shasum -a 256 "$RUN/sites.json"          # the hash goes in the report
maigret <username> -a --db "$RUN/sites.json" --no-autoupdate --no-progressbar -J simple -fo "$RUN"
```

  Without `-a` it checks only the top 500 sites; it follows linked usernames unless `--no-recursion`; the report is `report_<username>_simple.json`; a full run takes about five minutes, so it runs in the background; never pass `--ai`. Each hit says whether it matched the name directly or through a linked username.
- **Business emails and phones.** An email's domain through RDAP and its MX records; deliverability through treg's verification rows (`treg catalog search "verify an email"`); a business number's carrier and line type through treg's phone rows. A private person's email or phone is stop 1.
- **Images.** `treg host <file>` gives a local image (up to 30 MB) a public URL for seven days, then `serper.google.serp.lens` reverse-searches it; TinEye's oldest-first sort finds where an image first appeared. Facial recognition of a private person is never run (Rules.md § Never).
- **Products.** Lens results, then the maker's own product page to confirm model and name; shopping rows (`amazon`, `walmart`, `ebay`) for price and availability.

## Tools in this skill

| Tool | What it does | Help |
|------|--------------|------|
| `Tools/VerifyUrls.ts` | checks each delivered URL's page for the key phrase its claim rests on | `UrlVerificationProtocol.md` |
| `Tools/OsintLookup.ts` | keyless public-records lookups | `Tools/OsintLookup.help.md` |
| `Tools/MarkdownPreCheck.ts` | robots.txt check, Cloudflare markdown pre-check, tier label | `Tools/MarkdownPreCheck.help.md` |
| `Tools/TregBatch.ts` | a capped, sampled, resumable treg loop that reduces rows in code | `Tools/TregBatch.help.md` |
| `Intents/DeepVerifiedResearch.mjs` | claim-level adversarial verification as a Workflow script | `References/WorkflowScripts.md` |
| `workflows/ResearchFanout.js` | a researcher fleet in parallel, merged, with skeptics on claims about people and companies | the script's header |
