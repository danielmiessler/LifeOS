import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";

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
