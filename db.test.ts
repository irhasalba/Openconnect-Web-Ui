import { describe, it, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveDbPath, migrateLegacyDb, openDatabase } from './src/bun/db';

describe('src/bun/db.ts', () => {
  it('resolves GP_CONNECT_DB_PATH, XDG_DATA_HOME, and ~/.local/share fallback', () => {
    expect(resolveDbPath({ GP_CONNECT_DB_PATH: '/custom/p.db', XDG_DATA_HOME: '/xdg' }, '/home/u'))
      .toBe('/custom/p.db');
    expect(resolveDbPath({ XDG_DATA_HOME: '/xdg' }, '/home/u'))
      .toBe('/xdg/gp-connect/portals.db');
    expect(resolveDbPath({}, '/home/u'))
      .toBe('/home/u/.local/share/gp-connect/portals.db');
    expect(resolveDbPath({ XDG_DATA_HOME: '' }, '/home/u'))
      .toBe('/home/u/.local/share/gp-connect/portals.db');
  });

  it('migrates legacy portals.db (+ -wal/-shm) on first run with 0700 dir and 0600 file perms', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-db-mig-'));
    try {
      const legacyPath = path.join(tmp, 'legacy', 'portals.db');
      fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
      const seed = new Database(legacyPath);
      seed.exec('CREATE TABLE portals (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE)');
      seed.query('INSERT INTO portals (name, url) VALUES (?, ?)').run('Corp', 'vpn.corp.test');
      seed.close();

      // Create -wal and -shm sidecars alongside legacy DB
      fs.writeFileSync(`${legacyPath}-wal`, 'wal-placeholder', { mode: 0o644 });
      fs.writeFileSync(`${legacyPath}-shm`, 'shm-placeholder', { mode: 0o644 });

      const targetPath = path.join(tmp, 'xdg', 'gp-connect', 'portals.db');
      const appDb = openDatabase({ dbPath: targetPath, legacyCandidates: [legacyPath] });
      try {
        expect(appDb.migratedFrom).toBe(legacyPath);
        expect(fs.statSync(path.dirname(targetPath)).mode & 0o777).toBe(0o700);
        expect(fs.statSync(targetPath).mode & 0o777).toBe(0o600);
        expect(fs.existsSync(`${targetPath}-wal`)).toBe(true);
        expect(fs.existsSync(`${targetPath}-shm`)).toBe(true);
        expect(fs.statSync(`${targetPath}-wal`).mode & 0o777).toBe(0o600);
        expect(fs.statSync(`${targetPath}-shm`).mode & 0o777).toBe(0o600);
        const rows = appDb.db.query('SELECT name, url FROM portals').all() as any[];
        expect(rows).toEqual([{ name: 'Corp', url: 'vpn.corp.test' }]);
      } finally {
        appDb.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('never overwrites an existing target DB even when a legacy DB exists', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-db-keep-'));
    try {
      const legacyPath = path.join(tmp, 'legacy.db');
      const targetPath = path.join(tmp, 'target.db');
      const l = new Database(legacyPath);
      l.exec('CREATE TABLE portals (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE)');
      l.query('INSERT INTO portals (name, url) VALUES (?, ?)').run('Old', 'old.test');
      l.close();

      const t = new Database(targetPath);
      t.exec('CREATE TABLE portals (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE)');
      t.query('INSERT INTO portals (name, url) VALUES (?, ?)').run('New', 'new.test');
      t.close();

      const res = migrateLegacyDb(targetPath, [legacyPath]);
      expect(res.migrated).toBe(false);
      expect(res.sourcePath).toBeNull();
      const appDb = openDatabase({ dbPath: targetPath, legacyCandidates: [legacyPath] });
      try {
        expect(appDb.migratedFrom).toBeNull();
        const rows = appDb.db.query('SELECT url FROM portals').all() as any[];
        expect(rows).toEqual([{ url: 'new.test' }]);
      } finally {
        appDb.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('persists app_prefs, validates keys, and recovers safely from malformed recent_portals JSON', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-db-prefs-'));
    try {
      const targetPath = path.join(tmp, 'portals.db');
      const appDb = openDatabase({ dbPath: targetPath, legacyCandidates: [] });
      try {
        expect(appDb.getPrefs()).toEqual({
          ui_mode: 'globalprotect',
          last_portal: '',
          recent_portals: [],
          last_wg_profile_id: '',
        });

        appDb.setPref('ui_mode', 'wireguard');
        appDb.setPref('last_portal', 'vpn.example.com');
        appDb.setPref('recent_portals', JSON.stringify(['vpn.example.com', 'b.example.com']));
        appDb.setPref('last_wg_profile_id', '42');
        expect(appDb.getPrefs()).toEqual({
          ui_mode: 'wireguard',
          last_portal: 'vpn.example.com',
          recent_portals: ['vpn.example.com', 'b.example.com'],
          last_wg_profile_id: '42',
        });

        // Corrupt JSON in DB directly -> must fall back cleanly to []
        appDb.db.query('INSERT OR REPLACE INTO app_prefs (key, value) VALUES (?, ?)').run('recent_portals', '{not-json');
        expect(appDb.getPrefs().recent_portals).toEqual([]);

        // Non-string items or non-array JSON -> filtered / fallback to []
        appDb.db.query('INSERT OR REPLACE INTO app_prefs (key, value) VALUES (?, ?)').run('recent_portals', JSON.stringify(['a.test', 123, null, 'b.test']));
        expect(appDb.getPrefs().recent_portals).toEqual(['a.test', 'b.test']);

        appDb.db.query('INSERT OR REPLACE INTO app_prefs (key, value) VALUES (?, ?)').run('recent_portals', JSON.stringify({ a: 1 }));
        expect(appDb.getPrefs().recent_portals).toEqual([]);

        // Invalid ui_mode in DB -> fallback to 'globalprotect'
        appDb.db.query('INSERT OR REPLACE INTO app_prefs (key, value) VALUES (?, ?)').run('ui_mode', 'invalid-mode');
        expect(appDb.getPrefs().ui_mode).toBe('globalprotect');

        // Reject invalid pref key at runtime
        expect(() => appDb.setPref('unknown_key' as any, 'val')).toThrow();
      } finally {
        appDb.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('initializes wg_profiles table, supports :memory:, and skips candidate equal to targetPath', () => {
    const memDb = openDatabase({ dbPath: ':memory:' });
    try {
      expect(memDb.migratedFrom).toBeNull();
      const tables = memDb.db
        .query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all() as Array<{ name: string }>;
      const tableNames = tables.map((t) => t.name);
      expect(tableNames).toContain('portals');
      expect(tableNames).toContain('wg_profiles');
      expect(tableNames).toContain('app_prefs');
    } finally {
      memDb.close();
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-db-self-'));
    try {
      const targetPath = path.join(tmp, 'portals.db');
      const res = migrateLegacyDb(targetPath, [targetPath]);
      expect(res).toEqual({ migrated: false, sourcePath: null });

      const legacyEnvPath = path.join(tmp, 'legacy-env.db');
      const seed = new Database(legacyEnvPath);
      seed.exec('CREATE TABLE portals (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE)');
      seed.query('INSERT INTO portals (name, url) VALUES (?, ?)').run('Env', 'env.test');
      seed.close();

      const envTarget = path.join(tmp, 'xdg', 'gp-connect', 'portals.db');
      const appDb = openDatabase({
        env: { XDG_DATA_HOME: path.join(tmp, 'xdg'), GP_CONNECT_LEGACY_DB_PATH: legacyEnvPath },
      });
      try {
        expect(appDb.path).toBe(envTarget);
        expect(appDb.migratedFrom).toBe(legacyEnvPath);
        const rows = appDb.db.query('SELECT url FROM portals').all() as Array<{ url: string }>;
        expect(rows).toEqual([{ url: 'env.test' }]);
      } finally {
        appDb.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('migrates legacy portals.db from env.PWD when process.cwd() points elsewhere without overwriting existing DB', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-db-pwd-'));
    const origCwd = process.cwd();
    try {
      const repoDir = path.join(tmp, 'repo');
      const bundleBinDir = path.join(tmp, 'bundle', 'bin');
      const xdgDir = path.join(tmp, 'xdg');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(bundleBinDir, { recursive: true });

      const pwdLegacyPath = path.join(repoDir, 'portals.db');
      const seed = new Database(pwdLegacyPath);
      seed.exec('CREATE TABLE portals (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE)');
      seed.query('INSERT INTO portals (name, url) VALUES (?, ?)').run('Repo', 'pwd.corp.test');
      seed.close();

      process.chdir(bundleBinDir);
      const firstOpen = openDatabase({
        env: { XDG_DATA_HOME: xdgDir, PWD: repoDir },
      });
      try {
        expect(firstOpen.migratedFrom).toBe(pwdLegacyPath);
        const rows = firstOpen.db.query('SELECT name, url FROM portals').all() as Array<{
          name: string;
          url: string;
        }>;
        expect(rows).toEqual([{ name: 'Repo', url: 'pwd.corp.test' }]);
        firstOpen.db.query('INSERT INTO portals (name, url) VALUES (?, ?)').run('Target', 'kept.corp.test');
      } finally {
        firstOpen.close();
      }

      // Subsequent open must never overwrite existing target DB even when env.PWD legacy DB exists
      const secondOpen = openDatabase({
        env: { XDG_DATA_HOME: xdgDir, PWD: repoDir },
      });
      try {
        expect(secondOpen.migratedFrom).toBeNull();
        const rows = secondOpen.db.query('SELECT url FROM portals ORDER BY id ASC').all() as Array<{
          url: string;
        }>;
        expect(rows).toEqual([{ url: 'pwd.corp.test' }, { url: 'kept.corp.test' }]);
      } finally {
        secondOpen.close();
      }
    } finally {
      process.chdir(origCwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
