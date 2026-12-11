# account.ts

Reads about the account the OAuth 2.0 grant belongs to, through the official X API only. Every call is small and capped so a run costs a handful of reads.

| Command | What it returns | Auth | Cap |
|---|---|---|---|
| `followers [--n 100]` | The newest N followers (X lists them newest first) with bio and public counts | bearer | 5 pages of 1,000; never the full list |
| `metrics [--days 7]` | Own posts and replies from the last D days with impressions, profile clicks, link clicks and engagements | OAuth 2.0 user | D ≤ 30 (X keeps private metrics 30 days) |
| `replies [--days 7] [--max 300]` | Replies other accounts wrote to this account, with author and author follower count | bearer | D ≤ 7 (recent search), M rows |

`--json` prints `{account, command, count, rows}`. Exit 0 ok, 1 an X error (the message carries X's body, including `spend-cap-reached`), 2 usage.

Followers over OAuth 2.0 answer 403 because the grant has no `follows.read` scope, so that path uses the bearer token. Who unfollowed is out of scope: it needs the whole follower list each time. Gross unfollow counts come from X's own analytics export.
