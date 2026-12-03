/**
 * Security Rings: Telegram handles on ring members.
 * A member may list `tg:<id>` handles next to its People ids; a listed handle counts wherever a phone counts.
 * Every fixture here is made up: no real person, number or id.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allowFromInRing0, conversationRing, loadRings, loadValidRings, normalizeHandle, parseRing, ringHandles, ringOfHandle,
  type Ring,
} from "./policy";
import type { PersonRecord } from "../PEOPLE/types";

/** Put an env var back as it was; assigning undefined would store the string "undefined". */
const restoreEnv = (key: string, prev: string | undefined) => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; };

const TG_OWNER = "tg:100200300";
const TG_FRIEND = "tg:400500600";
const OWNER_PHONE = "+15555550123";
const CLI = join(import.meta.dir, "Rings.ts");
const TEMPLATES = join(import.meta.dir, "templates");

const tail = `answers:\n  can: []\n  never: []\nskills: []\ndata: []\nactions: []\nmodel: {}\ncaps: {}\nlogging: {}\n`;
const ringYaml = (ring: Ring, members: string) => `ring: ${ring}\nname: Ring ${ring}\ndescription: test\nmembers:${members || " []"}\npending: []\n${tail}`;
const member = (name: string, people: string[], telegram?: string) =>
  `\n  - name: ${name}\n    people: ${JSON.stringify(people)}` + (telegram ? `\n    telegram: ${telegram}` : "");

function writeRings(dir: string, m: Partial<Record<Ring, string>>) {
  for (const r of [0, 1, 2, 3] as Ring[]) writeFileSync(join(dir, `ring-${r}.yaml`), ringYaml(r, m[r] ?? ""));
}

const records = [
  { id: "person:owner", name: "Owner", phones: [OWNER_PHONE], emails: ["owner@example.com"] },
  { id: "person:friend", name: "Friend", phones: ["+15555550188"], emails: [] },
  // A phone made of the owner's Telegram digits: a tg handle must never match it.
  { id: "person:stranger", name: "Stranger", phones: ["+100200300"], emails: [] },
] as unknown as PersonRecord[];

let dir = "";
let people = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rings-tg-"));
  people = mkdtempSync(join(tmpdir(), "rings-tg-people-"));
  writeFileSync(join(people, "contacts.jsonl"), records.map(r => JSON.stringify(r)).join("\n") + "\n");
  writeRings(dir, {
    0: member("Owner", ["person:owner"], JSON.stringify([TG_OWNER])),
    1: member("Friend", ["person:friend"], JSON.stringify([TG_FRIEND])),
  });
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); rmSync(people, { recursive: true, force: true }); });

const run = (args: string[], ringsDir = dir) => {
  const p = Bun.spawnSync(["bun", CLI, ...args], { env: { ...process.env, LIFEOS_RINGS_DIR: ringsDir, PEOPLE_DIR: people } });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};

describe("a ring member may list Telegram handles next to its People ids", () => {
  test("the ring file carries them; People ids stay as they are", () => {
    const { rings, errors } = loadRings(dir);
    expect(errors).toEqual([]);
    const owner = rings.find(p => p.ring === 0)!.members[0]!;
    expect(owner.people).toEqual(["person:owner"]);
    expect(owner.telegram).toEqual([TG_OWNER]);
  });

  test("a Telegram handle is not turned into a phone number", () => {
    expect(normalizeHandle(TG_OWNER)).toBe(TG_OWNER);
    expect(normalizeHandle(" TG:100200300 ")).toBe(TG_OWNER);
    expect(normalizeHandle("tg:12a3")).not.toMatch(/^\+/);
  });

  test("a ring file entry written as TG:<id> or tg: <id> is read as tg:<id>", () => {
    const { policy, errors } = parseRing(ringYaml(0, member("Owner", ["person:owner"], JSON.stringify(["TG:100200300", "tg: 400500600"]))), 0);
    expect(errors).toEqual([]);
    expect(policy!.members[0]!.telegram).toEqual([TG_OWNER, TG_FRIEND]);
  });
});

describe("a listed Telegram handle counts wherever a phone counts", () => {
  test("the sender's ring in Relay's record: the owner on Telegram is Ring 0", () => {
    // Relay's ringOfSender is ringOfHandle over the live rings (LIFEOS_RINGS_DIR) and People store.
    const prev = process.env.LIFEOS_RINGS_DIR;
    process.env.LIFEOS_RINGS_DIR = dir;
    try {
      expect(ringOfHandle(TG_OWNER, loadValidRings(), records)).toBe(0);
      expect(ringOfHandle(OWNER_PHONE, loadValidRings(), records)).toBe(0);
      expect(ringOfHandle(TG_FRIEND, loadValidRings(), records)).toBe(1);
    } finally { restoreEnv("LIFEOS_RINGS_DIR", prev); }
  });

  test("an unlisted Telegram handle is Ring 3, even when its digits are someone's phone", () => {
    const rings = loadValidRings(dir);
    expect(ringOfHandle("tg:999", rings, records)).toBe(3);
    expect(ringOfHandle("+100200300", rings, records)).toBe(3);
  });

  test("Rings.ts resolve prints Ring 0 for the owner's Telegram handle", () => {
    const r = run(["resolve", TG_OWNER]);
    expect(r.out.trim()).toBe("Ring 0");
  });

  test("the Ring 0 check in Rings.ts relay: a Telegram allowFrom is all in Ring 0", () => {
    const rings = loadValidRings(dir);
    expect(ringHandles(0, rings, records)).toContain(TG_OWNER);
    expect(allowFromInRing0([TG_OWNER], rings, records)).toBe(true);
    expect(allowFromInRing0([OWNER_PHONE, TG_OWNER], rings, records)).toBe(true);
    expect(allowFromInRing0([TG_FRIEND], rings, records)).toBe(false);
    expect(allowFromInRing0(["tg:999"], rings, records)).toBe(false);
    expect(allowFromInRing0(["owner@example.com"], rings, records)).toBe(false);
  });

  test("send only to Ring 0 or 1: Relay lets a listed Telegram handle through and holds an unknown one", async () => {
    const prevRings = process.env.LIFEOS_RINGS_DIR;
    const prevPeople = process.env.PEOPLE_DIR;
    process.env.LIFEOS_RINGS_DIR = dir;
    process.env.PEOPLE_DIR = people;
    try {
      const { ringTrust } = await import("../RELAY/bridge/send.ts");
      expect((await ringTrust(TG_FRIEND)).trusted).toBe(true);
      expect((await ringTrust(TG_OWNER)).trusted).toBe(true);
      expect((await ringTrust("tg:999")).trusted).toBe(false);
    } finally {
      restoreEnv("LIFEOS_RINGS_DIR", prevRings);
      restoreEnv("PEOPLE_DIR", prevPeople);
    }
  });

  test("a conversation's ring takes a Telegram member into account", () => {
    const load = () => ({ rings: loadValidRings(dir), records });
    expect(conversationRing([TG_OWNER, TG_FRIEND], load)).toBe(1);
    expect(conversationRing([TG_OWNER, "tg:999"], load)).toBe(3);
  });
});

describe("validate", () => {
  test("accepts a well-formed tg:<digits> and prints ok", () => {
    const r = run(["validate"]);
    expect(r.code).toBe(0);
    expect(r.out).toStartWith("ok:");
  });

  test("reports a malformed handle by its member's name, never the handle", () => {
    const bad = mkdtempSync(join(tmpdir(), "rings-tg-bad-"));
    try {
      writeRings(bad, { 0: member("Owner", ["person:owner"], JSON.stringify(["tg:12ab34", "+15555550123"])) });
      const { errors } = loadRings(bad);
      expect(errors.length).toBe(2);
      expect(errors[0]).toContain("Owner lists a Telegram handle that is not tg:<digits>");
      const r = run(["validate"], bad);
      expect(r.code).toBe(1);
      expect(r.out).not.toContain("12ab34");
      expect(r.out).not.toContain("5555550123");
      writeRings(bad, { 0: member("Owner", ["person:owner"], `"${TG_OWNER}"`) });
      expect(loadRings(bad).errors.join("\n")).toContain("telegram must be a list");
    } finally { rmSync(bad, { recursive: true, force: true }); }
  });

  test("reports one handle on two rings, and the rings then fail closed", () => {
    const two = mkdtempSync(join(tmpdir(), "rings-tg-two-"));
    try {
      writeRings(two, {
        0: member("Owner", ["person:owner"], JSON.stringify([TG_OWNER])),
        1: member("Friend", ["person:friend"], JSON.stringify([TG_OWNER])),
      });
      expect(loadRings(two).errors).toEqual(["a Telegram handle of Friend is listed in ring 0 and ring 1"]);
      expect(() => loadValidRings(two)).toThrow();
      const r = run(["validate"], two);
      expect(r.code).toBe(1);
      expect(r.out).not.toContain("100200300");
      expect(run(["resolve", TG_OWNER], two).out).toContain("Ring 3");
    } finally { rmSync(two, { recursive: true, force: true }); }
  });

  test("no Rings output prints a handle", () => {
    for (const args of [["validate"], ["list"], ["list", "--json"], ["resolve", TG_OWNER, "--json"], ["conversation", TG_OWNER, TG_FRIEND]]) {
      const r = run(args);
      expect(r.out).not.toContain("100200300");
      expect(r.out).not.toContain("400500600");
    }
  });
});

test("the Ring 0 template shows the telegram field with a placeholder, commented out so it loads unfilled", () => {
  const text = readFileSync(join(TEMPLATES, "ring-0.yaml"), "utf8");
  expect(text).toContain('# telegram: ["tg:<your numeric Telegram user id>"]');
  expect(parseRing(text, 0).errors).toEqual([]);
  // Uncommented but not filled in, validate says so instead of trusting the placeholder.
  expect(parseRing(text.replace("# telegram:", "telegram:"), 0).errors.join("\n")).toContain("not tg:<digits>");
});
