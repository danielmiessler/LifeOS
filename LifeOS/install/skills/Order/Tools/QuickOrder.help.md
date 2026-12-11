# QuickOrder.ts

An asked-for DoorDash order in one call, under the principal's standing approval.

```bash
bun ~/.claude/skills/Order/Tools/QuickOrder.ts --store "<name>" --item "<words>" [--qty N] [--item "<words>" [--qty N] ...]
    [--tip-cents N] [--ask "<verbatim ask>"] [--dry-run] [--again] [--json]
```

What one run does, in order:

1. Finds every location of `--store` near the house (`search` twice, plus `find-nearby-stores --vertical nv --max 40`) and takes the nearest one whose name holds every word asked for and that delivers now.
2. Reads the menu and matches each `--item`: an exact name, or the one item holding every word with the fewest others. Otherwise a fast model picks the closest item from the numbered menu (only an index comes back), and the report names the item and the words it was matched from. With no model answer, a trigram ranking picks only when clearly ahead; otherwise exit 7 with the closest names.
3. Fills every required option group with the item's own menu defaults (the cheapest choice when a required group has no default, named in the report); optional groups keep their defaults.
4. Takes a per-store lock (one run per store at a time), then refuses a re-run: the same items from the same store in the last 20 minutes exits 3 unless `--again`. An unreadable order history stops the run (it cannot rule out a repeat).
5. Deletes any open cart already at that store (it would ride along on the order), builds a fresh cart, retries once with dd-cli's `required_options` filled if the add is refused, then reads the cart back (`cart show`) and stops unless it holds exactly the asked-for items and quantities.
6. Prices it with the provider's preview: total, suggested Dasher tip (used unless `--tip-cents`), card, ETA, PIN handoff.
7. Submits through `SubmitOrder.ts` `--standing` (ceiling, standing ceiling, home address, default card, preview total all re-checked there). It reports "Ordered" only when the provider answers with an order id and no `success: false`, then reads `order status` for the arrival time. Once the submit has started the cart is never deleted.

## Flags

| Flag | Meaning |
|------|---------|
| `--store` | store or chain name, as said |
| `--item` | item words, as said; repeat for more items |
| `--qty` | quantity for the `--item` before it, 1-20 (default 1) |
| `--tip-cents` | Dasher tip in cents, overriding the provider's suggestion |
| `--ask` | the principal's verbatim ask, for dd-cli's `--intent` (built from the flags when absent) |
| `--dry-run` | everything up to the submit, every SubmitOrder check against the live preview, then the cart is deleted |
| `--again` | place it even though the same order went in within 20 minutes |
| `--json` | one JSON line: report, orderUuid, totals, items with how each was matched, and the WatchOrder command |

## Output

One plain line: items (with "closest to" words when matched loosely), store street and km, total with tip, card, arrival, and whether an old cart was cleared or a PIN is needed. On a placed order the next line is `Order <uuid>`.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | placed, or the dry run passed |
| 2 | refused by the purchase gate: over a ceiling, not the home address, not the default card, unreadable total |
| 3 | the same order already went in within 20 minutes, or another run at that store is in flight |
| 7 | no matching store delivers now, the store is closed, or no menu item matches |
| 1 | anything else: dd-cli or sign-in error, unreadable history, a cart that does not match, or a submit not shown as placed (read order history before any retry) |
