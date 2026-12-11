# ImportPrevious

Brings USER data from an earlier LifeOS install, or a backup of one, into this install: quarantined first, live only after the principal's yes. LIFEOS/USER is an execution and prompt surface (Pulse jobs, workflow actions, Vigil adapters, Pulse pages, memory that hooks inject into every session, the .env every tool loads), so a backup is outside input as a whole. Run it after Setup has linked the USER tree, and before the Interview.

```
bun Tools/ImportPrevious.ts --from <dir>                        # dry run: what the backup holds, by category; nothing written
bun Tools/ImportPrevious.ts --from <dir> --apply --json         # stage it in quarantine; nothing goes live
bun Tools/ImportPrevious.ts --show <category|own-yes|all>       # the staged names, grouped with why, for the principal's own terminal
bun Tools/ImportPrevious.ts --activate --all-reviewed --json    # after the principal's yes: promote the identity and memory documents
bun Tools/ImportPrevious.ts --activate <id|path> --json         # promote one staged file (replaces an edited live file after a backup)
```

**Stage (`--apply`).** The whole backup is copied into `<configRoot>/.lifeos-import-staging/<id>/`: directories 0700, files 0600 named by opaque ids (`f000001`…), each read through a descriptor opened without following links, with `manifest.json` holding each file's USER-relative path, sha256, size, category and modification time. The old `.env` is staged the same way. Nothing enters `LIFEOS/USER`, `MEMORY` or `<configRoot>/.env`.

**Activate (`--activate`).** Each staged file is opened with O_NOFOLLOW, hashed from the descriptor and checked against the manifest (a changed file is refused: stage again). A file this install lacks is written as an O_EXCL temp file and linked into place, which never replaces anything; one that already matches is left; one that is still the untouched shipped template is backed up to `.lifeos-import-backups/<uuid>/` and replaced by an atomic rename; one the user edited is kept (outcome `conflict`) unless the principal names that one file with `--activate <id|path>`, which backs it up and replaces it. Live files are 0600 and new directories 0700; old modification times are kept. From the staged `.env`, only keys named like API keys (`*_API_KEY`, `*_TOKEN`, `*_SECRET` and the like, never `LIFEOS_`, `CLAUDE_`, `NODE_`, `DYLD_`, `PATH` or a proxy, never a retired key) are carried: written at 0600 when this install has no `.env`, appended after a backup when it lacks them, and no existing value is ever changed. Run `Migrate.ts` only after activation.

**The `--json` report carries no text from the backup:** opaque entry ids, categories, counts, the `--from` path the command line gave, a validated version, and the names of the API keys activation would carry (`env.apiKeyNames`, only names matching the API-key shape, never a value). `summary` is the principal's view, one line per category, the API keys by name, and code on its own last line. File names are only in `--show`, which the principal runs in their own terminal.

| Flag | Meaning |
|---|---|
| `--from <dir>` | The earlier install or backup: an old harness root (`~/.claude` or a copy), an old data home (`~/.config/LIFEOS` or a copy), or a USER tree itself. |
| `--config-root <dir>` | This install (default `$CLAUDE_CONFIG_DIR`, else `~/.claude`). Its `LIFEOS/USER` must already exist. |
| `--data-home <dir>` | The old install's data home when its `LIFEOS/USER` links somewhere other than the `.config/LIFEOS` beside `--from`. Only this flag widens where that link may point; the backup's own settings cannot. |
| `--apply` | Stage. Without it the run is a dry run. |
| `--dry-run` | Explicit dry run (the default). Contradicts `--apply`. |
| `--show <category|own-yes|all>` | Print the staged names, sanitized, for a person to read, grouped by category with the plain reason each group needs its own yes. `own-yes` is every file outside the bulk yes. Categories are this install's, recomputed now. |
| `--activate --all-reviewed` | Promote the inert files only: documents (prose, tables, media) in TELOS, PRINCIPAL, DIGITAL_ASSISTANT and MEMORY, plus MEMORY's JSON-lines records, and the API keys of the staged `.env`. A file already identical to the live one is `identical`; every other file stays staged (outcome `needs-own-yes`). |
| `--activate <id|path>` | Promote one staged file (an entry id or its USER-relative path; `.env` for the keys). The only way any other file goes live: one file at a time, after the principal read its name with `--show own-yes` in their own terminal and said yes to it. |
| `--staging <id>` | Act on a named staging instead of the newest. |
| `--json` | Print the import report as JSON (activation always prints JSON). |
| `--allow-dev` | Write into a maintainer dev install. Sandbox use only. |

**Categories:** the bulk yes covers `identity` and `memory` only, and only files inert by what they are (`inertArea`: a document kind inside TELOS, PRINCIPAL, DIGITAL_ASSISTANT or MEMORY, never a dot-name), so a USER file a consumer nobody listed runs or trusts waits for its own yes by default. Every other category needs its own yes, each with a plain reason (`WHY`): `notes` (documents elsewhere, some of which steer LifeOS, such as CONTACTS.md or approval phrases), `settings` (JSON, YAML, TOML and everything under CONFIG), `skill-customizations`, `other`, `startup-prompt` (the USER files in `STARTUP_FILES` of `LIFEOS/TOOLS/StartupContext.ts`), and `runs-commands-or-controls-access`, the known surfaces, shown with the consumer that gives each its power: every path in `POWER_SURFACES` (scripts and pages by extension; any `.env`, `bunfig.toml` or `package.json`; `CONFIG/PULSE.user.toml`; `WORKFLOWS/` and `CUSTOMIZATIONS/WORKFLOWS/`; Vigil adapters; Pulse pages; Bunker configs; `SECURITY/`, `RINGS/`, `RELAY/`, `CONTACTS/`, `WORK/`; `LIFEOS_CONFIG`, settings, services, agent jobs and the hygiene allowlist), classified by what it can do, not its file type. Categories are recomputed at activation and in `--show`, never trusted from the staging manifest. A regular file named `.git` is never staged or activated anywhere (git follows it to repository metadata). The summary opens with: only import a backup you made yourself, because what you bring in has the same say over your assistant as your own setup.

**The staged `.env`:** read with one strict line grammar (lines split on `\n` only; a line with `\r` or any control character is rejected whole; plain or wholly quoted values), API-key names only; only known provider key names are named in the report, the rest are counted (`--show env` names them for the principal). An imported LifeOS `Config.md` never carries `pulse_templates_dir`. `--show` prints every name in full.

**Never staged, counted in `counts.skippedByReason`:** `transcripts`, `harness-state`, `caches`, `dependencies`, `vcs`, `runtime-state` (`MEMORY/STATE` in any case, lock, pid and socket files), `os-junk`, `symlinks`, `special-files`, and `shadowed` (a path an earlier source already supplied, compared case-insensitively). Names are compared case-insensitively, as APFS does.

**Source shapes:** `config-root` (`LIFEOS/USER` real, `in-tree`, or linked into a data home, `linked`; a real `LIFEOS/MEMORY` beside it lands in `USER/MEMORY`), `pai-config-root`, `data-home`, `user-tree`. A link target is never repeated in an error.

**Exit:** 0 ok · 1 not ok · 2 refused (dev install) · 64 usage error.
