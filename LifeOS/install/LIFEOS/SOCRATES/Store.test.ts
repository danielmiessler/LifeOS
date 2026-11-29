// The latest-answer fold after instance-gone resolution: what a complete run prunes and what it keeps.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./Store";

const cf = { touched: [], untouched: [] };
const ans = (verdict: "pass" | "fail" | "unknown", instance_key?: string) =>
  ({ question_id: "SOC-9001", ...(instance_key ? { instance_key } : {}), verdict, computed_from: cf, closer_version: "t" });
function fresh(): Store {
  const d = mkdtempSync(join(tmpdir(), "socrates-store-"));
  return new Store(d, { findingsPath: join(d, "findings.jsonl") });
}
const latest = (s: Store) => s.latestAnswers().map((a) => `${a.instance_key || "(bare)"}=${a.verdict}`);
/** The fold a rebuild from the truth logs lands on must equal the fold the runs left. */
function sameAfterRebuild(s: Store): void {
  const before = { latest: latest(s), open: s.openFindings().length };
  s.rebuild();
  expect({ latest: latest(s), open: s.openFindings().length }).toEqual(before);
}

describe("Store latest-answer fold", () => {
  test("a complete instanced run drops the bare unknown and the gone instance", () => {
    const s = fresh();
    s.applyRun("t", { complete: false, answers: [ans("unknown")] });
    s.applyRun("t", { complete: true, answers: [ans("pass", "A"), ans("fail", "gone")] });
    s.applyRun("t", { complete: true, answers: [ans("pass", "A")] });
    expect(latest(s)).toEqual(["A=pass"]);
    expect(s.openFindings()).toHaveLength(0);
    sameAfterRebuild(s);
  });

  test("an incomplete run never prunes", () => {
    const s = fresh();
    s.applyRun("t", { complete: true, answers: [ans("pass", "A"), ans("pass", "B")] });
    s.applyRun("t", { complete: false, answers: [ans("unknown", "A")] });
    expect(latest(s)).toEqual(["A=unknown", "B=pass"]);
    sameAfterRebuild(s);
  });

  test("a run that answers the question as a whole and per instance keeps both", () => {
    const s = fresh();
    s.applyRun("t", { complete: true, answers: [ans("fail"), ans("pass", "A")] });
    expect(latest(s)).toEqual(["(bare)=fail", "A=pass"]);
    expect(s.openFindings()).toHaveLength(1);
    sameAfterRebuild(s);
  });

  test("an earlier bare fail stays while its finding is open", () => {
    const s = fresh();
    s.applyRun("t", { complete: true, answers: [ans("fail")] });
    s.applyRun("t", { complete: true, answers: [ans("pass", "A")] });
    expect(latest(s)).toEqual(["(bare)=fail", "A=pass"]);
    expect(s.openFindings()).toHaveLength(1);
    sameAfterRebuild(s);
  });
});
