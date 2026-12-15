import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as fs from 'fs';
import * as path from 'path';

const TEST_DB = path.join(import.meta.dir, 'test_portals.db');
const TEST_URL = 'http://localhost:5001';

let testServer: any;
let serverMod: any;
let httpServer: any;

// Set test environment before importing
process.env.NODE_ENV = 'test';

const VALID_WG_CONF = `[Interface]
PrivateKey = cGFzc3dvcmQta2V5LTAxMjM0NTY3ODkwMTIzNDU2Nzg=
Address = 10.8.0.2/24
DNS = 1.1.1.1

[Peer]
PublicKey = cHVibGljLWtleS0wMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=
Endpoint = vpn.example.com:51820
AllowedIPs = 0.0.0.0/0
`;

beforeAll(async () => {
  // Clean up
  if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);

  // Import server
  serverMod = await import('./server.ts');
  testServer = serverMod.default;

  // Start server on port 5001 for testing
  httpServer = Bun.serve({
    port: 5001,
    fetch: testServer.fetch,
  });
});

afterAll(() => {
  if (httpServer) httpServer.stop();
  if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
});

describe('GP Connect Portal API (Bun)', () => {

  it('should list empty portals initially', async () => {
    const res = await fetch(`${TEST_URL}/api/portals`);
    const data = await res.json() as any;
    expect(data.success).toBe(true);
    expect(data.portals).toEqual([]);
  });

  it('should create and retrieve a portal', async () => {
    const createRes = await fetch(`${TEST_URL}/api/portals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Corporate VPN', url: 'https://vpn.example.com/' }),
    });
    const createData = await createRes.json() as any;
    
    expect(createData.success).toBe(true);
    expect(createData.portal.url).toBe('vpn.example.com');
    expect(createData.portal.name).toBe('Corporate VPN');

    const getRes = await fetch(`${TEST_URL}/api/portals`);
    const getData = await getRes.json() as any;
    expect(getData.success).toBe(true);
    expect(getData.portals.length).toBe(1);
    expect(getData.portals[0].url).toBe('vpn.example.com');
  });

  it('should reject blank URLs', async () => {
    const res = await fetch(`${TEST_URL}/api/portals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Blank', url: '   ' }),
    });
    const data = await res.json() as any;
    expect(data.success).toBe(false);
    expect(res.status).toBe(400);
  });

  it('should reject duplicate URLs', async () => {
    await fetch(`${TEST_URL}/api/portals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'First', url: 'dup.example.com' }),
    });

    const res = await fetch(`${TEST_URL}/api/portals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Second', url: 'https://dup.example.com/' }),
    });
    const data = await res.json() as any;
    expect(data.success).toBe(false);
    expect(res.status).toBe(409);
  });

  it('should use URL as name when name is empty', async () => {
    const res = await fetch(`${TEST_URL}/api/portals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'noname.example.com' }),
    });
    const data = await res.json() as any;
    expect(data.success).toBe(true);
    expect(data.portal.name).toBe('noname.example.com');
  });
});

describe('WireGuard Profiles API', () => {
  let createdId: number;
  let createdInterface: string;

  it('should list empty WireGuard profiles initially', async () => {
    const res = await fetch(`${TEST_URL}/api/wg/profiles`);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.success).toBe(true);
    expect(data.profiles).toEqual([]);
  });

  it('should import a WireGuard .conf without leaking config_content or PrivateKey', async () => {
    const res = await fetch(`${TEST_URL}/api/wg/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: VALID_WG_CONF, filename: 'office-vpn.conf' }),
    });
    expect(res.status).toBe(201);
    const data = await res.json() as any;
    expect(data.success).toBe(true);
    expect(data.profile.name).toBe('office-vpn');
    expect(data.profile.interface_name).toMatch(/^wg-[0-9a-f]{8}$/);
    expect(data.profile.address).toBe('10.8.0.2/24');
    expect(data.profile.endpoint).toBe('vpn.example.com:51820');
    expect(data.profile.config_content).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain('cGFzc3dvcmQta2V5LTAxMjM0NTY3ODkwMTIzNDU2Nzg=');

    createdId = data.profile.id;
    createdInterface = data.profile.interface_name;

    const listRes = await fetch(`${TEST_URL}/api/wg/profiles`);
    const listText = await listRes.text();
    expect(listText).not.toContain('config_content');
    expect(listText).not.toContain('cGFzc3dvcmQta2V5LTAxMjM0NTY3ODkwMTIzNDU2Nzg=');
    const listData = JSON.parse(listText);
    expect(listData.profiles.length).toBe(1);
  });

  it('should reject duplicate profile names differing only by case or whitespace', async () => {
    const res = await fetch(`${TEST_URL}/api/wg/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '  OFFICE-VPN ', config: VALID_WG_CONF }),
    });
    expect(res.status).toBe(409);
    const data = await res.json() as any;
    expect(data.success).toBe(false);
  });

  it('should reject invalid WireGuard config', async () => {
    const res = await fetch(`${TEST_URL}/api/wg/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', config: '[Interface]\nAddress = 10.0.0.1/24' }),
    });
    expect(res.status).toBe(400);
    const data = await res.json() as any;
    expect(data.success).toBe(false);
  });

  it('should rename a profile keeping interface_name intact and validate duplicates/blank/404', async () => {
    const secondRes = await fetch(`${TEST_URL}/api/wg/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Home WG', config: VALID_WG_CONF }),
    });
    expect(secondRes.status).toBe(201);

    const renameRes = await fetch(`${TEST_URL}/api/wg/profiles/${createdId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Work WG' }),
    });
    expect(renameRes.status).toBe(200);
    const renamed = await renameRes.json() as any;
    expect(renamed.success).toBe(true);
    expect(renamed.profile.name).toBe('Work WG');
    expect(renamed.profile.interface_name).toBe(createdInterface);
    expect(renamed.profile.config_content).toBeUndefined();

    const blankRes = await fetch(`${TEST_URL}/api/wg/profiles/${createdId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    });
    expect(blankRes.status).toBe(400);

    const dupRes = await fetch(`${TEST_URL}/api/wg/profiles/${createdId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'home wg' }),
    });
    expect(dupRes.status).toBe(409);

    const missingRes = await fetch(`${TEST_URL}/api/wg/profiles/999999`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nope' }),
    });
    expect(missingRes.status).toBe(404);
  });

  it('should delete an inactive profile and return 404 for unknown id', async () => {
    const delRes = await fetch(`${TEST_URL}/api/wg/profiles/${createdId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const delData = await delRes.json() as any;
    expect(delData.success).toBe(true);

    const missingRes = await fetch(`${TEST_URL}/api/wg/profiles/${createdId}`, { method: 'DELETE' });
    expect(missingRes.status).toBe(404);
  });
});

describe('Dual-Mode VPN State & WireGuard Control', () => {
  let profileA: any;
  let profileB: any;

  const createProfile = async (name: string) => {
    const res = await fetch(`${TEST_URL}/api/wg/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, config: VALID_WG_CONF }),
    });
    const data = await res.json() as any;
    return data.profile;
  };

  it('should expose dual tool readiness on /api/check_tools and /api/check_openconnect', async () => {
    serverMod.setWgBackendForTest({
      checkTools: () => ({ installed: true, wg: true, wg_quick: true, sudo_ok: true }),
    });

    const toolsRes = await fetch(`${TEST_URL}/api/check_tools`);
    expect(toolsRes.status).toBe(200);
    const toolsData = await toolsRes.json() as any;
    expect(toolsData.globalprotect).toBeDefined();
    expect(toolsData.wireguard).toEqual({ installed: true, wg: true, wg_quick: true, sudo_ok: true });

    const legacyRes = await fetch(`${TEST_URL}/api/check_openconnect`);
    expect(legacyRes.status).toBe(200);
    const legacyData = await legacyRes.json() as any;
    expect(typeof legacyData.installed).toBe('boolean');
    expect(typeof legacyData.sudo_ok).toBe('boolean');
    expect(legacyData.wireguard).toEqual({ installed: true, wg: true, wg_quick: true, sudo_ok: true });
  });

  it('should connect WireGuard profile, expose live stats, block active delete with 409, auto-switch, and disconnect', async () => {
    serverMod.resetVpnStateForTest();
    profileA = await createProfile('WG Alpha');
    profileB = await createProfile('WG Beta');

    const calls: Array<{ action: string; iface: string }> = [];
    serverMod.setWgBackendForTest({
      checkTools: () => ({ installed: true, wg: true, wg_quick: true, sudo_ok: true }),
      runWgQuick: async (action: 'up' | 'down', iface: string) => {
        calls.push({ action, iface });
        return { ok: true, exitCode: 0 };
      },
      getStats: () => ({
        active: true,
        stats: { endpoint: 'vpn.example.com:51820', latestHandshake: 1700000100, rxBytes: 2048, txBytes: 1024 },
      }),
    });

    // Connect profile A
    const connRes = await fetch(`${TEST_URL}/api/wg/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: profileA.id }),
    });
    expect(connRes.status).toBe(200);
    const connData = await connRes.json() as any;
    expect(connData.success).toBe(true);
    expect(connData.profile.id).toBe(profileA.id);

    // Status reflects connected WG + live stats
    const statusRes = await fetch(`${TEST_URL}/api/status`);
    const statusData = await statusRes.json() as any;
    expect(statusData.connected).toBe(true);
    expect(statusData.status).toBe('connected');
    expect(statusData.mode).toBe('wireguard');
    expect(statusData.wgProfile.id).toBe(profileA.id);
    expect(statusData.wgStats.rxBytes).toBe(2048);
    expect(statusData.wgStats.txBytes).toBe(1024);

    // Deleting active profile returns 409 and keeps profile
    const delActiveRes = await fetch(`${TEST_URL}/api/wg/profiles/${profileA.id}`, { method: 'DELETE' });
    expect(delActiveRes.status).toBe(409);

    // Connecting profile B auto-disconnects profile A first
    const switchRes = await fetch(`${TEST_URL}/api/wg/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: profileB.id }),
    });
    expect(switchRes.status).toBe(200);
    expect(calls).toEqual([
      { action: 'up', iface: profileA.interface_name },
      { action: 'down', iface: profileA.interface_name },
      { action: 'up', iface: profileB.interface_name },
    ]);

    const statusB = await (await fetch(`${TEST_URL}/api/status`)).json() as any;
    expect(statusB.wgProfile.id).toBe(profileB.id);

    // Disconnect tears down profile B
    const discRes = await fetch(`${TEST_URL}/api/disconnect`, { method: 'POST' });
    expect(discRes.status).toBe(200);
    expect(calls[calls.length - 1]).toEqual({ action: 'down', iface: profileB.interface_name });

    const statusOff = await (await fetch(`${TEST_URL}/api/status`)).json() as any;
    expect(statusOff.connected).toBe(false);
    expect(statusOff.status).toBe('disconnected');
    expect(statusOff.mode).toBeNull();
    expect(statusOff.wgProfile).toBeNull();
    expect(statusOff.wgStats).toBeNull();
  });

  it('should self-heal status when WireGuard interface goes down externally', async () => {
    serverMod.resetVpnStateForTest();
    let interfaceUp = true;
    serverMod.setWgBackendForTest({
      checkTools: () => ({ installed: true, wg: true, wg_quick: true, sudo_ok: true }),
      runWgQuick: async () => ({ ok: true, exitCode: 0 }),
      getStats: () =>
        interfaceUp
          ? { active: true, stats: { endpoint: 'vpn.example.com:51820', latestHandshake: 1700000100, rxBytes: 100, txBytes: 50 } }
          : { active: false, stats: null },
    });

    await fetch(`${TEST_URL}/api/wg/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: profileA.id }),
    });

    // Simulate external teardown before status poll
    interfaceUp = false;
    const statusData = await (await fetch(`${TEST_URL}/api/status`)).json() as any;
    expect(statusData.connected).toBe(false);
    expect(statusData.status).toBe('disconnected');
    expect(statusData.mode).toBeNull();
    expect(statusData.wgProfile).toBeNull();
    expect(statusData.wgStats).toBeNull();
    expect(statusData.log.some((l: any) => l.level === 'warning')).toBe(true);
  });

  it('should recover an already-active WireGuard tunnel on startup', async () => {
    serverMod.resetVpnStateForTest();
    serverMod.setWgBackendForTest({
      listInterfaces: () => [profileA.interface_name],
      getStats: () => ({
        active: true,
        stats: { endpoint: 'vpn.example.com:51820', latestHandshake: 1700000200, rxBytes: 500, txBytes: 300 },
      }),
    });

    serverMod.recoverActiveWgTunnel();

    const statusData = await (await fetch(`${TEST_URL}/api/status`)).json() as any;
    expect(statusData.connected).toBe(true);
    expect(statusData.status).toBe('connected');
    expect(statusData.mode).toBe('wireguard');
    expect(statusData.wgProfile.id).toBe(profileA.id);
  });

  it('should reject WireGuard connect when passwordless sudo is not configured', async () => {
    serverMod.resetVpnStateForTest();
    serverMod.setWgBackendForTest({
      checkTools: () => ({ installed: true, wg: true, wg_quick: true, sudo_ok: false }),
    });

    const res = await fetch(`${TEST_URL}/api/wg/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: profileA.id }),
    });
    const data = await res.json() as any;
    expect(data.success).toBe(false);
    expect(data.message).toMatch(/sudo/i);

    const statusData = await (await fetch(`${TEST_URL}/api/status`)).json() as any;
    expect(statusData.status).toBe('disconnected');

    serverMod.setWgBackendForTest(null);
  });

  it('should clear state cleanly on disconnect when WireGuard interface was already removed externally', async () => {
    serverMod.resetVpnStateForTest();
    serverMod.setWgBackendForTest({
      checkTools: () => ({ installed: true, wg: true, wg_quick: true, sudo_ok: true }),
      runWgQuick: async (action: 'up' | 'down', iface: string) => {
        if (action === 'up') return { ok: true, exitCode: 0 };
        return { ok: false, exitCode: 1, error: `wg-quick: \`${iface}' is not a WireGuard interface` };
      },
      getStats: () => ({ active: false, stats: null }),
    });

    const connRes = await fetch(`${TEST_URL}/api/wg/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: profileA.id }),
    });
    expect(connRes.status).toBe(200);

    // Disconnect while interface is already gone externally
    const discRes = await fetch(`${TEST_URL}/api/disconnect`, { method: 'POST' });
    expect(discRes.status).toBe(200);
    const discData = await discRes.json() as any;
    expect(discData.success).toBe(true);

    const statusData = await (await fetch(`${TEST_URL}/api/status`)).json() as any;
    expect(statusData.connected).toBe(false);
    expect(statusData.status).toBe('disconnected');
    expect(statusData.mode).toBeNull();
    expect(statusData.wgProfile).toBeNull();

    serverMod.setWgBackendForTest(null);
  });
});
