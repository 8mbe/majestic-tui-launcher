import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { configure, exeName, invoke, safeStorage, subscribe } from "./runtime";

// Minified identifiers that 6.3.19 and 6.3.20 share. Each build overrides the ones that differ.
const legacyNames = {
  startup: "ny", sentry: "Rt", log: "me", zip: "od", require: "ad", addon: "Cp", services: "hm", operations: "Fw",
};
const builds = {
  "6.3.19": {
    asar: "e07c69cbf71a957472866f1977234ef61f7df1736f192a816ce3f15222bfabde",
    patcher: "4ca34ef11066a161fc97d48f5f09364945bddfb333483c12d1a3c4e577b81d63",
    ...legacyNames,
    dns: "Vo",
    store: "Sc",
  },
  "6.3.20": {
    asar: "3c588a7c90ed5036581d9a161a84fd3ced77bb78dfbc794360ca8aad70c43598",
    patcher: "cd5cd0a95039ff679307d948cd3ad178c8aabd33399f7f6515b57bfec9fe5b07",
    ...legacyNames,
    dns: "qo",
    store: "bc",
  },
  "6.3.25": {
    asar: "b8b09cc07056afd44fceb094113d5c69fafc2357c468d8749962daad672efc7a",
    patcher: "d821477220fb2b6b0af23c4c03a3390692d9bda673db2f9aec6e81c8a8386c28",
    startup: "Ly",
    dns: "ac",
    sentry: "Tt",
    log: "ye",
    store: "Mc",
    zip: "Sd",
    require: "vd",
    addon: "Xp",
    services: "Om",
    operations: "oy",
  },
};
type Build = (typeof builds)[keyof typeof builds];
export function supportsBackend(version: string) { return Object.hasOwn(builds, version); }
const addonRelative = ["resources", "app.asar.unpacked", "node_modules", "majestic-patcher", "binaries", "majestic-patcher.node"];

type Entry = { files?: Record<string, Entry>; offset?: string; size?: number };
type Archive = ReturnType<typeof readArchive>;
export type Server = {
  id: string; name: string; ip: string; branch: string; isTest: boolean;
  players: number; status: "online" | "offline" | "tech-works"; showInLauncher: boolean;
};
type ModVariant = { id: string; title?: string };
export type Mod = ModVariant & {
  name?: string;
  parameters?: (ModVariant & { isBase?: boolean; mods: ModVariant[] })[];
};
export type AuthState = { state: string; user?: { nickname?: string }; twoFa?: { challengeId: string; via: string; maskedEmail?: string } };
export type Captcha = { type: "none" } | { type: "smartcaptcha" | "turnstile"; siteKey: string };
export type GameState = { kind: string; reason?: string; message?: string; phase?: string; success?: boolean };
export type Result<T> = { ok: true; value: T } | { ok: false; reason?: string; message?: string };

export function installationPath(explicit?: string) {
  if (explicit) {
    const path = resolve(explicit);
    return /\.exe$/i.test(path) ? dirname(path) : path;
  }
  const locations = [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs", "Majestic Launcher"),
    process.env["ProgramFiles"] && join(process.env["ProgramFiles"], "Majestic Launcher"),
    process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Majestic Launcher"),
  ];
  return locations.find(path => path && existsSync(join(path, "resources", "app.asar")));
}

function readArchive(bytes: Buffer) {
  const headerEnd = 8 + bytes.readUInt32LE(4);
  const root = JSON.parse(bytes.toString("utf8", 16, 16 + bytes.readUInt32LE(12))) as Entry;
  const file = (entry: Entry) => bytes.subarray(headerEnd + Number(entry.offset), headerEnd + Number(entry.offset) + entry.size!);
  function get(path: string): Entry {
    let entry = root;
    for (const part of path.split("/")) {
      const child = entry.files?.[part];
      if (!child) throw new Error(`Required package member missing: ${path}`);
      entry = child;
    }
    return entry;
  }
  return { get, file, text: (path: string) => file(get(path)).toString("utf8") };
}

async function unpackJavaScript(archive: Archive, entry: Entry, destination: string): Promise<void> {
  if (entry.files) {
    await mkdir(destination, { recursive: true });
    for (const [name, child] of Object.entries(entry.files)) {
      if (name !== "src") await unpackJavaScript(archive, child, join(destination, name));
    }
  } else if (destination.endsWith(".js")) {
    await writeFile(destination, archive.file(entry));
  }
}

async function readRequiredFile(path: string) {
  const file = Bun.file(path);
  if (!await file.exists()) throw new Error(`Required file missing: ${path}`);
  return Buffer.from(await file.arrayBuffer());
}

async function readBundle(installation: string) {
  if (!existsSync(join(installation, exeName))) throw new Error("The launcher executable is missing from the bundle.");
  const bytes = await readRequiredFile(join(installation, "resources", "app.asar"));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const entry = Object.entries(builds).find(([, build]) => hash === build.asar);
  if (!entry) throw new Error(`Unsupported app.asar. Use a verified CIS release (${Object.keys(builds).join(" or ")}).`);
  const [version, build] = entry;
  const addonPath = join(installation, ...addonRelative);
  const addon = await readRequiredFile(addonPath);
  if (createHash("sha256").update(addon).digest("hex") !== build.patcher) {
    throw new Error(`The native game component does not match Majestic Launcher ${version}.`);
  }
  return { archive: readArchive(bytes), addonPath, version, build };
}

function swap(source: string, from: string, to: string) {
  const index = source.indexOf(from);
  if (index < 0 || source.indexOf(from, index + from.length) >= 0) throw new Error("Backend layout does not match the supported release.");
  return source.slice(0, index) + to + source.slice(index + from.length);
}

async function prepare(archive: Archive, scratch: string, addonPath: string, build: Build) {
  const entry = archive.text("out/main/index.js");
  const boundary = `${build.startup}();${build.dns}("ipv4first");`;
  const end = entry.indexOf(boundary);
  if (end < 0 || end !== entry.lastIndexOf(boundary)) throw new Error("Backend startup layout changed.");
  const runtimeUrl = JSON.stringify(pathToFileURL(fileURLToPath(new URL("./runtime.ts", import.meta.url))).href);
  let source = swap(entry.slice(0, end), 'from"electron"', `from${runtimeUrl}`);
  source = swap(source, `import*as ${build.sentry} from"@sentry/electron/main";`, `import{ sentry as ${build.sentry} }from${runtimeUrl};`);
  source = swap(source, `import ${build.log} from"electron-log/main";`, `import{ log as ${build.log} }from${runtimeUrl};`);
  source = swap(source, `import ${build.store} from"electron-store";`, `import{ Store as ${build.store} }from${runtimeUrl};`);
  source = swap(source, 'from"electron-updater"', `from${runtimeUrl}`);
  source = swap(source, `{ZipArchive:${build.zip}}=${build.require}("archiver")`, `{ZipArchive:${build.zip}}=await import(${runtimeUrl})`);
  source = swap(source, 'from"zod"', 'from"./zod/index.js"');
  source = swap(source, 'from"xxhash-wasm"', 'from"./xxhash-wasm.mjs"');
  source = swap(source, 'from"@vscode/sudo-prompt"', 'from"./sudo-prompt.cjs"');
  source = swap(source, `${build.addon}("majestic-patcher")`, `${build.addon}(${JSON.stringify(addonPath)})`);
  source += `\nexport { ${build.services} as createServices, ${build.operations} as registerOperations };\n`;

  const worker = swap(
    archive.text("out/main/patcherWorker.js"),
    "r=process.parentPort",
    'r={on:(_event,listener)=>process.on("message",data=>listener({data})),postMessage:data=>process.send(data)}',
  );
  await Promise.all([
    unpackJavaScript(archive, archive.get("node_modules/zod"), join(scratch, "zod")),
    writeFile(join(scratch, "xxhash-wasm.mjs"), archive.file(archive.get("node_modules/xxhash-wasm/esm/xxhash-wasm.js"))),
    writeFile(join(scratch, "sudo-prompt.cjs"), archive.file(archive.get("node_modules/@vscode/sudo-prompt/index.js"))),
    writeFile(join(scratch, "backend.mjs"), source),
    writeFile(join(scratch, "patcherWorker.js"), swap(worker, 'c("majestic-patcher")', `c(${JSON.stringify(addonPath)})`)),
  ]);
}

function profileSettings() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("The Majestic game backend requires Windows x64 Bun, including when run through Wine.");
  }
  const roaming = process.env.APPDATA;
  const local = process.env.LOCALAPPDATA;
  if (!roaming || !local || !isAbsolute(roaming) || !isAbsolute(local)) throw new Error("Windows user profile paths are unavailable.");
  return { roaming, profile: join(local, "Majestic TUI") };
}

export async function doctor(installation: string) {
  profileSettings();
  const { addonPath, version } = await readBundle(installation);
  const addon = createRequire(import.meta.url)(addonPath);
  if (typeof addon.patchMultiplayer !== "function") throw new Error("The Windows game component did not load.");
  const roundTrip = safeStorage.decryptString(safeStorage.encryptString("Majestic TUI"));
  if (roundTrip !== "Majestic TUI") throw new Error("Windows DPAPI round trip failed.");
  return `Majestic ${version} backend verified. Native game component and Windows session encryption loaded.`;
}

export async function verifyBundle(installation: string) {
  return (await readBundle(installation)).version;
}

async function assertOfficialLauncherClosed() {
  const result = Bun.spawnSync(["tasklist.exe", "/NH", "/FO", "CSV", "/FI", `IMAGENAME eq ${exeName}`],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error("Could not check whether Majestic Launcher is open.");
  if (result.stdout.toString().split(/\r?\n/).some(line => line.trimStart().toLowerCase().startsWith(`"${exeName.toLowerCase()}"`))) {
    throw new Error("Close Majestic Launcher before opening Majestic TUI. Both use the same game files.");
  }
}

type Maintenance = { init(): Promise<void>; flush(): Promise<void> };
type HashCache = Maintenance & { indexPath(): string };
type Patcher = { patchGame(...args: unknown[]): Promise<unknown> };
type Container = { resolve<T>(name: string): T };

export async function connect(installation: string) {
  const { roaming, profile } = profileSettings();
  await assertOfficialLauncherClosed();
  await mkdir(profile, { recursive: true });
  const lockPath = join(profile, "session.lock");
  const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new Error(`Another TUI session owns ${lockPath}. If it crashed, close it and delete that lock file.`);
    throw error;
  });
  let scratch: string | undefined;
  let services: Container | undefined;
  const hashCaches = ["hashCacheService", "gameBaseHashCacheService"];
  const flush = [...hashCaches, "backupMapService"];
  const flushAll = () => Promise.all(flush.map(name => services!.resolve<Maintenance>(name).flush()));
  const close = async () => {
    services?.resolve<{ dispose(): void }>("authService").dispose();
    services?.resolve<{ stop(): void }>("masterlistService").stop();
    try {
      if (services) await flushAll();
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  };
  try {
    const { archive, addonPath, version, build } = await readBundle(installation);
    configure(installation, profile, roaming, version);
    scratch = await mkdtemp(join(tmpdir(), "majestic-tui-"));
    await prepare(archive, scratch, addonPath, build);
    const backend = await import(pathToFileURL(join(scratch, "backend.mjs")).href);
    const container: Container = backend.createServices();
    services = container;
    backend.registerOperations(container);

    // majestic-client.dll verifies hashMap_v3.json under %APPDATA%\majestic-launcher when joining.
    // Share the official hash cache location and flush it before launching GTA V.
    const sharedLauncherDir = join(roaming, "majestic-launcher");
    const migrateCaches: (() => Promise<void>)[] = [];
    for (const name of hashCaches) {
      const cache = container.resolve<HashCache>(name);
      if (typeof cache.indexPath !== "function") throw new Error(`Backend hash cache layout changed (${name}).`);
      const originalIndexPath = cache.indexPath.bind(cache);
      cache.indexPath = () => join(sharedLauncherDir, basename(originalIndexPath()));
      migrateCaches.push(async () => {
        const target = cache.indexPath();
        const legacy = originalIndexPath();
        if (!existsSync(target) && existsSync(legacy)) {
          await mkdir(sharedLauncherDir, { recursive: true });
          await copyFile(legacy, target);
        }
      });
    }
    const patcher = container.resolve<Patcher>("patcherService");
    if (typeof patcher.patchGame !== "function") throw new Error("Backend patcher layout changed.");
    const originalPatchGame = patcher.patchGame.bind(patcher);
    patcher.patchGame = async (...args) => {
      await flushAll();
      return originalPatchGame(...args);
    };

    if (!await invoke<string | null>("project:get")) await invoke("project:set", { project: "majestic" });
    await invoke("storage:set-pref", { key: "settings.locale", value: "en" });
    const session = container.resolve<{ restoreSession(): Promise<AuthState> }>("authService");
    await session.restoreSession();

    let storageReady: Promise<unknown> | undefined;
    const initializeFiles = () => storageReady ??= Promise.all(migrateCaches.map(migrate => migrate()))
      .then(() => Promise.all(["gameFolderService", ...flush].map(name => container.resolve<Maintenance>(name).init())))
      .catch(error => {
        storageReady = undefined;
        throw error;
      });
    let modsReady: Promise<void> | undefined;
    const initializeMods = async () => {
      await initializeFiles();
      if (await invoke("game:is-process-alive")) throw new Error("Close GTA V before managing mods or launching.");
      await (modsReady ??= container.resolve<{ init(): Promise<void> }>("modsService").init().catch(error => {
        modsReady = undefined;
        throw error;
      }));
    };
    return { invoke, subscribe, initializeFiles, initializeMods, assertOfficialLauncherClosed, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export type Backend = {
  invoke<T>(channel: string, input?: unknown): Promise<T>;
  subscribe<T>(channel: string, listener: (value: T) => void): () => void;
  initializeFiles(): Promise<unknown>;
  initializeMods(): Promise<void>;
  assertOfficialLauncherClosed(): Promise<void>;
  close(): Promise<void>;
};
