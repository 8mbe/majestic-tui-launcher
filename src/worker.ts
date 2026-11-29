import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { connect, doctor } from "./backend";

const eventChannels = ["game:state", "downloads:progress", "downloads:complete", "mods:progress", "gamefolder:migration-progress"];
type Request = { id: number; method: string; args?: [string, unknown?] };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

async function run(installation: string) {
  const key = process.env.MAJESTIC_TUI_WORKER_KEY;
  const port = Number(process.env.MAJESTIC_TUI_WORKER_PORT);
  if (!key || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Start this worker through Majestic TUI.");

  const socket = createConnection({ host: "127.0.0.1", port });
  socket.on("error", () => {});
  await once(socket, "connect");
  delete process.env.MAJESTIC_TUI_WORKER_KEY;
  delete process.env.MAJESTIC_TUI_WORKER_PORT;
  const respond = (value: object) => { if (socket.writable) socket.write(JSON.stringify(value) + "\n"); };
  const lines = createInterface({ input: socket, crlfDelay: Infinity, terminal: false });
  respond({ key });
  try {
    if (Bun.argv[3] === "doctor") { respond({ ready: await doctor(installation) }); return; }
    const app = await connect(installation);
    const subscriptions = eventChannels.map(channel => app.subscribe(channel, value => respond({ event: channel, value })));
    const pending = new Set<Promise<void>>();
    let closeId: number | undefined;

    function dispatch({ method, args }: Request) {
      switch (method) {
        case "invoke": {
          if (!args || typeof args[0] !== "string") throw new Error("Invalid launcher operation.");
          return app.invoke(args[0], args[1]);
        }
        case "initializeFiles": return app.initializeFiles();
        case "initializeMods": return app.initializeMods();
        case "assertOfficialLauncherClosed": return app.assertOfficialLauncherClosed();
        default: throw new Error("Unknown backend request.");
      }
    }

    try {
      respond({ ready: true });
      if (!socket.destroyed) {
        for await (const line of lines) {
          const request: Request = JSON.parse(line);
          if (!Number.isSafeInteger(request.id)) continue;
          if (request.method === "close") { closeId = request.id; break; }
          const result = Promise.resolve().then(() => dispatch(request)).then(
            value => respond({ id: request.id, ok: true, value }),
            error => respond({ id: request.id, ok: false, error: message(error) }),
          );
          pending.add(result);
          void result.finally(() => pending.delete(result));
        }
      }
    } finally {
      if (closeId === undefined && pending.size) {
        await Promise.allSettled(["game:cancel", "gamefolder:migration-cancel", "mods:cancel"].map(channel => app.invoke(channel)));
      }
      await Promise.allSettled(pending);
      for (const unsubscribe of subscriptions) unsubscribe();
      await app.close();
    }
    if (closeId !== undefined) respond({ id: closeId, ok: true });
  } catch (error) {
    respond({ fatal: message(error) });
    process.exitCode = 1;
  } finally {
    lines.close();
    socket.end();
  }
}

await run(Bun.argv[2] ?? "").catch(error => {
  console.error(message(error));
  process.exitCode = 1;
});
