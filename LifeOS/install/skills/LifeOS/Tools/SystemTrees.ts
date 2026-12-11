/**
 * System-owned directory mappings shared by update overlay and attestation.
 * Absence from this allowlist is the safety property.
 */
export const SYSTEM_TREE_MAPPINGS: ReadonlyArray<readonly [string, string]> = [
  ["hooks", "hooks"],
  ["skills", "skills"],
  ["agents", "agents"],
  ["commands", "commands"],
  ["LIFEOS/TOOLS", "LIFEOS/TOOLS"],
  ["LIFEOS/DOCUMENTATION", "LIFEOS/DOCUMENTATION"],
  ["LIFEOS/ALGORITHM", "LIFEOS/ALGORITHM"],
  ["LIFEOS/RULES", "LIFEOS/RULES"],
  ["LIFEOS/PULSE", "LIFEOS/PULSE"],
  ["LIFEOS/ROUTER", "LIFEOS/ROUTER"],
  ["LIFEOS/ASSAY", "LIFEOS/ASSAY"],
  ["LIFEOS/ERRATA", "LIFEOS/ERRATA"],
  ["LIFEOS/SOCRATES", "LIFEOS/SOCRATES"],
  ["LIFEOS/VERA", "LIFEOS/VERA"],
  ["LIFEOS/PEOPLE", "LIFEOS/PEOPLE"],
  ["LIFEOS/RELAY", "LIFEOS/RELAY"],
  ["LIFEOS/CODEX", "LIFEOS/CODEX"],
  ["LIFEOS/AS3", "LIFEOS/AS3"],
  ["LIFEOS/MAESTRO", "LIFEOS/MAESTRO"],
  ["LIFEOS/WORKFLOWS", "LIFEOS/WORKFLOWS"],
  ["LIFEOS/DICTATION", "LIFEOS/DICTATION"],
  ["LIFEOS/LOCATION", "LIFEOS/LOCATION"],
  ["LIFEOS/REVIEW", "LIFEOS/REVIEW"],
  ["LIFEOS/SETUP", "LIFEOS/SETUP"],
  ["LIFEOS/EVIDENCE", "LIFEOS/EVIDENCE"],
  ["LIFEOS/IDEALSTATE", "LIFEOS/IDEALSTATE"],
  ["LIFEOS/STATUSLINE", "LIFEOS/STATUSLINE"],
  ["LIFEOS/VIGIL", "LIFEOS/VIGIL"],
  ["LIFEOS/REPLAY", "LIFEOS/REPLAY"],
  ["LIFEOS/CENSUS", "LIFEOS/CENSUS"],
  // 2026-11-02 (RC 8.822.0): shipped but missing here, so an update never laid them down.
  ["LIFEOS/LOOP", "LIFEOS/LOOP"],
  ["LIFEOS/MEMENTO", "LIFEOS/MEMENTO"],
  ["LIFEOS/RINGS", "LIFEOS/RINGS"],
  // A tree kept private is never mapped here: absent from the payload, it would make every update refuse with
  // "payload incomplete" (release gate EM-3). One that no public release ever shipped needs no RETIRED_SYSTEM_TREES line.
  // 2026-11-07 (RC 9.3.199.0): classified public this release.
  ["LIFEOS/AEGIS", "LIFEOS/AEGIS"],
  ["LIFEOS/CASSANDRA", "LIFEOS/CASSANDRA"],
  ["LIFEOS/FLEET", "LIFEOS/FLEET"],
  ["LIFEOS/WORK", "LIFEOS/WORK"],
];

/**
 * Trees the overlay owned in an earlier release and no longer ships. The updater never lays them down, but
 * RETIREMENTS.json may still remove their old files from an existing install, so they stay retirable.
 */
export const RETIRED_SYSTEM_TREES: readonly string[] = [
  "LIFEOS/USER_TEMPLATES", // Pulse Data Plane templates, retired 2026-10-14
  "LIFEOS/PI", // the Pi front door, retired 2026-10-24
  "LIFEOS/HERMES", // the Hermes sidecar, retired 2026-11-01 (Relay is the native agent)
  "LIFEOS/STATVS", // renamed LIFEOS/REPLAY after 8.761.0 shipped it (Release losi-67c32ea, defect B)
  "LIFEOS/CENSVS", // renamed LIFEOS/CENSUS after 8.761.0 shipped it (Release losi-67c32ea, defect B)
];

export const SYSTEM_TREE_PATHS = SYSTEM_TREE_MAPPINGS.map(([source]) => source);
