import { describe, it, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';

describe('Dual-Mode Frontend Assets', () => {
  const html = fs.readFileSync(path.join(import.meta.dir, 'templates/index.html'), 'utf-8');
  const jsPath = path.join(import.meta.dir, 'static/js/app.js');

  it('includes mode switcher, WireGuard controls, stats grid, and modal in index.html', () => {
    for (const id of [
      'id="modeSwitcher"',
      'data-mode="globalprotect"',
      'data-mode="wireguard"',
      'id="wgProfileDropdown"',
      'id="wgStatsGrid"',
      'id="wgManagerModal"',
      'id="wgFileInput"',
      'id="wgConfigText"',
      'id="wgToolsBadge"',
      'id="gpToolsBadge"',
    ]) {
      expect(html).toContain(id);
    }
  });

  it('bundles/parses static/js/app.js cleanly with zero syntax errors', async () => {
    const result = await Bun.build({ entrypoints: [jsPath], write: false });
    expect(result.success).toBe(true);
  });

  it('guards in-flight GlobalProtect switching and avoids snapping back WG dropdown selection', () => {
    const js = fs.readFileSync(jsPath, 'utf-8');
    const serverSrc = fs.readFileSync(path.join(import.meta.dir, 'server.ts'), 'utf-8');

    // Backend stale PTY data guard
    expect(serverSrc).toContain('if (vpnState.process !== proc) return;');

    // Frontend gpConnecting guard for switching from WG -> GP
    expect(js).toContain('let gpConnecting = false;');

    // Frontend does not unconditionally clobber wgDropdown.value every poll while connected
    expect(js).not.toContain('if (wgDropdown) wgDropdown.value = String(data.wgProfile.id);');
  });
});
