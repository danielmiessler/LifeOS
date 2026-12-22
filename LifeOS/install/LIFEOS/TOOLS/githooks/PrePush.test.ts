import { test, expect } from "bun:test";
import { main, attestedRemotes } from "./PrePush";

// Invented remotes: the real attested URLs live in USER/CONFIG/private-remotes.json.
const ATTESTED = "example-git:someone/private-tree.git";

test("an unattested non-GitHub remote is refused", () => {
  expect(main(["origin", ATTESTED], [])).toBe(1);
});

test("an attested exact URL passes", () => {
  expect(main(["origin", ATTESTED], [ATTESTED])).toBe(0);
});

test("the same host with a different repository is refused", () => {
  expect(main(["origin", "example-git:someone/other.git"], [ATTESTED])).toBe(1);
});

test("an empty URL never passes, even when the list holds an empty string", () => {
  expect(main(["origin", ""], [""])).toBe(1);
});

test("attesting a GitHub URL does not skip the live visibility check", () => {
  const url = "https://github.com/no-such-owner-xyz/no-such-repo-xyz.git";
  expect(main(["origin", url], [url])).toBe(1);
});

test("a missing attestation file attests nothing", () => {
  expect(attestedRemotes("/nonexistent/private-remotes.json")).toEqual([]);
});
