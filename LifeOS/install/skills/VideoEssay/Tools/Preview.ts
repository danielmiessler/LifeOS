#!/usr/bin/env bun
/**
 * Preview.ts — see a run's composition without rendering it: stills at chosen times, and the motion read of any span,
 * straight from the composed page the render would be made from (the design audit's copy, staged and opened in the
 * audit browser). A full render takes about half an hour; this answers "what does 565 s look like" and "does this beat
 * still hold" in a minute, so a visual fix is measured before a render is spent on it.
 *
 *   bun Preview.ts --run <slug|dir> --at 565,570.5 [--out <dir>]
 *       writes <out>/<t>.png (1920x1080 frames of the page at those seconds; default out: <run>/Out/preview)
 *   bun Preview.ts --run <slug|dir> --motion [--beats a,b] [--from <s> --to <s>]
 *       samples the page at the video eval set's 4 fps and 480x270, runs Assay's own motion analysis
 *       (VideoEvalChecks.motionAnalysis), and prints the moving share per beat, every still over 4 s and every gap
 *       between picture changes over 8 s (changeTimes, the visual-cadence read)
 *
 * The badge and furniture are on the page as in the render. Frames come from the live DOM, so they match the render's
 * layout and motion; the render's encode (chroma, compression) is not reproduced. Exit 0 on success, 2 on usage.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuditBrowser, composeForAudit, copyRunForAudit, removeOwned } from "./DesignAudit.ts";
import { tmpdir } from "node:os";
import { argValue, hasFlag, readJson, resolveRunDir, runPaths, type Script, type Timeline } from "./Lib.ts";
import { changeTimes, motionAnalysis, MOTION } from "../../Assay/Tools/VideoEvalChecks.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";

const W = 1920, H = 1080;
/**
 * The preview reads the live page, the render an encode of it, and the two disagree by up to about a second at the
 * edges (measured 2026-11-04: a 4.75 s still and a 9.75 s gap in the render read under the bars here). So the preview
 * flags with this margin: a still past 3.25 s, a picture gap past 7 s.
 */
export const NEAR = { still: MOTION.stillMaxSec - 0.75, cadence: MOTION.cadenceMaxSec - 1 } as const;

/** Area-average an RGBA bitmap to an 8-bit gray w×h frame (Rec. 601 luma), as ffmpeg's area scaler does. */
export function grayDown(bm: { width: number; height: number; data: Uint8Array }, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h), kx = bm.width / w, ky = bm.height / h;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let yy = Math.floor(y * ky); yy < Math.floor((y + 1) * ky); yy++) for (let xx = Math.floor(x * kx); xx < Math.floor((x + 1) * kx); xx++) {
      const i = (yy * bm.width + xx) * 4;
      s += 0.299 * bm.data[i] + 0.587 * bm.data[i + 1] + 0.114 * bm.data[i + 2]; n++;
    }
    out[y * w + x] = Math.round(s / Math.max(1, n));
  }
  return out;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const run = argValue(argv, "--run");
  const atArg = argValue(argv, "--at");
  if (!run || (!atArg && !hasFlag(argv, "--motion"))) {
    console.error("usage: Preview.ts --run <slug|dir> (--at <s,s,…> [--out <dir>] | --motion [--beats a,b] [--from <s> --to <s>])");
    return 2;
  }
  const dir = resolveRunDir(run);
  const script = readJson<Script>(runPaths(dir).script);
  const tl = readJson<Timeline>(runPaths(dir).timeline);
  const tmp = copyRunForAudit(dir, script);
  const composed = await composeForAudit(tmp);
  const browser = await AuditBrowser.launch();
  try {
    const page = await browser.open(composed.entry);
    const shot = async (t: number) => {
      await page.eval(`(window.__essayTimeline.seek(${t}, false), 0)`);
      return page.screenshot({ x0: 0, y0: 0, x1: W, y1: H });
    };
    if (atArg) {
      const out = argValue(argv, "--out") ?? join(dir, "Out", "preview");
      mkdirSync(out, { recursive: true });
      for (const t of atArg.split(",").map(Number)) {
        invariant(Number.isFinite(t) && t >= 0 && t <= tl.total, `--at ${t} is outside the run (0–${tl.total} s)`);
        await shot(t);
        const res = await page.cdpPng();
        const f = join(out, `${t.toFixed(2)}.png`);
        writeFileSync(f, res);
        console.log(f);
      }
      return 0;
    }
    const pick = (argValue(argv, "--beats") ?? "").split(",").filter(Boolean);
    const spans = pick.length
      ? tl.beats.filter((b) => pick.includes(b.id)).map((b) => [b.start, b.end] as const)
      : [[Number(argValue(argv, "--from") ?? 0), Number(argValue(argv, "--to") ?? tl.total)] as const];
    invariant(spans.length > 0, "no beat matches --beats");
    for (const [a, b] of spans) {
      const n = Math.max(2, Math.floor((b - a) * MOTION.fps));
      const stack = new Uint8Array(n * MOTION.w * MOTION.h);
      for (let i = 0; i < n; i++) stack.set(grayDown(await shot(a + i / MOTION.fps), MOTION.w, MOTION.h), i * MOTION.w * MOTION.h);
      const m = motionAnalysis(stack, MOTION.w, MOTION.h, Math.round(MOTION.w * MOTION.badgeCut));
      const t0 = (i: number) => a + i / MOTION.fps;
      for (const beat of tl.beats.filter((x) => x.end > a && x.start < b)) {
        const ps = m.pairs.filter((_, i) => t0(i) >= beat.start && t0(i) < beat.end);
        const moving = ps.filter((p) => p.kind === "content").length;
        const type = script.beats.find((x) => x.id === beat.id)?.visual.type ?? "?";
        console.log(`${beat.id.padEnd(18)} ${type.padEnd(10)} ${(beat.end - beat.start).toFixed(1).padStart(5)}s  moving ${Math.round((moving / Math.max(1, ps.length)) * 100)}%`);
      }
      let runAt = -1;
      m.pairs.forEach((p, i) => {
        const still = p.kind !== "content";
        if (still && runAt < 0) runAt = i;
        if ((!still || i === m.pairs.length - 1) && runAt >= 0) { const len = (i - runAt) / MOTION.fps; if (len > NEAR.still) console.log(`  still ${t0(runAt).toFixed(2)}–${t0(i).toFixed(2)} s (${len.toFixed(2)} s)`); runAt = -1; }
      });
      // Picture changes (the eval's visual-cadence): every gap between change points over the 8 s bar.
      const ch = [a, ...changeTimes(stack, MOTION.w, MOTION.h, MOTION.fps, Math.round(MOTION.w * MOTION.badgeCut)).map((s) => a + s), b];
      for (let i = 1; i < ch.length; i++) if (ch[i] - ch[i - 1] > NEAR.cadence) console.log(`  no picture change ${ch[i - 1].toFixed(2)}–${ch[i].toFixed(2)} s (${(ch[i] - ch[i - 1]).toFixed(2)} s)`);
      console.log(`  ${(a).toFixed(1)}–${(b).toFixed(1)} s: moving ${Math.round((m.pairs.filter((p) => p.kind === "content").length / m.pairs.length) * 100)}%`);
    }
    return 0;
  } finally {
    await browser.close();
    composed.cleanup();
    removeOwned(tmp, tmpdir(), tmp.slice(tmp.lastIndexOf("ve-audit-run-")));
  }
}

if (import.meta.main) process.exit(await main());
