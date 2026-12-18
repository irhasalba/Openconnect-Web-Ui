# AIOVpn - Dual-Mode GlobalProtect & WireGuard Linux Desktop Client

Native Linux desktop client (v2.0, formerly **GP Connect**) for **GlobalProtect VPN** (`gpclient` from [yuezk/GlobalProtect-openconnect](https://github.com/yuezk/GlobalProtect-openconnect)) and **WireGuard VPN** (`wg-quick` / `wg`), built with **Electrobun** and **Bun**.

## Architecture Overview

AIOVpn v2.0 replaces the legacy local HTTP server and browser UI with a compact native desktop application:

- **Native Desktop Shell**: **Electrobun** (`bundleCEF: false`, `rpcTransport: 'native'`) using Linux **WebKitGTK 4.1**, **GTK3**, and **Ayatana AppIndicator3** — no embedded Chromium/CEF and zero open TCP/WebSocket ports.
- **Typed IPC**: **Electroview RPC** (`src/shared/rpc.ts`) connects the Bun main process (`src/bun/index.ts`) and WebKitGTK view (`src/mainview/app.ts`) over Electrobun's native bridge with real-time push updates (`statusChanged`, `toolsChanged`) and zero HTTP polling.
- **Persistent XDG Storage**: Built-in `bun:sqlite` (`src/bun/db.ts`) stored at `~/.local/share/gp-connect/portals.db` with automatic first-run migration from a legacy repo `portals.db`.
- **Single-Instance & System Tray**: Unix domain socket lock (`src/bun/single-instance.ts`) focuses the existing window on re-launch, while `src/bun/tray-controller.ts` handles close-to-tray and clean VPN shutdown on quit.

## Features

- **Dual Mode (GlobalProtect & WireGuard)**: Switch modes directly from the main card; connecting a new mode or profile automatically disconnects any active VPN tunnel first.
- **1-Click GlobalProtect Flow**: Saved portal selector and direct portal host input (`your-vpn-tunnel.com`) are immediately visible with automatic `last_portal` and `recent_portals` persistence, SAML/SSO browser launch, and inline username/password/OTP prompts.
- **WireGuard `.conf` Management**: Import `.conf` files or paste configuration text into SQLite (`portals.db`); transient `0600` config files are written to the runtime dir only during `wg-quick up/down` and deleted immediately afterward.
- **Live WireGuard Telemetry**: Displays Address, Endpoint, Latest Handshake, and Rx/Tx transfer bytes from `wg show`.
- **System Tray & Clean Lifecycle**: State-aware tray icons (`disconnected`, `connecting`, `connected`), **Show/Hide Window**, **Disconnect**, and **Quit** actions.
- **Real-time Logs & Tool Diagnostics**: Live GlobalProtect and WireGuard output logs plus tool/sudo verification in **Settings**.

## Requirements

- **Linux x86_64** desktop environment
- **Bun** (auto-installed via `./setup.sh`)
- **Desktop runtime libraries**: WebKitGTK 4.1 (`libwebkit2gtk-4.1-0`), GTK3 (`libgtk-3-0` or `libgtk-3-0t64`), Ayatana AppIndicator3 (`libayatana-appindicator3-1`), and librsvg (`librsvg2-2`)
- **GlobalProtect mode**: `gpclient` (`/usr/bin/gpclient`) and `openconnect` (`/usr/sbin/openconnect`)
- **WireGuard mode**: `wireguard-tools` (`wg` & `wg-quick`)
- **Passwordless sudo (`sudo -n`)** for VPN binaries (configured automatically by `./setup.sh`)

## Setup (One-Time)

Run the setup script from the repository root:

```bash
./setup.sh
```

`./setup.sh` will:
1. Install **Bun** if not already installed.
2. Install `openconnect`, `wireguard-tools`, and Electrobun Linux runtime libraries (`libwebkit2gtk-4.1-0`, `libgtk-3-0` / `libgtk-3-0t64`, `libayatana-appindicator3-1`, `librsvg2-2` on `apt`, or print equivalent commands for `dnf`/`pacman`).
3. Run `bun install` and prepare the Electrobun Hutch devkit (`.hutch/devkit/`).
4. Configure passwordless sudo at `/etc/sudoers.d/globalprotect-openconnect` for `openconnect`, `gpclient`, `gpauth`, `wg-quick`, and `wg`.
5. Configure Ubuntu's AppArmor local override (`/etc/apparmor.d/local/wg-quick`) when `/etc/apparmor.d/wg-quick` is present so `wg-quick` can read AIOVpn's transient runtime configs.

Verify passwordless sudo:

```bash
sudo -n gpclient --version
sudo -n wg --version
```

## Desktop Installation (Double-Click Launcher)

Build and install the standalone desktop app and `.desktop` launchers:

```bash
./install-desktop.sh
```

(You can also run `bun run install:desktop`.)

What `./install-desktop.sh` does:
- Ensures dependencies (`node_modules`) and `.hutch/devkit` are prepared, then runs `bun run build`.
- Creates `$XDG_DATA_HOME/gp-connect` (default `~/.local/share/gp-connect`) with mode `0700` and, if a legacy `<repo>/portals.db` exists while the target `portals.db` does not, migrates it automatically (including `-wal`/`-shm` sidecars) with mode `0600` without ever overwriting an existing database.
- Installs the built Linux bundle (`build/dev-linux-x64/AIOVpn-dev`) into `$XDG_DATA_HOME/gp-connect/app/` without touching `portals.db`.
- Installs the `256x256` icon to `~/.local/share/icons/hicolor/256x256/apps/gp-connect.png`.
- Writes `~/.local/share/applications/gp-connect.desktop` (`Name=AIOVpn`) pointing `Exec` to the installed `app/bin/launcher` with `StartupWMClass=AIOVpn-dev` for dock/taskbar grouping.
- If `~/Desktop` exists, copies the launcher to `~/Desktop/gp-connect.desktop`, marks it executable (`chmod +x`), and marks it trusted (`gio set ... metadata::trusted true` when `gio` is available) so you can double-click it directly.

Re-running `./install-desktop.sh` after pulling updates replaces the installed `app/` bundle cleanly while preserving your saved portals, WireGuard profiles, and preferences in `portals.db`.

## Usage

Launch **AIOVpn** from your desktop application menu or double-click the **AIOVpn** desktop shortcut. Launching it a second time brings the existing window to the front.

### GlobalProtect Mode (1-Click Flow)
1. Select **GlobalProtect** in the mode switcher.
2. Pick a saved portal from the dropdown or type a portal host directly (e.g., `vpn.company.com`, without `https://`).
3. Click **Connect VPN**.
   - **SAML / SSO portals**: your default browser opens automatically to complete sign-in.
   - **Username / password / OTP portals**: answer prompts directly inside the card.
4. Click the edit button next to the portal dropdown to add, edit, or delete saved portals.

### WireGuard Mode
1. Select **WireGuard** in the mode switcher.
2. Click the edit button next to the WireGuard dropdown to open **Manage WireGuard Profiles**.
3. Import a `.conf` file or paste `.conf` content, optionally set a profile name, and click **Import Profile**.
4. Choose a profile and click **Connect WireGuard**. Live address, endpoint, handshake time, and transfer stats appear in the card.

### System Tray & Window Behavior

- **Close window (`X`)**: When a system tray host (`org.kde.StatusNotifierWatcher`) is active, closing the window hides AIOVpn to the tray without disconnecting your VPN. If no tray host is available, closing the window disconnects any active tunnel and exits.
- **Tray menu**: Shows current connection status, **Show Window** / **Hide Window**, **Disconnect** (when connecting/connected), and **Quit**.
- **Full exit**: Choose **Quit** from the tray menu, click **Quit App** in **Settings**, or send `SIGINT`/`SIGTERM` (also intercepted via Electrobun's `before-quit` hook on desktop session quit). AIOVpn cleanly disconnects active tunnels (waiting for any in-flight switch/connect up to 40s), stops background timers, closes SQLite, and removes its single-instance socket before exiting.

## XDG Storage & Automatic Legacy Migration

AIOVpn stores portals, WireGuard profiles, and UI preferences (`ui_mode`, `last_portal`, `recent_portals`, `last_wg_profile_id`) in SQLite:

- **Default path**: `$XDG_DATA_HOME/gp-connect/portals.db` (defaults to `~/.local/share/gp-connect/portals.db`).
- **Override**: Set `GP_CONNECT_DB_PATH` to use a custom database path.
- **Permissions**: The data directory is created with mode `0700` and `portals.db` with mode `0600`.
- **Automatic v1 migration**: If the target XDG `portals.db` does not exist, AIOVpn migrates a legacy `portals.db` (plus any `-wal`/`-shm` sidecars) with mode `0600` without overwriting any existing target database. Migration runs automatically during `./install-desktop.sh` (from `<repo>/portals.db`) and on app startup by checking `$GP_CONNECT_LEGACY_DB_PATH`, `$PWD/portals.db` (covering `bun run dev` launched from the repo root since Electrobun's launcher `chdir`s into `<bundle>/bin/`), and `process.cwd()/portals.db`.

> **Compatibility note:** Existing internal identifiers and paths (`gp-connect` data/runtime directories, `gp-connect.desktop`, `GP_CONNECT_DB_PATH`, `GP_CONNECT_LEGACY_DB_PATH`, `id.gpconnect.desktop`, and AppArmor rules) are intentionally preserved from the original **GP Connect** release so upgrades keep existing databases and system rules intact.

## Development

```bash
# Install dependencies and prepare the Electrobun Hutch devkit (.hutch/devkit/)
bun install

# Run Electrobun desktop app in dev mode
bun run dev

# Build the Linux app bundle (outputs to build/dev-linux-x64/AIOVpn-dev)
bun run build

# Run the full test suite
bun test
```

## Troubleshooting

### Missing Linux desktop runtime libraries
If the launcher reports missing shared libraries (`libwebkit2gtk-4.1.so.0`, `libgtk-3.so.0`, `libayatana-appindicator3.so.1`, etc.), run `./setup.sh` or install them manually:
- **Ubuntu/Debian**: `sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0t64 libayatana-appindicator3-1 librsvg2-2` (use `libgtk-3-0` on older Debian/Ubuntu releases)
- **Fedora/RHEL**: `sudo dnf install webkit2gtk4.1 gtk3 libappindicator-gtk3 librsvg2`
- **Arch/Manjaro**: `sudo pacman -S webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg`

### Error: `"sudo requires password"`
Passwordless sudo is not configured. Re-run `./setup.sh` or inspect `/etc/sudoers.d/globalprotect-openconnect`.

### Error: `"wg-quick: ... Permission denied"` on temporary `.conf`
On Ubuntu 25.04+ / 26.04+, `/etc/apparmor.d/wg-quick` restricts where `wg-quick` may read `.conf` files. Run `./setup.sh` or add the local override:

```bash
sudo tee -a /etc/apparmor.d/local/wg-quick > /dev/null <<'EOF'
file r @{run}/user/@{uid}/gp-connect/*.conf,
file r /tmp/gp-connect-@{uid}/*.conf,
EOF
sudo apparmor_parser -r /etc/apparmor.d/wg-quick
```

### Error: `"gpclient not found"` or `"openconnect not found"`
Install [GlobalProtect-openconnect](https://github.com/yuezk/GlobalProtect-openconnect) (`gpclient`) and `openconnect` (via `./setup.sh` or your distro package manager). Both are checked before starting a GlobalProtect connection.

### System tray icon not visible (GNOME)
GNOME Shell does not include an AppIndicator tray by default. Install and enable the AppIndicator extension (`gnome-shell-extension-appindicator`). When no `StatusNotifierWatcher` is active, AIOVpn automatically falls back to exiting cleanly when the main window is closed.

### Browser does not open for SAML login
1. Ensure you are running inside an active desktop session (`DISPLAY` or `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`).
2. Verify a default browser is configured (`xdg-open https://example.com`).
3. Test `gpclient` directly:
   ```bash
   sudo gpclient connect your-vpn-tunnel.com --browser
   ```

## Folder Structure

```
gp_connect/
├── src/
│   ├── bun/
│   │   ├── index.ts              # Electrobun entrypoint, BrowserWindow & Tray setup
│   │   ├── db.ts                 # XDG SQLite storage, prefs, and legacy migration
│   │   ├── vpn-service.ts        # Dual-mode GP/WG state machine & live stats ticker
│   │   ├── wireguard.ts          # .conf parser, transient temp-file runner, wg show stats
│   │   ├── tray-controller.ts    # Tray menu/icon state, close-to-tray & shutdown lifecycle
│   │   └── single-instance.ts    # Unix domain socket lock for single-instance focus
│   ├── mainview/
│   │   ├── index.html            # Compact sidebar-free desktop UI
│   │   ├── style.css             # Desktop UI styling
│   │   └── app.ts                # Electroview RPC frontend logic
│   └── shared/
│       └── rpc.ts                # Typed Electrobun RPC schema & shared interfaces
├── assets/
│   ├── icon.png                  # App icon (256x256)
│   ├── tray-disconnected.png     # Tray icon: disconnected (32x32)
│   ├── tray-connecting.png       # Tray icon: connecting (32x32)
│   └── tray-connected.png        # Tray icon: connected (32x32)
├── electrobun.config.ts          # Electrobun v2 Linux desktop build config
├── package.json                  # Scripts & Electrobun dependency
├── bun.lock                      # Lockfile
├── tsconfig.json                 # TypeScript config
├── setup.sh                      # System deps, runtime libs, sudoers & AppArmor setup
├── install-desktop.sh            # Builds bundle, migrates legacy DB & installs app + .desktop
├── *.test.ts                     # Unit & integration test suite
└── README.md
```

## License

MIT License
