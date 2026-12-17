import { describe, it, expect, afterEach } from 'bun:test';
import { openDatabase, type AppDatabase } from './src/bun/db';
import {
  VpnService,
  type GpBackend,
  type GpProcessHandle,
  type WgBackend,
} from './src/bun/vpn-service';
import type { VpnStatusSnapshot } from './src/shared/rpc';

const VALID_WG_CONF = `[Interface]
PrivateKey = cGFzc3dvcmQta2V5LTAxMjM0NTY3ODkwMTIzNDU2Nzg=
PresharedKey = cHJlLXNoYXJlZC1rZXktOTg3NjU0MzIxMDk4NzY1NDMyMQ==
Address = 10.8.0.2/24
DNS = 1.1.1.1

[Peer]
PublicKey = cHVibGljLWtleS0wMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=
Endpoint = vpn.example.com:51820
AllowedIPs = 0.0.0.0/0
`;

const SECRET_PRIV_KEY = 'cGFzc3dvcmQta2V5LTAxMjM0NTY3ODkwMTIzNDU2Nzg=';
const SECRET_PSK = 'cHJlLXNoYXJlZC1rZXktOTg3NjU0MzIxMDk4NzY1NDMyMQ==';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1000,
  stepMs = 10,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
        return;
      }
      setTimeout(check, stepMs);
    };
    check();
  });
}

function createFakeGpBackend(overrides?: Partial<GpBackend>): {
  backend: GpBackend;
  emittedOnData: Array<(chunk: string) => void>;
  spawnedEnvs: Array<Record<string, string | undefined>>;
  spawnedPortals: string[];
  writtenInputs: string[];
  disconnectCalls: number;
  killCalls: Array<number | undefined>;
  exits: Array<ReturnType<typeof createDeferred<number>>>;
  getDisconnectCalls: () => number;
} {
  const emittedOnData: Array<(chunk: string) => void> = [];
  const spawnedEnvs: Array<Record<string, string | undefined>> = [];
  const spawnedPortals: string[] = [];
  const writtenInputs: string[] = [];
  const killCalls: Array<number | undefined> = [];
  const exits: Array<ReturnType<typeof createDeferred<number>>> = [];
  let disconnectCalls = 0;

  const backend: GpBackend = {
    whichGpclient: () => true,
    whichOpenconnect: () => true,
    sudoWorks: async () => true,
    spawnConnect: (portal, env, onData) => {
      spawnedPortals.push(portal);
      spawnedEnvs.push(env);
      emittedOnData.push(onData);
      const exitDef = createDeferred<number>();
      exits.push(exitDef);
      const handle: GpProcessHandle = {
        pid: 40000 + exits.length,
        exited: exitDef.promise,
        write: (input: string) => {
          writtenInputs.push(input);
        },
        kill: (signal?: number) => {
          killCalls.push(signal);
          exitDef.resolve(0);
        },
      };
      return handle;
    },
    runDisconnect: () => {
      disconnectCalls += 1;
    },
    ...overrides,
  };

  return {
    backend,
    emittedOnData,
    spawnedEnvs,
    spawnedPortals,
    writtenInputs,
    disconnectCalls,
    killCalls,
    exits,
    getDisconnectCalls: () => disconnectCalls,
  };
}

function createFakeWgBackend(overrides?: Partial<WgBackend>): WgBackend {
  return {
    checkTools: () => ({ installed: true, wg: true, wg_quick: true, sudo_ok: true }),
    runWgQuick: async () => ({ ok: true, exitCode: 0 }),
    getStats: () => ({
      active: true,
      stats: {
        endpoint: 'vpn.example.com:51820',
        latestHandshake: 1700000100,
        rxBytes: 2048,
        txBytes: 1024,
      },
    }),
    listInterfaces: () => [],
    ...overrides,
  };
}

describe('VpnService', () => {
  const activeResources: Array<{ svc: VpnService; db: AppDatabase }> = [];

  function setupService(options?: {
    wgBackend?: Partial<WgBackend>;
    gpBackend?: Partial<GpBackend>;
    statsIntervalMs?: number;
  }) {
    const db = openDatabase({ dbPath: ':memory:' });
    const svc = new VpnService(db, {
      wgBackend: createFakeWgBackend(options?.wgBackend),
      gpBackend: createFakeGpBackend(options?.gpBackend).backend,
      statsIntervalMs: options?.statsIntervalMs ?? 30,
    });
    activeResources.push({ svc, db });
    return { db, svc };
  }

  afterEach(async () => {
    while (activeResources.length > 0) {
      const item = activeResources.pop()!;
      await item.svc.shutdown();
      item.db.close();
    }
  });

  describe('1. Portal CRUD', () => {
    it('lists empty portals, creates with URL normalization, defaults name, rejects blank/duplicate, updates, and deletes', () => {
      const { svc } = setupService();

      expect(svc.listPortals()).toEqual({ success: true, portals: [] });

      const blank = svc.createPortal({ name: 'Blank', url: '   ' });
      expect(blank).toEqual({ success: false, message: 'Portal URL is required', code: 400 });

      const created = svc.createPortal({ name: 'Corporate VPN', url: 'https://vpn.example.com/' });
      expect(created.success).toBe(true);
      if (!created.success) throw new Error('expected success');
      expect(created.portal.url).toBe('vpn.example.com');
      expect(created.portal.name).toBe('Corporate VPN');

      const dup = svc.createPortal({ name: 'Second', url: 'http://vpn.example.com/' });
      expect(dup.success).toBe(false);
      if (!dup.success) expect(dup.code).toBe(409);

      const unnamed = svc.createPortal({ url: 'https://noname.example.com/' });
      expect(unnamed.success).toBe(true);
      if (!unnamed.success) throw new Error('expected success');
      expect(unnamed.portal.name).toBe('noname.example.com');
      expect(unnamed.portal.url).toBe('noname.example.com');

      const list = svc.listPortals();
      expect(list.success).toBe(true);
      if (list.success) {
        expect(list.portals.length).toBe(2);
      }

      const updated = svc.updatePortal({
        id: created.portal.id,
        name: 'Updated Corp',
        url: 'https://corp2.example.com/',
      });
      expect(updated.success).toBe(true);
      if (updated.success) {
        expect(updated.portal.name).toBe('Updated Corp');
        expect(updated.portal.url).toBe('corp2.example.com');
      }

      const updateDup = svc.updatePortal({
        id: created.portal.id,
        name: 'Dup',
        url: 'noname.example.com',
      });
      expect(updateDup.success).toBe(false);
      if (!updateDup.success) expect(updateDup.code).toBe(409);

      const updateMissing = svc.updatePortal({
        id: 999999,
        name: 'Nope',
        url: 'missing.example.com',
      });
      expect(updateMissing.success).toBe(false);
      if (!updateMissing.success) expect(updateMissing.code).toBe(404);

      const delOk = svc.deletePortal({ id: created.portal.id });
      expect(delOk).toEqual({ success: true });

      const delMissing = svc.deletePortal({ id: created.portal.id });
      expect(delMissing.success).toBe(false);
      if (!delMissing.success) expect(delMissing.code).toBe(404);

      const updateBlank = svc.updatePortal({
        id: unnamed.portal.id,
        name: 'Blank',
        url: '   ',
      });
      expect(updateBlank).toEqual({ success: false, message: 'Portal URL is required', code: 400 });

      const updateDefaultName = svc.updatePortal({
        id: unnamed.portal.id,
        url: 'https://renamed.example.com/',
      });
      expect(updateDefaultName.success).toBe(true);
      if (updateDefaultName.success) {
        expect(updateDefaultName.portal.name).toBe('renamed.example.com');
        expect(updateDefaultName.portal.url).toBe('renamed.example.com');
      }
    });
  });

  describe('2. WireGuard Profile CRUD & Secret Isolation', () => {
    it('imports without leaking config_content/PrivateKey/PresharedKey, rejects duplicates/invalid, renames keeping interface_name, and blocks active delete', async () => {
      const { svc } = setupService();

      const emittedSnapshots: VpnStatusSnapshot[] = [];
      svc.onStateChange((snap) => emittedSnapshots.push(snap));

      expect(svc.listWgProfiles()).toEqual({ success: true, profiles: [] });

      const imported = svc.importWgProfile({
        config: VALID_WG_CONF,
        filename: 'office-vpn.conf',
      });
      expect(imported.success).toBe(true);
      if (!imported.success) throw new Error('expected import success');

      const profile = imported.profile;
      expect(profile.name).toBe('office-vpn');
      expect(profile.interface_name).toMatch(/^wg-[0-9a-f]{8}$/);
      expect(profile.address).toBe('10.8.0.2/24');
      expect(profile.endpoint).toBe('vpn.example.com:51820');
      expect(profile.dns).toBe('1.1.1.1');
      expect((profile as any).config_content).toBeUndefined();

      // Check secret isolation across import, list, initial state, status snapshot, and connected state
      await svc.connectWireGuard({ id: profile.id });

      const initialState = await svc.getInitialState();
      const listed = svc.listWgProfiles();
      const snapshot = svc.getStatusSnapshot();

      for (const payload of [imported, listed, initialState, snapshot, ...emittedSnapshots]) {
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain('config_content');
        expect(serialized).not.toContain(SECRET_PRIV_KEY);
        expect(serialized).not.toContain(SECRET_PSK);
        expect(serialized).not.toContain('PrivateKey');
        expect(serialized).not.toContain('PresharedKey');
      }

      // Blocking active delete
      const delActive = svc.deleteWgProfile({ id: profile.id });
      expect(delActive.success).toBe(false);
      if (!delActive.success) expect(delActive.code).toBe(409);

      // Disconnect so we can test rename/delete cleanly too
      await svc.disconnect();

      // Reject case/whitespace duplicate
      const dup = svc.importWgProfile({ name: '  OFFICE-VPN ', config: VALID_WG_CONF });
      expect(dup.success).toBe(false);
      if (!dup.success) expect(dup.code).toBe(409);

      // Reject invalid config
      const invalid = svc.importWgProfile({
        name: 'Bad',
        config: '[Interface]\nAddress = 10.0.0.1/24',
      });
      expect(invalid.success).toBe(false);
      if (!invalid.success) expect(invalid.code).toBe(400);

      // Rename keeping interface_name
      const second = svc.importWgProfile({ name: 'Home WG', config: VALID_WG_CONF });
      expect(second.success).toBe(true);

      const renamed = svc.renameWgProfile({ id: profile.id, name: 'Work WG' });
      expect(renamed.success).toBe(true);
      if (renamed.success) {
        expect(renamed.profile.name).toBe('Work WG');
        expect(renamed.profile.interface_name).toBe(profile.interface_name);
        expect((renamed.profile as any).config_content).toBeUndefined();
      }

      const renameDup = svc.renameWgProfile({ id: profile.id, name: 'home wg' });
      expect(renameDup.success).toBe(false);
      if (!renameDup.success) expect(renameDup.code).toBe(409);

      const renameMissing = svc.renameWgProfile({ id: 999999, name: 'Ghost' });
      expect(renameMissing.success).toBe(false);
      if (!renameMissing.success) expect(renameMissing.code).toBe(404);

      const renameBlank = svc.renameWgProfile({ id: profile.id, name: '   ' });
      expect(renameBlank.success).toBe(false);
      if (!renameBlank.success) expect(renameBlank.code).toBe(400);

      // Renaming an active profile updates status snapshot & emits state
      await svc.connectWireGuard({ id: profile.id });
      const activeRename = svc.renameWgProfile({ id: profile.id, name: 'Active Work WG' });
      expect(activeRename.success).toBe(true);
      expect(svc.getStatusSnapshot().wgProfile?.name).toBe('Active Work WG');
      await svc.disconnect();

      const delOk = svc.deleteWgProfile({ id: profile.id });
      expect(delOk).toEqual({ success: true });

      const delMissing = svc.deleteWgProfile({ id: profile.id });
      expect(delMissing.success).toBe(false);
      if (!delMissing.success) expect(delMissing.code).toBe(404);
    });
  });

  describe('3. Dual Tool Readiness & Initial State / Prefs', () => {
    it('returns both globalprotect and wireguard tool statuses and manages prefs/logs', async () => {
      const { svc } = setupService({
        wgBackend: {
          checkTools: () => ({ installed: true, wg: true, wg_quick: true, sudo_ok: true }),
        },
        gpBackend: {
          whichGpclient: () => true,
          whichOpenconnect: () => false,
          sudoWorks: async () => true,
        },
      });

      const tools = await svc.checkTools();
      expect(tools).toEqual({
        installed: false,
        gpclient: true,
        openconnect: false,
        sudo_ok: true,
        globalprotect: {
          installed: false,
          gpclient: true,
          openconnect: false,
          sudo_ok: true,
        },
        wireguard: {
          installed: true,
          wg: true,
          wg_quick: true,
          sudo_ok: true,
        },
      });

      const prefRes = svc.setPref({ key: 'ui_mode', value: 'wireguard' });
      expect(prefRes.success).toBe(true);
      if (prefRes.success) {
        expect(prefRes.prefs.ui_mode).toBe('wireguard');
      }

      const initial = await svc.getInitialState();
      expect(initial.tools).toEqual(tools);
      expect(initial.prefs.ui_mode).toBe('wireguard');
      expect(initial.dbPath).toBe(':memory:');

      expect(svc.clearLogs()).toEqual({ success: true });
      expect(svc.getStatusSnapshot().log).toEqual([]);
    });
  });

  describe('4. WireGuard Connect, Live Stats Ticker, Auto-Switch, Self-Heal & Recovery', () => {
    it('connects, pushes live stats via onStateChange ticker, auto-switches, and disconnects cleanly', async () => {
      const wgCalls: Array<{ action: string; iface: string }> = [];
      let tickRx = 1000;
      const { svc } = setupService({
        statsIntervalMs: 30,
        wgBackend: {
          runWgQuick: async (action, iface) => {
            wgCalls.push({ action, iface });
            return { ok: true, exitCode: 0 };
          },
          getStats: () => {
            tickRx += 500;
            return {
              active: true,
              stats: {
                endpoint: 'vpn.example.com:51820',
                latestHandshake: 1700000100,
                rxBytes: tickRx,
                txBytes: 512,
              },
            };
          },
        },
      });

      const resA = svc.importWgProfile({ name: 'WG Alpha', config: VALID_WG_CONF });
      const resB = svc.importWgProfile({ name: 'WG Beta', config: VALID_WG_CONF });
      if (!resA.success || !resB.success) throw new Error('import failed');
      const profileA = resA.profile;
      const profileB = resB.profile;

      const snapshots: VpnStatusSnapshot[] = [];
      svc.onStateChange((snap) => snapshots.push(snap));

      const connA = await svc.connectWireGuard({ id: profileA.id });
      expect(connA).toEqual({ success: true, profile: profileA });

      await waitForCondition(() => snapshots.some((s) => s.wgStats !== null && s.wgStats.rxBytes >= 1500));
      const withStats = snapshots.find((s) => s.wgStats !== null)!;
      expect(withStats.connected).toBe(true);
      expect(withStats.mode).toBe('wireguard');
      expect(withStats.wgProfile?.id).toBe(profileA.id);
      expect(withStats.wgStats?.rxBytes).toBeGreaterThanOrEqual(1500);

      // Auto-switch A -> B
      const connB = await svc.connectWireGuard({ id: profileB.id });
      expect(connB).toEqual({ success: true, profile: profileB });
      expect(wgCalls).toEqual([
        { action: 'up', iface: profileA.interface_name },
        { action: 'down', iface: profileA.interface_name },
        { action: 'up', iface: profileB.interface_name },
      ]);
      expect(svc.getStatusSnapshot().wgProfile?.id).toBe(profileB.id);

      const disc = await svc.disconnect();
      expect(disc).toEqual({ success: true });
      expect(wgCalls[wgCalls.length - 1]).toEqual({ action: 'down', iface: profileB.interface_name });
      const off = svc.getStatusSnapshot();
      expect(off.connected).toBe(false);
      expect(off.status).toBe('disconnected');
      expect(off.mode).toBeNull();
      expect(off.wgProfile).toBeNull();
      expect(off.wgStats).toBeNull();
    });

    it('self-heals and stops ticker when WireGuard interface drops externally', async () => {
      let ifaceActive = true;
      let statsCalls = 0;

      const { svc } = setupService({
        statsIntervalMs: 30,
        wgBackend: {
          getStats: () => {
            statsCalls += 1;
            return ifaceActive
              ? {
                  active: true,
                  stats: {
                    endpoint: 'vpn.example.com:51820',
                    latestHandshake: 1700000100,
                    rxBytes: 100,
                    txBytes: 50,
                  },
                }
              : { active: false, stats: null };
          },
        },
      });

      const prof = svc.importWgProfile({ name: 'WG Drop', config: VALID_WG_CONF });
      if (!prof.success) throw new Error('import failed');

      const snapshots: VpnStatusSnapshot[] = [];
      svc.onStateChange((s) => snapshots.push(s));

      await svc.connectWireGuard({ id: prof.profile.id });
      await waitForCondition(() => statsCalls >= 1);

      ifaceActive = false;
      await waitForCondition(() => svc.getStatusSnapshot().status === 'disconnected');

      const afterDrop = svc.getStatusSnapshot();
      expect(afterDrop.connected).toBe(false);
      expect(afterDrop.mode).toBeNull();
      expect(afterDrop.wgProfile).toBeNull();
      expect(afterDrop.wgStats).toBeNull();
      expect(afterDrop.log.some((l) => l.level === 'warning')).toBe(true);
      expect(snapshots[snapshots.length - 1].status).toBe('disconnected');

      const callsAtDrop = statsCalls;
      await new Promise((r) => setTimeout(r, 90));
      expect(statsCalls).toBe(callsAtDrop);
    });

    it('recovers an already-active WireGuard tunnel on startup, starts ticker, and emits state', async () => {
      let statsCalls = 0;
      let recoveredIface = '';
      const { svc } = setupService({
        statsIntervalMs: 30,
        wgBackend: {
          listInterfaces: () => [recoveredIface],
          getStats: () => {
            statsCalls += 1;
            return {
              active: true,
              stats: {
                endpoint: 'vpn.example.com:51820',
                latestHandshake: 1700000200,
                rxBytes: 500,
                txBytes: 300,
              },
            };
          },
        },
      });

      const prof = svc.importWgProfile({ name: 'WG Recover', config: VALID_WG_CONF });
      if (!prof.success) throw new Error('import failed');
      recoveredIface = prof.profile.interface_name;

      const snapshots: VpnStatusSnapshot[] = [];
      svc.onStateChange((s) => snapshots.push(s));

      svc.recoverActiveWgTunnel();

      expect(snapshots.length).toBeGreaterThanOrEqual(1);
      expect(snapshots[0].connected).toBe(true);
      expect(snapshots[0].status).toBe('connected');
      expect(snapshots[0].mode).toBe('wireguard');
      expect(snapshots[0].wgProfile?.id).toBe(prof.profile.id);

      await waitForCondition(() => statsCalls >= 1 && snapshots.some((s) => s.wgStats !== null));
      expect(svc.getStatusSnapshot().wgStats?.rxBytes).toBe(500);
    });

    it('rejects WireGuard connect when passwordless sudo is missing and clears disconnect when interface already gone', async () => {
      const { svc: noSudoSvc } = setupService({
        wgBackend: {
          checkTools: () => ({ installed: true, wg: true, wg_quick: true, sudo_ok: false }),
        },
      });

      const p1 = noSudoSvc.importWgProfile({ name: 'NoSudo', config: VALID_WG_CONF });
      if (!p1.success) throw new Error('import failed');

      const resNoSudo = await noSudoSvc.connectWireGuard({ id: p1.profile.id });
      expect(resNoSudo.success).toBe(false);
      if (!resNoSudo.success) expect(resNoSudo.message).toMatch(/sudo/i);
      expect(noSudoSvc.getStatusSnapshot().status).toBe('disconnected');

      const { svc: goneSvc } = setupService({
        wgBackend: {
          runWgQuick: async (action, iface) => {
            if (action === 'up') return { ok: true, exitCode: 0 };
            return {
              ok: false,
              exitCode: 1,
              error: `wg-quick: \`${iface}' is not a WireGuard interface`,
            };
          },
          getStats: () => ({ active: false, stats: null }),
        },
      });

      const p2 = goneSvc.importWgProfile({ name: 'AlreadyGone', config: VALID_WG_CONF });
      if (!p2.success) throw new Error('import failed');

      await goneSvc.connectWireGuard({ id: p2.profile.id });
      const disc = await goneSvc.disconnect();
      expect(disc).toEqual({ success: true });
      const snap = goneSvc.getStatusSnapshot();
      expect(snap.connected).toBe(false);
      expect(snap.status).toBe('disconnected');
      expect(snap.log.some((l) => l.level === 'warning')).toBe(true);
    });

    it('keeps WireGuard stats ticker alive if disconnect() or switch fails while interface remains active', async () => {
      let allowDown = false;
      let tickCount = 0;
      let rxBytes = 100;

      const { svc } = setupService({
        statsIntervalMs: 25,
        wgBackend: {
          runWgQuick: async (action) => {
            if (action === 'up') return { ok: true, exitCode: 0 };
            if (!allowDown) {
              return { ok: false, exitCode: 1, error: 'Device or resource busy' };
            }
            return { ok: true, exitCode: 0 };
          },
          getStats: () => {
            tickCount += 1;
            rxBytes += 250;
            return {
              active: true,
              stats: {
                endpoint: 'vpn.example.com:51820',
                latestHandshake: 1700000100,
                rxBytes,
                txBytes: 50,
              },
            };
          },
        },
      });

      const profA = svc.importWgProfile({ name: 'WG Sticky A', config: VALID_WG_CONF });
      const profB = svc.importWgProfile({ name: 'WG Sticky B', config: VALID_WG_CONF });
      if (!profA.success || !profB.success) throw new Error('import failed');

      await svc.connectWireGuard({ id: profA.profile.id });
      await waitForCondition(() => tickCount >= 1);

      const snapshots: VpnStatusSnapshot[] = [];
      svc.onStateChange((s) => snapshots.push(s));

      // Failing disconnect() while interface is still active must preserve ticker
      const discFail = await svc.disconnect();
      expect(discFail).toEqual({
        success: false,
        message: 'Device or resource busy',
        code: 500,
      });
      expect(svc.getStatusSnapshot().connected).toBe(true);
      expect(svc.getStatusSnapshot().mode).toBe('wireguard');

      const countAfterDiscFail = tickCount;
      const rxAfterDiscFail = svc.getStatusSnapshot().wgStats?.rxBytes ?? 0;
      await waitForCondition(
        () =>
          tickCount > countAfterDiscFail &&
          (svc.getStatusSnapshot().wgStats?.rxBytes ?? 0) > rxAfterDiscFail &&
          snapshots.some((s) => (s.wgStats?.rxBytes ?? 0) > rxAfterDiscFail),
      );

      // Failing disconnectBeforeSwitch() when switching WG -> WG2 must also preserve ticker
      const switchFail = await svc.connectWireGuard({ id: profB.profile.id });
      expect(switchFail.success).toBe(false);
      expect(svc.getStatusSnapshot().connected).toBe(true);
      expect(svc.getStatusSnapshot().wgProfile?.id).toBe(profA.profile.id);

      const countAfterSwitchFail = tickCount;
      const rxAfterSwitchFail = svc.getStatusSnapshot().wgStats?.rxBytes ?? 0;
      await waitForCondition(
        () =>
          tickCount > countAfterSwitchFail &&
          (svc.getStatusSnapshot().wgStats?.rxBytes ?? 0) > rxAfterSwitchFail,
      );

      allowDown = true;
    });
  });

  describe('5. GlobalProtect PTY Flow, Env Preservation, Stale Guard & Cross-Mode Switch', () => {
    it('preserves GUI env vars, handles prompts, detects Connected, enforces stale PTY guard, and disconnects WG first', async () => {
      const prevEnv = {
        DISPLAY: process.env.DISPLAY,
        WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      };

      process.env.DISPLAY = ':1';
      process.env.WAYLAND_DISPLAY = 'wayland-1';
      process.env.XDG_RUNTIME_DIR = '/run/user/1000';
      process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/run/user/1000/bus';

      try {
        const fakeGp = createFakeGpBackend();
        const wgCalls: Array<{ action: string; iface: string }> = [];
        let wgStatsCalls = 0;

        const { svc } = setupService({
          statsIntervalMs: 30,
          wgBackend: {
            runWgQuick: async (action, iface) => {
              wgCalls.push({ action, iface });
              return { ok: true, exitCode: 0 };
            },
            getStats: () => {
              wgStatsCalls += 1;
              return {
                active: true,
                stats: {
                  endpoint: 'vpn.example.com:51820',
                  latestHandshake: 1700000100,
                  rxBytes: 123,
                  txBytes: 45,
                },
              };
            },
          },
          gpBackend: fakeGp.backend,
        });

        const prof = svc.importWgProfile({ name: 'WG First', config: VALID_WG_CONF });
        if (!prof.success) throw new Error('import failed');

        await svc.connectWireGuard({ id: prof.profile.id });
        expect(svc.getStatusSnapshot().mode).toBe('wireguard');

        const snapshots: VpnStatusSnapshot[] = [];
        svc.onStateChange((s) => snapshots.push(s));

        // Switch from active WG -> GP
        const gpRes = await svc.connectGlobalProtect({ portal: 'https://gp.corp.test/' });
        expect(gpRes).toEqual({
          success: true,
          message: 'Connecting... a browser window will open if your portal uses SSO/SAML',
          portal: 'gp.corp.test',
        });

        // WG must have been disconnected before GP spawned and ticker stopped
        expect(wgCalls).toEqual([
          { action: 'up', iface: prof.profile.interface_name },
          { action: 'down', iface: prof.profile.interface_name },
        ]);
        const wgCallsAfterSwitch = wgStatsCalls;
        await new Promise((r) => setTimeout(r, 70));
        expect(wgStatsCalls).toBe(wgCallsAfterSwitch);

        // GUI env vars preserved in spawnConnect
        expect(fakeGp.spawnedPortals).toEqual(['gp.corp.test']);
        expect(fakeGp.spawnedEnvs[0].DISPLAY).toBe(':1');
        expect(fakeGp.spawnedEnvs[0].WAYLAND_DISPLAY).toBe('wayland-1');
        expect(fakeGp.spawnedEnvs[0].XDG_RUNTIME_DIR).toBe('/run/user/1000');
        expect(fakeGp.spawnedEnvs[0].DBUS_SESSION_BUS_ADDRESS).toBe(
          'unix:path=/run/user/1000/bus',
        );

        const onDataFirst = fakeGp.emittedOnData[0];
        expect(svc.respondPrompt({ value: 'none' }).success).toBe(false);

        // Interactive username prompt
        onDataFirst('Username:');
        expect(svc.getStatusSnapshot().prompt).toEqual({ text: 'Username:', type: 'text' });
        expect(svc.respondPrompt({ value: 'alice' })).toEqual({ success: true });
        expect(fakeGp.writtenInputs).toEqual(['alice\n']);
        expect(svc.getStatusSnapshot().prompt).toBeNull();

        // Interactive password prompt
        onDataFirst('Password:');
        expect(svc.getStatusSnapshot().prompt).toEqual({ text: 'Password:', type: 'password' });
        expect(svc.respondPrompt({ value: 's3cr3t' })).toEqual({ success: true });
        expect(fakeGp.writtenInputs).toEqual(['alice\n', 's3cr3t\n']);
        expect(svc.getStatusSnapshot().prompt).toBeNull();

        // Connected line
        onDataFirst('Connected to gateway us-west\n');
        const connectedSnap = svc.getStatusSnapshot();
        expect(connectedSnap.connected).toBe(true);
        expect(connectedSnap.status).toBe('connected');
        expect(connectedSnap.mode).toBe('globalprotect');
        expect(connectedSnap.portal).toBe('gp.corp.test');
        expect(snapshots.some((s) => s.connected && s.mode === 'globalprotect')).toBe(true);

        // Disconnect GP, then verify stale PTY data from old proc is ignored
        await svc.disconnect();
        expect(svc.getStatusSnapshot().status).toBe('disconnected');
        const logCountAfterDisc = svc.getStatusSnapshot().log.length;

        onDataFirst('Connected again\n');
        onDataFirst('OTP:');
        expect(svc.getStatusSnapshot().status).toBe('disconnected');
        expect(svc.getStatusSnapshot().connected).toBe(false);
        expect(svc.getStatusSnapshot().prompt).toBeNull();
        expect(svc.getStatusSnapshot().log.length).toBe(logCountAfterDisc);

        // Blank portal URL and missing sudo rejection
        const blankGp = await svc.connectGlobalProtect({ portal: '   ' });
        expect(blankGp).toEqual({ success: false, message: 'Portal address is required', code: 400 });

        const { svc: noSudoGp } = setupService({
          gpBackend: { sudoWorks: async () => false },
        });
        const noSudoRes = await noSudoGp.connectGlobalProtect({ portal: 'vpn.example.com' });
        expect(noSudoRes.success).toBe(false);
        if (!noSudoRes.success) expect(noSudoRes.message).toMatch(/sudo/i);

        // Listener error isolation and unsubscribe
        let healthyListenerCalls = 0;
        const unsubBad = svc.onStateChange(() => {
          throw new Error('listener boom');
        });
        const unsubGood = svc.onStateChange(() => {
          healthyListenerCalls += 1;
        });
        await svc.connectGlobalProtect({ portal: 'second.corp.test' });
        const countBeforeUnsub = healthyListenerCalls;
        expect(countBeforeUnsub).toBeGreaterThan(0);
        unsubGood();
        unsubBad();
        svc.clearLogs();
        expect(healthyListenerCalls).toBe(countBeforeUnsub);
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  });

  describe('6. Concurrent Transition Lock', () => {
    it('rejects overlapping connectWireGuard, connectGlobalProtect, and disconnect with 409 while connecting', async () => {
      const slowUp = createDeferred<{ ok: boolean; exitCode: number }>();

      const { svc } = setupService({
        wgBackend: {
          runWgQuick: async () => slowUp.promise,
        },
      });

      const profA = svc.importWgProfile({ name: 'SlowA', config: VALID_WG_CONF });
      const profB = svc.importWgProfile({ name: 'SlowB', config: VALID_WG_CONF });
      if (!profA.success || !profB.success) throw new Error('import failed');

      const inFlight = svc.connectWireGuard({ id: profA.profile.id });
      await waitForCondition(() => svc.getStatusSnapshot().status === 'connecting');

      const r1 = await svc.connectWireGuard({ id: profB.profile.id });
      const r2 = await svc.connectGlobalProtect({ portal: 'vpn.example.com' });
      const r3 = await svc.disconnect();

      for (const r of [r1, r2, r3]) {
        expect(r).toEqual({
          success: false,
          code: 409,
          message: 'Connection change already in progress',
        });
      }

      slowUp.resolve({ ok: true, exitCode: 0 });
      const finished = await inFlight;
      expect(finished.success).toBe(true);
      expect(svc.getStatusSnapshot().status).toBe('connected');
    });
  });

  describe('7. Shutdown & Idempotency', () => {
    it('disconnects active WireGuard, clears stats ticker so no further getStats occur, and is idempotent', async () => {
      const downCalls: string[] = [];
      let statsCalls = 0;

      const { svc } = setupService({
        statsIntervalMs: 25,
        wgBackend: {
          runWgQuick: async (action, iface) => {
            if (action === 'down') downCalls.push(iface);
            return { ok: true, exitCode: 0 };
          },
          getStats: () => {
            statsCalls += 1;
            return {
              active: true,
              stats: {
                endpoint: 'vpn.example.com:51820',
                latestHandshake: 1700000100,
                rxBytes: 100,
                txBytes: 200,
              },
            };
          },
        },
      });

      const prof = svc.importWgProfile({ name: 'ShutdownWG', config: VALID_WG_CONF });
      if (!prof.success) throw new Error('import failed');

      await svc.connectWireGuard({ id: prof.profile.id });
      await waitForCondition(() => statsCalls >= 1);

      await Promise.all([svc.shutdown(), svc.shutdown()]);
      await svc.shutdown();

      expect(downCalls).toEqual([prof.profile.interface_name]);
      expect(svc.getStatusSnapshot().status).toBe('disconnected');

      const callsAtShutdown = statsCalls;
      await new Promise((r) => setTimeout(r, 80));
      expect(statsCalls).toBe(callsAtShutdown);
    });

    it('disconnects active GlobalProtect on shutdown and is idempotent when called twice', async () => {
      const fakeGp = createFakeGpBackend();
      const { svc } = setupService({
        gpBackend: fakeGp.backend,
      });

      await svc.connectGlobalProtect({ portal: 'vpn.example.com' });
      fakeGp.emittedOnData[0]('Connected\n');
      expect(svc.getStatusSnapshot().connected).toBe(true);

      await Promise.all([svc.shutdown(), svc.shutdown()]);
      await svc.shutdown();

      expect(fakeGp.getDisconnectCalls()).toBe(1);
      expect(fakeGp.killCalls.length).toBe(1);
      expect(svc.getStatusSnapshot().status).toBe('disconnected');
      expect(svc.getStatusSnapshot().connected).toBe(false);
    });

    it('waits for an in-flight transition during shutdown before disconnecting and handles GP unexpected exits', async () => {
      const slowUp = createDeferred<{ ok: boolean; exitCode: number }>();
      const actions: string[] = [];
      let statsCalls = 0;

      const { svc } = setupService({
        statsIntervalMs: 25,
        wgBackend: {
          runWgQuick: async (action) => {
            actions.push(action);
            if (action === 'up') return slowUp.promise;
            return { ok: true, exitCode: 0 };
          },
          getStats: () => {
            statsCalls += 1;
            return { active: true, stats: null };
          },
        },
      });

      const prof = svc.importWgProfile({ name: 'InFlightShutdown', config: VALID_WG_CONF });
      if (!prof.success) throw new Error('import failed');

      const connectPromise = svc.connectWireGuard({ id: prof.profile.id });
      await waitForCondition(() => svc.getStatusSnapshot().status === 'connecting');

      const shutdownPromise = svc.shutdown();
      slowUp.resolve({ ok: true, exitCode: 0 });

      await Promise.all([connectPromise, shutdownPromise]);
      expect(actions).toEqual(['up', 'down']);
      expect(svc.getStatusSnapshot().status).toBe('disconnected');

      await new Promise((r) => setTimeout(r, 60));
      expect(statsCalls).toBe(0);

      // Unexpected GP exit while connecting and while connected
      const fakeGp = createFakeGpBackend();
      const { svc: gpSvc } = setupService({ gpBackend: fakeGp.backend });
      await gpSvc.connectGlobalProtect({ portal: 'fail.example.com' });
      fakeGp.exits[0].resolve(1);
      await waitForCondition(() => gpSvc.getStatusSnapshot().status === 'disconnected');
      expect(gpSvc.getStatusSnapshot().log.some((l) => l.level === 'error')).toBe(true);

      await gpSvc.connectGlobalProtect({ portal: 'drop.example.com' });
      fakeGp.emittedOnData[1]('Connected\n');
      expect(gpSvc.getStatusSnapshot().connected).toBe(true);
      fakeGp.exits[1].resolve(0);
      await waitForCondition(() => gpSvc.getStatusSnapshot().status === 'disconnected');
      expect(gpSvc.getStatusSnapshot().log.some((l) => l.level === 'warning')).toBe(true);
    });

    it('rejects connectGlobalProtect with 400 when gpclient or openconnect is missing and returns 500 if spawnConnect throws synchronously', async () => {
      let spawnCalled = 0;
      const { svc: noGpclient } = setupService({
        gpBackend: {
          whichGpclient: () => false,
          spawnConnect: () => {
            spawnCalled += 1;
            throw new Error('should not spawn');
          },
        },
      });
      const r1 = await noGpclient.connectGlobalProtect({ portal: 'vpn.example.com' });
      expect(r1.success).toBe(false);
      if (!r1.success) {
        expect(r1.code).toBe(400);
        expect(r1.message).toMatch(/gpclient/i);
      }
      expect(spawnCalled).toBe(0);
      expect(noGpclient.getStatusSnapshot().status).toBe('disconnected');

      const { svc: noOpenconnect } = setupService({
        gpBackend: {
          whichOpenconnect: () => false,
          spawnConnect: () => {
            spawnCalled += 1;
            throw new Error('should not spawn');
          },
        },
      });
      const r2 = await noOpenconnect.connectGlobalProtect({ portal: 'vpn.example.com' });
      expect(r2.success).toBe(false);
      if (!r2.success) {
        expect(r2.code).toBe(400);
        expect(r2.message).toMatch(/openconnect/i);
      }
      expect(spawnCalled).toBe(0);
      expect(noOpenconnect.getStatusSnapshot().status).toBe('disconnected');

      const { svc: throwSvc } = setupService({
        gpBackend: {
          spawnConnect: () => {
            throw new Error('ENOENT gpclient');
          },
        },
      });
      const r3 = await throwSvc.connectGlobalProtect({ portal: 'vpn.example.com' });
      expect(r3).toEqual({
        success: false,
        code: 500,
        message: 'Failed to launch gpclient: ENOENT gpclient',
      });
      const snap = throwSvc.getStatusSnapshot();
      expect(snap.status).toBe('disconnected');
      expect(snap.connected).toBe(false);
      expect(snap.mode).toBeNull();
      expect(snap.portal).toBeNull();
      expect(snap.log.some((l) => l.level === 'error' && l.message.includes('ENOENT gpclient'))).toBe(
        true,
      );
    });

    it('cancels pending switch without starting next tunnel if shutdown() runs during disconnectBeforeSwitch()', async () => {
      const slowDown = createDeferred<{ ok: boolean; exitCode: number }>();
      let downGateArmed = false;
      const wgCalls: Array<{ action: string; iface: string }> = [];
      let gpSpawnCalls = 0;

      const { svc: wgSwitchSvc } = setupService({
        statsIntervalMs: 25,
        wgBackend: {
          runWgQuick: async (action, iface) => {
            wgCalls.push({ action, iface });
            if (action === 'down' && downGateArmed) {
              return slowDown.promise;
            }
            return { ok: true, exitCode: 0 };
          },
        },
        gpBackend: {
          spawnConnect: () => {
            gpSpawnCalls += 1;
            throw new Error('GP must not spawn during shutdown');
          },
        },
      });

      const profA = wgSwitchSvc.importWgProfile({ name: 'Switch A', config: VALID_WG_CONF });
      const profB = wgSwitchSvc.importWgProfile({ name: 'Switch B', config: VALID_WG_CONF });
      if (!profA.success || !profB.success) throw new Error('import failed');

      await wgSwitchSvc.connectWireGuard({ id: profA.profile.id });
      downGateArmed = true;

      // Start WG -> WG switch, then invoke shutdown() while disconnectBeforeSwitch is awaiting 'down'
      const switchPromise = wgSwitchSvc.connectWireGuard({ id: profB.profile.id });
      await waitForCondition(() => wgCalls.some((c) => c.action === 'down'));

      const shutdownPromise = wgSwitchSvc.shutdown();
      slowDown.resolve({ ok: true, exitCode: 0 });

      const [switchRes] = await Promise.all([switchPromise, shutdownPromise]);
      expect(switchRes).toEqual({
        success: false,
        message: 'Application is shutting down',
        code: 409,
      });
      expect(wgCalls).toEqual([
        { action: 'up', iface: profA.profile.interface_name },
        { action: 'down', iface: profA.profile.interface_name },
      ]);
      expect(wgSwitchSvc.getStatusSnapshot().status).toBe('disconnected');

      // Also verify WG -> GP switch aborts cleanly without spawning GP when shutdown() interrupts disconnectBeforeSwitch()
      const slowGpDown = createDeferred<{ ok: boolean; exitCode: number }>();
      let gpDownArmed = false;
      const wgToGpCalls: Array<{ action: string; iface: string }> = [];
      const { svc: gpSwitchSvc } = setupService({
        statsIntervalMs: 25,
        wgBackend: {
          runWgQuick: async (action, iface) => {
            wgToGpCalls.push({ action, iface });
            if (action === 'down' && gpDownArmed) {
              return slowGpDown.promise;
            }
            return { ok: true, exitCode: 0 };
          },
        },
        gpBackend: {
          spawnConnect: () => {
            gpSpawnCalls += 1;
            throw new Error('GP must not spawn during shutdown');
          },
        },
      });

      const profGp = gpSwitchSvc.importWgProfile({ name: 'Before GP', config: VALID_WG_CONF });
      if (!profGp.success) throw new Error('import failed');
      await gpSwitchSvc.connectWireGuard({ id: profGp.profile.id });
      gpDownArmed = true;

      const gpSwitchPromise = gpSwitchSvc.connectGlobalProtect({ portal: 'vpn.example.com' });
      await waitForCondition(() => wgToGpCalls.some((c) => c.action === 'down'));

      const gpShutdownPromise = gpSwitchSvc.shutdown();
      slowGpDown.resolve({ ok: true, exitCode: 0 });

      const [gpSwitchRes] = await Promise.all([gpSwitchPromise, gpShutdownPromise]);
      expect(gpSwitchRes).toEqual({
        success: false,
        message: 'Application is shutting down',
        code: 409,
      });
      expect(gpSpawnCalls).toBe(0);
      expect(gpSwitchSvc.getStatusSnapshot().status).toBe('disconnected');
    });

    it('immediately tears down newly brought-up WireGuard tunnel and skips ticker when shutdown() occurs during runWgQuick("up")', async () => {
      const slowUp = createDeferred<{ ok: boolean; exitCode: number }>();
      const actions: Array<{ action: string; iface: string }> = [];
      let statsCalls = 0;

      const { svc } = setupService({
        statsIntervalMs: 20,
        wgBackend: {
          runWgQuick: async (action, iface) => {
            actions.push({ action, iface });
            if (action === 'up') return slowUp.promise;
            return { ok: true, exitCode: 0 };
          },
          getStats: () => {
            statsCalls += 1;
            return { active: true, stats: null };
          },
        },
      });

      const prof = svc.importWgProfile({ name: 'RaceUp', config: VALID_WG_CONF });
      if (!prof.success) throw new Error('import failed');

      const connectPromise = svc.connectWireGuard({ id: prof.profile.id });
      await waitForCondition(() => svc.getStatusSnapshot().status === 'connecting');

      const shutdownPromise = svc.shutdown();
      slowUp.resolve({ ok: true, exitCode: 0 });

      const [connectRes] = await Promise.all([connectPromise, shutdownPromise]);
      expect(connectRes).toEqual({
        success: false,
        message: 'Application is shutting down',
        code: 409,
      });
      expect(actions).toEqual([
        { action: 'up', iface: prof.profile.interface_name },
        { action: 'down', iface: prof.profile.interface_name },
      ]);
      expect(svc.getStatusSnapshot().status).toBe('disconnected');
      expect(svc.getStatusSnapshot().connected).toBe(false);

      await new Promise((r) => setTimeout(r, 60));
      expect(statsCalls).toBe(0);
    });
  });
});
