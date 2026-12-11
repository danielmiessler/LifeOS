#!/usr/bin/env bun
// KeyProbe — proves every Helm chord reaches a program running inside Ghostty.
//
// Launches Ghostty with the Helm config only (no user files), runs a key logger inside it
// that turns on the kitty keyboard protocol the way herdr does, posts each chord from
// herdr/config.toml [keys] to that Ghostty process through Hammerspoon, and checks the
// logger received each one while Ghostty itself did nothing (no new window, no hide).
// macOS only; needs Hammerspoon with its `hs` CLI. Events go to the Ghostty pid, never to
// the frontmost app, so it is safe while you work or while the screen is locked.
//
//   bun KeyProbe.ts [--config <ghostty config>] [--herdr <herdr config.toml>] [--json]
// Exit 0 when every chord arrived, 1 when any did not, 2 when the probe could not run.
import { existsSync, readFileSync, rmSync, appendFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";

const HERE = dirname(import.meta.path);
const GHOSTTY = "/Applications/Ghostty.app/Contents/MacOS/ghostty";

// Logger mode: the program that runs inside the probe window.
if (process.argv[2] === "--dump") {
  const out = process.argv[3];
  writeFileSync(out, "");
  process.stdin.setRawMode(true);
  process.stdout.write("\x1b[>11u"); // kitty keyboard flags 1|2|8, as herdr pushes
  process.stdout.write("Helm key probe\r\n");
  writeFileSync(out + ".ready", "1");
  process.stdin.on("data", (b: Buffer) => {
    const vis = b.toString("latin1").replace(/\x1b/g, "ESC").replace(/[\x00-\x1f]/g, c => `^${String.fromCharCode(c.charCodeAt(0) + 64)}`);
    appendFileSync(out, vis + "\n");
  });
  setTimeout(() => { process.stdout.write("\x1b[<u"); process.exit(0); }, 90_000);
} else {
  process.exit(await probe());
}

type Chord = { spec: string; mods: string[]; key: string; expect: string };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

// "cmd+shift+[" -> Hammerspoon mods and key, plus the kitty-protocol press it must produce.
function chord(spec: string): Chord {
  const parts = spec.split("+");
  const key = parts.pop()!;
  const bits: Record<string, number> = { shift: 1, alt: 2, ctrl: 4, cmd: 8 };
  const mods = parts.map(m => (m === "option" ? "alt" : m));
  const mod = 1 + mods.reduce((n, m) => n + (bits[m] ?? 0), 0);
  return { spec, mods, key, expect: `ESC[${key.codePointAt(0)};${mod}u` };
}

function herdrChords(path: string): Chord[] {
  const keys = (Bun.TOML.parse(readFileSync(path, "utf8")) as any).keys ?? {};
  const specs = new Set<string>();
  for (const v of Object.values(keys)) for (const s of [v].flat()) {
    if (typeof s === "string" && !s.startsWith("prefix") && s !== keys.prefix) specs.add(s);
  }
  // Close chords last: if one leaks to Ghostty, it takes the probe window with it.
  const closing = (s: string) => s.endsWith("+w");
  return [...specs].sort((a, b) => Number(closing(a)) - Number(closing(b))).map(chord);
}

function hs(lua: string): string {
  const r = Bun.spawnSync(["hs", "-t", "90", "-c", lua]);
  return r.stdout.toString().trim();
}

async function probe(): Promise<number> {
  const config = arg("--config") ?? join(HERE, "config.ghostty");
  const herdr = arg("--herdr") ?? join(HERE, "..", "herdr", "config.toml");
  const json = process.argv.includes("--json");
  if (process.platform !== "darwin" || !existsSync(GHOSTTY)) { console.error("KeyProbe: needs macOS and /Applications/Ghostty.app"); return 2; }
  if (Bun.spawnSync(["which", "hs"]).exitCode !== 0) { console.error("KeyProbe: needs the Hammerspoon hs CLI (hs.ipc)"); return 2; }

  const chords: Chord[] = [
    ...herdrChords(herdr),
    { spec: "shift+enter", mods: ["shift"], key: "return", expect: "^J" },
    { spec: "ctrl+enter", mods: ["ctrl"], key: "return", expect: "ESC[27;5;13~" },
    { spec: "escape", mods: [], key: "escape", expect: "ESC[27u" }, // herdr dialogs cancel on it
  ];
  const dir = mkdtempSync(join(tmpdir(), "helm-keyprobe-"));
  const dump = join(dir, "dump.txt");
  const proc = Bun.spawn([GHOSTTY, "--config-default-files=false", `--config-file=${config}`,
    "-e", process.execPath, import.meta.path, "--dump", dump], { stdout: "ignore", stderr: "ignore" });
  try {
    for (let i = 0; i < 60 && !existsSync(dump + ".ready"); i++) await Bun.sleep(250);
    if (!existsSync(dump + ".ready")) { console.error("KeyProbe: the probe window never started"); return 2; }
    await Bun.sleep(500);
    const list = chords.map(c => `{{${c.mods.map(m => `"${m}"`).join(",")}},"${c.key}"}`).join(",");
    hs(`local a=hs.application.applicationForPID(${proc.pid}); if not a then return "nopid" end
        for _,k in ipairs({${list}}) do hs.eventtap.keyStroke(k[1],k[2],20000,a); hs.timer.usleep(200000) end return "ok"`);
    await Bun.sleep(800);
    const state = hs(`local a=hs.application.applicationForPID(${proc.pid}); if not a then return "gone" end
        return #a:allWindows().." "..tostring(a:isHidden())`);
    const got = readFileSync(dump, "utf8").split("\n");
    const rows = chords.map(c => ({ chord: c.spec, expect: c.expect, arrived: got.includes(c.expect) }));
    const [windows, hidden] = state.split(" ");
    const ghosttyActed = state === "gone" || windows !== "1" || hidden === "true";
    const missing = rows.filter(r => !r.arrived);
    const ok = missing.length === 0 && !ghosttyActed;
    if (json) console.log(JSON.stringify({ ok, chords: rows.length, missing: missing.map(m => m.chord), windows, hidden }));
    else {
      for (const r of rows) console.log(`${r.arrived ? "✓" : "✗"} ${r.chord.padEnd(14)} ${r.expect}`);
      console.log(ghosttyActed ? `✗ Ghostty acted on a chord (windows=${windows}, hidden=${hidden})` : "✓ Ghostty did nothing itself");
      console.log(ok ? `✓ all ${rows.length} chords reach the program` : `✗ ${missing.length} of ${rows.length} chords missing`);
    }
    return ok ? 0 : 1;
  } finally {
    proc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}
