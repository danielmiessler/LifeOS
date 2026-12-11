# Research — Setup

## What it does

Research finds things: answers at any depth, investigations of companies, domains and campaigns, ranked prospect lists, and identifications of unknown products, images and accounts. It runs with no keys at all (Claude's WebSearch and keyless public records), and each account below widens what it can reach.

## Fill in

Optional, in `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Research/`:

- `Config.md` with one line, `SEC_USER_AGENT: <name or org> <contact email>`. SEC's fair-access policy requires a declared contact on every EDGAR request; without it `OsintLookup.ts sec` reports EDGAR NOT CHECKED and sends nothing. The `OSINT_SEC_USER_AGENT` env var overrides it.
- `PREFERENCES.md` to override the defaults it names (the InterviewResearch question style, for example). Preferences can narrow what `Rules.md` allows, never widen it.

## Accounts and secrets

Each is optional; a run without one names the gap instead of failing. Keys live in the install's env file and are checked with `bun LIFEOS/TOOLS/Secrets.ts has <KEY>`, which never prints a value.

| What | Key or login | Widens |
|------|--------------|--------|
| Perplexity | `PERPLEXITY_API_KEY` | live-web answers with citations |
| Gemini | the Gemini CLI signed in on a subscription | Google-grounded answers (`GeminiSearch.ts`) |
| OpenAI | the `codex` CLI signed in on a subscription | primary-source and technical answers |
| xAI | `XAI_API_KEY` | xAI's read when the principal asks for Grok (`GrokQuery.ts`) |
| X | `X_BEARER_TOKEN` | official X API reads |
| YouTube | `YOUTUBE_API_KEY` | video search and comments |
| treg | `TREG_TOKEN` and the `treg` CLI (install per the Treg skill's Setup.md) | companies, people in public roles, jobs, ad libraries, platform data, reviews, page rendering, billed per call |
| Shodan | `SHODAN_API_KEY` | the Shodan index for infrastructure (passive) |
| Interceptor | the Interceptor skill's browser | pages that render with JavaScript |

## Prove it works

```bash
bun skills/Research/Tools/OsintLookup.ts sanctions "Example Corp"  # keyless; exit 0 or 1 means the source answered
bun skills/Research/Tools/MarkdownPreCheck.ts robots "https://example.com/"
bun LIFEOS/TOOLS/Secrets.ts has PERPLEXITY_API_KEY TREG_TOKEN X_BEARER_TOKEN YOUTUBE_API_KEY
treg --json balance                                                # when treg is installed
```
