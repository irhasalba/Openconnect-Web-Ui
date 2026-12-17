import { Database } from 'bun:sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AppPrefKey, AppPrefs, VPNMode } from '../shared/rpc';

const ALLOWED_PREF_KEYS = new Set<AppPrefKey>([
  'ui_mode',
  'last_portal',
  'recent_portals',
  'last_wg_profile_id',
]);

const DB_SIDECARS = ['-wal', '-shm'] as const;

export interface AppDatabase {
  readonly db: Database;
  readonly path: string;
  readonly migratedFrom: string | null;
  getPrefs(): AppPrefs;
  setPref(key: AppPrefKey, value: string): AppPrefs;
  close(): void;
}

export interface OpenDatabaseOptions {
  dbPath?: string;
  legacyCandidates?: string[];
  env?: Record<string, string | undefined>;
}

/**
 * Resolve the SQLite database path following GP_CONNECT_DB_PATH,
 * XDG_DATA_HOME, or ~/.local/share/gp-connect/portals.db.
 */
export function resolveDbPath(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
): string {
  const explicit = env.GP_CONNECT_DB_PATH?.trim();
  if (explicit) {
    return explicit;
  }

  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  const dataHome = xdgDataHome || path.join(homeDir, '.local', 'share');
  return path.join(dataHome, 'gp-connect', 'portals.db');
}

function getDefaultLegacyCandidates(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push(trimmed);
  };

  addCandidate(env.GP_CONNECT_LEGACY_DB_PATH);
  const pwd = env.PWD?.trim();
  if (pwd) {
    addCandidate(path.join(pwd, 'portals.db'));
  }
  addCandidate(path.join(process.cwd(), 'portals.db'));
  return candidates;
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
}

/**
 * Copy a legacy portals.db (and optional -wal/-shm sidecars) into targetPath
 * on first run. Never overwrites an existing targetPath.
 */
export function migrateLegacyDb(
  targetPath: string,
  legacyCandidates?: string[],
): { migrated: boolean; sourcePath: string | null } {
  if (targetPath === ':memory:') {
    return { migrated: false, sourcePath: null };
  }

  const targetAbs = path.resolve(targetPath);
  if (fs.existsSync(targetAbs)) {
    return { migrated: false, sourcePath: null };
  }

  const candidates = legacyCandidates ?? getDefaultLegacyCandidates(process.env);
  for (const candidate of candidates) {
    if (!candidate) continue;
    const candidateAbs = path.resolve(candidate);
    if (candidateAbs === targetAbs) continue;
    if (!fs.existsSync(candidateAbs)) continue;

    const stat = fs.statSync(candidateAbs);
    if (!stat.isFile()) continue;

    ensurePrivateDir(path.dirname(targetAbs));
    fs.copyFileSync(candidateAbs, targetAbs);
    fs.chmodSync(targetAbs, 0o600);

    for (const suffix of DB_SIDECARS) {
      const sidecarSrc = `${candidateAbs}${suffix}`;
      if (fs.existsSync(sidecarSrc) && fs.statSync(sidecarSrc).isFile()) {
        const sidecarDst = `${targetAbs}${suffix}`;
        fs.copyFileSync(sidecarSrc, sidecarDst);
        fs.chmodSync(sidecarDst, 0o600);
      }
    }

    return { migrated: true, sourcePath: candidate };
  }

  return { migrated: false, sourcePath: null };
}

function initSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS portals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS wg_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      interface_name TEXT NOT NULL UNIQUE,
      config_content TEXT NOT NULL,
      address TEXT,
      endpoint TEXT,
      dns TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_prefs (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
}

function parseUiMode(raw: string | undefined): VPNMode {
  return raw === 'wireguard' ? 'wireguard' : 'globalprotect';
}

function parseRecentPortals(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/**
 * Open the GP Connect SQLite database, running one-time legacy migration
 * if needed, enforcing restrictive permissions, and initializing schema.
 */
export function openDatabase(options?: OpenDatabaseOptions): AppDatabase {
  const env = options?.env ?? process.env;
  const dbPath = options?.dbPath ?? resolveDbPath(env);
  const isMemory = dbPath === ':memory:';

  let migratedFrom: string | null = null;
  if (!isMemory) {
    ensurePrivateDir(path.dirname(dbPath));
    const candidates = options?.legacyCandidates ?? getDefaultLegacyCandidates(env);
    const migration = migrateLegacyDb(dbPath, candidates);
    if (migration.migrated) {
      migratedFrom = migration.sourcePath;
    }
  }

  const db = new Database(dbPath);
  if (!isMemory && fs.existsSync(dbPath)) {
    fs.chmodSync(dbPath, 0o600);
  }

  initSchema(db);

  const getPrefs = (): AppPrefs => {
    const rows = db.query('SELECT key, value FROM app_prefs').all() as Array<{
      key: string;
      value: string;
    }>;
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(row.key, row.value);
    }
    return {
      ui_mode: parseUiMode(map.get('ui_mode')),
      last_portal: map.get('last_portal') ?? '',
      recent_portals: parseRecentPortals(map.get('recent_portals')),
      last_wg_profile_id: map.get('last_wg_profile_id') ?? '',
    };
  };

  const setPref = (key: AppPrefKey, value: string): AppPrefs => {
    if (!ALLOWED_PREF_KEYS.has(key)) {
      throw new Error(`Invalid app_prefs key: ${String(key)}`);
    }
    if (typeof value !== 'string') {
      throw new TypeError(`app_prefs value for ${key} must be a string`);
    }
    db.query(
      'INSERT INTO app_prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
    return getPrefs();
  };

  return {
    db,
    path: dbPath,
    migratedFrom,
    getPrefs,
    setPref,
    close: () => db.close(),
  };
}
