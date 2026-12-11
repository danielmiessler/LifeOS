# observability

The Pulse Observability dashboard. It is a Next.js 15 static export, built and served by the Pulse server.

To install dependencies:

```bash
bun install
```

To build the UI (writes `out/`, which Pulse serves):

```bash
bun run build
```

To work on the UI with live reload (port 3333):

```bash
bun run dev
```

`observability.ts` is a route module that `LIFEOS/PULSE/pulse.ts` imports and calls for the `/api/*` routes; it does not start a server of its own.