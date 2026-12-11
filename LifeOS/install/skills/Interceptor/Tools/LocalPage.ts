#!/usr/bin/env bun
/**
 * LocalPage — opens a local HTML file in the Interceptor test tab, which refuses `file://` ("Cannot navigate to a file
 * URL without local file access"). The file's own folder is served on 127.0.0.1 for the length of one run, by a child
 * process: Viewport talks to the browser through blocking CLI calls, so a server on its own event loop would never answer.
 *
 * The child serves only that folder (paths are dereferenced with realpath before the boundary check, so a symlink
 * cannot lead out of it), checks requests against the emitted loopback origin, and exits when its parent's pipe closes.
 *
 *   import { serveFilePage } from "./LocalPage";   const page = await serveFilePage(url); … page.stop();
 *   bun LocalPage.ts serve <file>                  (the child; prints "PORT <n>" once listening)
 */
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface LocalPage { url: string; stop: () => void }

/** The path a request names, or null when it is missing, not a file, or outside the served folder. */
export function resolveInside(root: string, requestPath: string): string | null {
  let target: string;
  try { target = realpathSync(join(root, decodeURIComponent(requestPath))); } catch { return null; }
  if (target !== root && !target.startsWith(root + sep)) return null;
  try { return statSync(target).isFile() ? target : null; } catch { return null; }
}

/** Serves a file: URL's folder on loopback and returns the http URL that shows the same page; any other URL passes through. */
export async function serveFilePage(url: string, timeoutMs = 10_000): Promise<LocalPage> {
  if (/^(\/|\.{1,2}\/|~\/)/.test(url)) url = pathToFileURL(url.replace(/^~\//, `${process.env.HOME}/`)).href; // a bare path is a local file too
  if (!/^file:/i.test(url)) return { url, stop: () => {} };
  const u = new URL(url);
  const path = realpathSync(fileURLToPath(u));
  if (!statSync(path).isFile()) throw new Error(`LocalPage: ${path} is not a file`);
  const child = Bun.spawn([process.execPath, import.meta.path, "serve", path], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const stop = () => { try { child.stdin.end(); } catch { /* already closed */ } child.kill(); };
  const reader = child.stdout.getReader();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (!/PORT \d+\n/.test(buf)) {
    if (Date.now() > deadline) { stop(); throw new Error(`LocalPage: no server for ${path} within ${timeoutMs} ms`); }
    const chunk = await Promise.race([reader.read(), Bun.sleep(250).then(() => null)]);
    if (chunk === null) continue;
    if (chunk.done) { stop(); throw new Error(`LocalPage: the server for ${path} exited before listening (code ${await child.exited})`); }
    buf += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  const port = Number(buf.match(/PORT (\d+)/)![1]);
  return { url: `http://127.0.0.1:${port}/${encodeURIComponent(basename(path))}${u.search}${u.hash}`, stop };
}

export function localPageResponse(root: string, req: Request, expectedHost: string): Response {
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  if (req.headers.get("host") !== expectedHost ||
      (origin !== null && origin !== `http://${expectedHost}`) ||
      (site !== null && site !== "same-origin" && site !== "none")) {
    return new Response("forbidden", { status: 403 });
  }
  const target = resolveInside(root, new URL(req.url).pathname);
  return target ? new Response(Bun.file(target)) : new Response("not found", { status: 404 });
}

if (import.meta.main && process.argv[2] === "serve") {
  const root = dirname(realpathSync(process.argv[3]!));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, running) { return localPageResponse(root, req, `127.0.0.1:${running.port}`); },
  });
  process.stdout.write(`PORT ${server.port}\n`);
  // The parent holds our stdin; when it goes, for any reason, so do we.
  for await (const _ of Bun.stdin.stream()) { /* drain */ }
  server.stop(true);
  process.exit(0);
}
