import { describe, it, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    expect(buf[i]).toBe(sig[i]);
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe('Desktop Assets & Config', () => {
  it('provides valid PNG app icon (256x256) and tray state icons (32x32)', () => {
    const assetsDir = path.join(import.meta.dir, 'assets');
    expect(readPngDimensions(path.join(assetsDir, 'icon.png'))).toEqual({ width: 256, height: 256 });
    for (const name of ['tray-disconnected.png', 'tray-connecting.png', 'tray-connected.png']) {
      expect(readPngDimensions(path.join(assetsDir, name))).toEqual({ width: 32, height: 32 });
    }
  });

  it('configures Electrobun for Linux without CEF, exitOnLastWindowClosed disabled, and native RPC transport', async () => {
    const cfg = (await import('./electrobun.config.ts')).default;
    expect(cfg.app.name).toBe('GP Connect');
    expect(cfg.app.identifier).toBe('id.gpconnect.desktop');
    expect(cfg.app.version).toBe('2.0.0');
    expect(cfg.build.linux?.bundleCEF).toBe(false);
    expect(cfg.runtime?.exitOnLastWindowClosed).toBe(false);
    expect(cfg.runtime?.rpcTransport).toBe('native');
  });
});
