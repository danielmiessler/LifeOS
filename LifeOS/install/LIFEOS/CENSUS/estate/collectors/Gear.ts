/**
 * Gear collector — physical estate from GEAR.md (## section = category, table rows with a bold first cell = items).
 *
 * Only device tables count: a table whose second header column names a model, device, product, details or spec.
 * Fact tables such as "| Item | Value | Source |" are excluded so their rows do not enter the device inventory.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssetObs, CollectResult, Collector } from "../Store";
import { uniKey } from "../../../TOOLS/lib/UnicodeKey"; // public discussion #3107
import { getClaudeDir } from "../../../TOOLS/Paths";

const GEAR_PATH = join(getClaudeDir(), "LIFEOS/USER/GEAR.md");

export const gear: Collector = {
  name: "gear",
  async collect(): Promise<CollectResult> {
  // Absent source ⇒ degrade, never throw (ratchet gate 3). `atlas sync` runs
  // every collector and turns the failure count into its exit code, so throwing
  // because this machine simply lacks the source makes sync exit non-zero forever
  // on most public installs. A source that EXISTS but is malformed still throws.
    if (!existsSync(GEAR_PATH)) return { complete: false, assets: [], edges: [] };
    return { complete: true, assets: parseGear(readFileSync(GEAR_PATH, "utf8")), edges: [] };
  },
};

const DEVICE_COLUMN = /model|device|product|detail|spec/i;
const SEPARATOR = /^\|\s*:?-{3,}/;
/** A GEAR row saying the item is owned but not in service yet ("Not yet set up or on the network"). */
export const NOT_IN_SERVICE = /\bnot (?:yet )?(?:set up|installed|deployed|in (?:use|service))\b/i;

/** Device rows from GEAR.md markdown. Pure, so the table rule is testable without the live file. */
export function parseGear(md: string): AssetObs[] {
  const assets: AssetObs[] = [];
  let category = "uncategorized";
  let deviceTable = false;
  const lines = md.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const h = line.match(/^##\s+(.+)/);
    if (h) {
      category = h[1].replace(/[^\w\s/&-]/gu, "").trim();
      deviceTable = false;
      continue;
    }
    if (!line.startsWith("|")) { deviceTable = false; continue; }
    // A header row is the one directly above the separator; its second column decides what the table holds.
    if (SEPARATOR.test(lines[i + 1] ?? "")) {
      deviceTable = DEVICE_COLUMN.test(line.split("|")[2] ?? "");
      continue;
    }
    if (!deviceTable) continue;
    // Items are table rows: | **Item** | Model / Details | Use |. The first cell may carry a gloss after the bold
    // name ("| **Workbench** (spare Linux build box) |"); the bold part is the item, and the row is still a device.
    const row = line.match(/^\|\s*\*\*([^*]+)\*\*[^|]*\|([^|]+)\|/);
    if (row) {
      const item = row[1]!.trim();
      // Markdown emphasis is presentation, not part of a product's name; stripping it leaves the key unchanged.
      const model = row[2]!.replace(/\*\*|`/g, "").trim();
      if (!item || !model || /^-+$/.test(model)) continue;
      assets.push({
        kind: "device",
        key: `gear:${uniKey(`${item} ${model}`, { max: 80, fallback: "-" })}`,
        name: model,
        // Owned but not yet in service (still boxed, off the network): kept as a RES, marked so the Achilles stack
        // manifest leaves it out until it is set up.
        attrs: NOT_IN_SERVICE.test(line) ? { category, role: item, in_service: false } : { category, role: item },
      });
    }
  }
  return assets;
}
