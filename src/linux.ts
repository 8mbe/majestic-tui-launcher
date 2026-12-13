import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Backend } from "./backend";
import { executableDirectory, launchDetached, runCommand, runWithDetachOnAbort, type RunCommandResult, type RunProcessResult } from "./openiv";

export type LinuxOptions = {
  launcher?: string;
  windowsBun?: string;
  winePrefix?: string;
  proton?: string;
  compatData?: string;
  steamRoot?: string;
  gta?: string;
};

function readable(directory: string) {
  try { return readdirSync(directory); } catch { return []; }
}

function findInstallation(prefix: string) {
  const users = join(prefix, "drive_c", "users");
  const candidates = [
    ...readable(users).flatMap(user => [
      join(users, user, "AppData", "Local", "Programs", "Majestic Launcher"),
      join(users, user, "AppData", "Local", "MajesticLauncher"),
    ]),
    join(prefix, "drive_c", "Program Files", "Majestic Launcher"),
    join(prefix, "drive_c", "Program Files (x86)", "Majestic Launcher"),
  ];
  return candidates.find(folder => existsSync(join(folder, "resources", "app.asar")));
}

function driveMapper(prefix: string) {
  const devices = join(prefix, "dosdevices");
  const drives = new Map([["C:", realpathSync(join(prefix, "drive_c"))]]);
  for (const entry of readable(devices)) {
    if (!/^[a-z]:$/i.test(entry)) continue;
    try { drives.set(entry.toUpperCase(), realpathSync(join(devices, entry))); } catch {}
  }
  const candidates = [...drives].sort(([, first], [, second]) => second.length - first.length);
  return (path: string) => {
    if (/^[a-z]:[\\/]/i.test(path)) return path;
    const absolute = realpathSync(resolve(path));
    for (const [letter, root] of candidates) {
      const suffix = relative(root, absolute);
      if (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep)) {
        return letter + "\\" + suffix.replaceAll("/", "\\");
      }
    }
    throw new Error(`The Wine prefix does not map this path to a drive: ${absolute}`);
  };
}

export function linuxPrefix(options: LinuxOptions) {
  const protonOption = options.proton ?? (options.winePrefix ? undefined : process.env.MAJESTIC_PROTON);
  const compatOption = options.compatData ?? process.env.STEAM_COMPAT_DATA_PATH;
  const wineOption = options.winePrefix ?? process.env.WINEPREFIX;
  if (protonOption && !compatOption) throw new Error("Pass --compat-data for the Proton prefix.");
  if (protonOption && options.winePrefix) throw new Error("Use --compat-data with Proton or --wine-prefix with Wine.");
  if (!protonOption && options.compatData) throw new Error("Pass --proton to use --compat-data.");
  const compatData = compatOption && resolve(compatOption);
  const prefix = protonOption ? join(compatData!, "pfx") : resolve(wineOption ?? join(homedir(), ".wine"));
  if (!existsSync(join(prefix, "drive_c"))) throw new Error(`Initialize the GTA V prefix before using it: ${prefix}`);
  return { protonOption, compatData, prefix };
}

export function linuxLaunch(options: LinuxOptions) {
  const { protonOption, compatData, prefix } = linuxPrefix(options);
  const windowsBun = resolve(options.windowsBun ?? process.env.MAJESTIC_WINDOWS_BUN ??
    join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "majestic-tui", "bun.exe"));
  if (!existsSync(windowsBun)) throw new Error("Pass --wine-bun with the path to Windows x64 bun.exe.");
  const launcher = options.launcher ?? findInstallation(prefix);
  if (!launcher) throw new Error("Majestic was not found in this prefix. Use --launcher with its local installation folder.");
  const mapPath = driveMapper(prefix);
  const installation = mapPath(/\.exe$/i.test(launcher)
    ? (/^[a-z]:/i.test(launcher) ? win32.dirname(launcher) : dirname(resolve(launcher))) : launcher);
  const worker = mapPath(fileURLToPath(new URL("./worker.ts", import.meta.url)));
  const env: NodeJS.ProcessEnv = { ...process.env, WINEDEBUG: process.env.WINEDEBUG ?? "-all" };
  let runner = [process.env.MAJESTIC_WINE ?? "wine"];
  if (protonOption) {
    const absoluteProton = resolve(protonOption);
    const executable = basename(absoluteProton) === "proton" ? absoluteProton : join(absoluteProton, "proton");
    if (!existsSync(executable)) throw new Error(`Proton executable not found: ${executable}`);
    const steamRoot = options.steamRoot ?? process.env.STEAM_COMPAT_CLIENT_INSTALL_PATH ??
      [join(homedir(), ".local", "share", "Steam"), join(homedir(), ".steam", "steam")].find(existsSync);
    if (!steamRoot) throw new Error("Pass --steam-root with the Steam installation directory.");
    Object.assign(env, {
      STEAM_COMPAT_CLIENT_INSTALL_PATH: resolve(steamRoot),
      STEAM_COMPAT_DATA_PATH: compatData,
      ...(options.gta && !/^[a-z]:/i.test(options.gta) ? { STEAM_COMPAT_INSTALL_PATH: resolve(options.gta) } : {}),
      ...(basename(compatData!) === "271590" ? { SteamAppId: "271590", SteamGameId: "271590" } : {}),
    });
    delete env.WINEPREFIX;
    runner = [executable, "run"];
  } else {
    Object.assign(env, { WINEPREFIX: prefix });
  }
  const prefixRunner = protonOption ? [runner[0], "runinprefix"] : [runner[0]];
  const preparePrefixCommand = (exePath: string) => {
    const windowsPath = /^[a-z]:[\\/]/i.test(exePath);
    if (!windowsPath && !existsSync(exePath)) throw new Error(`Executable not found: ${exePath}`);
    if (!protonOption && !Bun.which(prefixRunner[0])) throw new Error(`Wine executable not found: ${prefixRunner[0]}`);
    const cwd = windowsPath ? prefix : executableDirectory(exePath, prefix);
    return { command: [...prefixRunner, mapPath(exePath)], cwd };
  };
  return {
    mapPath,
    command: [...runner, mapPath(windowsBun), "--smol", worker, installation],
    env,
    cwd: prefix,
    stopPrefix: (onForce: () => void) => stopPrefix(prefix, runner, env, onForce),
    openInPrefix: async (exePath: string, extraEnv?: NodeJS.ProcessEnv) => {
      const { command, cwd } = preparePrefixCommand(exePath);
      await launchDetached(command[0], command.slice(1), { env: extraEnv ? { ...env, ...extraEnv } : env, cwd });
    },
    runInPrefix: async (exePath: string, signal?: AbortSignal): Promise<RunProcessResult> => {
      const { command, cwd } = preparePrefixCommand(exePath);
      return await runWithDetachOnAbort(command, { env, cwd, signal });
    },
    runCommandInPrefix: async (args: string[], signal?: AbortSignal): Promise<RunCommandResult> => {
      if (!protonOption && !Bun.which(prefixRunner[0])) throw new Error(`Wine executable not found: ${prefixRunner[0]}`);
      return await runCommand([...prefixRunner, ...args], { env, cwd: prefix, signal });
    },
  };
}

function resolveReal(path: string) {
  const absolute = resolve(path);
  try { return realpathSync(absolute); } catch { return absolute; }
}

function readProcessStat(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return undefined;
    const fields = stat.slice(closeParen + 2).split(" ");
    const state = fields[0];
    const ppid = Number(fields[1]);
    return { state, ppid: Number.isInteger(ppid) ? ppid : 0 };
  } catch {
    return undefined;
  }
}

function ancestorPids(startPid: number) {
  const seen = new Set<number>([startPid]);
  let current = startPid;
  while (current > 1) {
    const info = readProcessStat(current);
    if (!info || info.ppid <= 0 || seen.has(info.ppid)) break;
    seen.add(info.ppid);
    current = info.ppid;
  }
  return seen;
}

function readEnviron(pid: number) {
  let raw: Buffer;
  try { raw = readFileSync(`/proc/${pid}/environ`); } catch { return undefined; }
  const result: Record<string, string> = {};
  let start = 0;
  for (let i = 0; i <= raw.length; i++) {
    if (i < raw.length && raw[i] !== 0) continue;
    if (i > start) {
      const entry = raw.subarray(start, i).toString("utf8");
      const equals = entry.indexOf("=");
      if (equals > 0) result[entry.slice(0, equals)] = entry.slice(equals + 1);
    }
    start = i + 1;
  }
  return result;
}

function readCmdline(pid: number) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

type PrefixProcess = { pid: number; isServer: boolean };

function findPrefixProcesses(options: {
  prefix: string;
  compatData?: string;
  winePath: string;
  serverPath: string;
  proton: boolean;
}): PrefixProcess[] {
  const prefixReal = resolveReal(options.prefix);
  const compatDataReal = options.compatData ? resolveReal(options.compatData) : undefined;
  const wineReal = resolveReal(options.winePath);
  const serverReal = resolveReal(options.serverPath);
  const protonDir = options.proton ? dirname(wineReal) : undefined;
  const uid = process.getuid?.();
  const excluded = ancestorPids(process.pid);
  const matches: PrefixProcess[] = [];

  for (const entry of readable("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (excluded.has(pid)) continue;
    if (uid !== undefined) {
      try { if (statSync(`/proc/${pid}`).uid !== uid) continue; } catch { continue; }
    }
    const stat = readProcessStat(pid);
    if (!stat || stat.state === "Z" || stat.state === "X") continue;
    const environ = readEnviron(pid);
    if (!environ) continue;

    const envPrefix = environ.WINEPREFIX ? resolveReal(environ.WINEPREFIX) : undefined;
    const envCompat = environ.STEAM_COMPAT_DATA_PATH ? resolveReal(environ.STEAM_COMPAT_DATA_PATH) : undefined;
    const matchesEnv = envPrefix !== undefined
      ? envPrefix === prefixReal
      : envCompat !== undefined
        ? (compatDataReal !== undefined ? envCompat === compatDataReal : resolveReal(join(envCompat, "pfx")) === prefixReal)
        : undefined;
    if (matchesEnv === false) continue;

    let exeLink: string;
    try { exeLink = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ""); } catch { continue; }
    const exeBase = basename(exeLink);
    const exeReal = resolveReal(exeLink);

    const isServer = exeBase === "wineserver" || exeReal === serverReal;
    const isWineBinary = isServer ||
      /^wine(64)?(-preloader)?$/i.test(exeBase) ||
      (!options.proton && exeReal === wineReal) ||
      (protonDir !== undefined && (exeReal.startsWith(join(protonDir, "files") + sep) || exeReal.startsWith(join(protonDir, "dist") + sep)));

    if (isWineBinary) {
      if (matchesEnv === true || resolveReal(join(environ.HOME || homedir(), ".wine")) === prefixReal) {
        matches.push({ pid, isServer });
      }
      continue;
    }

    if (matchesEnv === true && (exeBase === "proton" || /^python(?:\d+(?:\.\d+)*)?$/i.test(exeBase))) {
      const args = readCmdline(pid);
      const isProton = exeBase === "proton" ||
        args.slice(1, 4).some(arg => arg && !arg.startsWith("-") && (basename(arg) === "proton" || (options.proton && resolveReal(arg) === wineReal)));
      if (isProton) matches.push({ pid, isServer: false });
    }
  }
  return matches;
}

async function waitForProcessesToExit(listProcesses: () => PrefixProcess[], timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (listProcesses().length === 0) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(100);
  }
}

export async function stopPrefix(prefix: string, runner: string[], env: NodeJS.ProcessEnv, onForce: () => void) {
  const [wine, protonVerb] = runner;
  const proton = protonVerb === "run";
  const winePath = proton ? realpathSync(wine) : Bun.which(wine);
  if (!winePath) throw new Error(`Wine executable not found: ${wine}`);
  const server = proton
    ? ["files", "dist"].map(layout => join(dirname(winePath), layout, "bin", "wineserver")).find(existsSync)
    : [env.WINESERVER, join(dirname(winePath), "wineserver"), join(dirname(resolveReal(winePath)), "wineserver")]
        .find((candidate): candidate is string => Boolean(candidate) && Boolean(Bun.which(candidate!)));
  if (!server || !Bun.which(server)) throw new Error("Could not find the wineserver for the configured Wine or Proton build.");

  const listProcesses = () => findPrefixProcesses({
    prefix,
    compatData: env.STEAM_COMPAT_DATA_PATH,
    winePath,
    serverPath: server,
    proton,
  });

  const options = {
    env: { ...env, WINEPREFIX: prefix },
    cwd: prefix,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  } as const;
  async function runServer(arg: string, signal: AbortSignal) {
    const child = Bun.spawn([server!, arg], { ...options, signal });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (signal.aborted) return undefined;
    if (code !== 0 && (code !== 1 || arg === "-w" || stderr.trim())) {
      throw new Error(stderr.trim() || `wineserver ${arg} failed with exit code ${code}.`);
    }
    return code;
  }

  // Signal zero checks the wineserver for this prefix without starting it.
  const running = await runServer("-k0", AbortSignal.timeout(5_000));
  if (running === undefined) throw new Error("Timed out checking whether the Wine prefix is running.");
  if (running === 1 && listProcesses().length === 0) return "already-stopped";

  if (running === 0) {
    const shutdown = Bun.spawn(
      [wine, ...(proton ? ["runinprefix"] : []), "wineboot.exe", "--end-session", "--shutdown", "--force"],
      { ...options, stderr: "ignore" },
    );
    let stoppedCleanly = false;
    try {
      if (await runServer("-w", AbortSignal.timeout(10_000)) === 0) {
        stoppedCleanly = await waitForProcessesToExit(listProcesses, 1_500);
      }
    } finally {
      if (shutdown.exitCode === null) shutdown.kill();
    }
    if (stoppedCleanly && await runServer("-k0", AbortSignal.timeout(2_000)) === 1) return "stopped";
  }

  onForce();
  // wineserver -k sends SIGINT first so wineserver kills all client processes before exiting.
  // Passing -k9 would SIGKILL only wineserver itself and leave its client processes running.
  const killed = await runServer("-k", AbortSignal.timeout(10_000));
  if (killed === 0) {
    await runServer("-w", AbortSignal.timeout(5_000));
  }
  const exitedAfterKill = await waitForProcessesToExit(listProcesses, 500);
  let killedRemaining = false;
  if (!exitedAfterKill || killed === undefined || await runServer("-k0", AbortSignal.timeout(2_000)) !== 1) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const remaining = listProcesses();
      if (remaining.length > 0) {
        killedRemaining = true;
        // Kill client/wrapper processes first, then wineserver if still present.
        for (const proc of remaining) {
          if (proc.isServer) continue;
          try { process.kill(proc.pid, "SIGKILL"); } catch {}
        }
        for (const proc of remaining) {
          if (!proc.isServer) continue;
          try { process.kill(proc.pid, "SIGKILL"); } catch {}
        }
      }
      const serverState = await runServer("-k0", AbortSignal.timeout(1_000));
      if (serverState === 0) {
        killedRemaining = true;
        await runServer("-k", AbortSignal.timeout(2_000));
      }
      if (serverState === 1 && listProcesses().length === 0) break;
      await Bun.sleep(100);
    }
  }

  const finalServer = await runServer("-k0", AbortSignal.timeout(5_000));
  if (finalServer !== 1 || listProcesses().length > 0) {
    throw new Error("The Wine prefix did not stop.");
  }
  return killed === 0 || killedRemaining ? "killed" : "stopped";
}

type Launch = ReturnType<typeof linuxLaunch>;
type Reply = { ready: true | string } | { fatal: string } | { event: string; value: unknown } |
  { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };

async function openWorker(configuration: Launch, checkOnly = false) {
  const key = randomBytes(32).toString("hex");
  const ready = Promise.withResolvers<true | string>();
  const events = new EventEmitter();
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
  const sockets = new Set<Socket>();
  let socket: Socket | undefined;
  let nextId = 0;
  let failure: Error | undefined;
  let detached = false;
  let diagnostics = "";

  function fail(error: Error) {
    if (failure || detached) return;
    failure = error;
    clearTimeout(startupTimer);
    ready.reject(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  function accept(response: Reply) {
    if ("ready" in response) { clearTimeout(startupTimer); ready.resolve(response.ready); return; }
    if ("fatal" in response) { fail(new Error(response.fatal)); return; }
    if ("event" in response) { events.emit(response.event, response.value); return; }
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    if (response.ok) request.resolve(response.value);
    else request.reject(new Error(response.error));
  }

  const listener = createServer(connection => {
    sockets.add(connection);
    connection.setTimeout(5_000, () => connection.destroy());
    connection.on("error", () => {});
    connection.once("close", () => {
      sockets.delete(connection);
      if (socket === connection) fail(new Error("The Windows game backend disconnected."));
    });
    const lines = createInterface({ input: connection, crlfDelay: Infinity, terminal: false });
    lines.on("line", line => {
      try {
        const response = JSON.parse(line);
        if (socket !== connection) {
          if (socket || response.key !== key) { connection.destroy(); return; }
          socket = connection;
          connection.setTimeout(0);
          listener.close();
          for (const other of sockets) if (other !== connection) other.destroy();
          return;
        }
        accept(response as Reply);
      } catch {
        connection.destroy();
      }
    });
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not start the local launcher bridge.");
  const env = { ...configuration.env, MAJESTIC_TUI_WORKER_KEY: key, MAJESTIC_TUI_WORKER_PORT: String(address.port) };
  let child: Bun.Subprocess<"ignore", "ignore", "pipe">;
  try {
    child = Bun.spawn([...configuration.command, ...(checkOnly ? ["doctor"] : [])],
      { env, cwd: configuration.cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  } catch (error) {
    listener.close();
    throw error;
  }
  const startupTimer = setTimeout(() => fail(new Error("The Windows game backend timed out during startup.")), 60_000);
  const errors = child.stderr.getReader();
  void (async () => {
    const decoder = new TextDecoder();
    while (!detached) {
      const { value, done } = await errors.read();
      if (done) break;
      diagnostics = (diagnostics + decoder.decode(value, { stream: true })).slice(-2048);
    }
  })().catch(() => {});
  void child.exited.then(code => {
    // Let queued socket data, including the closing reply, arrive first.
    if (socket) return;
    const last = diagnostics.trim().split("\n").at(-1)?.trim();
    fail(new Error(last ? `The Windows game backend exited (${code}). ${last}` : `The Windows game backend exited (${code}).`));
  });

  async function request<T>(method: string, args?: [string, unknown?]): Promise<T> {
    if (failure) throw failure;
    if (!socket?.writable) throw new Error("The Windows game backend is unavailable.");
    const id = ++nextId;
    const promise = Promise.withResolvers<unknown>();
    pending.set(id, promise);
    socket.write(JSON.stringify({ id, method, args }) + "\n", error => {
      if (!error) return;
      pending.delete(id);
      promise.reject(error);
    });
    return await promise.promise as T;
  }

  function detach() {
    if (detached) return;
    detached = true;
    clearTimeout(startupTimer);
    listener.close();
    for (const connection of sockets) connection.destroy();
    void errors.cancel().catch(() => {});
    child.unref();
  }

  return { ready: ready.promise, request, events, detach };
}

export async function linuxDoctor(launch: Launch) {
  const worker = await openWorker(launch, true);
  try { return String(await worker.ready); } finally { worker.detach(); }
}

export async function connectLinux(launch: Launch): Promise<Backend> {
  const worker = await openWorker(launch);
  try { await worker.ready; } catch (error) { worker.detach(); throw error; }
  return {
    invoke: <T>(channel: string, input?: unknown) => worker.request<T>("invoke", input === undefined ? [channel] : [channel, input]),
    subscribe<T>(channel: string, listener: (value: T) => void) {
      worker.events.on(channel, listener);
      return () => { worker.events.off(channel, listener); };
    },
    initializeFiles: () => worker.request("initializeFiles"),
    initializeMods: () => worker.request("initializeMods"),
    assertOfficialLauncherClosed: () => worker.request("assertOfficialLauncherClosed"),
    async close() {
      try { await worker.request("close"); } finally { worker.detach(); }
    },
  };
}
