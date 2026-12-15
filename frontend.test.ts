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
});
