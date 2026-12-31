import { afterAll, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { Writable } from "node:stream";

// Some offline Linux sandboxes reject writes to the subprocess stdin socket pair.
const stdinBlocked = process.platform === "linux" && await new Promise<boolean>(resolve => {
  const probe = childProcess.execFile(process.execPath, ["--no-env-file", "-e", "await Bun.stdin.text()"], () => resolve(false));
  probe.stdin?.on("error", error => resolve((error as NodeJS.ErrnoException).code === "EPERM"));
  probe.stdin?.end("probe");
});

export function offlineStdin(transport: "lastArgument" | "buffer") {
  if (!stdinBlocked) return;
  type Run = (file: string, args: string[], options: childProcess.ExecFileOptionsWithStringEncoding,
    callback: (error: childProcess.ExecFileException | null, stdout: string, stderr: string) => void) =>
    Pick<childProcess.ChildProcess, "stdin">;
  const commands: { execFile: Run } = childProcess;
  const execFile = commands.execFile;
  const spy = spyOn(commands, "execFile").mockImplementation((file, args, options, callback) => ({
    stdin: new Writable({
      write(chunk, _, done) {
        if (transport === "lastArgument") {
          execFile(file, [...args, chunk.toString()], options, callback);
        } else {
          const { error, status, signal, stdout, stderr } = childProcess.spawnSync(file, args, {
            ...options, encoding: "utf8", input: chunk,
          });
          const failure = error ?? (status === 0 ? null : Object.assign(new Error("command failed"), {
            code: status ?? undefined, signal: signal ?? undefined,
          }));
          callback(failure, stdout, stderr);
        }
        done();
      },
    }),
  }));
  afterAll(() => spy.mockRestore());
}
