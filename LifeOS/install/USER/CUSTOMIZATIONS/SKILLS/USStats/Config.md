---
provenance: template
version: 1.0.0.0
---

# USStats — install config

Add each setting you use on its own `key: value` line. `skills/USStats/Tools/UsStatsConfig.ts` reads these settings at run time. `USSTATS_DATA_URL` overrides `data_url`.

For Analyze and SyncCheck, use a published almanac that follows the Data Contract in `skills/USStats/SKILL.md`, or assemble that JSON from your chosen series, cite each source, and publish the file at an HTTP(S) endpoint. Set `data_url` to the URL of the JSON file.

For UpdateData, prepare an existing US-Common-Metrics dataset. Copy its master Markdown file, current and historical CSVs, and methodology note into `LIFEOS/USER/DATA/US-Common-Metrics/`, or set `USMETRICS_DATA_DIR` to the existing dataset folder. See the dataset instructions in `skills/USStats/Setup.md`.

- `data_url` (required for Analyze and SyncCheck): the JSON almanac endpoint, schema in `skills/USStats/SKILL.md` § Data Contract.
- `site_name` (optional): the name printed in CLI help.
- `seed_source` (optional): where the four US-Common-Metrics seed files come from, printed when the dataset is unseeded.
- `seed_checkout_hint` (optional): the checkout path hint printed beside `seed_source`.
