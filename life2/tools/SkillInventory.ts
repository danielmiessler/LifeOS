#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadProfile } from "../lib/profile";

export interface SkillRow {
  skill: string;
  description: string;
  has_tools: boolean;
  proposed: "keep" | "disable";
  reason: string;
}

const MAX_DESC = 160;

function frontmatterDescription(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") return "";
  for (let i = 1; i < lines.length && lines[i] !== "---"; i++) {
    const m = /^description:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let v = m[1].trim();
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0])) v = v.slice(1, -1);
    return [...v].slice(0, MAX_DESC).join("");
  }
  return "";
}

export function inventory(skillsDir: string, disable: Record<string, string>): SkillRow[] {
  const rows: SkillRow[] = [];
  for (const name of readdirSync(skillsDir).sort()) {
    const dir = join(skillsDir, name);
    const md = join(dir, "SKILL.md");
    if (!statSync(dir).isDirectory() || !existsSync(md)) continue;
    const tools = join(dir, "Tools");
    const has_tools = existsSync(tools) && statSync(tools).isDirectory() && readdirSync(tools).length > 0;
    const off = Object.prototype.hasOwnProperty.call(disable, name);
    rows.push({
      skill: name,
      description: frontmatterDescription(readFileSync(md, "utf8")),
      has_tools,
      proposed: off ? "disable" : "keep",
      reason: off ? disable[name] : "",
    });
  }
  return rows;
}

const q = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function toCsv(rows: SkillRow[]): string {
  const out = ["skill,description,has_tools,proposed,reason"];
  for (const r of rows) out.push([r.skill, r.description, String(r.has_tools), r.proposed, r.reason].map(q).join(","));
  return out.join("\n") + "\n";
}

if (import.meta.main) {
  const a = process.argv.slice(2);
  const get = (f: string) => (a.indexOf(f) >= 0 ? a[a.indexOf(f) + 1] : undefined);
  const skills = get("--skills");
  if (!skills) {
    console.error("usage: SkillInventory.ts --skills <dir> [--profile <profile.json>]");
    process.exit(2);
  }
  let disable: Record<string, string> = {};
  const pf = get("--profile");
  if (pf) {
    const names = readdirSync(skills).filter((n) => existsSync(join(skills, n, "SKILL.md")));
    disable = loadProfile(pf, names).skills.disable;
  }
  process.stdout.write(toCsv(inventory(skills, disable)));
}
