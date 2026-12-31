// Codex step posts reach Pulse without a desktop banner; every other post still shows one.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const banners: string[] = [];
const real = await import("child_process");
// The mock outlives this file in a shared `bun test` run, so every other command goes to the real spawn.
const realSpawn = real.spawn;
mock.module("child_process", () => ({
  ...real,
  spawn: (...args: Parameters<typeof realSpawn>) => {
    const [cmd, argv] = args as unknown as [string, string[]];
    if (cmd !== "/usr/bin/osascript") return realSpawn(...args);
    banners.push(argv[1]!);
    const proc = new EventEmitter();
    queueMicrotask(() => proc.emit("exit", 0));
    return proc;
  },
}));

// An empty config folder: this machine's mute and banner settings must not decide the result.
const configDir = mkdtempSync(join(tmpdir(), "voice-banner-")), before = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = configDir;
afterAll(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
  rmSync(configDir, { recursive: true, force: true });
});

const { handleVoiceRequest } = await import("./voice");
const { progressBody } = await import("../../TOOLS/CodexProgress");

beforeEach(() => { banners.length = 0; });

async function post(body: Record<string, unknown>): Promise<number> {
  const res = await handleVoiceRequest(new Request("http://127.0.0.1/notify", { method: "POST", body: JSON.stringify(body) }));
  return res!.status;
}

test.skipIf(process.platform !== "darwin")("a codex step post is accepted and shows no banner", async () => {
  expect(await post(progressBody({ message: "[tool_call] ls", itemType: "tool_call" }, "Astra", "s"))).toBe(200);
  expect(banners).toEqual([]);
});

test.skipIf(process.platform !== "darwin")("a post that does not ask otherwise still shows one", async () => {
  await post({ message: "Astra: codex complete", voice_enabled: false });
  // Only the literal boolean false turns a banner off.
  await post({ message: "x", voice_enabled: false, desktop_banner: "false" });
  expect(banners.length).toBe(2);
});
