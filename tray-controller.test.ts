import { describe, it, expect } from 'bun:test';
import {
  buildTrayState,
  checkTrayWatcherAvailable,
  DesktopLifecycleController,
  type TrayAdapter,
  type TrayMenuItem,
  type WindowAdapter,
} from './src/bun/tray-controller';
import type { VpnStatusSnapshot } from './src/shared/rpc';

function makeSnapshot(overrides: Partial<VpnStatusSnapshot> = {}): VpnStatusSnapshot {
  return {
    connected: false,
    status: 'disconnected',
    mode: null,
    portal: null,
    wgProfile: null,
    wgStats: null,
    prompt: null,
    log: [],
    ...overrides,
  };
}

describe('src/bun/tray-controller.ts', () => {
  describe('buildTrayState', () => {
    it('builds disconnected state with visible window (Hide Window, no Disconnect)', () => {
      const state = buildTrayState(makeSnapshot({ status: 'disconnected' }), true);

      expect(state.iconPath).toBe('views://assets/tray-disconnected.png');
      expect(state.tooltip).toContain('Disconnected');

      const statusItem = state.menu.find((item) => item.label === 'Disconnected');
      expect(statusItem).toEqual({
        type: 'normal',
        label: 'Disconnected',
        enabled: false,
      });

      expect(state.menu.find((item) => item.action === 'hide')).toEqual({
        type: 'normal',
        label: 'Hide Window',
        action: 'hide',
      });
      expect(state.menu.some((item) => item.action === 'show')).toBe(false);
      expect(state.menu.some((item) => item.action === 'disconnect' || item.label === 'Disconnect')).toBe(false);
      expect(state.menu.find((item) => item.action === 'quit')).toEqual({
        type: 'normal',
        label: 'Quit',
        action: 'quit',
      });
    });

    it('builds connecting GP state with hidden window (Show Window, Disconnect, Quit)', () => {
      const state = buildTrayState(
        makeSnapshot({
          status: 'connecting',
          mode: 'globalprotect',
          portal: 'vpn.corp.test',
        }),
        false,
      );

      expect(state.iconPath).toBe('views://assets/tray-connecting.png');
      expect(state.menu.find((item) => item.label?.includes('Connecting'))?.enabled).toBe(false);
      expect(state.menu.find((item) => item.action === 'show')).toEqual({
        type: 'normal',
        label: 'Show Window',
        action: 'show',
      });
      expect(state.menu.some((item) => item.action === 'hide')).toBe(false);
      expect(state.menu.find((item) => item.action === 'disconnect')).toEqual({
        type: 'normal',
        label: 'Disconnect',
        action: 'disconnect',
      });
      expect(state.menu.find((item) => item.action === 'quit')).toEqual({
        type: 'normal',
        label: 'Quit',
        action: 'quit',
      });
    });

    it('builds connected GP state with portal label', () => {
      const state = buildTrayState(
        makeSnapshot({
          connected: true,
          status: 'connected',
          mode: 'globalprotect',
          portal: 'vpn.corp.test',
        }),
        true,
      );

      expect(state.iconPath).toBe('views://assets/tray-connected.png');
      expect(state.menu.find((item) => item.label === 'Connected · GP (vpn.corp.test)')).toEqual({
        type: 'normal',
        label: 'Connected · GP (vpn.corp.test)',
        enabled: false,
      });
      expect(state.menu.find((item) => item.action === 'disconnect')).toEqual({
        type: 'normal',
        label: 'Disconnect',
        action: 'disconnect',
      });
      expect(state.menu.find((item) => item.action === 'quit')).toEqual({
        type: 'normal',
        label: 'Quit',
        action: 'quit',
      });
    });

    it('builds connected WG state with profile label', () => {
      const state = buildTrayState(
        makeSnapshot({
          connected: true,
          status: 'connected',
          mode: 'wireguard',
          wgProfile: {
            id: 1,
            name: 'Home WG',
            interface_name: 'gp-wg0',
            address: '10.0.0.2/24',
            endpoint: '198.51.100.10:51820',
            dns: '1.1.1.1',
          },
        }),
        true,
      );

      expect(state.iconPath).toBe('views://assets/tray-connected.png');
      expect(state.menu.find((item) => item.label === 'Connected · WG (Home WG)')).toEqual({
        type: 'normal',
        label: 'Connected · WG (Home WG)',
        enabled: false,
      });
      expect(state.menu.find((item) => item.action === 'disconnect')).toEqual({
        type: 'normal',
        label: 'Disconnect',
        action: 'disconnect',
      });
      expect(state.menu.find((item) => item.action === 'quit')).toEqual({
        type: 'normal',
        label: 'Quit',
        action: 'quit',
      });
    });

    it('builds connecting WG state with profile label', () => {
      const state = buildTrayState(
        makeSnapshot({
          status: 'connecting',
          mode: 'wireguard',
          wgProfile: {
            id: 2,
            name: 'Office WG',
            interface_name: 'wg-1234abcd',
            address: '10.1.0.2/24',
            endpoint: '198.51.100.20:51820',
            dns: null,
          },
        }),
        true,
      );

      expect(state.iconPath).toBe('views://assets/tray-connecting.png');
      expect(state.menu.find((item) => item.label === 'Connecting · WG (Office WG)')).toEqual({
        type: 'normal',
        label: 'Connecting · WG (Office WG)',
        enabled: false,
      });
    });
  });

  describe('checkTrayWatcherAvailable', () => {
    it('returns true when D-Bus probe reports (true,) or boolean true', () => {
      expect(checkTrayWatcherAvailable(() => ({ success: true, stdout: '(true,)\n' }))).toBe(true);
      expect(checkTrayWatcherAvailable(() => ({ success: true, stdout: '   boolean true\n' }))).toBe(true);
    });

    it('returns false when probe reports false, fails, or throws', () => {
      expect(checkTrayWatcherAvailable(() => ({ success: true, stdout: '(false,)\n' }))).toBe(false);
      expect(checkTrayWatcherAvailable(() => ({ success: true, stdout: '   boolean false\n' }))).toBe(false);
      expect(checkTrayWatcherAvailable(() => ({ success: false, stdout: '(true,)\n' }))).toBe(false);
      expect(checkTrayWatcherAvailable(() => ({ success: false, stdout: '' }))).toBe(false);
      expect(
        checkTrayWatcherAvailable(() => {
          throw new Error('gdbus missing');
        }),
      ).toBe(false);
    });
  });

  describe('DesktopLifecycleController', () => {
    function setupHarness(opts: { trayAvailable: boolean; initialVisible?: boolean }) {
      let visible = opts.initialVisible ?? true;
      let winExists = true;
      let createCount = 0;
      let showCount = 0;
      let hideCount = 0;
      let closeCount = 0;
      let trayRemoveCount = 0;
      let disconnectCount = 0;
      let shutdownCount = 0;
      let resolveShutdown: (() => void) | null = null;
      const exitCodes: number[] = [];
      const trayImages: string[] = [];
      const trayMenus: TrayMenuItem[][] = [];

      const makeWindow = (): WindowAdapter => ({
        show: () => {
          showCount++;
          visible = true;
        },
        hide: () => {
          hideCount++;
          visible = false;
        },
        close: () => {
          closeCount++;
          winExists = false;
          visible = false;
        },
        isVisible: () => winExists && visible,
      });

      let currentWin: WindowAdapter | null = makeWindow();

      const tray: TrayAdapter | null = opts.trayAvailable
        ? {
            setImage: (img) => {
              trayImages.push(img);
            },
            setMenu: (items) => {
              trayMenus.push(items);
            },
            remove: () => {
              trayRemoveCount++;
            },
          }
        : null;

      const controller = new DesktopLifecycleController({
        trayAvailable: opts.trayAvailable,
        createWindow: () => {
          createCount++;
          winExists = true;
          visible = true;
          currentWin = makeWindow();
          return currentWin;
        },
        getWindow: () => currentWin,
        tray,
        onDisconnect: async () => {
          disconnectCount++;
        },
        onShutdown: () => {
          shutdownCount++;
          return new Promise<void>((resolve) => {
            if (resolveShutdown) {
              resolve();
            } else {
              resolveShutdown = resolve;
            }
          });
        },
        onExit: (code) => {
          exitCodes.push(code);
        },
      });

      return {
        controller,
        clearWindow: () => {
          winExists = false;
          visible = false;
          currentWin = null;
        },
        completeShutdown: () => {
          resolveShutdown?.();
          resolveShutdown = null;
        },
        resolveShutdownImmediately: () => {
          resolveShutdown = () => {};
        },
        stats: () => ({
          createCount,
          showCount,
          hideCount,
          closeCount,
          trayRemoveCount,
          disconnectCount,
          shutdownCount,
          exitCodes,
          trayImages,
          lastMenu: trayMenus[trayMenus.length - 1],
        }),
      };
    }

    it('keeps process alive on close when trayAvailable is true and recreates/shows window on showWindow()', async () => {
      const h = setupHarness({ trayAvailable: true, initialVisible: true });

      h.clearWindow();
      await h.controller.handleWindowClosed();

      expect(h.stats().shutdownCount).toBe(0);
      expect(h.stats().exitCodes).toEqual([]);
      expect(h.stats().lastMenu?.some((item) => item.label === 'Show Window' && item.action === 'show')).toBe(
        true,
      );

      h.controller.showWindow();

      expect(h.stats().createCount).toBe(1);
      expect(h.stats().lastMenu?.some((item) => item.label === 'Hide Window' && item.action === 'hide')).toBe(
        true,
      );
    });

    it('shows existing hidden window without recreating and toggles hide/show via tray actions', async () => {
      const h = setupHarness({ trayAvailable: true, initialVisible: true });

      await h.controller.handleTrayAction('hide');
      expect(h.stats().hideCount).toBe(1);
      expect(h.stats().lastMenu?.some((item) => item.label === 'Show Window')).toBe(true);

      await h.controller.handleTrayAction('show');
      expect(h.stats().createCount).toBe(0);
      expect(h.stats().showCount).toBe(1);
      expect(h.stats().lastMenu?.some((item) => item.label === 'Hide Window')).toBe(true);
    });

    it('shuts down and exits cleanly on handleWindowClosed() when trayAvailable is false', async () => {
      const h = setupHarness({ trayAvailable: false, initialVisible: true });

      h.clearWindow();
      const closePromise = h.controller.handleWindowClosed();
      await Promise.resolve();
      expect(h.stats().shutdownCount).toBe(1);
      h.completeShutdown();
      await closePromise;

      expect(h.stats().exitCodes).toEqual([0]);
    });

    it('invokes onDisconnect on handleTrayAction("disconnect")', async () => {
      const h = setupHarness({ trayAvailable: true });

      await h.controller.handleTrayAction('disconnect');

      expect(h.stats().disconnectCount).toBe(1);
    });

    it('makes quit() idempotent across concurrent calls and handleTrayAction("quit")', async () => {
      const h = setupHarness({ trayAvailable: true });

      const p1 = h.controller.handleTrayAction('quit');
      const p2 = h.controller.quit();
      await Promise.resolve();

      expect(h.stats().shutdownCount).toBe(1);
      expect(h.stats().exitCodes).toEqual([]);

      h.completeShutdown();
      await Promise.all([p1, p2]);

      expect(h.stats().shutdownCount).toBe(1);
      expect(h.stats().closeCount).toBe(1);
      expect(h.stats().trayRemoveCount).toBe(1);
      expect(h.stats().exitCodes).toEqual([0]);

      // Subsequent quit call after completion remains idempotent
      await h.controller.quit();
      expect(h.stats().shutdownCount).toBe(1);
      expect(h.stats().exitCodes).toEqual([0]);
    });

    it('updates tray icon and menu on onStatusChanged while respecting window visibility', () => {
      const h = setupHarness({ trayAvailable: true, initialVisible: true });

      h.controller.onStatusChanged(
        makeSnapshot({
          connected: true,
          status: 'connected',
          mode: 'globalprotect',
          portal: 'vpn.corp.test',
        }),
      );

      expect(h.stats().trayImages.at(-1)).toBe('views://assets/tray-connected.png');
      expect(h.stats().lastMenu?.some((item) => item.label === 'Connected · GP (vpn.corp.test)')).toBe(true);
      expect(h.stats().lastMenu?.some((item) => item.label === 'Hide Window')).toBe(true);
      expect(h.stats().lastMenu?.some((item) => item.label === 'Disconnect')).toBe(true);
    });

    it('ignores hideWindow when trayAvailable is false and ignores handleWindowClosed while quitting', async () => {
      const h = setupHarness({ trayAvailable: false, initialVisible: true });

      h.controller.hideWindow();
      expect(h.stats().hideCount).toBe(0);

      const quitPromise = h.controller.quit();
      await h.controller.handleWindowClosed();
      await Promise.resolve();
      expect(h.stats().shutdownCount).toBe(1);

      h.completeShutdown();
      await quitPromise;
      expect(h.stats().exitCodes).toEqual([0]);
    });
  });
});
