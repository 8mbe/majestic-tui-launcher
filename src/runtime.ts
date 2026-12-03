import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import { dlopen, ptr, read, toArrayBuffer } from "bun:ffi";
import { Readable } from "node:stream";

export const version = "6.3.25";
export const exeName = "Majestic Launcher.exe";

let paths: { installation: string; profile: string; roaming: string; backendVersion: string };
export function configure(installation: string, profile: string, roaming: string, backendVersion: string) {
  paths = { installation, profile, roaming, backendVersion };
  Object.defineProperty(process, "resourcesPath", { value: join(installation, "resources"), configurable: true });
}

export const app = {
  isPackaged: true,
  getVersion: () => paths.backendVersion,
  getAppPath: () => paths.installation,
  getPath(name: string) {
    switch (name) {
      case "appData": return paths.roaming;
      case "userData": return paths.profile;
      case "logs": return join(paths.profile, "logs");
      case "exe": return join(paths.installation, exeName);
      case "temp": return tmpdir();
      case "home": return homedir();
      default: throw new Error(`Unsupported app directory: ${name}`);
    }
  },
};

export class Store {
  readonly path: string;
  private state: Record<string, unknown>;
  private readonly changes = new EventEmitter();

  constructor({ name }: { name: string }) {
    this.path = join(paths.profile, `${name}.json`);
    this.state = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
  }

  get(key: string, fallback?: unknown) {
    let value: unknown = this.state;
    for (const part of key.split(".")) {
      value = value && typeof value === "object" && Object.hasOwn(value, part)
        ? (value as Record<string, unknown>)[part] : undefined;
    }
    return value === undefined ? fallback : value;
  }

  has(key: string) { return this.get(key) !== undefined; }

  set(key: string, value: unknown) {
    this.change(key, (parent, last) => { parent[last] = value; });
  }

  delete(key: string) {
    if (this.has(key)) this.change(key, (parent, last) => { delete parent[last]; });
  }

  onDidChange(key: string, listener: () => void) {
    this.changes.on(key, listener);
    return () => this.changes.off(key, listener);
  }

  private change(key: string, apply: (parent: Record<string, unknown>, last: string) => void) {
    const parts = key.split(".");
    if (parts.some(part => ["", "__proto__", "constructor", "prototype"].includes(part))) {
      throw new Error("Invalid preference name");
    }
    const updated = structuredClone(this.state);
    let parent = updated;
    for (const part of parts.slice(0, -1)) {
      const next = parent[part];
      if (!next || typeof next !== "object" || Array.isArray(next)) parent[part] = {};
      parent = parent[part] as Record<string, unknown>;
    }
    apply(parent, parts.at(-1)!);
    writeFileSync(this.path + ".tmp", JSON.stringify(updated, null, 2), { mode: 0o600 });
    renameSync(this.path + ".tmp", this.path);
    this.state = updated;
    this.changes.emit(key);
  }
}

export function openUrl(url: string) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && parsed.hostname === "127.0.0.1")) {
    throw new Error("Only HTTPS and local browser URLs are supported.");
  }
  return new Promise<void>((resolve, reject) => {
    const [command, ...args] = process.platform === "linux"
      ? ["xdg-open", parsed.href]
      : ["rundll32.exe", "url.dll,FileProtocolHandler", parsed.href];
    const child = spawn(command, args, {
      detached: true, stdio: "ignore", windowsHide: true,
    });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

class Request extends EventEmitter {
  private readonly controller = new AbortController();
  private readonly headers = new Headers();
  private readonly chunks: Buffer[] = [];
  private ended = false;

  constructor(private readonly method: string, private readonly url: string) { super(); }
  setHeader(name: string, value: string) { this.headers.set(name, value); }
  write(data: string | Uint8Array) { this.chunks.push(Buffer.from(data)); return true; }
  abort() { this.controller.abort(); this.emit("abort"); }
  end(data?: string | Uint8Array) {
    if (this.ended) return;
    this.ended = true;
    if (data !== undefined) this.write(data);
    void this.run();
  }

  private async run() {
    try {
      const response = await fetch(this.url, {
        method: this.method, headers: this.headers, signal: this.controller.signal,
        body: this.chunks.length ? new Uint8Array(Buffer.concat(this.chunks)) : undefined,
        redirect: "follow",
      });
      const stream = Readable.from(response.body ?? []);
      this.emit("response", Object.assign(stream, { statusCode: response.status, headers: response.headers.toJSON() }));
      // Some of the launcher's HEAD handlers read only the status code.
      if (stream.listenerCount("data") === 0 && stream.listenerCount("end") === 0) stream.resume();
    } catch (error) {
      if (!this.controller.signal.aborted || this.listenerCount("error") > 0) this.emit("error", error);
    }
  }
}

export const net = {
  fetch,
  request: ({ method, url }: { method: string; url: string }) => new Request(method, url),
};

const handlers = new Map<string, (event: object, input: unknown) => Promise<unknown>>();
const events = new EventEmitter();
export const ipcMain = {
  handle(channel: string, handler: (event: object, input: unknown) => Promise<unknown>) {
    if (handlers.has(channel)) throw new Error(`Duplicate handler: ${channel}`);
    handlers.set(channel, handler);
  },
};
export const BrowserWindow = {
  getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (channel: string, data: unknown) => events.emit(channel, data) } }],
};

export async function invoke<T>(channel: string, input?: unknown): Promise<T> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Unavailable operation: ${channel}`);
  const result = await handler({}, input) as { ok: true; value: T } | { ok: false; error: { code: string; message: string } };
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

export function subscribe<T>(channel: string, listener: (value: T) => void) {
  events.on(channel, listener);
  return () => events.off(channel, listener);
}

export const shell = { openExternal: openUrl };
export const protocol = {};
export const session = {};
export const screen = {};
export const clipboard = {};
export const dialog = {};
export const Menu = {};
export class NsisUpdater { constructor() { throw new Error("Update the backend with the official installer."); } }
export class ZipArchive { constructor() { throw new Error("Crash upload is unavailable in the TUI."); } }

const ignore = () => {};
// Keep the backend's own log in the TUI profile so failed joins can be diagnosed.
function writeLog(level: string, scope: string, message: unknown, details?: unknown) {
  if (!paths) return;
  const extra = details === undefined ? "" : ` ${(() => { try { return JSON.stringify(details); } catch { return String(details); } })()}`;
  try {
    mkdirSync(join(paths.profile, "logs"), { recursive: true });
    appendFileSync(join(paths.profile, "logs", "backend.log"), `[${new Date().toISOString()}] [${level}] [${scope}] ${String(message)}${extra}\n`);
  } catch {}
}
export const log = {
  transports: { file: {}, console: {} },
  initialize: ignore,
  scope: (scope: string) => ({
    debug: ignore,
    info: (message: unknown, details?: unknown) => writeLog("info", scope, message, details),
    warn: (message: unknown, details?: unknown) => writeLog("warn", scope, message, details),
    error: (message: unknown, details?: unknown) => writeLog("error", scope, message, details),
  }),
};
export const sentry = { init: ignore, captureException: ignore, flush: async () => true };
export const utilityProcess = {
  fork(file: string) {
    const messages = new EventEmitter();
    const child = Bun.spawn([process.execPath, file], {
      ipc(message) { messages.emit("message", message); },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    void child.exited.then(code => messages.emit("exit", code));
    // Electron emits Buffers, which the backend stringifies as text. Raw Uint8Arrays would print as byte lists.
    const text = (stream: ReadableStream<Uint8Array>) => Readable.from((async function* () {
      for await (const chunk of stream) yield Buffer.from(chunk);
    })());
    return Object.assign(messages, {
      stdout: text(child.stdout), stderr: text(child.stderr),
      postMessage: (data: unknown) => child.send(data), kill: () => child.kill(),
    });
  },
};

const dpapiArgs = ["ptr", "ptr", "ptr", "ptr", "ptr", "u32", "ptr"] as const;
function dpapi() {
  return dlopen("crypt32.dll", {
    CryptProtectData: { args: dpapiArgs, returns: "i32" },
    CryptUnprotectData: { args: dpapiArgs, returns: "i32" },
  }).symbols;
}
function getLocalFree() {
  return dlopen("kernel32.dll", { LocalFree: { args: ["ptr"], returns: "ptr" } }).symbols.LocalFree;
}
let crypt: ReturnType<typeof dpapi> | undefined;
let freeMemory: ReturnType<typeof getLocalFree> | undefined;

function protect(data: Uint8Array, encrypt: boolean) {
  crypt ??= dpapi();
  const localFree = freeMemory ??= getLocalFree();
  const input = new Uint8Array(16);
  const layout = new DataView(input.buffer);
  layout.setUint32(0, data.length, true);
  layout.setBigUint64(8, BigInt(ptr(data)), true);
  const output = new Uint8Array(16);
  const api = encrypt ? crypt.CryptProtectData : crypt.CryptUnprotectData;
  if (!api(ptr(input), null, null, null, null, 1, ptr(output))) {
    throw new Error("Windows DPAPI could not read or save the session.");
  }
  const address = read.ptr(ptr(output), 8);
  try {
    const length = new DataView(output.buffer).getUint32(0, true);
    return Buffer.from(new Uint8Array(toArrayBuffer(address, 0, length)));
  } finally {
    if (address) localFree(BigInt(address));
  }
}

export const safeStorage = {
  isEncryptionAvailable: () => process.platform === "win32" && process.arch === "x64",
  encryptString: (value: string) => protect(Buffer.from(value, "utf8"), true),
  decryptString: (value: Buffer) => protect(value, false).toString("utf8"),
};
