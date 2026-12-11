---
name: aw
description: Agent watch — what peer personal agents (Hermes Agent, OpenClaw, Muse, Grok and the rest of the peer list) shipped and what their users are excited about, checked against Tex, the phone line and Pulse, as ranked features worth adding. An optional peer, area or window narrows it (aw hermes, aw kanban, aw 90d). Shortcut for the Upgrade skill's AgentWatch intent. Bare "aw" means all peers since the last report.
argument-hint: "[peer | area | window]"
version: 1.0.0.0
---

# aw — Agent watch

Alias for the **Upgrade** skill's **AgentWatch** intent.

- `/aw` → every peer, since the last report
- `/aw hermes` → one peer
- `/aw kanban` → one area, head to head across peers
- `/aw 90d` → a longer window

```
Skill("Upgrade", "AgentWatch — $ARGUMENTS")
```
