/* Durable account storage for the DULA STRIKE free-online server.
 *
 * One small synchronous interface, three drivers:
 *   - "sqlite"  (default in production): node:sqlite file on a Railway Volume.
 *               No extra account, no card, survives sleep/restart/redeploy as
 *               long as the Volume stays attached. Single replica only.
 *   - "memory"  (local dev/tests): everything is lost on restart.
 *   - "postgres" (later, e.g. a NEW Supabase/Neon project): the interface below
 *               is the contract a Postgres adapter must implement. It is NOT
 *               implemented yet and fails closed instead of silently writing
 *               to ephemeral disk. Never point it at the MOKA store database.
 *
 * Presence, rooms, matchmaking and gameplay state are deliberately NOT stored
 * here: they live in server memory and reset on restart (players reconnect).
 * Only accounts, friends and aggregate stats are durable.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const STORE_SCHEMA_VERSION = 2;

/* Account record shape exchanged with core.mjs (never sent to clients as-is):
 * { id, playerId, username, displayName, salt, passwordHash, createdAt,
 *   stats: { kills, deaths, wins, matches } }  — salt/hash stay server-side. */

const cloneAccount = (a) => (a ? { ...a, stats: { ...a.stats } } : null);

export class MemoryAccountStore {
  constructor() {
    this.kind = 'memory';
    this.persistent = false;
    this.byId = new Map();
    this.byUsername = new Map();
    this.byPlayerId = new Map();
    this.friends = new Map(); // accountId -> Set<friendId>
    this.friendRequests = new Map(); // `${fromId}:${toId}` -> {fromId,toId,createdAt}
  }
  createAccount(account) {
    if (this.byUsername.has(account.username)) throw new Error('username_taken');
    if (this.byPlayerId.has(account.playerId)) throw new Error('player_id_taken');
    const row = cloneAccount(account);
    this.byId.set(row.id, row);
    this.byUsername.set(row.username, row);
    this.byPlayerId.set(row.playerId, row);
    return cloneAccount(row);
  }
  getById(id) { return cloneAccount(this.byId.get(String(id || ''))); }
  getByUsername(username) { return cloneAccount(this.byUsername.get(String(username || '').toLowerCase())); }
  getByPlayerId(playerId) { return cloneAccount(this.byPlayerId.get(String(playerId || '').toUpperCase())); }
  addFriend(accountId, friendId) {
    if (!this.friends.has(accountId)) this.friends.set(accountId, new Set());
    this.friends.get(accountId).add(friendId);
  }
  removeFriend(accountId, friendId) { this.friends.get(accountId)?.delete(friendId); }
  hasFriend(accountId, friendId) { return !!this.friends.get(accountId)?.has(friendId); }
  listFriendIds(accountId) { return [...(this.friends.get(accountId) || [])]; }
  listIncomingFriendIds(accountId) {
    return [...this.friends.entries()]
      .filter(([, ids]) => ids.has(accountId))
      .map(([id]) => id);
  }
  addFriendRequest(fromId, toId, createdAt = Date.now()) {
    const key = `${fromId}:${toId}`;
    if (!this.friendRequests.has(key)) this.friendRequests.set(key, { fromId, toId, createdAt });
    return { ...this.friendRequests.get(key) };
  }
  removeFriendRequest(fromId, toId) { this.friendRequests.delete(`${fromId}:${toId}`); }
  hasFriendRequest(fromId, toId) { return this.friendRequests.has(`${fromId}:${toId}`); }
  listFriendRequests(accountId) {
    const all = [...this.friendRequests.values()].sort((a, b) => a.createdAt - b.createdAt);
    return {
      incoming: all.filter((r) => r.toId === accountId).map((r) => ({ ...r })),
      outgoing: all.filter((r) => r.fromId === accountId).map((r) => ({ ...r })),
    };
  }
  addStats(accountId, delta = {}) {
    const row = this.byId.get(accountId);
    if (!row) return;
    for (const k of ['kills', 'deaths', 'wins', 'matches']) {
      if (Number.isFinite(delta[k])) row.stats[k] = Math.max(0, row.stats[k] + Math.trunc(delta[k]));
    }
  }
  ping() { return true; }
  backup() { throw new Error('backup_not_supported_memory'); }
  close() {}
}

export class SqliteAccountStore {
  constructor(path) {
    this.kind = 'sqlite';
    this.persistent = true;
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    // Lazy import keeps `node:sqlite` out of environments that only use the
    // memory driver; Node >= 22.5 ships it built in (no native dependency).
    const { DatabaseSync } = globalThis.__dulaSqlite || {};
    if (!DatabaseSync) throw new Error('sqlite_unavailable_use_node_22_5_plus');
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS accounts(
        id TEXT PRIMARY KEY,
        player_id TEXT NOT NULL UNIQUE,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS friends(
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        friend_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(account_id, friend_id),
        CHECK(account_id <> friend_id)
      );
      CREATE TABLE IF NOT EXISTS stats(
        account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        kills INTEGER NOT NULL DEFAULT 0,
        deaths INTEGER NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0,
        matches INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_friends_friend ON friends(friend_id);
      CREATE TABLE IF NOT EXISTS friend_requests(
        from_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        to_id      TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(from_id, to_id),
        CHECK(from_id <> to_id)
      );
      CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON friend_requests(from_id, created_at);
      INSERT INTO schema_meta(key, value) VALUES('version', '${STORE_SCHEMA_VERSION}')
        ON CONFLICT(key) DO NOTHING;
    `);
  }
  _row(r) {
    if (!r) return null;
    return {
      id: r.id, playerId: r.player_id, username: r.username,
      displayName: r.display_name, salt: r.password_salt,
      passwordHash: r.password_hash, createdAt: r.created_at,
      stats: { kills: r.kills || 0, deaths: r.deaths || 0, wins: r.wins || 0, matches: r.matches || 0 },
    };
  }
  _get(where, value) {
    return this._row(this.db.prepare(`
      SELECT a.*, s.kills, s.deaths, s.wins, s.matches
      FROM accounts a LEFT JOIN stats s ON s.account_id = a.id
      WHERE ${where}`).get(value));
  }
  createAccount(account) {
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`INSERT INTO accounts
        (id, player_id, username, display_name, password_salt, password_hash, created_at, last_seen_at)
        VALUES(?,?,?,?,?,?,?,?)`)
        .run(account.id, account.playerId, account.username, account.displayName,
          account.salt, account.passwordHash, account.createdAt, account.createdAt);
      this.db.prepare('INSERT INTO stats(account_id) VALUES(?)').run(account.id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      if (/UNIQUE/i.test(e.message) && /player_id/i.test(e.message)) throw new Error('player_id_taken');
      if (/UNIQUE/i.test(e.message)) throw new Error('username_taken');
      throw e;
    }
    return this.getById(account.id);
  }
  getById(id) { return this._get('a.id = ?', String(id || '')); }
  getByUsername(username) { return this._get('a.username = ? COLLATE NOCASE', String(username || '')); }
  getByPlayerId(playerId) { return this._get('a.player_id = ?', String(playerId || '').toUpperCase()); }
  addFriend(accountId, friendId) {
    this.db.prepare('INSERT OR IGNORE INTO friends(account_id, friend_id, created_at) VALUES(?,?,?)')
      .run(accountId, friendId, Date.now());
  }
  removeFriend(accountId, friendId) {
    this.db.prepare('DELETE FROM friends WHERE account_id = ? AND friend_id = ?').run(accountId, friendId);
  }
  hasFriend(accountId, friendId) {
    return !!this.db.prepare('SELECT 1 AS ok FROM friends WHERE account_id = ? AND friend_id = ?')
      .get(accountId, friendId);
  }
  listFriendIds(accountId) {
    return this.db.prepare('SELECT friend_id FROM friends WHERE account_id = ? ORDER BY created_at')
      .all(accountId).map((r) => r.friend_id);
  }
  listIncomingFriendIds(accountId) {
    return this.db.prepare('SELECT account_id FROM friends WHERE friend_id = ? ORDER BY created_at')
      .all(accountId).map((r) => r.account_id);
  }
  addFriendRequest(fromId, toId, createdAt = Date.now()) {
    this.db.prepare('INSERT OR IGNORE INTO friend_requests(from_id, to_id, created_at) VALUES(?,?,?)')
      .run(fromId, toId, createdAt);
    const row = this.db.prepare('SELECT from_id, to_id, created_at FROM friend_requests WHERE from_id = ? AND to_id = ?')
      .get(fromId, toId);
    return { fromId: row.from_id, toId: row.to_id, createdAt: row.created_at };
  }
  removeFriendRequest(fromId, toId) {
    this.db.prepare('DELETE FROM friend_requests WHERE from_id = ? AND to_id = ?').run(fromId, toId);
  }
  hasFriendRequest(fromId, toId) {
    return !!this.db.prepare('SELECT 1 AS ok FROM friend_requests WHERE from_id = ? AND to_id = ?')
      .get(fromId, toId);
  }
  listFriendRequests(accountId) {
    const map = (rows) => rows.map((r) => ({ fromId: r.from_id, toId: r.to_id, createdAt: r.created_at }));
    return {
      incoming: map(this.db.prepare(
        'SELECT from_id, to_id, created_at FROM friend_requests WHERE to_id = ? ORDER BY created_at').all(accountId)),
      outgoing: map(this.db.prepare(
        'SELECT from_id, to_id, created_at FROM friend_requests WHERE from_id = ? ORDER BY created_at').all(accountId)),
    };
  }
  addStats(accountId, delta = {}) {
    const d = (k) => (Number.isFinite(delta[k]) ? Math.trunc(delta[k]) : 0);
    this.db.prepare(`INSERT INTO stats(account_id, kills, deaths, wins, matches) VALUES(?,?,?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET
        kills = MAX(0, kills + excluded.kills),
        deaths = MAX(0, deaths + excluded.deaths),
        wins = MAX(0, wins + excluded.wins),
        matches = MAX(0, matches + excluded.matches)`)
      .run(accountId, d('kills'), d('deaths'), d('wins'), d('matches'));
  }
  ping() {
    return this.db.prepare('SELECT 1 AS ok').get().ok === 1;
  }
  /* Consistent online backup (never copy the live .sqlite file by hand). */
  backup(destPath) {
    mkdirSync(dirname(destPath), { recursive: true });
    this.db.prepare('VACUUM INTO ?').run(destPath);
    return destPath;
  }
  close() { try { this.db.close(); } catch { /* already closed */ } }
}

/* node:sqlite is loaded once here so SqliteAccountStore stays synchronous. */
let sqliteModule = null;
try {
  sqliteModule = await import('node:sqlite');
  globalThis.__dulaSqlite = sqliteModule;
} catch { /* memory driver still works on old Node */ }
export const SQLITE_AVAILABLE = !!sqliteModule;

/* Resolve storage from environment. Fails closed in production: a free
 * Railway service without a Volume would silently lose every account on
 * redeploy, so we refuse to start instead of pretending to be durable.
 * Env names only — values are set in the Railway dashboard, never in git:
 *   DULA_DB_DRIVER            sqlite | memory | postgres (default: sqlite in
 *                             production, memory locally)
 *   DULA_DB_PATH              explicit SQLite file path (optional)
 *   RAILWAY_VOLUME_MOUNT_PATH injected by Railway when a Volume is attached
 *   DULA_ALLOW_EPHEMERAL_DB   "1" only for a throwaway smoke test
 *   DATABASE_URL              reserved for the future Postgres/Supabase adapter
 */
export function createAccountStore(env = process.env) {
  const production = env.NODE_ENV === 'production' || !!env.RAILWAY_ENVIRONMENT_NAME || !!env.RAILWAY_ENVIRONMENT;
  const driver = String(env.DULA_DB_DRIVER || (production ? 'sqlite' : 'memory')).toLowerCase();
  if (driver === 'memory') {
    if (production && env.DULA_ALLOW_EPHEMERAL_DB !== '1') {
      throw new Error('refusing_ephemeral_db_in_production_set_DULA_DB_DRIVER_sqlite_and_attach_a_railway_volume');
    }
    return new MemoryAccountStore();
  }
  if (driver === 'postgres' || driver === 'supabase') {
    throw new Error('postgres_adapter_not_implemented_yet_use_sqlite_or_implement_store_interface');
  }
  if (driver !== 'sqlite') throw new Error(`unknown_DULA_DB_DRIVER_${driver}`);
  if (!SQLITE_AVAILABLE) throw new Error('sqlite_unavailable_use_node_22_5_plus');
  const volumePath = env.RAILWAY_VOLUME_MOUNT_PATH || '';
  const path = env.DULA_DB_PATH || (volumePath ? `${volumePath.replace(/\/$/, '')}/dula-strike.sqlite` : '');
  if (!path) {
    if (production && env.DULA_ALLOW_EPHEMERAL_DB !== '1') {
      throw new Error('no_durable_db_path_attach_railway_volume_at_/data_or_set_DULA_DB_PATH');
    }
    return new SqliteAccountStore('./data/dula-strike.sqlite');
  }
  if (production && volumePath && !path.startsWith(volumePath) && env.DULA_ALLOW_EPHEMERAL_DB !== '1') {
    throw new Error('DULA_DB_PATH_must_live_on_the_railway_volume');
  }
  return new SqliteAccountStore(path);
}

export function dbFileExists(path) { return !!path && existsSync(path); }
