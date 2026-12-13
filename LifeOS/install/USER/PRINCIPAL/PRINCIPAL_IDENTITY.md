---
provenance: template
last_updated: 1970-01-01T00:00:00Z
last_updated_by: bootstrap-template
convention: lifeos-freshness-v1
---

# Principal Identity — {{PRINCIPAL_NAME}}

> This fills in as we work together; `/interview` fills in the rest in one sitting whenever you want.

Loaded at every session startup by the `lifeos` launcher (`LIFEOS/TOOLS/StartupContext.ts`). Gives the DA a concise identity reference.

---

## Quick Reference

- **Name:** {{PRINCIPAL_FULL_NAME}}
- **Called:** {{PRINCIPAL_NAME}}
- **Location:** (interview)
- **Timezone:** {{TIMEZONE}}
- **Role:** Human operator of this LifeOS instance
- **Focus:** (interview — what you work on day-to-day)

## Career Essence

(interview — one paragraph on your professional arc)

## Worldview

(interview — how you see the world; shapes every suggestion)

## Key Positions

(interview — strongly-held views that frame your work)

## Personal Interests

(interview — what you read, watch, make, listen to)

## Work Patterns & Communication

- (interview — how you work best)
- (interview — how you want the DA to talk to you)

## Preferences

- **Units:** Metric (Celsius, meters, kilograms)
- **Tools:** `Read` for file contents; the harness's own search tools where it has them, else `rg` over `grep`, `fd` over `find`, `bat` over `cat` through the shell, each when installed (`bun LIFEOS/TOOLS/Doctor.ts` names any that is missing); under `LIFEOS/` use `fd -L`, since `LIFEOS/USER` is a symlink. In portable skill code: prefer language-native fs APIs; if shelling out, prefer `find` for guaranteed availability.
- **Decision style:** (interview — build vs ask, simple vs clever)

---

## For the DA's Reference

When representing the user or working in their context:
- (interview — what one sentence summarizes who they are?)
- (interview — what background or perspective do they bring?)
- (interview — what are they explicitly NOT?)

---

*After `/interview`, this file is rewritten with your actual identity. The DA reads it at every session start — keeping it current is how the DA stays aligned.*
