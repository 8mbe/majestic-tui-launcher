import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const openIvInstallerUrl = "https://ntscorp.ru/ovi/setup/ovisetup.exe";
export const openIvBaseUrl = new URL("./", openIvInstallerUrl).href;
const maxPackageBytes = 256 * 1024 * 1024;
const maxRedirects = 5;

export type OpenIvRelease = {
  version: string;
  packageNumber: string;
  bytes: number;
  md5: string;
  packageUrl: string;
};

function readable(directory: string) {
  try { return readdirSync(directory); } catch { return []; }
}

function isFile(path: string) {
  try { return statSync(path).isFile(); } catch { return false; }
}

function resolveCaseInsensitive(root: string, segments: string[]) {
  let current = root;
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") return undefined;
    const direct = join(current, segment);
    if (existsSync(direct)) {
      current = direct;
      continue;
    }
    const lower = segment.toLowerCase();
    const match = readable(current).find(entry => entry.toLowerCase() === lower);
    if (!match) return undefined;
    current = join(current, match);
  }
  return current;
}

function resolveDriveRoot(prefix: string, driveLetter: string) {
  const letter = driveLetter.toLowerCase();
  const dosDevice = join(prefix, "dosdevices", `${letter}:`);
  try {
    if (existsSync(dosDevice)) return realpathSync(dosDevice);
  } catch {}
  if (letter === "c") {
    const driveC = join(prefix, "drive_c");
    if (existsSync(driveC)) return driveC;
  }
  return undefined;
}

function resolveWindowsPathInPrefix(prefix: string, windowsPath: string) {
  const match = /^([a-z]):[\\/](.+)$/i.exec(windowsPath.trim());
  if (!match) return undefined;
  const root = resolveDriveRoot(prefix, match[1]);
  if (!root) return undefined;
  const segments = match[2].split(/[\\/]+/).filter(Boolean);
  const resolved = resolveCaseInsensitive(root, segments);
  return resolved && isFile(resolved) ? resolved : undefined;
}

function findOpenIvInRegistry(prefix: string) {
  const pattern = /([a-z]:(?:\\\\|\\)[^"\r\n]*?(?:\\\\|\\)openiv\.exe)/gi;
  for (const file of ["user.reg", "system.reg"]) {
    const regPath = join(prefix, file);
    if (!isFile(regPath)) continue;
    let content: string;
    try { content = readFileSync(regPath, "utf8"); } catch { continue; }
    for (const match of content.matchAll(pattern)) {
      const candidate = match[1].replaceAll("\\\\", "\\");
      const hostPath = resolveWindowsPathInPrefix(prefix, candidate);
      if (hostPath) return hostPath;
    }
  }
  return undefined;
}

export function findOpenIvInPrefix(prefix: string): string | undefined {
  const driveC = join(prefix, "drive_c");
  const usersDir = resolveCaseInsensitive(driveC, ["users"]);
  const userCandidates = usersDir
    ? readable(usersDir).flatMap(user => [
        ["users", user, "AppData", "Local", "New Technology Studio", "Apps", "OpenIV", "OpenIV.exe"],
        ["users", user, "Local Settings", "Application Data", "New Technology Studio", "Apps", "OpenIV", "OpenIV.exe"],
        ["users", user, "AppData", "Local", "OpenIV", "OpenIV.exe"],
        ["users", user, "AppData", "Local", "Programs", "OpenIV", "OpenIV.exe"],
      ])
    : [];
  const fixedCandidates = [
    ["Program Files", "OpenIV", "OpenIV.exe"],
    ["Program Files (x86)", "OpenIV", "OpenIV.exe"],
    ["Program Files", "New Technology Studio", "Apps", "OpenIV", "OpenIV.exe"],
    ["Program Files (x86)", "New Technology Studio", "Apps", "OpenIV", "OpenIV.exe"],
    ["OpenIV", "OpenIV.exe"],
  ];
  for (const segments of [...userCandidates, ...fixedCandidates]) {
    const resolved = resolveCaseInsensitive(driveC, segments);
    if (resolved && isFile(resolved)) return resolved;
  }
  return findOpenIvInRegistry(prefix);
}

function resolvePrefixLocalAppData(prefix: string): string {
  const driveC = join(prefix, "drive_c");
  const usersDir = resolveCaseInsensitive(driveC, ["users"]) ?? join(driveC, "users");
  const entries = readable(usersDir);
  const preferred = [
    entries.find(entry => entry.toLowerCase() === "steamuser"),
    process.env.USER ? entries.find(entry => entry.toLowerCase() === process.env.USER!.toLowerCase()) : undefined,
    entries.find(entry => !["public", "default", "default user", "all users"].includes(entry.toLowerCase())),
    "steamuser",
  ].find((entry): entry is string => Boolean(entry))!;
  return resolveCaseInsensitive(join(usersDir, preferred), ["AppData", "Local"])
    ?? join(usersDir, preferred, "AppData", "Local");
}

export function defaultOpenIvDirInPrefix(prefix: string): string {
  return join(resolvePrefixLocalAppData(prefix), "New Technology Studio", "Apps", "OpenIV");
}

export function defaultOpenIvConfigPathInPrefix(prefix: string): string {
  return join(resolvePrefixLocalAppData(prefix), "New Technology Studio", "OpenIV", "Application.xml");
}

export function findOpenIvWindows(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates = [
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "New Technology Studio", "Apps", "OpenIV", "OpenIV.exe"),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "OpenIV", "OpenIV.exe"),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs", "OpenIV", "OpenIV.exe"),
    env.ProgramFiles && join(env.ProgramFiles, "OpenIV", "OpenIV.exe"),
    env["ProgramFiles(x86)"] && join(env["ProgramFiles(x86)"], "OpenIV", "OpenIV.exe"),
    "C:\\OpenIV\\OpenIV.exe",
  ];
  return candidates.find((candidate): candidate is string => Boolean(candidate) && isFile(candidate!));
}

export function defaultOpenIvDirWindows(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  return join(localAppData, "New Technology Studio", "Apps", "OpenIV");
}

export function defaultOpenIvConfigPathWindows(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  return join(localAppData, "New Technology Studio", "OpenIV", "Application.xml");
}

async function fetchHttps(urlText: string, signal: AbortSignal) {
  let url = new URL(urlText);
  for (let hop = 0; hop < maxRedirects; hop++) {
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new Error("OpenIV download redirected to an unsupported URL.");
    }
    const response = await fetch(url, { redirect: "manual", signal });
    if (response.ok) return response;
    const target = response.headers.get("location");
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400 || !target) {
      throw new Error(`OpenIV server returned HTTP ${response.status}.`);
    }
    url = new URL(target, url);
  }
  throw new Error("OpenIV download redirected too many times.");
}

export function parseOpenIvManifest(xml: string, baseUrl = openIvBaseUrl): OpenIvRelease {
  const numberMatch = /<number\b[^>]*\btag="package"[^>]*>\s*(\d+)\s*<\/number>/i.exec(xml);
  const sizeTag = /<size\b[^>]*\btag="package"[^>]*>/i.exec(xml)?.[0];
  const bytesMatch = sizeTag && /\bbytes="(\d+)"/i.exec(sizeTag);
  const hashMatch = sizeTag && /\bhash="([0-9a-f]{32})"/i.exec(sizeTag);
  if (!numberMatch || !bytesMatch || !hashMatch) {
    throw new Error("OpenIV server returned an invalid release manifest.");
  }
  const bytes = Number(bytesMatch[1]);
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxPackageBytes) {
    throw new Error("OpenIV release manifest contains an unexpected package size.");
  }
  const packageNumber = numberMatch[1];
  const major = /<major>\s*(\d+)\s*<\/major>/i.exec(xml)?.[1];
  const minor1 = /<minor1>\s*(\d+)\s*<\/minor1>/i.exec(xml)?.[1];
  const minor2 = /<minor2>\s*(\d+)\s*<\/minor2>/i.exec(xml)?.[1];
  const build = /<build>\s*(\d+)\s*<\/build>/i.exec(xml)?.[1];
  const version = major && minor1 && minor2 && build ? `${major}.${minor1}.${minor2}.${build}` : `build ${packageNumber}`;
  return {
    version,
    packageNumber,
    bytes,
    md5: hashMatch[1].toLowerCase(),
    packageUrl: new URL(`build${packageNumber}.zip`, baseUrl).href,
  };
}

export async function fetchOpenIvRelease(signal: AbortSignal, baseUrl = openIvBaseUrl): Promise<OpenIvRelease> {
  const manifestUrl = new URL("system.xml", baseUrl);
  const response = await fetchHttps(manifestUrl.href, signal);
  const xml = await response.text();
  return parseOpenIvManifest(xml, baseUrl);
}

async function extractZip(archivePath: string, destinationDir: string, signal: AbortSignal) {
  const sevenZip = Bun.which("7zz") ?? Bun.which("7z");
  const unzip = Bun.which("unzip");
  const tar = process.platform === "win32" ? Bun.which("tar") : undefined;
  let command: string[];
  if (sevenZip) {
    command = [sevenZip, "x", "-y", `-o${destinationDir}`, archivePath];
  } else if (unzip) {
    command = [unzip, "-q", "-o", archivePath, "-d", destinationDir];
  } else if (tar) {
    command = [tar, "-xf", archivePath, "-C", destinationDir];
  } else {
    throw new Error("Install 7-Zip or unzip to extract the OpenIV package.");
  }
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "pipe", signal });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  signal.throwIfAborted();
  if (code !== 0) {
    const detail = stderr.trim().split("\n").at(-1)?.trim();
    throw new Error(detail ? `Could not extract OpenIV archive: ${detail}` : `Could not extract OpenIV archive (exit ${code}).`);
  }
}

function escapeXml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");
}

export type RunCommandResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export async function runCommand(
  command: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; signal?: AbortSignal } = {},
): Promise<RunCommandResult> {
  const child = Bun.spawn(command, {
    env: options.env,
    cwd: options.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: options.signal,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  options.signal?.throwIfAborted();
  return { code, stdout, stderr };
}

export function withLdPreload(existing: string | undefined, library: string) {
  const parts = (existing ?? "").split(":").map(entry => entry.trim()).filter(Boolean);
  if (!parts.includes(library)) parts.unshift(library);
  return parts.join(":");
}

export async function ensureOpenIvXdndPreload(dataDir: string): Promise<string | undefined> {
  if (process.platform !== "linux") return undefined;
  const source = fileURLToPath(new URL("./openiv-xdnd.c", import.meta.url));
  const fixesDir = join(dataDir, "fixes");
  const target = join(fixesDir, "openiv-xdnd.so");
  const sourceStat = existsSync(source) ? statSync(source) : undefined;
  const targetStat = existsSync(target) ? statSync(target) : undefined;
  if (targetStat && (!sourceStat || targetStat.mtimeMs >= sourceStat.mtimeMs)) return target;
  if (!sourceStat) return undefined;
  const compiler = Bun.which("gcc") ?? Bun.which("cc") ?? Bun.which("clang");
  if (!compiler) return targetStat ? target : undefined;
  await mkdir(fixesDir, { recursive: true });
  const temp = join(fixesDir, `.openiv-xdnd-${randomUUID()}.so`);
  try {
    const result = await runCommand([compiler, "-O2", "-shared", "-fPIC", source, "-o", temp, "-ldl"]);
    if (result.code !== 0) return targetStat ? target : undefined;
    await rename(temp, target);
    return target;
  } catch {
    return targetStat ? target : undefined;
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function applyWineOpenIvUiFixes(
  prefix: string,
  runWindowsCommand: (args: string[], signal?: AbortSignal) => Promise<RunCommandResult>,
  signal?: AbortSignal,
) {
  const tempDir = join(prefix, "drive_c", "windows", "temp");
  await mkdir(tempDir, { recursive: true });
  const regName = `majestic-openiv-ui-${randomUUID()}.reg`;
  const regPath = join(tempDir, regName);
  const regContent = [
    "Windows Registry Editor Version 5.00",
    "",
    "[HKEY_CURRENT_USER\\Software\\Wine\\AppDefaults\\OpenIV.exe]",
    "\"Version\"=\"win7\"",
    "",
    "[HKEY_CURRENT_USER\\Control Panel\\Desktop]",
    "\"FontSmoothing\"=\"2\"",
    "\"FontSmoothingType\"=dword:00000002",
    "\"FontSmoothingOrientation\"=dword:00000001",
    "\"FontSmoothingGamma\"=dword:00000578",
    "",
    "[HKEY_CURRENT_USER\\Software\\Wine\\Fonts\\Replacements]",
    "\"Segoe UI\"=\"Noto Sans\"",
    "\"Segoe UI Semibold\"=\"Noto Sans\"",
    "\"Segoe UI Light\"=\"Noto Sans\"",
    "\"Verdana\"=\"Noto Sans\"",
    "\"Tahoma\"=\"Noto Sans\"",
    "\"MS Shell Dlg\"=\"Noto Sans\"",
    "\"MS Shell Dlg 2\"=\"Noto Sans\"",
    "",
  ].join("\r\n");
  try {
    await writeFile(regPath, regContent, "utf8");
    await runWindowsCommand(["reg.exe", "import", `C:\\windows\\temp\\${regName}`], signal);
  } finally {
    await rm(regPath, { force: true }).catch(() => {});
  }
}

export async function configureOpenIvClient(
  coreXmlPath: string,
  windowsInstallDir: string,
  runWindowsCommand: (args: string[], signal?: AbortSignal) => Promise<RunCommandResult>,
  signal?: AbortSignal,
  configXmlPath?: string,
  winePrefix?: string,
) {
  const key = randomUUID().replaceAll("-", "").toUpperCase();
  const regResult = await runWindowsCommand(
    ["cmd.exe", "/c", `vol C: && reg.exe add HKCU\\Software\\NTSCorp\\ovi /v key /t REG_SZ /d ${key} /f`],
    signal,
  );
  if (regResult.code !== 0) {
    const detail = regResult.stderr.trim().split("\n").at(-1)?.trim();
    throw new Error(detail ? `Could not initialize OpenIV configuration: ${detail}` : `Could not initialize OpenIV configuration (exit ${regResult.code}).`);
  }
  const hidMatch = /\b([0-9a-f]{4}-[0-9a-f]{4})\b/i.exec(`${regResult.stdout}\n${regResult.stderr}`);
  if (!hidMatch) {
    throw new Error("Could not determine the Windows C: volume serial number for OpenIV.");
  }
  const hid = hidMatch[1].toUpperCase();
  const normalizedWinDir = windowsInstallDir.endsWith("\\") ? windowsInstallDir : `${windowsInstallDir}\\`;
  const coreXml = await readFile(coreXmlPath, "utf8");
  const updatedCoreXml = coreXml
    .replace(/<Path>[^<]*<\/Path>/, `<Path>${escapeXml(normalizedWinDir)}</Path>`)
    .replace(/<HID>[^<]*<\/HID>/, `<HID>${escapeXml(hid)}</HID>`)
    .replace(/<Key>[^<]*<\/Key>/, `<Key>${escapeXml(key)}</Key>`);
  await writeFile(coreXmlPath, updatedCoreXml, "utf8");
  if (configXmlPath) {
    await mkdir(dirname(configXmlPath), { recursive: true });
    if (isFile(configXmlPath)) {
      const existing = await readFile(configXmlPath, "utf8");
      const updated = existing
        .replace(/(<ovi\b[^>]*\bpath=")[^"]*(")/i, `$1${escapeXml(normalizedWinDir)}$2`)
        .replace(/(<ovi\b[^>]*\bhid=")[^"]*(")/i, `$1${escapeXml(hid)}$2`);
      await writeFile(configXmlPath, updated, "utf8");
    } else {
      await writeFile(
        configXmlPath,
        `<?xml version="1.0" encoding="UTF-8"?>\r\n` +
        `<ovi path="${escapeXml(normalizedWinDir)}" hid="${escapeXml(hid)}">\r\n` +
        `\t<global>\r\n` +
        `\t\t<lang>en_GB</lang>\r\n` +
        `\t\t<workmode>0</workmode>\r\n` +
        `\t\t<EULA_AcceptedVersion>1</EULA_AcceptedVersion>\r\n` +
        `\t</global>\r\n` +
        `</ovi>\r\n`,
        "utf8",
      );
    }
  }
  if (winePrefix) {
    await applyWineOpenIvUiFixes(winePrefix, runWindowsCommand, signal).catch(() => {});
  }
  return { hid, key, path: normalizedWinDir };
}

export async function installOpenIvPackage(
  destinationDir: string,
  signal: AbortSignal,
  callbacks: {
    onStage?: (stage: string) => void;
    onProgress?: (bytes: number, total: number) => void;
  } = {},
  options: {
    baseUrl?: string;
    windowsInstallDir?: string;
    configXmlPath?: string;
    winePrefix?: string;
    runWindowsCommand?: (args: string[], signal?: AbortSignal) => Promise<RunCommandResult>;
  } = {},
): Promise<{ executablePath: string; version: string }> {
  const baseUrl = options.baseUrl ?? openIvBaseUrl;
  callbacks.onStage?.("Checking latest OpenIV release…");
  const release = await fetchOpenIvRelease(signal, baseUrl);
  const destination = resolve(destinationDir);
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const scratch = await mkdtemp(join(parent, ".openiv-install-"));
  const archive = join(scratch, `build${release.packageNumber}.zip`);
  const temporary = join(scratch, `.${randomUUID()}.part`);
  const extracted = join(scratch, "extracted");

  try {
    callbacks.onStage?.("Starting OpenIV download…");
    const response = await fetchHttps(release.packageUrl, signal);
    if (!response.body) throw new Error("The OpenIV package download was empty.");

    let bytes = 0;
    const hash = createHash("md5");
    const check = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > release.bytes) {
          done(new Error("The OpenIV package exceeded the expected size."));
          return;
        }
        hash.update(chunk);
        callbacks.onProgress?.(bytes, release.bytes);
        done(null, chunk);
      },
    });

    await pipeline(Readable.from(response.body), check, createWriteStream(temporary, { flags: "wx", mode: 0o600 }), { signal });
    if (bytes !== release.bytes || hash.digest("hex") !== release.md5) {
      throw new Error("The OpenIV package checksum did not match. Try again.");
    }
    signal.throwIfAborted();
    await rename(temporary, archive);

    callbacks.onStage?.("Extracting OpenIV files…");
    await mkdir(extracted, { recursive: true });
    await extractZip(archive, extracted, signal);

    const extractedExe = join(extracted, "OpenIV.exe");
    if (!isFile(extractedExe)) {
      throw new Error("The OpenIV package did not contain OpenIV.exe.");
    }

    const recoveryDir = join(extracted, "Recovery");
    await mkdir(recoveryDir, { recursive: true });
    await rename(archive, join(recoveryDir, "Package.zip"));
    await writeFile(
      join(recoveryDir, "Package.xml"),
      `<?xml version="1.0" encoding="UTF-8"?>\r\n<Recovery>\r\n\t<Package hash="${release.md5.toUpperCase()}" />\r\n</Recovery>\r\n`,
      "utf8",
    );

    const coreXmlPath = join(extracted, "Core.xml");
    if (options.windowsInstallDir && isFile(coreXmlPath)) {
      if (options.runWindowsCommand) {
        callbacks.onStage?.("Configuring OpenIV in the prefix…");
        await configureOpenIvClient(coreXmlPath, options.windowsInstallDir, options.runWindowsCommand, signal, options.configXmlPath, options.winePrefix);
      } else {
        const normalizedWinDir = options.windowsInstallDir.endsWith("\\")
          ? options.windowsInstallDir
          : `${options.windowsInstallDir}\\`;
        const coreXml = await readFile(coreXmlPath, "utf8");
        const updatedCoreXml = coreXml.replace(/<Path>[^<]*<\/Path>/, `<Path>${escapeXml(normalizedWinDir)}</Path>`);
        if (updatedCoreXml !== coreXml) await writeFile(coreXmlPath, updatedCoreXml, "utf8");
      }
    }

    signal.throwIfAborted();
    await rm(destination, { recursive: true, force: true });
    await rename(extracted, destination);
    return { executablePath: join(destination, "OpenIV.exe"), version: release.version };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

export function launchDetached(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  return new Promise<void>((resolveLaunch, rejectLaunch) => {
    const child = spawn(command, args, {
      env: options.env,
      cwd: options.cwd,
      detached: true,
      stdio: "ignore",
    });
    child.once("error", rejectLaunch);
    child.once("spawn", () => {
      child.unref();
      resolveLaunch();
    });
  });
}

export type RunProcessResult = {
  code: number;
  stderr: string;
  detached: boolean;
  exited: Promise<number>;
};

export async function runWithDetachOnAbort(
  command: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; signal?: AbortSignal } = {},
): Promise<RunProcessResult> {
  const child = Bun.spawn(command, {
    env: options.env,
    cwd: options.cwd,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  let diagnostics = "";
  const drainStderr = (async () => {
    const reader = child.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        diagnostics = (diagnostics + decoder.decode(value, { stream: true })).slice(-2048);
      }
    } catch {}
  })();

  const finished = child.exited.then(async code => {
    await drainStderr;
    return code;
  });

  if (!options.signal) {
    const code = await finished;
    return { code, stderr: diagnostics.trim(), detached: false, exited: finished };
  }

  return await new Promise<RunProcessResult>((resolveRun) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolveRun({ code: 0, stderr: "", detached: true, exited: finished });
    };
    if (options.signal!.aborted) {
      onAbort();
      return;
    }
    options.signal!.addEventListener("abort", onAbort, { once: true });
    void finished.then(code => {
      if (settled) return;
      settled = true;
      options.signal!.removeEventListener("abort", onAbort);
      resolveRun({ code, stderr: diagnostics.trim(), detached: false, exited: finished });
    });
  });
}

export function executableDirectory(path: string, fallback: string) {
  const dir = dirname(path);
  return existsSync(dir) ? dir : fallback;
}
