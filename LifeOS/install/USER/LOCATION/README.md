---
provenance: template
version: 1.0.0.0
---

# LOCATION — where you are, from your phone

This folder holds the settings for LifeOS's one answer to "where is the principal right now". The setup guide is `LIFEOS/DOCUMENTATION/Setup/Location.md`; the design is `LIFEOS/DOCUMENTATION/Location/LocationSystem.md`.

- `config.json`: the settings file you write. Your Worker's `url` (once you have deployed it), your `home` point, and the two tuning numbers. The template ships a placeholder home at latitude 0, longitude 0; replace it before your first sync.
- `current.json`: written by `bun LIFEOS/LOCATION/Location.ts sync`. The newest fix, mode 0600. Do not edit it and do not commit it.
- `state.json`: written by the sync. Jump and timezone guards. Do not edit it.
- `places.json`: optional. The places you name, each with `name`, `lat`, `lon`, `radius_m`, optional `alt_m` and `alt_tol_m` (a height window that tells floors apart), optional `spots` inside it, optional `city` (your own name for the town the place is in), and optional `home: true` (a fix inside it counts as at home). You write it, or `bun LIFEOS/LOCATION/Location.ts calibrate <place> <spot>` adds a measured spot; mode 0600; do not commit it.

Nothing here holds a bearer token. The read token lives in your login Keychain; a phone running Overland keeps its write token in that app (and, hashed, in the Worker's database), and a phone running Here holds no token at all, only a signing key inside its Secure Enclave.
