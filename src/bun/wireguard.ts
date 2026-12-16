import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface ParsedWgConfig {
  configContent: string;
  address: string | null;
  endpoint: string | null;
  dns: string | null;
}

export interface WGStats {
  endpoint: string | null;
  latestHandshake: number | null;
  rxBytes: number;
  txBytes: number;
}

export interface WGToolsStatus {
  installed: boolean;
  wg: boolean;
  wg_quick: boolean;
  sudo_ok: boolean;
}

export type LogFn = (message: string, level?: 'info' | 'error' | 'warning' | 'success') => void;

export const MAX_WG_CONFIG_BYTES = 65536;

const IFACE_NAME_RE = /^[a-zA-Z0-9_=+.-]{1,15}$/;
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\r/g;

export function parseWgConfig(raw: string): ParsedWgConfig {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('WireGuard config is required');
  }

  if (Buffer.byteLength(raw, 'utf8') > MAX_WG_CONFIG_BYTES) {
    throw new Error('WireGuard config exceeds maximum size of 64 KB');
  }

  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  let currentSection: 'interface' | 'peer' | null = null;
  let hasInterface = false;
  let hasPrivateKey = false;
  let hasPeerWithPublicKey = false;
  let currentPeerHasPublicKey = false;

  const addresses: string[] = [];
  const dnsServers: string[] = [];
  let endpoint: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }

    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      const sectionName = sectionMatch[1].trim().toLowerCase();
      if (sectionName === 'interface') {
        currentSection = 'interface';
        hasInterface = true;
      } else if (sectionName === 'peer') {
        currentSection = 'peer';
        currentPeerHasPublicKey = false;
      } else {
        currentSection = null;
      }
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1 || !currentSection) continue;

    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!value) continue;

    if (currentSection === 'interface') {
      if (key === 'privatekey') {
        hasPrivateKey = true;
      } else if (key === 'address') {
        addresses.push(value);
      } else if (key === 'dns') {
        dnsServers.push(value);
      }
    } else if (currentSection === 'peer') {
      if (key === 'publickey') {
        currentPeerHasPublicKey = true;
        hasPeerWithPublicKey = true;
      } else if (key === 'endpoint' && endpoint === null) {
        endpoint = value;
      }
    }
  }

  if (!hasInterface || !hasPrivateKey) {
    throw new Error('Invalid WireGuard config: missing [Interface] PrivateKey');
  }

  if (!hasPeerWithPublicKey && !currentPeerHasPublicKey) {
    throw new Error('Invalid WireGuard config: missing [Peer] PublicKey');
  }

  return {
    configContent: normalized.trimEnd() + '\n',
    address: addresses.length > 0 ? addresses.join(', ') : null,
    endpoint,
    dns: dnsServers.length > 0 ? dnsServers.join(', ') : null,
  };
}

export function deriveProfileName(
  name: string | undefined,
  filename: string | undefined,
  endpoint: string | null
): string {
  const cleanName = (name || '').trim();
  if (cleanName) return cleanName;

  if (filename) {
    const base = path.basename(filename).replace(/\.conf$/i, '').trim();
    if (base) return base;
  }

  if (endpoint && endpoint.trim()) {
    return endpoint.trim();
  }

  return 'WireGuard Profile';
}

export function generateInterfaceName(): string {
  return `wg-${crypto.randomBytes(4).toString('hex')}`;
}

export function stripSaveConfig(configContent: string): string {
  return configContent
    .split('\n')
    .filter((line) => !/^\s*SaveConfig\s*=/i.test(line))
    .join('\n');
}

export function resolveRuntimeDir(): string {
  const xdg = (process.env.XDG_RUNTIME_DIR || '').trim();
  if (xdg) {
    try {
      fs.accessSync(xdg, fs.constants.W_OK | fs.constants.X_OK);
      return path.join(xdg, 'gp-connect');
    } catch {
      // Fall back to /tmp when XDG_RUNTIME_DIR is not accessible
    }
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join('/tmp', `gp-connect-${uid}`);
}

export async function withTempWgConfig<T>(
  interfaceName: string,
  configContent: string,
  fn: (tempPath: string) => Promise<T>,
  runtimeDir?: string
): Promise<T> {
  if (!IFACE_NAME_RE.test(interfaceName)) {
    throw new Error(`Invalid WireGuard interface name: ${interfaceName}`);
  }

  const dir = runtimeDir || resolveRuntimeDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const tempPath = path.join(dir, `${interfaceName}.conf`);
  const sanitized = stripSaveConfig(configContent);
  fs.writeFileSync(tempPath, sanitized, { mode: 0o600, encoding: 'utf-8' });
  fs.chmodSync(tempPath, 0o600);

  try {
    return await fn(tempPath);
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch (e: any) {
      if (e?.code !== 'ENOENT') {
        throw e;
      }
    }
  }
}

export function parseWgDump(output: string): WGStats {
  const lines = (output || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  let endpoint: string | null = null;
  let latestHandshake: number | null = null;
  let rxBytes = 0;
  let txBytes = 0;

  // Line 0 is the interface line; lines 1+ are peers
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    if (cols.length < 7) continue;

    const peerEndpoint = cols[2]?.trim();
    if (endpoint === null && peerEndpoint && peerEndpoint !== '(none)') {
      endpoint = peerEndpoint;
    }

    const handshake = Number(cols[4]);
    if (Number.isFinite(handshake) && handshake > 0) {
      if (latestHandshake === null || handshake > latestHandshake) {
        latestHandshake = handshake;
      }
    }

    const rx = Number(cols[5]);
    const tx = Number(cols[6]);
    if (Number.isFinite(rx) && rx > 0) rxBytes += rx;
    if (Number.isFinite(tx) && tx > 0) txBytes += tx;
  }

  return { endpoint, latestHandshake, rxBytes, txBytes };
}

export function redactWgLogLine(line: string): string {
  return line
    .replace(ANSI_RE, '')
    .replace(/(PrivateKey|PresharedKey)\s*=\s*\S+/gi, '$1 = [REDACTED]')
    .trim();
}

export function checkWireguardTools(): WGToolsStatus {
  const wgOk = Bun.spawnSync(['which', 'wg']).success;
  const wgQuickOk = Bun.spawnSync(['which', 'wg-quick']).success;

  let sudoOk = false;
  if (wgOk && wgQuickOk) {
    try {
      const wgSudo = Bun.spawnSync(['sudo', '-n', 'wg', '--version']);
      const wgQuickSudo = Bun.spawnSync(['sudo', '-n', 'wg-quick', '-h']);
      sudoOk = wgSudo.success && wgQuickSudo.success;
    } catch {
      sudoOk = false;
    }
  }

  return {
    installed: wgOk && wgQuickOk,
    wg: wgOk,
    wg_quick: wgQuickOk,
    sudo_ok: sudoOk,
  };
}

function startStreamReader(stream: ReadableStream<Uint8Array> | null | undefined) {
  if (!stream) {
    return { cancel: () => {}, promise: Promise.resolve('') };
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const promise = (async () => {
    let text = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch {
      // Stream cancelled or closed on timeout
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
    return text;
  })();

  return {
    cancel: () => {
      reader.cancel().catch(() => {});
    },
    promise,
  };
}

export async function runCommandWithTimeout(
  cmd: string[],
  timeoutMs: number,
  onLog: LogFn
): Promise<{ ok: boolean; exitCode: number; error?: string }> {
  const proc = Bun.spawn(cmd, {
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const stdoutReader = startStreamReader(proc.stdout as ReadableStream<Uint8Array>);
  const stderrReader = startStreamReader(proc.stderr as ReadableStream<Uint8Array>);

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => {
      try {
        proc.kill('SIGTERM');
      } catch {}
      stdoutReader.cancel();
      stderrReader.cancel();
      setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }, 50);
      resolve({ timedOut: true });
    }, timeoutMs);
  });

  const completionPromise = Promise.all([
    stdoutReader.promise,
    stderrReader.promise,
    proc.exited,
  ]).then(([stdoutText, stderrText, exitCode]) => ({
    timedOut: false as const,
    stdoutText,
    stderrText,
    exitCode,
  }));

  const outcome = await Promise.race([completionPromise, timeoutPromise]);
  if (timer) clearTimeout(timer);

  if (outcome.timedOut) {
    const msg = `Command timed out after ${timeoutMs / 1000}s`;
    onLog(msg, 'error');
    return { ok: false, exitCode: -1, error: msg };
  }

  const { stdoutText, stderrText, exitCode } = outcome;
  for (const rawLine of stdoutText.split('\n')) {
    const line = redactWgLogLine(rawLine);
    if (line) onLog(line, 'info');
  }

  const stderrLines: string[] = [];
  for (const rawLine of stderrText.split('\n')) {
    const line = redactWgLogLine(rawLine);
    if (line) {
      stderrLines.push(line);
      onLog(line, exitCode === 0 ? 'info' : 'error');
    }
  }

  if (exitCode !== 0) {
    const errDetail = stderrLines[stderrLines.length - 1] || `Command exited with code ${exitCode}`;
    return { ok: false, exitCode, error: errDetail };
  }

  return { ok: true, exitCode: 0 };
}

export function augmentWgQuickError(
  error: string | undefined,
  tempPath: string,
  hasAppArmorProfile: boolean = fs.existsSync('/etc/apparmor.d/wg-quick')
): string | undefined {
  if (!error || !hasAppArmorProfile) return error;
  if (/permission denied/i.test(error) && error.includes(tempPath)) {
    return `${error} — AppArmor profile /etc/apparmor.d/wg-quick blocked reading the temporary config. Run ./setup.sh (or add it to /etc/apparmor.d/local/wg-quick and reload AppArmor).`;
  }
  return error;
}

export async function runWgQuick(
  action: 'up' | 'down',
  interfaceName: string,
  configContent: string,
  onLog: LogFn
): Promise<{ ok: boolean; exitCode: number; error?: string }> {
  const timeoutMs = action === 'up' ? 20000 : 15000;

  try {
    return await withTempWgConfig(interfaceName, configContent, async (tempPath) => {
      onLog(`Running: wg-quick ${action} ${interfaceName}`, 'info');
      const result = await runCommandWithTimeout(
        ['sudo', '-n', 'wg-quick', action, tempPath],
        timeoutMs,
        onLog
      );
      if (!result.ok) {
        const augmented = augmentWgQuickError(result.error, tempPath);
        if (augmented && augmented !== result.error) {
          onLog(augmented, 'warning');
          return { ...result, error: augmented };
        }
      }
      return result;
    });
  } catch (e) {
    const msg = `Failed to run wg-quick ${action}: ${e}`;
    onLog(redactWgLogLine(msg), 'error');
    return { ok: false, exitCode: -1, error: msg };
  }
}

export function getWgStats(interfaceName: string): { active: boolean; stats: WGStats | null } {
  try {
    const result = Bun.spawnSync(['sudo', '-n', 'wg', 'show', interfaceName, 'dump']);
    if (!result.success) {
      return { active: false, stats: null };
    }
    return { active: true, stats: parseWgDump(result.stdout.toString()) };
  } catch {
    return { active: false, stats: null };
  }
}

export function listActiveWgInterfaces(): string[] {
  try {
    const result = Bun.spawnSync(['sudo', '-n', 'wg', 'show', 'interfaces']);
    if (!result.success) return [];
    return result.stdout
      .toString()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  } catch {
    return [];
  }
}
