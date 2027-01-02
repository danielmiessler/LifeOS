import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { faceBox } from "./FaceBox.ts";
import { yuNetFaces } from "./FaceBoxYuNet.ts";
import { openAiVision } from "../../skills/Assay/Tools/OpenAIVision.ts";

// Francis Galton by Alphonse Bertillon, 1893 (public domain): one side-on face on the left, one facing on the right.
const GALTON = join(import.meta.dir, "fixtures", "galton-1893.jpg");
const dir = mkdtempSync(join(tmpdir(), "facebox-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const make = (name: string, ...args: string[]) => { const out = join(dir, name); execFileSync("ffmpeg", ["-v", "error", "-y", ...args, "-frames:v", "1", out]); return out; };
const pattern = make("pattern.png", "-f", "lavfi", "-i", "testsrc2=size=1600x1000");
const consent = join(dir, "vision-judge.json");
writeFileSync(consent, JSON.stringify({ version: 1, suites: {}, allow_private_images: true }));
const judge = (file: string) => { let sent = 0; const run = (async () => { sent++; return { ok: true, output: "seen" }; }) as never; return openAiVision(file, "p", false, { run, configPath: consent }).then((r) => ({ text: r.text, sent }), (e) => ({ error: String(e), sent })); };

test("finds the side-on and the facing face, in the right places", async () => {
  const { faces } = await yuNetFaces(GALTON);
  expect(faces.length).toBe(2);
  const [left, right] = faces.sort((a, b) => a.cx - b.cx);
  expect(left.cx).toBeGreaterThan(0.25); expect(left.cx).toBeLessThan(0.4);
  expect(right.cx).toBeGreaterThan(0.62); expect(right.cx).toBeLessThan(0.78);
  for (const f of faces) { expect(f.eyeY).toBeGreaterThan(f.y); expect(f.eyeY).toBeLessThan(f.y + f.h); }
}, 30_000);

test("finds faces in a photo stored on its side, and a small face in a large page", async () => {
  expect((await yuNetFaces(make("turned.png", "-i", GALTON, "-vf", "transpose=1"))).faces.length).toBeGreaterThan(0);
  const page = make("page.png", "-i", pattern, "-i", GALTON, "-filter_complex", "[1]scale=320:-2[g];[0][g]overlay=1200:600");
  const { faces } = await yuNetFaces(page);
  expect(faces.some((f) => f.cx > 0.75 && f.cy > 0.6)).toBe(true);
}, 30_000);

test("says none for a picture with no face, and null for a file it cannot inspect", () => {
  expect(faceBox(pattern)?.faces).toEqual([]);
  const broken = join(dir, "broken.png"); writeFileSync(broken, "not an image");
  expect(faceBox(broken)).toBeNull();
  expect(faceBox(join(dir, "missing.png"))).toBeNull();
}, 30_000);

test("the identity guard sends a faceless image and holds a face or an unreadable file", async () => {
  expect(await judge(pattern)).toEqual({ text: "seen", sent: 1 });
  const broken = join(dir, "broken2.png"); writeFileSync(broken, "not an image");
  for (const held of [GALTON, broken]) { const r = await judge(held); expect(r.sent).toBe(0); expect("error" in r && r.error).toContain("identity guard"); }
}, 30_000);
