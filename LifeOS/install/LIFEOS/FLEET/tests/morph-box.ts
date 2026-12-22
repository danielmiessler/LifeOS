// Preload for the staged supervisor. Replace the two sockets with files so no listener or network is needed.
import { spyOn } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const run = process.argv[2]!;
const file = (name: string) => join(run, name);
async function read(name: string) {
  for (let i = 0; i < 500; i++) {
    if (existsSync(file(name))) return readFileSync(file(name), "utf8");
    await Bun.sleep(10);
  }
  throw new Error("missing " + name);
}

spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
  const req = new Request(url, init);
  writeFileSync(file("post.tmp"), JSON.stringify({ url, headers: Object.fromEntries(req.headers), body: await req.text() }));
  renameSync(file("post.tmp"), file("post"));
  return new Response(await read("reply"), { headers: { "content-type": "text/event-stream" } });
}) as typeof fetch);

spyOn(Bun, "serve").mockImplementation(options => {
  const server = { port: 38381, timeout() {}, stop() {} } as unknown as Bun.Server<unknown>;
  const handle = options.fetch as (r: Request, s: typeof server) => Promise<Response>;
  void (async () => {
    // Read the real exec argv/environment captured by the fake codex, including the TOML header mapping.
    const [grant, ...argv] = (await read("exec")).trim().split("\n");
    const config = Bun.TOML.parse(argv.filter((s, i) => argv[i - 1] === "-c" && s.startsWith("model_provider")).join("\n")) as {
      model_provider: string; model_providers: Record<string, { base_url: string; wire_api: string; env_http_headers: Record<string, string> }>;
    };
    const provider = config.model_providers[config.model_provider]!;
    const vendor = config.model_provider;
    if (provider.wire_api !== "responses" || provider.env_http_headers["x-fleet-grant"] !== `FLEET_${vendor.toUpperCase()}_GRANT`
      || provider.base_url !== `http://127.0.0.1:38381/${vendor}/v1`) throw new Error("bad Codex provider");
    const req = new Request(provider.base_url + "/responses", { method: "POST", headers: { "x-fleet-grant": grant! },
      body: JSON.stringify({ model: argv[argv.indexOf("--model") + 1], stream: true, input: "brief" }) });
    const response = await handle(req, server);
    if (!response.ok) throw new Error("relay refused the request");
    writeFileSync(file("final.txt"), await response.text());
  })();
  return server;
});
