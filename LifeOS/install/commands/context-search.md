---
name: Context Search
description: Search prior work to add context to a request, or browse previous sessions on a topic. Use before/after a request to ground it in past work, or standalone to recall and familiarize before asking. Shortcut for the Cortex skill's recall intent.
argument-hint: [topic]
version: 1.0.0.4
---

# Context Search — Redirect

Thin invoker for the **Cortex** skill's recall intent (sessions, ISAs, conversations by topic or date phrase).

```
Skill("Cortex", "recall $ARGUMENTS")
```
