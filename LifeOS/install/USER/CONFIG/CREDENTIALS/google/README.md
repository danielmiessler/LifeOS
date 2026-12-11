---
provenance: template
---

# Google credentials

The calendar and mail integrations read one credential file per Google account here. Each file holds `client_id`, `client_secret` and `refresh_token`.

Follow the [Google setup guide](../../../../DOCUMENTATION/Setup/Google.md) to create an OAuth client and mint the first mailbox credential with `LIFEOS/TOOLS/GoogleMailboxAuth.ts`. Keep the original OAuth client download as `client_secret.json` for YouTube and Ads, and save the flat copy as `seed.oauth.json` for mailbox authorization. The mailbox scan skips both client files.

Which credential a tool uses when none is named on the command line, in order:

1. `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE`.
2. `integrations.google.credentialsFile` in `LIFEOS_CONFIG.toml`.
3. `credentials.json` in this directory, if it exists.
4. The only credential file here. With several and none of the above set, the tool stops and asks you to name one. A scheduled job must carry the variable in its own launchd plist.

Your OAuth client and account credential files stay in your private USER tree.
