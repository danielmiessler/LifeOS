// Tests for the crontab source of the Workflows inventory.
// On Linux a lot of scheduled work is plain cron; the inventory only read launchd, Pulse, Worker triggers and typed workflows.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { collectCrontab, crontabText, parseJob } from "./crontab.ts";

let dir: string;
let script: string; // a script that exists
let missing: string; // a path that does not
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "crontab-source-"));
  script = join(dir, "backup.sh");
  writeFileSync(script, "#!/bin/sh\n");
  missing = join(dir, "gone.sh");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (text: string) => {
  const errors: string[] = [];
  const records = collectCrontab(text, (source, message) => errors.push(`${source}: ${message}`));
  return { records, errors };
};

describe("collectCrontab", () => {
  test("a missing or empty crontab gives no records and no errors", () => {
    expect(run("")).toEqual({ records: [], errors: [] });
    expect(run("\n  \n")).toEqual({ records: [], errors: [] });
  });

  test("comments and environment assignments are skipped", () => {
    const { records, errors } = run(`# m h dom mon dow command\nMAILTO=ops@example.com\nPATH=/usr/bin:/bin\nSHELL = /bin/bash\n0 3 * * * ${script}\n`);
    expect(records).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("a five-field line becomes a project-cron schedule named for its script", () => {
    const [r] = run(`30 6 * * * ${script}\n`).records;
    expect(r.runtime).toBe("project-cron");
    expect(r.group).toBe("crontab");
    expect(r.id).toBe("project-cron:crontab:backup.sh@30_6_*_*_*");
    expect(r.title).toBe("backup.sh · daily 06:30");
    expect(r.trigger).toEqual({ kind: "schedule", expr: "30 6 * * *", display: "daily 06:30", periodMinutes: 1440 });
    expect(r.definedIn).toBe("crontab -l");
    expect(r.installed).toBe("deployed");
  });

  test("@nicknames map to their five-field schedule", () => {
    const { records } = run(`@daily ${script}\n@hourly ${script}\n@weekly ${script}\n`);
    expect(records.map(r => r.trigger.expr)).toEqual(["0 0 * * *", "0 * * * *", "0 0 * * 0"]);
    expect(records[0].trigger.periodMinutes).toBe(1440);
    expect(records[1].trigger.periodMinutes).toBe(60);
  });

  test("@reboot is listed as on-boot, with no period", () => {
    const [r] = run(`@reboot ${script}\n`).records;
    expect(r.trigger).toEqual({ kind: "schedule", expr: "@reboot", display: "at boot", periodMinutes: null });
    expect(r.title).toBe("backup.sh · at boot");
  });

  test("an unknown nickname and a short line are reported without echoing the line", () => {
    const { records, errors } = run(`@sometimes ${script} --token=hunter2\n0 3 *\n`);
    expect(records).toEqual([]);
    expect(errors).toEqual(["crontab: unknown schedule @sometimes", "crontab: unparsed line"]);
  });

  test("a script that does not exist is marked absent; one that does is not", () => {
    const { records } = run(`0 1 * * * ${script}\n0 2 * * * ${missing}\n`);
    expect(records.find(r => r.name.startsWith("crontab:backup.sh"))!.installed).toBe("deployed");
    expect(records.find(r => r.name.startsWith("crontab:gone.sh"))!.installed).toBe("absent");
  });

  test("two identical lines stay two records", () => {
    const { records } = run(`0 3 * * * ${script}\n0 3 * * * ${script}\n`);
    expect(new Set(records.map(r => r.id)).size).toBe(2);
  });

  test("a line with no script path is named for its program and is never marked absent", () => {
    const [r] = run("*/10 * * * * curl -fsS https://example.com/ping\n").records;
    expect(r.title).toBe("curl · every 10m");
    expect(r.installed).toBe("deployed");
  });
});

describe("secrets never leave the cron line", () => {
  const lines = [
    `0 3 * * * ${script} --token=not-a-real-secret --password hunter2`,
    `*/5 * * * * API_KEY=example-secret ${script}`,
    "0 1 * * * curl -fsS https://hc.example.com/ping/not-a-real-uuid",
    "10 1 * * * DB_PASS=example-secret mytool --password hunter2",
    `20 1 * * * cd ${dir} && ./backup.sh not-a-real-secret >> /var/log/x.log 2>&1`,
    `@daily /usr/bin/flock -n /tmp/x.lock ${script} hunter2`,
  ];
  test("no record field carries an argument or an env value", () => {
    const { records, errors } = run(lines.join("\n"));
    expect(records).toHaveLength(lines.length);
    const dump = JSON.stringify([records, errors]);
    for (const secret of ["not-a-real-secret", "example-secret", "hunter2", "not-a-real-uuid", "API_KEY", "DB_PASS", "--token", "--password"]) expect(dump).not.toContain(secret);
  });
});

describe("parseJob", () => {
  test("launchers, env assignments, redirects and locks are skipped to reach the script", () => {
    expect(parseJob("FOO=1 /usr/bin/env bun run /srv/app/tick.ts >> /var/log/tick.log 2>&1").name).toBe("tick.ts");
    expect(parseJob("/usr/bin/flock -n /tmp/job.lock /srv/app/job.sh").name).toBe("job.sh");
    expect(parseJob("timeout 60 nice -n 5 /srv/app/slow.sh arg").name).toBe("slow.sh");
  });
  test("~ and $HOME paths resolve to the home directory", () => {
    expect(parseJob("~/bin/a.sh").path).toBe(join(homedir(), "bin/a.sh"));
    expect(parseJob("$HOME/bin/b.sh").path).toBe(join(homedir(), "bin/b.sh"));
  });
  test("a relative script resolves against a leading cd; without one it has no path to check", () => {
    expect(parseJob("cd /srv/app && ./run.sh").path).toBe("/srv/app/run.sh");
    expect(parseJob("./run.sh").path).toBeNull();
  });
  test("a line that is only redirects and env falls back to a generic name", () => {
    expect(parseJob("FOO=bar").name).toBe("cron job");
  });
});

describe("crontabText", () => {
  const fake = (body: string) => {
    const bin = join(mkdtempSync(join(dir, "bin-")), "crontab");
    writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    chmodSync(bin, 0o755);
    return bin;
  };
  test("is empty when the crontab binary is not installed", () => {
    expect(crontabText(join(dir, "no-such-crontab"))).toBe("");
  });
  test("is empty when the user has no crontab (the binary exits non-zero)", () => {
    expect(crontabText(fake("echo 'no crontab for user' >&2; exit 1"))).toBe("");
  });
  test("returns the listing when the binary succeeds", () => {
    expect(crontabText(fake("echo '0 3 * * * /srv/x.sh'"))).toBe("0 3 * * * /srv/x.sh\n");
  });
});
