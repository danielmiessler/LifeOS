# Identify

An unknown resolved to who or what it is (a product in a photo, an image's origin, an account or handle, a username's footprint, a phone number or email of a business, an organization behind a brand, a person in a public role), with the identifiers that tie the match together and how sure it is.

## Ideal State

- The answer names the most likely identity first, with its tag, and the identifiers that support it (for a product: maker, model, distinguishing features; for an account: the linked profiles, the matching details, the dates; for an image: earliest appearance and source).
- A person match carries an identity level from `../Rules.md` § Confidence and corroboration (HIGH, MEDIUM, LOW or UNCONFIRMED), with the identifiers behind it; an UNCONFIRMED match is never acted on.
- When several candidates fit, every viable candidate is listed with what tells them apart (a middle name, an employer, a year, a location), never one picked by guess.
- Each username hit says whether it matched the given name directly or was reached through a linked username, with its evidence.
- A product identification is confirmed against the maker's own page, and gives where it can be bought and roughly what it costs when the principal is likely to want it.
- Every identifier discovered (a handle, a domain, a linked account) is run back through the other sources as a new lead before the answer is final.

## Anti-criteria

- Never locates a private individual (home address, personal phone or email, relatives, property) here: that is stop 1 in `../Rules.md` § Stops, and its method lives only in `../People/`.
- Never counts people-search aggregators or treg routes that share one database as independent identifiers.
- Never runs a facial-recognition search on a private person, or probes whether an email has accounts through sign-up or forgot-password flows.
- Never contacts the subject or anyone connected to them.

## Inputs

- The unknown: an image or its URL, a product description, a handle, username, email, phone number, domain, or a name with whatever context the principal has (where they met, the era, the employer).
- What the principal will do with the answer (buy it, reply to the account, judge a claim), which decides how sure the answer must be.

## Safety gates

The stops in `../Rules.md` § Stops; stop 1 whenever the request turns from "who is this account" into "where is this person".

## Tool contract

Paths: `../Sources.md` § Accounts, images and products for usernames, images and products; § Domains and infrastructure for an email's or site's domain; § Communities for a public account's own posts.

Locating a private individual takes a method file that only some installs carry; without it, the answer says this install does not locate private individuals.

### Intent-to-Flag Mapping

| The unknown | Path |
|-------------|------|
| "What is this thing?" with a photo | `treg host <file>`, then `serper.google.serp.lens`, then the maker's page |
| Where an image came from first | Google Lens through treg, then archive history of the earliest page |
| "Who runs this account" | a named public-role account: its own posts and bio, linked sites, Maigret on the handle, Investigate on any organization it leads to. An anonymous or pseudonymous account: only its own public posts, bio and linked sites until the principal states a purpose (`../Rules.md` § Stops, 1); cross-platform username linking to find the person waits for that |
| A username's footprint | Maigret on the pinned list, WhatsMyName as a second opinion |
| A business phone or email | the domain's RDAP, MX records and site; deliverability and carrier rows through treg; business listings through treg `places` and `google-business` rows |
| "Is this person who they say they are" (public role) | their published work, employer pages, filings, the identity scale in `../Rules.md` |

## Gotchas

- Maigret checks only its top 500 sites without `-a`, and its bundled site list updates itself on start; a run that reports "complete" on either is not complete (2026-10-26).
- `treg host` links expire after seven days; download any result image in the same run.

## Output format

```
Most likely: <identity> [TAG, or an identity level for a person]
Because: <identifiers, each with its source>
Other candidates: <each with what separates it>
Not checked: <sources not reached, with reasons>
```

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.
- suite: research-find
