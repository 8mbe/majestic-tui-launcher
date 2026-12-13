# Majestic TUI

A keyboard-driven Majestic RP launcher for GTA V Legacy. Browse live servers, sign in with Majestic ID, manage mods, and configure or repair game files. The TUI exits after the game backend reports a successful handoff.

## Run on Linux

The terminal UI and launcher update checker run in Linux Bun. Wine or Proton runs the Windows game backend with Windows x64 Bun in the same prefix as GTA V Legacy. Use a prefix where GTA V already runs. Close the official launcher before starting the TUI.

### First run

Start the launcher from a terminal. The first run asks for your Wine prefix or Proton and compatdata paths. It can also remember the GTA V Legacy folder.

```sh
bun --smol src/index.ts
```

Setup uses 7-Zip to prepare the verified Majestic backend and Windows Bun in the XDG data directory, usually `~/.local/share/majestic-tui`. You can supply existing copies with `--launcher` and `--wine-bun`.

Launch settings go in `$XDG_CONFIG_HOME/majestic-tui/config.json`, usually `~/.config/majestic-tui/config.json`. Run `--setup` to change them, or edit the JSON. Use `--config <file>` for a separate configuration. Command-line paths override saved settings for that run. Sign in from the TUI when you're ready to join.

### Setup with known paths

With Wine, pass the prefix you use for GTA V. Omit `--setup` to use the flags for a single launch.

```sh
bun src/index.ts --setup \
  --wine-prefix "$HOME/.wine-gta"
```

With Proton, pass the Proton tool and the GTA V Legacy Steam compatdata directory.

```sh
bun src/index.ts --setup \
  --proton "$HOME/.local/share/Steam/steamapps/common/Proton 10.0" \
  --compat-data "$HOME/.local/share/Steam/steamapps/compatdata/271590" \
  --gta "$HOME/.local/share/Steam/steamapps/common/Grand Theft Auto V"
```

Use `--launcher` to locate a custom Majestic install and `--steam-root` for a custom Steam install. The Linux TUI translates host paths through the prefix's drive mappings. After setup, run `bun src/index.ts --doctor` to check the backend, its native addon, and session encryption.

Choose **Stop Wine prefix** to close the apps in the configured prefix. If the prefix is still running after 10 seconds, the launcher force-stops it.

With 7-Zip available, this command can prepare a copy of the required files beside an existing installation. Pass the printed `--launcher` path when opening the TUI.

```sh
bun src/index.ts --prepare-backend "${XDG_DATA_HOME:-$HOME/.local/share}/majestic-tui"
```

## Join and update

Select a server and choose **Join**. The Majestic backend checks installed mods and the current client and server manifests. It verifies local files and downloads missing or changed files before handing off to GTA V. Choose **Verify files and join** to clear the file verification cache before running the same checks.

Use **Launcher updates** in the TUI or these commands to check the publisher's release manifest. The download command checks the installer size and SHA-512 before saving it.

```sh
bun src/index.ts --check-updates
bun src/index.ts --download-update "$HOME/Downloads"
```

Installers are saved for manual installation. The game backend adapter supports the verified 6.3.19, 6.3.20, and 6.3.25 CIS releases. Newer releases need a compatibility check before the TUI can load them.

## Run on Windows

With Windows x64 Bun, close Majestic Launcher and run this command from the project folder.

```powershell
bun --smol src/index.ts
```

For a custom installation, pass `--launcher "D:\Games\Majestic Launcher"`. Use `--doctor` for the backend check.

Use Up and Down to move, Enter to select, and Escape or Ctrl+C to go back. Type to filter servers and mods. Sign-in uses the default browser for Majestic's CAPTCHA when required. Windows DPAPI protects the TUI session in a separate profile under `%LOCALAPPDATA%\Majestic TUI` inside Windows or the compatibility prefix. Game files, the file verification cache, and installed mods use Majestic's normal locations.

In **Mods**, choose **Majestic Mods** to browse packs and variations, or install and open **OpenIV** inside the configured Wine prefix.
