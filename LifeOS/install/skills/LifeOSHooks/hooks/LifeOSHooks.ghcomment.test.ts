import { describe, expect, test } from "bun:test";
import { unattributedGhComment as g } from "./LifeOSHooks.ts";

const reads = [
  `gh api graphql -f query='{viewer{login}}'; gh api 'repos/o/r/issues/comments?since=2026-01-01'`,
  `gh api -X GET repos/o/r/issues/comments -f since=2026-01-01`,
  `gh api --method=GET repos/o/r/pulls/1/reviews -F per_page=5`,
  `gh api -XGET repos/o/r/issues/1/comments -f per_page=5`,
  `curl -X POST http://localhost:1/x; gh api repos/o/r/issues/1/comments`,
  `gh api repos/o/r/issues/1/comments | grep -F foo`,
  `echo "gh api repos/o/r/issues/1/comments -f body=x"`,
];
const writes = [
  `gh api repos/o/r/issues/1/comments -f body=hi`,
  `gh api repos/o/r/issues/1/comments -fbody=hi`,
  `gh api -X POST repos/o/r/issues/1/comments --input c.json`,
  `gh api --method PATCH repos/o/r/issues/comments/5 -f body=hi`,
  `gh api --method=POST "repos/o/r/pulls/1/reviews" --field=event=COMMENT`,
  `ls && gh api "repos/o/r/issues/$N/comments" --raw-field body=hi`,
  `printf x | gh api repos/o/r/issues/1/comments --input -`,
  `url=$(gh api repos/o/r/issues/1/comments -f body=hi)`,
  `GH_TOKEN=x gh api repos/o/r/issues/1/comments -f body=hi`,
  `if true; then gh api repos/o/r/issues/1/comments -f body=hi; fi`,
  `gh api graphql -f query=x; gh api repos/o/r/issues/1/comments -f body=hi`,
];
describe("gh api comment attribution", () => {
  for (const c of reads) test(`read allowed: ${c}`, () => expect(g(c)).toBeNull());
  for (const c of writes) test(`write refused: ${c}`, () => expect(g(c)).not.toBeNull());
});

const moreReads = [
  `gh api repos/o/r/issues/1/comments`,
  `gh api graphql -f query='{viewer{login}}'`,
  `gh api repos/o/r/issues -f body="see /comments here"`,
  `gh api repos/o/r/issues -f title=t -f body='-X POST /reviews'`,
  `gh api -X GET repos/o/r/issues/1/comments -f body="-X POST"`,
  `gh api repos/o/r/issues/1/comments --jq '.[] | select(.id==1) | "-f x"'`,
];
const moreWrites = [
  `gh api 'repos/o/r/issues/1/comments' -f 'body=a; b'`,
  `gh api repos/o/r/issues/1/comments -X GET -X POST`,
  `gh api repos/o/r/issues/1/comments -X "$M" -f body=x`,
  `gh api repos/o/r/issues/comments/5 -X DELETE -f a=b`,
  `U=repos/o/r/issues/1/comments; gh api "$U" -f body=x`,
  `gh api -H 'Accept: x' repos/o/r/issues/1/comments -f body=x`,
  `gh api repos/o/r/issues/1/comments -iXPOST`,
  `diff a <(gh api repos/o/r/issues/1/comments -f body=x)`,
  "gh api repos/o/r/issues/1/comments \\\n  -f body=x",
  `bash -c "gh api repos/o/r/issues/1/comments -f body=hi"`,
];
const attributed = [
  `gh api repos/o/r/issues/1/comments -f body="🤖 agent: hi"`,
  `printf hi | bun LIFEOS/TOOLS/AgentComment.ts wrap | gh api repos/o/r/issues/1/comments -F body=@-`,
  `printf hi | bun LIFEOS/TOOLS/AgentComment.ts wrap | gh issue comment 1 --body-file -`,
];
const otherVerbs: [string, boolean][] = [
  [`gh issue comment 1 --body hi`, true], [`gh pr comment 1 -b hi`, true], [`gh issue close 1 -c done`, true],
  [`gh pr review 1 --approve -b ok`, true], [`gh issue close 1`, false], [`gh pr review 1 --approve`, false], [`gh issue view 1 --comments`, false],
];
describe("edge cases and unchanged behavior", () => {
  for (const c of moreReads) test(`allowed: ${c}`, () => expect(g(c)).toBeNull());
  for (const c of moreWrites) test(`refused: ${c}`, () => expect(g(c)).not.toBeNull());
  for (const c of attributed) test(`attributed allowed: ${c}`, () => expect(g(c)).toBeNull());
  for (const [c, refused] of otherVerbs) test(`other verb: ${c}`, () => expect(g(c) !== null).toBe(refused));
});
