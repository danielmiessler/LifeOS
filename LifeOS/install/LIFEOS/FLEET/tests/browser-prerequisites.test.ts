import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CFT_VERSION, channelMounts, channelPath, environmentFailure, packageConfig, readPlaywrightConfig } from "../jobs/playwright";
import { checkFiles, type TestPlan } from "../jobs/quality-checks";
import { prerequisiteLine } from "../lib/prerequisites";

const supervisor = await import("../jobs/claude-play");
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures/app-b", name), "utf8");
const CONFIG = fixture("playwright.config.ts.txt");
const SPEC = "apps/app-b/web/e2e/header-overlap.spec.ts";
const CFT_DIR = process.arch === "arm64" ? "chrome-linux-arm64" : "chrome-linux64";
const put = (dir: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), text); }
};

/** A quality run folder holding the app-b package with its real Playwright config, on a box with or without Fleet's browsers. */
function appB(o: { cft?: boolean; cache?: boolean; config?: string } = {}) {
  const realHome = realpathSync(mkdtempSync(join(tmpdir(), "fleet-app-b-")));
  roots.push(realHome);
  const run = join(realHome, "fleet/worker/quality-1"), work = join(run, "work");
  put(work, {
    "apps/app-b/web/package.json": JSON.stringify({ name: "app-b", devDependencies: { "@playwright/test": "^1.63.0" } }),
    "apps/app-b/web/playwright.config.ts": o.config ?? CONFIG,
    "apps/app-b/web/playwright.shared.ts": fixture("playwright.shared.ts.txt"),
    [SPEC]: "import { test } from '@playwright/test';\ntest('no control or text overlaps another', async ({ page }) => { await page.goto('/'); });\n",
    "node_modules/playwright-core/package.json": JSON.stringify({ version: "1.63.0" }),
    "node_modules/playwright-core/browsers.json": JSON.stringify({ browsers: [{ name: "chromium", revision: "1200" }, { name: "chromium-headless-shell", revision: "1200" }] }),
    "node_modules/.bin/playwright": "#!/bin/sh\nexit 1\n",
  });
  for (const d of ["home", "tmp"]) mkdirSync(join(run, d));
  const chrome = join(realHome, ".local/share/fleet/test-browser", CFT_VERSION, CFT_DIR, "chrome");
  if (o.cft) put(dirname(chrome), { chrome: "#!/bin/sh\necho chrome-for-testing\n" });
  if (o.cft) chmodSync(chrome, 0o755);
  const cache = join(realHome, "fleet-cache/playwright/1.63.0");
  if (o.cache) put(cache, { ".ready-chromium": "", "chromium-1200/chrome-linux64/chrome": "", "chromium_headless_shell-1200/chrome-linux/headless_shell": "" });
  const box = { ...supervisor, runExtras: (_: string, r: string) => supervisor.runExtras(realHome, r) };
  return { realHome, run, work, chrome, box };
}

const plan = (before = true): TestPlan => ({
  files: [{ file: SPEC, dir: "apps/app-b/web", runner: "playwright", before, cases: [{ name: "no control or text overlaps another", line: 2 }] }],
  tests: "", source: "",
});
const noRun = () => { throw new Error("no spec may run when a prerequisite is missing"); };

// The app-b runs' own error, as Playwright's JSON report carries it, taken from the quality log.
const LOG = fixture("header-overlap.before.log");
const LAUNCH = /Error: (browserType\.launch: [^\n]+)\n\s+(Run "npx playwright install chrome")/.exec(LOG)!.slice(1).join("\n");
const report = (results: { status: string; message?: string }[]) => JSON.stringify({
  suites: [{ specs: [{ title: "no control or text overlaps another", line: 2,
    tests: results.map(r => ({ status: r.status === "passed" ? "expected" : "unexpected", results: [{ status: r.status, ...(r.message && { error: { message: r.message } }) }] })) }] }],
  errors: [],
});
const WEB_SERVER = CONFIG.replace("  retries: 1,", "  retries: 1,\n  webServer: { command: 'bun run dev', url: 'http://localhost:5173' },");

test("the app-b config is read as text: channel chrome, the shared module, a local baseURL and no webServer", () => {
  expect(LAUNCH).toBe("browserType.launch: Chromium distribution 'chrome' is not found at /opt/google/chrome/chrome\nRun \"npx playwright install chrome\"");
  const { work } = appB();
  expect(packageConfig(join(work, "apps/app-b/web"))).toEqual({ path: "playwright.config.ts",
    config: { channels: ["chrome"], browsers: ["chromium"], baseURL: "http://localhost:5173", webServer: false } });
  expect(readPlaywrightConfig(CONFIG, { APP_E2E_BASE_URL: "https://staging.invalid" }).baseURL).toBe("https://staging.invalid");
  expect(readPlaywrightConfig("// channel: 'chrome'\nexport default { use: { channel: 'msedge' } };").channels).toEqual(["msedge"]);
  expect(channelPath("chrome", "darwin")).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  expect(channelPath("chrome-beta", "linux")).toBe("/opt/google/chrome-beta/chrome");
});

test.skipIf(process.platform !== "linux")("channel 'chrome' resolves to Fleet's test browser at /opt/google/chrome/chrome inside the sandbox", () => {
  const { realHome, run, work, chrome } = appB({ cft: true });
  const extras = supervisor.runExtras(realHome, run);
  expect(extras.channels).toEqual([{ channel: "chrome", path: "/opt/google/chrome/chrome", executable: chrome, source: join(run, "channel-chrome") }]);
  expect(readlinkSync(join(run, "channel-chrome", "chrome"))).toBe(chrome);
  for (const checksOnly of [true, false]) {
    const prefix = supervisor.sandboxPrefix({ os: "linux", realHome, run, work, audit: false, ...extras }, checksOnly).join("\0");
    expect(prefix).toContain(["--ro-bind", join(run, "channel-chrome"), "/opt/google/chrome"].join("\0"));
    expect(prefix).toContain(["--ro-bind", dirname(chrome), dirname(chrome)].join("\0"));
  }
  const edge = appB({ cft: true, config: CONFIG.replace("channel: 'chrome'", "channel: 'msedge'") });
  expect(channelMounts(edge.realHome, edge.run, ["msedge"])).toMatchObject([{ path: "/opt/microsoft/msedge/msedge", source: join(edge.run, "channel-msedge") }]);
  expect(readlinkSync(join(edge.run, "channel-msedge", "msedge"))).toBe(edge.chrome);
  const bare = appB();
  expect(supervisor.runExtras(bare.realHome, bare.run).channels).toEqual([]);
});

const namespaces = process.platform === "linux" && Bun.which("bwrap") &&
  Bun.spawnSync(["bwrap", "--ro-bind", "/", "/", "--unshare-net", "/bin/true"]).exitCode === 0;

test.skipIf(!namespaces)("bubblewrap launches the bound channel path", () => {
  const { realHome, run, work } = appB({ cft: true });
  const box = { os: "linux" as const, realHome, run, work, audit: false, ...supervisor.runExtras(realHome, run) };
  supervisor.prepareViteMounts(box);
  const prefix = supervisor.sandboxPrefix(box, true);
  const r = Bun.spawnSync([...prefix, "/opt/google/chrome/chrome"]);
  expect(r.stdout.toString().trim()).toBe("chrome-for-testing");
});

test.skipIf(process.platform !== "linux")("the checks-only sandbox binds Playwright's private registry read-only, though it leaves the run folder out", () => {
  const { realHome, run, work } = appB({ cft: true, cache: true });
  const extras = supervisor.runExtras(realHome, run);
  const registry = extras.browser!.env.PLAYWRIGHT_BROWSERS_PATH;
  expect(dirname(registry)).toBe(run);
  const prefix = supervisor.sandboxPrefix({ os: "linux", realHome, run, work, audit: false, ...extras }, true).join("\0");
  expect(prefix).not.toContain(["--ro-bind", run, run].join("\0"));
  expect(prefix).toContain(["--ro-bind", registry, registry].join("\0"));
  expect(prefix).toContain(["--setenv", "PLAYWRIGHT_BROWSERS_PATH", registry].join("\0"));
  for (const shared of extras.browser!.readOnly) expect(prefix).toContain(["--ro-bind", shared, shared].join("\0"));
});

test.skipIf(!namespaces)("bubblewrap launches Playwright's unbranded browser through the registry in the checks-only sandbox", () => {
  const { realHome, run, work } = appB({ cft: true });
  const box = { os: "linux" as const, realHome, run, work, audit: false, ...supervisor.runExtras(realHome, run) };
  supervisor.prepareViteMounts(box);
  const prefix = supervisor.sandboxPrefix(box, true);
  const r = Bun.spawnSync([...prefix, "/bin/sh", "-c", '"$PLAYWRIGHT_BROWSERS_PATH"/chromium-1200/chrome-linux64/chrome; (: > "$PLAYWRIGHT_BROWSERS_PATH"/x) 2>/dev/null || echo read-only']);
  expect(r.stdout.toString().trim()).toBe("chrome-for-testing\nread-only");
});

test("macOS cannot move a path: an installed bundle is allowed in Seatbelt, a missing one is named for a person to install", () => {
  const path = channelPath("chrome", "darwin");
  const bundle = "/Applications/Google Chrome.app";
  const profile = supervisor.seatbeltProfile({ audit: false, realHome: "/srv/fleet-test/box", run: "/srv/fleet-test/box/fleet/worker/r", work: "/srv/fleet-test/box/fleet/worker/r/work",
    channels: [{ channel: "chrome", path, executable: path }] });
  expect(profile).toContain(`(subpath "${bundle}")`);
  expect(profile.split("\n").find(l => l.startsWith("(allow file-map-executable"))).toContain(bundle);
  if (!existsSync(path)) expect(channelMounts("/srv/fleet-test/box", "/srv/fleet-test/box/fleet/worker/r", ["chrome"], "darwin")).toEqual([]);
  const { work } = appB({ cache: true });
  expect(supervisor.browserGap({ dir: join(work, "apps/app-b/web"), work, file: SPEC, registry: undefined, channels: [], platform: "darwin" }))
    .toMatchObject({ what: "Playwright 1.63.0's chromium (chromium-1200)" });
});

test.skipIf(process.platform !== "linux")("a box without the channel browser stops before any spec runs, with one loud line", async () => {
  const { run, box } = appB({ cache: true });
  const result = await checkFiles(run, plan(), box, noRun);
  expect(result).toEqual({ prerequisite: {
    what: "browser channel 'chrome' at /opt/google/chrome/chrome", where: "channel: 'chrome' in apps/app-b/web/playwright.config.ts", byFleet: true,
    how: `Fleet's test browser (Chrome for Testing ${CFT_VERSION}), which the sandbox binds at /opt/google/chrome/chrome`,
  } });
  if (!result || Array.isArray(result)) throw new Error("expected a prerequisite");
  expect(prerequisiteLine({ ...result.prerequisite, host: "box3" })).toBe("prerequisite missing on box3: browser channel 'chrome' at /opt/google/chrome/chrome " +
    "(channel: 'chrome' in apps/app-b/web/playwright.config.ts) — install: fleet install box3 " +
    `(Fleet's test browser (Chrome for Testing ${CFT_VERSION}), which the sandbox binds at /opt/google/chrome/chrome)`);
});

test.skipIf(process.platform !== "linux")("Playwright's own browser for the repo's version, then the app at a local baseURL, are checked the same way", async () => {
  const bare = appB();
  expect(await checkFiles(bare.run, plan(), bare.box, noRun)).toMatchObject({ prerequisite: {
    what: "Playwright 1.63.0's chromium (chromium-1200)", where: `${SPEC}, apps/app-b/web/playwright.config.ts`, byFleet: true } });
  const browsers = appB({ cft: true, cache: true });
  const app = await checkFiles(browsers.run, plan(), browsers.box, noRun);
  expect(app).toMatchObject({ prerequisite: { what: "the app at http://localhost:5173",
    where: "baseURL in apps/app-b/web/playwright.config.ts, which starts no webServer", how: expect.stringContaining("give apps/app-b/web/playwright.config.ts a webServer") } });
  expect(app && "prerequisite" in app && app.prerequisite.byFleet).toBeUndefined();
});

/** Every prerequisite present; the spec run writes `log` and the JSON `report` the way Playwright does. */
async function specRun(log: string, json: string) {
  const { run, box } = appB({ cft: true, cache: true, config: WEB_SERVER });
  const runs: string[] = [];
  const result = await checkFiles(run, plan(), box, (cmd) => {
    const body = cmd.at(-1)!;
    expect(body).toStartWith("playwright test --workers=1 'e2e/header-overlap.spec.ts' '--reporter=json'");
    const file = / > '([^']+)' 2>&1$/.exec(body)![1]!;
    runs.push(file);
    writeFileSync(file, log);
    writeFileSync(file.replace(/\.log$/, ""), json);
    return { started: true, out: "", status: 1, timedOut: false };
  });
  return { result, runs };
}

test.skipIf(process.platform !== "linux")("a spec run that dies on the app-b launch error is a prerequisite, not a failed build", async () => {
  const { result, runs } = await specRun(LOG, report([{ status: "failed", message: LAUNCH }, { status: "failed", message: LAUNCH }]));
  expect(runs).toHaveLength(1);
  expect(result).toEqual({ prerequisite: {
    what: "browser channel 'chrome' at /opt/google/chrome/chrome", byFleet: true,
    where: `${SPEC}, run with apps/app-b/web/playwright.config.ts`,
    how: `Fleet's test browser (Chrome for Testing ${CFT_VERSION}), which the sandbox binds at /opt/google/chrome/chrome`,
  } });
});

test.skipIf(process.platform !== "linux")("a spec that runs and fails is still a failure the gate judges", async () => {
  const assertion = "Error: expect(received).toBe(expected)\n\nExpected: 0\nReceived: 3";
  const { result } = await specRun("  1 failed\n" + assertion, report([{ status: "failed", message: assertion }, { status: "failed", message: LAUNCH }]));
  expect(result).toMatchObject([{ before: { code: 1, outcomes: ["failed"] }, after: { code: 1, outcomes: ["failed"] } }]);
});

test("known environment errors before any test body: browser not found, playwright install, a refused baseURL", () => {
  const o = { where: SPEC, baseURL: "http://localhost:5173" };
  expect(environmentFailure(fixture("caption-case.after.log"), "", o)).toMatchObject({ what: "browser channel 'chrome' at /opt/google/chrome/chrome" });
  expect(environmentFailure("", report([{ status: "failed", message: LAUNCH }, { status: "skipped" }]), o)).toMatchObject({ byFleet: true });
  expect(environmentFailure("", report([{ status: "failed", message: LAUNCH }, { status: "passed" }]), o)).toBeUndefined();
  expect(environmentFailure("", report([{ status: "failed", message: "browserType.launch: Executable doesn't exist at /pw/chromium_headless_shell-1200/chrome-linux/headless_shell" }]), o))
    .toMatchObject({ what: "Playwright's browser /pw/chromium_headless_shell-1200/chrome-linux/headless_shell" });
  expect(environmentFailure("Error: Run \"npx playwright install\"", "", o)).toMatchObject({ what: "Playwright's browsers" });
  const refused = report([{ status: "failed", message: "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/orders" }]);
  expect(environmentFailure("", refused, o)).toMatchObject({ what: "the app at http://localhost:5173" });
  expect(environmentFailure("", JSON.stringify({ errors: [{ message: "Error: connect ECONNREFUSED 127.0.0.1:5173" }] }), o)).toMatchObject({ what: "the app at http://localhost:5173" });
  expect(environmentFailure("", refused, { ...o, baseURL: "http://localhost:4000" })).toBeUndefined();
  expect(environmentFailure("", report([{ status: "failed", message: "expect(locator).toBeVisible() failed" }]), o)).toBeUndefined();
});

test("fleet check lists the browser prerequisites of the repo's Playwright configs and reads each present or missing on the box", async () => {
  const { machineManifest } = await import("../lib/prerequisites");
  const { checkMachine } = await import("../lib/probe");
  const { manifestProbe, piecesFor } = await import("../lib/manifest");
  const { machineLine } = await import("../lib/line");
  const { repoPrerequisites } = await import("../lib/repo");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "fleet-check-")));
  roots.push(home);
  const previous = process.env.FLEET_REPOS;
  try {
    const origin = "https://forge.invalid/org/app-b";
    process.env.FLEET_REPOS = join(home, "repos.json");
    writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ repos: [origin] }));
    const [{ key }] = repoPrerequisites() as [{ key: string }];
    const git = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...args], { stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    const source = join(home, "src"), bare = join(home, "fleet-repos", key + ".git");
    put(source, {
      "package-lock.json": JSON.stringify({ packages: { "": {}, "node_modules/@playwright/test": { version: "1.63.0" }, "node_modules/playwright-core": { version: "1.63.0" } } }),
      "apps/app-b/web/playwright.config.ts": CONFIG, "apps/app-b/web/playwright.shared.ts": fixture("playwright.shared.ts.txt"),
      "apps/app-b/web/node_modules/stale/playwright.config.ts": "export default { use: { channel: 'msedge' } };",
    });
    mkdirSync(bare, { recursive: true });
    git(bare, "init", "-q", "--bare");
    git(source, "init", "-q");
    git(source, "add", "-A", "-f");
    git(source, "commit", "-q", "-m", "app-b");
    git(source, "push", "-q", bare, "HEAD:refs/fleet/synced");

    const machine = { name: "box3", ssh: "box3", os: "linux", owned: true, enrolled: new Date().toISOString() } as const;
    // The probe picks its branch with uname, so the simulated box answers as Linux on any host.
    const bin = join(home, "bin");
    put(bin, { uname: "#!/bin/sh\necho Linux\n" });
    chmodSync(join(bin, "uname"), 0o755);
    const env = { HOME: home, PATH: bin + ":" + dirname(process.execPath) + ":/usr/bin:/bin", TMPDIR: home };
    let repoProbe = "";
    const transport = (_: unknown, command: string) => {
      if (command.includes("bun --no-env-file -e")) return { argv: ["/bin/sh", "-c", command], env };
      const facts = ["os=Linux", "bwrapworker=yes", ...piecesFor({ os: "linux" }).map(p =>
        ("fact" in p.check ? p.check.fact : "piece." + p.id) + "=" + ("exact" in p.pin ? p.pin.exact : "installed"))].join("\n");
      return { argv: ["/bin/sh", "-c", 'echo "$1"\n' + repoProbe, "probe", facts], env };
    };
    const { pieces } = await machineManifest(machine, transport);
    const repo = pieces.filter(p => p.id.startsWith("repo."));
    expect(repo.map(p => p.id)).toEqual(["repo.playwright.1.63.0.chromium", `repo.${key}.channel.chrome`, `repo.${key}.app.5173`]);
    expect(repo.map(p => p.name)).toEqual(["playwright install chromium", "browser channel 'chrome' at /opt/google/chrome/chrome", "the app at localhost:5173"]);
    expect(repo[1]!.purpose).toContain("apps/app-b/web/playwright.config.ts launches channel 'chrome'");
    repoProbe = manifestProbe(repo).replace(/^\/bin\/sh -c /, "eval ");
    const check = async () => machineLine(await checkMachine(machine, { transport, deep: false, host: () => null }));
    const missing = await check();
    for (const piece of repo) expect(missing).toContain(piece.id + " missing");
    expect(missing).toContain("fleet install box3 brings Fleet's test browser");
    put(join(home, ".local/share/fleet/test-browser", CFT_VERSION, CFT_DIR), { chrome: "" });
    chmodSync(join(home, ".local/share/fleet/test-browser", CFT_VERSION, CFT_DIR, "chrome"), 0o755);
    put(join(home, "fleet-cache/playwright/1.63.0"), { ".ready-chromium": "", "chromium-1200/chrome-linux64/chrome": "" });
    chmodSync(join(home, "fleet-cache/playwright/1.63.0/chromium-1200/chrome-linux64/chrome"), 0o755);
    const present = await check();
    expect(present).toContain(`repo.playwright.1.63.0.chromium present, repo.${key}.channel.chrome present`);
    expect(present).toContain(`repo.${key}.app.5173 missing`);
  } finally {
    if (previous === undefined) delete process.env.FLEET_REPOS;
    else process.env.FLEET_REPOS = previous;
  }
});
