---
name: ma
description: Memory adopt — clear the statusline's "Adopt memory edits" alert by recording out-of-band edits to the hot-layer memory files (a rename sweep, a hand edit) into the Cortex memory ledger. Bare "ma" means the same thing.
argument-hint: "[--force]"
version: 1.0.0.1
---

# ma — Memory adopt

{{PRINCIPAL_NAME}} typing `/ma` (or a bare `ma`) means **"clear the memory-ledger alert."** The CURRENT STATE line shows `Adopt memory edits: CortexLedger adopt` when PRINCIPAL_MEMORY.md or DA_MEMORY.md was edited outside the memory writer, so the live file no longer matches the ledger's fold (`ledger-fold-drift` in `MemoryHealthCheck.ts`).

Done means:

- Each drifted file is named, with the entries the edit changed shown as ledger-vs-live, before anything is recorded.
- The change is adopted with `bun LIFEOS/TOOLS/CortexLedger.ts adopt $ARGUMENTS`, run at once when the edit is a rename, a rewording or an addition.
- A reworded entry (same prefix, at least 60% of its words kept, up to 3 per pass) is adopted by plain `adopt` with `reason: "reworded"` and the before-and-after pairs on the row. A rewording that falls outside that still refuses with `EDRIFT_LOSSY`; when every "would drop" line has its reworded twin in the live file, `adopt --force` records it.
- An entry the writer refuses (`EINVALID_ENTRY`, usually over the 256-character limit) is trimmed in the file, then adopted. {{PRINCIPAL_NAME}} never runs a command for any of this.
- A file the ledger never anchored refuses with `EUNANCHORED`, because its live entries would become its first row; once its entries are shown and read as the real file, `adopt --force` anchors it.
- An edit that dropped an entry with no twin, or that looks like damage rather than an edit, stops for {{PRINCIPAL_NAME}}'s yes before adopting; the other remedy is `fold --heal`, which erases the live edit.
- A re-run `CortexLedger.ts verify` reports every file `ok`, and the report says so.
