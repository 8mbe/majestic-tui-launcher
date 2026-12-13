import { parseArgs } from "node:util";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { connect, doctor, installationPath, type AuthState, type Backend, type Captcha, type GameState, type Mod, type Result, type Server } from "./backend";
import { solveCaptcha } from "./captcha";
import { configPath, dataDirectory, mergeOptions, readConfig } from "./config";
import { connectLinux, linuxDoctor, linuxLaunch } from "./linux";
import {
  defaultOpenIvConfigPathInPrefix,
  defaultOpenIvConfigPathWindows,
  defaultOpenIvDirInPrefix,
  defaultOpenIvDirWindows,
  ensureOpenIvXdndPreload,
  executableDirectory,
  findOpenIvInPrefix,
  findOpenIvWindows,
  installOpenIvPackage,
  launchDetached,
  runCommand,
  withLdPreload,
  type RunCommandResult,
} from "./openiv";
import { openUrl } from "./runtime";
import { setup } from "./setup";
import { clean, Terminal } from "./terminal";
import { checkRelease, downloadRelease, prepareBundle, releaseStatus } from "./updates";

type Installation = { path: string; source: "steam" | "epic" | "rockstar" | "custom" };
type Progress = { fraction: number; bytesTotal: number; bytesDownloaded: number; verifying?: boolean; totalFiles?: number };

const phases: Record<string, string> = {
  preflight: "Checking the GTA V installation",
  serverConnect: "Contacting the selected server",
  downloading: "Checking and updating multiplayer files",
  preparingBackup: "Preparing the game backup",
  serverFiles: "Checking and updating server files",
  patching: "Starting GTA V",
  running: "Game started",
};

function errorMessage(error: unknown) {
  const message = clean(error instanceof Error ? error.message : String(error));
  switch (message.toUpperCase()) {
    case "UNAUTHORIZED": return "Majestic rejected sign-in or the session expired. Try Sign in again.";
    case "VALIDATION": return "Majestic rejected the details. Check the values and try again.";
    case "INTERNAL": return "The launcher operation failed. Check your connection and try again.";
    default: return message;
  }
}

async function requireSignIn(app: Backend, ui: Terminal) {
  const state = await app.invoke<AuthState>("auth:get-state");
  return state.state === "signed-in" || await signIn(app, ui);
}

async function signIn(app: Backend, ui: Terminal) {
  const email = await ui.ask("Majestic ID", "Email or login", { max: 256 });
  if (email === undefined) return false;
  const password = await ui.ask("Majestic ID", "Password", { secret: true, max: 1024 });
  if (password === undefined) return false;
  ui.status("Majestic ID", "Checking whether verification is required…");
  const config = await app.invoke<Captcha>("auth:get-captcha-type", { action: "login" });
  const captcha = config.type === "none" ? undefined : await ui.cancellable(signal =>
    solveCaptcha(config, signal, url => ui.status(
      "Majestic ID", `Complete verification in your browser.\n${url}`, "Esc Cancel",
    )),
  );
  ui.status("Majestic ID", "Signing in…");
  let state = await app.invoke<AuthState>("auth:login", { email: email.trim(), password, captcha, rememberMe: true, foreignDevice: false });
  try {
    while (state.state === "requires-2fa" || state.state === "requires-email-confirm") {
      const challenge = state.twoFa;
      const phone = challenge?.via === "totp";
      const code = await ui.ask("Majestic ID", phone ? "Authenticator code" : `Email confirmation code${challenge?.maskedEmail ? " for " + challenge.maskedEmail : ""}`, { max: 32 });
      if (code === undefined) return false;
      ui.status("Majestic ID", "Verifying code…");
      try {
        state = challenge
          ? await app.invoke<AuthState>("auth:confirm-2fa", { challengeId: challenge.challengeId, code: code.trim() })
          : await app.invoke<AuthState>("auth:register-confirm-email", { code: code.trim() });
      } catch (error) {
        const retry = await ui.choose("Majestic ID", [{ value: true, label: "Enter the code again" }], { message: errorMessage(error) });
        if (!retry) return false;
      }
    }
    if (state.state !== "signed-in") throw new Error("Majestic ID sign-in did not finish. Try again.");
    return true;
  } finally {
    if (state.state === "requires-2fa") await app.invoke("auth:cancel-2fa");
  }
}

async function confirmAgreements(app: Backend, ui: Terminal) {
  const status = await app.invoke<{ state: "accepted" } | { state: "required"; pack: string }>("agreements:check");
  if (status.state === "accepted") return true;
  const url = "https://majestic-rp.ru/user-agreement.pdf";
  const decision = await ui.choose("Majestic RP terms", [
    { value: "read", label: "Read the terms in your browser" },
    { value: "accept", label: "Accept and continue" },
  ], { message: "Majestic requires your acceptance before joining." });
  if (decision === undefined) return false;
  if (decision === "read") {
    await openUrl(url);
    const accepted = await ui.choose("Majestic RP terms", [{ value: true, label: "Accept and continue" }], { message: url });
    if (!accepted) return false;
  }
  ui.status("Majestic RP terms", "Saving your acceptance…");
  await app.invoke("agreements:accept", { pack: status.pack });
  const current = await app.invoke<{ state: string }>("agreements:check");
  if (current.state !== "accepted") throw new Error("Majestic did not confirm your acceptance. Try again.");
  return true;
}

function progressText(progress: Progress) {
  const fraction = Math.min(1, Math.max(0, progress.fraction));
  const percent = Math.round(fraction * 100);
  if (progress.verifying) {
    const total = progress.totalFiles;
    const files = total ? `  ·  ${Math.round(fraction * total)} / ${total} files checked` : "";
    return `Verifying  ${percent}%${files}`;
  }
  const mb = (bytes: number) => (bytes / 1024 ** 2).toFixed(1);
  return `Downloading  ${percent}%  ·  ${mb(progress.bytesDownloaded)} / ${mb(progress.bytesTotal)} MiB`;
}

async function play(app: Backend, ui: Terminal, server: Server, forceVerify: boolean) {
  if (!await requireSignIn(app, ui) || !await confirmAgreements(app, ui)) return false;
  await app.assertOfficialLauncherClosed();
  ui.status(server.name, "Preparing game files…");
  await app.initializeFiles();
  const storage = await app.invoke<{ folder: string | null; chosen: boolean }>("gamefolder:get");
  if (!storage.chosen) {
    await selectStorage(app, ui);
    if (!(await app.invoke<{ chosen: boolean }>("gamefolder:get")).chosen) return false;
  }
  await app.initializeMods();
  if (forceVerify) {
    ui.status(server.name, "Resetting cached file verification…");
    await app.invoke("maintenance:force-reverify");
    // The backend only asks the game to recheck its resource cache after a crash or failed download.
    // The TUI exits before crashes are seen, so request the check directly.
    await app.invoke("storage:set-pref", { key: "settings.needResourceCheckPending", value: server.id });
  }

  let state: GameState = { kind: "preflight" };
  let cancel: Promise<unknown> | undefined;
  let lastStatus = "";
  const showStatus = (detail?: string) => {
    const label = phases[state.kind] ?? state.kind;
    const status = detail ? `${label}\n${detail}` : label;
    if (status === lastStatus) return;
    lastStatus = status;
    ui.status(server.name, status, "Esc Cancel");
  };
  const onState = app.subscribe<GameState>("game:state", current => {
    state = current;
    showStatus(current.phase?.replaceAll("_", " "));
  });
  const onProgress = app.subscribe<Progress>("downloads:progress", progress => showStatus(progressText(progress)));
  try {
    await ui.cancellable(async signal => {
      const stop = () => { cancel ??= app.invoke("game:cancel").catch(() => {}); };
      signal.addEventListener("abort", stop, { once: true });
      try {
        await app.invoke("game:play", {
          serverId: server.id, serverIp: server.ip, serverName: server.name,
          serverBranch: server.branch || "release", serverIsTest: server.isTest,
        });
        await cancel;
      } finally {
        signal.removeEventListener("abort", stop);
      }
    });
    if (cancel && state.kind === "idle") return false;
    if (state.kind === "running" || (state.kind === "exited" && state.success)) {
      await app.invoke("storage:set-pref", { key: "settings.lastVisitedServerId", value: server.id }).catch(() => {});
      return true;
    }
    throw new Error(state.message ?? state.reason ?? "The game did not report a successful handoff.");
  } finally {
    onState();
    onProgress();
  }
}

async function servers(app: Backend, ui: Terminal) {
  ui.status("Servers", "Fetching the Majestic server list…");
  const { servers } = await app.invoke<{ servers: Server[] }>("masterlist:refresh");
  const last = await app.invoke<string | null>("storage:get-pref", { key: "settings.lastVisitedServerId", defaultValue: null });
  const visible = servers.filter(server => server.showInLauncher && !server.isTest);
  const sorted = [...visible.filter(server => server.id === last), ...visible.filter(server => server.id !== last)];
  const server = await ui.choose("Servers", sorted.map(value => ({
    value, label: value.name, detail: `${value.status === "online" ? `${value.players} online` : value.status}${value.id === last ? "  ·  Last played" : ""}`,
  })), { filter: true, empty: "No servers listed. Go back and reopen Servers to retry." });
  if (!server) return false;
  if (server.status !== "online") throw new Error(`${server.name} is currently ${server.status}. Choose an online server.`);
  const action = await ui.choose(server.name, [
    { value: "join", label: "Join", detail: "Check for updates and install required files" },
    { value: "verify", label: "Verify files and join", detail: "Recheck launcher files and the game's resource cache" },
  ]);
  return action !== undefined && play(app, ui, server, action === "verify");
}

type ModGroup = { kind: "pack" | "variations"; id: string; label: string; children: ModEntry[] };
type ModEntry = ModGroup | { kind: "mod"; id: string; label: string };

function modCatalog(catalog: Mod[]): ModEntry[] {
  return catalog.map(mod => {
    const label = mod.name || mod.title || mod.id;
    if (!mod.parameters?.length) return { kind: "mod", id: mod.id, label };
    const children = mod.parameters.map((part): ModEntry => {
      const title = part.title || (part.isBase ? "Base mod" : part.id);
      if (!part.mods.length) return { kind: "mod", id: part.id, label: title };
      return {
        kind: "variations", id: part.id, label: title,
        children: part.mods.map(variant => ({ kind: "mod", id: variant.id, label: variant.title || variant.id })),
      };
    });
    return { kind: "pack", id: mod.id, label, children };
  });
}

function* modEntries(entry: ModEntry): Generator<ModEntry> {
  yield entry;
  if (entry.kind !== "mod") for (const child of entry.children) yield* modEntries(child);
}

async function majesticMods(app: Backend, ui: Terminal) {
  if (!await requireSignIn(app, ui)) return;
  await app.assertOfficialLauncherClosed();
  ui.status("Majestic Mods", "Reading the mod catalog and local install list…");
  await app.initializeMods();
  const catalog = modCatalog(await app.invoke<Mod[]>("mods:refresh-catalog"));
  const catalogIds = new Set(catalog.flatMap(entry => [...modEntries(entry)].map(item => item.id)));
  const path: ModGroup[] = [];
  let notice = "";
  while (true) {
    const installed = await app.invoke<{ id: string }[]>("mods:list-installed");
    const ids = new Set(installed.map(mod => mod.id));
    const current = path.at(-1);
    const entries: ModEntry[] = current
      ? [...current.children]
      : [...catalog, ...[...ids].filter(id => !catalogIds.has(id)).map((id): ModEntry => ({ kind: "mod", id, label: id }))];
    if (current && ids.has(current.id) && !entries.some(entry => [...modEntries(entry)].some(item => item.kind === "mod" && item.id === current.id))) {
      entries.unshift({ kind: "mod", id: current.id, label: `${current.label} (installed copy)` });
    }
    const title = ["Majestic Mods", ...path.map(entry => entry.label)].join(" / ");
    const choice = await ui.choose<ModEntry | "update">(title, [
      ...(!current ? [{ value: "update" as const, label: "Check and apply mod updates" }] : []),
      ...entries.map(entry => {
        if (entry.kind === "mod") {
          return { value: entry, label: entry.label, detail: ids.has(entry.id) ? "Installed" : undefined, keywords: entry.id };
        }
        const nested = [...modEntries(entry)];
        const installedCount = new Set(nested.filter(item => ids.has(item.id)).map(item => item.id)).size;
        const items = entry.kind === "pack" ? "mods" : "variations";
        const count = entry.children.length;
        const noun = count === 1 ? items.slice(0, -1) : items;
        const detail = `${entry.kind === "pack" ? "Pack · " : ""}${count} ${noun}${installedCount ? ` · ${installedCount} installed` : ""}`;
        return { value: entry, label: entry.label, detail, keywords: nested.map(item => `${item.label} ${item.id}`).join(" ") };
      }),
    ], { filter: true, message: notice || (!catalog.length ? "No catalog entries returned. Reopen Majestic Mods to refresh." : "") });
    if (!choice) {
      if (!path.pop()) return;
      notice = "";
      continue;
    }
    if (choice !== "update" && choice.kind !== "mod") {
      path.push(choice);
      notice = "";
      continue;
    }
    await app.assertOfficialLauncherClosed();
    if (await app.invoke("game:is-process-alive")) throw new Error("Close GTA V before managing mods.");
    if (choice === "update") {
      ui.status("Majestic Mods", "Checking installed mods for updates…");
      const result = await app.invoke<{ updated: string[]; removed: string[]; failed: unknown[] }>("mods:check-and-update");
      notice = `${result.updated.length} updated, ${result.removed.length} removed, ${result.failed.length} failed.`;
      continue;
    }
    const operation = ids.has(choice.id) ? "Uninstall" : "Install";
    if (!await ui.choose(choice.label, [{ value: true, label: operation }])) continue;
    ui.status(choice.label, operation === "Install" ? "Preparing the download…" : "Removing mod files…");
    const off = app.subscribe<Progress>("mods:progress", progress => ui.status(choice.label, progressText(progress)));
    try {
      const result = await app.invoke<Result<void>>(`mods:${operation.toLowerCase()}`, { modId: choice.id });
      notice = result.ok ? `${choice.label} ${operation === "Install" ? "installed" : "removed"}.`
        : result.message ?? result.reason ?? "The mod operation failed.";
    } finally { off(); }
  }
}

type OpenIvHost = {
  find(): string | undefined;
  installDir(): string;
  configXmlPath(): string;
  windowsInstallDir(): string;
  winePrefix?: string;
  displayPath(path: string): string;
  open(path: string): Promise<void>;
  runWindowsCommand(args: string[], signal?: AbortSignal): Promise<RunCommandResult>;
  inWinePrefix: boolean;
};

async function installOpenIv(ui: Terminal, openIv: OpenIvHost) {
  ui.status("OpenIV", "Checking latest OpenIV release…", "Esc Cancel");
  let lastProgress = 0;
  const installed = await ui.cancellable(async signal => {
    try {
      return await installOpenIvPackage(openIv.installDir(), signal, {
        onStage: stage => ui.status("OpenIV", stage, "Esc Cancel"),
        onProgress: (bytes, total) => {
          if (Date.now() - lastProgress < 125 && bytes !== total) return;
          lastProgress = Date.now();
          const status = bytes === total
            ? "Verifying OpenIV package checksum…"
            : progressText({ fraction: bytes / total, bytesTotal: total, bytesDownloaded: bytes });
          ui.status("OpenIV", status, "Esc Cancel");
        },
      }, {
        windowsInstallDir: openIv.windowsInstallDir(),
        configXmlPath: openIv.configXmlPath(),
        winePrefix: openIv.winePrefix,
        runWindowsCommand: openIv.runWindowsCommand,
      });
    } catch (error) {
      if (signal.aborted) return undefined;
      throw error;
    }
  });
  if (!installed) return "OpenIV installation cancelled.";
  return `OpenIV ${installed.version} installed.`;
}

async function modsMenu(getBackend: () => Promise<Backend>, ui: Terminal, openIv: OpenIvHost) {
  let notice = "";
  while (true) {
    const installedPath = openIv.find();
    const choice = await ui.choose<"majestic" | "open-openiv" | "install-openiv">("Mods", [
      { value: "majestic", label: "Majestic Mods", detail: "Browse and manage Majestic mod packs" },
      ...(installedPath
        ? [{ value: "open-openiv" as const, label: "Open OpenIV", detail: openIv.displayPath(installedPath) }]
        : [{
            value: "install-openiv" as const,
            label: "Install OpenIV",
            detail: openIv.inWinePrefix ? "Download and install into Wine prefix" : "Download and install OpenIV",
          }]),
    ], { message: notice });
    if (!choice) return;
    notice = "";
    try {
      if (choice === "majestic") {
        await majesticMods(await getBackend(), ui);
        continue;
      }
      if (choice === "open-openiv") {
        const currentPath = openIv.find();
        if (!currentPath) {
          notice = "OpenIV executable was not found. Install OpenIV first.";
          continue;
        }
        ui.status("OpenIV", openIv.inWinePrefix ? "Starting OpenIV in the Wine prefix…" : "Starting OpenIV…");
        await openIv.open(currentPath);
        notice = openIv.inWinePrefix ? "OpenIV started in the Wine prefix." : "OpenIV started.";
        continue;
      }
      notice = await installOpenIv(ui, openIv);
    } catch (error) {
      notice = errorMessage(error);
    }
  }
}

async function files(app: Backend, ui: Terminal, mapPath: (path: string) => string) {
  ui.status("Game files", "Reading install and storage settings…");
  await app.initializeFiles();
  let notice = "";
  while (true) {
    const current = await app.invoke<Installation | null>("gameinstall:get");
    const folder = await app.invoke<{ folder: string | null }>("gamefolder:get");
    const action = await ui.choose("Game files", [
      { value: "detect", label: "Detect GTA V Legacy", detail: current?.path ?? "No install selected" },
      { value: "path", label: "Enter a GTA V Legacy folder" },
      { value: "storage", label: "Select multiplayer storage", detail: folder.folder ?? "Storage unavailable" },
      { value: "permissions", label: "Repair file permissions" },
      { value: "verify", label: "Verify files on the next launch" },
    ], { message: notice });
    if (!action) return;
    if (action === "storage") {
      notice = await selectStorage(app, ui) ?? "";
      continue;
    }
    if (action === "verify" || action === "permissions") {
      await app.assertOfficialLauncherClosed();
      if (await app.invoke("game:is-process-alive")) throw new Error("Close GTA V before repairing its files.");
      ui.status("Game files", action === "verify" ? "Refreshing verification state…" : "Repairing permissions…");
      await app.invoke(action === "verify" ? "maintenance:force-reverify" : "maintenance:fix-permissions");
      notice = action === "verify" ? "The next launch will verify game files." : "File permissions repaired.";
      continue;
    }
    let install: Installation | undefined;
    if (action === "detect") {
      ui.status("Game files", "Looking for the Steam, Epic, and Rockstar installs…");
      const found = await app.invoke<Installation[]>("gameinstall:detect");
      install = await ui.choose("Detected GTA V installs", found.map(value => ({ value, label: value.path, detail: value.source })),
        { empty: "No GTA V Legacy installation found. Enter its folder manually." });
    } else {
      const path = await ui.ask("Game files", "Full path to the GTA V Legacy folder");
      if (path) install = { path: mapPath(path.trim().replace(/^"|"$/g, "")), source: "custom" };
    }
    if (!install) continue;
    const result = await app.invoke<Result<void>>("gameinstall:set-path", install);
    notice = result.ok ? "GTA V Legacy folder saved." : `Could not use that folder (${result.reason ?? "invalid folder"}).`;
  }
}

async function selectStorage(app: Backend, ui: Terminal) {
  await app.assertOfficialLauncherClosed();
  if (await app.invoke("game:is-process-alive")) throw new Error("Close GTA V before changing its storage.");
  ui.status("Multiplayer storage", "Looking for drives with room for Majestic files…");
  const drives = await app.invoke<{ disk: string; suitable: boolean; installed: boolean; freeBytes: number | null }[]>("gamefolder:list-installable-disks");
  const disk = await ui.choose("Multiplayer storage", drives.filter(drive => drive.suitable || drive.installed).map(drive => ({
    value: drive.disk, label: drive.disk,
    detail: drive.installed ? "Majestic files found" : drive.freeBytes === null ? undefined : `${Math.floor(drive.freeBytes / 1024 ** 3)} GiB free`,
  })), { empty: "No eligible drives found. Free up space and try again." });
  if (!disk) return;
  ui.status("Multiplayer storage", "Checking the selected drive…");
  const plan = await app.invoke<{ filesExist: boolean; fromDisk: string | null; fits: boolean; targetHasGame: boolean }>("gamefolder:migration-plan", { disk });
  if (plan.fromDisk === disk || plan.targetHasGame || !plan.filesExist) {
    const result = await app.invoke<Result<void>>("gamefolder:set-disk", { disk, explicit: true });
    return result.ok ? `Multiplayer storage set to ${disk}.` : `Cannot use ${disk} (${result.reason}).`;
  }
  if (!plan.fits) return `There is not enough space on ${disk}.`;
  if (!await ui.choose("Multiplayer storage", [{ value: true, label: `Move Majestic files to ${disk}` }], { message: "This moves your existing multiplayer files." })) return;
  ui.status("Multiplayer storage", "Preparing to move files…", "Esc Cancel");
  const off = app.subscribe<{ fraction: number }>("gamefolder:migration-progress", progress =>
    ui.status("Multiplayer storage", `Moving files  ${Math.round(progress.fraction * 100)}%`, "Esc Cancel"),
  );
  try {
    const result = await ui.cancellable(async signal => {
      const stop = () => { void app.invoke("gamefolder:migration-cancel").catch(() => {}); };
      signal.addEventListener("abort", stop, { once: true });
      try { return await app.invoke<Result<void>>("gamefolder:migration-start", { disk }); }
      finally { signal.removeEventListener("abort", stop); }
    });
    return result.ok ? `Multiplayer storage set to ${disk}.` : result.message ?? result.reason ?? "The files could not be moved.";
  } finally { off(); }
}

async function updates(ui: Terminal) {
  ui.status("Launcher updates", "Checking the Majestic release manifest…");
  const release = await checkRelease();
  const action = await ui.choose("Launcher updates", [
    { value: "download", label: "Download and verify the official installer", detail: `${Math.ceil(release.size / 1024 ** 2)} MiB` },
  ], { message: releaseStatus(release) });
  if (!action) return;
  const directory = await ui.ask("Launcher updates", `Save directory, for example ${join(homedir(), "Downloads")}`);
  if (!directory) return;
  ui.status("Launcher updates", "Starting the download…", "Esc Cancel");
  let lastProgress = 0;
  const path = await ui.cancellable(signal => downloadRelease(release, directory, signal, (bytes, total) => {
    if (Date.now() - lastProgress < 125 && bytes !== total) return;
    lastProgress = Date.now();
    const status = bytes === total ? "Verifying the installer checksum…" :
      progressText({ fraction: bytes / total, bytesTotal: total, bytesDownloaded: bytes });
    ui.status("Launcher updates", status, "Esc Cancel");
  }));
  await ui.choose("Launcher updates", [{ value: true, label: "Back to launcher" }], {
    message: `Checksum verified. Saved to ${path}`,
  });
}

type Startup = {
  connect(): Promise<Backend>;
  mapPath(path: string): string;
  gta?: string;
  prefix?: { path: string; stop(onForce: () => void): Promise<"already-stopped" | "stopped" | "killed"> };
  openIv: OpenIvHost;
};

async function run(startup: Startup) {
  const ui = new Terminal();
  const prefix = process.platform === "linux" ? startup.prefix : undefined;
  let app: Backend | undefined;
  const getBackend = async () => {
    if (app) return app;
    ui.status("Launcher", "Verifying the installed Majestic backend…");
    const connected = await startup.connect();
    try {
      if (startup.gta) {
        const result = await connected.invoke<Result<void>>("gameinstall:set-path", { path: startup.mapPath(startup.gta), source: "custom" });
        if (!result.ok) throw new Error(`Could not use the specified GTA V Legacy folder (${result.reason ?? "invalid folder"}).`);
      }
    } catch (error) {
      await connected.close().catch(() => {});
      throw error;
    }
    return app = connected;
  };
  try {
    if (!prefix) await getBackend();
    let notice = "";
    while (true) {
      const account = await app?.invoke<AuthState>("auth:get-state");
      const action = await ui.choose("Launcher", [
        { value: "servers", label: "Play · Servers" },
        { value: "mods", label: "Mods" },
        { value: "files", label: "Game files" },
        { value: "updates", label: "Launcher updates" },
        { value: "account", label: "Majestic ID", detail: account?.user?.nickname },
        ...(prefix ? [{ value: "stop-prefix", label: "Stop Wine prefix" }] : []),
        { value: "quit", label: "Quit" },
      ], { message: notice });
      if (action === undefined || action === "quit") return;
      notice = "";
      try {
        if (action === "stop-prefix" && prefix) {
          const confirm = await ui.choose("Stop Wine prefix", [{ value: true, label: "Stop all apps", detail: prefix.path }],
            { message: "Apps still running after 10 seconds will be forced to close." });
          if (!confirm) continue;
          ui.status("Stop Wine prefix", "Waiting for apps to close…");
          void app?.close().catch(() => {});
          app = undefined;
          const result = await prefix.stop(() => ui.status("Stop Wine prefix", "Force-stopping the prefix…"));
          notice = result === "killed" ? "Wine prefix force-stopped." :
            result === "already-stopped" ? "Wine prefix was already stopped." : "Wine prefix stopped.";
          continue;
        }
        if (action === "updates") { await updates(ui); continue; }
        if (action === "mods") { await modsMenu(getBackend, ui, startup.openIv); continue; }
        const backend = await getBackend();
        if (action === "servers" && await servers(backend, ui)) return "GTA V started. Majestic TUI exited.";
        if (action === "files") await files(backend, ui, startup.mapPath);
        if (action === "account") {
          const current = account ?? await backend.invoke<AuthState>("auth:get-state");
          const accountAction = await ui.choose("Majestic ID", [
            { value: "session", label: current.state === "signed-in" ? "Sign out" : "Sign in" },
            { value: "site", label: "Go to Majestic ID site" },
          ]);
          if (accountAction === undefined) continue;
          if (accountAction === "site") {
            await openUrl("https://id.majestic-rp.ru/");
            continue;
          }
          if (current.state === "signed-in") {
            ui.status("Majestic ID", "Signing out…");
            await backend.invoke("auth:logout");
            notice = "Signed out.";
          } else if (await signIn(backend, ui)) notice = "Signed in.";
        }
      } catch (error) { notice = errorMessage(error); }
    }
  } finally {
    ui.close();
    await app?.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      launcher: { type: "string", short: "l" }, gta: { type: "string" },
      "wine-bun": { type: "string" }, "wine-prefix": { type: "string" }, proton: { type: "string" },
      "compat-data": { type: "string" }, "steam-root": { type: "string" },
      "check-updates": { type: "boolean" }, "download-update": { type: "string" },
      "prepare-backend": { type: "string" },
      config: { type: "string" }, setup: { type: "boolean" },
      doctor: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(`Majestic TUI

  bun --smol src/index.ts [--launcher <folder>] [--gta <folder>] [--doctor]
  bun src/index.ts --setup [--config <file>]
  bun --smol src/index.ts --wine-bun <bun.exe> --wine-prefix <folder> [--launcher <folder>]
  bun --smol src/index.ts --wine-bun <bun.exe> --proton <folder> --compat-data <folder> [--gta <folder>]
  bun src/index.ts --check-updates
  bun src/index.ts --download-update <folder>
  bun src/index.ts --prepare-backend <folder>

Game operations use the verified Majestic Launcher 6.3.19 or 6.3.20 CIS backend.`);
    return;
  }
  if (values["check-updates"] || values["download-update"] || values["prepare-backend"]) {
    const release = await checkRelease();
    console.log(releaseStatus(release));
    if (values["download-update"]) {
      console.log("Checksum verified. Saved to " + await downloadRelease(release, values["download-update"], AbortSignal.timeout(30 * 60_000)));
    }
    if (values["prepare-backend"]) {
      console.log("Backend verified. Pass --launcher " + JSON.stringify(await prepareBundle(release, values["prepare-backend"])));
    }
    return;
  }
  if (process.platform === "linux") {
    const path = values.config ? resolve(values.config) : configPath();
    const saved = await readConfig(path);
    const flags = {
      launcher: values.launcher, windowsBun: values["wine-bun"], winePrefix: values["wine-prefix"],
      proton: values.proton, compatData: values["compat-data"], steamRoot: values["steam-root"], gta: values.gta,
    };
    let settings = mergeOptions(saved ?? {}, flags);
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const automatic = !saved && !Object.values(flags).some(value => value !== undefined) &&
      !process.env.WINEPREFIX && !process.env.MAJESTIC_PROTON;
    if (values.setup || automatic) {
      if (!values.setup && (values.doctor || !interactive)) {
        throw new Error("Run with --setup to configure your launcher first.");
      }
      const configured = await setup(settings, path, saved !== undefined, interactive && !flags.proton && !flags.winePrefix);
      if (!configured || values.setup) return;
      settings = configured;
    }
    const launch = linuxLaunch(settings);
    const result = values.doctor ? await linuxDoctor(launch) :
      await run({
        connect: () => connectLinux(launch),
        mapPath: launch.mapPath,
        gta: settings.gta,
        prefix: { path: launch.cwd, stop: launch.stopPrefix },
        openIv: {
          find: () => findOpenIvInPrefix(launch.cwd),
          installDir: () => defaultOpenIvDirInPrefix(launch.cwd),
          configXmlPath: () => defaultOpenIvConfigPathInPrefix(launch.cwd),
          windowsInstallDir: () =>
            `C:\\${relative(join(launch.cwd, "drive_c"), defaultOpenIvDirInPrefix(launch.cwd)).replaceAll("/", "\\")}\\`,
          winePrefix: launch.cwd,
          displayPath: path => launch.mapPath(path),
          open: async path => {
            const preload = await ensureOpenIvXdndPreload(dataDirectory());
            await launch.openInPrefix(path, preload ? { LD_PRELOAD: withLdPreload(process.env.LD_PRELOAD, preload) } : undefined);
          },
          runWindowsCommand: launch.runCommandInPrefix,
          inWinePrefix: true,
        },
      });
    if (result) console.log(result);
    return;
  }
  if (values.setup || values.config) throw new Error("The setup wizard and config file are available on Linux.");
  const installation = installationPath(values.launcher);
  if (!installation) throw new Error("Majestic Launcher install not found. Pass --launcher with its installation folder.");
  const result = values.doctor ? await doctor(installation) :
    await run({
      connect: () => connect(installation),
      mapPath: path => path,
      gta: values.gta,
      openIv: {
        find: () => findOpenIvWindows(),
        installDir: () => defaultOpenIvDirWindows(),
        configXmlPath: () => defaultOpenIvConfigPathWindows(),
        windowsInstallDir: () => defaultOpenIvDirWindows(),
        displayPath: path => path,
        open: path => launchDetached(path, [], { cwd: executableDirectory(path, tmpdir()) }),
        runWindowsCommand: (args, signal) => runCommand(args, { signal }),
        inWinePrefix: false,
      },
    });
  if (result) console.log(result);
}

await main().catch(error => {
  console.error(`Majestic TUI: ${errorMessage(error)}`);
  process.exitCode = 1;
});
