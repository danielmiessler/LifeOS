---
name: sa
description: Security assessment — a comprehensive security audit of the entire system. Runs every finder in the security-audit manifest, then the legs no finder covers (the ThreatModel review, the harness's own guards and secrets hygiene, an independent cross-vendor read of our security code), files each weakness in Achilles, and opens on one line answering "how exposed am I right now?". Never launches Pentest or touches an asset. Shortcut for the ThreatModel skill's SecurityAudit intent, comprehensive run. Bare "sa" means the same thing.
argument-hint: "[latest] — empty runs the comprehensive audit; \"latest\" reads the newest report"
version: 1.0.0.0
---

# /sa — security assessment

Thin invoker. The single source of truth is `skills/ThreatModel/Intents/SecurityAudit.md` § Comprehensive run.

```
invoke the `ThreatModel` skill with the argument `security audit, comprehensive run $ARGUMENTS`
```

`vm` stays the fix loop for open criticals and highs; `vs` stays the vuln-sites refresh.
