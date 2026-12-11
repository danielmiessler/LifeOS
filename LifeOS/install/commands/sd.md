---
name: sd
description: State delta — where current state stands against ideal state across every TELOS dimension and measured target, as a short terminal read plus a visual on share, given as a link (opened in the principal's browser only when their message asks). Shortcut for the Telos skill's StateDelta intent. Bare "sd" means the same thing.
argument-hint: "[optional: a dimension to focus on, or \"no page\" for the terminal read only]"
version: 1.0.0.1
---

# sd — State delta

{{PRINCIPAL_NAME}} typing `/sd` (or a bare `sd`) IS them asking for the Telos skill's **StateDelta** intent.

```
Skill("Telos", "StateDelta. $ARGUMENTS")
```

- The intent (`skills/Telos/Intents/StateDelta.md`) is the method; this command adds nothing to it.
- "no page" skips the share page; a named dimension narrows the terminal read, and the page still shows the whole picture.
