import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as fs from 'fs';
import * as path from 'path';

const TEST_DB = path.join(import.meta.dir, 'test_portals.db');
const TEST_URL = 'http://localhost:5001';

let testServer: any;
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
  const server = await import('./server.ts');
  testServer = server.default;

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
