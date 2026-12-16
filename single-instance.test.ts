import { describe, it, expect } from 'bun:test';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { acquireSingleInstance, resolveSocketPath } from './src/bun/single-instance';

describe('src/bun/single-instance.ts', () => {
  it('resolves socket path inside provided or runtime directory', () => {
    expect(resolveSocketPath('/run/user/1000/gp-connect')).toBe('/run/user/1000/gp-connect/app.sock');
    const resolved = resolveSocketPath();
    expect(path.basename(resolved)).toBe('app.sock');
  });

  it('allows primary instance to bind and forwards show signal from secondary launch', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-si-'));
    const subDir = path.join(tmp, 'runtime');
    const sock = path.join(subDir, 'app.sock');
    let showCount = 0;
    const primary = await acquireSingleInstance({ socketPath: sock, onShow: () => { showCount++; } });
    try {
      expect(primary.isPrimary).toBe(true);
      expect(primary.socketPath).toBe(sock);
      expect(fs.existsSync(sock)).toBe(true);
      expect(fs.statSync(subDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(sock).mode & 0o777).toBe(0o600);

      const secondary = await acquireSingleInstance({ socketPath: sock, onShow: () => {} });
      expect(secondary.isPrimary).toBe(false);
      expect(secondary.socketPath).toBe(sock);
      expect(showCount).toBe(1);
      await secondary.close();

      // Secondary launch works multiple times and survives an onShow error
      const secondary2 = await acquireSingleInstance({ socketPath: sock, onShow: () => {} });
      expect(secondary2.isPrimary).toBe(false);
      expect(showCount).toBe(2);
      await secondary2.close();
    } finally {
      await primary.close();
      await primary.close(); // idempotent close
      expect(fs.existsSync(sock)).toBe(false);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recovers from a stale socket file left behind after a crash', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-si-stale-'));
    const sock = path.join(tmp, 'app.sock');
    // Create a socket file and close the server without unlinking it
    const deadServer = net.createServer();
    await new Promise<void>((res) => deadServer.listen(sock, res));
    // Duplicate fd / unlink prevention: simulate stale file by writing a dummy socket-like file or closing raw
    await new Promise<void>((res) => deadServer.close(() => res()));
    if (!fs.existsSync(sock)) fs.writeFileSync(sock, '');

    const primary = await acquireSingleInstance({ socketPath: sock, onShow: () => {} });
    try {
      expect(primary.isPrimary).toBe(true);
    } finally {
      await primary.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recovers from a real ECONNREFUSED stale Unix domain socket left by a crashed process', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-si-econnrefused-'));
    const sock = path.join(tmp, 'app.sock');

    // Spawn a child that binds the Unix socket and exits immediately without closing/unlinking it
    const child = Bun.spawnSync([
      process.execPath,
      '-e',
      `const net = require('net'); const s = net.createServer(); s.listen(${JSON.stringify(sock)}, () => process.exit(0));`,
    ]);
    expect(child.exitCode).toBe(0);
    expect(fs.existsSync(sock)).toBe(true);
    expect(fs.statSync(sock).isSocket()).toBe(true);

    const primary = await acquireSingleInstance({ socketPath: sock, onShow: () => {} });
    try {
      expect(primary.isPrimary).toBe(true);
      expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
    } finally {
      await primary.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles errors thrown by onShow without breaking client acknowledgment', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-si-err-'));
    const sock = path.join(tmp, 'app.sock');
    let calls = 0;
    const primary = await acquireSingleInstance({
      socketPath: sock,
      onShow: () => {
        calls++;
        throw new Error('window show failed');
      },
    });
    try {
      const secondary = await acquireSingleInstance({ socketPath: sock, onShow: () => {} });
      expect(secondary.isPrimary).toBe(false);
      expect(calls).toBe(1);
      await secondary.close();
    } finally {
      await primary.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
