// Where intent suites live. Its own module so a reader that needs only the path (LIFEOS/ASSAY/Overview.ts, which the
// Workflows cloud bundle reaches through Assay.ts → Report.ts) never pulls in IntentSuite.ts and, through it, Proof.ts
// and ISAGate.ts, whose top-level awaits Bun refuses to bundle.
import { join } from "node:path";
import { getLifeosDir } from "../../../LIFEOS/TOOLS/Paths.ts";

export const suiteDir = (d: { suiteDir?: string } = {}): string =>
  d.suiteDir ?? process.env.LIFEOS_INTENT_SUITES ?? join(getLifeosDir(), "USER", "ASSAY", "intent-suites");
