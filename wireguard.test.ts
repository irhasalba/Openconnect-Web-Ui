import { describe, it, expect } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MAX_WG_CONFIG_BYTES,
  parseWgConfig,
  deriveProfileName,
  generateInterfaceName,
  stripSaveConfig,
  withTempWgConfig,
  parseWgDump,
  redactWgLogLine,
  resolveRuntimeDir,
  runCommandWithTimeout,
  augmentWgQuickError,
} from './src/bun/wireguard';

const VALID_CONF = `[Interface]
PrivateKey = cGFzc3dvcmQta2V5LTAxMjM0NTY3ODkwMTIzNDU2Nzg=
Address = 10.8.0.2/24
DNS = 1.1.1.1

[Peer]
PublicKey = cHVibGljLWtleS0wMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=
Endpoint = vpn.example.com:51820
AllowedIPs = 0.0.0.0/0
`;

describe('wireguard.ts', () => {
  it('parses valid config and extracts metadata', () => {
    const parsed = parseWgConfig(VALID_CONF);
    expect(parsed.address).toBe('10.8.0.2/24');
    expect(parsed.dns).toBe('1.1.1.1');
    expect(parsed.endpoint).toBe('vpn.example.com:51820');
    expect(parsed.configContent).toContain('[Interface]');
  });

  it('normalizes UTF-8 BOM, CRLF, comments, and repeated Address lines', () => {
    const crlfBom =
      '\uFEFF# comment\r\n[Interface]\r\nPrivateKey = abc123=\r\nAddress = 10.0.0.2/24\r\nAddress = fd00::2/64\r\nSaveConfig = true\r\n; semi comment\r\n[Peer]\r\nPublicKey = def456=\r\nEndpoint = peer.test:51820\r\n';
    const parsed = parseWgConfig(crlfBom);
    expect(parsed.configContent.startsWith('\uFEFF')).toBe(false);
    expect(parsed.configContent.includes('\r')).toBe(false);
    expect(parsed.address).toBe('10.0.0.2/24, fd00::2/64');
    expect(parsed.endpoint).toBe('peer.test:51820');
    expect(stripSaveConfig(parsed.configContent)).not.toMatch(/saveconfig/i);
  });

  it('rejects empty, oversized, missing PrivateKey, or missing Peer PublicKey configs', () => {
    expect(() => parseWgConfig('   ')).toThrow();
    expect(() => parseWgConfig('a'.repeat(MAX_WG_CONFIG_BYTES + 1))).toThrow(/64\s*KB/i);
    expect(() => parseWgConfig('[Interface]\nAddress = 10.0.0.2/24\n[Peer]\nPublicKey = x')).toThrow(/PrivateKey/i);
    expect(() => parseWgConfig('[Interface]\nPrivateKey = x\n[Peer]\nEndpoint = a:1')).toThrow(/PublicKey/i);
  });

  it('derives profile name from explicit name, filename without .conf, or endpoint fallback', () => {
    expect(deriveProfileName('  Office  ', 'ignored.conf', 'a:1')).toBe('Office');
    expect(deriveProfileName('', '/tmp/my-home.conf', 'a:1')).toBe('my-home');
    expect(deriveProfileName('', undefined, 'vpn.example.com:51820')).toBe('vpn.example.com:51820');
    expect(deriveProfileName('', '', null)).toBe('WireGuard Profile');
  });

  it('generates valid Linux interface names wg-<8 hex>', () => {
    const iface = generateInterfaceName();
    expect(iface).toMatch(/^wg-[0-9a-f]{8}$/);
    expect(iface.length).toBeLessThanOrEqual(15);
  });

  it('creates 0600 temp file inside 0700 dir with SaveConfig stripped and always unlinks on error', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-test-'));
    const runtimeDir = path.join(baseDir, 'runtime');
    let seenPath = '';
    try {
      await expect(
        withTempWgConfig(
          'wg-12345678',
          VALID_CONF + 'SaveConfig = true\n',
          async (tempPath) => {
            seenPath = tempPath;
            expect(path.basename(tempPath)).toBe('wg-12345678.conf');
            expect(fs.statSync(runtimeDir).mode & 0o777).toBe(0o700);
            expect(fs.statSync(tempPath).mode & 0o777).toBe(0o600);
            const content = fs.readFileSync(tempPath, 'utf-8');
            expect(content).not.toMatch(/saveconfig/i);
            throw new Error('simulated wg-quick failure');
          },
          runtimeDir
        )
      ).rejects.toThrow('simulated wg-quick failure');
      expect(fs.existsSync(seenPath)).toBe(false);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('parses wg show dump output summing rx/tx and taking latest non-zero handshake', () => {
    const dump = [
      'privkey\tpubkey\t51820\toff',
      'peer1\t(none)\t1.2.3.4:51820\t10.0.0.0/24\t1700000100\t1024\t2048\t25',
      'peer2\t(none)\t(none)\t10.0.1.0/24\t0\t512\t256\toff',
    ].join('\n');
    expect(parseWgDump(dump)).toEqual({
      endpoint: '1.2.3.4:51820',
      latestHandshake: 1700000100,
      rxBytes: 1536,
      txBytes: 2304,
    });
  });

  it('redacts PrivateKey and PresharedKey values if present in log lines', () => {
    expect(redactWgLogLine('PrivateKey = secretkey123')).not.toContain('secretkey123');
    expect(redactWgLogLine('PresharedKey = psk456')).not.toContain('psk456');
  });

  it('falls back to /tmp/gp-connect-<uid> when XDG_RUNTIME_DIR is inaccessible', () => {
    const prev = process.env.XDG_RUNTIME_DIR;
    try {
      process.env.XDG_RUNTIME_DIR = '/nonexistent-gp-connect-xdg-dir-99999';
      const dir = resolveRuntimeDir();
      expect(dir.startsWith('/tmp/gp-connect-')).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = prev;
    }
  });

  it('breaks out of timeout cleanly even when a child process holds stdout open and cleans up temp file', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-timeout-'));
    const runtimeDir = path.join(baseDir, 'runtime');
    let seenPath = '';
    const start = Date.now();
    try {
      const res = await withTempWgConfig(
        'wg-deadbeef',
        VALID_CONF,
        async (tempPath) => {
          seenPath = tempPath;
          // Spawn a command whose grandchild keeps stdout open past the 150ms timeout
          return runCommandWithTimeout(
            ['bash', '-c', '(sleep 5) & echo started; sleep 5'],
            150,
            () => {}
          );
        },
        runtimeDir
      );
      const elapsed = Date.now() - start;
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/timed out/i);
      expect(elapsed).toBeLessThan(2000);
      expect(fs.existsSync(seenPath)).toBe(false);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('augments AppArmor Permission denied errors on temp wg-quick config with setup hint', () => {
    const tempPath = '/run/user/1000/gp-connect/wg-c1d67cef.conf';
    const rawErr = `/usr/bin/wg-quick: line 40: ${tempPath}: Permission denied`;

    const withAppArmor = augmentWgQuickError(rawErr, tempPath, true);
    expect(withAppArmor).toContain('AppArmor');
    expect(withAppArmor).toContain('/etc/apparmor.d/local/wg-quick');

    expect(augmentWgQuickError(rawErr, tempPath, false)).toBe(rawErr);
    expect(augmentWgQuickError('RTNETLINK answers: File exists', tempPath, true)).toBe(
      'RTNETLINK answers: File exists'
    );
  });
});
