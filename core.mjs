import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { MemoryAccountStore } from './store.mjs';

export const FREE_ONLINE_VERSION = 1;
export const MAX_PLAYERS = 10;
export const MAX_PACKET_BYTES = 8192;
const MAPS = new Set(['dust', 'night', 'harbor', 'town', 'factory']);
const WEAPONS = {
  p9: { damage: 26, intervalMs: 240, range: 70, head: 2.4 },
  ak12: { damage: 34, intervalMs: 107, range: 90, head: 2.6 },
  k7: { damage: 20, intervalMs: 77, range: 55, head: 2.2 },
  m590: { damage: 72, intervalMs: 900, range: 28, head: 1.6 },
  awp9: { damage: 110, intervalMs: 1500, range: 140, head: 2 },
};
const clamp = (v, lo, hi, fallback = lo) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) ? Number(v) : fallback));
const cleanName = (raw) => String(raw || 'Player').normalize('NFKC').replace(/[<>\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24) || 'Player';
const cleanId = (raw) => String(raw || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fromB64url = (s) => Buffer.from(String(s), 'base64url');

const PLAYER_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PLAYER_ID_RE = /^DULA-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
export function makePlayerId() {
  const part = () => Array.from(randomBytes(4), (b) => PLAYER_ID_ALPHABET[b % 32]).join('');
  return `DULA-${part()}-${part()}`;
}

export class FreeOnlineCore {
  /* store: durable accounts/friends/stats (SQLite on a Railway Volume in
   * production). Rooms, queue and presence stay in memory by design. */
  constructor({ secret = randomBytes(32).toString('hex'), now = () => Date.now(), store = new MemoryAccountStore() } = {}) {
    this.secret = secret;
    this.now = now;
    this.store = store;
    this.accountsById = new Map(); // live cache incl. ephemeral guests
    this.rooms = new Map();
    this.queue = [];
    this.presence = new Map();
  }

  _cache(account) {
    if (!account) return null;
    const cached = this.accountsById.get(account.id);
    if (cached) { cached.stats = { ...account.stats }; cached.displayName = account.displayName; return cached; }
    const live = { ...account, friends: new Set(this.store.listFriendIds(account.id)) };
    this.accountsById.set(live.id, live);
    return live;
  }
  _loadById(id) { return this._cache(this.accountsById.get(id) || this.store.getById(id)); }

  register({ username, password, displayName } = {}) {
    const user = cleanId(username);
    if (user.length < 3) throw new Error('username_too_short');
    if (String(password || '').length < 8) throw new Error('password_too_short');
    if (this.store.getByUsername(user)) throw new Error('username_taken');
    const salt = randomBytes(16).toString('hex');
    const base = {
      id: `u_${randomBytes(8).toString('hex')}`,
      username: user,
      displayName: cleanName(displayName || user),
      salt,
      passwordHash: scryptSync(String(password), salt, 32).toString('hex'),
      createdAt: this.now(),
      stats: { kills: 0, deaths: 0, wins: 0, matches: 0 },
    };
    // Server-assigned, durable Player ID (the shareable friend code).
    let saved = null;
    for (let attempt = 0; attempt < 8 && !saved; attempt++) {
      try { saved = this.store.createAccount({ ...base, playerId: makePlayerId() }); }
      catch (e) { if (e.message !== 'player_id_taken') throw e; }
    }
    if (!saved) throw new Error('player_id_taken');
    return this.session(this._cache(saved));
  }

  login({ username, password } = {}) {
    const account = this.store.getByUsername(cleanId(username));
    if (!account) throw new Error('invalid_login');
    const got = scryptSync(String(password || ''), account.salt, 32);
    const expected = Buffer.from(account.passwordHash, 'hex');
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) throw new Error('invalid_login');
    return this.session(this._cache(account));
  }

  guest(displayName = 'Guest') {
    const account = {
      id: `g_${randomBytes(8).toString('hex')}`,
      playerId: makePlayerId(), // ephemeral: guests are not stored durably
      username: '',
      displayName: cleanName(displayName),
      friends: new Set(),
      createdAt: this.now(),
      stats: { kills: 0, deaths: 0, wins: 0, matches: 0 },
      guest: true,
    };
    this.accountsById.set(account.id, account);
    return this.session(account);
  }

  session(account) {
    const payload = b64url(JSON.stringify({ sub: account.id, exp: this.now() + 7 * 24 * 3600_000, v: FREE_ONLINE_VERSION }));
    const sig = b64url(createHmac('sha256', this.secret).update(payload).digest());
    return { token: `${payload}.${sig}`, user: this.publicUser(account) };
  }

  authenticate(token) {
    const [payload, sig] = String(token || '').split('.');
    if (!payload || !sig) return null;
    const expected = b64url(createHmac('sha256', this.secret).update(payload).digest());
    const a = Buffer.from(sig); const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const data = JSON.parse(fromB64url(payload).toString('utf8'));
      if (data.exp < this.now()) return null;
      return this._loadById(data.sub);
    } catch { return null; }
  }

  publicUser(account) {
    return {
      id: account.id, playerId: account.playerId || '', username: account.username,
      displayName: account.displayName, guest: !!account.guest, stats: { ...account.stats },
    };
  }

  setPresence(account, status = 'online', room = '') {
    const safe = ['online', 'room', 'game'].includes(status) ? status : 'online';
    this.presence.set(account.id, { status: safe, room: /^[A-Z2-9]{4}$/.test(room) ? room : '', seen: this.now() });
    return this.presenceOf(account.id);
  }

  presenceOf(id) {
    const p = this.presence.get(id);
    if (!p || this.now() - p.seen > 30_000) return { status: 'offline', room: '' };
    return { status: p.status, room: p.room };
  }

  /* Accepts the shareable Player ID (DULA-XXXX-XXXX) or the internal id. */
  addFriend(account, friendId) {
    const raw = String(friendId || '').trim();
    const found = PLAYER_ID_RE.test(raw.toUpperCase())
      ? this.store.getByPlayerId(raw) || [...this.accountsById.values()].find((a) => a.playerId === raw.toUpperCase())
      : this._loadById(raw);
    const friend = found ? this._cache(found) : null;
    if (!friend || friend.id === account.id) throw new Error('friend_not_found');
    if (account.guest || friend.guest) throw new Error('guest_cannot_add_friends');
    if (!account.friends) account.friends = new Set(this.store.listFriendIds(account.id));
    if (account.friends.size >= 200 && !account.friends.has(friend.id)) throw new Error('friend_list_full');
    account.friends.add(friend.id);
    this.store.addFriend(account.id, friend.id);
    return this.listFriends(account);
  }

  setOffline(account) {
    this.presence.delete(account.id);
    this.queue = this.queue.filter((id) => id !== account.id);
  }
  cancelQueue(account) {
    const before = this.queue.length;
    this.queue = this.queue.filter((id) => id !== account.id);
    return { cancelled: before !== this.queue.length };
  }

  listFriends(account) {
    if (!account.friends) account.friends = new Set(this.store.listFriendIds(account.id));
    return [...account.friends].map((id) => {
      const f = this._loadById(id);
      return f ? { ...this.publicUser(f), presence: this.presenceOf(id) } : null;
    }).filter(Boolean);
  }

  createRoom(account, { map = 'dust', publicRoom = true } = {}) {
    let code;
    do { code = Array.from(randomBytes(4), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join(''); } while (this.rooms.has(code));
    const room = {
      code, map: MAPS.has(map) ? map : 'dust', publicRoom: !!publicRoom,
      hostId: account.id, started: false, round: 1, phase: 'lobby',
      players: new Map(), createdAt: this.now(), score: { CT: 0, T: 0 },
    };
    this.rooms.set(code, room);
    this.joinRoom(account, code);
    return room;
  }

  joinRoom(account, code) {
    const room = this.rooms.get(String(code || '').toUpperCase());
    if (!room) throw new Error('room_not_found');
    if (!room.players.has(account.id) && room.players.size >= MAX_PLAYERS) throw new Error('room_full');
    if (!room.players.has(account.id)) {
      const counts = { CT: 0, T: 0 };
      for (const p of room.players.values()) counts[p.team]++;
      const team = counts.CT <= counts.T ? 'CT' : 'T';
      room.players.set(account.id, this.newPlayer(account, team, room.players.size));
    }
    this.setPresence(account, room.started ? 'game' : 'room', room.code);
    return room;
  }

  newPlayer(account, team, slot) {
    const side = team === 'CT' ? -1 : 1;
    return {
      id: account.id, playerId: account.playerId || '', name: account.displayName, team, ready: false, connected: true,
      x: side * 24, y: 0, z: -8 + (slot % 5) * 4, vx: 0, vz: 0, yaw: side < 0 ? Math.PI / 2 : -Math.PI / 2, pitch: 0,
      hp: 100, armor: 0, shield: 0, alive: true, kills: 0, deaths: 0,
      weapon: 'p9', lastInputSeq: -1, lastInputAt: this.now(), lastShotAt: 0, lastGrenadeAt: 0, grenades: 0,
    };
  }

  leaveRoom(account, code) {
    const room = this.rooms.get(String(code || '').toUpperCase());
    if (room) {
      room.players.delete(account.id);
      if (!room.players.size) this.rooms.delete(room.code);
      else if (room.hostId === account.id) room.hostId = [...room.players.keys()][0];
    }
    this.queue = this.queue.filter((id) => id !== account.id);
    this.setPresence(account, 'online');
  }

  setReady(account, code, ready = true) {
    const room = this.requirePlayer(account, code).room;
    room.players.get(account.id).ready = !!ready;
    return room;
  }

  setTeam(account, code, team) {
    const { room, player } = this.requirePlayer(account, code);
    if (room.started) throw new Error('match_started');
    const next = team === 'T' ? 'T' : 'CT';
    if (player.team !== next) {
      const count = [...room.players.values()].filter((p) => p.team === next).length;
      if (count >= MAX_PLAYERS / 2) throw new Error('team_full');
      player.team = next;
      player.ready = false;
    }
    return room;
  }

  startRoom(account, code) {
    const { room } = this.requirePlayer(account, code);
    if (room.hostId !== account.id) throw new Error('host_only');
    const players = [...room.players.values()];
    const counts = { CT: 0, T: 0 };
    for (const p of players) counts[p.team]++;
    if (players.length < 2 || !counts.CT || !counts.T || Math.abs(counts.CT - counts.T) > 1) throw new Error('teams_not_balanced');
    if (!players.every((p) => p.ready)) throw new Error('not_ready');
    room.started = true; room.phase = 'live';
    for (const p of players) { const a = this._loadById(p.id); if (a) this.setPresence(a, 'game', room.code); }
    return room;
  }

  queueMatch(account, { map = 'dust' } = {}) {
    const open = [...this.rooms.values()]
      .filter((r) => r.publicRoom && !r.started && r.map === (MAPS.has(map) ? map : 'dust') && r.players.size < MAX_PLAYERS)
      .sort((a, b) => b.players.size - a.players.size)[0];
    if (open) return { room: this.joinRoom(account, open.code), queued: false };
    if (!this.queue.includes(account.id)) this.queue.push(account.id);
    if (this.queue.length >= 2) {
      const ids = this.queue.splice(0, Math.min(10, this.queue.length - (this.queue.length % 2)));
      const first = this._loadById(ids[0]);
      const room = this.createRoom(first, { map, publicRoom: true });
      for (const id of ids.slice(1)) this.joinRoom(this._loadById(id), room.code);
      return { room, queued: false };
    }
    this.setPresence(account, 'online');
    return { room: null, queued: true, position: this.queue.indexOf(account.id) + 1 };
  }

  requirePlayer(account, code) {
    const room = this.rooms.get(String(code || '').toUpperCase());
    const player = room?.players.get(account.id);
    if (!room || !player) throw new Error('not_in_room');
    return { room, player };
  }

  applyInput(account, code, input = {}) {
    const { room, player } = this.requirePlayer(account, code);
    if (!room.started || !player.alive) return player;
    const seq = Math.floor(clamp(input.seq, 0, Number.MAX_SAFE_INTEGER, -1));
    if (seq <= player.lastInputSeq) return player;
    const now = this.now();
    const dt = clamp((now - player.lastInputAt) / 1000, 0, 0.12, 0);
    player.lastInputSeq = seq;
    player.lastInputAt = now;
    const mx = clamp(input.mx, -1, 1); const mz = clamp(input.mz, -1, 1);
    const len = Math.hypot(mx, mz) || 1;
    const speed = input.crouch ? 2.4 : input.walk ? 3.2 : 5.6;
    player.vx = (mx / Math.max(1, len)) * speed;
    player.vz = (mz / Math.max(1, len)) * speed;
    player.x = clamp(player.x + player.vx * dt, -32, 32);
    player.z = clamp(player.z + player.vz * dt, -26, 26);
    player.yaw = clamp(input.yaw, -Math.PI * 2, Math.PI * 2, player.yaw);
    player.pitch = clamp(input.pitch, -1.5, 1.5, player.pitch);
    player.crouch = !!input.crouch;
    player.lean = clamp(input.lean, -1, 1);
    if (WEAPONS[input.weapon]) player.weapon = input.weapon;
    return player;
  }

  shoot(account, code, shot = {}) {
    const { room, player } = this.requirePlayer(account, code);
    if (!room.started || !player.alive) throw new Error('cannot_shoot');
    const weapon = WEAPONS[player.weapon] || WEAPONS.p9;
    const now = this.now();
    if (now - player.lastShotAt < weapon.intervalMs) throw new Error('fire_rate');
    player.lastShotAt = now;
    const target = room.players.get(String(shot.targetId || ''));
    if (!target || !target.alive || target.team === player.team) return { hit: false };
    const dx = target.x - player.x; const dz = target.z - player.z;
    const dist = Math.hypot(dx, dz);
    if (dist > weapon.range) return { hit: false, reason: 'range' };
    const aimYaw = clamp(shot.yaw, -Math.PI * 2, Math.PI * 2, player.yaw);
    const targetYaw = Math.atan2(dx, dz);
    let angle = Math.abs(((aimYaw - targetYaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
    const tolerance = Math.atan2(0.55, Math.max(1, dist)) + 0.025;
    if (angle > tolerance) return { hit: false, reason: 'miss' };
    const zone = ['head', 'chest', 'stomach', 'arm', 'leg'].includes(shot.zone) ? shot.zone : 'chest';
    const zoneMul = zone === 'head' ? weapon.head : zone === 'stomach' ? 0.92 : zone === 'arm' ? 0.72 : zone === 'leg' ? 0.75 : 1;
    const falloff = clamp(1 - dist / (weapon.range * 1.8), 0.45, 1);
    let damage = weapon.damage * zoneMul * falloff;
    const shieldDamage = Math.min(target.shield, damage * 0.7);
    target.shield -= shieldDamage; damage -= shieldDamage;
    const armorDamage = Math.min(target.armor, damage * 0.5);
    target.armor -= armorDamage; damage -= armorDamage;
    target.hp = Math.max(0, target.hp - damage);
    let killed = false;
    if (target.hp <= 0 && target.alive) {
      target.alive = false; target.deaths++; player.kills++; killed = true;
      const shooterAccount = this._loadById(player.id);
      const victimAccount = this._loadById(target.id);
      if (shooterAccount && !shooterAccount.guest) { shooterAccount.stats.kills++; this.store.addStats(player.id, { kills: 1 }); }
      else if (shooterAccount) shooterAccount.stats.kills++;
      if (victimAccount && !victimAccount.guest) { victimAccount.stats.deaths++; this.store.addStats(target.id, { deaths: 1 }); }
      else if (victimAccount) victimAccount.stats.deaths++;
      this.maybeEndRound(room);
    }
    return { hit: true, zone, damage: Math.round(damage), hp: Math.round(target.hp), shield: Math.round(target.shield), killed };
  }

  maybeEndRound(room) {
    const alive = { CT: 0, T: 0 };
    for (const p of room.players.values()) if (p.alive) alive[p.team]++;
    if (alive.CT && alive.T) return;
    const winner = alive.CT ? 'CT' : 'T';
    room.score[winner]++; room.phase = 'roundEnd';
    setTimeout(() => {
      if (!this.rooms.has(room.code)) return;
      room.round++; room.phase = 'live';
      let slot = 0;
      for (const p of room.players.values()) Object.assign(p, this.newPlayer(this._loadById(p.id) || { id: p.id, displayName: p.name }, p.team, slot++), { ready: true, kills: p.kills, deaths: p.deaths });
    }, 3000).unref?.();
  }

  snapshot(room) {
    return {
      code: room.code, map: room.map, hostId: room.hostId, started: room.started, publicRoom: !!room.publicRoom, max: MAX_PLAYERS,
      phase: room.phase, round: room.round, score: { ...room.score },
      players: [...room.players.values()].map((p) => ({
        id: p.id, playerId: p.playerId || '', name: p.name, team: p.team, ready: p.ready, connected: p.connected,
        x: +p.x.toFixed(3), y: p.y, z: +p.z.toFixed(3), vx: +p.vx.toFixed(2), vz: +p.vz.toFixed(2),
        yaw: +p.yaw.toFixed(3), pitch: +p.pitch.toFixed(3), hp: Math.round(p.hp), armor: Math.round(p.armor),
        shield: Math.round(p.shield), alive: p.alive, kills: p.kills, deaths: p.deaths, weapon: p.weapon,
        crouch: !!p.crouch, lean: p.lean || 0,
      })),
    };
  }

  publicRooms() {
    return [...this.rooms.values()].filter((r) => r.publicRoom).map((r) => ({
      code: r.code, map: r.map, players: r.players.size, max: MAX_PLAYERS, started: r.started,
    }));
  }
}
