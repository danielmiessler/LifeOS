/**
 * Builds the saved copy the Apps pages read (Pulse ISA F52, ISC-967): every app's card
 * and its sized icon, into the apps cache folder. The projects module runs this as a
 * background process, so no request ever waits on repo work. It also learns each
 * TestFlight app's App Store Connect record id once, for its TestFlight link (ISC-1104).
 *
 *   bun modules/apple-apps-build.ts      # prints one JSON line: { count, testflight, ms }
 */
import "../../TOOLS/LoadSecrets.ts";
import { existsSync, readFileSync } from "node:fs";
import { PROJECTS_PATH, appsFrom, parseProjects } from "./projects";
import { saveCopy, storeIdsFor } from "./apple-apps";
import { appRecord } from "../../TOOLS/lib/AppStoreConnect.ts";

const t0 = Date.now();
const md = existsSync(PROJECTS_PATH) ? readFileSync(PROJECTS_PATH, "utf8") : "";
const apps = md ? appsFrom(parseProjects(md)) : [];
const bundles = apps.flatMap((p) => (p.app?.ships === "testflight" && p.app.bundle ? [p.app.bundle] : []));
const ids = await storeIdsFor(bundles, async (b) => (await appRecord(b))?.id ?? null);
const saved = saveCopy(apps, PROJECTS_PATH, undefined, ids);
console.log(JSON.stringify({ count: saved.cards.length, testflight: saved.cards.filter((c) => c.testflight).length, ms: Date.now() - t0 }));
