import { expect, test } from "bun:test";
import { securityForApp, type ScanCheck, type ScanReport } from "./bunker";

const check = (target: string, status: string, app?: string): ScanCheck =>
  ({ target, category: "headers", check: "hsts", status, severity: "high", ...(app ? { app } : {}) });
const report = (checks: ScanCheck[]): ScanReport =>
  ({ timestamp: "2026-12-01T00:00:00Z", summary: { pass: 0, fail: 0, error: 0, skip: 0 }, checks });

test("a report that names each check's app is matched exactly", () => {
  const r = report([
    check("book.example.com", "fail", "book"),
    check("bookshelf-store.example.org", "fail", "shelf"),
    check("example.com", "pass", "site"),
    check("api.example.com", "fail", "api"),
  ]);
  expect(securityForApp("book", r)?.targets).toEqual(["book.example.com"]);
  expect(securityForApp("site", r)?.status).toBe("green");
  expect(securityForApp("unlisted", r)).toBeNull();
});

test("a report without app names keeps the substring match", () => {
  const r = report([check("docs.example.com", "fail"), check("other.example.org", "pass")]);
  expect(securityForApp("docs.example", r)?.targets).toEqual(["docs.example.com"]);
});
