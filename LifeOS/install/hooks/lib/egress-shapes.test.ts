import { describe, expect, test } from "bun:test";
import { SECRET_VALUE_SHAPES } from "./egress-shapes";

describe("SECRET_VALUE_SHAPES", () => {
  // Fleet scans whole files with these before anything leaves the machine, so a pattern that is quadratic on a long run
  // of one character stalls staging on any large file.
  test("no pattern takes more than a second on 1 MiB of one repeated character", () => {
    for (const ch of [" ", "a", "A", "1", "-", "\0", "\n", "="]) {
      const s = ch.repeat(1024 * 1024);
      for (const r of SECRET_VALUE_SHAPES) {
        const t = performance.now();
        r.test(s);
        expect({ pattern: r.source.slice(0, 60), ch, slow: performance.now() - t > 1000 }).toMatchObject({ slow: false });
      }
    }
  });

  test("the AWS secret-key pattern matches exactly what the pattern without its leading lookahead matches", () => {
    const ORIGINAL = /(?<=(?:aws[_ -]?secret[_ -]?(?:access[_ -]?)?key|secret[_ -]?access[_ -]?key)["']?\s*[:=]\s*["']?)[A-Za-z0-9\/+=]{40}(?![A-Za-z0-9\/+=])/i;
    const now = SECRET_VALUE_SHAPES.find((r) => r.source.includes("aws[_ -]?secret"))!;
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/+=";
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const str = (n: number, a = chars) => Array.from({ length: n }, () => a[Math.floor(rand() * a.length)]).join("");
    const names = ["aws_secret_access_key", "AWS_SECRET_ACCESS_KEY", "aws-secret-key", "aws secret access key", "secret_access_key", "SecretAccessKey"];
    const seps = ["=", " = ", ":", ": ", "\t=\t", "=\n", '="', "='", '": "', "=\r\n"];
    const cases: string[] = [];
    for (const n of names) for (const s of seps) for (const len of [39, 40, 41]) for (const tail of ["", "\n", '"', "x", ","]) cases.push(`${n}${s}${str(len)}${tail}`);
    const frag = ["aws", "secret", "access", "key", "_", "-", " ", "=", ":", '"', "'", "\n"];
    for (let i = 0; i < 20000; i++) { let s = ""; for (let j = 0, k = 3 + Math.floor(rand() * 20); j < k; j++) s += rand() < 0.6 ? frag[Math.floor(rand() * frag.length)] : str(1 + Math.floor(rand() * 45)); cases.push(s); }
    let positives = 0;
    for (const c of cases) {
      const a = ORIGINAL.exec(c), b = now.exec(c);
      if (a) positives++;
      expect([b?.[0] ?? null, b?.index ?? -1]).toEqual([a?.[0] ?? null, a?.index ?? -1]);
    }
    expect(positives).toBeGreaterThan(100);
  });
});
