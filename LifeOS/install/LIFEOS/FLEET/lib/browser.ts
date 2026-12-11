/**
 * The fleet test browser (Fleet ISA F17, ISC-224..227), as pieces of the Fleet install (F18), and the two shell functions
 * that start and stop it for one run. Each piece is self-contained: a check that prints the installed version (one line)
 * or nothing, and an idempotent install, in POSIX sh. Nothing here needs root on any machine.
 *
 * - interceptor: the Interceptor CLI, daemon and unpacked extension in the login's own space, one folder per version
 *   (~/.local/share/fleet/interceptor/<version>, with `current` linking to it and ~/.local/bin/interceptor running it).
 *   macOS: the browser-only .pkg, checked against its pinned sha256 and Apple's distribution signature, then unpacked
 *   with pkgutil. It is never run through the installer, so no root is asked for and none of its scripts run. Linux:
 *   the release tarball for the machine's architecture, checked against its pinned sha256. Interceptor publishes no
 *   Intel macOS build, so an Intel Mac is not a machine this piece applies to.
 * - test-browser: Chrome for Testing in the login's own space (~/.local/share/fleet/test-browser), pinned by version and by
 *   the zip's sha256. Branded Chrome ignores --load-extension; Chrome for Testing loads Interceptor's unpacked extension,
 *   on a profile of its own that is never signed in to anything (ISC-227). Google publishes it for Apple Silicon and
 *   for x86-64 and arm64 Linux (arm64 from 153 on, which is why the pin moved to 158 on 2026-11-29).
 *
 * Viewport.ts reads a screenshot's numbers from the PNG itself (skills/Interceptor/Tools/PngStats.ts), so no machine needs
 * ImageMagick for a page check, and the piece that installed it on Macs is gone.
 *
 * The browser runs only while a check runs (ISC-225's rule for the forward, applied to the browser too): browserRunSh
 * gives fleet_browser_start and fleet_browser_stop, which Viewport.ts --host puts around each run on the machine. It is
 * headless, so it needs no login at the machine's screen and no display, and it paints real pixels.
 *
 * This is never the coordinator's browser: every piece applies to machines other than this one, and the coordinator keeps its
 * one test profile (skills/Interceptor/Tests/OneBrowser.test.ts).
 */

/** One piece of the Fleet install, in the manifest's shape (lib/manifest.ts). */
export interface BrowserPiece {
  id: string;
  name: string;
  purpose: string;
  os: ("macos" | "linux")[];
  /** The machines of those systems it applies to (lib/manifest.ts WHERE). */
  where?: "interceptor-build" | "test-browser-build" | "skiff-browser";
  after?: string[];
  /** An exact version, or "rolling". */
  pin: string;
  /** POSIX sh: prints exactly one line, the installed version, or nothing when absent. Read-only: no sudo, no network. */
  check: string;
  /** POSIX sh: idempotent; exit 0 ok, else non-zero with the reason on the last line. */
  install: string;
  appliesTo: "all" | "not-self";
}

export const INTERCEPTOR_VERSION = "2.1.15";
/** sha256 of each release file, as the release's own SHA256SUMS-ALL lists them (read 2026-11-29). */
export const INTERCEPTOR_SHA256: Record<string, string> = {
  pkg: "54cbdde50c9d6a19d4421d757760c306e6d1e6a482e8d583360427f850197927",
  "linux-x64": "192358b191412c1145772ab503d1eb939af107d85c9478b83a1eec767f43baa3",
  "linux-arm64": "c26978ef1027cdccbaa2212de3494609834c991d1d0b8d730e46dad45d21db8c",
};
export const CFT_VERSION = "158.0.8127.88";
/** sha256 of each Chrome for Testing zip, per platform; md5 cross-checked against the bucket's own etag (2026-11-29). */
export const CFT_SHA256: Record<string, string> = {
  "mac-arm64": "6caf16b007aafaf6d4a4db252262be8ebbf0d91a2af005257e388996dbe463d6",
  linux64: "59e3b43f8b3aaa292238fbdcfb36a93127debd53e212510dcdc2cc8812b4b57e",
  "linux-arm64": "91669b5de79af808d498037dd974e4b09461776a1b5240b3bb656abd17e5d3ab",
};
/** Where the pieces live, in the login's own space. */
export const INTERCEPTOR_DIR = "$HOME/.local/share/fleet/interceptor";
export const BROWSER_DIR = "$HOME/.local/share/fleet/test-browser";
/** The test browser's own profile: made by the first run, never signed in to anything (ISC-227). */
export const PROFILE_DIR = "$HOME/.local/share/fleet/test-profile";
/** The context name every fleet test browser's extension carries (Viewport.ts --host asks for it by this name). */
export const FLEET_CONTEXT_NAME = "interceptor-test";
/** The extension ids Interceptor's own native-host manifest allows (the store copy, the unpacked copy and its two older builds). */
const ALLOWED_ORIGINS = ["gomcpnagjjlhehnkoobkjgnkbleiooed", "hkjbaciefhhgekldhncknbjkofbpenng", "clcflogdlhfnlibdiahigikhpnlmhnpl", "icbmachoifbaiepkgmkdmiomnhmbgigi"];

/** sh: true when the file's sha256 is the one given. */
const SUM_FN = "sum() { s=$( (shasum -a 256 \"$1\" 2>/dev/null || sha256sum \"$1\") | awk '{print $1}'); [ \"$s\" = \"$2\" ]; }";
/** sh: the install's own work folder is W, removed on exit with the folder the shared prelude made (its T), when there is one. */
const WORK_TRAP = "trap 'rm -rf \"$W\"; if [ -n \"$PT\" ]; then rm -rf \"$PT\"; fi' EXIT";
/** sh: removes the older versions beside the pinned one in folder $1. Only a real folder named like a version goes: never a link, never anything else kept there. */
const PRUNE_FN = 'prune() { for old in "$1"/*; do n=${old##*/}; if [ "$n" = "$V" ] || [ -L "$old" ] || [ ! -d "$old" ]; then continue; fi; case "$n" in "" | *[!0-9.]*) continue ;; esac; rm -rf "$old"; done; }';

const interceptorCheck = [
  'b="' + INTERCEPTOR_DIR + '/current/bin/interceptor"',
  'if [ -x "$b" ] && [ -x "' + INTERCEPTOR_DIR + '/current/daemon/interceptor-daemon" ] && [ -f "' + INTERCEPTOR_DIR + '/current/extension/manifest.json" ]; then "$b" --version 2>/dev/null | awk \'NR==1 {print $2}\'; fi',
].join("\n");

const interceptorInstall = [
  "set -u",
  "PT=${T:-}",
  "V=" + INTERCEPTOR_VERSION,
  'R="' + INTERCEPTOR_DIR + '"',
  SUM_FN,
  PRUNE_FN,
  'reads() { [ "$("$1/bin/interceptor" --version 2>/dev/null | awk \'NR==1 {print $2}\')" = "$V" ]; }',
  // The link is replaced, never written through: a real folder at current, or a link at the command's path, is not followed.
  'link() { if [ -d "$R/current" ] && [ ! -L "$R/current" ]; then return 1; fi; ln -sfn "$V" "$R/current" && mkdir -p "$HOME/.local/bin" && rm -f "$HOME/.local/bin/interceptor" && printf \'#!/bin/sh\\nexec "$HOME/.local/share/fleet/interceptor/current/bin/interceptor" "$@"\\n\' > "$HOME/.local/bin/interceptor" && chmod 755 "$HOME/.local/bin/interceptor"; }',
  'have() { [ -x "$R/$V/daemon/interceptor-daemon" ] && [ -f "$R/$V/extension/manifest.json" ] && reads "$R/$V"; }',
  'if have; then link || { echo "could not link Interceptor $V into ~/.local/bin"; exit 1; }; echo "$V"; exit 0; fi',
  'case "$(uname -s)-$(uname -m)" in',
  "  Darwin-arm64) A=pkg; SUM=" + INTERCEPTOR_SHA256.pkg + " ;;",
  "  Linux-x86_64) A=linux-x64; SUM=" + INTERCEPTOR_SHA256["linux-x64"] + " ;;",
  "  Linux-aarch64) A=linux-arm64; SUM=" + INTERCEPTOR_SHA256["linux-arm64"] + " ;;",
  '  *) echo "Interceptor publishes no build for $(uname -s) $(uname -m)"; exit 1 ;;',
  "esac",
  'mkdir -p "$R" || { echo "cannot make $R"; exit 1; }',
  'W=$(mktemp -d "$R/.install.XXXXXX") || { echo "no temp folder in $R"; exit 1; }',
  WORK_TRAP,
  'U="https://github.com/Hacker-Valley-Media/Interceptor/releases/download/v$V"',
  'N="$W/new"; mkdir -p "$N/bin" "$W/x" || { echo "cannot make $W/new"; exit 1; }',
  'if [ "$A" = pkg ]; then',
  '  F="Interceptor-Browser-$V.pkg"',
  '  curl -fsSL --retry 2 --max-time 900 -o "$W/i" "$U/$F" || { echo "download of $F failed"; exit 1; }',
  '  sum "$W/i" "$SUM" || { echo "$F does not match its pinned sha256; nothing installed"; exit 1; }',
  "  sig=$(pkgutil --check-signature \"$W/i\" 2>/dev/null) || { echo \"$F fails Apple's signature check; nothing installed\"; exit 1; }",
  "  echo \"$sig\" | grep -q 'signed by a developer certificate issued by Apple for distribution' || { echo \"$F lacks Apple's distribution signature; nothing installed\"; exit 1; }",
  '  pkgutil --expand-full "$W/i" "$W/x/p" >/dev/null 2>&1 || { echo "could not unpack $F"; exit 1; }',
  '  cp "$W/x/p/Interceptor-CLI.pkg/Payload/usr/local/bin/interceptor" "$N/bin/interceptor" && cp -R "$W/x/p/Interceptor-Daemon.pkg/Payload/Library/Application Support/Interceptor" "$N/daemon" && cp -R "$W/x/p/Interceptor-Extension.pkg/Payload/Library/Application Support/Interceptor/extension" "$N/extension" || { echo "$F does not hold the CLI, daemon and extension where expected"; exit 1; }',
  "else",
  '  F="Interceptor-Browser-$V-$A.tar.gz"',
  '  curl -fsSL --retry 2 --max-time 900 -o "$W/i" "$U/$F" || { echo "download of $F failed"; exit 1; }',
  '  sum "$W/i" "$SUM" || { echo "$F does not match its pinned sha256; nothing installed"; exit 1; }',
  '  tar -xzf "$W/i" -C "$W/x" || { echo "could not unpack $F"; exit 1; }',
  '  S="$W/x/Interceptor-Browser-$V-$A"',
  '  cp "$S/dist/interceptor" "$N/bin/interceptor" && cp -R "$S/daemon" "$N/daemon" && cp -R "$S/extension/dist" "$N/extension" || { echo "$F does not hold the CLI, daemon and extension where expected"; exit 1; }',
  "fi",
  'chmod 755 "$N/bin/interceptor" "$N/daemon/interceptor-daemon" || { echo "could not mark Interceptor $V runnable"; exit 1; }',
  // Proven before it replaces anything: the unpacked copy runs and reads the pinned version.
  '[ -f "$N/extension/manifest.json" ] && reads "$N" || { echo "the unpacked Interceptor does not read $V; nothing installed"; exit 1; }',
  'rm -rf "$R/$V" && mv "$N" "$R/$V" || { echo "could not move Interceptor into $R/$V"; exit 1; }',
  'have || { echo "installed, but interceptor does not read $V"; exit 1; }',
  'link || { echo "could not link Interceptor $V into ~/.local/bin"; exit 1; }',
  'prune "$R"',
  'echo "$V"',
].join("\n");

/** The browser's program inside its version folder, per system. */
const CFT_MAC = "chrome-mac-arm64/Google Chrome for Testing.app/Contents";
const CFT_LINUX = "chrome-linux64/chrome";
const CFT_LINUX_ARM = "chrome-linux-arm64/chrome";

const cftCheck = [
  'd="' + BROWSER_DIR + "/" + CFT_VERSION + "/" + CFT_MAC + '"',
  'if [ -x "$d/MacOS/Google Chrome for Testing" ] && [ -f "$d/Info.plist" ]; then plutil -extract CFBundleShortVersionString raw "$d/Info.plist" 2>/dev/null; exit 0; fi',
  'if [ -x "' + BROWSER_DIR + "/" + CFT_VERSION + "/" + CFT_LINUX + '" ] || [ -x "' + BROWSER_DIR + "/" + CFT_VERSION + "/" + CFT_LINUX_ARM + '" ]; then echo ' + CFT_VERSION + "; fi",
].join("\n");

const cftInstall = [
  "set -u",
  "PT=${T:-}",
  "V=" + CFT_VERSION,
  'D="' + BROWSER_DIR + '"',
  SUM_FN,
  PRUNE_FN,
  'case "$(uname -s)-$(uname -m)" in',
  "  Darwin-arm64) P=mac-arm64; SUM=" + CFT_SHA256["mac-arm64"] + ' ; X="' + CFT_MAC + '/MacOS/Google Chrome for Testing" ;;',
  "  Linux-x86_64) P=linux64; SUM=" + CFT_SHA256.linux64 + ' ; X="' + CFT_LINUX + '" ;;',
  "  Linux-aarch64) P=linux-arm64; SUM=" + CFT_SHA256["linux-arm64"] + ' ; X="' + CFT_LINUX_ARM + '" ;;',
  '  *) echo "Chrome for Testing has no build for $(uname -s) $(uname -m)"; exit 1 ;;',
  "esac",
  'if [ -x "$D/$V/$X" ] && { [ "$P" != mac-arm64 ] || [ -f "$D/$V/' + CFT_MAC + '/Info.plist" ]; }; then echo "$V"; exit 0; fi',
  'mkdir -p "$D" || { echo "cannot make $D"; exit 1; }',
  'W=$(mktemp -d "$D/.install.XXXXXX") || { echo "no temp folder in $D"; exit 1; }',
  WORK_TRAP,
  'curl -fsSL --retry 2 --max-time 900 -o "$W/c.zip" "https://storage.googleapis.com/chrome-for-testing-public/$V/$P/chrome-$P.zip" || { echo "download of chrome-$P.zip $V failed"; exit 1; }',
  'sum "$W/c.zip" "$SUM" || { echo "chrome-$P.zip $V does not match its pinned sha256; nothing installed"; exit 1; }',
  'mkdir "$W/x" || { echo "cannot make $W/x"; exit 1; }',
  'if [ "$P" = mac-arm64 ]; then ditto -x -k "$W/c.zip" "$W/x"; else unzip -q "$W/c.zip" -d "$W/x"; fi || { echo "could not unpack chrome-$P.zip"; exit 1; }',
  '[ -x "$W/x/$X" ] || { echo "chrome-$P.zip does not hold the browser where expected"; exit 1; }',
  'rm -rf "$D/$V" && mv "$W/x" "$D/$V" || { echo "could not move the browser into $D/$V"; exit 1; }',
  'prune "$D"',
  'echo "$V"',
].join("\n");


// ── the test browser in a skiff, for a machine its makers publish no build for (an Intel Mac) ───────────────────
/** The bun inside the browser skiff: the manifest's bun pin (tests/browser.test.ts holds the two equal). */
export const GUEST_BUN = "1.4.4";
/** The stopped VM each browser skiff is cloned from. Not named skiff-*, so striking skiffs never removes it. */
export const BROWSER_BASE = "browser-base";
/** What the base was built with; the marker beside it on the host names the same, and a change rebuilds the base. */
export const BROWSER_BASE_PIN = INTERCEPTOR_VERSION + "+cft" + CFT_VERSION + "+bun" + GUEST_BUN + "+r2";
const BASE_MARK = "$HOME/.config/fleet/" + BROWSER_BASE;
const LIMA_SH = 'FS_L="$(command -v limactl 2>/dev/null || echo "$HOME/.local/bin/limactl")"';
/** What the Chrome for Testing build needs from Ubuntu 24.04 that its server image leaves out, plus fonts for honest pixels. */
const GUEST_PACKAGES = "socat libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libgbm1 libasound2t64 libxcomposite1 libxdamage1 libxrandr2 libxfixes3 libpango-1.0-0 libcairo2 libxshmfence1 fonts-liberation fonts-noto-color-emoji unzip";

/** Runs inside the new base: the packages, Chrome's sandbox allowed its user namespace, then bun, Interceptor and the browser by the same pinned pieces every other machine uses. */
const guestBuild = () => [
  "set -eu",
  // The guest's own errors go to the stream the host reads, so a failed build names its reason.
  "exec 2>&1",
  'sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 update -q > /dev/null',
  'sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -q ' + GUEST_PACKAGES + ' > /dev/null',
  // The VM is ours alone; Ubuntu's restriction on user namespaces is lifted inside it so Chrome keeps its own sandbox.
  "echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo -n tee /etc/sysctl.d/60-fleet-browser.conf > /dev/null",
  "sudo -n sysctl -q -p /etc/sysctl.d/60-fleet-browser.conf",
  'T=$(mktemp -d); curl -fsSL -o "$T/bun.sh" https://bun.sh/install; bash "$T/bun.sh" "bun-v' + GUEST_BUN + '" > /dev/null 2>&1',
  "set +e",
  "( " + "\n" + interceptorInstall + "\n" + " ) || exit 1",
  "( " + "\n" + cftInstall + "\n" + " ) || exit 1",
  'echo built',
].join("\n");

/** sh: true when the browser base exists and is stopped, the only state a skiff can be cloned from. */
const BASE_STOPPED = '"$FS_L" list --format \'{{.Name}} {{.Status}}\' 2>/dev/null | grep -qx \'' + BROWSER_BASE + ' Stopped\'';

const skiffCheck = [
  LIMA_SH,
  'if [ -x "$FS_L" ] && ' + BASE_STOPPED + ' && [ -f "' + BASE_MARK + '" ]; then head -1 "' + BASE_MARK + '"; fi',
].join("\n");

/** sh single-quoting, for the guest script carried inside the install step. */
const q1 = (s: string) => s.replace(/'/g, "'\\''");

const skiffInstall = [
  "set -u",
  "PT=${T:-}",
  LIMA_SH,
  'P="' + BROWSER_BASE_PIN + '"; M="' + BASE_MARK + '"',
  '[ -x "$FS_L" ] || { echo "no limactl on this machine (the lima piece)"; exit 1; }',
  "stopped() { " + BASE_STOPPED + "; }",
  'if stopped && [ "$(head -1 "$M" 2>/dev/null)" = "$P" ]; then echo "$P"; exit 0; fi',
  '"$FS_L" list -q 2>/dev/null | grep -qx skiff-base || { echo "no skiff-base to clone (the skiff-base piece)"; exit 1; }',
  // Until the build is proven and marked, every exit (a failure, a timeout, a dropped connection) removes the base.
  'OK=""',
  "trap 'if [ -z \"$OK\" ]; then rm -f \"$M\"; \"$FS_L\" delete -f " + BROWSER_BASE + " > /dev/null 2>&1; fi; if [ -n \"$PT\" ]; then rm -rf \"$PT\"; fi' EXIT",
  "trap 'exit 129' HUP INT TERM",
  'rm -f "$M"; "$FS_L" delete -f ' + BROWSER_BASE + ' > /dev/null 2>&1',
  '"$FS_L" clone --tty=false skiff-base ' + BROWSER_BASE + ' < /dev/null > /dev/null 2>&1 || { echo "could not clone skiff-base into ' + BROWSER_BASE + '"; exit 1; }',
  '"$FS_L" start --tty=false ' + BROWSER_BASE + ' < /dev/null > /dev/null 2>&1 || { echo "could not start ' + BROWSER_BASE + '"; exit 1; }',
  // Only what the guest itself printed is read; anything the VM tool says on its own error stream is not the verdict.
  "out=$(printf '%s\\n' " + "'" + "@GUEST@" + "'" + ' | "$FS_L" shell ' + BROWSER_BASE + ' -- bash -s 2> /dev/null | tail -1)',
  '"$FS_L" stop ' + BROWSER_BASE + ' < /dev/null > /dev/null 2>&1',
  '[ "$out" = built ] || { echo "building the browser into ' + BROWSER_BASE + ' failed: $out"; exit 1; }',
  'stopped || { echo "' + BROWSER_BASE + ' did not stop after its build"; exit 1; }',
  'mkdir -p "$(dirname "$M")" && printf \'%s\\n\' "$P" > "$M" || { echo "could not write $M"; exit 1; }',
  "OK=1",
  'echo "$P"',
].join("\n").replace("@GUEST@", () => q1(guestBuild()));

export const BROWSER_PIECES: BrowserPiece[] = [
  { id: "interceptor", name: "Interceptor", purpose: "Interceptor CLI, daemon and unpacked extension for the fleet test browser, in the login's own space (F17)", os: ["macos", "linux"], where: "interceptor-build", pin: INTERCEPTOR_VERSION, check: interceptorCheck, install: interceptorInstall, appliesTo: "not-self" },
  { id: "browser-skiff", name: "the test browser in a skiff", purpose: "a stopped VM holding Interceptor and the test browser, cloned for each page check, on a machine its makers publish no build for (F17)", os: ["macos"], where: "skiff-browser", after: ["skiff-base"], pin: BROWSER_BASE_PIN, check: skiffCheck, install: skiffInstall, appliesTo: "not-self" },
  { id: "test-browser", name: "the test browser (Chrome for Testing)", purpose: "Chrome for Testing, which loads Interceptor's unpacked extension on a profile never signed in (F17)", os: ["macos", "linux"], where: "test-browser-build", pin: CFT_VERSION, check: cftCheck, install: cftInstall, appliesTo: "not-self" },
];

/** The exit codes fleet_browser_start returns: 20 and 21 mean a piece of the install is missing on the machine. */
export const BROWSER_EXIT = { noInterceptor: 20, noBrowser: 21, noProfile: 22, exited: 23, noConnect: 24, noSandbox: 25, nameTaken: 26, unclear: 27, noSkiff: 28 } as const;

/**
 * POSIX sh that defines fleet_browser_start and fleet_browser_stop. Start puts the machine's own Interceptor first on
 * PATH, ends a test browser an earlier run left behind (by the pid that run recorded, never by a pattern), makes the
 * fleet profile fresh, starts the pinned Chrome for Testing headless on it with the unpacked extension, and returns once
 * that extension is connected under FLEET_CONTEXT_NAME. Stop ends that browser and every daemon running from Fleet's own
 * copy of Interceptor, matched by its full program path. Start's messages go to stderr; its exit codes are BROWSER_EXIT.
 *
 * It never touches another browser on the login. The only context it names is an unpacked-extension context that was not
 * connected before it started the browser, so a person's own Chrome with Interceptor in it is never taken over; a name
 * already carried by some other browser stops the start (26), and two new contexts at once stop it too (27). A daemon from
 * any other Interceptor install on the machine is never touched.
 * The profile is removed and made again at every start, so no cookie or sign-in passes from one check to the next
 * (ISC-227), and a profile path that is a link is refused.
 *
 * Ubuntu 24.04 lets only programs with an AppArmor profile make a user namespace, which Chrome's own sandbox needs. There
 * the browser starts under bubblewrap, which has that profile (the sandbox piece), so Chrome keeps its sandbox; it is
 * never started with its sandbox off.
 */
export function browserRunSh(): string {
  const manifest = JSON.stringify({ name: "com.interceptor.host", description: "Interceptor daemon bridge", path: "%s", type: "stdio", allowed_origins: ALLOWED_ORIGINS.map((id) => "chrome-extension://" + id + "/") });
  const pinned = BROWSER_DIR + "/" + CFT_VERSION + "/";
  return [
    "FB_NAME=" + FLEET_CONTEXT_NAME,
    'FB_ROOT="' + INTERCEPTOR_DIR + '/current"',
    'FB_PROFILE="' + PROFILE_DIR + '"',
    'FB_PIDFILE="' + PROFILE_DIR + '.pid"',
    'FB_PID=""',
    'FB_UP=""',
    "fb_say() { printf '[fleet-browser] %s\\n' \"$*\" >&2; }",
    "fb_named() { interceptor contexts 2>/dev/null | awk -v n=\"$FB_NAME\" '{ gsub(/^[ \\t]+|[ \\t]+$/, \"\"); if ($0 == n) f = 1 } END { exit f ? 0 : 1 }'; }",
    // Fails when the CLI does, so a read that went wrong never counts as "nothing was connected".
    "fb_rows() { fb_o=$(interceptor contexts --verbose 2>/dev/null) || return 1; printf '%s\\n' \"$fb_o\" | awk '$2 == \"extension\" && $4 == \"unpacked\" { print $1 }'; }",
    "fb_hosts() { mkdir -p \"$1\" 2>/dev/null && printf '" + manifest + "\\n' \"$FB_ROOT/daemon/interceptor-daemon\" > \"$1/com.interceptor.host.json\"; }",
    // The daemons this login runs from Fleet's own copy of Interceptor: the program path must start inside it, read untruncated.
    // A daemon from any other Interceptor install on the machine never matches.
    "fb_daemons() { ps -ww -u \"$(id -u)\" -o pid=,args= 2>/dev/null | awk -v r=\"$HOME/.local/share/fleet/interceptor/\" '{ p = $1; sub(/^[ \\t]*[0-9]+[ \\t]+/, \"\"); if (index($0, r) == 1 && index($0, \"/daemon/interceptor-daemon\")) print p }'; }",
    'fb_end() { kill "$1" 2>/dev/null; i=0; while kill -0 "$1" 2>/dev/null && [ $i -lt 20 ]; do sleep 0.25; i=$((i + 1)); done; if kill -0 "$1" 2>/dev/null; then kill -9 "$1" 2>/dev/null; fi; }',
    "fleet_browser_stop() {",
    '  if [ -n "$FB_PID" ]; then fb_end "$FB_PID"; FB_PID=""; rm -f "$FB_PIDFILE"; fi',
    '  if [ -n "$FB_UP" ]; then',
    '    for d in $(fb_daemons); do fb_end "$d"; done',
    '    FB_UP=""',
    "  fi",
    "}",
    "fleet_browser_start() {",
    '  if [ ! -x "$FB_ROOT/bin/interceptor" ] || [ ! -x "$FB_ROOT/daemon/interceptor-daemon" ] || [ ! -f "$FB_ROOT/extension/manifest.json" ]; then fb_say "Interceptor is not installed on this machine"; return ' + BROWSER_EXIT.noInterceptor + "; fi",
    '  FB_BIN=""',
    '  for p in "' + pinned + CFT_MAC + '/MacOS/Google Chrome for Testing" "' + pinned + CFT_LINUX + '" "' + pinned + CFT_LINUX_ARM + '"; do',
    '    if [ -x "$p" ]; then FB_BIN="$p"; break; fi',
    "  done",
    '  if [ -z "$FB_BIN" ]; then fb_say "the test browser is not installed on this machine"; return ' + BROWSER_EXIT.noBrowser + "; fi",
    // Only a quote or a backslash would break the host file, which holds the home path inside a JSON string.
    '  case "$HOME" in "" | *\'"\'* | *\'\\\'*) fb_say "this login\'s home folder has a character the browser\'s host file cannot carry"; return ' + BROWSER_EXIT.noProfile + " ;; esac",
    // No folder on the way to the profile may be a link, so removing the profile can only ever remove the profile.
    '  for q in "$HOME/.local" "$HOME/.local/share" "$HOME/.local/share/fleet" "$FB_PROFILE" "$FB_PIDFILE"; do if [ -L "$q" ]; then fb_say "$q is a link, which is never followed"; return ' + BROWSER_EXIT.noProfile + "; fi; done",
    '  PATH="$FB_ROOT/bin:$PATH"; export PATH',
    // Every daemon from Fleet's own copy is this run's: nothing else on the machine runs that copy, and runs to one machine take turns.
    "  FB_UP=1",
    // A browser an earlier run left: only the pid that run recorded, and only while it is still that browser.
    '  if [ -f "$FB_PIDFILE" ]; then',
    '    old=$(cat "$FB_PIDFILE" 2>/dev/null)',
    // It is ended only while its whole, untruncated command line is the test browser on this profile.
    '    case "$old" in "" | *[!0-9]*) ;; *) case "$(ps -ww -o args= -p "$old" 2>/dev/null)" in *"' + BROWSER_DIR + '/"*"--user-data-dir=$FB_PROFILE "*) fb_end "$old" ;; esac ;; esac',
    '    if [ -n "$old" ] && kill -0 "$old" 2>/dev/null; then :; else rm -f "$FB_PIDFILE"; fi',
    "  fi",
    '  i=0; while fb_named && [ $i -lt 10 ]; do sleep 0.5; i=$((i + 1)); done',
    '  if fb_named; then fb_say "another browser on this login already carries the name $FB_NAME; it is not touched"; return ' + BROWSER_EXIT.nameTaken + "; fi",
    '  fb_b=$(fb_rows) || { fb_say "Interceptor could not list its connected browsers, so nothing is started"; return ' + BROWSER_EXIT.unclear + "; }",
    '  before=" $(printf \'%s\\n\' "$fb_b" | tr \'\\n\' \' \')"',
    '  rm -rf "$FB_PROFILE" && [ ! -e "$FB_PROFILE" ] || { fb_say "the old test profile at $FB_PROFILE could not be removed"; return ' + BROWSER_EXIT.noProfile + "; }",
    '  fb_hosts "$FB_PROFILE/NativeMessagingHosts" || { fb_say "cannot write the test profile at $FB_PROFILE"; return ' + BROWSER_EXIT.noProfile + "; }",
    // Chrome for Testing 146 and later read native hosts from this folder, not the profile's own.
    '  if [ "$(uname -s)" = Darwin ]; then fb_hosts "$HOME/Library/Application Support/Google/ChromeForTesting/NativeMessagingHosts" || true; else fb_hosts "$HOME/.config/google-chrome-for-testing/NativeMessagingHosts" || true; fi',
    '  FB_WRAP=""',
    '  if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ]; then',
    '    command -v bwrap > /dev/null 2>&1 || { fb_say "this machine restricts user namespaces and has no bubblewrap to start the browser under (the sandbox piece)"; return ' + BROWSER_EXIT.noSandbox + "; }",
    '    FB_WRAP="bwrap --dev-bind / / --die-with-parent --"',
    "  fi",
    // The window is 1440x900 on a virtual screen 1440 wide and 4000 tall. Chrome refuses a window resize that leaves under half
    // of the window on the screen, and a headless screen is 800x600 unless told otherwise: the machine's Viewport makes this window
    // taller for a phone width (it reaches 390 by zooming 3.7x, which would leave 205 px of the 757 px page height) and has to
    // be able to put it back (ISC-245). Wide widths keep the 900 px window, so 1440 reads 757 px tall and 1920 reads 1009.
    '  $FB_WRAP "$FB_BIN" --headless=new "--user-data-dir=$FB_PROFILE" "--load-extension=$FB_ROOT/extension" --disable-features=DisableLoadExtensionCommandLineSwitch --no-first-run --no-default-browser-check --window-size=1440,900 --screen-info={1440x4000} about:blank < /dev/null > "$FB_PROFILE/chrome.log" 2>&1 &',
    "  FB_PID=$!",
    '  rm -f "$FB_PIDFILE"; echo "$FB_PID" > "$FB_PIDFILE"',
    "  i=0",
    "  while [ $i -lt 80 ]; do",
    "    if fb_named; then return 0; fi",
    // Only a context that was not there before this browser started is ever named.
    // Exactly one context new since the start is this browser's; two new ones are unclear, and neither is touched.
    '    if fb_r=$(fb_rows); then',
    "      fb_new=$(printf '%s\\n' \"$fb_r\" | awk -v b=\"$before\" 'BEGIN { n = split(b, a, \" \"); for (k = 1; k <= n; k++) seen[a[k]] = 1 } NF && !($1 in seen) { print $1 }')",
    "      fb_n=$(printf '%s\\n' \"$fb_new\" | grep -c .)",
    '      if [ "$fb_n" -gt 1 ]; then fb_say "more than one new Interceptor browser connected at once; none is named"; fleet_browser_stop; return ' + BROWSER_EXIT.unclear + "; fi",
    '      if [ "$fb_n" -eq 1 ]; then interceptor contexts rename "$FB_NAME" --context "$fb_new" > /dev/null 2>&1; fi',
    "    fi",
    "    if fb_named; then return 0; fi",
    '    kill -0 "$FB_PID" 2>/dev/null || { fb_say "the test browser exited: $(tail -1 "$FB_PROFILE/chrome.log" 2>/dev/null)"; FB_PID=""; rm -f "$FB_PIDFILE"; return ' + BROWSER_EXIT.exited + "; }",
    "    sleep 0.5; i=$((i + 1))",
    "  done",
    '  fb_say "the test browser did not connect its extension in 40 s: $(tail -1 "$FB_PROFILE/chrome.log" 2>/dev/null)"',
    "  fleet_browser_stop",
    "  return " + BROWSER_EXIT.noConnect,
    "}",
  ].join("\n");
}

/**
 * POSIX sh for a page check on a machine with no browser of its own: fleet_skiff_ready says whether its browser base is
 * built at the current pin, and fleet_skiff_run clones the base into a skiff, copies the run's tool in, runs the inner
 * script there (which starts the skiff's own browser, runs the tool and stops it), and unpacks what came back into the
 * run folder. The caller names the skiff in FS_NAME first and strikes it with fleet_skiff_strike on every exit.
 */
export function skiffRunSh(): string {
  return [
    LIMA_SH,
    'FS_NAME=""',
    'fleet_skiff_ready() { [ -x "$FS_L" ] && ' + BASE_STOPPED + ' && [ "$(head -1 "' + BASE_MARK + '" 2>/dev/null)" = "' + BROWSER_BASE_PIN + '" ]; }',
    // Struck until it is gone: a clone or start that was still under way when the run ended can land after the first delete.
    'fleet_skiff_strike() { if [ -n "$FS_NAME" ]; then fs_i=0; while [ $fs_i -lt 6 ]; do "$FS_L" delete -f "$FS_NAME" > /dev/null 2>&1; "$FS_L" list -q 2>/dev/null | grep -qx "$FS_NAME" || break; sleep 1; fs_i=$((fs_i + 1)); done; FS_NAME=""; fi; }',
    // The exit file is replaced, never written through.
    'fs_fail() { rm -f "$1/exit"; echo ' + BROWSER_EXIT.noSkiff + ' > "$1/exit"; }',
    // What a skiff sends back is unpacked only when it holds plain files and folders named stdout, exit and out/<file>:
    // no link of either kind, and nothing that could land outside the run folder.
    "fs_safe() {",
    "  tar -tvf \"$1\" 2>/dev/null | awk '{ t = substr($0, 1, 1); if (t != \"-\" && t != \"d\") bad = 1 } END { exit (bad || NR == 0) ? 1 : 0 }' || return 1",
    '  tar -tf "$1" 2>/dev/null | while IFS= read -r fs_n; do case "$fs_n" in stdout | exit | out | out/) ;; out/*/* | out/..) exit 1 ;; out/*) ;; *) exit 1 ;; esac; done',
    "}",
    "fleet_skiff_run() {",
    '  "$FS_L" clone --tty=false ' + BROWSER_BASE + ' "$FS_NAME" < /dev/null > /dev/null 2>&1 && "$FS_L" start --tty=false "$FS_NAME" < /dev/null > /dev/null 2>&1 && "$FS_L" copy "$1/tool.tar" "$FS_NAME:/tmp/vh-tool.tar" < /dev/null > /dev/null 2>&1 || { echo "[fleet-browser] the browser skiff did not start" >&2; fs_fail "$1"; return; }',
    "  printf '%s\\n' \"$2\" | \"$FS_L\" shell \"$FS_NAME\" -- bash -s > \"$1/sk.tar\" && fs_safe \"$1/sk.tar\" && tar -xf \"$1/sk.tar\" -C \"$1\" || { echo \"[fleet-browser] the browser skiff sent back no usable result\" >&2; fs_fail \"$1\"; }",
    "}",
  ].join("\n");
}
