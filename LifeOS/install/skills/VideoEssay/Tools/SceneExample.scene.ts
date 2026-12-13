/**
 * SceneExample.scene.ts — the worked example every scene author is shown (invented content: a beat about small habits
 * compounding into a system). It is linted like any scene (AuthorScenes.test.ts), so it stays inside the contract.
 *
 * The beat it was written for: onScreenText ["HABIT", "SYSTEM"]; moments "small habits" (a seed lands) and "compound"
 * (rings grow outward, each one wider).
 */
import type { Scene } from "videoessay:scene";

const RINGS = 5;
const RING_GAP = 44;
const RING_STAGGER = 0.32;

const scene: Scene = (kit, env) => {
  const { room, ink } = env;
  // Ink stays above any overlay band (the disclaimer on the first beat) and inside the always-clear room.
  const floor = Math.min(room.y + room.h, ...env.overlays.map((o) => o.rect.y)) - 24;
  const cx = room.x + room.w * 0.36;
  const cy = Math.min(room.y + room.h * 0.45, floor - (RINGS * RING_GAP + 40));

  const root = kit.h("div", { position: "absolute", left: 0, top: 0, width: env.frame.w, height: env.frame.h });
  const art = kit.svg("svg", { width: env.frame.w, height: env.frame.h, viewBox: `0 0 ${env.frame.w} ${env.frame.h}` });
  const rings = Array.from({ length: RINGS }, (_, k) =>
    kit.svg("circle", { cx, cy, r: 0, fill: "none", stroke: k === RINGS - 1 ? ink.ink : ink.secondary, "stroke-width": k === RINGS - 1 ? 5 : 3 }));
  const seed = kit.svg("circle", { cx, cy, r: 0, fill: ink.accent });
  rings.forEach((ring) => art.append(ring));
  art.append(seed);

  const habit = kit.text("kicker", "HABIT", ink.ink, { position: "absolute", left: cx + 40, top: cy - 70 });
  const system = kit.text("kicker", "SYSTEM", ink.ink, { position: "absolute", left: cx + RINGS * RING_GAP + 60, top: cy - 20 });
  root.append(art, habit, system);
  kit.reveal(habit, "HABIT");
  kit.reveal(system, "SYSTEM");

  // One time per moment, on its spoken words; a cue that is not spoken falls back to an even spread.
  const [land, grow] = kit.schedule(env.moments.map((m) => m.cue));
  const grown = grow.t + RINGS * RING_STAGGER + 0.6;

  return {
    root,
    settle: Math.min(grown, env.exitAt),
    update(t) {
      // Every value is set from t alone: painting any t in any order gives the same frame.
      const arrive = kit.progress(t, land.t, kit.MOTION.enterBlock, "enter");
      const breath = 1 + 0.06 * Math.sin(t * 2.1);
      kit.attrs(seed, { r: 16 * arrive * breath });
      rings.forEach((ring, k) => {
        const p = kit.progress(t, grow.t + k * RING_STAGGER, 0.6, "draw");
        kit.attrs(ring, { r: (40 + k * RING_GAP) * p * (1 + 0.01 * Math.sin(t * 1.7 + k)), opacity: p });
      });
      kit.css(habit, kit.enterStyle(t, land.t));
      kit.css(system, kit.enterStyle(t, grow.t + (RINGS - 1) * RING_STAGGER));
    },
  };
};

export default scene;
