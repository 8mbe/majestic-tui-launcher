import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { link, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { verifyBundle } from "./backend";
import { dataDirectory, writeConfig } from "./config";
import { linuxLaunch, linuxPrefix, type LinuxOptions } from "./linux";
import { version } from "./runtime";
import { checkRelease, prepareBundle } from "./updates";

const windowsRuntime = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-windows-x64.zip";
const archiveHash = "815ab45ec7f549abf87e6869584b506eab088e24225683957b7e150b47d6de30";
const executableHash = "e06ad0864463c68892ae71a2a64af7eae1585cac5dd9b80bc042f45605587cb1";

function hostPath(path: string) {
  return resolve(path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
}

async function validateHash(path: string, expected: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  if (hash.digest("hex") !== expected) throw new Error(`Checksum mismatch for ${path}. Pass --wine-bun to use a different Windows Bun executable.`);
}

async function prepareWindowsBun(directory: string) {
  const destination = join(directory, "bun.exe");
  if (!existsSync(destination)) {
    const extractor = Bun.which("7zz") ?? Bun.which("7z");
    if (!extractor) throw new Error("Install 7-Zip or pass --wine-bun with an extracted Windows x64 bun.exe.");
    await mkdir(directory, { recursive: true });
    const scratch = await mkdtemp(join(directory, ".windows-bun-"));
    try {
      console.log("Downloading Windows Bun 1.4.5…");
      const signal = AbortSignal.timeout(120_000);
      const response = await fetch(windowsRuntime, { signal });
      if (!response.ok || !response.body) throw new Error(`Windows Bun download returned HTTP ${response.status}.`);
      const archive = join(scratch, "bun.zip");
      await pipeline(Readable.from(response.body), createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal });
      await validateHash(archive, archiveHash);
      const child = Bun.spawn([extractor, "x", "-y", `-o${scratch}`, archive, "bun-windows-x64/bun.exe"],
        { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
      if (await child.exited !== 0) throw new Error("7-Zip could not extract Windows Bun.");
      const executable = join(scratch, "bun-windows-x64", "bun.exe");
      await validateHash(executable, executableHash);
      await link(executable, destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  await validateHash(destination, executableHash);
  return destination;
}

async function askPaths(options: LinuxOptions): Promise<LinuxOptions | undefined> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  terminal.once("close", () => controller.abort());
  terminal.on("SIGINT", () => terminal.close());
  const ask = async (label: string, fallback?: string) => {
    const answer = (await terminal.question(`${label}${fallback ? ` [${fallback}]` : ""} > `, { signal: controller.signal })).trim();
    return answer || fallback;
  };
  try {
    console.log("Majestic TUI setup");
    const runner = (await ask("Use Proton or Wine", (options.proton ?? process.env.MAJESTIC_PROTON) ? "proton" : "wine"))?.toLowerCase();
    if (runner !== "proton" && runner !== "wine") throw new Error("Enter proton or wine.");
    const result = { ...options };
    if (runner === "proton") {
      delete result.winePrefix;
      result.proton = await ask("Proton directory or executable", options.proton ?? process.env.MAJESTIC_PROTON);
      result.compatData = await ask("Compatdata directory containing pfx", options.compatData ?? process.env.STEAM_COMPAT_DATA_PATH);
      if (!result.proton || !result.compatData) throw new Error("Proton setup needs both paths.");
    } else {
      delete result.proton;
      delete result.compatData;
      delete result.steamRoot;
      result.winePrefix = await ask("Wine prefix directory", options.winePrefix ?? process.env.WINEPREFIX ?? join(homedir(), ".wine"));
    }
    const gta = await ask(options.gta ? "GTA V Legacy folder (use - to auto-detect)" : "GTA V Legacy folder (Enter to auto-detect)", options.gta);
    result.gta = gta === "-" ? undefined : gta;
    return result;
  } catch (error) {
    if (controller.signal.aborted) return undefined;
    throw error;
  } finally {
    terminal.close();
  }
}

export async function setup(options: LinuxOptions, config: string, replace: boolean, interactive: boolean) {
  const selected = interactive ? await askPaths(options) : options;
  if (!selected) return undefined;

  const settings: LinuxOptions = { ...selected };
  for (const key of ["winePrefix", "proton", "compatData", "steamRoot", "windowsBun"] as const) {
    if (settings[key]) settings[key] = hostPath(settings[key]);
  }
  if (settings.gta && !/^[a-z]:[\\/]/i.test(settings.gta)) {
    settings.gta = hostPath(settings.gta);
    if (!existsSync(join(settings.gta, "GTA5.exe"))) throw new Error(`GTA5.exe was not found in ${settings.gta}.`);
  }
  const { protonOption, compatData, prefix } = linuxPrefix(settings);
  if (protonOption) {
    settings.proton = resolve(protonOption);
    settings.compatData = compatData;
    const executable = settings.proton.endsWith("/proton") ? settings.proton : join(settings.proton, "proton");
    if (!existsSync(executable)) throw new Error(`Proton executable not found at ${executable}.`);
  } else {
    settings.winePrefix = prefix;
  }

  const directory = dataDirectory();
  if (settings.launcher) {
    const launcher = hostPath(settings.launcher);
    settings.launcher = /\.exe$/i.test(launcher) ? dirname(launcher) : launcher;
  } else {
    settings.launcher = join(directory, `Majestic Launcher ${version}`);
    if (!existsSync(settings.launcher)) {
      console.log(`Preparing the verified Majestic ${version} backend…`);
      settings.launcher = await prepareBundle(await checkRelease(), directory);
    }
  }
  await verifyBundle(settings.launcher);
  const runtime = settings.windowsBun ?? process.env.MAJESTIC_WINDOWS_BUN;
  settings.windowsBun = runtime ? hostPath(runtime) : await prepareWindowsBun(directory);
  if (!(await stat(settings.windowsBun).catch(() => undefined))?.isFile()) {
    throw new Error(`Windows Bun executable not found at ${settings.windowsBun}.`);
  }
  const launch = linuxLaunch(settings);
  if (settings.gta) launch.mapPath(settings.gta);
  await writeConfig(config, settings, replace);
  console.log(`Saved launch settings to ${config}`);
  return settings;
}
