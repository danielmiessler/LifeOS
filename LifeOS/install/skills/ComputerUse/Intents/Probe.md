# Probe

Prove the Claude vision leg works on this machine before trusting it with a mission.

## Ideal State

- The probe verdict comes from a real headless TextEdit run whose typed and saved file passes the verifier's `test -f`.
- The saved JSONL event stream shows at least one `cu_action` line.
- If the run cannot start (no window for the target, TCC refused, `claude` not logged in), the report says so and the ISA records the vision leg as unavailable.

## Anti-criteria

- No special path: the probe never skips the deny scan, caps, or verifier any mission runs under.
- No pretending: when the run cannot start, the vision leg is never reported or recorded as available.
- The macOS Screen Recording or Accessibility approval for Interceptor's bridge is never given by anyone but the principal; they are told before the probe starts, and it waits for their approval.

## Tool contract

```bash
cd ~/.claude && bun skills/ComputerUse/Tools/Probe.ts --app TextEdit \
  --task "type hello and save to ~/Downloads/cu-probe.txt"
```

`Probe.ts` wraps `Run.ts` with the TextEdit task, captures stdout JSONL to `~/Downloads/cu-probe.jsonl`, and verifies with `test -f ~/Downloads/cu-probe.txt`. `--dry-run` checks the deny scan and prints the spawn without driving anything.
