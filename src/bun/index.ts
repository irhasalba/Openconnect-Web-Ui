import Electrobun, { BrowserView, BrowserWindow, Tray, type MenuItemConfig } from 'electrobun/bun';
import type { GpConnectRPC } from '../shared/rpc';
import { openDatabase } from './db';
import { acquireSingleInstance } from './single-instance';
import {
  buildTrayState,
  checkTrayWatcherAvailable,
  DesktopLifecycleController,
  type TrayAction,
  type TrayAdapter,
  type TrayMenuItem,
  type WindowAdapter,
} from './tray-controller';
import { VpnService } from './vpn-service';

const TRAY_ACTIONS = new Set<TrayAction>(['show', 'hide', 'disconnect', 'quit']);

function toNativeMenuItems(items: TrayMenuItem[]): MenuItemConfig[] {
  return items.map((item): MenuItemConfig => {
    if (item.type === 'separator') {
      return { type: 'separator' };
    }
    return {
      type: 'normal',
      label: item.label ?? '',
      ...(item.action ? { action: item.action } : {}),
      ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
    };
  });
}

function createAppTray(
  initialSnapshot: ReturnType<VpnService['getStatusSnapshot']>,
): {
  tray: Tray | null;
  trayAdapter: TrayAdapter | null;
  trayAvailable: boolean;
} {
  if (!checkTrayWatcherAvailable()) {
    return { tray: null, trayAdapter: null, trayAvailable: false };
  }

  let createdTray: Tray | null = null;
  try {
    const initialRender = buildTrayState(initialSnapshot, true);
    const tray = new Tray({
      title: 'GP Connect',
      image: initialRender.iconPath,
      template: false,
      width: 32,
      height: 32,
    });
    createdTray = tray;

    // Electrobun's Tray constructor catches FFI errors internally and leaves id === 0.
    if (tray.id <= 0) {
      return { tray: null, trayAdapter: null, trayAvailable: false };
    }

    const trayAdapter: TrayAdapter = {
      setImage: (img) => tray.setImage(img),
      setMenu: (items) => tray.setMenu(toNativeMenuItems(items)),
      remove: () => tray.remove(),
    };

    // Linux Ayatana AppIndicator requires an initial setMenu() immediately after creation.
    trayAdapter.setMenu(initialRender.menu);

    return { tray, trayAdapter, trayAvailable: true };
  } catch {
    try {
      createdTray?.remove();
    } catch {
      // Ignore cleanup errors if tray creation or initial menu setup failed
    }
    return { tray: null, trayAdapter: null, trayAvailable: false };
  }
}

async function main(): Promise<void> {
  let controller: DesktopLifecycleController | null = null;

  const singleInstance = await acquireSingleInstance({
    onShow: () => controller?.showWindow(),
  });
  if (!singleInstance.isPrimary) {
    process.exit(0);
    return;
  }

  const appDb = openDatabase();
  const vpnService = new VpnService(appDb);
  vpnService.recoverActiveWgTunnel();

  const initialSnapshot = vpnService.getStatusSnapshot();
  const { tray, trayAdapter, trayAvailable } = createAppTray(initialSnapshot);

  let activeWindow: BrowserWindow<ReturnType<typeof createRpc>> | null = null;
  let activeWindowAdapter: WindowAdapter | null = null;
  let activeRpc: ReturnType<typeof createRpc> | null = null;
  let shutdownFinished = false;

  function sendToActiveWindow(send: (rpc: NonNullable<typeof activeRpc>) => unknown): void {
    if (!activeWindow || !activeRpc) return;
    try {
      void Promise.resolve(send(activeRpc)).catch(() => {});
    } catch {
      // Ignore disposed or broken RPC bridge errors
    }
  }

  function createRpc() {
    return BrowserView.defineRPC<GpConnectRPC>({
      handlers: {
        requests: {
          getInitialState: () => vpnService.getInitialState(),
          checkTools: async () => {
            const tools = await vpnService.checkTools();
            sendToActiveWindow((rpc) => rpc.send.toolsChanged(tools));
            return tools;
          },
          listPortals: () => vpnService.listPortals(),
          createPortal: (params) => vpnService.createPortal(params),
          updatePortal: (params) => vpnService.updatePortal(params),
          deletePortal: (params) => vpnService.deletePortal(params),
          listWgProfiles: () => vpnService.listWgProfiles(),
          importWgProfile: (params) => vpnService.importWgProfile(params),
          renameWgProfile: (params) => vpnService.renameWgProfile(params),
          deleteWgProfile: (params) => vpnService.deleteWgProfile(params),
          connectGlobalProtect: (params) => vpnService.connectGlobalProtect(params),
          respondPrompt: (params) => vpnService.respondPrompt(params),
          connectWireGuard: (params) => vpnService.connectWireGuard(params),
          disconnect: () => vpnService.disconnect(),
          clearLogs: () => vpnService.clearLogs(),
          setPref: (params) => vpnService.setPref(params),
          quitApp: () => {
            setTimeout(() => {
              void controller?.quit();
            }, 0);
            return { success: true };
          },
        },
        messages: {},
      },
    });
  }

  function createAppWindow(): WindowAdapter {
    const rpc = createRpc();
    const win = new BrowserWindow({
      title: 'GP Connect',
      url: 'views://mainview/index.html',
      frame: { width: 460, height: 660, x: 120, y: 120 },
      rpc,
    });

    const adapter: WindowAdapter = {
      show: () => win.show(),
      hide: () => win.hide(),
      focus: () => win.activate(),
      close: () => win.close(),
      isVisible: () => win.isVisible(),
    };

    activeWindow = win;
    activeWindowAdapter = adapter;
    activeRpc = rpc;

    win.on('will-close', (event) => {
      if (trayAvailable && !controller?.quitting) {
        (event as { response?: { allow: boolean } }).response = { allow: false };
        controller?.hideWindow();
      }
    });

    win.on('close', () => {
      if (activeWindow === win) {
        activeWindow = null;
        activeWindowAdapter = null;
        activeRpc = null;
      }
      void controller?.handleWindowClosed();
    });

    return adapter;
  }

  let unsubscribeState: () => void = () => {};

  controller = new DesktopLifecycleController({
    trayAvailable,
    createWindow: createAppWindow,
    getWindow: () => activeWindowAdapter,
    tray: trayAdapter,
    onDisconnect: () => vpnService.disconnect(),
    onShutdown: async () => {
      unsubscribeState();
      try {
        await vpnService.shutdown();
      } finally {
        try {
          await singleInstance.close();
        } finally {
          try {
            appDb.close();
          } catch {
            // Ignore database close errors on exit
          }
        }
      }
    },
    onExit: (code) => {
      shutdownFinished = true;
      process.exit(code);
    },
  });

  tray?.on('tray-clicked', (event) => {
    const action = (event as { data?: { action?: string } })?.data?.action;
    if (action && TRAY_ACTIONS.has(action as TrayAction)) {
      void controller?.handleTrayAction(action as TrayAction);
    }
  });

  unsubscribeState = vpnService.onStateChange((snapshot) => {
    controller?.onStatusChanged(snapshot);
    sendToActiveWindow((rpc) => rpc.send.statusChanged(snapshot));
  });

  controller.onStatusChanged(initialSnapshot);

  // Veto Electrobun's built-in quit sequence (SIGINT/SIGTERM/OS quit) until
  // DesktopLifecycleController.quit() finishes shutting down active VPN tunnels.
  Electrobun.events.on('before-quit', (event: unknown) => {
    if (controller && (!controller.quitting || !shutdownFinished)) {
      (event as { response?: { allow: boolean } }).response = { allow: false };
      void controller.quit();
    }
  });

  process.on('SIGINT', () => {
    void controller?.quit();
  });
  process.on('SIGTERM', () => {
    void controller?.quit();
  });

  controller.showWindow();
}

void main().catch((err) => {
  console.error('Failed to start GP Connect:', err);
  process.exit(1);
});
