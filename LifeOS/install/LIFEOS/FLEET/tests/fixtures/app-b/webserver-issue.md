app-b's Playwright e2e specs (`apps/app-b/web/playwright.config.ts`) expect a running stack at `http://localhost:5173` (Vite, proxying `/api` to the API server on `VITE_API_PORT`, default 3001), but the config has no `webServer` entry. Nothing starts the app, so on any machine without a hand-started stack every spec fails before a test body runs. That's every CI runner and Fleet box, which is why build runs for a recent fix couldn't produce before/after proof.

The config also sets `channel: 'chrome'`. Fleet boxes now serve their own Chrome for Testing at that path, so that part is handled.

What done looks like:
- `playwright.config.ts` gets a `webServer` entry (one per process, or a single script) that starts the API server and Vite with a local seeded database, waits for both to answer, and reuses an already-running stack when `APP_E2E_BASE_URL` is set or a server is already up (`reuseExistingServer`).
- The setup works offline once dependencies are installed: no calls to staging or any other remote service.
- `npx playwright test <one spec>` from `apps/app-b/web` passes on a clean Linux checkout with no stack running beforehand.
- The README or a comment next to the config says how the e2e stack starts.

Out of scope: changing the specs themselves, and running e2e in CI (that's a separate call).
