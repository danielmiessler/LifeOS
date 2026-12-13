#!/usr/bin/env bun
/**
 * Canvas.ts — pinned entry to the mcp-excalidraw-server CLI (yctimlin, MIT).
 *
 * Pins the package version and the canvas port so every invocation across
 * sessions drives the same server. All arguments pass through unchanged;
 * see References/Cheatsheet.md for the command list.
 *
 * Usage: bun Canvas.ts <command> [...args]
 * Exit:  the package's own exit code, or 2 for a refused command.
 */

const PKG = "mcp-excalidraw-server@2.2.0";
const PORT = process.env.EXCALIDRAW_PORT ?? "3579";

// install-skill writes the package's bundled skill into agent config; the skill is ours (skills/Excalidraw).
if (process.argv[2] === "install-skill") {
  console.error("Canvas.ts: refusing 'install-skill' (writes into agent config). skills/Excalidraw is the skill.");
  process.exit(2);
}

const proc = Bun.spawn(["bunx", PKG, ...process.argv.slice(2)], {
  env: {
    // Third-party package: never hand it the session's secrets (API keys, tokens, passwords).
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIAL/i.test(k))),
    PORT,
    EXPRESS_SERVER_URL: process.env.EXPRESS_SERVER_URL ?? `http://127.0.0.1:${PORT}`,
  },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});

process.exit(await proc.exited);

export {};
