import type { AppDatabase } from './db';
import {
  checkWireguardTools,
  deriveProfileName,
  generateInterfaceName,
  getWgStats,
  listActiveWgInterfaces,
  parseWgConfig,
  redactWgLogLine,
  runWgQuick,
  type WGStats,
} from './wireguard';
import type {
  AppPrefKey,
  AppPrefs,
  ConnectionStatus,
  InitialState,
  LogEntry,
  LogLevel,
  Portal,
  Prompt,
  RpcResult,
  ToolsStatus,
  VPNMode,
  VpnStatusSnapshot,
  WGProfileSummary,
} from '../shared/rpc';

const WG_PROFILE_SELECT =
  'SELECT id, name, interface_name, address, endpoint, dns, created_at FROM wg_profiles';

const GUI_ENV_KEYS = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
] as const;

export interface WgBackend {
  checkTools: typeof checkWireguardTools;
  runWgQuick: typeof runWgQuick;
  getStats: typeof getWgStats;
  listInterfaces: typeof listActiveWgInterfaces;
}

export interface GpProcessHandle {
  pid?: number;
  exited: Promise<number>;
  write: (input: string) => void;
  kill?: (signal?: number) => void;
}

export interface GpBackend {
  whichGpclient: () => boolean;
  whichOpenconnect: () => boolean;
  sudoWorks: () => Promise<boolean>;
  spawnConnect: (
    portal: string,
    env: Record<string, string | undefined>,
    onData: (chunk: string) => void,
  ) => GpProcessHandle;
  runDisconnect: () => void;
}

export interface VpnServiceOptions {
  wgBackend?: Partial<WgBackend>;
  gpBackend?: Partial<GpBackend>;
  statsIntervalMs?: number;
  quiet?: boolean;
}

interface InternalVpnState {
  connected: boolean;
  status: ConnectionStatus;
  mode: VPNMode | null;
  portal: string | null;
  wgProfile: WGProfileSummary | null;
  wgStats: WGStats | null;
  wgConfigContent: string | null;
  transitioning: boolean;
  process: GpProcessHandle | null;
  prompt: Prompt | null;
  log: LogEntry[];
}

export function buildGpGuiEnv(
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv };
  for (const key of GUI_ENV_KEYS) {
    if (baseEnv[key] !== undefined) {
      env[key] = baseEnv[key];
    }
  }
  return env;
}

const defaultWgBackend: WgBackend = {
  checkTools: checkWireguardTools,
  runWgQuick,
  getStats: getWgStats,
  listInterfaces: listActiveWgInterfaces,
};

const defaultGpBackend: GpBackend = {
  whichGpclient: () => {
    try {
      return Bun.spawnSync(['which', 'gpclient']).success;
    } catch {
      return false;
    }
  },
  whichOpenconnect: () => {
    try {
      return Bun.spawnSync(['which', 'openconnect']).success;
    } catch {
      return false;
    }
  },
  sudoWorks: async () => {
    try {
      return Bun.spawnSync(['sudo', '-n', 'gpclient', '--version']).success;
    } catch {
      return false;
    }
  },
  spawnConnect: (portal, env, onData) => {
    const decoder = new TextDecoder();
    let terminalRef: Bun.Terminal | undefined;
    const proc = Bun.spawn(
      [
        'sudo',
        '-n',
        'gpclient',
        'connect',
        portal,
        '--browser',
        '--auto-gateway',
        '--cookie-cache',
      ],
      {
        env: { ...buildGpGuiEnv(), ...env },
        terminal: {
          cols: 80,
          rows: 24,
          data(terminal, data) {
            terminalRef = terminal;
            onData(decoder.decode(data, { stream: true }));
          },
        },
      },
    );
    return {
      pid: proc.pid,
      exited: proc.exited,
      write: (input: string) => {
        (proc.terminal ?? terminalRef)?.write(input);
      },
      kill: (signal?: number) => {
        try {
          proc.kill(signal);
        } catch {}
      },
    };
  },
  runDisconnect: () => {
    try {
      Bun.spawnSync(['sudo', '-n', 'gpclient', 'disconnect'], { timeout: 15000 });
    } catch {}
  },
};

function normalizeUrl(url: string): string {
  const trimmed = (url || '').trim().replace(/^https?:\/\//i, '');
  return trimmed.replace(/\/$/, '').trim();
}

function parseLevel(line: string): LogLevel {
  const lower = line.toLowerCase();
  if (lower.includes(' error ') || lower.startsWith('error')) return 'error';
  if (lower.includes(' warn ') || lower.startsWith('warn')) return 'warning';
  return 'info';
}

function classifyPrompt(text: string): 'text' | 'password' {
  const lower = text.toLowerCase();
  if (
    lower.includes('password') ||
    lower.includes('passcode') ||
    lower.includes('otp') ||
    lower.includes('mfa')
  ) {
    return 'password';
  }
  return 'text';
}

function isUniqueConstraintError(err: unknown): boolean {
  return String(err).includes('UNIQUE');
}

function parsePositiveId(raw: unknown): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function parsePortalFields(input: {
  name?: string;
  url: string;
}): { name: string; url: string } | null {
  const name = (typeof input?.name === 'string' ? input.name : '').trim();
  const rawUrl = (typeof input?.url === 'string' ? input.url : '').trim();
  const url = normalizeUrl(rawUrl);
  if (!url) return null;
  return { name: name || url, url };
}

function isDefaultQuiet(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.BUN_ENV === 'test';
}

/**
 * Framework-free dual-mode VPN service managing GlobalProtect PTY sessions,
 * WireGuard tunnels, live stats polling, SQLite persistence, and state push events.
 */
export class VpnService {
  private readonly appDb: AppDatabase;
  private readonly wgBackend: WgBackend;
  private readonly gpBackend: GpBackend;
  private readonly statsIntervalMs: number;
  private readonly quiet: boolean;
  private readonly listeners = new Set<(snapshot: VpnStatusSnapshot) => void>();

  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private clearGpBuffer: (() => void) | null = null;
  private isShuttingDown = false;
  private activeTransitionPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;

  private readonly state: InternalVpnState = {
    connected: false,
    status: 'disconnected',
    mode: null,
    portal: null,
    wgProfile: null,
    wgStats: null,
    wgConfigContent: null,
    transitioning: false,
    process: null,
    prompt: null,
    log: [],
  };

  constructor(appDb: AppDatabase, options?: VpnServiceOptions) {
    this.appDb = appDb;
    this.wgBackend = { ...defaultWgBackend, ...options?.wgBackend };
    this.gpBackend = { ...defaultGpBackend, ...options?.gpBackend };
    this.statsIntervalMs = options?.statsIntervalMs ?? 1000;
    this.quiet = options?.quiet ?? isDefaultQuiet();
  }

  onStateChange(listener: (snapshot: VpnStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getStatusSnapshot(): VpnStatusSnapshot {
    return {
      connected: this.state.connected,
      status: this.state.status,
      mode: this.state.mode,
      portal: this.state.portal,
      wgProfile: this.state.wgProfile ? { ...this.state.wgProfile } : null,
      wgStats: this.state.wgStats ? { ...this.state.wgStats } : null,
      prompt: this.state.prompt ? { ...this.state.prompt } : null,
      log: this.state.log.slice(-100).map((entry) => ({ ...entry })),
    };
  }

  async getInitialState(): Promise<InitialState> {
    const tools = await this.checkTools();
    const portalsRes = this.listPortals();
    const wgRes = this.listWgProfiles();
    return {
      status: this.getStatusSnapshot(),
      tools,
      portals: portalsRes.success ? portalsRes.portals : [],
      wgProfiles: wgRes.success ? wgRes.profiles : [],
      prefs: this.appDb.getPrefs(),
      dbPath: this.appDb.path,
    };
  }

  async checkTools(): Promise<ToolsStatus> {
    const gpclientOk = this.gpBackend.whichGpclient();
    const openconnectOk = this.gpBackend.whichOpenconnect();
    const gpSudoOk = await this.gpBackend.sudoWorks();
    const wireguard = this.wgBackend.checkTools();

    const globalprotect = {
      installed: gpclientOk && openconnectOk,
      gpclient: gpclientOk,
      openconnect: openconnectOk,
      sudo_ok: gpSudoOk,
    };

    return {
      ...globalprotect,
      globalprotect,
      wireguard,
    };
  }

  listPortals(): RpcResult<{ portals: Portal[] }> {
    try {
      const rows = this.appDb.db
        .query('SELECT id, name, url FROM portals ORDER BY name COLLATE NOCASE ASC')
        .all() as Portal[];
      return { success: true, portals: rows };
    } catch (e) {
      return { success: false, message: String(e), code: 500 };
    }
  }

  createPortal(input: { name?: string; url: string }): RpcResult<{ portal: Portal }> {
    const parsed = parsePortalFields(input);
    if (!parsed) {
      return { success: false, message: 'Portal URL is required', code: 400 };
    }

    try {
      const result = this.appDb.db
        .query('INSERT INTO portals (name, url) VALUES (?, ?)')
        .run(parsed.name, parsed.url);
      const row = this.appDb.db
        .query('SELECT id, name, url FROM portals WHERE id = ?')
        .get(result.lastInsertRowid) as Portal;
      return { success: true, portal: row };
    } catch (e) {
      if (isUniqueConstraintError(e)) {
        return { success: false, message: 'A portal with this URL already exists', code: 409 };
      }
      return { success: false, message: String(e), code: 500 };
    }
  }

  updatePortal(input: { id: number; name?: string; url: string }): RpcResult<{ portal: Portal }> {
    const id = parsePositiveId(input?.id);
    if (id === null) {
      return { success: false, message: 'Invalid portal ID', code: 400 };
    }

    const parsed = parsePortalFields(input);
    if (!parsed) {
      return { success: false, message: 'Portal URL is required', code: 400 };
    }

    try {
      const result = this.appDb.db
        .query('UPDATE portals SET name = ?, url = ? WHERE id = ?')
        .run(parsed.name, parsed.url, id);
      if ((result.changes ?? 0) === 0) {
        return { success: false, message: 'Portal not found', code: 404 };
      }
      const row = this.appDb.db
        .query('SELECT id, name, url FROM portals WHERE id = ?')
        .get(id) as Portal;
      return { success: true, portal: row };
    } catch (e) {
      if (isUniqueConstraintError(e)) {
        return { success: false, message: 'A portal with this URL already exists', code: 409 };
      }
      return { success: false, message: String(e), code: 500 };
    }
  }

  deletePortal(input: { id: number }): RpcResult {
    const id = parsePositiveId(input?.id);
    if (id === null) {
      return { success: false, message: 'Invalid portal ID', code: 400 };
    }

    try {
      const result = this.appDb.db.query('DELETE FROM portals WHERE id = ?').run(id);
      if ((result.changes ?? 0) === 0) {
        return { success: false, message: 'Portal not found', code: 404 };
      }
      return { success: true };
    } catch (e) {
      return { success: false, message: String(e), code: 500 };
    }
  }

  listWgProfiles(): RpcResult<{ profiles: WGProfileSummary[] }> {
    try {
      const rows = this.appDb.db
        .query(`${WG_PROFILE_SELECT} ORDER BY name COLLATE NOCASE ASC`)
        .all() as WGProfileSummary[];
      return { success: true, profiles: rows };
    } catch (e) {
      return { success: false, message: String(e), code: 500 };
    }
  }

  importWgProfile(input: {
    name?: string;
    config: string;
    filename?: string;
  }): RpcResult<{ profile: WGProfileSummary }> {
    const rawConfig = typeof input?.config === 'string' ? input.config : '';
    let parsed;
    try {
      parsed = parseWgConfig(rawConfig);
    } catch (err: any) {
      return { success: false, message: err?.message || 'Invalid WireGuard config', code: 400 };
    }

    const finalName = deriveProfileName(
      typeof input?.name === 'string' ? input.name : undefined,
      typeof input?.filename === 'string' ? input.filename : undefined,
      parsed.endpoint,
    );
    const interfaceName = generateInterfaceName();

    try {
      const result = this.appDb.db
        .query(
          'INSERT INTO wg_profiles (name, interface_name, config_content, address, endpoint, dns) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          finalName,
          interfaceName,
          parsed.configContent,
          parsed.address,
          parsed.endpoint,
          parsed.dns,
        );
      const row = this.appDb.db
        .query(`${WG_PROFILE_SELECT} WHERE id = ?`)
        .get(result.lastInsertRowid) as WGProfileSummary;
      return { success: true, profile: row };
    } catch (e) {
      if (isUniqueConstraintError(e)) {
        return {
          success: false,
          message: 'A WireGuard profile with this name already exists',
          code: 409,
        };
      }
      return { success: false, message: String(e), code: 500 };
    }
  }

  renameWgProfile(input: { id: number; name: string }): RpcResult<{ profile: WGProfileSummary }> {
    const id = parsePositiveId(input?.id);
    if (id === null) {
      return { success: false, message: 'Invalid profile ID', code: 400 };
    }

    const name = (typeof input?.name === 'string' ? input.name : '').trim();
    if (!name) {
      return { success: false, message: 'Profile name is required', code: 400 };
    }

    try {
      const result = this.appDb.db
        .query('UPDATE wg_profiles SET name = ? WHERE id = ?')
        .run(name, id);
      if ((result.changes ?? 0) === 0) {
        return { success: false, message: 'WireGuard profile not found', code: 404 };
      }
      const row = this.appDb.db
        .query(`${WG_PROFILE_SELECT} WHERE id = ?`)
        .get(id) as WGProfileSummary;
      if (this.state.wgProfile && this.state.wgProfile.id === id) {
        this.state.wgProfile = row;
        this.emitState();
      }
      return { success: true, profile: row };
    } catch (e) {
      if (isUniqueConstraintError(e)) {
        return {
          success: false,
          message: 'A WireGuard profile with this name already exists',
          code: 409,
        };
      }
      return { success: false, message: String(e), code: 500 };
    }
  }

  deleteWgProfile(input: { id: number }): RpcResult {
    const id = parsePositiveId(input?.id);
    if (id === null) {
      return { success: false, message: 'Invalid profile ID', code: 400 };
    }

    if (
      this.state.mode === 'wireguard' &&
      this.state.wgProfile?.id === id &&
      this.state.status !== 'disconnected'
    ) {
      return { success: false, message: 'Disconnect this profile before deleting', code: 409 };
    }

    try {
      const result = this.appDb.db.query('DELETE FROM wg_profiles WHERE id = ?').run(id);
      if ((result.changes ?? 0) === 0) {
        return { success: false, message: 'WireGuard profile not found', code: 404 };
      }
      return { success: true };
    } catch (e) {
      return { success: false, message: String(e), code: 500 };
    }
  }

  async connectGlobalProtect(input: {
    portal: string;
  }): Promise<RpcResult<{ message: string; portal: string }>> {
    const rawPortal = (typeof input?.portal === 'string' ? input.portal : '').trim();
    const normalizedPortal = normalizeUrl(rawPortal);
    if (!normalizedPortal) {
      return { success: false, message: 'Portal address is required', code: 400 };
    }

    const blockErr = this.getTransitionBlockError();
    if (blockErr) return blockErr;

    if (!this.gpBackend.whichGpclient()) {
      return {
        success: false,
        message: 'gpclient is not installed. Install GlobalProtect-openconnect before connecting.',
        code: 400,
      };
    }

    if (!this.gpBackend.whichOpenconnect()) {
      return {
        success: false,
        message: 'openconnect is not installed. Run ./setup.sh or install openconnect before connecting.',
        code: 400,
      };
    }

    if (!(await this.gpBackend.sudoWorks())) {
      return {
        success: false,
        message:
          'Passwordless sudo for gpclient is not configured. Run once in a terminal: echo "%sudo ALL=(ALL) NOPASSWD: /usr/sbin/openconnect, /usr/bin/gpclient, /usr/bin/gpauth, /usr/bin/wg-quick, /usr/bin/wg" | sudo tee /etc/sudoers.d/globalprotect-openconnect',
      };
    }

    const postSudoBlockErr = this.getTransitionBlockError();
    if (postSudoBlockErr) return postSudoBlockErr;

    return this.runWithTransitionLock(async () => {
      const switchErr = await this.disconnectBeforeSwitch();
      if (switchErr) return switchErr;

      if (this.isShuttingDown) {
        return { success: false, message: 'Application is shutting down', code: 409 };
      }

      this.state.log = [];
      this.state.mode = 'globalprotect';
      this.state.portal = normalizedPortal;
      this.state.wgProfile = null;
      this.state.wgStats = null;
      this.state.wgConfigContent = null;
      this.state.status = 'connecting';
      this.state.connected = false;
      this.state.prompt = null;
      this.state.process = null;
      this.clearGpBuffer = null;

      const started = this.startGpclient(normalizedPortal);
      if (!started.ok) {
        return {
          success: false,
          message: started.error,
          code: 500,
        };
      }
      this.emitState();

      return {
        success: true,
        message: 'Connecting... a browser window will open if your portal uses SSO/SAML',
        portal: normalizedPortal,
      };
    });
  }

  respondPrompt(input: { value: string }): RpcResult {
    const value = typeof input?.value === 'string' ? input.value : '';
    if (!this.state.process || !this.state.prompt) {
      return { success: false, message: 'No prompt is active', code: 400 };
    }

    try {
      this.state.process.write(`${value}\n`);
      this.state.prompt = null;
      this.clearGpBuffer?.();
      this.logMessage('Credentials submitted', 'info');
      return { success: true };
    } catch (e) {
      return { success: false, message: String(e), code: 500 };
    }
  }

  async connectWireGuard(input: { id: number }): Promise<RpcResult<{ profile: WGProfileSummary }>> {
    const id = parsePositiveId(input?.id);
    if (id === null) {
      return { success: false, message: 'WireGuard profile ID is required', code: 400 };
    }

    const blockErr = this.getTransitionBlockError();
    if (blockErr) return blockErr;

    const row = this.appDb.db
      .query(
        'SELECT id, name, interface_name, config_content, address, endpoint, dns, created_at FROM wg_profiles WHERE id = ?',
      )
      .get(id) as (WGProfileSummary & { config_content: string }) | null;

    if (!row) {
      return { success: false, message: 'WireGuard profile not found', code: 404 };
    }

    const wgTools = this.wgBackend.checkTools();
    if (!wgTools.installed) {
      return {
        success: false,
        message:
          'WireGuard tools (wg / wg-quick) are not installed. Run ./setup.sh or install wireguard-tools.',
      };
    }
    if (!wgTools.sudo_ok) {
      return {
        success: false,
        message:
          'Passwordless sudo for WireGuard is not configured. Run ./setup.sh or add /usr/bin/wg-quick, /usr/bin/wg to /etc/sudoers.d/globalprotect-openconnect.',
      };
    }

    return this.runWithTransitionLock(async () => {
      const switchErr = await this.disconnectBeforeSwitch();
      if (switchErr) return switchErr;

      if (this.isShuttingDown) {
        return { success: false, message: 'Application is shutting down', code: 409 };
      }

      const { config_content, ...summary } = row;
      this.state.log = [];
      this.state.mode = 'wireguard';
      this.state.status = 'connecting';
      this.state.connected = false;
      this.state.portal = null;
      this.state.prompt = null;
      this.state.process = null;
      this.clearGpBuffer = null;
      this.state.wgProfile = summary;
      this.state.wgConfigContent = config_content;
      this.state.wgStats = null;
      this.emitState();

      const res = await this.wgBackend.runWgQuick(
        'up',
        summary.interface_name,
        config_content,
        (msg, lvl) => this.logMessage(msg, lvl),
      );
      if (!res.ok) {
        this.clearVpnConnectionState();
        this.emitState();
        return {
          success: false,
          message: res.error || 'Failed to start WireGuard tunnel',
          code: 500,
        };
      }

      if (this.isShuttingDown) {
        await this.wgBackend.runWgQuick(
          'down',
          summary.interface_name,
          config_content,
          (msg, lvl) => this.logMessage(msg, lvl),
        );
        this.clearVpnConnectionState();
        this.emitState();
        return { success: false, message: 'Application is shutting down', code: 409 };
      }

      this.state.connected = true;
      this.state.status = 'connected';
      this.state.wgStats = null;
      this.startWgStatsTicker();
      this.logMessage(`WireGuard tunnel is up: ${summary.name}`, 'success');

      return { success: true, profile: summary };
    });
  }

  async disconnect(): Promise<RpcResult> {
    if (this.state.transitioning) {
      return { success: false, message: 'Connection change already in progress', code: 409 };
    }
    return this.runWithTransitionLock(async () => {
      const res = await this.disconnectActiveVpn();
      if (!res.ok) {
        this.ensureWgStatsTickerIfConnected();
        return { success: false, message: res.error || 'Disconnect failed', code: 500 };
      }
      return { success: true };
    });
  }

  clearLogs(): RpcResult {
    this.state.log = [];
    this.emitState();
    return { success: true };
  }

  setPref(input: { key: AppPrefKey; value: string }): RpcResult<{ prefs: AppPrefs }> {
    try {
      const prefs = this.appDb.setPref(input.key, input.value);
      return { success: true, prefs };
    } catch (e: any) {
      return { success: false, message: e?.message || String(e), code: 400 };
    }
  }

  recoverActiveWgTunnel(): void {
    if (this.isShuttingDown || this.state.transitioning) return;
    const activeInterfaces = this.wgBackend.listInterfaces();
    if (!activeInterfaces.length) return;

    for (const iface of activeInterfaces) {
      const row = this.appDb.db
        .query(
          'SELECT id, name, interface_name, config_content, address, endpoint, dns, created_at FROM wg_profiles WHERE interface_name = ?',
        )
        .get(iface) as (WGProfileSummary & { config_content: string }) | null;

      if (row) {
        const { config_content, ...summary } = row;
        this.state.mode = 'wireguard';
        this.state.connected = true;
        this.state.status = 'connected';
        this.state.portal = null;
        this.state.prompt = null;
        this.state.process = null;
        this.clearGpBuffer = null;
        this.state.wgProfile = summary;
        this.state.wgConfigContent = config_content;
        this.state.wgStats = null;
        this.startWgStatsTicker();
        this.logMessage(
          `Recovered active WireGuard tunnel: ${summary.name} (${summary.interface_name})`,
          'success',
        );
        return;
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.isShuttingDown = true;
    this.stopWgStatsTicker();

    this.shutdownPromise = (async () => {
      const inFlight = this.activeTransitionPromise;
      if (inFlight) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            inFlight,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 40000);
            }),
          ]);
        } finally {
          if (timer !== null) {
            clearTimeout(timer);
          }
          if (this.activeTransitionPromise === inFlight) {
            this.activeTransitionPromise = null;
          }
        }
      }

      this.state.transitioning = true;
      try {
        await this.disconnectActiveVpn();
      } finally {
        this.state.transitioning = false;
      }
    })();

    return this.shutdownPromise;
  }

  private getTransitionBlockError(): { success: false; message: string; code: number } | null {
    if (this.isShuttingDown) {
      return { success: false, message: 'Application is shutting down', code: 409 };
    }
    if (this.state.transitioning) {
      return { success: false, message: 'Connection change already in progress', code: 409 };
    }
    return null;
  }

  private async runWithTransitionLock<T>(fn: () => Promise<T>): Promise<T> {
    this.state.transitioning = true;
    let resolveTransition!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveTransition = resolve;
    });
    this.activeTransitionPromise = promise;
    try {
      return await fn();
    } finally {
      if (this.activeTransitionPromise === promise) {
        this.activeTransitionPromise = null;
        this.state.transitioning = false;
      }
      resolveTransition();
    }
  }

  private emitState(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getStatusSnapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Isolate failing listeners from VPN state updates
      }
    }
  }

  private logMessage(message: string, level: LogLevel = 'info'): void {
    const sanitized = redactWgLogLine(message);
    if (!sanitized) return;
    const timestamp = new Date().toLocaleTimeString();
    this.state.log.push({ timestamp, level, message: sanitized });
    if (this.state.log.length > 500) {
      this.state.log = this.state.log.slice(-500);
    }
    if (!this.quiet) {
      console.log(`[${timestamp}] [${level.toUpperCase()}] ${sanitized}`);
    }
    this.emitState();
  }

  private clearVpnConnectionState(): void {
    this.stopWgStatsTicker();
    this.state.connected = false;
    this.state.status = 'disconnected';
    this.state.mode = null;
    this.state.portal = null;
    this.state.wgProfile = null;
    this.state.wgStats = null;
    this.state.wgConfigContent = null;
    this.state.process = null;
    this.state.prompt = null;
    this.clearGpBuffer = null;
  }

  private ensureWgStatsTickerIfConnected(): void {
    if (
      !this.isShuttingDown &&
      this.statsTimer === null &&
      this.state.mode === 'wireguard' &&
      this.state.connected &&
      this.state.wgProfile
    ) {
      this.startWgStatsTicker();
    }
  }

  private startWgStatsTicker(): void {
    this.stopWgStatsTicker();
    if (
      this.isShuttingDown ||
      this.state.mode !== 'wireguard' ||
      !this.state.connected ||
      !this.state.wgProfile
    ) {
      return;
    }

    this.statsTimer = setInterval(() => {
      this.pollWgStatsTick();
    }, this.statsIntervalMs);
  }

  private stopWgStatsTicker(): void {
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private pollWgStatsTick(): void {
    if (this.state.transitioning) {
      return;
    }

    if (
      this.isShuttingDown ||
      this.state.mode !== 'wireguard' ||
      !this.state.connected ||
      !this.state.wgProfile
    ) {
      this.stopWgStatsTicker();
      return;
    }

    const iface = this.state.wgProfile.interface_name;
    const profileName = this.state.wgProfile.name;
    const res = this.wgBackend.getStats(iface);

    if (
      this.isShuttingDown ||
      this.state.mode !== 'wireguard' ||
      !this.state.connected ||
      this.state.wgProfile?.interface_name !== iface
    ) {
      this.stopWgStatsTicker();
      return;
    }

    if (!res.active) {
      this.stopWgStatsTicker();
      this.clearVpnConnectionState();
      this.logMessage(`WireGuard interface went down externally (${profileName})`, 'warning');
      return;
    }

    this.state.wgStats = res.stats;
    this.emitState();
  }

  private async disconnectBeforeSwitch(): Promise<
    { success: false; message: string; code?: number } | null
  > {
    if (this.state.status !== 'disconnected') {
      this.logMessage(
        `Switching VPN: disconnecting active ${this.state.mode || 'VPN'} connection...`,
        'info',
      );
      const disc = await this.disconnectActiveVpn();
      if (!disc.ok) {
        this.ensureWgStatsTickerIfConnected();
        return {
          success: false,
          message: disc.error || 'Failed to disconnect active VPN before switching',
          code: 500,
        };
      }
    }
    return null;
  }

  private async disconnectActiveVpn(): Promise<{ ok: boolean; error?: string }> {
    if (this.state.mode === 'wireguard' && this.state.wgProfile) {
      const iface = this.state.wgProfile.interface_name;
      let configContent = this.state.wgConfigContent;
      if (!configContent) {
        const row = this.appDb.db
          .query('SELECT config_content FROM wg_profiles WHERE id = ?')
          .get(this.state.wgProfile.id) as { config_content: string } | null;
        configContent = row?.config_content || null;
      }

      if (configContent) {
        const res = await this.wgBackend.runWgQuick('down', iface, configContent, (msg, lvl) =>
          this.logMessage(msg, lvl),
        );
        if (!res.ok) {
          const alreadyGone =
            /is not a WireGuard interface/i.test(res.error || '') ||
            !this.wgBackend.getStats(iface).active;
          if (alreadyGone) {
            this.logMessage(`WireGuard interface ${iface} was already down`, 'warning');
          } else {
            return { ok: false, error: res.error || 'Failed to bring down WireGuard interface' };
          }
        }
      }

      this.clearVpnConnectionState();
      this.logMessage('WireGuard VPN disconnected', 'info');
      return { ok: true };
    }

    if (this.state.mode === 'globalprotect' || this.state.process !== null) {
      const proc = this.state.process;
      this.clearVpnConnectionState();

      try {
        this.gpBackend.runDisconnect();
      } catch {}

      if (proc) {
        await this.terminateGpProcess(proc);
      }

      this.logMessage('VPN disconnected', 'info');
      return { ok: true };
    }

    this.clearVpnConnectionState();
    this.emitState();
    return { ok: true };
  }

  private async terminateGpProcess(proc: GpProcessHandle): Promise<void> {
    const sendSignal = proc.kill
      ? (sig: number) => proc.kill!(sig)
      : proc.pid
        ? (sig: number) => {
            Bun.spawnSync(['kill', `-${sig}`, String(proc.pid)]);
          }
        : null;
    if (!sendSignal) return;

    try {
      sendSignal(15);
      const exited = await Promise.race([
        proc.exited.then(() => true).catch(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 200)),
      ]);
      if (!exited) {
        sendSignal(9);
      }
    } catch {}
  }

  private startGpclient(portal: string): { ok: true } | { ok: false; error: string } {
    this.logMessage(
      `Starting: gpclient connect ${portal} --browser --auto-gateway --cookie-cache`,
      'info',
    );

    let buffer = '';
    let proc: GpProcessHandle | null = null;

    try {
      const env = buildGpGuiEnv();
      proc = this.gpBackend.spawnConnect(portal, env, (chunk: string) => {
        if (this.state.process !== proc) return;

        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const rawLine of lines) {
          const line = redactWgLogLine(rawLine);
          if (!line) continue;

          this.logMessage(line, parseLevel(line));

          const lower = line.toLowerCase();
          if (
            /\b(connected|established)\b/.test(lower) &&
            !lower.includes('disconnected') &&
            !lower.includes('reconnect') &&
            !lower.includes('not connected')
          ) {
            this.state.prompt = null;
            if (!this.state.connected) {
              this.state.connected = true;
              this.state.status = 'connected';
              this.logMessage('VPN tunnel is up', 'success');
            }
          }

          if (
            (lower.includes('saml') || lower.includes('sso') || lower.includes('browser')) &&
            (lower.includes('open') || lower.includes('login') || lower.includes('auth'))
          ) {
            this.logMessage('Complete the login in the opened browser window', 'warning');
          }
        }

        const tail = redactWgLogLine(buffer);
        if (tail.endsWith(':') && tail.length > 0 && tail.length <= 80) {
          this.state.prompt = {
            text: tail,
            type: classifyPrompt(tail),
          };
          this.logMessage(`Waiting for input: ${tail}`, 'warning');
        }
      });

      this.state.process = proc;
      this.clearGpBuffer = () => {
        buffer = '';
      };

      void proc.exited
        .then((exitCode) => {
          if (this.state.process !== proc) return;

          if (this.state.status !== 'connected') {
            if (exitCode !== 0) {
              this.logMessage(`gpclient exited with code ${exitCode}`, 'error');
              this.logMessage(
                'Check the Logs tab for details. Common issues: missing sudoers rule, wrong portal address, or the portal rejected the login.',
                'error',
              );
            } else {
              this.logMessage('gpclient exited', 'info');
            }
          } else {
            this.logMessage('gpclient process ended, VPN is down', 'warning');
          }

          this.clearVpnConnectionState();
          this.emitState();
        })
        .catch((err) => {
          if (this.state.process !== proc) return;
          this.logMessage(`gpclient process error: ${err}`, 'error');
          this.clearVpnConnectionState();
          this.emitState();
        });

      return { ok: true };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      const message = `Failed to launch gpclient: ${error}`;
      this.logMessage(message, 'error');
      if (this.state.mode === 'globalprotect') {
        this.clearVpnConnectionState();
        this.emitState();
      }
      return { ok: false, error: message };
    }
  }
}
