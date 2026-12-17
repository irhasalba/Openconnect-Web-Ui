import type { VpnStatusSnapshot } from '../shared/rpc';

export type TrayAction = 'show' | 'hide' | 'disconnect' | 'quit';

export interface TrayMenuItem {
  type: 'normal' | 'separator';
  label?: string;
  action?: TrayAction;
  enabled?: boolean;
}

export interface TrayRenderState {
  iconPath: string;
  tooltip: string;
  menu: TrayMenuItem[];
}

export interface WindowAdapter {
  show: () => void;
  hide?: () => void;
  focus?: () => void;
  close: () => void;
  isVisible: () => boolean;
}

export interface TrayAdapter {
  setImage: (img: string) => void;
  setMenu: (items: TrayMenuItem[]) => void;
  remove?: () => void;
}

export interface DesktopLifecycleDeps {
  trayAvailable: boolean;
  createWindow: () => WindowAdapter;
  getWindow: () => WindowAdapter | null;
  tray: TrayAdapter | null;
  onDisconnect: () => Promise<unknown>;
  onShutdown: () => Promise<void>;
  onExit: (code: number) => void;
}

const DBUS_PROBE_TIMEOUT_MS = 1500;

const TRAY_ICONS = {
  disconnected: 'views://assets/tray-disconnected.png',
  connecting: 'views://assets/tray-connecting.png',
  connected: 'views://assets/tray-connected.png',
} as const;

const INITIAL_SNAPSHOT: VpnStatusSnapshot = {
  connected: false,
  status: 'disconnected',
  mode: null,
  portal: null,
  wgProfile: null,
  wgStats: null,
  prompt: null,
  log: [],
};

function runDbusCommand(cmd: string[]): { executed: boolean; success: boolean; stdout: string } {
  try {
    const proc = Bun.spawnSync(cmd, {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: DBUS_PROBE_TIMEOUT_MS,
    });
    return {
      executed: true,
      success: proc.success,
      stdout: proc.stdout ? Buffer.from(proc.stdout).toString('utf8') : '',
    };
  } catch {
    return { executed: false, success: false, stdout: '' };
  }
}

function defaultTrayProbe(): { success: boolean; stdout: string } {
  const gdbus = runDbusCommand([
    'gdbus',
    'call',
    '--session',
    '--dest',
    'org.freedesktop.DBus',
    '--object-path',
    '/org/freedesktop/DBus',
    '--method',
    'org.freedesktop.DBus.NameHasOwner',
    'org.kde.StatusNotifierWatcher',
  ]);
  if (gdbus.executed) {
    return { success: gdbus.success, stdout: gdbus.stdout };
  }

  const dbusSend = runDbusCommand([
    'dbus-send',
    '--session',
    '--print-reply',
    '--dest=org.freedesktop.DBus',
    '/org/freedesktop/DBus',
    'org.freedesktop.DBus.NameHasOwner',
    'string:org.kde.StatusNotifierWatcher',
  ]);
  return { success: dbusSend.success, stdout: dbusSend.stdout };
}

function parseDbusBoolean(stdout: string): boolean {
  const trimmed = stdout.trim();
  return (
    /\(\s*true\s*,?\s*\)/i.test(trimmed) ||
    /\bboolean\s+true\b/i.test(trimmed) ||
    /^true$/i.test(trimmed)
  );
}

/**
 * Probes the session D-Bus for an active StatusNotifierWatcher tray host.
 */
export function checkTrayWatcherAvailable(
  probe: () => { success: boolean; stdout: string } = defaultTrayProbe,
): boolean {
  try {
    const res = probe();
    return Boolean(res?.success && parseDbusBoolean(res.stdout ?? ''));
  } catch {
    return false;
  }
}

function formatTargetSuffix(snapshot: VpnStatusSnapshot): string {
  if (snapshot.mode === 'wireguard') {
    return snapshot.wgProfile?.name ? `WG (${snapshot.wgProfile.name})` : 'WG';
  }
  if (snapshot.mode === 'globalprotect') {
    return snapshot.portal ? `GP (${snapshot.portal})` : 'GP';
  }
  return '';
}

function formatStatusLabel(snapshot: VpnStatusSnapshot): string {
  if (snapshot.status === 'disconnected') {
    return 'Disconnected';
  }
  const verb = snapshot.status === 'connected' ? 'Connected' : 'Connecting';
  const target = formatTargetSuffix(snapshot);
  return target ? `${verb} · ${target}` : `${verb}...`;
}

/**
 * Computes the tray icon path, tooltip, and menu items for a VPN snapshot and window visibility.
 */
export function buildTrayState(
  snapshot: VpnStatusSnapshot,
  windowVisible: boolean,
): TrayRenderState {
  const statusLabel = formatStatusLabel(snapshot);
  const menu: TrayMenuItem[] = [
    { type: 'normal', label: statusLabel, enabled: false },
    { type: 'separator' },
    windowVisible
      ? { type: 'normal', label: 'Hide Window', action: 'hide' }
      : { type: 'normal', label: 'Show Window', action: 'show' },
  ];

  if (snapshot.status !== 'disconnected') {
    menu.push({ type: 'normal', label: 'Disconnect', action: 'disconnect' });
  }

  menu.push({ type: 'separator' }, { type: 'normal', label: 'Quit', action: 'quit' });

  return {
    iconPath: TRAY_ICONS[snapshot.status] ?? TRAY_ICONS.disconnected,
    tooltip: `GP Connect — ${statusLabel}`,
    menu,
  };
}

/**
 * Coordinates desktop window visibility, tray menu/icon updates, close-to-tray behavior,
 * and idempotent application shutdown across tray, window, IPC, and OS signals.
 */
export class DesktopLifecycleController {
  private readonly deps: DesktopLifecycleDeps;
  private lastSnapshot: VpnStatusSnapshot = INITIAL_SNAPSHOT;
  private lastTrayIconPath: string | null = null;
  private lastTrayMenuKey: string | null = null;
  private isQuitting = false;
  private quitPromise: Promise<void> | null = null;

  constructor(deps: DesktopLifecycleDeps) {
    this.deps = deps;
  }

  get quitting(): boolean {
    return this.isQuitting;
  }

  onStatusChanged(snapshot: VpnStatusSnapshot): void {
    this.lastSnapshot = snapshot;
    this.syncTray();
  }

  showWindow(): void {
    if (this.isQuitting) return;
    let win = this.deps.getWindow();
    if (!win) {
      win = this.deps.createWindow();
    }
    win.show();
    win.focus?.();
    this.syncTray(true);
  }

  hideWindow(): void {
    if (this.isQuitting || !this.deps.trayAvailable) return;
    const win = this.deps.getWindow();
    win?.hide?.();
    this.syncTray(false);
  }

  async handleWindowClosed(): Promise<void> {
    if (this.isQuitting) return;
    if (this.deps.trayAvailable) {
      this.syncTray(false);
      return;
    }
    await this.quit();
  }

  async handleTrayAction(action: TrayAction): Promise<void> {
    switch (action) {
      case 'show':
        this.showWindow();
        return;
      case 'hide':
        this.hideWindow();
        return;
      case 'disconnect':
        await this.deps.onDisconnect();
        return;
      case 'quit':
        await this.quit();
        return;
    }
  }

  async quit(): Promise<void> {
    if (this.quitPromise) {
      return this.quitPromise;
    }

    this.isQuitting = true;
    this.quitPromise = (async () => {
      try {
        await this.deps.onShutdown();
      } finally {
        try {
          this.deps.getWindow()?.close();
        } catch {
          // Ignore window close errors during shutdown
        }
        try {
          this.deps.tray?.remove?.();
        } catch {
          // Ignore tray removal errors during shutdown
        } finally {
          this.lastTrayIconPath = null;
          this.lastTrayMenuKey = null;
        }
        this.deps.onExit(0);
      }
    })();

    return this.quitPromise;
  }

  private syncTray(windowVisibleOverride?: boolean): void {
    if (!this.deps.trayAvailable || !this.deps.tray || this.isQuitting) return;
    const win = this.deps.getWindow();
    const windowVisible = windowVisibleOverride ?? Boolean(win && win.isVisible());
    const render = buildTrayState(this.lastSnapshot, windowVisible);
    if (render.iconPath !== this.lastTrayIconPath) {
      this.deps.tray.setImage(render.iconPath);
      this.lastTrayIconPath = render.iconPath;
    }
    const menuKey = JSON.stringify(render.menu);
    if (menuKey !== this.lastTrayMenuKey) {
      this.deps.tray.setMenu(render.menu);
      this.lastTrayMenuKey = menuKey;
    }
  }
}
