---
last_updated: 2026-11-12
last_updated_by: da
convention: lifeos-freshness-v1
version: 1.0.2.5
---

# LifeOS Data Classification & Inference-Source Routing

> The doctrine that decides **which inference source may process which data**. Four data classes, four+ inference sources, one per-route routing matrix. Fail-closed as policy: unclassified data counts as RESTRICTED. See the enforcement section for the checks that run in code.

## Why this exists

LifeOS draws inference from sources at different trust and egress tiers. Anthropic, OpenAI, Google, Cloudflare Workers AI and xAI are external inference routes. Each installation sets the allowed class for a route under its vendor policy. An external data broker outside the trusted vendor set may receive only PUBLIC data. Each external call is a data-egress surface. This doctrine classifies every piece of data and binds each class to the routes allowed to see it.

**The core principle: data egress is ranked by trust, content is ranked by sensitivity, and a route may only process data at or below its ceiling. Unclassified data is RESTRICTED (fail-closed).**

## The four data classes

| Class | Rank | One-line test | Leak consequence |
|-------|------|---------------|------------------|
| **RESTRICTED** | 0 (highest) | "If this showed up in someone else's logs, do I have to rotate something or notify someone?" | Irreversible — rotation, breach notice, contract/law break |
| **CONFIDENTIAL** | 1 | "Is this about MY health, money, security posture, private strategy, or inner life?" | Real harm (embarrassment, competitive loss, profiling) — no rotation |
| **INTERNAL** | 2 | "Would I shrug if a trusted peer saw this, but I haven't published it?" | Low — reveals how the system works, not who I am |
| **PUBLIC** | 3 (lowest) | "Is this already on the internet, or built to go there?" | None — already public or publish-destined |

**RESTRICTED** — auth material, third-party PII, customer-owned data. `.env` + anything quoting it; API keys/OAuth/Cloudflare/Google creds; customer-owned engagement data; contacts' PII; financial source docs; health/medical data. Paths: `**/.env`, `LIFEOS/USER/CONFIG/CREDENTIALS/**`, `LIFEOS/USER/WORK/Customers/**`, `LIFEOS/USER/FINANCES/**` (legacy alias `LIFEOS/USER/TELOS/FINANCES/**`), `LIFEOS/USER/HEALTH/**`, `LIFEOS/USER/CONTACTS.md`. **Also the fail-closed default.**

**CONFIDENTIAL** — the principal's own sensitive life/business data: health, financials, own-infra security findings, TELOS internals, hot-layer + relationship memory, People/Companies notes. **Default for all of `LIFEOS/USER/**`** except RESTRICTED sub-globs and named PUBLIC demotes.

**INTERNAL** — private but not sensitive: ISAs, work notes, plans, non-PII knowledge, non-secret config, system internals. Paths: `LIFEOS/MEMORY/**`, `skills/**`, `LIFEOS/USER/CONFIG/**` (minus CREDENTIALS), `CLAUDE.md`, `LIFEOS/CONSTITUTION.md`.

**PUBLIC** — already published or publish-destined: live blog/newsletter content, the **scrubbed `sync-docs.ts` output only** (raw `LIFEOS/DOCUMENTATION/**` is INTERNAL until scrubbed), post-SecurityFilter daemon profile, `CANONICAL_CONTENT.md`, public repo source.

## The inference sources

| Tier | Source | Vendor | Egress |
|------|--------|--------|--------|
| 0 | **LOCAL** | the principal's own Ollama hosts (`LocalModel.ts`) | none, the home network; used only when the principal says so |
| 1 | **NATIVE** | Anthropic | home vendor, subscription/enterprise terms |
| 2 | **CODEX** | OpenAI (codex) | external, single known vendor; runs on the principal's ChatGPT plan, never an API key |
| 2 | **GEMINI** | Google (`GeminiSearch.ts`) | external, single known vendor |
| 2 | **WORKERS_AI** | Cloudflare Workers AI (Assay engines) | operator-configured Cloudflare account |
| 2 | **GROK** | xAI (`GrokQuery.ts`) | external, single known vendor |
| 2 | **External data broker** | data broker | external data vendor with a PUBLIC ceiling |

## The routing matrix (the rule)

**The ceiling is per-ROUTE — source + model + data-residency — not per-source**. Three rules, most-restrictive wins:

1. **RESTRICTED-capable vendors — Anthropic (Native), OpenAI (codex), Google (Gemini), xAI (Grok) and Cloudflare Workers AI on an operator-configured account (Assay's two engines, Clef-omni and Clairic) ONLY.** These trusted vendors may process every class, including RESTRICTED. No other provider or model ever touches RESTRICTED. Secret values never leave for any vendor.
2. **Chinese-origin model → INTERNAL ceiling.** Any model from a Chinese lab (GLM/Z.ai, Kimi/Moonshot, MiniMax, Qwen, DeepSeek) caps at INTERNAL regardless of who hosts it — and only when routing is guaranteed off China/Russia; an opaque broker with no such guarantee drops to PUBLIC.
3. **US/allied model, US inference, US company, verified no China/Russia egress → up to CONFIDENTIAL.** Otherwise PUBLIC.

LOCAL (the principal's own hosts) may handle everything except secret values, but data goes there only when the principal says to use the local lane, never on the DA's own pick. **A route's ceiling depends on the model AND the residency:** a Chinese-origin model pinned to a US+ZDR provider reaches INTERNAL; the same model unpinned drops to PUBLIC. No broker lane is wired today; the rule stands for any future one.

Resolved ceilings for the wired routes:

| Route | Ceiling | Why |
|-------|---------|-----|
| NATIVE (Anthropic) | RESTRICTED | trusted US vendor |
| CODEX (OpenAI) | RESTRICTED | trusted US vendor |
| GROK · xAI via `GrokQuery.ts` | Set by the installation | Sends prompt text to xAI and refuses recognized credential shapes |
| Gemini (`GeminiSearch.ts`) | RESTRICTED | The principal sets the vendor's ceiling. File-read rules restrict access to `.env` and the route sends the prompt without scanning its contents. |
| Assay engine (`Engine.ts`, Cloudflare Workers AI) | RESTRICTED | operator-configured Cloudflare account with a credential-value check |
| LOCAL (`LocalModel.ts`, the Qwen agent) | RESTRICTED | the data never leaves home, but the lane runs only on the principal's word; secret values still stay out |

The ceilings are policy. The code form (`maxClassForRoute()` and the `InferenceSource` routes in the data-classification lib) and the Bash-time `EgressClassGuard` that enforced it were removed 2026-10-24. File permissions restrict access to credential stores. GrokQuery also refuses recognized credential shapes in prompt text. When using an external data broker, check the PUBLIC ceiling before sending because no gate checks its payload. Check the installation's vendor policy in PREFERENCES § Model selection before sending data.

**Note on codex/OpenAI at RESTRICTED:** the codex route runs on the principal's ChatGPT subscription and never uses an API key, so OpenAI's enterprise or zero-retention API terms are not what governs it; the subscription's own data terms are. The RESTRICTED ceiling is the installing principal's decision (PREFERENCES § Model selection), not an inherited default. Confirm those terms before sending third-party personal data or customer-owned data, or lower this route's ceiling in the table above and in PREFERENCES § Model selection.

## Marking convention

Path-default-first, fail-closed, mark-only-the-exceptions:

1. **Path defaults** via `LIFEOS/USER/CONFIG/data-classification.json` (longest-match wins). *"If you didn't tag it, it's as locked as its directory."*
2. **Demote-only tags** — public-facing files inside a stricter tree carry `data_class: PUBLIC` frontmatter (DAEMON.md, CANONICAL_CONTENT.md). Tag *down* only.
3. **Auto-promote by content** — a secret-shape match anywhere → RESTRICTED, blocked from all cloud sources.
4. **In-flight requests** declare class; inline `[[dc:public]]` for one-offs.
5. **Precedence**: auto-promote > explicit tag > path default; conflicts resolve to the more restrictive.
6. **Mixed payloads inherit the highest class** of any constituent.

## Enforcement

**Retired 2026-10-24 (ISA `20261024-native-security`).** The enforcement below is gone; this section is history, and the ceilings above are policy. What still holds a secret value in place is the `.env` deny and ask rules in `settings.json`, with secret values masked at writers.
- The Bash-time `EgressClassGuard` hook and its `egress-class-core` lib detected `bun … <gated CLI>` execs for filenames in `GATED_CLI_FILES`, including `GrokQuery.ts`, `Engine.ts`, `Muse.ts` and the external data-broker CLI. It classified the payload (secret-shape scan plus sensitive-path references) and blocked anything above the route ceiling, logging to `LIFEOS/MEMORY/OBSERVABILITY/egress-decisions.jsonl`. It was removed once every model vendor became trusted for data (PREFERENCES § Model selection).
- The `data-classification` lib held `InferenceSource`, `CLASS_RANK`, `maxClassForRoute()` and the `RESTRICTED_CAPABLE_VENDORS` and `CHINESE_MODEL_PATTERNS` tables; it was removed with the guard.
- `LIFEOS/USER/CONFIG/data-classification.json` — path-default glob table. Still on disk; nothing in the hook layer reads it any more.
- **Broker lanes (none wired; the rule for any future one):** a Chinese-origin model behind a broker reaches INTERNAL only when the call is pinned to an allowlisted US + zero-retention provider with fallbacks off, so a pinned provider that is down returns an error instead of rerouting off-US; unpinned or pinned outside the US, it is PUBLIC. Two caveats hold for any such lane. Zero retention is a retention and training guarantee, never a residency one, so US geography comes only from the pinned provider being US infrastructure. And the broker itself is inside the trust boundary: it proxies plaintext under its own logging policy, so the leak surface is the broker plus the pinned provider.

**Still planned:**
- Path/identity scrub for INTERNAL→Tier-2 (reuse sync-docs.ts + Daemon SecurityFilter rules).
- Pulse statusline count; the release build's scan as the release-time backstop.

**Known limits of the retired v1 gate (honest):** it inspected the Bash *command string* — so it caught secrets and sensitive *paths named in the command*, but not the file *contents* the tool read at runtime, nor free-prose PII with no token-shape or path reference.

## Gaps / roadmap

1. **LOCAL is wired but opt-in** — `LocalModel.ts` (the Qwen agent) is an on-device destination for any class except secret values, used only when the principal says to use the local lane, never on the DA's own pick.
2. **`data-classification.json` needs review** before deeper wiring.
3. **No INTERNAL→PUBLIC downgrade-for-egress token** yet.
4. **`LIFEOS/DOCUMENTATION/` is dual-state** — raw=INTERNAL, scrubbed=PUBLIC; pin the scrub-output dir into the PUBLIC glob.
5. **Secret-shape scan catches tokens, not prose PII.**
6. **Return-path leakage uncontrolled** — governs input, not what a response echoes out.
7. **Non-inference egress** (raw WebFetch/WebSearch, skill curls, Relay texts/Discord/email) is out of scope here.

## Examples

### One request, two files, two verdicts

Say a workflow wants to summarize a file through an external broker route (a Chinese model behind a broker, pinned to a US zero-retention provider — ceiling INTERNAL). This is how the retired gate decided, per file, with no model in the loop. The verdicts are still the policy; since 2026-10-24 you apply them, because no code does:

- **A plain work note** — an internal design doc under the memory tree, no secrets, no sensitive paths. Path default lands it at INTERNAL. INTERNAL ≤ the route's INTERNAL ceiling, so the call goes through.
- **A deploy script that names a credential** — the same route, but the command string references an `.env` path. Auto-promote fires: class becomes RESTRICTED. Only the trusted vendors may ever see RESTRICTED, so the broker route is **blocked, fail-closed** — the summary never leaves for the broker.
- **A deploy script that contains a token-shaped string** — the scan finds a secret value. Policy forbids it on every route, trusted vendors included, because secret values never leave for any vendor. In code only the Assay engine refuses a secret shape in the payload; on the other routes the `.env` read rules keep the value out of reach.

Same route, same one-line policy, opposite outcomes — decided by the *content*, not by which route was asked for. Flip the route to Native (Anthropic) and the work note and the script that only names a credential both pass, because a RESTRICTED-capable vendor has no ceiling to exceed. The script holding a secret value still does not: strip the value, then send.

### When a route may see the data, and when it may not

The quick read on any route is "what is this route's ceiling, and is the data at or below it?"

- **Native / codex / Gemini / Grok** — use the installation's approved vendor ceilings. File permissions limit credential access, and Grok and Assay check known credential shapes at egress.
- **External data brokers outside the trusted vendor set** may receive only PUBLIC data.
- **A Chinese-origin model pinned US + zero-retention** — INTERNAL ceiling. Fine for work notes and system internals; never for health, finances, or credentials.
- **The same model unpinned or pinned off-US** — drops to PUBLIC. Residency isn't guaranteed, so only already-public data may go.
- **Unclassified anything** — treated as RESTRICTED. If you didn't tag it, it's as locked as its directory.

### The routing decision as a picture

```mermaid
flowchart TD
    A[Data heading to an inference route] --> S{Secret value in the payload?}
    S -->|yes| X
    S -->|no| B{RESTRICTED path or tag?}
    B -->|yes| R[Class is RESTRICTED]
    B -->|no| C[Class from tag or path default]
    R --> D{Route is a trusted vendor?}
    C --> E{Class at or below the route ceiling?}
    D -->|yes| P[Allowed]
    D -->|no| X[Blocked, fail-closed]
    E -->|yes| P
    E -->|no| X
```

The diagram is the whole doctrine in one frame: a secret value stops at the first gate on every route, sensitivity is then decided most-restrictively, the trusted vendors are the only path for the top class, and everything else must sit at or below its route's ceiling. Every unresolved branch falls to the blocked side — the default is no, not maybe. The diagram is policy: since 2026-10-24 nothing evaluates it at call time, apart from the Assay engine's own secret-shape refusal.

---
