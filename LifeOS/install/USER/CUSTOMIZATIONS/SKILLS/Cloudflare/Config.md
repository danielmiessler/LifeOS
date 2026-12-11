---
provenance: template
version: 1.0.0.0
---

# Cloudflare — Config

Facts about your own Cloudflare account. The skill body reads this file; no code parses it. Secrets never go here: the token value lives in `~/.claude/.env`.

## Master token

- Dashboard name: `example-deployer`
- Permissions granted: Workers Scripts edit, Workers Routes edit, D1 edit, Zone DNS edit
- Last checked: probe each endpoint you use and note the date here.

## Workers that read the token at runtime

| Worker | Secret name |
|--------|-------------|
| `example-stats` | `CLOUDFLARE_API_TOKEN` |

## Optional commands

Set `new_zone_sweep` to the command that applies zone defaults, `dev_url_check` to the location of the latest check result, and `scanner_registration` to the steps for registering a hostname. Omit any key for a tool you do not use.
