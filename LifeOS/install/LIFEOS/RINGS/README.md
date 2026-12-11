# Rings

Security Rings decide how much of LifeOS a person or a conversation can reach. There are four rings: 0 is you, 1 is your inner circle, 2 is people you know, and 3 is everyone and everything else. Each ring holds its members and one policy (what they can ask about, which skills and data are in reach, which actions they may take, which model lane answers them, and the daily caps). A conversation takes the highest ring among its members, and anything the engine cannot place, or any error while placing it, is Ring 3.

The design, what is built today and what is not: [Security Rings](../DOCUMENTATION/SecurityRings/SecurityRingsSystem.md).

## Files

| File | What it does |
|---|---|
| `policy.ts` | The engine. Parses and validates the four ring files, resolves a phone number or email to a ring, and computes a conversation's ring. Holds no identity. |
| `Rings.ts` | The command line over the engine. Prints names and counts, never a phone number or email. |
| `grant.ts` | A pure model of approvals: an Ask for a must-ask action, and the Grant a Ring 0 answer mints. It has no store and no caller yet. |
| `templates/ring-0.yaml` to `ring-3.yaml` | Empty ring files with every section, to copy and fill in. |

## Set up

Copy the four templates to `LIFEOS/USER/SECURITY/RINGS/` and fill in your members. A member is a name plus one or more People record ids, so every phone and email a person has lands in the same ring. Set `LIFEOS_RINGS_DIR` to read a different folder.

## Run it

```bash
bun LIFEOS/RINGS/Rings.ts validate [--json]            # all four files present, every section, nobody in two rings
bun LIFEOS/RINGS/Rings.ts list [--json]                # each ring's members, pending names and skills
bun LIFEOS/RINGS/Rings.ts resolve <handle> [--json]    # the ring a phone or email belongs to (3 when unknown)
bun LIFEOS/RINGS/Rings.ts conversation <handle>...     # the ring of a conversation with these members
bun LIFEOS/RINGS/Rings.ts relay [--apply] [--json]     # compare Relay's allowed-sender lists with the rings
```

With no command, `Rings.ts` prints its usage. `validate` exits 1 when a ring file is missing, malformed, or lists a person twice, or names a People id that matches no record.

`relay` is a dry run unless you add `--apply`. Applying rewrites only Relay's `chatFrom` list, which is Ring 1. Ring 0 is checked against Relay's `allowFrom` and its pinned copy and is never written. It exits 1 when Ring 0 and `allowFrom` disagree.

## Rules the engine keeps

- Rings hold their members; no person record carries a ring field.
- A handle shared by two people never gains trust: the highest ring among the records carrying it is used, and a handle with no record is Ring 3.
- It fails closed. A missing or invalid ring file makes the loader throw, and callers treat that as Ring 3 for everyone.

## What it reads and writes

It reads the ring files, the People records and, for `relay`, Relay's config. Only `relay --apply` writes: Relay's `chatFrom` (file mode kept) and one Replay row recording the counts.
