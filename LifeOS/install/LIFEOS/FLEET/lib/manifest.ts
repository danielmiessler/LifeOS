/**
 * The official Fleet install (Fleet ISA F18, ISC-228..233): every piece an enrolled machine carries by our
 * hand, per operating system, each with its purpose, tier, version policy, check step and (for auto and prereq pieces)
 * install step. One version names the whole list; the ISA's "Official Fleet install version" line names the same one,
 * and FINGERPRINTS holds a hash of the pieces per version, so a changed piece with no bump fails the tests (ISC-229).
 *
 * Tiers (ISC-228). auto: user-space, installed and kept current by Fleet. prereq: needs root or a person; installed only
 * where the Fleet login has passwordless sudo (the principal turns that on per machine), otherwise checked and named with the step it
 * needs. role: applies only where the hardware or role calls for it, and is checked, never installed. A piece of any tier
 * can be limited by where (the harness CLIs are auto pieces on machines with the harness role).
 * Live probes decide what a machine has (ISC-230); the record on the machine only notes its last full bring-up.
 *
 * No host name, address, user name or secret appears here (ISC-233); every path is $HOME-relative, and a sign-in is
 * checked and reported, never made by Fleet.
 */
import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BROWSER_PIECES, type BrowserPiece } from "./browser";
import { baseScript, shQuote } from "./skiff";
import type { Facts, InstallRecord, InstallReadings, InstallStatus, PieceState } from "./types";

/**
 * The one-actuator piece (ISC-243). A machine's Codex config may list OpenAI's bundled plugins that drive the screen or a
 * browser; the Codex Mac app writes them enabled. The check reads "off" when none is enabled in the config Codex itself
 * reads ($CODEX_HOME, else ~/.codex; a machine with no config has none). It reads the file through bun's TOML parser, so
 * no spelling TOML allows (a quoted, spaced or indented header, a dotted key, an inline table) hides an enabled plugin and
 * no table-shaped text inside a string counts; a file that cannot be read or does not parse never reads "off". The
 * install turns each enabled one off by changing one `true` to `false`, kept only when the parsed result differs from
 * the original in that plugin's `enabled` alone, so every other byte stays as it was; when no such change exists it
 * changes nothing and names the plugin. The piece runs after codex, which runs after bun.
 */
const ACTUATOR_JS = String.raw`
const fs = require("node:fs");
const ids = ["computer-use", "unified-computer-use", "browser"].map((p) => p + "@openai-bundled");
const [path, mode] = process.argv.slice(-2), fix = mode === "fix";
const fail = (m) => { (fix ? console.log : console.error)(m); process.exit(1); };
const parse = (s) => { try { return Bun.TOML.parse(s); } catch { return null; } };
const on = (d) => ids.filter((id) => d && d.plugins && d.plugins[id] && d.plugins[id].enabled === true);
let text;
try { text = fs.readFileSync(path, "utf8"); } catch (e) { fail("could not read " + path + ": " + (e.code || e.message)); }
const doc = parse(text);
if (!doc) fail(path + " does not parse as TOML, so its computer-use plugins cannot be read");
if (!fix) { if (!on(doc).length) console.log("off"); process.exit(0); }
let out = text;
for (const id of on(doc)) {
  const cur = parse(out);
  let next = null;
  for (const m of out.matchAll(/\btrue\b/g)) {
    const t = out.slice(0, m.index) + "false" + out.slice(m.index + 4), d = parse(t);
    if (!d || !d.plugins || !d.plugins[id] || d.plugins[id].enabled !== false) continue;
    d.plugins[id].enabled = true;
    if (Bun.deepEquals(d, cur, true)) { next = t; break; }
  }
  if (next === null) fail("could not turn off " + id + " in " + path + " without changing another setting; set its enabled to false by hand");
  out = next;
}
if (on(parse(out)).length) fail("a computer-use plugin is still enabled in " + path);
try { fs.writeFileSync(path, out); } catch (e) { fail("could not rewrite " + path + ": " + (e.code || e.message)); }
`;
const ACTUATOR_SH = [
  `c="${"$"}{CODEX_HOME:-$HOME/.codex}/config.toml"`,
  `b=$(command -v bun 2>/dev/null || echo "$HOME/.bun/bin/bun")`,
];
export const ONE_ACTUATOR_CHECK = [
  ...ACTUATOR_SH,
  `if [ -e "$c" ]; then "$b" -e ${shQuote(ACTUATOR_JS)} "$c" check; else echo off; fi`,
].join("\n");
export const ONE_ACTUATOR_INSTALL = [
  ...ACTUATOR_SH,
  `[ -e "$c" ] || exit 0`,
  `[ -x "$b" ] || { echo "needs bun (the bun piece) to read $c"; exit 1; }`,
  `"$b" -e ${shQuote(ACTUATOR_JS)} "$c" fix`,
].join("\n");

/** Major.Minor.Feature.Patch (ISC-229): a new or dropped piece is a Feature step, a pin or step change a Patch step. */
export const FLEET_INSTALL_VERSION = "1.0.7.0";
/** sha256 of the pieces at each version (manifestFingerprint). Add the new version's line when you bump. */
export const FINGERPRINTS: Record<string, string> = {
  "1.0.7.0": "87de4cbe33c0f7d45286668ac0ceade0b3da257c8c7e3940ee045221563aeb66",
  "1.0.6.1": "63c2e36ec29b76a9087894257f03ded44a2b792033db0a4c28aedca4a42b3b03",
  "1.0.6.0": "0dfacb09807b15f80cd498c7434a8ada12d1d7117ccecf7c01cfeba47de8f471",
  "1.0.5.0": "e20d028909c506cf98885925663b7b2b51eb202139b513f20c558dcd378a37d1",
  "1.0.4.2": "8d123a1290d01e8bdcb917ad1ba401d02555048fcd7994d56c80f12ade8b77a8",
  "1.0.0.0": "24dbecb626cecb988b6aaef089537b2de279829c4f07670feea52f5e91084a11",
  "1.0.0.1": "400532f4aa47b7407644b4511aeae93e0a9d17eaf0b2c652ea5938d9f4051b63",
  "1.0.1.0": "13fb3b8e151d255bdbb1debfa46de0ec7b8fd3beef4151af0c8ecb01b3e375c1",
  "1.0.1.1": "c13dde731c633903349986e77fdd1da03f5c8b24f290e7a93ea96c19ea87fd32",
  "1.0.1.2": "894ef878d5e9a997a0630a264b34caab740ef6c9bd595a65be3227e6249a6db3",
  "1.0.1.3": "ac88afe989f8ac466f4c84c4d9c02dff4ed1f28a89803cabd43626b16686ec2e",
  "1.0.2.0": "9f735cfa0423e0453f4b300459d032c95b671eb23c7b7bef52392a6656caee9a",
  "1.0.3.0": "f9198ae6e0d875f7e8e2a8726be476b4c6b099e2bf7921b2bb57ec4c0c533bf3",
  "1.0.3.1": "1f457d7c66014f94ae134036139164e09a8714b628a7bd0112d3cdf26cc3c134",
  "1.0.3.2": "ccb78cca83345680aba17f7e088af1bd427cd417c5d8cb785ea7cd9e9c000dfa",
  "1.0.4.0": "9d73a589b539f7e1724cac1a7513c6261e0de803a6bdad1fc45cc8fa4a462aa2",
  "1.0.4.1": "4fd86fa27084a6ae76dd3ac5bcef8d02da087bbf5db5908bc33449a90b7e6cba",
};

export type Os = "macos" | "linux";
export type Tier = "auto" | "prereq" | "role";
export type Policy = "pinned" | "rolling";
/** What a reading must be to count as current: an exact version, anything present, or signed in. */
export type Pin = { exact: string } | { present: true } | { signedIn: true };
/** A fact the one hardware check already holds (ISC-5), or a read-only POSIX sh script the probe runs that prints the
 *  installed version on one line, or nothing when the piece is absent. */
export type Check = { fact: FactKey } | { sh: string };
/**
 * "sh": POSIX sh run on the machine as the Fleet login after INSTALL_PRELUDE: exit 0 done, 3 blocked (its last line names
 * the step a person must take), anything else failed. "ulvim": the coordinator ships ULVim at its pinned commit and runs
 * ULVim's own installer there (lib/install.ts). "signin", "builtin" and "manual" are never run: "how" names who or what
 * provides the piece. "none": a role piece Fleet only checks. "rex": the Rex server; its sh runs on the machine like any
 * other, and the coordinator supplies what the machine cannot fetch itself, its own server bundle for a Mac and Rex's own
 * installer for a Linux machine with no rex (lib/install.ts).
 */
export type Install =
  | { kind: "sh"; sh: string; timeoutS?: number } | { kind: "ulvim" } | { kind: "rex"; sh: string; timeoutS?: number }
  | { kind: "signin"; how: string } | { kind: "builtin"; how: string } | { kind: "manual"; how: string } | { kind: "none"; how: string };

export interface Piece {
  id: string;
  name: string;
  purpose: string;
  os: Os[];
  tier: Tier;
  policy: Policy;
  pin: Pin;
  check: Check;
  install: Install;
  /** Only on machines where this holds; absent means every machine of the piece's OS. */
  where?: WhereKey;
  /** Pieces that must read current before this one installs. */
  after?: string[];
  /** For a prereq piece Fleet installs with root: the step a person takes where the login has no passwordless sudo. */
  step?: string;
  /** A command the person runs in their shell. The check also resolves it the way an interactive login zsh does, in one
   *  call per machine, so a piece reads current only when the shell runs the pinned build (ISC-230). */
  shell?: { bin: string; versionSh: string };
}

// ── readers over the facts the check already holds, so nothing is probed twice ───────────────────────────────────────
export type FactKey = "bun" | "claude" | "codex" | "agy" | "lima" | "claude-login" | "codex-login" | "sandbox" | "model-server";
export const FACT_READERS: Record<FactKey, (f: Facts) => string | null> = {
  bun: (f) => f.tools.bun ?? null,
  claude: (f) => f.tools.claude ?? null,
  codex: (f) => f.tools.codex ?? null,
  agy: (f) => f.tools.agy ?? null,
  lima: (f) => f.tools.lima ?? null,
  "claude-login": (f) => (f.tools.claude && f.logins.claude ? "signed in" : f.tools.claude && f.macHeld?.claude ? "held on the Mac" : null),
  "codex-login": (f) => (f.tools.codex && f.logins.codex ? "signed in" : f.tools.codex && f.macHeld?.codex ? "held on the Mac" : null),
  sandbox: (f) => (f.os === "macos" ? (f.tools.sandboxExec ? "sandbox-exec" : null) : f.bwrapOk ? (f.tools.bwrap ?? "bubblewrap") : null),
  "model-server": (f) => (f.modelServer.up ? "serving" : null),
};

/**
 * Where a piece applies. inference-hardware: the rule deriveCapabilities uses for inference (ISC-6). harness: the machine
 * takes harness work, decided by the same login rule the jobs capability uses (ISC-6, ISC-46): a known login that is not
 * root. Every enrolled machine passes it today, since enrollment refuses a root alias; a machine whose login reads root,
 * or whose check could not read its login, is not one, and for it the harness CLIs are not pieces (ISC-111's rule holds
 * there: patch updates the ones it has and installs none). interceptor-build and test-browser-build: the machines Interceptor
 * and Chrome for Testing publish a build for. Interceptor has none for an Intel Mac, so an Intel Mac is not a machine
 * either browser piece applies to (lib/browser.ts). rex-server: the coordinator itself runs Rex, read live, and Rex
 * publishes a server for this machine (Linux on x86-64 or ARM64, an Apple Silicon Mac); with no Rex on the coordinator the
 * piece applies nowhere (ISC-269).
 */
export type WhereKey = "inference-hardware" | "harness" | "interceptor-build" | "test-browser-build" | "skiff-browser" | "rex-server" | "ulvim-source";
export const WHERE: Record<WhereKey, (f: Facts) => boolean> = {
  "inference-hardware": (f) => (f.appleGen ?? 0) >= 1 || f.spark || (f.gpu != null && f.appleGen == null),
  harness: (f) => f.uid != null && f.uid !== 0,
  "interceptor-build": (f) => (f.os === "macos" ? (f.appleGen ?? 0) >= 1 : f.arch === "x86_64" || f.arch === "aarch64"),
  "test-browser-build": (f) => (f.os === "macos" ? (f.appleGen ?? 0) >= 1 : f.arch === "x86_64" || f.arch === "aarch64"),
  // A machine neither publisher builds for (an Intel Mac) runs its test browser in a skiff (lib/browser.ts).
  "skiff-browser": (f) => f.os === "macos" && (f.appleGen ?? 0) < 1,
  // ULVim ships from the coordinator's own clone; with none there, no machine carries it or the editor it pins.
  "ulvim-source": () => carried({ where: "ulvim-source" }),
  "rex-server": (f) => carried({ where: "rex-server" }) && (f.os === "macos" ? f.arch === "arm64" || (f.appleGen ?? 0) >= 1 : f.arch === "x86_64" || f.arch === "aarch64"),
};

/**
 * The Rex server (F19, ISC-267..269). Rex is Fleet's main session layer: a server on each machine lets the coordinator's
 * Rex open, watch and drive sessions there over the same key-only SSH. It is never a requirement. The piece applies only
 * while the coordinator itself runs Rex (WHERE["rex-server"]), so an install on another terminal never sees it, and no
 * job, worker run, skiff or check depends on it (ISC-236).
 *
 * The check prints the machine's rex version only where its server would come back by itself: on a Linux machine with
 * systemd the login's rex.socket or rex.service unit must be enabled and lingering on. A Mac's server starts on the first
 * SSH connection, so a rex that runs is enough there.
 */
export const REX_CHECK = [
  `b="$HOME/.local/bin/rex"; [ -x "$b" ] || b=$(command -v rex 2>/dev/null)`,
  `[ -n "$b" ] && [ -x "$b" ] || exit 0`,
  `if [ "$(uname -s)" = Linux ] && command -v systemctl >/dev/null 2>&1; then`,
  // Only "enabled" counts: enabled-runtime is gone at the next boot, and a static or linked unit starts nothing by itself.
  `  [ "$(systemctl --user is-enabled rex.socket 2>/dev/null)" = enabled ] || [ "$(systemctl --user is-enabled rex.service 2>/dev/null)" = enabled ] || exit 0`,
  `  loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -qx 'Linger=yes' || exit 0`,
  `fi`,
  // A rex that prints a version and then fails is not a rex that runs.
  `v=$("$b" version 2>/dev/null) || exit 0`,
  `echo "$v" | awk 'NR==1 {print $2}'`,
].join("\n");
/** The exit code REX_INSTALL gives on a Linux machine with no rex at all: the coordinator then runs Rex's own installer. */
export const REX_ABSENT = 4;
/** The name the shipped server bundle carries on a Mac, under ~/.local/opt/rex. */
export const REX_BUNDLE = "Rex Server.rex";
/**
 * On a Mac it reads the contents of the coordinator's server bundle as a tar on standard input (lib/install.ts sends
 * it, and sets REX_TAR_SHA256 to the archive's hash). The archive is kept only when its hash matches, unpacked beside
 * the old bundle, proven to run, and swapped in whole; a swap that fails puts the old bundle back, and so does the next
 * run after one that was cut off between the two moves. On Linux it runs the machine's own `rex server install`, which
 * needs no root, and names the one step that does when the system refuses lingering.
 */
export const REX_INSTALL = [
  `if [ "$(uname -s)" = Darwin ]; then`,
  `  B="${REX_BUNDLE}"; D="$HOME/.local/opt/rex"; N="$D/.incoming.$$"; C="$D/$B"; O="$D/.old.$$"; L="$HOME/.local/bin/rex"`,
  `  if [ -d "$L" ] && [ ! -L "$L" ]; then echo "blocked: move the folder at ~/.local/bin/rex aside (the Rex server is linked there)"; exit 3; fi`,
  `  mkdir -p "$N/$B" "$HOME/.local/bin" || { echo "could not make ~/.local/opt/rex"; exit 1; }`,
  `  if [ ! -e "$C" ]; then for o in "$D"/.old.*; do if [ -e "$o" ]; then mv "$o" "$C"; break; fi; done; fi`,
  `  cat > "$N/b.tar" && [ -n "$REX_TAR_SHA256" ] && [ "$(shasum -a 256 < "$N/b.tar" | awk '{print $1}')" = "$REX_TAR_SHA256" ] && tar -xf "$N/b.tar" -C "$N/$B" 2>/dev/null && [ -x "$N/$B/Contents/MacOS/rex" ] || { rm -rf "$N"; echo "the Rex server bundle did not arrive whole"; exit 1; }`,
  `  "$N/$B/Contents/MacOS/rex" version >/dev/null 2>&1 || { rm -rf "$N"; echo "macOS would not run the shipped Rex server"; exit 1; }`,
  `  if [ -e "$C" ]; then mv "$C" "$O" || { rm -rf "$N"; echo "could not move the old Rex server aside"; exit 1; }; fi`,
  `  if ! mv "$N/$B" "$C"; then if [ -e "$O" ]; then mv "$O" "$C"; fi; rm -rf "$N"; echo "could not put the Rex server in place; the old one is back"; exit 1; fi`,
  `  rm -rf "$N" "$D"/.old.*`,
  `  ln -sfn "$C/Contents/MacOS/rex" "$L" && "$L" version >/dev/null 2>&1 || { echo "could not link the Rex server as ~/.local/bin/rex"; exit 1; }`,
  `  exit 0`,
  `fi`,
  `b=$(command -v rex 2>/dev/null); [ -n "$b" ] || exit ${REX_ABSENT}`,
  `command -v systemctl >/dev/null 2>&1 || exit 0`,
  `"$b" server install </dev/null >"$T/r" 2>&1 || { tail -1 "$T/r"; exit 1; }`,
  `loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -qx 'Linger=yes' || { echo "blocked: sudo loginctl enable-linger $(id -un) (this system does not let the login turn lingering on)"; exit 3; }`,
].join("\n");

const isProgram = (p: string): boolean => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
/** Where a coordinator's own rex can be: PATH, then the places Rex for Mac and Rex's Linux installers put it. A folder or a file that cannot run is not one. */
export function findRex(home = homedir(), runs: (p: string) => boolean = isProgram, which: (b: string) => string | null = Bun.which): string | null {
  const known = [join(home, ".local", "bin", "rex"), "/usr/local/bin/rex", "/usr/bin/rex",
    join(home, "Library", "Application Support", "com.superlogical.rex", "RexServer", "Versions", "Current", "Rex Server.app", "Contents", "MacOS", "rex")];
  return which("rex") ?? known.find(runs) ?? null;
}
/** True when the program answers as Rex does, so another tool that happens to be named rex never turns the piece on. */
export function answersAsRex(bin: string): boolean {
  try {
    const r = Bun.spawnSync([bin, "version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5000 });
    return r.exitCode === 0 && /^rex \S/.test(r.stdout.toString());
  } catch { return false; }
}
let rexFound: string | null | undefined;
/** What the manifest reads about the machine Fleet runs on. Tests set `rex` to their own reader. */
export const coordinator = { rex: (): string | null => {
  if (rexFound === undefined) { const b = findRex(); rexFound = b && answersAsRex(b) ? b : null; }
  return rexFound;
} };
/** Pieces that exist only while the coordinator itself runs something. It is read before a machine's facts are known,
 *  so the probe never asks a machine about a piece no machine will carry (ISC-269). */
const COORDINATOR_RUNS: Partial<Record<WhereKey, () => boolean>> = {
  "rex-server": () => coordinator.rex() != null,
  "ulvim-source": () => statOk(join(homedir(), ".config", "nvim", "scripts", "install.ts")),
};
const statOk = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
export const carried = (p: Pick<Piece, "where">): boolean => !p.where || (COORDINATOR_RUNS[p.where]?.() ?? true);


// ── the kit files Fleet ships (LIFEOS/FLEET/kit, their one repo home) ────────────────────────────────────────────────
const KIT_DIR = join(import.meta.dir, "..", "kit");
const sha12 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex").slice(0, 12);
const KIT_ZSH = readFileSync(join(KIT_DIR, "kit.zsh"));
const PROMPT_TOML = readFileSync(join(KIT_DIR, "starship.toml"));

// ── pins ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** ULVim's commit; a ULVim update is a Patch bump. Its neovim.json pins NEOVIM_VERSION (tests hold the two together). */
export const ULVIM_COMMIT = "0c1797bf1681a7aae1e697b8be00c27a8c1baf2b";
export const NEOVIM_VERSION = "0.12.6";
const BUN_VERSION = "1.4.4";
const NODE_VERSION = "26.13.1";
const NODE_SHA256: Record<string, string> = {
  aarch64: "80a330b35415382878df18d41afbd106ea89bfb3be0087d6608e289a14c5cc7d",
  x86_64: "518674de2b621728a5e4486f5fb3b7d2900bb3cc4aa97969edaa463db99f9778",
};
// Published SHA-256 digests for the Bun release archives. Baseline x64 also runs on older CPUs.
const BUN_ARCHIVE_SHA256 = {
  "darwin-aarch64": "c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510",
  "darwin-x64-baseline": "d4a155adfbfd09155eb3ba05c9e3a544f39297d7a68616d3c7759f67ab5c47dc",
  "linux-aarch64": "baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e",
  "linux-x64-baseline": "e0446eb55995772eb9894bebae9a6be368d985a8b9271ee124486f9946eedd76",
};
const LIMA_VERSION = "2.3.0";
const LIMA_SHA256: Record<string, string> = {
  "Darwin-arm64": "b7af444bd8f91d3c307477e562f2cf3bd7595d62b9429185e4fa841563578cfc",
  "Darwin-x86_64": "d58bc7d6b8158d638720d8c8fdb17eb58527dfead6a29a5b60f48a35ee4a65a6",
  "Linux-aarch64": "7e295d243d9b9439fa05628500daff4371a6861cc7e995ac4af4a0781f736cc6",
  "Linux-x86_64": "cc8ba97f1c801b899f7c9eda9919dfc4ce4fa2c140c53e5add15aa2d0a1936f9",
};
/** ULVim needs 0.26 or newer; Fleet pins this release. */
const TREE_SITTER_VERSION = "0.27.2";
const TREE_SITTER_SHA256: Record<string, string> = {
  "Darwin-arm64": "5a08b66e5713b0c69691611250b2191d07139647a3c6e39ba85954284b634d2d",
  "Darwin-x86_64": "fefe3a26e93d4ef7a16711c18587801d7d96c3dec3305db112fe4143cd900d91",
  "Linux-aarch64": "34fcc5c4fa7bdd2058a2a45a03b6eb9a49b03a93b6d52ec750f99b1516d98d33",
  "Linux-x86_64": "7ed56d152c52437397b9fcaa43cf341f49933cecc1ca291843f0d347c6e2cb3a",
};
const TREE_SITTER_ASSET: Record<string, string> = { "Darwin-arm64": "macos-arm64", "Darwin-x86_64": "macos-x64", "Linux-aarch64": "linux-arm64", "Linux-x86_64": "linux-x64" };
const ZSH_PLUGINS = [
  { name: "zsh-autosuggestions", tag: "v0.7.1", dir: "zsh-autosuggestions-0.7.1", sha256: "0df7affff21cd87ed298e6a3970ed08a1dd66a6efa676454ee5b091ad503badf" },
  { name: "zsh-syntax-highlighting", tag: "0.8.0", dir: "zsh-syntax-highlighting-0.8.0", sha256: "5981c19ebaab027e356fe1ee5284f7a021b89d4405cc53dc84b476c3aee9cc32" },
];
const SKIFF_BASE_SIZE = { cpus: 4, memoryGb: 4, diskGb: 40 };

/** The Linux shell tools as checksummed release binaries in ~/.local, so a machine without passwordless sudo has them
 *  too. Each archive's sha256 is the release's own published digest. On a Mac, Homebrew keeps the same tools current. */
interface ReleaseTool { id: string; bin: string; name: string; purpose: string; version: string; versionSh: string; url: (arch: string) => string; sha256: Record<string, string> }
const LINUX_TOOLS: ReleaseTool[] = [
  { id: "ripgrep", bin: "rg", name: "ripgrep", purpose: "fast search for jobs and the kit's g alias", version: "16.0.0", versionSh: "head -1 | awk '{print $2}'",
    url: (a) => `https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-${a}-unknown-linux-musl.tar.gz`,
    sha256: { aarch64: "374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110", x86_64: "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0" } },
  { id: "starship", bin: "starship", name: "starship", purpose: "draws the kit's prompt", version: "1.27.0", versionSh: "head -1 | awk '{print $2}'",
    url: (a) => `https://github.com/starship/starship/releases/download/v1.27.0/starship-${a}-unknown-linux-musl.tar.gz`,
    sha256: { aarch64: "341f5cbf24699fa0b27ec88965ad25f862ea09e15d35a543fd6ffdff1d2aa00d", x86_64: "10c8eb4cb3b761d9bf59ea828444c2dab36c900b7d69a69e08814b286969df89" } },
  { id: "fzf", bin: "fzf", name: "fzf", purpose: "the kit's Ctrl-R history and Ctrl-T file search", version: "0.75.0", versionSh: "awk '{print $1; exit}'",
    url: (a) => `https://github.com/junegunn/fzf/releases/download/v0.75.0/fzf-0.75.0-linux_${a === "aarch64" ? "arm64" : "amd64"}.tar.gz`,
    sha256: { aarch64: "bd0717badb6a5620387e014bb94209aac4d9eab6ab77b5348eabb0833aeb4d59", x86_64: "0d6640f83582d991cf429754baad64b07e3a4e439a6019670f4b91da1314141c" } },
  { id: "eza", bin: "eza", name: "eza", purpose: "the kit's ls, ll and tree listings", version: "0.23.5", versionSh: "sed -n 2p | awk '{print $1}' | sed 's/^v//'",
    url: (a) => `https://github.com/eza-community/eza/releases/download/v0.23.5/eza_${a}-unknown-linux-gnu.tar.gz`,
    sha256: { aarch64: "40b87ae8628aa2ff0f0d2dc24ab52f689631366385c3da630bae745671fd71ec", x86_64: "35c70c5c43c29108075e58b893234c67ef585f0b53a7eaf8e9e7d4eec9f339b4" } },
  { id: "bat", bin: "bat", name: "bat", purpose: "the kit's cat, with highlighting", version: "0.27.0", versionSh: "awk '{print $2; exit}'",
    url: (a) => `https://github.com/sharkdp/bat/releases/download/v0.27.0/bat-v0.27.0-${a}-unknown-linux-musl.tar.gz`,
    sha256: { aarch64: "4a071fc6bcf3cd6eca70981b172cf0f0e25ba8caa286daddaf4303576172f9bd", x86_64: "350b244087c555d316f82c3c2ee45e3273b4dac2530890be892452eb8aa3d22c" } },
];
/** The same tools on a Mac, from Homebrew, which F8's patch keeps current (brew upgrade). */
const MAC_TOOLS = [
  { id: "ripgrep", bin: "rg", formula: "ripgrep", name: "ripgrep", purpose: "fast search for jobs and the kit's g alias", versionSh: "head -1 | awk '{print $2}'" },
  { id: "starship", bin: "starship", formula: "starship", name: "starship", purpose: "draws the kit's prompt", versionSh: "head -1 | awk '{print $2}'" },
  { id: "fzf", bin: "fzf", formula: "fzf", name: "fzf", purpose: "the kit's Ctrl-R history and Ctrl-T file search", versionSh: "awk '{print $1; exit}'" },
  { id: "eza", bin: "eza", formula: "eza", name: "eza", purpose: "the kit's ls, ll and tree listings", versionSh: "sed -n 2p | awk '{print $1}' | sed 's/^v//'" },
  { id: "bat", bin: "bat", formula: "bat", name: "bat", purpose: "the kit's cat, with highlighting", versionSh: "awk '{print $2; exit}'" },
];

export const NEED_ROOT = `need_root() { sudo -n true >/dev/null 2>&1 || { echo "blocked: $1 (needs root, and this login has no passwordless sudo)"; exit 3; }; }`;

/**
 * What every sh install runs after. PATH puts ~/.local/bin first, where Fleet's user-space installs land. need_root exits 3
 * (blocked, naming the step) where sudo would ask for a password; Fleet never works around that. fetch refuses a download
 * whose sha256 is not the pinned one. Nothing here or in any piece restarts a machine (ISC-36).
 */
export const INSTALL_PRELUDE = [
  `export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" NONINTERACTIVE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_AUTO_UPDATE=1 DEBIAN_FRONTEND=noninteractive`,
  `T=$(mktemp -d 2>/dev/null || mktemp -d -t fleetinstall) || exit 1`,
  `trap 'rm -rf "$T"' EXIT`,
  NEED_ROOT,
  `fetch() { curl -fsSL --retry 2 --max-time 600 -o "$2" "$1" || { echo "download failed: $1"; exit 1; }; s=$( (shasum -a 256 "$2" 2>/dev/null || sha256sum "$2") | awk '{print $1}'); [ "$s" = "$3" ] || { echo "sha256 mismatch for $1: refusing it"; exit 1; }; }`,
  `apt_get() { need_root "sudo apt-get install -y $*"; sudo -n env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l NEEDRESTART_SUSPEND=1 apt-get install -y -q -o DPkg::Lock::Timeout=300 "$@" </dev/null >"$T/apt" 2>&1 || { tail -1 "$T/apt"; exit 1; }; }`,
  `brew_get() { command -v brew >/dev/null 2>&1 || { echo "blocked: install Homebrew first (the homebrew piece)"; exit 3; }; brew list --formula "$1" >/dev/null 2>&1 || brew install "$1" </dev/null >"$T/brew" 2>&1 || { tail -1 "$T/brew"; exit 1; }; }`,
].join("\n");

// ── shell fragments ──────────────────────────────────────────────────────────────────────────────────────────────────
const writeB64 = (path: string, b: Uint8Array) =>
  `mkdir -p "$(dirname "${path}")" && printf %s '${Buffer.from(b).toString("base64")}' | base64 -d > "${path}.fleet-tmp" && mv "${path}.fleet-tmp" "${path}" || { echo "could not write ${path}"; exit 1; }`;
const SHA12 = `sha12() { (shasum -a 256 "$1" 2>/dev/null || sha256sum "$1") | cut -c1-12; }`;
/** A file without its comment lines, so a commented-out line never counts. */
const live = (file: string) => `grep -v '^[[:space:]]*#' "${file}" 2>/dev/null`;
const caseOf = (vals: Record<string, string>, v: string) => `case "$k" in ${Object.entries(vals).map(([k, s]) => `${k}) ${v}=${s};;`).join(" ")} *) echo "no pinned build for $k"; exit 1;; esac`;
/**
 * Splits an oh-my-zsh ~/.zshrc for the kit: each live line prints as K (carried: PATH entries, tool inits, aliases,
 * anything that is not oh-my-zsh's) or D (dropped: ZSH and ZSH_* settings, oh-my-zsh's own option variables, the plugins
 * list however many lines it spans, :omz: zstyles, and any line naming oh-my-zsh). Comments and blank lines go.
 */
export const OMZ_SPLIT = String.raw`/^[[:space:]]*(#|$)/ { next }
inplug { print "D\t" $0; if ($0 ~ /\)/) inplug = 0; next }
/^[[:space:]]*plugins=\(/ { print "D\t" $0; if ($0 !~ /\)/) inplug = 1; next }
/oh-my-zsh/ { print "D\t" $0; next }
/^[[:space:]]*(export[[:space:]]+)?(ZSH|ZSH_[A-Z_]+|CASE_SENSITIVE|HYPHEN_INSENSITIVE|DISABLE_[A-Z_]+|UPDATE_ZSH_DAYS|ENABLE_CORRECTION|COMPLETION_WAITING_DOTS|HIST_STAMPS)=/ { print "D\t" $0; next }
/^[[:space:]]*zstyle[[:space:]]+.:omz:/ { print "D\t" $0; next }
{ print "K\t" $0 }`;
const LINUX_SHELL = `getent passwd "$(id -un)" | cut -d: -f7`;
/** The tool's version, ~/.local/bin first (the kit puts it first on PATH), then the rest of PATH. */
const toolVersion = (bin: string, versionSh: string) => `b="$HOME/.local/bin/${bin}"; [ -x "$b" ] || b=$(command -v ${bin}); [ -n "$b" ] && "$b" --version 2>/dev/null | ${versionSh}`;

export function aptPiece(name: string, purpose: string, id = name): Piece {
  const installed = `[ "$(dpkg-query -W -f='\${db:Status-Status}' ${name} 2>/dev/null)" = installed ]`;
  return {
    id, name, purpose, os: ["linux"], tier: "prereq", policy: "rolling", pin: { present: true },
    check: { sh: `${installed} && echo installed` }, step: `sudo apt-get install -y ${name}`,
    install: { kind: "sh", sh: `${installed} || apt_get ${name}` },
  };
}

export const CI_PACKAGES = [
  aptPiece("python3", "runs Python CI jobs"),
  aptPiece("python3-venv", "creates isolated CI environments with pip"),
];

const both: Os[] = ["macos", "linux"];
const PIECES: Piece[] = [
  // ── the OS layer: root or a person ─────────────────────────────────────────────────────────────────────────────────
  {
    id: "git", name: "git and the Command Line Tools", os: ["macos"], tier: "prereq", policy: "rolling", step: "xcode-select --install at the machine, or sudo softwareupdate --install the Command Line Tools", pin: { present: true },
    purpose: "git for ULVim's plugins and job trees, and the C compiler tree-sitter builds parsers with",
    check: { sh: `xcode-select -p >/dev/null 2>&1 && /usr/bin/git --version 2>/dev/null | awk '{print $3}'` },
    install: { kind: "sh", timeoutS: 1800, sh: [
      `need_root "sudo softwareupdate --install 'Command Line Tools…' (or xcode-select --install at the machine)"`,
      // The marker file makes softwareupdate list the Command Line Tools; making it needs no root.
      `m=/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress; touch "$m"`,
      `label=$(softwareupdate --list </dev/null 2>/dev/null | sed -n 's/^\\* Label: \\(Command Line Tools.*\\)$/\\1/p' | tail -1)`,
      `[ -n "$label" ] || { rm -f "$m"; echo "softwareupdate lists no Command Line Tools"; exit 1; }`,
      `sudo -n softwareupdate --install "$label" --agree-to-license </dev/null >"$T/clt" 2>&1; rc=$?; rm -f "$m"`,
      `[ "$rc" = 0 ] || { tail -1 "$T/clt"; exit 1; }`,
    ].join("\n") },
  },
  {
    id: "git", name: "git", os: ["linux"], tier: "prereq", policy: "rolling", step: "sudo apt-get install -y git", pin: { present: true },
    purpose: "git for ULVim's plugins and job trees",
    check: { sh: `git --version 2>/dev/null | awk '{print $3}'` },
    install: { kind: "sh", sh: `apt_get git` },
  },
  {
    id: "homebrew", name: "Homebrew", os: ["macos"], tier: "prereq", policy: "rolling", step: "Homebrew's installer, run by an admin at the machine", pin: { present: true },
    purpose: "installs the Mac's shell tools; F8's patch runs brew update and brew upgrade daily",
    check: { sh: `b=$(command -v brew) && "$b" --version 2>/dev/null | awk 'NR==1 {print $2}'` },
    install: { kind: "sh", timeoutS: 1800, sh: [
      `need_root "Homebrew's installer (it makes its prefix as root)"`,
      `curl -fsSL -o "$T/brew.sh" https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh || { echo "download of Homebrew's installer failed"; exit 1; }`,
      `NONINTERACTIVE=1 /bin/bash "$T/brew.sh" </dev/null >"$T/b" 2>&1 || { tail -1 "$T/b"; exit 1; }`,
    ].join("\n") },
  },
  {
    id: "macos-updates", name: "macOS updates", os: ["macos"], tier: "prereq", policy: "rolling", step: "sudo softwareupdate --schedule on", pin: { present: true },
    purpose: "the OS's own updates: F8's patch installs those that need no restart, and a restart waits for the principal",
    check: { sh: `softwareupdate --schedule 2>/dev/null | grep -q 'turned on' && echo on` },
    install: { kind: "sh", sh: `need_root "sudo softwareupdate --schedule on"; sudo -n softwareupdate --schedule on >/dev/null 2>&1 || { echo "softwareupdate --schedule on failed"; exit 1; }` },
  },
  {
    id: "unattended-upgrades", name: "unattended-upgrades", os: ["linux"], tier: "prereq", policy: "rolling", step: "sudo apt-get install -y unattended-upgrades, with Automatic-Reboot \"false\"", pin: { present: true },
    purpose: "the OS's own security updates, with automatic reboots off; F8's patch runs apt-get upgrade where it can",
    check: { sh: `apt-config dump APT::Periodic::Unattended-Upgrade 2>/dev/null | grep -q '"1"' && echo on` },
    install: { kind: "sh", sh: [
      `apt_get unattended-upgrades`,
      // A reboot is never Fleet's to make (ISC-36), so the OS's own updater is told never to make one either.
      `printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\nUnattended-Upgrade::Automatic-Reboot "false";\n' | sudo -n tee /etc/apt/apt.conf.d/52fleet-unattended >/dev/null || { echo "could not write the unattended-upgrades setting"; exit 1; }`,
    ].join("\n") },
  },
  {
    id: "zsh", name: "zsh", os: ["macos"], tier: "prereq", policy: "rolling", pin: { present: true },
    purpose: "the shell the zsh kit runs in", check: { sh: `/bin/zsh --version 2>/dev/null | awk '{print $2}'` },
    install: { kind: "builtin", how: "macOS ships /bin/zsh" },
  },
  {
    id: "zsh", name: "zsh", os: ["linux"], tier: "prereq", policy: "rolling", step: "sudo apt-get install -y zsh", pin: { present: true },
    purpose: "the shell the zsh kit runs in", check: { sh: `zsh --version 2>/dev/null | awk '{print $2}'` },
    install: { kind: "sh", sh: `apt_get zsh` },
  },
  {
    id: "screen", name: "screen", os: ["macos"], tier: "prereq", policy: "rolling", pin: { present: true },
    purpose: "keeps a long session alive on the machine after the SSH connection drops",
    check: { sh: `screen --version 2>/dev/null | awk '{print $3; exit}'` },
    install: { kind: "builtin", how: "macOS ships /usr/bin/screen" },
  },
  {
    id: "screen", name: "screen", os: ["linux"], tier: "prereq", policy: "rolling", step: "sudo apt-get install -y screen", pin: { present: true },
    purpose: "keeps a long session alive on the machine after the SSH connection drops",
    check: { sh: `screen --version 2>/dev/null | awk '{print $3; exit}'` },
    install: { kind: "sh", sh: `apt_get screen` },
  },
  {
    id: "sqlite3", name: "SQLite CLI", os: ["linux"], tier: "prereq", policy: "rolling", step: "sudo apt-get install -y sqlite3", pin: { present: true },
    purpose: "runs SQLite queries in end-to-end checks",
    check: { sh: `sqlite3 --version 2>/dev/null | awk '{print $1; exit}'` },
    install: { kind: "sh", sh: `apt_get sqlite3` },
  },
  ...CI_PACKAGES,
  // ── user space, kept by Fleet ──────────────────────────────────────────────────────────────────────────────────────
  {
    id: "bun", name: "bun", os: both, tier: "auto", policy: "pinned", pin: { exact: BUN_VERSION },
    purpose: "runs Fleet's job player, the harness CLIs and ULVim's installer",
    check: { fact: "bun" },
    install: { kind: "sh", sh: [
      `case "$(uname -s)" in Darwin) os=darwin;; Linux) os=linux;; *) echo "no pinned Bun build for this OS"; exit 1;; esac`,
      `case "$(uname -m)" in arm64|aarch64) arch=aarch64;; x86_64|amd64) arch=x64-baseline;; *) echo "no pinned Bun build for this architecture"; exit 1;; esac`,
      `k="$os-$arch"`, caseOf(BUN_ARCHIVE_SHA256, "sum"),
      `fetch "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-$k.zip" "$T/bun.zip" "$sum"`,
      `[ "$os" = darwin ] || command -v unzip >/dev/null 2>&1 || apt_get unzip`,
      `unzip -q "$T/bun.zip" -d "$T" || { echo "could not unpack Bun"; exit 1; }`,
      `d="\${BUN_INSTALL:-$HOME/.bun}/bin"`,
      `mkdir -p "$d" && install -m 755 "$T/bun-$k/bun" "$d/bun" && ln -sf bun "$d/bunx" || { echo "could not install Bun and Bunx"; exit 1; }`,
    ].join("\n") },
  },
  {
    id: "tree-sitter", name: "tree-sitter CLI", os: both, tier: "auto", policy: "pinned", pin: { exact: TREE_SITTER_VERSION },
    purpose: "builds ULVim's syntax parsers (ULVim needs 0.26 or newer)",
    check: { sh: toolVersion("tree-sitter", "awk '{print $2}'") }, shell: { bin: "tree-sitter", versionSh: "awk '{print $2}'" },
    install: { kind: "sh", sh: [
      `k="$(uname -s)-$(uname -m)"`, caseOf(TREE_SITTER_SHA256, "sum"), caseOf(TREE_SITTER_ASSET, "a"),
      `fetch "https://github.com/tree-sitter/tree-sitter/releases/download/v${TREE_SITTER_VERSION}/tree-sitter-$a.gz" "$T/ts.gz" "$sum"`,
      `mkdir -p "$HOME/.local/bin" && gunzip -c "$T/ts.gz" > "$HOME/.local/bin/tree-sitter.fleet-tmp" && chmod 755 "$HOME/.local/bin/tree-sitter.fleet-tmp" && mv "$HOME/.local/bin/tree-sitter.fleet-tmp" "$HOME/.local/bin/tree-sitter" || { echo "could not place tree-sitter"; exit 1; }`,
    ].join("\n") },
  },
  {
    // @openai/codex's wrapper is `#!/usr/bin/env node`: with no node on PATH, Codex never starts. The binary is copied,
    // not symlinked, into ~/.local/bin, because worker-play's read-only profile binds that folder but not ~/.local/opt.
    id: "node", name: "Node.js", os: ["linux"], tier: "auto", policy: "pinned", pin: { exact: NODE_VERSION }, where: "harness",
    purpose: "the runtime Codex's wrapper needs on Linux",
    check: { sh: toolVersion("node", "sed 's/^v//'") }, shell: { bin: "node", versionSh: "sed 's/^v//'" },
    install: { kind: "sh", sh: [
      `k=$(uname -m)`, caseOf(NODE_SHA256, "sum"),
      `case "$k" in aarch64) a=arm64;; *) a=x64;; esac`,
      `fetch "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-$a.tar.gz" "$T/node.tgz" "$sum"`,
      `d="$HOME/.local/opt/node/${NODE_VERSION}"; rm -rf "$d" && mkdir -p "$d" "$HOME/.local/bin" && tar -xzf "$T/node.tgz" -C "$d" --strip-components=1 || { echo "could not unpack Node.js"; exit 1; }`,
      `install -m 755 "$d/bin/node" "$HOME/.local/bin/node.fleet-tmp" && mv "$HOME/.local/bin/node.fleet-tmp" "$HOME/.local/bin/node" && ln -sf "$d/bin/npm" "$HOME/.local/bin/npm" && ln -sf "$d/bin/npx" "$HOME/.local/bin/npx" || { echo "could not place Node.js"; exit 1; }`,
    ].join("\n") },
  },
  ...LINUX_TOOLS.map((t): Piece => ({
    id: t.id, name: t.name, purpose: t.purpose, os: ["linux"], tier: "auto", policy: "pinned", pin: { exact: t.version },
    check: { sh: toolVersion(t.bin, t.versionSh) }, shell: { bin: t.bin, versionSh: t.versionSh },
    install: { kind: "sh", sh: [
      `k=$(uname -m)`, caseOf(t.sha256, "sum"),
      `case "$k" in aarch64) u=${shQuote(t.url("aarch64"))};; *) u=${shQuote(t.url("x86_64"))};; esac`,
      `fetch "$u" "$T/t.tgz" "$sum"`,
      `d="$HOME/.local/opt/${t.id}/${t.version}"; rm -rf "$d" && mkdir -p "$d" "$HOME/.local/bin" && tar -xzf "$T/t.tgz" -C "$d" || { echo "could not unpack ${t.name}"; exit 1; }`,
      `b=$(find "$d" -type f -name ${t.bin} | head -1); [ -n "$b" ] && chmod 755 "$b" && ln -sfn "$b" "$HOME/.local/bin/${t.bin}" || { echo "${t.name}'s archive holds no ${t.bin}"; exit 1; }`,
    ].join("\n") },
  })),
  ...MAC_TOOLS.map((t): Piece => ({
    id: t.id, name: t.name, purpose: t.purpose, os: ["macos"], tier: "auto", policy: "rolling", pin: { present: true }, after: ["homebrew"],
    check: { sh: toolVersion(t.bin, t.versionSh) }, shell: { bin: t.bin, versionSh: t.versionSh },
    install: { kind: "sh", sh: `brew_get ${t.formula}` },
  })),
  {
    id: "zsh-plugins", name: "zsh suggestions and highlighting", os: both, tier: "auto", policy: "pinned", pin: { present: true },
    purpose: "the kit's command suggestions and syntax highlighting: the OS package or a copy in ~/.config/zsh/plugins, else Fleet's pinned tags",
    check: { sh: `for p in ${ZSH_PLUGINS.map((p) => p.name).join(" ")}; do [ -r "$HOME/.config/zsh/plugins/$p/$p.zsh" ] || [ -r "/usr/share/$p/$p.zsh" ] || [ -r "/opt/homebrew/share/$p/$p.zsh" ] || exit 0; done; echo present` },
    install: { kind: "sh", sh: ZSH_PLUGINS.map((p) => [
      `if [ ! -r "$HOME/.config/zsh/plugins/${p.name}/${p.name}.zsh" ] && [ ! -r "/usr/share/${p.name}/${p.name}.zsh" ]; then`,
      `  fetch "https://github.com/zsh-users/${p.name}/archive/refs/tags/${p.tag}.tar.gz" "$T/${p.name}.tgz" "${p.sha256}"`,
      `  mkdir -p "$HOME/.config/zsh/plugins" && tar -xzf "$T/${p.name}.tgz" -C "$T" && rm -rf "$HOME/.config/zsh/plugins/${p.name}" && mv "$T/${p.dir}" "$HOME/.config/zsh/plugins/${p.name}" || { echo "could not unpack ${p.name}"; exit 1; }`,
      `fi`,
    ].join("\n")).join("\n") },
  },
  {
    id: "prompt", name: "the prompt's settings (naming the machine)", os: both, tier: "auto", policy: "pinned", pin: { exact: sha12(PROMPT_TOML) },
    purpose: "starship's settings for the kit's prompt, which names the machine it is on (LIFEOS/FLEET/kit/starship.toml)",
    check: { sh: `${SHA12}; [ -f "$HOME/.config/starship/starship.toml" ] && sha12 "$HOME/.config/starship/starship.toml"` },
    install: { kind: "sh", sh: writeB64("$HOME/.config/starship/starship.toml", PROMPT_TOML) },
  },
  {
    id: "zsh-kit", name: "the zsh kit, with no oh-my-zsh", os: both, tier: "auto", policy: "pinned", pin: { exact: sha12(KIT_ZSH) }, after: ["zsh"],
    purpose: "vi keys, completion, suggestions, highlighting, aliases and the prompt in every interactive shell (LIFEOS/FLEET/kit/kit.zsh)",
    check: { sh: [
      SHA12,
      `k="$HOME/.config/zsh/kit.zsh"; [ -f "$k" ] || exit 0`,
      `${live("$HOME/.zshrc")} | grep -q 'config/zsh/kit\\.zsh' || exit 0`,
      `${live("$HOME/.zshrc")} | grep -q 'oh-my-zsh\\.sh' && exit 0`,
      // On Linux the login shell is zsh, or an interactive bash hands over to it (changing the shell needs a password).
      `if [ "$(uname -s)" = Linux ]; then case "$(${LINUX_SHELL})" in *zsh) ;; *) grep -q 'exec "$SHELL" -l' "$HOME/.bashrc" 2>/dev/null || exit 0;; esac; fi`,
      `sha12 "$k"`,
    ].join("\n") },
    install: { kind: "sh", sh: [
      writeB64("$HOME/.config/zsh/kit.zsh", KIT_ZSH),
      `z="$HOME/.zshrc"`,
      // oh-my-zsh, or no ~/.zshrc: the old file is kept beside it, and the new one sources the kit, then carries every live
      // line of the old one that is not oh-my-zsh machinery (OMZ_SPLIT). The install output lists what was carried and what
      // dropped, values hidden. A ~/.zshrc of our own that lacks the kit gets the source line at the top.
      `if [ ! -f "$z" ] || ${live("$z")} | grep -q 'oh-my-zsh\\.sh'; then`,
      `  b="$z.pre-kit-$(date +%Y%m%d%H%M%S)"; : > "$T/split"`,
      `  if [ -f "$z" ]; then cp -p "$z" "$b" || { echo "could not keep the old ~/.zshrc"; exit 1; }; awk ${shQuote(OMZ_SPLIT)} "$z" > "$T/split" || { echo "could not read the old ~/.zshrc"; exit 1; }; fi`,
      `  { echo "# Fleet's zsh kit (written by Fleet's installer; the old file, if any, is kept as ~/.zshrc.pre-kit-*)."; echo "source ~/.config/zsh/kit.zsh"; echo; echo "# ---- carried from the old ~/.zshrc, oh-my-zsh lines dropped ----"; awk 'substr($0, 1, 2) == "K\\t" { print substr($0, 3) }' "$T/split"; if [ -d "$HOME/.bun/bin" ] && ! grep -q '\\.bun/bin' "$T/split"; then echo 'export BUN_INSTALL="$HOME/.bun"'; echo 'export PATH="$BUN_INSTALL/bin:$PATH"'; fi; } > "$z.fleet-tmp" && mv "$z.fleet-tmp" "$z" || { echo "could not write ~/.zshrc"; exit 1; }`,
      `  awk 'substr($0, 1, 2) == "K\\t" { print "carried: " substr($0, 3) } substr($0, 1, 2) == "D\\t" { print "dropped: " substr($0, 3) }' "$T/split" | sed -E -e 's/^((carried|dropped): +)((export|alias|typeset|local|declare) +)?([A-Za-z_][A-Za-z0-9_]*)=.*/\\1\\3\\5=…/' -e t -e 's/^((carried|dropped): +[^ ]+) .*/\\1 …/' | cut -c1-110 | head -60 | sed 's/^/FLEET_NOTE zshrc /'`,
      `  if [ -f "$b" ]; then echo "FLEET_NOTE zshrc the old file is kept as ~/$(basename "$b")"; fi`,
      `elif ! ${live("$z")} | grep -q 'config/zsh/kit\\.zsh'; then`,
      `  { echo "source ~/.config/zsh/kit.zsh"; cat "$z"; } > "$z.fleet-tmp" && mv "$z.fleet-tmp" "$z" || { echo "could not write ~/.zshrc"; exit 1; }`,
      `fi`,
      `if [ "$(uname -s)" = Linux ]; then case "$(${LINUX_SHELL})" in *zsh) ;; *)`,
      `  zp=$(command -v zsh)`,
      `  if sudo -n true >/dev/null 2>&1; then sudo -n chsh -s "$zp" "$(id -un)" >/dev/null 2>&1 || { echo "chsh to $zp failed"; exit 1; }`,
      `  elif ! grep -q 'exec "$SHELL" -l' "$HOME/.bashrc" 2>/dev/null; then`,
      `    { echo; echo "# Fleet's zsh kit: changing the login shell needs a password here, so an interactive bash hands over to zsh. NO_ZSH=1 bash -i keeps bash."; echo 'if [ -z "\${ZSH_VERSION:-}" ] && [ -z "\${NO_ZSH:-}" ] && [ -z "\${BASH_EXECUTION_STRING:-}" ] && [ -x "'"$zp"'" ]; then export SHELL="'"$zp"'"; exec "$SHELL" -l; fi'; } >> "$HOME/.bashrc"`,
      `  fi;; esac; fi`,
    ].join("\n") },
  },
  {
    id: "ulvim", name: "ULVim", os: both, tier: "auto", policy: "pinned", pin: { exact: ULVIM_COMMIT }, after: ["bun", "tree-sitter", "zsh-kit"], where: "ulvim-source",
    purpose: "our Neovim distribution, linked at ~/.config/nvim, with its shell layer sourced from ~/.zshrc",
    check: { sh: [
      `[ -f "$HOME/.config/nvim/scripts/install.ts" ] || exit 0`,
      `${live("$HOME/.zshrc")} | grep -q 'nvim/shell/ulvim\\.zsh' || exit 0`,
      `cat "$HOME/.config/fleet/ulvim-commit" 2>/dev/null || git -C "$HOME/.config/nvim" rev-parse HEAD 2>/dev/null`,
    ].join("\n") },
    install: { kind: "ulvim" },
  },
  {
    id: "neovim", name: "Neovim at ULVim's pin", os: both, tier: "auto", policy: "pinned", pin: { exact: NEOVIM_VERSION }, after: ["ulvim"], where: "ulvim-source",
    purpose: "the editor ULVim runs on: the upstream release ULVim pins, at ~/.local/bin/nvim",
    check: { sh: `"$HOME/.local/bin/nvim" --version 2>/dev/null | head -1 | sed 's/^NVIM v//'` }, shell: { bin: "nvim", versionSh: "head -1 | sed 's/^NVIM v//'" },
    install: { kind: "sh", sh: `cd "$HOME/.config/nvim" && cd "$(pwd -P)" && bun scripts/nvim-install.ts </dev/null >"$T/n" 2>&1 || { tail -1 "$T/n"; exit 1; }` },
  },
  // ── the harnesses: auto on machines with the harness role (ISC-232, which supersedes ISC-111 for them) ──────────────
  {
    id: "claude-code", name: "Claude Code", os: both, tier: "auto", policy: "rolling", pin: { present: true }, where: "harness", after: ["bun"],
    purpose: "the Claude harness for worker runs and jobs on this machine (Worker.ts --host); F16's patch step keeps it current",
    check: { fact: "claude" },
    install: { kind: "sh", sh: `bun add -g --minimum-release-age=86400 @anthropic-ai/claude-code </dev/null >"$T/h" 2>&1 || { tail -1 "$T/h"; exit 1; }` },
  },
  {
    id: "codex", name: "Codex", os: both, tier: "auto", policy: "rolling", pin: { present: true }, where: "harness", after: ["bun"],
    purpose: "the Codex harness for worker runs and jobs on this machine (Worker.ts --host); F16's patch step keeps it current",
    check: { fact: "codex" },
    install: { kind: "sh", sh: `bun add -g --minimum-release-age=86400 @openai/codex </dev/null >"$T/h" 2>&1 || { tail -1 "$T/h"; exit 1; }` },
  },
  {
    id: "claude-signin", name: "Claude Code sign-in", os: both, tier: "prereq", policy: "rolling", pin: { signedIn: true }, where: "harness",
    purpose: "this machine's own Claude token, minted on it; never copied from anywhere and never made by Fleet. Not needed while the Mac holds Claude accounts (fleet account add claude)",
    check: { fact: "claude-login" },
    install: { kind: "signin", how: "the principal runs fleet signin <machine>, then fleet signin <machine> --code <code>" },
  },
  {
    id: "codex-signin", name: "Codex sign-in", os: both, tier: "prereq", policy: "rolling", pin: { signedIn: true }, where: "harness",
    purpose: "this machine's own Codex login; never copied from anywhere and never made by Fleet. Not needed while the Mac holds Codex accounts (fleet account add codex)",
    check: { fact: "codex-login" },
    install: { kind: "signin", how: "the principal runs codex login on the machine" },
  },
  {
    id: "one-actuator", name: "no vendor computer use", os: both, tier: "auto", policy: "rolling", pin: { present: true }, where: "harness", after: ["codex"],
    purpose: "Interceptor is the fleet's one computer-use and browser-driving system: OpenAI's bundled computer-use and browser plugins stay disabled in this machine's Codex config (ISC-243)",
    check: { sh: ONE_ACTUATOR_CHECK },
    install: { kind: "sh", sh: ONE_ACTUATOR_INSTALL },
  },
  {
    id: "antigravity", name: "Antigravity CLI", os: ["macos"], tier: "prereq", policy: "rolling", pin: { present: true }, where: "harness",
    purpose: "the Google harness for the Gemini lanes (F16); read, and its sign-in with it",
    check: { fact: "agy" },
    install: { kind: "manual", how: "not installable by Fleet until ISC-117 picks its installer" },
  },
  // ── the job sandbox and skiffs ─────────────────────────────────────────────────────────────────────────────────────
  {
    id: "sandbox", name: "the job sandbox (sandbox-exec)", os: ["macos"], tier: "prereq", policy: "rolling", pin: { present: true },
    purpose: "confines a job or worker run that asks for it (ISC-46, ISC-125)", check: { fact: "sandbox" },
    install: { kind: "builtin", how: "macOS ships sandbox-exec" },
  },
  {
    id: "bwrap-apparmor", name: "Ubuntu's AppArmor profile for bubblewrap", os: ["linux"], tier: "prereq", policy: "pinned", step: "sudo tee /etc/apparmor.d/bwrap (Ubuntu's bwrap profile), then sudo apparmor_parser -r /etc/apparmor.d/bwrap", pin: { present: true },
    purpose: "lets /usr/bin/bwrap alone make a user namespace where AppArmor restricts them (Ubuntu 24.04), so the sandbox runs",
    check: { sh: [
      `r=$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null)`,
      `if [ "$r" != 1 ]; then echo not-needed; exit 0; fi`,
      `if [ -f /etc/apparmor.d/bwrap ] || grep -lqs '/usr/bin/bwrap' /etc/apparmor.d/* 2>/dev/null; then echo present; fi`,
    ].join("\n") },
    install: { kind: "sh", sh: [
      `need_root "sudo tee /etc/apparmor.d/bwrap && sudo apparmor_parser -r /etc/apparmor.d/bwrap"`,
      `printf 'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n  include if exists <local/bwrap>\n}\n' | sudo -n tee /etc/apparmor.d/bwrap >/dev/null || { echo "could not write /etc/apparmor.d/bwrap"; exit 1; }`,
      `sudo -n apparmor_parser -r /etc/apparmor.d/bwrap >"$T/aa" 2>&1 || { tail -1 "$T/aa"; exit 1; }`,
    ].join("\n") },
  },
  {
    id: "sandbox", name: "the job sandbox (bubblewrap)", os: ["linux"], tier: "prereq", policy: "rolling", step: "sudo apt-get install -y bubblewrap", pin: { present: true }, after: ["bwrap-apparmor"],
    purpose: "confines a job or worker run that asks for it (ISC-46, ISC-125)", check: { fact: "sandbox" },
    install: { kind: "sh", sh: `command -v bwrap >/dev/null 2>&1 || apt_get bubblewrap` },
  },
  {
    // Without lingering, systemd stops the login's user manager when the last SSH session closes, and every run unit with it.
    id: "linger", name: "lingering for the Fleet login", os: ["linux"], tier: "prereq", policy: "rolling", step: "sudo loginctl enable-linger <login>", pin: { present: true },
    purpose: "keeps the login's systemd user manager up with no SSH session, so a run outlives the coordinator dropping",
    check: { sh: `loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -qx 'Linger=yes' && echo present` },
    install: { kind: "sh", sh: `need_root "sudo loginctl enable-linger $(id -un)"; sudo -n loginctl enable-linger "$(id -un)"` },
  },
  {
    id: "lima", name: "Lima", os: both, tier: "auto", policy: "pinned", pin: { exact: LIMA_VERSION },
    purpose: "launches skiffs, the throwaway job VMs (F12)", check: { fact: "lima" },
    install: { kind: "sh", sh: [
      `k="$(uname -s)-$(uname -m)"`, caseOf(LIMA_SHA256, "sum"),
      `fetch "https://github.com/lima-vm/lima/releases/download/v${LIMA_VERSION}/lima-${LIMA_VERSION}-$k.tar.gz" "$T/lima.tgz" "$sum"`,
      `mkdir -p "$HOME/.local" && tar -xzf "$T/lima.tgz" -C "$HOME/.local" || { echo "could not unpack Lima"; exit 1; }`,
    ].join("\n") },
  },
  {
    id: "skiff-vm", name: "QEMU with /dev/kvm", os: ["linux"], tier: "prereq", policy: "rolling", step: "sudo apt-get install -y qemu-system, then sudo usermod -aG kvm <login>", pin: { present: true },
    purpose: "the hypervisor a Linux machine's skiffs run on",
    check: { sh: `command -v "qemu-system-$(uname -m)" >/dev/null 2>&1 && [ -r /dev/kvm ] && [ -w /dev/kvm ] && echo ready` },
    install: { kind: "sh", sh: [
      `command -v "qemu-system-$(uname -m)" >/dev/null 2>&1 || apt_get qemu-system`,
      `if [ ! -w /dev/kvm ]; then need_root "sudo usermod -aG kvm $(id -un)"; sudo -n usermod -aG kvm "$(id -un)" || { echo "usermod -aG kvm failed"; exit 1; }; echo "added to the kvm group; it takes effect at this login's next session"; fi`,
    ].join("\n") },
  },
  {
    id: "skiff-base", name: "the stopped skiff-base VM", os: both, tier: "auto", policy: "pinned", pin: { present: true }, after: ["lima"],
    purpose: "the base every skiff is cloned from (ISC-82)",
    check: { sh: `L=$(command -v limactl || echo "$HOME/.local/bin/limactl"); [ -x "$L" ] && "$L" list -q 2>/dev/null | grep -qx skiff-base && echo present` },
    install: { kind: "sh", timeoutS: 1500, sh: `bash -c ${shQuote(baseScript(SKIFF_BASE_SIZE))} </dev/null >"$T/s" 2>&1 || { tail -1 "$T/s"; exit 1; }` },
  },
  // ── sessions (F19): Rex, where the coordinator runs it ─────────────────────────────────────────────────────────────
  {
    id: "rex-server", name: "the Rex server", os: both, tier: "auto", policy: "rolling", pin: { present: true }, where: "rex-server",
    purpose: "Fleet's main session layer: the coordinator's Rex opens, watches and drives sessions on this machine through it; carried only while the coordinator runs Rex, and no run depends on it (ISC-236, ISC-269)",
    check: { sh: REX_CHECK },
    install: { kind: "rex", sh: REX_INSTALL },
  },
  // ── roles ──────────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    id: "inference", name: "the model server", os: both, tier: "role", policy: "rolling", pin: { present: true }, where: "inference-hardware",
    purpose: "serves local inference where the hardware can (ISC-6)", check: { fact: "model-server" },
    install: { kind: "none", how: "checked only: installing a model server is Out of Scope" },
  },
  // ── the test browser (F17), from lib/browser.ts ────────────────────────────────────────────────────────────────────
  ...BROWSER_PIECES.map(fromBrowser),
];

/** The browser unit's pieces in the manifest's shape. Every one lives in the login's own space, so each is an auto piece. */
function fromBrowser(b: BrowserPiece): Piece {
  const pinned = b.pin !== "rolling";
  return {
    id: b.id, name: b.name, purpose: b.purpose, os: b.os, tier: "auto", policy: pinned ? "pinned" : "rolling", pin: pinned ? { exact: b.pin } : { present: true },
    check: { sh: b.check }, install: { kind: "sh", sh: b.install, timeoutS: 1200 },
    ...(b.where ? { where: b.where } : {}), ...(b.after ? { after: b.after } : {}),
  };
}

/** Every piece of the official install at FLEET_INSTALL_VERSION. */
export const MANIFEST: readonly Piece[] = PIECES;

/** The pieces a machine of this OS should carry, given what its check read. */
export function piecesFor(f: Pick<Facts, "os"> & Partial<Facts>, pieces: readonly Piece[] = MANIFEST): Piece[] {
  if (f.os !== "macos" && f.os !== "linux") return [];
  return pieces.filter((p) => p.os.includes(f.os as Os) && (!p.where || WHERE[p.where](f as Facts)));
}

/** sha256 over the pieces and the prelude every step runs after: any change to what is installed, or how, moves it. */
export function manifestFingerprint(pieces: readonly Piece[] = MANIFEST): string {
  return createHash("sha256").update(JSON.stringify({ prelude: INSTALL_PRELUDE, pieces })).digest("hex");
}

// ── the probe's share ────────────────────────────────────────────────────────────────────────────────────────────────
/** The record on each machine (ISC-230), written only by lib/install.ts: the version last fully brought to, and when. */
export const RECORD_PATH = "$HOME/.config/fleet/install.json";
export const ULVIM_MARK = "$HOME/.config/fleet/ulvim-commit";

/** POSIX sh, run under /bin/sh whatever the login's shell, that prints `piece.<id>=<reading>` for every sh check of this
 *  machine's OS, then the record as one line. Each check is a function defined at the top level, never inline in a
 *  command substitution, where some shells misparse a `case` pattern's parenthesis. */
export function manifestProbe(pieces: readonly Piece[] = MANIFEST): string {
  const shellBlock = (os: Os) => {
    const tools = pieces.filter((p) => p.os.includes(os) && p.shell && carried(p));
    return tools.length ? [shellProbe(tools)] : [];
  };
  const lines = (os: Os) => pieces.filter((p) => p.os.includes(os) && "sh" in p.check && carried(p)).flatMap((p, i) => [
    `c${i}() { (\n${(p.check as { sh: string }).sh}\n) 2>/dev/null </dev/null | head -1 | tr -d '\\r'; }`,
    `echo "piece.${p.id}=$(c${i})"`,
  ]);
  // The ":" keeps each branch valid sh when no piece is asked about on that system.
  const script = ['if [ "$(uname -s)" = Darwin ]; then', ":", ...lines("macos"), ...shellBlock("macos"), "else", ":", ...lines("linux"), ...shellBlock("linux"), "fi",
    `r="${RECORD_PATH}"; if [ -f "$r" ]; then echo "installrecord=$(tr -d '\\n' < "$r")"; fi`].join("\n");
  return `/bin/sh -c ${shQuote(script)}`;
}

/**
 * One interactive login zsh per machine (ISC-230), started from the PATH the login itself got (FLEET_LOGIN_PATH, saved
 * by the probe before it sets its own), so it reads ~/.zprofile and ~/.zshrc as a real session does. It prints a start
 * marker, then `shell.<id>=<path>|<version>` for each tool the session would run, then an end marker; only the lines
 * between the markers are kept, so nothing a .zshrc prints can leak into the reading. A shell that does not finish in
 * 8 seconds is killed and reads as unread. Skipped where there is no ~/.zshrc: then no session reorders PATH.
 */
function shellProbe(tools: readonly Piece[]): string {
  const seen = new Set<string>();
  const each = tools.filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true))).map((p) =>
    `p=$(whence -p ${p.shell!.bin}); v=; [ -n "$p" ] && v=$("$p" --version 2>/dev/null | ${p.shell!.versionSh}); print -r -- "shell.${p.id}=$p|$v"`);
  const zs = ["print -r -- FLEET_SHELL_BEGIN", ...each, "print -r -- FLEET_SHELL_END"].join("\n");
  return [
    `if [ -f "$HOME/.zshrc" ]; then z=$(command -v zsh 2>/dev/null); [ -n "$z" ] || z="$HOME/.local/bin/zsh"; if [ -x "$z" ]; then`,
    `  { PATH="${"$"}{FLEET_LOGIN_PATH:-/usr/bin:/bin:/usr/sbin:/sbin}" "$z" -lic ${shQuote(zs)} </dev/null 2>/dev/null & zp=$!; (sleep 8; kill "$zp" 2>/dev/null) >/dev/null 2>&1 & kp=$!; wait "$zp"; kill "$kp" 2>/dev/null; } | awk '/^FLEET_SHELL_BEGIN$/ { f = 1; next } /^FLEET_SHELL_END$/ { if (f) print "shellread=yes"; f = 0; next } f && /^shell\./'`,
    `fi; fi`,
  ].join("\n");
}

// ── what a machine has against what the manifest says ───────────────────────────────────────────────────────────────
export function pinWords(p: Pin): string {
  if ("exact" in p) return p.exact;
  return "signedIn" in p ? "signed in" : "present";
}

/** One piece's live reading on a machine. */
export function readingOf(p: Piece, f: Facts): string | null {
  if ("fact" in p.check) return FACT_READERS[p.check.fact](f);
  const v = f.install?.readings[p.id];
  return v ? v : null;
}

/** The step a person takes for a piece Fleet does not install itself, when it has one to name. */
const stepOf = (p: Piece): string | undefined => ("how" in p.install ? p.install.how : p.step);

export function pieceState(p: Piece, have: string | null): PieceState {
  const base = { id: p.id, name: p.name, tier: p.tier, have, want: pinWords(p.pin), ...(stepOf(p) ? { step: stepOf(p)! } : {}) };
  if ("signedIn" in p.pin) return { ...base, status: have ? "ok" : "signed-out" };
  if (!have) return { ...base, status: "missing" };
  if ("exact" in p.pin && have !== p.pin.exact) return { ...base, status: "behind" };
  return { ...base, status: "ok" };
}

/**
 * A machine against the manifest, from its live readings (ISC-230, ISC-231). Behind: an applicable auto piece is missing
 * or off its pin. Blocked: no auto piece is short, but a prereq piece is, each with the step it needs (a manual piece,
 * not yet installable by anyone's hand through Fleet, is named and never counts). A role piece is reported, never counted.
 * The record says only when the machine was last fully brought up. Undefined when the check carried no manifest readings
 * (a probe from before the manifest) and on the coordinator, which is the install's source, never its target.
 */
export function installStatus(f: Facts | null, o: { self?: boolean; pieces?: readonly Piece[]; version?: string; previous?: InstallStatus } = {}): InstallStatus | undefined {
  if (!f || !f.install || o.self) return undefined;
  const pieces = piecesFor(f, o.pieces).map((p) => shellState(p, pieceState(p, readingOf(p, f)), f.install!));
  // Offline list refreshes the fixed manifest only. Preserve the last box-specific repo readings.
  if (!o.pieces && o.previous) pieces.push(...o.previous.pieces.filter(p => p.id.startsWith("repo.")));
  const short = (s: PieceState) => s.status !== "ok";
  const manual = new Set((o.pieces ?? MANIFEST).filter((p) => p.install.kind === "manual").map((p) => p.id));
  const behind = pieces.some((s) => s.tier === "auto" && short(s));
  const blocked = !behind && pieces.some((s) => s.tier === "prereq" && short(s) && !manual.has(s.id));
  return { current: o.version ?? FLEET_INSTALL_VERSION, recorded: f.install.record, behind, blocked, pieces };
}

/**
 * A shell tool against what an interactive session runs (ISC-230): the piece reads current only when the session's own
 * resolution is on the pin, and when Fleet's copy is right but another PATH entry wins, that is the reason named. With no
 * session reading (no ~/.zshrc, or the shell did not finish), the plain check stands.
 */
export function shellState(p: Piece, s: PieceState, r: InstallReadings): PieceState {
  if (!p.shell || !r.shellRead) return s;
  const got = r.shell?.[p.id];
  if (!got || !got.path) return s.status === "ok" ? { ...s, status: "missing", have: null, why: `an interactive zsh finds no ${p.shell.bin}` } : s;
  const inShell = pieceState(p, got.version || null);
  if (inShell.status === "ok") return s.status === "ok" ? s : inShell;
  const why = s.status === "ok" ? `another PATH entry wins: ${got.path} (${got.version || "no version"}) runs before Fleet's copy` : undefined;
  return { ...inShell, ...(why ? { why } : {}) };
}

/** The probe's manifest lines as readings and a record; a record that is not the installer's shape counts as none. */
export function parseInstallReadings(out: string): InstallReadings {
  const readings: Record<string, string> = {};
  const shell: Record<string, { path: string; version: string }> = {};
  let record: InstallRecord | null = null;
  let shellRead = false;
  for (const l of out.split("\n")) {
    const i = l.indexOf("=");
    if (i <= 0) continue;
    const k = l.slice(0, i), v = l.slice(i + 1).trim();
    if (k.startsWith("piece.")) readings[k.slice(6)] = v.replace(/[^\w.:,+@-]/g, "").slice(0, 80);
    else if (k.startsWith("shell.")) {
      const bar = v.lastIndexOf("|");
      if (bar >= 0) shell[k.slice(6)] = { path: v.slice(0, bar).replace(/[^\w./+@-]/g, "").slice(0, 200), version: v.slice(bar + 1).replace(/[^\w.:,+@-]/g, "").slice(0, 80) };
    } else if (k === "shellread") shellRead = v === "yes";
    else if (k === "installrecord") record = recordOf(v);
  }
  return { readings, record, ...(shellRead ? { shellRead, shell } : {}) };
}

export function recordOf(text: string): InstallRecord | null {
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  const r = o as Partial<InstallRecord> | null;
  if (!r || typeof r.version !== "string" || !/^\d+\.\d+\.\d+\.\d+$/.test(r.version) || typeof r.at !== "string" || Number.isNaN(Date.parse(r.at))) return null;
  return { version: r.version, at: r.at };
}
