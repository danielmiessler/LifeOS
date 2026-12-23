# Linux box prerequisites

Add `prerequisites` beside `repos` in `USER/CONFIG/fleet-repos.json`. The following registry uses an invented origin and package names.

```json
{
  "repos": ["https://forge.invalid/orchard/atlas"],
  "prerequisites": {
    "https://forge.invalid/orchard/atlas": {
      "packages": ["atlas-cli", "libatlas-dev"],
      "fonts": ["fonts-orchard"],
      "playwright": {
        "browsers": ["chromium", "firefox"],
        "deps": ["chromium", "firefox", "webkit"]
      }
    }
  }
}
```

- Use Debian package names for both `packages` and `fonts`. Fleet checks dpkg and uses the same passwordless sudo and apt installer as the fixed manifest.
- Each list is optional. `playwright.deps` defaults to the browsers listed. Use `[]` to skip system dependencies or specify `deps` alone for a machine that only needs libraries. Supported browsers are `chromium`, `firefox` and `webkit`.
- Fleet combines registered repos on each Linux worker. Packages and fonts can install before the first sync. Playwright needs a synced commit with one exact stable version in the root `package-lock.json`. Missing or conflicting pins leave a named step for the operator.

Run `fleet check <host>` to see each item and any CI drift. The check warns about invalid declarations and continues with the other repos. If it cannot read the registry, it still checks the base manifest. Plans and installs require a valid registry. `fleet install <host> --plan` previews missing pieces. Run `fleet install <host>` after syncing a new Playwright pin or changing the registry. Enrollment and patch use the same installer.

Before placing work, Fleet checks the last recorded install version in its cached check. If the version is older than the manifest or the check found no record, Fleet runs the installer once for that box. Automatic placement tries another box if the install is busy, fails, or needs a person. A named request stays on its requested box and reports the reason if blocked. Fleet records the outcome in Replay, falling back to `check.json.installs.jsonl` beside the check state. Set `"autoCatchUp": false` at the top level of `USER/CONFIG/fleet.json` to disable this step fleet-wide.

Browser downloads live under `$HOME/fleet-cache/playwright/<version>`. Each run gets a read-only registry of links to the revision directories matching its Playwright core version. Fleet publishes each browser separately with a `.ready-<browser>` receipt after installation and a startup check. A run with only Firefox or WebKit ready can still use Chrome for Testing for Chromium. System libraries live on the OS. Fleet records a successful `install-deps` per version and browser in the cache. If libraries are removed manually, remove the matching `.deps-<browser>` receipt and rerun Fleet install.

Fleet reads workflow `run` steps from the last synced commit of each registered repo, including repos without declarations. It checks literal package names in `apt install` and `apt-get install` and browser names in Playwright `install` and `install-deps` commands. Both `playwright` and `@playwright/test` may include a version or tag. `--with-deps` requires both lists. A browser command with no names means all three. Fleet ignores GitHub Actions expressions. Findings include the repo key, commit and workflow path. Review them before editing the registry. The scanner cannot resolve shell variables, external scripts or composite actions. It never executes workflow commands or adds packages to the registry.

## Browser tests

Fleet also reads each `playwright.config.*` in the synced commit as text. It never evaluates the config. Fleet resolves relative imports one level deep. `fleet check` lists three kinds of item for each box. Each item reads present or missing:

- Playwright's own browser for the pinned version. A config names this with `browserName`, otherwise it is `chromium`. `fleet install` installs it like a declared browser.
- `repo.<key>.channel.<name>` for each `channel: 'chrome'`, `'chrome-beta'` or `'msedge'` a config names. Playwright launches these from a fixed path (`/opt/google/chrome/chrome` and so on) and ignores `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. On Linux the sandbox binds Fleet's test browser (Chrome for Testing) at that path, so the item is present once `fleet install` has placed the test browser. Nothing is installed system-wide and no sudo is needed. Seatbelt on macOS cannot redirect a path, so a Mac needs the browser installed in `/Applications`.
- `repo.<key>.app.<port>` for a `baseURL` on localhost when the config starts no `webServer`. Checks run without the host network, so an app that is already running on the box is out of reach. This item stays missing until the config gets a `webServer`. The quality gate does not need it when the repo's `proof.localApp` covers the spec: that command starts the app inside the sandbox around each run, as it does for close-out proof.

Before the quality gate runs a Playwright spec, the box checks the same items for the package's config. Fleet also treats a spec run as an environment failure when no test passed and every failure is a missing browser executable, `Run "npx playwright install`, or a refused connection to the local baseURL. Either way the run stops with one line:

    prerequisite missing on <host>: <what> (<where it is required>) — install: <how>

That result is not a failed build and is not a strike against the unit. The unit keeps its checkout, and the next gate is placed on a box that is not known to lack the item. Fleet keeps the boxes it found lacking in `prerequisite-gaps.json` beside the check state. A later `fleet check` of the box clears its record. A spec that runs and fails still fails the gate.
