/**
 * Example Pulse Module
 *
 * Copy this file and rename it to create your own module. Pulse loads modules
 * from a fixed list in pulse.ts, so a new file is never picked up on its own.
 * Wiring one takes three edits (LIFEOS/DOCUMENTATION/Pulse/PulseSystem.md,
 * "Adding a Dashboard Page"):
 *   1. pulse.ts: import and start it in loadModules(), and add a route block
 *      for /api/<name> before the observability /api/* catch-all.
 *   2. lib/modules.ts: give it an on/off key in MODULE_DEFAULTS. PULSE.toml
 *      [modules] only switches a module pulse.ts already loads.
 *   3. For a page: the page under Observability/src/app/ and its nav entry.
 * Pulse imports no code from the USER tree. A static page needs no module at
 * all: drop it in LIFEOS/USER/PULSE/pages/ and it is served at /p (public
 * issue #2344, @AntSentry).
 *
 * A module must export: start(), stop(), health(), and handleRequest()
 */

const MODULE_NAME = "example"

interface ModuleState {
  running: boolean
  startedAt: Date | null
}

const state: ModuleState = {
  running: false,
  startedAt: null,
}

export async function start(): Promise<void> {
  console.log(`[${MODULE_NAME}] Starting...`)
  state.running = true
  state.startedAt = new Date()

  // Initialize your module here
  // Example: set up watchers, connect to services, start polling

  console.log(`[${MODULE_NAME}] Started`)
}

export async function stop(): Promise<void> {
  console.log(`[${MODULE_NAME}] Stopping...`)
  state.running = false

  // Clean up resources here
  // Example: close connections, stop watchers, flush buffers

  console.log(`[${MODULE_NAME}] Stopped`)
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return {
    status: state.running ? "healthy" : "stopped",
    details: {
      uptime: state.startedAt
        ? Math.floor((Date.now() - state.startedAt.getTime()) / 1000)
        : 0,
    },
  }
}

/**
 * Handle an HTTP request routed to your module. pulse.ts calls this from the route block you add
 * for /api/{module_name}, passing the request and the full pathname. Answer null for a path that
 * is not yours so pulse.ts keeps routing.
 */
export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  if (pathname === `/api/${MODULE_NAME}/status` && req.method === "GET") {
    return Response.json(health())
  }

  if (pathname.startsWith(`/api/${MODULE_NAME}`)) {
    return Response.json({ error: "Not found" }, { status: 404 })
  }

  return null
}
