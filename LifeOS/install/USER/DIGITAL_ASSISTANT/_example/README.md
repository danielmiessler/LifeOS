---
provenance: template
---

# Creating Your DA Identity

1. Copy this `_example/` directory and rename it (e.g., `{da-name}/`, `aria/`, `max/`)
2. Edit `identity.md` — the YAML frontmatter at the top holds your DA's structured configuration; the markdown body below holds personality and style prose
3. Register your DA in `../_registry.yaml`
4. Point `LIFEOS/USER/DIGITAL_ASSISTANT/DA_IDENTITY.md` at it: that file is the one the `lifeos` launcher loads at startup (`LIFEOS/TOOLS/StartupContext.ts`)

## Template Variables

Replace these placeholders with your values:
- `{DA_IDENTITY.NAME}` — Your DA's name
- `{DA_IDENTITY.DISPLAY_NAME}` — Display name (often uppercase)
- `{PRINCIPAL.NAME}` — Your name

## Multiple DAs

LifeOS supports multiple DA identities. Set `role: primary` for your main assistant.
Additional DAs can have `role: secondary` or specialized roles.
