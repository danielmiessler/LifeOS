/**
 * Component register → `system` RES (git authority, Census ISA ISC-75).
 * One RES per entry in LIFEOS/CENSUS/systems.json; the jobs, owned roots, doc
 * and ratification travel as data. Whether the register is sound is
 * systems.ts's check, which /ic runs; this adapter only reads.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { allLinks, parseRegister, workflowDefs } from "../systems";
import { allStreams } from "../../REPLAY/streams";
import type { Adapter } from "./common";

export const systems: Adapter = {
  name: "systems",
  kinds: ["system"],
  read(ctx, sink) {
    const file = ctx.paths.systemsFile;
    if (!existsSync(file)) return;
    const register = parseRegister(readFileSync(file, "utf8"));
    const streams = Object.entries(allStreams()).map(([name, d]) => ({ name, owner: d.owner }));
    const workflows = workflowDefs(dirname(dirname(dirname(file))));
    for (const s of register.systems) {
      // Declared and derived links, so `Census.ts links system:<key>` lists what a component talks to (ISC-131).
      const links = allLinks(s, streams, workflows);
      sink.res(`systems.json#${s.key}`, {
        kind: "system",
        key: s.key,
        title: s.title,
        state: s.state,
        links: links.length ? links : undefined,
        data: { jobs: s.jobs, roots: s.roots, doc: s.doc, ratified: s.ratified, ...(s.replay ? { replay: s.replay } : {}) },
        // A renamed component keeps its old id as an alias, so rows recorded under it still resolve (ISC-136).
        ...(s.renamedFrom?.length ? { aliases: s.renamedFrom.map((k) => `system:${k}`) } : {}),
      });
    }
  },
};
