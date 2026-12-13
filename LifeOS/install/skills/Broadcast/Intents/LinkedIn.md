# LinkedIn

Content posted to LinkedIn.

## Ideal State

- The post text is at most 3,000 characters (LinkedIn's limit), written as markdown and converted by the adapter to what LinkedIn can render per the conversion table below.
- With `house_style = true` in Config.md, every post carries the house styling: a bold hook line (`**…**`, usually the first sentence), `# Header` lines for sectioned posts, one bold element for short posts, and 0–2 emoji. With the key absent or `false` (the default), the author's markdown is converted as written and nothing is added.
- When the user provided actual written prose, it is posted with the words verbatim, with only minor line-break formatting if needed for readability and hashtags only if they ask for them.
- Rough notes or bullet points are never posted or expanded here: they go to a copywriting skill for drafting, and only the approved draft comes back to post, because Broadcast does not write copy (SKILL.md § Ideal State).
- Text in the principal's voice carries a passing `VoiceJudge.ts <file> --short --linkedin` record before it is sent: the send gate admits a LinkedIn post or edit only on that record, whose casual-register check reads whether the post sounds like the author talking rather than an explainer or a press release.
- Several images go out as one multi-image post in the order given: 2–20 items, GIFs included, each inside 8 MB and a GIF inside 250 frames. A thread from another platform arrives as that one post, its visuals already converted by the copywriting skill's cross-post package, and the files post exactly as packaged.

## Anti-criteria

- The user's original voice is never rewritten or "optimized" when they provided actual written prose.
- With `house_style = true`, unstyled LinkedIn content is never posted except plain text on purpose via `--linkedin-plain` (the tool refuses it).

## Tool contract

```bash
# Preview, then drop --dry-run to post
bun ~/.claude/skills/Broadcast/Tools/Broadcast.ts post \
  --content "CONTENT_HERE" \
  --platforms linkedin \
  --dry-run
```

- **Several images post as one multi-image post.** Pass 2–20 local images to `--media`, comma-separated, in the order they should show; GIF counts as an image. A video cannot share a post with images, so a film that belongs beside stills goes in as a looping GIF. A GIF animates inside a multi-image post. Seen on a live post: LinkedIn serves the GIFs in a multi-image post as GIFs (`image/gif`, 5.5 MB for the large first tile and 3.1 MB for a small one), and two test-profile captures 1.5 s apart differ across the first tile (SSIM 0.66), so it animates. It shows the first visual large and the rest as a row of tiles below it, so the first visual is the one that matters most.
- **Link cards are automatic.** When a LinkedIn post has a URL and NO `--media` attached, the adapter posts it as an `article` (link-preview card): it fetches the URL's OpenGraph metadata, uploads the `og:image` as the card thumbnail, and strips the raw URL from the body so the card carries the link — the same card the web app shows. Attaching `--media` (image/video) takes precedence and posts media instead (the URL then stays plain text; LinkedIn allows one content object per post). For a big-image card, the target page's `og:image` should be landscape (~1200×630); a square og:image renders LinkedIn's compact card.
- **Link-card fetches reach public addresses only.** The page and its `og:image` both go through `LIFEOS/TOOLS/lib/SafeFetch.ts`: each URL and each redirect hop (at most 5) is resolved and refused when it lands on a loopback, private, link-local or reserved address. A refused page posts a card with no preview metadata, and a refused image posts the card with no thumbnail. Neither stops the post, and stderr names the refusal.
- **Editing a live post:** `bun src/index.ts edit --urn urn:li:share:<id> --file post.md [--dry-run]` replaces the text in place; the card or media stays, and bold, italic, headers and mention tags render as they do on a new post. Post URNs are in `LIFEOS/MEMORY/STATE/Broadcast-<date>.jsonl`.
- Auth (60-day token, automated renewal) is in the Auth intent.

### After sending

These hold once the post is live; they are checked on the live post, never on the text before it is sent.

- The post is live on LinkedIn.
- A post with a URL and no media shows LinkedIn's link-preview card for that URL, with the target page's `og:image` as its thumbnail and the raw URL gone from the body.

## Gotchas

| Issue | Solution |
|-------|----------|
| Token expired | Re-authenticate via Auth intent |
| 401 Unauthorized | Run `bun ~/.claude/skills/Broadcast/Tools/LinkedInAuth.ts status`; Broadcast reads the token from `~/.broadcast/credentials.json`, so re-run `LinkedInAuth.ts login` if it has lapsed |
| Rate limited | Wait and retry |
| A post shows company mention markup as plain text | Add the company tag in LinkedIn's editor and check that it renders as a link |
| A live post cannot gain an image through the API | `edit` changes text only. Never delete a post that has engagement to add media: check LinkedIn's own editor first and keep the original |

## Output format

- Voice and structure belong to the copywriting skill that drafted the post; this intent only transports.
- Write markdown. `src/format/linkedin-formatter.ts` converts it to what LinkedIn can render. LinkedIn has no rich text: what readers see as bold and italic is Unicode Mathematical SANS-SERIF letters.

| You write | LinkedIn shows | Note |
|-----------|----------------|------|
| `**bold**` | 𝗯𝗼𝗹𝗱 | sans-serif Unicode; digits too |
| `*italic*` | 𝘪𝘵𝘢𝘭𝘪𝘤 | letters only; italic digits stay plain |
| `***both***` | bold italic | |
| `# Header` | 𝗛𝗘𝗔𝗗𝗘𝗥 | bold ALL-CAPS line, hashes dropped; URLs and mentions in the line stay as written (the type is small, so caps are what read as a header) |
| `- item` | • item | inline styling still applies |
| `> quote` | 𝘲𝘶𝘰𝘵𝘦 | italic line |
| `https://…` | auto-linked | first URL becomes the card when no `--media` |
| `@[Name](urn:li:person:ID)` | profile link | text must match first/last/full name, case-sensitive, else it renders plain |
| `@[Name](urn:li:organization:ID)` | company link | text must match the full company name |
| `#Word` | hashtag link | `#42` stays literal |

- Blank lines survive. Emoji pass through unchanged.
- Math letters are invisible to LinkedIn search and spelled out by screen readers, so styling stays on a hook or header, never body prose.
- `--dry-run` shows the converted text; the wire form is escaped and gated by `assertLittleText()` before POST.
