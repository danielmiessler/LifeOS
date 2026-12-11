# Order — Purchase Gate Doctrine

The reasons behind the four rules in `SKILL.md` § The Purchase Gate. Read this when deciding whether something needs the gate.

A charge is neither reversible nor recoverable by me: money leaves, food gets made, a driver dispatches. There is no `git revert` for a placed order. That is why purchases sit permanently in the "must ask" column of the assistant's autonomy settings, which already default-deny financial actions; this gate is that boundary applied to ordering, and it does not replace it.

## The four gates

**1. Explicit confirmation before the charge.**
It prevents search, cart and checkout running in one breath before the principal has seen the real total. Fees, service charges, tip and tax are invisible until the cart is assembled, so the menu price is never the charged price. A "yes, order it" said before the total was shown is not consent to the total.

**2. Per-order USD ceiling — default $75.**
A backstop against a wrong parse or a fat-fingered quantity turning into a $300 order. That is why it stops an order even after the principal said go, and why a raise never becomes the new default.

**3. Sanctioned paths only.**
Covers official tooling (dd-cli) and the principal's own signed-in Amazon account driven by `Tools/Amazon.ts`, which runs only under the decision they recorded about Amazon's Agent Terms (`Intents/Amazon.md` § Safety gates). The community browser-scraper MCPs violate provider ToS, and enforcement is real: Cloudflare bot management, IP bans, permanent account termination. A banned DoorDash or Amazon account is a strictly worse outcome than a slower order, so there is no "just this once."

**4. No silent substitution or absorbed change.**
Ask the principal when an item is out of stock, its price has changed, the address is ambiguous or the store has closed. Under standing approval, match the request to a clearly corresponding menu item and name both in the report. A different item or an ambiguous match requires confirmation.

## What does NOT need the gate

Search, menu browsing, order-history reads, delivery tracking (`order status`, `Tools/WatchOrder.ts`) and cart edits are free, so they run without asking, on the text line too (its guard holds only a `dd-cli` line that can charge). The gate fires at the charge and nowhere else; making the principal confirm a restaurant search is the over-asking failure, which is its own kind of broken.
