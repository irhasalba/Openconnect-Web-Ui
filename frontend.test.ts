import { describe, it, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';

describe('Electrobun Desktop Frontend', () => {
  const html = fs.readFileSync(path.join(import.meta.dir, 'src/mainview/index.html'), 'utf-8');
  const appPath = path.join(import.meta.dir, 'src/mainview/app.ts');
  const appSrc = fs.readFileSync(appPath, 'utf-8');

  it('removes the sidebar and includes top bar, 1-click GP controls, WG controls, settings, and modals', () => {
    expect(html).not.toContain('class="sidebar"');
    for (const token of [
      'class="topbar"',
      'data-view="connect"',
      'data-view="logs"',
      'data-view="settings"',
      'id="statusBadge"',
      'id="modeSwitcher"',
      'data-mode="globalprotect"',
      'data-mode="wireguard"',
      'id="portalDropdown"',
      'id="portal"',
      'id="mainActionBtn"',
      'id="wgProfileDropdown"',
      'id="wgStatsGrid"',
      'id="wgManagerModal"',
      'id="wgFileInput"',
      'id="wgConfigText"',
      'id="wgToolsBadge"',
      'id="gpToolsBadge"',
      'id="dbPathValue"',
      'id="quitAppBtn"',
    ]) {
      expect(html).toContain(token);
    }
    // Portal input form is visible by default (1-click GP connect, no hidden reveal step)
    expect(html).not.toContain('class="inline-portal-form hidden"');
    // Loads relative desktop view stylesheet & Electrobun-compiled view bundle
    expect(html).toContain('<link rel="stylesheet" href="./style.css">');
    expect(html).toContain('<script type="module" src="./index.js"></script>');
    expect(html).not.toContain('/static/');
  });

  it('bundles src/mainview/app.ts cleanly with zero syntax errors', async () => {
    const result = await Bun.build({ entrypoints: [appPath], target: 'browser', write: false });
    expect(result.success).toBe(true);
    const bundled = await result.outputs[0].text();
    expect(bundled).not.toContain('moved.cjs');
  });

  it('uses Electroview RPC without HTTP polling or WebKitGTK-unsafe prompt/confirm dialogs', () => {
    expect(appSrc).toContain('Electroview');
    expect(appSrc).not.toContain("fetch('/api/");
    expect(appSrc).not.toContain('fetch(`/api/');
    expect(appSrc).not.toContain('setInterval(');
    expect(appSrc).not.toMatch(/\b(window\.)?(prompt|confirm)\s*\(/);
  });

  it('keeps backend stale PTY guard and avoids clobbering WG dropdown selection', () => {
    const serviceSrc = fs.readFileSync(path.join(import.meta.dir, 'src/bun/vpn-service.ts'), 'utf-8');
    expect(serviceSrc).toContain('if (this.state.process !== proc) return;');
    expect(appSrc).not.toContain('if (wgDropdown) wgDropdown.value = String(data.wgProfile.id);');
  });
});
