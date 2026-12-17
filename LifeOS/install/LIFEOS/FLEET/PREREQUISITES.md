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

Browser downloads live under `$HOME/fleet-cache/playwright/<version>`. Each run gets a read-only registry of links to the revision directories matching its Playwright core version. Fleet publishes each browser separately with a `.ready-<browser>` receipt after installation and a startup check. A run with only Firefox or WebKit ready can still use Chrome for Testing for Chromium. System libraries live on the OS. Fleet records a successful `install-deps` per version and browser in the cache. If libraries are removed manually, remove the matching `.deps-<browser>` receipt and rerun Fleet install.

Fleet reads workflow `run` steps from the last synced commit of each registered repo, including repos without declarations. It checks literal package names in `apt install` and `apt-get install` and browser names in Playwright `install` and `install-deps` commands. Both `playwright` and `@playwright/test` may include a version or tag. `--with-deps` requires both lists. A browser command with no names means all three. Fleet ignores GitHub Actions expressions. Findings include the repo key, commit and workflow path. Review them before editing the registry. The scanner cannot resolve shell variables, external scripts or composite actions. It never executes workflow commands or adds packages to the registry.
