#!/usr/bin/env bun
/**
 * @version 1.0.3.8
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * AgentWatchdog.ts — Monitor script for detecting hung background agents
 *
 * Designed to run inside the Monitor tool. Watches tool-activity.jsonl for
 * silence while agents are active per subagent-starts.json.
 *
 * Emits alert lines to stdout (= Monitor notifications) when no tool calls
 * detected for THRESHOLD seconds with active agents.
 *
 * Usage (inside Monitor):
 *   Monitor({
 *     description: "Agent watchdog",
 *     timeout_ms: 1800000,
 *     command: "bun ${LIFEOS_DIR}/Tools/AgentWatchdog.ts"
 *   })
 *
 * Monitor watches end at 30 minutes (10 in `-p`); re-arm on the deadline
 * notice. (public issue #2226, @cristbc)
 */

import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const LIFEOS_DIR = getLifeosDir();
const OBS_DIR = join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY");
const ACTIVITY_FILE = join(OBS_DIR, "tool-activity.jsonl");
const STARTS_FILE = join(OBS_DIR, "subagent-starts.json");

const SILENCE_THRESHOLD_S = 90;
const CHECK_INTERVAL_S = 15;
const ALERT_COOLDOWN_S = 60;

let lastAlertEpoch = 0;

function getActiveAgents(): { count: number; names: string[] } {
  try {
    if (!existsSync(STARTS_FILE)) return { count: 0, names: [] };
    const data = JSON.parse(readFileSync(STARTS_FILE, "utf-8"));
    const entries = Object.entries(data) as [string, { type: string }][];
    return {
      count: entries.length,
      names: entries.map(([id, info]) => `${info.type}(${id.slice(0, 8)})`),
    };
  } catch {
    return { count: 0, names: [] };
  }
}

function getLastActivityEpoch(): number {
  try {
    if (!existsSync(ACTIVITY_FILE)) return 0;
    return Math.floor(statSync(ACTIVITY_FILE).mtimeMs / 1000);
  } catch {
    return 0;
  }
}

function check() {
  const { count, names } = getActiveAgents();
  if (count === 0) return;

  const now = Math.floor(Date.now() / 1000);
  const lastActivity = getLastActivityEpoch();
  const silenceS = now - lastActivity;

  if (silenceS > SILENCE_THRESHOLD_S && now - lastAlertEpoch >= ALERT_COOLDOWN_S) {
    const agentList = names.length > 0 ? names.join(", ") : `${count} agent(s)`;
    console.log(
      `WATCHDOG: No tool activity for ${silenceS}s — ${agentList} may be hung. Check with TaskList or SendMessage.`
    );
    lastAlertEpoch = now;
  }
}

// Run check loop
const interval = setInterval(check, CHECK_INTERVAL_S * 1000);

// Clean shutdown
const cleanup = () => {
  clearInterval(interval);
  process.exit(0);
};
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);
