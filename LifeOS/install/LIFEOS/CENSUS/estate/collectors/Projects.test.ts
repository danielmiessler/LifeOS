/** Only the projects table feeds the estate, never a later section's tables. */
import { expect, test } from "bun:test";
import { mainTableRows } from "./Projects";

const table = "# Projects\n\n## Projects Table\n\n| Project | Path | URL | Deploy |\n|---|---|---|---|\n| **Site** | `~/site` | example.com | x |\n";

test("a later table is ignored, whatever its heading", () => {
  expect(mainTableRows(table + "\n## Open Sessions\n\n| Project | State | Where | Open |\n|---|---|---|---|\n| thing | DONE | `Tool.ts` | none |\n")).toHaveLength(1);
});
test("Routing Aliases still ends the table", () => {
  expect(mainTableRows(table + "\n## Routing Aliases\n\n| a | b |\n|---|---|\n")).toHaveLength(1);
});
test("a file with no table gives no rows", () => expect(mainTableRows("# Projects\n")).toEqual([]));
