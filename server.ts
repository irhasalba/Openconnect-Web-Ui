/**
 * GP Connect - GlobalProtect VPN Client
 * Web UI wrapper around gpclient (GlobalProtect-openconnect by yuezk).
 *
 * Workflow (same as the original GP Connect app):
 *   1. User only enters the portal URL
 *   2. gpclient authenticates automatically:
 *      - SAML/SSO portals (e.g. xxxx-xx-xx.com): opens a browser login window
 *      - Password portals: prompts for username/password (relayed to this UI)
 *   3. Gateway is selected automatically (--auto-gateway)
 *   4. VPN tunnel is established
 */

import { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { Database } from 'bun:sqlite';
import { execSync } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import {
  checkWireguardTools,
  deriveProfileName,
  generateInterfaceName,
  getWgStats,
  listActiveWgInterfaces,
  parseWgConfig,
  runWgQuick,
  type WGStats,
  type WGToolsStatus,
} from './src/bun/wireguard';

const app = new Hono();

// Database initialization
const DB_PATH = process.env.NODE_ENV === 'test' 
  ? path.join(import.meta.dir, 'test_portals.db')
  : path.join(import.meta.dir, 'portals.db');
const db = new Database(DB_PATH);

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS portals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS wg_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      interface_name TEXT NOT NULL UNIQUE,
      config_content TEXT NOT NULL,
      address TEXT,
      endpoint TEXT,
      dns TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

export interface WGProfileSummary {
  id: number;
  name: string;
  interface_name: string;
  address: string | null;
  endpoint: string | null;
  dns: string | null;
  created_at?: string;
}

const WG_PROFILE_SELECT =
  'SELECT id, name, interface_name, address, endpoint, dns, created_at FROM wg_profiles';

initDb();

// VPN state management
export type VPNMode = 'globalprotect' | 'wireguard';

export interface WgBackend {
  checkTools: typeof checkWireguardTools;
  runWgQuick: typeof runWgQuick;
  getStats: typeof getWgStats;
  listInterfaces: typeof listActiveWgInterfaces;
}

const defaultWgBackend: WgBackend = {
  checkTools: checkWireguardTools,
  runWgQuick,
  getStats: getWgStats,
  listInterfaces: listActiveWgInterfaces,
};

let wgBackend: WgBackend = { ...defaultWgBackend };

export function setWgBackendForTest(overrides: Partial<WgBackend> | null): void {
  wgBackend = overrides ? { ...defaultWgBackend, ...overrides } : { ...defaultWgBackend };
}

interface Prompt {
  text: string;
  type: 'text' | 'password';
}

interface LogEntry {
  timestamp: string;
  level: string;
  message: string;
}

interface VPNState {
  connected: boolean;
  status: 'disconnected' | 'connecting' | 'connected';
  mode: VPNMode | null;
  portal: string | null;
  wgProfile: WGProfileSummary | null;
  wgStats: WGStats | null;
  wgConfigContent: string | null;
  wgStatsUpdatedAt: number;
  transitioning: boolean;
  process: ReturnType<typeof Bun.spawn> | null;
  terminal: InstanceType<typeof Bun.Terminal> | null;
  prompt: Prompt | null;
  log: LogEntry[];
}

const vpnState: VPNState = {
  connected: false,
  status: 'disconnected',
  mode: null,
  portal: null,
  wgProfile: null,
  wgStats: null,
  wgConfigContent: null,
  wgStatsUpdatedAt: 0,
  transitioning: false,
  process: null,
  terminal: null,
  prompt: null,
  log: [],
};

export function resetVpnStateForTest(): void {
  vpnState.connected = false;
  vpnState.status = 'disconnected';
  vpnState.mode = null;
  vpnState.portal = null;
  vpnState.wgProfile = null;
  vpnState.wgStats = null;
  vpnState.wgConfigContent = null;
  vpnState.wgStatsUpdatedAt = 0;
  vpnState.transitioning = false;
  vpnState.process = null;
  vpnState.terminal = null;
  vpnState.prompt = null;
  vpnState.log = [];
}

function clearVpnConnectionState(): void {
  vpnState.connected = false;
  vpnState.status = 'disconnected';
  vpnState.mode = null;
  vpnState.wgProfile = null;
  vpnState.wgStats = null;
  vpnState.wgConfigContent = null;
  vpnState.wgStatsUpdatedAt = 0;
  vpnState.process = null;
  vpnState.terminal = null;
  vpnState.prompt = null;
}

async function disconnectActiveVpn(): Promise<{ ok: boolean; error?: string }> {
  if (vpnState.mode === 'wireguard' && vpnState.wgProfile) {
    const iface = vpnState.wgProfile.interface_name;
    let configContent = vpnState.wgConfigContent;
    if (!configContent) {
      const row = db
        .query('SELECT config_content FROM wg_profiles WHERE id = ?')
        .get(vpnState.wgProfile.id) as { config_content: string } | null;
      configContent = row?.config_content || null;
    }

    if (configContent) {
      const res = await wgBackend.runWgQuick('down', iface, configContent, logMessage);
      if (!res.ok) {
        const alreadyGone =
          /is not a WireGuard interface/i.test(res.error || '') || !wgBackend.getStats(iface).active;
        if (alreadyGone) {
          logMessage(`WireGuard interface ${iface} was already down`, 'warning');
        } else {
          return { ok: false, error: res.error || 'Failed to bring down WireGuard interface' };
        }
      }
    }

    clearVpnConnectionState();
    logMessage('WireGuard VPN disconnected', 'info');
    return { ok: true };
  }

  if (vpnState.mode === 'globalprotect' || vpnState.process !== null) {
    try {
      Bun.spawnSync(['sudo', '-n', 'gpclient', 'disconnect'], { timeout: 15000 });
    } catch {}

    if (vpnState.process?.pid) {
      try {
        Bun.spawnSync(['kill', '-15', String(vpnState.process.pid)]);
        await new Promise((r) => setTimeout(r, 200));
        if (vpnState.process?.pid) {
          Bun.spawnSync(['kill', '-9', String(vpnState.process.pid)]);
        }
      } catch {}
    }

    clearVpnConnectionState();
    logMessage('VPN disconnected', 'info');
    return { ok: true };
  }

  clearVpnConnectionState();
  return { ok: true };
}

export function recoverActiveWgTunnel(): void {
  const activeInterfaces = wgBackend.listInterfaces();
  if (!activeInterfaces.length) return;

  for (const iface of activeInterfaces) {
    const row = db
      .query(
        'SELECT id, name, interface_name, config_content, address, endpoint, dns, created_at FROM wg_profiles WHERE interface_name = ?'
      )
      .get(iface) as (WGProfileSummary & { config_content: string }) | null;

    if (row) {
      const { config_content, ...summary } = row;
      vpnState.mode = 'wireguard';
      vpnState.connected = true;
      vpnState.status = 'connected';
      vpnState.portal = null;
      vpnState.wgProfile = summary;
      vpnState.wgConfigContent = config_content;
      vpnState.wgStats = null;
      vpnState.wgStatsUpdatedAt = 0;
      logMessage(`Recovered active WireGuard tunnel: ${summary.name} (${summary.interface_name})`, 'success');
      return;
    }
  }
}

const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\r/g;

function cleanOutput(raw: string): string {
  return raw.replace(ANSI_RE, '').trim();
}

function logMessage(message: string, level: 'info' | 'error' | 'warning' | 'success' = 'info') {
  const timestamp = new Date().toLocaleTimeString();
  const entry: LogEntry = { timestamp, level, message };
  vpnState.log.push(entry);
  if (vpnState.log.length > 500) {
    vpnState.log = vpnState.log.slice(-500);
  }
  console.log(`[${timestamp}] [${level.toUpperCase()}] ${message}`);
}

function parseLevel(line: string): string {
  const lower = line.toLowerCase();
  if (lower.includes(' ERROR ') || lower.startsWith('error')) return 'error';
  if (lower.includes(' WARN ') || lower.startsWith('warn')) return 'warning';
  if (lower.includes(' DEBUG ') || lower.includes(' TRACE ')) return 'info';
  return 'info';
}

function classifyPrompt(text: string): 'text' | 'password' {
  const lower = text.toLowerCase();
  if (lower.includes('password') || lower.includes('passcode') || lower.includes('otp') || lower.includes('mfa')) {
    return 'password';
  }
  return 'text';
}

function normalizeUrl(url: string): string {
  url = (url || '').trim();
  url = url.replace(/^https?:\/\//i, '');
  return url.replace(/\/$/, '').trim();
}

async function sudoGpclientWorks(): Promise<boolean> {
  try {
    const result = Bun.spawnSync(['sudo', '-n', 'gpclient', '--version']);
    return result.success;
  } catch {
    return false;
  }
}

function runGpclient(portal: string) {
  return new Promise<void>(async (resolve) => {
    try {
      const cmd = ['sudo', '-n', 'gpclient', 'connect', portal, '--browser', '--auto-gateway', '--cookie-cache'];

      logMessage(`Starting: ${cmd.slice(1).join(' ')}`);

      let buffer = '';
      let terminalRef: any = null;

      const proc = Bun.spawn(cmd, {
        terminal: {
          cols: 80,
          rows: 24,
          data(terminal, data) {
            if (vpnState.process !== proc) return;
            terminalRef = terminal;
            
            const text = new TextDecoder().decode(data);
            buffer += text;

            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const rawLine of lines) {
              const line = cleanOutput(rawLine);
              if (!line) continue;

              logMessage(line, parseLevel(line) as any);

              // Detect successful connection
              const lower = line.toLowerCase();
              if (/\b(connected|established)\b/.test(lower) && !lower.includes('disconnected') && !lower.includes('reconnect') && !lower.includes('not connected')) {
                vpnState.connected = true;
                vpnState.status = 'connected';
                logMessage('VPN tunnel is up', 'success');
              }

              // Detect SSO window
              if ((lower.includes('saml') || lower.includes('sso') || lower.includes('browser')) && (lower.includes('open') || lower.includes('login') || lower.includes('auth'))) {
                logMessage('Complete the login in the opened browser window', 'warning');
              }
            }

            // Check for interactive prompt
            const tail = cleanOutput(buffer);
            if (tail.endsWith(':') && tail.length > 0 && tail.length <= 80) {
              vpnState.prompt = {
                text: tail,
                type: classifyPrompt(tail),
              };
              logMessage(`Waiting for input: ${tail}`, 'warning');
            }
          },
        },
      });

      vpnState.process = proc;
      vpnState.terminal = terminalRef;

      // Wait for process exit
      const exitCode = await proc.exited;

      // Only clear state if this process is still the active GP session
      if (vpnState.process === proc) {
        if (vpnState.status !== 'connected') {
          if (exitCode !== 0) {
            logMessage(`gpclient exited with code ${exitCode}`, 'error');
            logMessage('Check the Logs tab for details. Common issues: missing sudoers rule, wrong portal address, or the portal rejected the login.', 'error');
          } else {
            logMessage('gpclient exited', 'info');
          }
        } else {
          logMessage('gpclient process ended, VPN is down', 'warning');
        }

        clearVpnConnectionState();
      }

      resolve();
    } catch (e) {
      logMessage(`Failed to launch gpclient: ${e}`, 'error');
      if (vpnState.mode === 'globalprotect') {
        clearVpnConnectionState();
      }
      resolve();
    }
  });
}

// Routes

// Serve static files
app.use('/static/*', serveStatic({ root: import.meta.dir }));

// Main page
app.get('/', (c) => {
  return c.html(fs.readFileSync(path.join(import.meta.dir, 'templates/index.html'), 'utf-8'));
});

// API: List portals
app.get('/api/portals', (c) => {
  try {
    const rows = db.query('SELECT id, name, url FROM portals ORDER BY name COLLATE NOCASE ASC').all();
    return c.json({ success: true, portals: rows });
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Create portal
app.post('/api/portals', async (c) => {
  try {
    const data = await c.req.json();
    const name = ((data.name as string) || '').trim();
    const rawUrl = ((data.url as string) || '').trim();
    const url = normalizeUrl(rawUrl);

    if (!url) {
      return c.json({ success: false, message: 'Portal URL is required' }, 400);
    }

    const finalName = name || url;

    try {
      const result = db.query('INSERT INTO portals (name, url) VALUES (?, ?)').run(finalName, url);
      const row = db.query('SELECT id, name, url FROM portals WHERE id = ?').get(result.lastInsertRowid);
      return c.json({ success: true, portal: row }, 201);
    } catch (e) {
      if (String(e).includes('UNIQUE')) {
        return c.json({ success: false, message: 'A portal with this URL already exists' }, 409);
      }
      throw e;
    }
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Update portal
app.put('/api/portals/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const data = await c.req.json();
    const name = ((data.name as string) || '').trim();
    const rawUrl = ((data.url as string) || '').trim();
    const url = normalizeUrl(rawUrl);

    if (!url) {
      return c.json({ success: false, message: 'Portal URL is required' }, 400);
    }

    const finalName = name || url;

    try {
      const result = db.query('UPDATE portals SET name = ?, url = ? WHERE id = ?').run(finalName, url, id);
      if ((result.changes ?? 0) === 0) {
        return c.json({ success: false, message: 'Portal not found' }, 404);
      }
      const row = db.query('SELECT id, name, url FROM portals WHERE id = ?').get(id);
      return c.json({ success: true, portal: row });
    } catch (e) {
      if (String(e).includes('UNIQUE')) {
        return c.json({ success: false, message: 'A portal with this URL already exists' }, 409);
      }
      throw e;
    }
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Delete portal
app.delete('/api/portals/:id', (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const result = db.query('DELETE FROM portals WHERE id = ?').run(id);
    if ((result.changes ?? 0) === 0) {
      return c.json({ success: false, message: 'Portal not found' }, 404);
    }
    return c.json({ success: true });
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: List WireGuard profiles
app.get('/api/wg/profiles', (c) => {
  try {
    const rows = db.query(`${WG_PROFILE_SELECT} ORDER BY name COLLATE NOCASE ASC`).all();
    return c.json({ success: true, profiles: rows });
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Import WireGuard profile
app.post('/api/wg/profiles', async (c) => {
  try {
    const data = await c.req.json();
    const rawConfig = typeof data.config === 'string' ? data.config : '';
    let parsed;
    try {
      parsed = parseWgConfig(rawConfig);
    } catch (err: any) {
      return c.json({ success: false, message: err?.message || 'Invalid WireGuard config' }, 400);
    }

    const finalName = deriveProfileName(
      typeof data.name === 'string' ? data.name : undefined,
      typeof data.filename === 'string' ? data.filename : undefined,
      parsed.endpoint
    );
    const interfaceName = generateInterfaceName();

    try {
      const result = db
        .query(
          'INSERT INTO wg_profiles (name, interface_name, config_content, address, endpoint, dns) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(
          finalName,
          interfaceName,
          parsed.configContent,
          parsed.address,
          parsed.endpoint,
          parsed.dns
        );
      const row = db.query(`${WG_PROFILE_SELECT} WHERE id = ?`).get(result.lastInsertRowid);
      return c.json({ success: true, profile: row }, 201);
    } catch (e) {
      if (String(e).includes('UNIQUE')) {
        return c.json({ success: false, message: 'A WireGuard profile with this name already exists' }, 409);
      }
      throw e;
    }
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Rename WireGuard profile
app.put('/api/wg/profiles/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) {
      return c.json({ success: false, message: 'Invalid profile ID' }, 400);
    }
    const data = await c.req.json();
    const name = (typeof data.name === 'string' ? data.name : '').trim();

    if (!name) {
      return c.json({ success: false, message: 'Profile name is required' }, 400);
    }

    try {
      const result = db.query('UPDATE wg_profiles SET name = ? WHERE id = ?').run(name, id);
      if ((result.changes ?? 0) === 0) {
        return c.json({ success: false, message: 'WireGuard profile not found' }, 404);
      }
      const row = db.query(`${WG_PROFILE_SELECT} WHERE id = ?`).get(id) as WGProfileSummary;
      if (vpnState.wgProfile && vpnState.wgProfile.id === id) {
        vpnState.wgProfile = row;
      }
      return c.json({ success: true, profile: row });
    } catch (e) {
      if (String(e).includes('UNIQUE')) {
        return c.json({ success: false, message: 'A WireGuard profile with this name already exists' }, 409);
      }
      throw e;
    }
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Delete WireGuard profile
app.delete('/api/wg/profiles/:id', (c) => {
  try {
    const id = parseInt(c.req.param('id'), 10);
    if (!Number.isFinite(id)) {
      return c.json({ success: false, message: 'Invalid profile ID' }, 400);
    }
    if (
      vpnState.mode === 'wireguard' &&
      vpnState.wgProfile?.id === id &&
      vpnState.status !== 'disconnected'
    ) {
      return c.json({ success: false, message: 'Disconnect this profile before deleting' }, 409);
    }
    const result = db.query('DELETE FROM wg_profiles WHERE id = ?').run(id);
    if ((result.changes ?? 0) === 0) {
      return c.json({ success: false, message: 'WireGuard profile not found' }, 404);
    }
    return c.json({ success: true });
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

async function buildToolsStatus() {
  const gpclientOk = Bun.spawnSync(['which', 'gpclient']).success;
  const openconnectOk = Bun.spawnSync(['which', 'openconnect']).success;
  const gpSudoOk = await sudoGpclientWorks();
  const wgTools: WGToolsStatus = wgBackend.checkTools();

  const globalprotect = {
    installed: gpclientOk && openconnectOk,
    gpclient: gpclientOk,
    openconnect: openconnectOk,
    sudo_ok: gpSudoOk,
  };

  return {
    ...globalprotect,
    globalprotect,
    wireguard: wgTools,
  };
}

// API: Check tools (legacy + unified)
app.get('/api/check_openconnect', async (c) => {
  return c.json(await buildToolsStatus());
});

app.get('/api/check_tools', async (c) => {
  return c.json(await buildToolsStatus());
});

// API: Connect WireGuard
app.post('/api/wg/connect', async (c) => {
  try {
    const data = await c.req.json();
    const id = Number(data.id);

    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ success: false, message: 'WireGuard profile ID is required' }, 400);
    }

    if (vpnState.transitioning) {
      return c.json({ success: false, message: 'Connection change already in progress' }, 409);
    }

    const row = db
      .query(
        'SELECT id, name, interface_name, config_content, address, endpoint, dns, created_at FROM wg_profiles WHERE id = ?'
      )
      .get(id) as (WGProfileSummary & { config_content: string }) | null;

    if (!row) {
      return c.json({ success: false, message: 'WireGuard profile not found' }, 404);
    }

    const wgTools = wgBackend.checkTools();
    if (!wgTools.installed) {
      return c.json({
        success: false,
        message: 'WireGuard tools (wg / wg-quick) are not installed. Run ./setup.sh or install wireguard-tools.',
      });
    }
    if (!wgTools.sudo_ok) {
      return c.json({
        success: false,
        message:
          'Passwordless sudo for WireGuard is not configured. Run ./setup.sh or add /usr/bin/wg-quick, /usr/bin/wg to /etc/sudoers.d/globalprotect-openconnect.',
      });
    }

    vpnState.transitioning = true;
    try {
      if (vpnState.status !== 'disconnected') {
        logMessage(`Switching VPN: disconnecting active ${vpnState.mode || 'VPN'} connection...`, 'info');
        const disc = await disconnectActiveVpn();
        if (!disc.ok) {
          return c.json(
            { success: false, message: disc.error || 'Failed to disconnect active VPN before switching' },
            500
          );
        }
      }

      const { config_content, ...summary } = row;
      vpnState.log = [];
      vpnState.mode = 'wireguard';
      vpnState.status = 'connecting';
      vpnState.connected = false;
      vpnState.portal = null;
      vpnState.prompt = null;
      vpnState.wgProfile = summary;
      vpnState.wgConfigContent = config_content;
      vpnState.wgStats = null;
      vpnState.wgStatsUpdatedAt = 0;

      const res = await wgBackend.runWgQuick('up', summary.interface_name, config_content, logMessage);
      if (!res.ok) {
        clearVpnConnectionState();
        return c.json({ success: false, message: res.error || 'Failed to start WireGuard tunnel' }, 500);
      }

      vpnState.connected = true;
      vpnState.status = 'connected';
      vpnState.wgStats = null;
      vpnState.wgStatsUpdatedAt = 0;
      logMessage(`WireGuard tunnel is up: ${summary.name}`, 'success');

      return c.json({ success: true, profile: summary });
    } finally {
      vpnState.transitioning = false;
    }
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Connect (GlobalProtect)
app.post('/api/connect', async (c) => {
  try {
    const data = await c.req.json();
    const portal = ((data.portal as string) || '').trim();

    if (!portal) {
      return c.json({ success: false, message: 'Portal address is required' });
    }

    if (vpnState.transitioning) {
      return c.json({ success: false, message: 'Connection change already in progress' }, 409);
    }

    if (!(await sudoGpclientWorks())) {
      return c.json({
        success: false,
        message:
          'Passwordless sudo for gpclient is not configured. Run once in a terminal: echo "%sudo ALL=(ALL) NOPASSWD: /usr/sbin/openconnect, /usr/bin/gpclient, /usr/bin/gpauth, /usr/bin/wg-quick, /usr/bin/wg" | sudo tee /etc/sudoers.d/globalprotect-openconnect',
      });
    }

    const normalizedPortal = normalizeUrl(portal);

    vpnState.transitioning = true;
    try {
      if (vpnState.status !== 'disconnected') {
        logMessage(`Switching VPN: disconnecting active ${vpnState.mode || 'VPN'} connection...`, 'info');
        const disc = await disconnectActiveVpn();
        if (!disc.ok) {
          return c.json(
            { success: false, message: disc.error || 'Failed to disconnect active VPN before switching' },
            500
          );
        }
      }

      vpnState.log = [];
      vpnState.mode = 'globalprotect';
      vpnState.portal = normalizedPortal;
      vpnState.wgProfile = null;
      vpnState.wgStats = null;
      vpnState.wgConfigContent = null;
      vpnState.wgStatsUpdatedAt = 0;
      vpnState.status = 'connecting';
      vpnState.connected = false;
      vpnState.prompt = null;

      // Start connection in background
      runGpclient(normalizedPortal);
    } finally {
      vpnState.transitioning = false;
    }

    return c.json({
      success: true,
      message: 'Connecting... a browser window will open if your portal uses SSO/SAML',
      portal: normalizedPortal,
    });
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Respond to prompt
app.post('/api/respond_prompt', async (c) => {
  try {
    const data = await c.req.json();
    const value = (data.value as string) || '';

    if (!vpnState.terminal || !vpnState.prompt) {
      return c.json({ success: false, message: 'No prompt is active' });
    }

    vpnState.terminal.write(`${value}\n`);
    vpnState.prompt = null;
    logMessage('Credentials submitted', 'info');

    return c.json({ success: true });
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Disconnect (unified GP + WireGuard)
app.post('/api/disconnect', async (c) => {
  try {
    if (vpnState.transitioning) {
      return c.json({ success: false, message: 'Connection change already in progress' }, 409);
    }
    vpnState.transitioning = true;
    try {
      const res = await disconnectActiveVpn();
      if (!res.ok) {
        return c.json({ success: false, message: res.error || 'Disconnect failed' }, 500);
      }
      return c.json({ success: true });
    } finally {
      vpnState.transitioning = false;
    }
  } catch (e) {
    return c.json({ success: false, message: String(e) }, 500);
  }
});

// API: Status
app.get('/api/status', (c) => {
  // Self-heal GlobalProtect: if process died while connecting
  if (
    vpnState.mode === 'globalprotect' &&
    vpnState.process === null &&
    vpnState.status !== 'disconnected' &&
    !vpnState.connected
  ) {
    clearVpnConnectionState();
  }

  // Refresh live WireGuard stats & self-heal if interface disappeared externally
  if (vpnState.mode === 'wireguard' && vpnState.connected && vpnState.wgProfile && !vpnState.transitioning) {
    const now = Date.now();
    if (vpnState.wgStats === null || now - vpnState.wgStatsUpdatedAt >= 1000) {
      const res = wgBackend.getStats(vpnState.wgProfile.interface_name);
      if (!res.active) {
        const downName = vpnState.wgProfile.name;
        clearVpnConnectionState();
        logMessage(`WireGuard interface went down externally (${downName})`, 'warning');
      } else {
        vpnState.wgStats = res.stats;
        vpnState.wgStatsUpdatedAt = now;
      }
    }
  }

  return c.json({
    connected: vpnState.connected,
    status: vpnState.status,
    mode: vpnState.mode,
    portal: vpnState.portal,
    wgProfile: vpnState.wgProfile,
    wgStats: vpnState.wgStats,
    prompt: vpnState.prompt,
    log: vpnState.log.slice(-100),
  });
});

// API: Clear logs
app.post('/api/clear_logs', (c) => {
  vpnState.log = [];
  return c.json({ success: true });
});

if (process.env.NODE_ENV !== 'test') {
  recoverActiveWgTunnel();
}

// Print startup banner
console.log('='.repeat(60));
console.log('GP Connect - Dual-Mode GlobalProtect & WireGuard Client');
console.log('='.repeat(60));
console.log('\nStarting web server on http://localhost:5000');
console.log('\nOne-time system setup (if not done yet):');
console.log('  ./setup.sh');
console.log('  # or manually:');
console.log('  echo "%sudo ALL=(ALL) NOPASSWD: /usr/sbin/openconnect, /usr/bin/gpclient, /usr/bin/gpauth, /usr/bin/wg-quick, /usr/bin/wg" | sudo tee /etc/sudoers.d/globalprotect-openconnect');
console.log('\nPress Ctrl+C to stop the server');
console.log('='.repeat(60));

export default {
  port: 5000,
  hostname: '127.0.0.1',
  fetch: app.fetch,
};
