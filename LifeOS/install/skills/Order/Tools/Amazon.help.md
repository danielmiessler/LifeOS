# Amazon.ts

Reads and operates the account owner's Amazon account through the signed-in session in the Interceptor test profile. Amazon offers no API for a consumer account.

Every browser verb refuses (exit 2) until the Order Config.md carries the owner's decision on the "Amazon agent terms" line. With `identify as Agent/<name>`, each run opens its tab on the local Pulse page (`http://localhost:31337/`), reads the browser's own user agent there (falling back to the copy saved by the last run), adds `Agent/<name>` to it for every request from the test profile, and clears the rule when the run ends. One run at a time holds the browser; a second waits up to two minutes.

## Verbs

| Verb | What it does | Output (`--json`) |
|------|--------------|-------------------|
| `session [--no-event]` | Opens the orders page and classifies the session; writes one Replay event | `{state, enrolled, since}` |
| `orders [--open] [--window W] [--pages N]` | Reads the orders list, 10 per page, newest first. `--window` is `last30`, `months-3` (default) or `year-YYYY`; `--pages` defaults to 3, at most 20 | `{orders:[{id, placed, total, shipments:[{status, detail, state, items, track}]}], scanned, more, window}` |
| `order <id>` | Order details plus the tracker of each open shipment | `{order, shipTo, payment, summary, total, tracking}` |
| `search "<q>" [--max N]` | Search results, sponsored rows flagged | `{results:[{asin, title, price, rating, delivery, prime, sponsored}]}` |
| `product <ASIN>` | One product page | `{asin, title, price, availability, soldBy, shipsFrom, delivery, returns, canAdd, quantities}` |
| `cart` | Active cart | `{items:[{asin, qty, price, title}], subtotal}` |
| `cart-add <ASIN> [--qty N]` | Adds one product; refuses when it is already in the cart, has no Add to Cart button, or the quantity is not offered | `{added, reason, product, cart}` |
| `cart-remove <ASIN>` | Removes that one item | `{removed, cart}` |
| `review` | Walks cart to the checkout review page, reads it, returns to the cart; never clicks Place your order | `{cart, review:{total, lines, to, address, pay, arrival, items, subscription, placeButtons}}` |
| `place <request.json> --issue-confirmation` | Runs every gate check and prints a token bound to the request and the checkout page | `{action, token, review}` |
| `place <request.json> --confirmation-token <echo>` | Runs every gate check, checks the echoed token, clicks once, reads the confirmation back | `{placed, orderId, total, arrival, items}` |
| `place <request.json> --standing` | As above with no token, only at or under a configured "Amazon no-ask ceiling" | same |

| `deliveries [--write]` | Open orders from the last three months with each open shipment's tracker (at most eight tracker pages): first promised day, stage, carrier and tracking id. Shipments delivered in the last 14 days go in `delivered`, newest first, each with `delivered_on` read from Amazon's words (no extra page loads). `--write` saves `MEMORY/STATE/deliveries.json`, which Pulse's Today page shows under On the way and Delivered; the deliveries-refresh workflow runs it four times a day | `{generated_at, today, sources, deliveries, delivered}` |
| `pending [--clear]` | Shows, or clears, the record of an order attempt whose click was sent and never confirmed. While it exists `place` refuses | text |

`place` is switched off in code (`PLACE_CLEARED = false`) and refuses with exit 2 before any browser work, until an independent review passes the path.

Request file: `{"items":[{"asin":"B0XXXXXXXX","qty":1}],"amountUsd":12.34,"card":"Visa ending 4242","subscribe":false}`.

## What place checks

- The request total and the checkout total are at or under the ceiling and equal to the cent. The checkout total is read only from exactly one visible "Order total" row holding one whole dollar amount.
- The cart holds exactly the requested products and quantities, one readable row each. The checkout page lists the same products at the same quantities, and its item count equals the units requested.
- The ship-to is one visible field containing every configured marker as whole words. The payment line is one visible field reading "Paying with <brand> <last four>" for the configured card.
- No Subscribe and Save or other recurring line unless `subscribe` is true, and never under `--standing`.
- Exactly one Place your order button; exactly one of the three mode flags; no unconfirmed earlier attempt; no other order run in progress.
- Right before the click the page is read again and must match what was approved; a sign-in page or robot check ends the run.
- After the click nothing is ever clicked again. Success needs a confirmation page that has left checkout, or a new order (absent before the click) with the same total and exactly the requested items.

## Config lines (Order Config.md)

| Line | Meaning |
|------|---------|
| `Amazon agent terms:` | The owner's decision, written exactly as `identify as Agent/<name>` or `accepted, unidentified`, optionally followed by a note in parentheses. Anything else, or no line: nothing runs |
| `Amazon ship-to:` | Markers in backticks that must all appear in the checkout ship-to |
| `Amazon card:` | Brand and last four of the card checkout must show |
| `Amazon order ceiling: $N` | Optional. Absent: the shared Per-order ceiling. The value is the amount alone (`$300` or `$300 USD`) |
| `Amazon no-ask ceiling: $N` | Optional. Absent: every order needs the token. The value is the amount alone |

Each setting starts its own line (a list dash and bold are fine) and appears once; two lines for one setting is an error.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Done |
| 1 | Failed, or the confirmation was refused |
| 2 | Bad usage, the gate refused, or no Agent Terms decision is recorded |
| 3 | Signed out |
| 4 | A human check (a robot test, or Amazon's "I am human" checkpoint); stopped and not answered |
| 5 | The click was sent and no confirmation was found; never retry. Read `orders`, then `pending --clear` |
