import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

export const CFT_VERSION = "158.0.8127.88";
const browserRoot = ".local/share/fleet/test-browser";
export const BROWSER_DIR = "$HOME/" + browserRoot;
export const CFT_LINUX = "chrome-linux64/chrome";
export const CFT_LINUX_ARM = "chrome-linux-arm64/chrome";
export const PLAYWRIGHT_CACHE = "fleet-cache/playwright";

// A missed tree can expose writable hard links to the dependency master.
export function dependencyTrees(work: string) {
  const modules: string[] = [], packages: string[] = [];
  const queue = [work];
  for (const dir of queue) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name === "package.json") packages.push(dir);
      if (!entry.isDirectory() || entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.name === "node_modules") modules.push(path);
      else queue.push(path);
    }
  }
  return { modules, packages };
}

type BrowserMount = { readOnly: string[]; env: Record<string, string> & { PLAYWRIGHT_BROWSERS_PATH: string } };

// Playwright looks up every browser in a single registry. Expose only published
// revision directories, never a sibling left behind by an interrupted install.
function sharedBrowsers(home: string, modules: string[]) {
  const shared = new Map<string, string>();

  // The dependency master came from this run's lockfile. Never follow a worktree link
  // or use the box's latest sync to select a different run's browser binaries.
  for (const dir of modules) {
    const file = join(dir, "playwright-core", "package.json");
    const meta = lstatSync(file, { throwIfNoEntry: false });
    if (!meta?.isFile() || meta.size > 128 * 1024 || realpathSync(file) !== file) continue;
    let version;
    try { version = JSON.parse(readFileSync(file, "utf8"))?.version; }
    catch { continue; }
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) continue;
    const registry = join(home, PLAYWRIGHT_CACHE, version);
    if (!lstatSync(registry, { throwIfNoEntry: false })?.isDirectory() || realpathSync(registry) !== registry) continue;
    const entries = readdirSync(registry, { withFileTypes: true });
    const ready = new Set(entries.filter(e => e.isFile() && /^\.ready-(chromium|firefox|webkit)$/.test(e.name))
      .map(e => e.name.slice(".ready-".length)));
    if (!ready.size) continue;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const tool = /^(chromium|chromium_headless_shell|firefox|webkit|ffmpeg)(?:_[a-z0-9._]+_special)?-\d+$/.exec(entry.name)?.[1];
      const browser = tool === "chromium_headless_shell" ? "chromium" : tool;
      // ffmpeg is a companion tool installed with the browsers.
      if (browser && (browser === "ffmpeg" || ready.has(browser))) shared.set(entry.name, join(registry, entry.name));
    }
    if (shared.size) break;
  }
  return shared;
}

export function cachedBrowser(home: string, run: string, modules: string[]): BrowserMount | undefined {
  if (process.platform !== "linux") return;
  const shared = sharedBrowsers(home, modules);
  const executable = join(home, browserRoot, CFT_VERSION, process.arch === "arm64" ? CFT_LINUX_ARM : CFT_LINUX);
  const st = lstatSync(executable, { throwIfNoEntry: false });
  const fallback = ![...shared.keys()].some(name => /^chromium(-|_.+_special-)/.test(name)) &&
    st?.isFile() && (st.mode & 0o111) && realpathSync(executable) === executable;
  if (!shared.size && !fallback) return;
  const registry = mkdtempSync(join(run, "playwright-"));
  const readOnly = [...shared.values()];
  const env: BrowserMount["env"] = { PLAYWRIGHT_BROWSERS_PATH: registry, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" };
  for (const [name, path] of shared) symlinkSync(path, join(registry, name));
  if (!fallback) return { readOnly, env };

  readOnly.push(dirname(executable));
  env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = env.CHROME_BIN = executable;
  const links = new Set<string>();
  for (const dir of modules) {
    const file = join(dir, "playwright-core", "browsers.json");
    const meta = lstatSync(file, { throwIfNoEntry: false });
    if (!meta?.isFile() || meta.size > 128 * 1024 || realpathSync(file) !== file) continue;
    let browsers;
    try { browsers = JSON.parse(readFileSync(file, "utf8"))?.browsers; }
    catch { continue; }
    if (!Array.isArray(browsers)) continue;
    for (const browser of browsers) {
      const { name, revision } = browser ?? {};
      if (typeof revision !== "string" || !/^\d{1,10}$/.test(revision)) continue;
      if (name === "chromium") {
        for (const bin of ["chrome-linux64/chrome", "chrome-linux/chrome"]) links.add(`chromium-${revision}/${bin}`);
      } else if (name === "chromium-headless-shell") {
        for (const bin of ["chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell", "chrome-headless-shell-linux/headless_shell"]) {
          links.add(`chromium_headless_shell-${revision}/${bin}`);
        }
      }
    }
  }
  for (const link of links) {
    if (shared.has(link.split("/")[0]!)) continue;
    const path = join(registry, link);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(executable, path);
  }
  return { readOnly, env };
}

/** The fixed paths Playwright launches for a branded channel. It ignores PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH for these. */
export const CHANNELS = {
  chrome: { linux: "/opt/google/chrome/chrome", macos: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
  "chrome-beta": { linux: "/opt/google/chrome-beta/chrome", macos: "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta" },
  msedge: { linux: "/opt/microsoft/msedge/msedge", macos: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
} as const;
export type Channel = keyof typeof CHANNELS;
export const channelPath = (channel: Channel, platform: string = process.platform) => CHANNELS[channel][platform === "darwin" ? "macos" : "linux"];

export type PlaywrightConfig = { channels: string[]; browsers: string[]; baseURL?: string; webServer: boolean };

/** What a Playwright config declares, read as text and never evaluated. Self-contained: inspection ships it to a box as source. */
export function readPlaywrightConfig(text: string, env: Record<string, string | undefined> = {}): PlaywrightConfig {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const literals = (re: RegExp, allowed: string[]) => [...new Set([...code.matchAll(re)].map(m => m[2]!).filter(v => allowed.includes(v)))];
  const channels = literals(/\bchannel\s*:\s*(['"`])([\w-]+)\1/g, ["chrome", "chrome-beta", "msedge"]);
  const browsers = literals(/\bbrowserName\s*:\s*(['"`])([\w-]+)\1/g, ["chromium", "firefox", "webkit"]);
  const expr = /\bbaseURL\s*:\s*([^,\n}]+)/.exec(code)?.[1] ?? "";
  const fromEnv = [...expr.matchAll(/process\.env(?:\.(\w+)|\[\s*['"](\w+)['"]\s*\])/g)].map(m => env[m[1] ?? m[2]!]).find(Boolean);
  const literal = [...expr.matchAll(/(['"`])(https?:\/\/[^'"`\s]+)\1/g)].at(-1)?.[2];
  const baseURL = fromEnv ?? literal;
  return { channels, browsers, ...(baseURL && { baseURL }), webServer: /\bwebServer\s*:/.test(code) };
}

/** The config at `path` merged with the relative modules it imports, through `read` (a file or a git blob). Self-contained. */
export function playwrightConfigAt(read: (path: string) => string | undefined, path: string, parse: typeof readPlaywrightConfig,
  env: Record<string, string | undefined> = {}): PlaywrightConfig | undefined {
  const text = read(path);
  if (text === undefined) return;
  const own = parse(text, env);
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const join = (rel: string) => {
    const parts: string[] = dir ? dir.split("/") : [];
    for (const part of rel.split("/")) {
      if (part === "..") parts.pop();
      else if (part !== ".") parts.push(part);
    }
    return parts.join("/");
  };
  const merged = { ...own, browsers: [...own.browsers] };
  for (const m of text.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const base = join(m[1]!);
    const found = ["", ".ts", ".js", ".mts", ".mjs", ".cts", ".cjs"].map(ext => read(base + ext)).find(t => t !== undefined);
    if (found === undefined) continue;
    const shared = parse(found, env);
    merged.channels = [...new Set([...merged.channels, ...shared.channels])];
    merged.browsers = [...new Set([...merged.browsers, ...shared.browsers])];
    merged.baseURL ??= shared.baseURL;
    merged.webServer ||= shared.webServer;
  }
  if (!merged.browsers.length) merged.browsers = ["chromium"];
  return merged;
}

export const CONFIG_NAMES = ["ts", "js", "mts", "mjs", "cts", "cjs"].map(ext => "playwright.config." + ext);

const readText = (path: string) => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st?.isFile() && st.size <= 256 * 1024 ? readFileSync(path, "utf8") : undefined;
};

/** The config `playwright test` loads in `dir`: the one named after --config, else the default name. */
export function packageConfig(dir: string, args: string[] = [], env: Record<string, string | undefined> = {}) {
  const i = args.findIndex(a => a === "--config" || a === "-c" || a.startsWith("--config="));
  const named = i < 0 ? undefined : args[i]!.startsWith("--config=") ? args[i]!.slice("--config=".length) : args[i + 1];
  const name = named?.replace(/^['"]|['"]$/g, "") ?? CONFIG_NAMES.find(n => readText(join(dir, n)) !== undefined);
  if (!name) return;
  const config = playwrightConfigAt(p => readText(join(dir, p)), name, readPlaywrightConfig, env);
  return config && { path: name, config };
}

/** Every channel a package's default config names. */
export function packageChannels(packages: string[]): Channel[] {
  const found = new Set<Channel>();
  for (const dir of packages) for (const c of packageConfig(dir)?.config.channels ?? []) found.add(c as Channel);
  return [...found];
}

export type ChannelMount = { channel: Channel; path: string; executable: string; source?: string };

/** Make each named channel's fixed path resolve inside the sandbox. On Linux that is Fleet's own test browser, bound at the
 *  path from a run-private folder holding one link; on macOS Seatbelt cannot move a path, so only an installed bundle counts. */
export function channelMounts(home: string, run: string, channels: Channel[], platform: string = process.platform): ChannelMount[] {
  const mounts: ChannelMount[] = [];
  for (const channel of channels) {
    const path = channelPath(channel, platform);
    if (platform === "darwin") {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (st && !st.isDirectory()) mounts.push({ channel, path, executable: path });
      continue;
    }
    const executable = join(home, browserRoot, CFT_VERSION, process.arch === "arm64" ? CFT_LINUX_ARM : CFT_LINUX);
    const st = lstatSync(executable, { throwIfNoEntry: false });
    if (!st?.isFile() || !(st.mode & 0o111) || realpathSync(executable) !== executable) continue;
    const source = join(run, "channel-" + channel);
    mkdirSync(source, { recursive: true, mode: 0o700 });
    const link = join(source, basename(path));
    if (!lstatSync(link, { throwIfNoEntry: false })) symlinkSync(executable, link);
    mounts.push({ channel, path, executable, source });
  }
  return mounts;
}

/** `app`: the repo's own config leaves the app unstarted, so no box can ever run its tests. `data`: the test data set the box lacks. */
export type Missing = { what: string; where: string; how: string; byFleet?: boolean; app?: boolean; data?: string };

/** The browser registry entry Playwright resolves for this package, from the playwright-core it imports. */
function playwrightCore(dir: string, work: string) {
  for (let d = dir; d === work || d.startsWith(work + "/"); d = dirname(d)) {
    const core = join(d, "node_modules", "playwright-core");
    const meta = readText(join(core, "package.json"));
    if (meta === undefined) { if (d === work) break; continue; }
    try {
      const version = JSON.parse(meta)?.version as string;
      const browsers = JSON.parse(readText(join(core, "browsers.json")) ?? "{}")?.browsers as { name?: string; revision?: string }[];
      return { version, revisions: new Map((browsers ?? []).map(b => [b.name, b.revision])) };
    } catch { return; }
  }
}

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?(?:[/?#]|$)/;

/** What a browser test in `dir` needs before it can start: Playwright's own browser for the package's version, each channel
 *  the config names, and a webServer for a local baseURL. The first gap, or undefined. */
export function browserGap(o: { dir: string; work: string; file: string; args?: string[]; env?: Record<string, string | undefined>;
  registry?: string; channels: ChannelMount[]; platform?: string; /** The repo's own command starts the app around this run. */ appStarts?: boolean }): Missing | undefined {
  const found = packageConfig(o.dir, o.args, o.env);
  const label = (p: string) => relative(o.work, join(o.dir, p));
  const core = playwrightCore(o.dir, o.work);
  for (const browser of found?.config.browsers ?? ["chromium"]) {
    const revision = core?.revisions.get(browser);
    if (!core || !revision) continue;
    if (o.registry && lstatSync(join(o.registry, `${browser}-${revision}`), { throwIfNoEntry: false })) continue;
    return { what: `Playwright ${core.version}'s ${browser} (${browser}-${revision})`, byFleet: true,
      where: `${o.file}${found ? `, ${label(found.path)}` : ""}`, how: `the repo's Playwright ${core.version} browsers into ~/${PLAYWRIGHT_CACHE}/${core.version}` };
  }
  if (!found) return;
  const where = label(found.path);
  for (const channel of found.config.channels as Channel[]) {
    if (o.channels.some(m => m.channel === channel)) continue;
    const path = channelPath(channel, o.platform);
    return (o.platform ?? process.platform) === "darwin"
      ? { what: `browser channel '${channel}' at ${path}`, where: `channel: '${channel}' in ${where}`, how: `install ${channel === "msedge" ? "Microsoft Edge" : channel === "chrome-beta" ? "Google Chrome Beta" : "Google Chrome"} into /Applications on the box` }
      : { what: `browser channel '${channel}' at ${path}`, where: `channel: '${channel}' in ${where}`, byFleet: true,
        how: `Fleet's test browser (Chrome for Testing ${CFT_VERSION}), which the sandbox binds at ${path}` };
  }
  // Checks run in their own network namespace, so only a webServer Playwright starts inside it can serve a local baseURL.
  const url = found.config.baseURL;
  if (url && LOCAL.test(url) && !found.config.webServer && !o.appStarts) return { what: `the app at ${url}`, where: `baseURL in ${where}, which starts no webServer`, how: APP_HOW(url, where), app: true };
}

const APP_HOW = (url: string, config: string) =>
  `give ${config} a webServer that starts the app at ${url}; checks run without the host network, so an app already running on the box is out of reach`;

type ReportError = { message?: string };
type ReportResult = { status?: string; error?: ReportError; errors?: ReportError[] };
type ReportSuite = { suites?: ReportSuite[]; specs?: { tests?: { results?: ReportResult[] }[] }[] };
const reportResults = (s: ReportSuite): ReportResult[] =>
  [...(s.specs ?? []).flatMap(x => (x.tests ?? []).flatMap(t => t.results ?? [])), ...(s.suites ?? []).flatMap(reportResults)];

/** A spec run that died on the box's environment before any test body ran: no case passed and every failure, including
 *  one from global setup, is a missing browser or a refused connection to the local baseURL. */
export function environmentFailure(output: string, report: string, o: { where: string; baseURL?: string }): Missing | undefined {
  const local = o.baseURL ? LOCAL.exec(o.baseURL) : null;
  const port = local && (local[2] ?? (o.baseURL!.startsWith("https") ? "443" : "80"));
  const refused = port && new RegExp(String.raw`(?:ECONNREFUSED|ERR_CONNECTION_REFUSED)\b[^\n]*(?:localhost|127\.0\.0\.1|::1\]?):${port}\b`);
  const known = (text: string): Missing | undefined => {
    const channel = /Chromium distribution '([\w-]+)' is not found at (\S+)/.exec(text);
    if (channel) return { what: `browser channel '${channel[1]}' at ${channel[2]}`, where: o.where, byFleet: true,
      how: `Fleet's test browser (Chrome for Testing ${CFT_VERSION}), which the sandbox binds at ${channel[2]}` };
    const executable = /Executable doesn't exist at (\S+)/.exec(text) ?? /Run "npx playwright install ?([\w-]*)"/.exec(text);
    if (executable) return { what: `Playwright's browser${executable[1] ? " " + executable[1] : "s"}`, where: o.where, byFleet: true,
      how: "the repo's Playwright browsers into ~/" + PLAYWRIGHT_CACHE };
    if (refused && refused.test(text)) return { what: `the app at ${o.baseURL}`, where: o.where, how: APP_HOW(o.baseURL!, "the Playwright config") };
  };
  let json: ReportSuite & { errors?: ReportError[] };
  try { json = JSON.parse(report); } catch { return /\b\d+ passed\b/.test(output) ? undefined : known(output); }
  const all = reportResults(json);
  if (all.some(r => r.status === "passed")) return;
  const failures = [...(json.errors ?? []).map(e => e.message ?? ""),
    ...all.filter(r => r.status === "failed" || r.status === "timedOut" || r.status === "interrupted")
      .map(r => [r.error?.message, ...(r.errors ?? []).map(e => e.message)].filter(Boolean).join("\n"))];
  if (!failures.length) return;
  const found = failures.map(known);
  return found.every(Boolean) ? found[0] : undefined;
}
