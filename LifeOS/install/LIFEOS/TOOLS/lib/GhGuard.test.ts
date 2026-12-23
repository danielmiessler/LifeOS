import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GH_PAUSED, ghRun, resetFrom } from "./GhGuard";

// A stand-in gh (POSIX shell) that counts its calls; `$n` is the call number inside `script`.
function fakeGh(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "ghguard-")), bin = join(dir, "gh"), count = join(dir, "count");
  writeFileSync(bin, `#!/bin/sh\nn=$(cat "${count}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${count}"\n${script}\n`);
  chmodSync(bin, 0o755);
  return { bin, pauseFile: join(dir, "pause.json"), calls: () => Number(existsSync(count) ? readFileSync(count, "utf8") : 0) };
}
const sleep = async () => {};
const posix = test.skipIf(process.platform === "win32");

posix("a rate limit starts the shared pause and the next call never starts gh", async () => {
  const g = fakeGh(`echo "GraphQL: API rate limit exceeded for user ID 1." >&2; exit 1`);
  const first = await ghRun(["api", "x"], { bin: g.bin, pauseFile: g.pauseFile, sleep });
  expect(first.code).toBe(1);
  const second = await ghRun(["api", "x"], { bin: g.bin, pauseFile: g.pauseFile, sleep });
  expect(second.code).toBe(GH_PAUSED);
  expect(second.paused).toBe(true);
  expect(g.calls()).toBe(1);
});

posix("an expired pause lets gh run again", async () => {
  const g = fakeGh(`echo ok`);
  writeFileSync(g.pauseFile, JSON.stringify({ until: Date.now() - 1000 }));
  const r = await ghRun(["api", "x"], { bin: g.bin, pauseFile: g.pauseFile, sleep });
  expect(r.code).toBe(0);
  expect(g.calls()).toBe(1);
});

posix("a 502 is retried twice, then succeeds", async () => {
  const g = fakeGh(`if [ "$n" -lt 3 ]; then echo "HTTP 502: Bad Gateway" >&2; exit 1; fi; echo ok`);
  const r = await ghRun(["api", "x"], { bin: g.bin, pauseFile: g.pauseFile, sleep });
  expect(r.code).toBe(0);
  expect(r.out.trim()).toBe("ok");
  expect(g.calls()).toBe(3);
});

posix("a 502 on every try gives up after two retries", async () => {
  const g = fakeGh(`echo "HTTP 502: Bad Gateway" >&2; exit 1`);
  const r = await ghRun(["api", "x"], { bin: g.bin, pauseFile: g.pauseFile, sleep });
  expect(r.code).toBe(1);
  expect(g.calls()).toBe(3);
});

posix("a plain failure is not retried and starts no pause", async () => {
  const g = fakeGh(`echo "Could not resolve to a Repository" >&2; exit 1`);
  await ghRun(["x"], { bin: g.bin, pauseFile: g.pauseFile, sleep });
  expect(g.calls()).toBe(1);
  expect(existsSync(g.pauseFile)).toBe(false);
});

test("the reset time comes from the error text and is capped at one hour", () => {
  const now = 1_800_000_000_000;
  expect(resetFrom("rate limit exceeded, resets at 1800000600", now)).toBe(1_800_000_600_000);
  expect(resetFrom("rate limit exceeded, reset 1900000000", now)).toBe(now + 3_600_000);
  expect(resetFrom("API rate limit exceeded", now)).toBe(now + 15 * 60_000);
});
