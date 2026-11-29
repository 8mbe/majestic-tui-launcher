import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import { supportsBackend, verifyBundle } from "./backend";
import { exeName, version } from "./runtime";

const base = "https://cdn.majestic-files.net/launcher/cis/";
const installer = "MajesticLauncherSetup.exe";
const trustedHost = /^cdn(?:-eu|-world)?\.majestic-files\.(?:net|com)$/;

export type Release = { version: string; sha512: string; size: number };

async function publisherFetch(file: string, signal: AbortSignal) {
  let url = new URL(file, base);
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== "https:" || !trustedHost.test(url.hostname) || url.username || url.password || url.port) {
      throw new Error("Majestic redirected the download to an unexpected host.");
    }
    const response = await fetch(url, { redirect: "manual", signal });
    if (response.ok) return response;
    const target = response.headers.get("location");
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400 || !target) {
      throw new Error(`Majestic update server returned HTTP ${response.status}.`);
    }
    url = new URL(target, url);
  }
  throw new Error("Majestic update server redirected too many times.");
}

export async function checkRelease(): Promise<Release> {
  const response = await publisherFetch("latest.yml", AbortSignal.timeout(15_000));
  const manifest = Bun.YAML.parse(await response.text()) as { version?: unknown; files?: unknown } | null;
  if (!manifest || typeof manifest.version !== "string" || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(manifest.version) || !Array.isArray(manifest.files)) {
    throw new Error("Majestic returned an invalid launcher release manifest.");
  }
  const file = manifest.files.find(file => file && typeof file === "object" && file.url === installer);
  if (!file || typeof file.sha512 !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512) ||
      !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 1024 ** 3) {
    throw new Error("The release manifest does not describe a verifiable Windows installer.");
  }
  return { version: manifest.version, size: file.size, sha512: file.sha512 };
}

export function releaseStatus(release: Release) {
  const current = version.split(".").map(Number);
  const published = release.version.split(".").map(Number);
  for (let i = 0; i < current.length; i++) {
    if (published[i] > current[i]) return `Majestic Launcher ${release.version} is available. This TUI supports backend ${version}.`;
    if (published[i] < current[i]) return `Publisher version ${release.version} is older than supported backend ${version}.`;
  }
  return `Majestic Launcher ${version} is up to date.`;
}

async function verifyExisting(path: string, release: Release, signal: AbortSignal) {
  const file = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!file) return false;
  if (file.isFile() && file.size === release.size) {
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    if (hash.digest("base64") === release.sha512) return true;
  }
  throw new Error(`A different file already exists at ${path}.`);
}

export async function downloadRelease(
  release: Release, directory: string, signal: AbortSignal,
  onProgress: (bytes: number, total: number) => void = () => {},
) {
  const dest = resolve(directory);
  await mkdir(dest, { recursive: true });
  const path = join(dest, `MajesticLauncherSetup-${release.version}.exe`);
  if (await verifyExisting(path, release, signal)) return path;
  const temporary = join(dest, `.${randomUUID()}.part`);
  const response = await publisherFetch(installer, signal);
  if (!response.body) throw new Error("The Majestic download was empty.");

  let bytes = 0;
  const hash = createHash("sha512");
  const check = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > release.size) {
        done(new Error("The installer exceeded the size in the release manifest."));
        return;
      }
      hash.update(chunk);
      onProgress(bytes, release.size);
      done(null, chunk);
    },
  });
  try {
    await pipeline(Readable.from(response.body), check, createWriteStream(temporary, { flags: "wx", mode: 0o600 }), { signal });
    if (bytes !== release.size || hash.digest("base64") !== release.sha512) {
      throw new Error("The installer checksum did not match. Run the update check again.");
    }
    signal.throwIfAborted();
    try {
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!await verifyExisting(path, release, signal)) throw error;
    }
    return path;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function prepareBundle(release: Release, directory: string) {
  if (!supportsBackend(release.version)) {
    throw new Error(`The newest supported backend is ${version}. The publisher currently offers ${release.version}. Pass --launcher with a supported bundle.`);
  }
  const sevenZip = Bun.which("7zz") ?? Bun.which("7z");
  if (!sevenZip) throw new Error("Install 7-Zip to extract the launcher backend.");
  const parent = resolve(directory);
  await mkdir(parent, { recursive: true });
  const destination = join(parent, `Majestic Launcher ${release.version}`);
  const existing = await stat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) {
    if (await verifyBundle(destination) !== release.version) throw new Error(`The backend version at ${destination} is unexpected.`);
    return destination;
  }
  const scratch = await mkdtemp(join(parent, ".majestic-backend-"));
  async function extract(archive: string, output: string, entries: string[]) {
    const child = Bun.spawn([sevenZip!, "x", "-y", `-o${output}`, archive, ...entries],
      { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    if (await child.exited !== 0) throw new Error("7-Zip could not extract the official launcher files.");
  }
  try {
    const setup = await downloadRelease(release, scratch, AbortSignal.timeout(30 * 60_000));
    const payload = "$PLUGINSDIR/app-64.7z";
    await extract(setup, scratch, [payload]);
    const bundle = join(scratch, "bundle");
    await extract(join(scratch, payload), bundle, [
      exeName, "resources/app.asar", "resources/icons/latest.ico",
      "resources/app.asar.unpacked/node_modules/majestic-patcher/binaries/majestic-patcher.node",
    ]);
    if (await verifyBundle(bundle) !== release.version) throw new Error("The installer contains an unexpected backend version.");
    await rename(bundle, destination);
    return destination;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
