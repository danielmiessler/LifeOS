// Shared invented fixtures for the concept-run tests (Storyboard, AuthorScenes, Meaning): a six-paragraph post about an
// orchard, read at two words a second, its MeaningMap, and a storyboard that tiles it.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeaningMap } from "../../../../LIFEOS/TOOLS/VideoMeaning/schema.ts";
import { alignWords } from "../Align.ts";
import type { Post, RunMeta } from "../Lib.ts";
import type { Storyboard } from "../PlanBeats.ts";

export const post: Post = {
  title: "Synthetic orchard", slug: "orchard", url: "https://example.invalid/orchard", links: [],
  paragraphs: [
    "Every orchard begins with a single seed in cold ground.",
    "Roots spread slowly while nothing seems to happen above. Then the first green shoot breaks the soil.",
    "Branches multiply each spring and the shade grows wider every year.",
    "Fruit arrives long after the planting has been forgotten by everyone.",
    "Patience is the quiet engine behind every harvest worth having.",
    "Wait for the fruit.",
  ].map((text, i) => ({ id: `p${i + 1}`, text })),
};
const spoken = post.paragraphs.flatMap((p) => p.text.split(" ")).map((w, i) => ({ w, s: 0.2 + i * 0.5, e: 0.6 + i * 0.5 }));
export const aligned = alignWords(post, spoken, spoken.at(-1)!.e + 0.5);
export const meta: RunMeta = { slug: "orchard", title: post.title, mode: "voice", narrator: "clone", picture: "concept", createdAt: "2020-01-01" };
export const map: MeaningMap = {
  version: 1,
  source: { kind: "post", path: "/fixture/post.json", title: post.title, url: post.url, paragraphIds: post.paragraphs.map((p) => p.id) },
  thesis: "Growth that matters arrives long after the work that caused it.",
  claims: [
    { id: "c1", statement: "Early growth is invisible.", support: [], madeIn: ["u1"] },
    { id: "c2", statement: "Results outlive the memory of the effort.", support: [], madeIn: ["u3"] },
  ],
  units: [
    { id: "u1", anchor: { paragraphs: ["p1", "p2"] }, role: "setup", serves: null, takeaway: "It starts unseen." },
    { id: "u2", anchor: { paragraphs: ["p3"] }, role: "evidence", serves: "c1", takeaway: "It compounds." },
    { id: "u3", anchor: { paragraphs: ["p4", "p5", "p6"] }, role: "payoff", serves: "c2", takeaway: "Wait for it." },
  ],
  arc: [{ unit: "u1", feeling: "calm", intensity: 2 }],
  terms: [],
  speakers: [],
};

export const board = (): Storyboard => ({
  version: 1, slug: "orchard",
  thesis: "Growth that matters arrives long after the work that caused it.",
  motif: "one seed line that becomes a tree",
  beats: [
    { id: "b01", cover: ["p1", "p2.s1"], carries: ["c1", "u1"], concept: "A seed sits in dark soil while roots spread unseen below a flat line.", metaphor: "roots under a flat horizon",
      moments: [{ cue: "single seed", show: "a seed drops below the horizon line" }, { cue: "roots spread", show: "roots branch downward" }], onScreenText: ["SEED", "ROOTS"] },
    { id: "b02", cover: ["p2.s2", "p3"], chapter: "", carries: ["u2"], concept: "A shoot breaks the line and branches multiply, each spring wider.", metaphor: "a branching crown",
      moments: [{ cue: "green shoot", show: "a shoot pierces the line" }, { cue: "branches multiply", show: "the crown doubles twice" }], onScreenText: ["SPRING"],
      continuity: { from: "b01", carry: "the horizon line" } },
    { id: "b03", cover: ["p4", "p5"], carries: ["c2", "u3"], concept: "Fruit appears on the crown while the planter's footprints fade.", metaphor: "fruit over fading footprints",
      moments: [{ cue: "fruit arrives", show: "fruit swells on the branches" }, { cue: "harvest", show: "a basket fills" }], onScreenText: ["HARVEST"] },
    { id: "b04", cover: ["p6"], carries: ["u3"], concept: "The basket waits under the tree.", metaphor: "a waiting basket",
      moments: [{ cue: "wait", show: "the basket settles" }, { cue: "fruit", show: "one fruit drops in" }], onScreenText: [] },
  ],
});

/** A run directory holding the fixture's post, words, map and run.json. */
export function conceptRun(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const d of ["Source", "Narration", "Meaning"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify(meta));
  writeFileSync(join(dir, "Source", "post.json"), JSON.stringify(post));
  writeFileSync(join(dir, "Narration", "words.json"), JSON.stringify(aligned));
  writeFileSync(join(dir, "Meaning", "MeaningMap.json"), JSON.stringify(map));
  return dir;
}
