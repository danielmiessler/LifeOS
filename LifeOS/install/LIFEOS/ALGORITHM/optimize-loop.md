---
status: redirect
---

# Optimize Loop Protocol — Moved

> **Retired.** The mode system is gone — `mode:` is never written on new
> ISAs (`LIFEOS/DOCUMENTATION/ISA/ISAFormat.md`). Nothing below is operative.
>
> **This file has moved.** Historical Optimize mode doctrine is at [`modes/optimize.md`](archive/modes/optimize.md).
>
> Reason: the 2026-05-13 mode reorg consolidated per-mode docs into a single `modes/` directory. See [`modes/README.md`](archive/modes/README.md) for the full mode taxonomy.

## Where things live now

- **Optimize mode doctrine:** [`modes/optimize.md`](archive/modes/optimize.md) — metric vs eval modes, parameters, presets, the optimization loop, ISC guard-rail role
- **Mode taxonomy:** [`modes/README.md`](archive/modes/README.md)
- **Parameter schema:** [`archive/parameter-schema.md`](archive/parameter-schema.md)
- **Eval mode guide:** [`eval-guide.md`](eval-guide.md)
- **Target types:** [`archive/target-types.md`](archive/target-types.md)
- **Successor:** the Optimize skill was absorbed into the HillClimb skill on 2026-10-01 (`skills/HillClimb/`; metric mode → `skills/HillClimb/Intents/Metric.md`, eval mode → `skills/HillClimb/Intents/Prompt.md`).

## Backwards-compat note

References to this file from older code/docs still resolve to this redirect pointer. When you update Optimize logic, update [`modes/optimize.md`](archive/modes/optimize.md) — not this file.
