---
convention: lifeos-freshness-v1
version: 1.0.2.4
---

# Location

LifeOS knows where the principal is from their iPhone, and from any of their Macs running Seat when the phone goes quiet. Every location-aware part of the system reads that one answer.

## How it works

```
iPhone (Here) ─────┐
Mac (Seat) ────────┴→ Location Worker + D1 → sync-location (every 5 min) → USER/LOCATION/current.json → here()
```

- **The phone.** While it is open it also shows height above sea level, fused from the phone's barometer, Apple's altimeter and GPS, with the barometer set against live airport weather-station pressure from the Worker (it asks for Motion & Fitness for this); the points it sends keep the GPS altitude. It is the primary source. The phone holds no bearer and no secret that could be copied: when it enrolls, Here makes a P-256 key inside the Secure Enclave, registers the public half with the Worker through a one-time link, and signs every post with it. Moving to a new phone means enrolling the new one, which ends the old phone's key. [Overland](https://github.com/aaronpk/Overland-iOS), the open-source tracker Here took its batch format from, still works with a write-only bearer for an install that has not built Here.
- **A Mac.** Seat, the menu bar presence app, adds the Mac's own CoreLocation fix (Wi-Fi positioning, so coarser than the phone) to the presence post it already sends every two minutes, once the principal allows Location for it. Share Location in its menu turns this off. The Worker keeps these fixes in their own `device_points` table under the Mac's label, and `/latest` returns the newest fix from any device, so a Mac fix only wins once the phone has gone quiet; on a tie the phone wins. `current.json` `source` says which device it came from (`overland` or the label), and `Location.ts now` says "from the laptop" when it is not the phone. The statusline header shows the fix's age once it is over 30 minutes old, and STALE past the stale window.
- **A desktop at home.** A desktop Mac (no internal battery in `pmset -g batt`) never leaves home, so when the phone's fix is past the stale window (or the current fix is a plane's, since the principal cannot be on a flight and at the desk at once) and that Mac's keyboard was used in the last 10 minutes, the sync writes a fix at home stamped now (`source` `this-mac`). Everything place-aware (header, clock zone, weather, tides, watches) follows it within a minute. The phone's own fresh fix replaces it as soon as one arrives, and the stale alert and the receiving check still judge the phone alone, so a quiet phone still texts.
- **The Worker** . `POST /overland` takes a batch signed by the enrolled phone key (`Authorization: Here <key id>.<time>.<signature>`, the signature covering the method, path, time and body hash, accepted within 10 minutes of the Worker's clock) or, for Overland, the write bearer, and answers `{"result":"ok"}`, which is what the phone needs before it drops a batch. `GET /enroll/<code>` hands a one-time code on to Here without spending it, and `POST /enroll` stores the public key that signed the request, once per code; that enrollment replaces the previous phone key and deletes any phone bearer. `GET /latest` takes the read bearer and returns the newest fix by device time within an accuracy limit (3 km by default), so a coarse cell-tower fix never displaces a better recent one. Bearers are stored as hashes with a scope, and the phone's key can only write, so nothing the phone holds can read a location. No SSID, device id or unique id is stored. A daily cron deletes points older than seven days. Three more routes take the enrolled phone key's signature and serve the height on Here's screen: `POST /height` stores one diagnostic record per open of Here (what each height sensor read), kept 30 days; `GET /arrival` answers when the phone got where it is and the street's height just before, from the stored points; `GET /pressure` answers the sea-level pressure of the nearest airport weather stations. None of them places the principal.
- **The sync** (`Location.ts sync`, the `sync-location` workflow). Reads the read bearer from the login Keychain, pulls the newest fix, and writes `USER/LOCATION/current.json` (mode 0600, atomic, git-ignored). That file holds the exact point, accuracy, fix time, city, region, country, timezone, distance from home and an at-home flag. City and zone come from Nominatim and Open-Meteo at two decimals, and only when the fix has moved more than 5 km.
- **Named places.** `USER/LOCATION/places.json` (mode 0600, git-ignored, never shipped) lists places the principal named, each a point and a radius, with optional spots inside it: `{"places":[{"name":"the studio","lat":…,"lon":…,"radius_m":100,"spots":[{"name":"at my desk","lat":…,"lon":…,"radius_m":30}]}]}`. The sync writes the nearest matching place to `current.json` `place`, and a spot to `spot` only when the fix is inside it and its accuracy is no wider than it, so a coarse fix never claims the desk. A flight fix never matches. `now` leads with them ("At my desk in the studio, Springfield, …") and the statusline header draws them in place of the town and region. `city` and `region` stay the real town, since the watches and the weather read them. A place may also carry `city`, the principal's own name for its town, used inside it in place of the two-decimal lookup (which can land in the next town), and `home: true`, which makes a fix inside it count as at home whatever the coarse home point says; a named place with no spot shows its town and state beside it ("HOME, SPRINGFIELD IL"). Size a radius from the spread of real fixes at the place, not from one fix. A place or spot may also carry `alt_m` and `alt_tol_m`: then only a fix whose altitude lies inside that window matches, which is how two rooms on different floors of one house share a point. `Location.ts calibrate <place> <spot> [--minutes N]` measures a spot while the principal sits in it, from the phone's last N minutes of sharp fixes (10 by default), saves it with at least 30 m and ±1.5 m, widens its room's height window to cover it, and names any room whose height window overlaps.
- **The reader** (`Here.ts`). `here(home)` returns where the principal is, rounded to two decimals. A fix older than the stale window (6 hours by default) still gives the last known place, marked `stale: true` with its age, and `principalTimezone()` keeps that place's zone. Only a missing or corrupt fix gives the home with `fallback: true` and `at_home: null`. It never touches the network and never throws.

## Who reads it

| Reader | What follows the principal |
|---|---|
| Every prompt (`hooks/lib/presence-context.ts`) | When the principal is not at this Mac, a `<principal-reach>` block names the principal's device, place and `reachFor()` channels, so anything the principal must act on reaches them as a share link, a tailnet Pulse URL, a localhost link Rex forwards when the principal ⌘-clicks it in Rex (only while a Rex app is connected over the tailnet), the real public URL or a text, never as "do it on the desktop". At this Mac it is one line saying the principal is here, which replaces any earlier reach block. Composed by HookBridge `prompt-context`, or TimeContext when the plugin is not loaded. |
| `principalTimezone()` | The zone of a fresh fix wins over the configured zone; `LIFEOS_TIMEZONE` still wins over both. |
| Quiet hours (`TOOLS/QuietHours.ts`) | The window is read in `principalTimezone()`, so on a trip it follows the principal's local clock. |
| Watches (`loadPlaces().here`) | Weather alerts, local quakes and near fire check the principal's point as well as home when the principal is away. The darksky, ISS and aurora watches compute for the principal's point. Home-bound watches (tides, power-utility outages, city notices, wastewater, highway incidents, aircraft, concerts) stay at the house. |
| Calendar readers (`LOCATION/Plans.ts`, `splitByPlace()`) | Splits calendar events into `here`, today's plan, and `elsewhere`, events in a place more than 300 km from the principal's fix (fresh, or up to 24 h old if they were home at that fix) unless a flight or train that is not cancelled is on the calendar the same day and they can still arrive before the event ends, such as a trip they cancelled. Cancelled events go to `cancelled`. Anything that turns the calendar into words for the principal reads through it: the heartbeat lookahead, Relay's heads-up gate (cache only, `splitByPlaceCached()`) and the morning brief (which can no longer read the raw calendar). Doubt keeps an event in `here`: no usable fix, no place, an online meeting, a vague place or a lookup miss. Only the event's place text is looked up, never the principal's own fix, and each place is cached in `USER/LOCATION/geocache.json`. `bun LIFEOS/LOCATION/Plans.ts today [--json]` |
| Public profile (the optional daemon-profile skill, if installed) | Only on the principal's command, never on a schedule. Inside the home area the profile shows its default. Away, it shows the region, or the city when the principal asks. A public venue the principal names shows for six hours, and only if it is within 2 km of the principal's fix. |

## Optional neighbours

`Here.ts`, `Location.ts` and the Worker import nothing outside this folder except the shared path and invariant helpers, so they work on an install without the rest (`pair` also loads `TOOLS/TextFormat.ts` and calls the Relay bridge's `send.ts` at run time). Vigil events, the sync heartbeat and the watches' home point load at run time when those parts are present. With no watches, the home point comes from `home` (`{ "lat", "lon", "timezone" }`) in `USER/LOCATION/config.json`. A test (ISC-51) fails if a static import into a private part comes back.

## Guards

- **Jumps.** A fix that implies more than 400 m/s from the last accepted one is held until a second fix within 5 km confirms it. A six-hour flight is not a jump.
- **Timezone flips.** The zone in `current.json` changes only after two consecutive syncs agree on it.
- **The receiving check** (`Location.ts receiving`, the `location-receiving` workflow, every 10 minutes). It watches the service from outside the sync, because a stopped sync cannot report its own silence. It raises `stale` when the newest fix is older than `stale_hours`, and `sync_down` when the sync has not written `state.json` for 10 minutes. Both are `high` events. It keeps its own record in `receiving.json` and never writes the sync's files. Its `stale` shares the sync's cooldown, so a quiet phone texts once, whichever one notices first.
- **Vigil events** (source `location`). The phone going stale is a `high` event, so it reaches the principal as a text; its threshold is `stale_hours`. The phone going stale, coming back, the Worker failing three syncs in a row, and the read bearer being refused are separate events, and each fires at most once per 12 hours. No event or log line carries a coordinate past two decimals.

## Commands

```bash
bun LIFEOS/LOCATION/Location.ts now [--json]     # "City, Region, 4 minutes ago, away from home, 3900 km out."
bun LIFEOS/LOCATION/Location.ts sync             # what the workflow runs
bun LIFEOS/LOCATION/Location.ts health           # the Worker's /health
bun LIFEOS/LOCATION/Location.ts pair             # texts your own line a one-time enrollment link for the iPhone (also: enroll); a link that still works is not sent again unless you add --again
bun LIFEOS/LOCATION/Location.ts rotate read      # new Mac bearer into the Keychain; old one revoked
bun LIFEOS/LOCATION/Location.ts rotate write     # ends the phone's enrolled key and old bearer; a new Overland setup link to the clipboard, never stdout
```

## Setting up the phone

1. Install Here on the iPhone and allow location **Always**. An install without it uses Overland, below.
2. Set `d1_tool` in `USER/LOCATION/config.json` to a CLI that runs as `<tool> d1 query <database-id> --sql <sql>` (no such tool ships with LifeOS; without it `pair` and `rotate` stop and name the setting), then run `Location.ts pair`. It stores the hash of a one-time code and texts the principal's own line a link (`/enroll/<code>`, single use, 15 minutes). Opening it on the iPhone opens Here, which makes its key and enrolls. No bearer is minted and no key travels in a message; a message preview of the link spends nothing.
3. The screen reads "Paired" and "Sending" within seconds. There is nothing else to set.

## New, replaced or restored iPhone

The phone's key never leaves the Secure Enclave it was made in, so nothing carries over to another phone, a restore from backup included: Here opens showing "Not paired with LifeOS" and sends nothing until that phone enrolls.

1. Update Here to the current TestFlight build on the new phone.
2. Run `Location.ts pair` (the principal can ask the DA for it from any channel) and open the texted link on the phone within 15 minutes.
3. The screen reads "Paired" within seconds, and every point that waited on the phone is sent.

The old phone keeps working until the new one enrolls, and stops being accepted the moment it does. The alert for a quiet phone names this cause and this fix, so a switch that nobody mentioned still ends in the right step.

Without Here: install Overland, run `Location.ts rotate write`, paste the setup link from the clipboard into Safari on the phone, and in Overland set Continuous Tracking Mode to **Both**, Desired Accuracy to **100 m** and Send Interval to **5 minutes**.

## Lost phone or leaked token

Enroll the replacement phone with `Location.ts pair`: the lost phone's key stops working the moment the new one enrolls. With no replacement yet, run `Location.ts rotate write`, which ends the enrolled key and any phone bearer at once. If the Mac is in doubt, run `rotate read`. The trail on the Worker ages out within seven days.
