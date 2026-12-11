---
provenance: template
---

# USER/ — Your Identity Layer

This directory holds everything LifeOS knows about you: identity, voice,
goals, projects, work context. Your identity files and Preferences are loaded at every session start
by the `lifeos` launcher (`LIFEOS/TOOLS/StartupContext.ts`), and the
rest loads on demand, so the DA boots aware of who you are and what
you're working on.

See the Identity guide at `LIFEOS/DOCUMENTATION/Setup/Identity.md` for the
scaffold paths, what loads at startup, and how to fill in the files.

## Bootstrap

Files arrive as scaffolds. Run `/interview` to populate them with your
real answers. The interview is incremental — you can stop and resume.

## Privacy

Everything in this directory is **private** and never ships in any LifeOS
release. The release builder
deletes the entire `USER/` tree from staging and overlays generic
scaffolds in its place.
