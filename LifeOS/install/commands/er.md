---
name: er
description: 'Errata — file feedback about LifeOS or one of our apps into the complaint ledger. Bare text is a complaint; lead with bug:, feature:, or praise: to set the kind; "review" lists recent entries; "triage" runs enrichment and triage now. Shortcut for the Errata skill.'
argument-hint: '[bug:|feature:|praise:] <what went wrong> | review | list | show ERR-… | triage'
version: 1.0.0.2
---

# er — Redirect

This command routes to the **Errata** skill.

`/er review` and `/er list` list recent entries. `/er show ERR-…` opens one entry. All three use the Review intent.

```
Skill("Errata", "$ARGUMENTS")
```
