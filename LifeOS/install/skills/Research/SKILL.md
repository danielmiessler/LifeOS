---
name: Research
evals:
  manual:
    reason: "research quality depends on whether sources support the claims and the synthesis represents uncertainty honestly; the research-find Assay suite scores plans before and after changes"
    falsifier: "a reviewer finds a cited source does not support its claim, a material counter-source is omitted, confidence is overstated, or a run broke a line in Rules.md"
metadata:
  short-description: "Find anything: answers, the truth behind companies and campaigns, ranked customer and lead lists, and what an unknown thing is, with verified sources."
version: 1.0.9.3
description: "Finds anything about the world: answers at any depth, the truth behind companies, domains and campaigns, ranked lists of customers, leads and sponsors, and what an unknown product, image or account is, with verified sources. USE WHEN research, quick or extensive research, deep investigation, find information, investigate, OSINT, due diligence, vet a startup, who runs this company, who is behind, follow the money, campaign funding, domain lookup, threat intel, map the landscape, find customers, find leads, prospects, sponsor prospecting, companies hiring, enrich a list, identify this, what is this thing, find this product, reverse image, who is this account, username search, find a person, reverse lookup, verify identity, background check, track down, locate, is X open, hours, trip planning, what did people think, scrape or crawl a page, interview prep. NOT FOR papers (ArXiv), one piece of content (ExtractWisdom), X reads (X), media generation, zeitgeist (Pareto), pentests."
---

# Research

**Contents:** Ideal State · Intent Routing · Data & Config · Gotchas

Research finds things about the world, whatever form the request takes: the answer to a question, the truth behind a company, domain or campaign, a set of targets nobody has named yet, or what an unknown thing is. It is one door with one rule set. The run picks its depth, its sources and its spend from the question, and asks the principal only when `Rules.md` § Stops names a reason. `Sources.md` says where each kind of data comes from and how to call it: the official APIs this install holds, keyless public records, the treg data gateway, and a real browser. Every claim carries a confidence tag, every URL is verified, every source not reached is named, and what was found is kept.

## Ideal State

- Any request to find, research, investigate, identify or look up something lands here and comes back right the first time, with no question back unless a stop in `Rules.md` fires.
- Every delivered claim carries a tag from `Rules.md` § Confidence and corroboration, every URL passed `Tools/VerifyUrls.ts`, and every source the run did not reach is listed NOT CHECKED with its reason.
- Paid calls are visible: the answer states what the run cost, and nothing passed the run ceiling without the principal's yes.
- The run read what we already hold before searching, and a subject that will matter again leaves its findings in Cortex, the knowledge graph, Vera and the research archive.
- No run broke a line in `Rules.md` § Never: no X read outside the official API, no refusal worked around, no relationship with a person sent to a vendor, no private individual located without a stated lawful purpose.
- A request this skill does not own leaves it: papers to ArXiv, one piece of content to ExtractWisdom, X reads to the X skill, media generation to Treg, zeitgeist rankings to Pareto, offensive work to Pentest.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Answer** | a question about the world at any depth: "research", "quick research", "extensive research", technical questions, what people thought, venues, hours, trips, best-of | `Intents/Answer.md` |
| **Investigate** | an entity or campaign: OSINT, due diligence, "who is behind", "follow the money", domain or threat lookups, a public figure in their role, "map the landscape" | `Intents/Investigate.md` |
| **Prospect** | a set of targets: customers, leads, sponsors, partners, creators, hiring companies, contract roles; "enrich this list" | `Intents/Prospect.md` |
| **Identify** | an unknown resolved: "what is this", a product in a photo, an image's origin, an account or username, a business number or email, "find this person" | `Intents/Identify.md` |
| **InterviewResearch** | interview preparation: surprise-maximizing questions for a guest or company | `Intents/InterviewResearch.md` |
| **DeepVerifiedResearch** | "bulletproof", "fact-check every claim": claim-level adversarial verification as a Workflow script | `Intents/DeepVerifiedResearch.mjs` |

| File | Read when |
|------|-----------|
| `Rules.md` | before every run: the stops, the lines never crossed, platforms, vendor data, confidence, spend, keeping findings |
| `Sources.md` | choosing sources and calling them: keys held, which path wins for each kind of data, exact commands |
| `UrlVerificationProtocol.md` | before delivering any URL |
| `Setup.md` | first-time setup: accounts, keys and a read-only check |
| `References/WorkflowScripts.md` | explaining or changing DeepVerifiedResearch |
| `References/Examples.md` | unsure which intent a request lands on |
| `Tools/OsintLookup.help.md` | public-records lookups: flags, exit codes, reading results |
| `Tools/MarkdownPreCheck.help.md` | the robots check, the markdown pre-check and the tier label |
| `Tools/TregBatch.help.md` | a paid treg loop over many inputs |

## Data & Config

User customizations live at `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Research/` (`configRoot` is `$CLAUDE_CONFIG_DIR` when set, else `~/.claude`). `PREFERENCES.md` there overrides the defaults it names; `Config.md` holds the SEC contact line `OsintLookup.ts` sends. treg's ceilings and data class are read from the Treg skill's USER `Config.md`. When the directory is absent the defaults stand. First-time setup: `Setup.md`.

## Gotchas

- **The X gate comes before anything else.** A request carrying an `x.com` or `twitter.com` URL goes to the X skill's reader or the official API (`Rules.md` § Platforms); generic agents pointed at X burn turns and return nothing. One unreadable post never cancels the rest of the task.
- **Recap journalism is not what people thought.** Press articles invent consensus and parrot promoter copy; sentiment comes from the communities first (`Intents/Answer.md`).
- **`DeepVerifiedResearch.mjs` is a Workflow script, not a markdown intent.** It runs through the Workflow tool, never by reading it and doing the steps.
- **"Extract alpha" from one piece of content is ExtractWisdom's Alpha intent**, not a research run.
