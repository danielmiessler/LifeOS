import { join } from "node:path";
import { tmpdir } from "node:os";

// Tests must never read the user's real fleet.json; a test that needs a roster sets FLEET_ROSTER itself.
process.env.FLEET_ROSTER ??= join(tmpdir(), `fleet-test-roster-${process.pid}.json`);
