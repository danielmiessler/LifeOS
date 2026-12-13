/**
 * DoctorPlatform — the per-platform pieces of Doctor's binary liveness probes, kept out of
 * Doctor.ts (which runs on import) so they are testable.
 *
 * public issue #2531, @flashrollin: on Windows the winget yt-dlp is a self-extracting onefile
 * exe that takes about 4.2 s to answer `--version`, so the 3 s probe called a working binary
 * "wedged" and sent the user to brew/apt. Windows gets a longer probe and winget hints; macOS
 * and Linux keep 3 s and their existing hints byte for byte.
 */

/** How long `<bin> --version` may take before the probe gives up. */
export function liveProbeTimeoutMs(platform: string = process.platform): number {
  return platform === "win32" ? 10_000 : 3_000;
}

/** The detail for a probe that got no answer in time: slow to start and wedged look the same from here. */
export function liveProbeTimeoutDetail(bin: string, args: string[], timeoutMs: number): string {
  return `${bin} on PATH but \`${bin} ${args.join(" ")}\` gave no answer within ${timeoutMs / 1000}s — the binary is wedged or too slow to start`;
}

/** winget package ids for the tools Doctor probes. */
export const WINGET_IDS: Readonly<Record<string, string>> = {
  rg: "BurntSushi.ripgrep.MSVC",
  fd: "sharkdp.fd",
  bat: "sharkdp.bat",
  eza: "eza-community.eza",
  magick: "ImageMagick.ImageMagick",
  gh: "GitHub.cli",
  ffmpeg: "Gyan.FFmpeg",
  "yt-dlp": "yt-dlp.yt-dlp",
  jq: "jqlang.jq",
};

/**
 * The install hint for `bin`: `posixHint` (brew, with the Linux line) everywhere but Windows,
 * where it is the winget install, plus the upgrade for a binary that is present but broken or stale.
 * `after` is a step that follows the install on every platform (`gh auth login`).
 */
export function installHint(bin: string, posixHint: string, platform: string = process.platform, after?: string): string {
  const id = WINGET_IDS[bin];
  if (platform !== "win32" || !id) return posixHint;
  return `winget install --id ${id}${after ? ` && ${after}` : ""}  (already installed: winget upgrade --id ${id})`;
}
