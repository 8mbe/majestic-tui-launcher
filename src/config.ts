import { randomUUID } from "node:crypto";
import { link, readFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { LinuxOptions } from "./linux";

const keys = ["launcher", "windowsBun", "winePrefix", "proton", "compatData", "steamRoot", "gta"] as const;

export function configPath() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "majestic-tui", "config.json");
}

export function dataDirectory() {
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "majestic-tui");
}

export async function readConfig(path: string): Promise<LinuxOptions | undefined> {
  const source = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (source === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(source);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    for (const [key, setting] of Object.entries(value)) {
      if (!keys.some(known => known === key) || typeof setting !== "string" || !setting.trim() || setting.includes("\0")) {
        throw new Error();
      }
    }
    return value as LinuxOptions;
  } catch {
    throw new Error(`Invalid launcher config at ${path}. Fix the paths or use --config to choose a new file.`);
  }
}

export function mergeOptions(saved: LinuxOptions, flags: LinuxOptions): LinuxOptions {
  const options = { ...saved };
  if (flags.winePrefix) {
    delete options.proton;
    delete options.compatData;
    delete options.steamRoot;
  }
  if (flags.proton || flags.compatData) delete options.winePrefix;
  for (const key of keys) {
    if (flags[key] !== undefined) options[key] = flags[key];
  }
  return options;
}

export async function writeConfig(path: string, options: LinuxOptions, replace: boolean) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${randomUUID()}.part`);
  try {
    const contents = JSON.stringify(Object.fromEntries(keys.filter(key => options[key]).map(key => [key, options[key]])), null, 2) + "\n";
    await writeFile(temporary, contents, { flag: "wx", mode: 0o600 });
    if (replace) {
      await rename(temporary, path);
    } else {
      await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw new Error(`Config already exists at ${path}. Run --setup again to change it.`);
        throw error;
      });
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
