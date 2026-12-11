# Answer

The answer to a question about the world, at the depth the question deserves, with every claim tagged and every URL verified.

## Ideal State

- The answer leads with what was asked, in plain words, and every finding under it carries a tag from `../Rules.md` § Confidence and corroboration.
- The depth fits the question, read from the question and its stakes rather than from a mode word: an everyday look-up (a venue, hours, a trip, a best-of) answers from one fast vendor plus the official page; "research this" cross-checks four vendors; a contested, high-stakes or many-sided question adds explorers and independent verifiers; a request for bulletproof claims runs DeepVerifiedResearch. An explicit "quick", "extensive" or "deep" from the principal wins.
- A cross-checked answer drew on vendors from different training lines (Claude, Gemini, Perplexity, OpenAI), and the answer names which ran and any that did not return. Include Grok when the user requests it. Use the official X API to find what people are saying on X.
- A question about what people thought or lived through (fans, users, patients, buyers, reactions, "is it worth it") is answered from the communities first, with verbatim quotes, their URLs and scores, the disappointments beside the praise, organized by how many people agreed.
- A claim that a venue exists, is open, keeps certain hours or books a certain way matches the official page of the venue or its host property.
- A technical question (code, APIs, frameworks, protocols, versions) rests on primary sources: official docs, source, changelogs, RFCs.
- Every URL delivered passed `../Tools/VerifyUrls.ts` (`../UrlVerificationProtocol.md`).
- Each disagreement between sources shows both sides with their sources.

## Anti-criteria

- Never answers a find or look-up request from one raw WebSearch summary.
- Never treats press recap as what the community thought.
- Never ships a URL that was not verified, and never keeps one on its status code alone.
- Never asks the principal anything a stop in `../Rules.md` § Stops does not name.

## Inputs

The question, any files or URLs given with it, and any depth word the principal used.

## Safety gates

The stops in `../Rules.md` § Stops, checked before the first call.

## Tool contract

The vendor calls, the community APIs and the fetch ladder are `../Sources.md` § Questions and the web, § Communities and § Fetching pages.

Extensive depth launches the researcher agents in one message, so they run at once, with a 120-second deadline after which the synthesis uses whatever returned: two `ClaudeResearcher` angles, two `GeminiResearcher` angles, one `CodexResearcher` on primary sources, one agent reading current discourse through the official X, Reddit and YouTube APIs, one `ClaudeResearcher` arguing the counter-consensus, and two verifiers (`PerplexityResearcher` on the most-cited facts and numbers, `ClaudeResearcher` on contradictions and misconceptions) who are given only the topic, never the explorers' findings. Community slots on a what-people-thought question are added beside these, never in place of a vendor. Grok is added only when the principal names it, and never fills a verifier slot. Each agent's prompt asks for findings tagged `[HIGH]`, `[MED]` or `[LOW]` with URLs, and returns as soon as it has them.

For claim-level adversarial verification, the Workflow script (opt-in; many agents and live calls):

```text
Workflow({scriptPath: 'skills/Research/Intents/DeepVerifiedResearch.mjs', args: {question: '...'}})
```

Its votes judge each claim on the explorer's quote and never fetch the page, so its result returns `urlVerification: pending` with `urlCheckPairs`, which go through `VerifyUrls.ts` before delivery.

### Intent-to-Flag Mapping

| The principal says | Run | Effect |
|--------------------|-----|--------|
| "quick", an everyday look-up | Perplexity plus the official page | seconds, one vendor |
| "research", "look into" | the four vendor calls in one message | cross-checked, about a minute |
| "extensive", "comprehensive", "deep research" | the nine researcher agents in one message | broad, about two minutes |
| "ask Grok too", "what does Grok say" | `GrokQuery.ts` beside the other calls | xAI's read, as a lead |
| no vendor keys, "Claude only" | four to eight WebSearch sub-queries from one decomposition, then follow-ups on what they found | keyless |
| "bulletproof", "fact-check every claim", "verified research" | DeepVerifiedResearch.mjs | slowest, claim by claim |
| "map the landscape", "investigate the space" | Investigate | a persistent vault |

## Gotchas

- An extensive run uses every standing vendor in the routing roster. See PREFERENCES § Routing.
- Verify itinerary details against primary sources. Check the venue's own listing for hours and its official channel for bookings.
- Perplexity's `last_updated` field is the crawl date, not the publish date.

## Output format

- The answer first.
- Key findings with tags.
- Each `[CONFLICT]` with both sides and their sources.
- Community quotes with URLs and scores, by tier of agreement (Tier S: several people's top pick; Tier A: repeated standouts; Tier C: disappointments), when the question was about what people thought.
- Verified source URLs.
- Which vendors ran, any that failed or were swapped, and any NOT CHECKED sources.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.
- suite: research-find
