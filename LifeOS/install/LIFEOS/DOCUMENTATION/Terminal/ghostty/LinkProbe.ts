#!/usr/bin/env bun
// LinkProbe — proves links open in Ghostty while a program holds the mouse, as herdr does, and
// that no click pops Ghostty's context menu.
//
// Two probe windows, each its own Ghostty process with the Helm config only. Clicks are real mouse
// events at the window, sent through Hammerspoon so the link tap sees them.
//
// Window A runs a program that turns on mouse reporting the way herdr does and fills the screen with
// one OSC 8 link to hammerspoon://helmlinkprobe. A plain click must reach the program unchanged (no
// Ctrl bit, because no herdr runs there) with no menu; a Cmd click and a Cmd+Shift click must open
// the link (the tap adds Shift to Cmd; Ghostty opens any link that way).
//
// Window B runs a real herdr in its own session, config and sockets (XDG_CONFIG_HOME in a temp dir),
// with a pane that prints an http link across its top rows. herdr opens web links with `open`, which
// the probe puts first on PATH as a stub that only records the URL, so nothing reaches a browser.
// A plain click on the link must open it; a plain click below it must open nothing and pop no menu.
//
// The probe windows must stay in front for the few seconds it runs; it stops before clicking if
// they are not. macOS only; needs an unlocked screen, herdr, and Hammerspoon with its `hs` CLI and
// the link tap (ghostty_links.lua) loaded.
//
//   bun LinkProbe.ts [--config <ghostty config>] [--json]
// Exit 0 when every row passes, 1 when any fails, 2 when the probe could not run.
import { existsSync, readFileSync, rmSync, appendFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";

const HERE = dirname(import.meta.path);
const GHOSTTY = "/Applications/Ghostty.app/Contents/MacOS/ghostty";
const SCHEME = "helmlinkprobe";
const WEB_URL = "http://127.0.0.1:9/helmlinkprobe/";

type Row = { check: string; pass: boolean; detail: string };

if (process.argv[2] === "--grab") {
  const out = process.argv[3];
  writeFileSync(out, "");
  process.stdin.setRawMode(true);
  process.stdout.write("\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H");
  const rows = process.stdout.rows ?? 30, cols = process.stdout.columns ?? 80;
  for (let r = 0; r < rows - 1; r++) {
    process.stdout.write(`\x1b]8;;hammerspoon://${SCHEME}\x1b\\${"L".repeat(cols - 1)}\x1b]8;;\x1b\\\r\n`);
  }
  writeFileSync(out + ".ready", "1");
  process.stdin.on("data", (b: Buffer) => appendFileSync(out, b.toString("latin1").replace(/\x1b/g, "ESC") + "\n"));
  setTimeout(() => process.exit(0), 90_000);
} else if (process.argv[2] === "--pane") {
  // The herdr pane: the web link across the top rows, blank rows under it.
  const ready = process.argv[3];
  const cols = process.stdout.columns ?? 80, rows = process.stdout.rows ?? 24;
  const url = WEB_URL + "a".repeat(Math.max(1, cols - WEB_URL.length - 1));
  process.stdout.write("\x1b[2J\x1b[H");
  for (let r = 0; r < Math.max(3, Math.floor(rows / 2)); r++) process.stdout.write(url + "\r\n");
  writeFileSync(ready, `${cols}x${rows}`);
  setTimeout(() => process.exit(0), 90_000);
} else {
  process.exit(await probe());
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function hs(lua: string): string {
  // The last line is the reply; hs prints "-- Loading extension" lines before it.
  return Bun.spawnSync(["hs", "-t", "30", "-c", lua]).stdout.toString().trim().split("\n").pop() ?? "";
}

// A probe window is started by Hammerspoon, not by this process: a Ghostty spawned from a sandboxed
// shell (an agent session) inherits the sandbox and its program dies with exec EPERM. Returns the pid.
function launch(dir: string, args: string[], env: Record<string, string | undefined>): number {
  const spec = join(dir, `launch-${Date.now()}.json`);
  writeFileSync(spec, JSON.stringify({ args, env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) }));
  const r = hs(`local f=io.open('${spec}'); local s=hs.json.decode(f:read('*a')); f:close()
    local t=hs.task.new('${GHOSTTY}', nil, s.args); t:setEnvironment(s.env); t:start()
    LinkProbeTasks=LinkProbeTasks or {}; LinkProbeTasks[t:pid()]=t; return tostring(t:pid())`);
  return /^\d+$/.test(r) ? Number(r) : 0;
}

function stop(pid: number): void {
  hs(`local t=LinkProbeTasks and LinkProbeTasks[${pid}]; if t then t:terminate(); LinkProbeTasks[${pid}]=nil end; return 'ok'`);
}

async function waitFor(path: string, ms: number): Promise<boolean> {
  for (let i = 0; i < ms / 250 && !existsSync(path); i++) await Bun.sleep(250);
  return existsSync(path);
}

// One click at a fraction of the window: move, press, release, as real events through the session
// event taps so the link tap sees them. Replies `<hits> <menu>`: the hammerspoon:// opens so far, and
// whether a context menu was open after the click (it is closed with Escape before replying).
function click(pid: number, fx: number, fy: number, mods: string): string {
  return hs(`local a=hs.application.applicationForPID(${pid}); if not a then return 'nopid' end
    a:activate(); hs.timer.usleep(400000)
    local front=hs.application.frontmostApplication(); if not front or front:pid() ~= ${pid} then return 'notfront' end
    local w=a:allWindows()[1]; if not w then return 'nowin' end
    local f=w:frame(); local p={x=f.x+f.w*${fx},y=f.y+f.h*${fy}}; local back=hs.mouse.absolutePosition()
    local t=hs.eventtap.event.types
    for _,k in ipairs({t.mouseMoved,t.leftMouseDown,t.leftMouseUp}) do
      hs.eventtap.event.newMouseEvent(k,p,{${mods}}):post(); hs.timer.usleep(150000) end
    hs.mouse.absolutePosition(back); hs.timer.usleep(1200000)
    local menu=false
    for _,c in ipairs(hs.axuielement.applicationElement(a):attributeValue("AXChildren") or {}) do
      if c:attributeValue("AXRole")=="AXMenu" then menu=true end end
    if menu then hs.eventtap.keyStroke({},"escape",0,a); hs.timer.usleep(300000) end
    return tostring(LinkProbeHits).." "..tostring(menu)`);
}

function parse(check: string, r: string): { hits: number; menu: boolean } | null {
  const m = /^(\d+) (true|false)$/.exec(r);
  if (!m) { console.error(`LinkProbe: ${check}: ${r || "no reply from Hammerspoon"}`); return null; }
  return { hits: Number(m[1]), menu: m[2] === "true" };
}

async function grabRows(config: string, dir: string): Promise<Row[] | null> {
  const dump = join(dir, "dump.txt");
  const pid = launch(dir, ["--config-default-files=false", `--config-file=${config}`,
    "-e", process.execPath, import.meta.path, "--grab", dump], process.env);
  if (!pid) { console.error("LinkProbe: Hammerspoon could not start the grab window"); return null; }
  try {
    if (!(await waitFor(dump + ".ready", 15_000))) { console.error("LinkProbe: the grab window never started"); return null; }
    await Bun.sleep(1200);
    const reports = () => readFileSync(dump, "utf8").split("\n").filter(Boolean);
    const rows: Row[] = [];
    let opens = 0;
    for (const [check, mods, wantOpen] of [
      ["plain click reaches the program unchanged, no menu", "", false],
      ["cmd click opens the link", `"cmd"`, true],
      ["cmd+shift click opens the link", `"cmd","shift"`, true],
    ] as const) {
      const before = reports().length;
      const r = parse(check, click(pid, 0.3, 0.2, mods));
      if (!r) return null;
      const opened = r.hits > opens; opens = r.hits;
      const fresh = reports().slice(before);
      // SGR press: ESC[<b;x;yM, where b carries 16 for Ctrl. A plain press is button 0.
      const presses = fresh.map(l => /ESC\[<(\d+);\d+;\d+M/.exec(l)).filter(Boolean).map(m => Number(m![1]));
      const plain = presses.length > 0 && presses.every(b => (b & 16) === 0);
      const pass = wantOpen ? opened && !r.menu : plain && !opened && !r.menu;
      rows.push({ check, pass, detail: `opened=${opened} presses=${presses.join(",") || "none"} menu=${r.menu}` });
    }
    return rows;
  } finally {
    stop(pid);
  }
}

async function herdrRows(config: string, dir: string): Promise<Row[] | null> {
  const herdr = Bun.spawnSync(["/bin/zsh", "-lc", "whence -p herdr"]).stdout.toString().trim();
  if (!herdr) { console.error("LinkProbe: herdr is not on PATH"); return null; }
  const xdg = join(dir, "xdg"), bin = join(dir, "bin"), opened = join(dir, "opened.txt"), ready = join(dir, "pane.ready");
  mkdirSync(join(xdg, "herdr"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  const pane = join(dir, "pane.sh");
  writeFileSync(pane, `#!/bin/sh\nexec '${process.execPath}' '${import.meta.path}' --pane '${ready}'\n`);
  chmodSync(pane, 0o755);
  // Fresh config: onboarding off so no overlay sits over the pane, the probe pane as the shell (Ghostty
  // resets SHELL for its login), every mouse key at its default.
  writeFileSync(join(xdg, "herdr", "config.toml"), `onboarding = false\n\n[terminal]\ndefault_shell = "${pane}"\n`);
  writeFileSync(join(bin, "open"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${opened}'\n`);
  chmodSync(join(bin, "open"), 0o755);
  const session = `helmlinkprobe-${process.pid}`;
  const env = { ...process.env, XDG_CONFIG_HOME: xdg, PATH: `${bin}:${process.env.PATH}` };
  for (const k of ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_SOCKET_PATH", "HERDR_BIN_PATH", "HERDR_SESSION"]) delete (env as Record<string, string | undefined>)[k];
  const pid = launch(dir, ["--config-default-files=false", `--config-file=${config}`,
    "-e", herdr, "--session", session], env);
  if (!pid) { console.error("LinkProbe: Hammerspoon could not start the herdr window"); return null; }
  try {
    if (!(await waitFor(ready, 20_000))) { console.error("LinkProbe: the herdr pane never started"); return null; }
    await Bun.sleep(1500);
    const opens = () => (existsSync(opened) ? readFileSync(opened, "utf8").split("\n").filter(Boolean) : []);
    const decided = hs(`return tostring(require("ghostty_links").herdrFront ~= nil)`);
    if (decided !== "true") { console.error("LinkProbe: ghostty_links is not loaded in Hammerspoon"); return null; }
    const rows: Row[] = [];
    for (const [check, fy, wantOpen] of [
      ["herdr: plain click on a web link opens it", 0.12, true],
      ["herdr: plain click off a link opens nothing, no menu", 0.88, false],
    ] as const) {
      const before = opens().length;
      const r = parse(check, click(pid, 0.75, fy, ""));
      if (!r) return null;
      await Bun.sleep(500);
      const fresh = opens().slice(before);
      const hit = fresh.some(u => u.startsWith(WEB_URL));
      const pass = wantOpen ? hit && !r.menu : fresh.length === 0 && !r.menu;
      rows.push({ check, pass, detail: `opened=${fresh.length > 0 ? fresh.join(" ").slice(0, 60) : "nothing"} menu=${r.menu}` });
    }
    return rows;
  } finally {
    stop(pid);
    Bun.spawnSync([herdr, "session", "stop", session], { env, stdout: "ignore", stderr: "ignore" });
  }
}

async function probe(): Promise<number> {
  const config = arg("--config") ?? join(HERE, "config.ghostty");
  const json = process.argv.includes("--json");
  if (process.platform !== "darwin" || !existsSync(GHOSTTY)) { console.error("LinkProbe: needs macOS and /Applications/Ghostty.app"); return 2; }
  if (Bun.spawnSync(["which", "hs"]).exitCode !== 0) { console.error("LinkProbe: needs the Hammerspoon hs CLI (hs.ipc)"); return 2; }
  if (hs(`return hs.application.frontmostApplication():bundleID()`) === "com.apple.loginwindow") {
    console.error("LinkProbe: the screen is locked; clicks need an unlocked screen"); return 2;
  }
  hs(`LinkProbeHits=0; hs.urlevent.bind('${SCHEME}', function() LinkProbeHits=LinkProbeHits+1 end); return 'ok'`);
  // A short path: herdr keeps its sockets under XDG_CONFIG_HOME, and a macOS socket path stops at 104 bytes.
  const dir = mkdtempSync("/tmp/hlp-");
  try {
    const a = await grabRows(config, dir);
    if (!a) return 2;
    const b = await herdrRows(config, dir);
    if (!b) return 2;
    const rows = [...a, ...b];
    if (json) console.log(JSON.stringify(rows));
    else for (const r of rows) console.log(`${r.pass ? "✓" : "✗"} ${r.check} (${r.detail})`);
    return rows.every(r => r.pass) ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
