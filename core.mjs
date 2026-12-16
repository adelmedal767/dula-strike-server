import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { MemoryAccountStore } from './store.mjs';

export const FREE_ONLINE_VERSION = 3;
export const MAX_PLAYERS = 10;
export const MAX_PACKET_BYTES = 8192;
const MAPS = new Set(['dust', 'night', 'harbor', 'town', 'factory']);
const WEAPONS = {
  pistol: { damage: 24, intervalMs: 158, range: 58, head: 4, mag: 20, reloadMs: 1500, falloffMin: 0.48, falloffStart: 14, falloffRange: 38 },
  heavy: { damage: 53, intervalMs: 364, range: 70, head: 3, mag: 7, reloadMs: 2150, falloffMin: 0.62, falloffStart: 16, falloffRange: 40 },
  smg: { damage: 20, intervalMs: 77, range: 52, head: 3.2, mag: 32, reloadMs: 1900, falloffMin: 0.3, falloffStart: 10, falloffRange: 26 },
  shotgun: { damage: 72, intervalMs: 769, range: 32, head: 2, mag: 6, reloadMs: 2700, falloffMin: 0.16, falloffStart: 5, falloffRange: 16 },
  rifle: { damage: 32, intervalMs: 107, range: 88, head: 4, mag: 30, reloadMs: 2300, falloffMin: 0.58, falloffStart: 20, falloffRange: 48 },
  dmr: { damage: 58, intervalMs: 267, range: 115, head: 3, mag: 12, reloadMs: 2550, falloffMin: 0.82, falloffStart: 30, falloffRange: 60 },
  sniper: { damage: 112, intervalMs: 1429, range: 150, head: 2.2, mag: 5, reloadMs: 3400, falloffMin: 0.96, falloffStart: 40, falloffRange: 80 },
  lmg: { damage: 26, intervalMs: 97, range: 82, head: 3.4, mag: 75, reloadMs: 4600, falloffMin: 0.52, falloffStart: 16, falloffRange: 44 },
};
export const PRICES = {
  rifle: 2700, shotgun: 1500, smg: 1250, heavy: 700, dmr: 3300, sniper: 4750, lmg: 3600,
  armor: 650, shield: 900, he: 300, flash: 200, smoke: 300, molotov: 400, decoy: 50,
};
export const GRENADE_CAPS = { he: 2, flash: 2, smoke: 1, molotov: 1, decoy: 1 };
const GRENADE_DAMAGE = { he: { radius: 7, damage: 90 }, molotov: { radius: 4.5, damage: 55 } };
export const BUY_WINDOW_MS = 15000;
export const START_MONEY = 800;

/* Segment vs axis-aligned cover boxes ({x,z,hw,hd,y0,y1}). Used for LOS
   when map colliders are supplied to the core; without them the server
   cannot see walls and LOS is honestly not enforced. */
export function segmentBlocked(colliders, ax, ay, az, bx, by, bz) {
  if (!Array.isArray(colliders)) return false;
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  for (const c of colliders) {
    let t0 = 0.02, t1 = 0.98;
    const axes = [
      [ax, dx, c.x - c.hw, c.x + c.hw],
      [az, dz, c.z - c.hd, c.z + c.hd],
      [ay, dy, c.y0 ?? 0, c.y1 ?? 3],
    ];
    let hit = true;
    for (const [o, d, lo, hi] of axes) {
      if (Math.abs(d) < 1e-9) { if (o < lo || o > hi) { hit = false; break; } continue; }
      let ta = (lo - o) / d, tb = (hi - o) / d;
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
      if (t0 > t1) { hit = false; break; }
    }
    if (hit) return true;
  }
  return false;
}

// Legacy server ids from the first prototype map onto the real roster.
WEAPONS.p9 = WEAPONS.pistol; WEAPONS.ak12 = WEAPONS.rifle;
WEAPONS.k7 = WEAPONS.smg; WEAPONS.m590 = WEAPONS.shotgun; WEAPONS.awp9 = WEAPONS.sniper;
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
  constructor({ secret = randomBytes(32).toString('hex'), now = () => Date.now(), store = new MemoryAccountStore(), collidersByMap = null } = {}) {
    this.secret = secret;
    this.now = now;
    this.store = store;
    this.collidersByMap = collidersByMap;
    this.accountsById = new Map(); // live cache incl. ephemeral guests
    this.rooms = new Map();
    this.queue = [];
    this.presence = new Map();
    this.partyInvites = new Map(); // recipientId -> Map(inviterId -> invite)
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
    const pw = String(password || '');
    if (pw.length < 8) throw new Error('password_too_short');
    if (pw.length > 128) throw new Error('password_too_long');
    if (this.store.getByUsername(user)) throw new Error('username_taken');
    const salt = randomBytes(16).toString('hex');
    const base = {
      id: `u_${randomBytes(8).toString('hex')}`,
      username: user,
      displayName: cleanName(displayName || user),
      salt,
      passwordHash: scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex'),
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
    const pw = String(password || '');
    if (pw.length > 128) throw new Error('invalid_login');
    const account = this.store.getByUsername(cleanId(username));
    if (!account) {
      // Burn equivalent scrypt work so unknown users are not timing-visible.
      scryptSync(pw, '00000000000000000000000000000000', 32, { N: 16384, r: 8, p: 1 });
      throw new Error('invalid_login');
    }
    const got = scryptSync(pw, account.salt, 32, { N: 16384, r: 8, p: 1 });
    const expected = Buffer.from(account.passwordHash, 'hex');
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) throw new Error('invalid_login');
    return this.session(this._cache(account));
  }

  guest(displayName = 'Guest') {
    if (this.accountsById.size >= 10000) throw new Error('guest_capacity');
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
    const payload = b64url(JSON.stringify({ sub: account.id, iat: this.now(), exp: this.now() + 7 * 24 * 3600_000, v: FREE_ONLINE_VERSION }));
    const sig = b64url(createHmac('sha256', this.secret).update(payload).digest());
    return { token: `${payload}.${sig}`, user: this.publicUser(account) };
  }

  authenticate(token) {
    const raw = String(token || '');
    if (!raw || raw.length > 512) return null;
    const [payload, sig] = raw.split('.');
    if (!payload || !sig) return null;
    const expected = b64url(createHmac('sha256', this.secret).update(payload).digest());
    const a = Buffer.from(sig); const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const data = JSON.parse(fromB64url(payload).toString('utf8'));
      if (!data || typeof data.sub !== 'string' || data.sub.length > 40 || !Number.isFinite(data.exp) || data.exp < this.now() || data.exp > this.now() + 8 * 24 * 3600_000) return null;
      if (Number.isFinite(data.iat) && data.iat > this.now() + 60_000) return null;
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
  _resolveAccount(rawId) {
    const raw = String(rawId || '').trim();
    const found = PLAYER_ID_RE.test(raw.toUpperCase())
      ? this.store.getByPlayerId(raw) || [...this.accountsById.values()].find((a) => a.playerId === raw.toUpperCase())
      : this._loadById(raw);
    return found ? this._cache(found) : null;
  }
  _refreshFriends(account) {
    if (!account || account.guest) return new Set();
    account.friends = new Set(this.store.listFriendIds(account.id));
    return account.friends;
  }
  _isMutualFriend(accountId, friendId) {
    return this.store.hasFriend(accountId, friendId) && this.store.hasFriend(friendId, accountId);
  }
  _friendPublic(account) {
    return { ...this.publicUser(account), presence: this.presenceOf(account.id) };
  }

  /* Friend requests are durable. Older builds added friends one-way with no
   * request or notification; those legacy rows are surfaced here as pending
   * incoming/outgoing requests so an already-sent request is not lost. */
  friendState(account) {
    if (!account || account.guest) {
      return { friends: [], incoming: [], outgoing: [], partyInvites: [] };
    }
    this._refreshFriends(account);
    const stored = this.store.listFriendRequests(account.id);
    const incomingById = new Map();
    const outgoingById = new Map();
    for (const req of stored.incoming) {
      const from = this._loadById(req.fromId);
      if (from && !this._isMutualFriend(account.id, from.id)) {
        incomingById.set(from.id, { ...this._friendPublic(from), requestedAt: req.createdAt });
      }
    }
    for (const req of stored.outgoing) {
      const to = this._loadById(req.toId);
      if (to && !this._isMutualFriend(account.id, to.id)) {
        outgoingById.set(to.id, { ...this._friendPublic(to), requestedAt: req.createdAt });
      }
    }
    // Legacy one-way rows from v1.6.0 and earlier.
    for (const fromId of this.store.listIncomingFriendIds(account.id)) {
      if (!this._isMutualFriend(account.id, fromId) && !incomingById.has(fromId)) {
        const from = this._loadById(fromId);
        if (from) incomingById.set(fromId, { ...this._friendPublic(from), requestedAt: 0, legacy: true });
      }
    }
    for (const toId of this.store.listFriendIds(account.id)) {
      if (!this._isMutualFriend(account.id, toId) && !outgoingById.has(toId)) {
        const to = this._loadById(toId);
        if (to) outgoingById.set(toId, { ...this._friendPublic(to), requestedAt: 0, legacy: true });
      }
    }
    return {
      friends: this.listFriends(account),
      incoming: [...incomingById.values()],
      outgoing: [...outgoingById.values()],
      partyInvites: this.listPartyInvites(account),
    };
  }

  requestFriend(account, friendId) {
    const friend = this._resolveAccount(friendId);
    if (!friend || friend.id === account.id) throw new Error('friend_not_found');
    if (account.guest || friend.guest) throw new Error('guest_cannot_add_friends');
    if (this._isMutualFriend(account.id, friend.id)) {
      return { ...this.friendState(account), status: 'already_friends', other: this._friendPublic(friend) };
    }
    const state = this.friendState(account);
    if (state.incoming.some((f) => f.id === friend.id)) {
      // Both players asked each other: that is mutual consent.
      return this.respondFriendRequest(account, friend.id, true);
    }
    if (state.outgoing.some((f) => f.id === friend.id)) {
      return { ...state, status: 'already_requested', other: this._friendPublic(friend) };
    }
    if (state.friends.length >= 200) throw new Error('friend_list_full');
    if (state.outgoing.length >= 200) throw new Error('friend_request_limit');
    this.store.addFriendRequest(account.id, friend.id, this.now());
    return { ...this.friendState(account), status: 'request_sent', other: this._friendPublic(friend) };
  }

  /* Back-compat name for older tests/clients. It now sends a request; it
   * does not silently create a one-way friendship. */
  addFriend(account, friendId) { return this.requestFriend(account, friendId); }

  respondFriendRequest(account, otherId, accept = true) {
    const other = this._resolveAccount(otherId);
    if (!other || other.id === account.id) throw new Error('friend_not_found');
    if (account.guest || other.guest) throw new Error('guest_cannot_add_friends');
    const hasRequest = this.store.hasFriendRequest(other.id, account.id)
      || (this.store.hasFriend(other.id, account.id) && !this._isMutualFriend(account.id, other.id));
    if (!hasRequest) throw new Error('friend_request_not_found');
    this.store.removeFriendRequest(other.id, account.id);
    this.store.removeFriendRequest(account.id, other.id);
    if (accept) {
      if (this.listFriends(account).length >= 200 && !this._isMutualFriend(account.id, other.id)) {
        throw new Error('friend_list_full');
      }
      this.store.addFriend(account.id, other.id);
      this.store.addFriend(other.id, account.id);
    } else {
      // Rejecting also clears the legacy one-way row that represented the
      // old client's un-notified "add".
      this.store.removeFriend(other.id, account.id);
      this.store.removeFriend(account.id, other.id);
    }
    this._refreshFriends(account);
    this._refreshFriends(other);
    return {
      ...this.friendState(account),
      status: accept ? 'request_accepted' : 'request_rejected',
      other: this._friendPublic(other),
    };
  }

  cancelFriendRequest(account, otherId) {
    const other = this._resolveAccount(otherId);
    if (!other || other.id === account.id) throw new Error('friend_not_found');
    const had = this.store.hasFriendRequest(account.id, other.id)
      || (this.store.hasFriend(account.id, other.id) && !this._isMutualFriend(account.id, other.id));
    if (!had) throw new Error('friend_request_not_found');
    this.store.removeFriendRequest(account.id, other.id);
    this.store.removeFriend(account.id, other.id);
    this._refreshFriends(account);
    this._refreshFriends(other);
    return { ...this.friendState(account), status: 'request_cancelled', other: this._friendPublic(other) };
  }

  removeFriend(account, otherId) {
    const other = this._resolveAccount(otherId);
    if (!other || other.id === account.id) throw new Error('friend_not_found');
    this.store.removeFriend(account.id, other.id);
    this.store.removeFriend(other.id, account.id);
    this.store.removeFriendRequest(account.id, other.id);
    this.store.removeFriendRequest(other.id, account.id);
    this._refreshFriends(account);
    this._refreshFriends(other);
    return { ...this.friendState(account), status: 'friend_removed', other: this._friendPublic(other) };
  }

  listFriends(account) {
    if (!account || account.guest) return [];
    this._refreshFriends(account);
    return [...account.friends]
      .filter((id) => this._isMutualFriend(account.id, id))
      .map((id) => {
        const f = this._loadById(id);
        return f ? this._friendPublic(f) : null;
      }).filter(Boolean);
  }

  /* Party invites: only mutual friends, only into a live server room the
   * inviter is actually in. Invites are short-lived and also returned in
   * friendState/welcome so a reconnecting recipient still sees them. */
  createPartyInvite(account, friendId, roomCode) {
    const friend = this._resolveAccount(friendId);
    if (!friend || friend.id === account.id) throw new Error('friend_not_found');
    if (account.guest || friend.guest) throw new Error('guest_cannot_add_friends');
    if (!this._isMutualFriend(account.id, friend.id)) throw new Error('not_friends');
    const room = this.rooms.get(String(roomCode || '').toUpperCase());
    if (!room || !room.players.has(account.id)) throw new Error('not_in_room');
    if (room.players.has(friend.id)) throw new Error('already_in_party');
    if (room.players.size >= MAX_PLAYERS) throw new Error('room_full');
    const invite = {
      fromId: account.id, toId: friend.id, code: room.code, map: room.map,
      createdAt: this.now(), expiresAt: this.now() + 90_000,
    };
    if (!this.partyInvites.has(friend.id)) this.partyInvites.set(friend.id, new Map());
    this.partyInvites.get(friend.id).set(account.id, invite);
    return { invite: this._partyInvitePublic(invite), other: this._friendPublic(friend) };
  }
  _partyInvitePublic(invite) {
    const from = this._loadById(invite.fromId);
    return {
      from: from ? this._friendPublic(from) : { id: invite.fromId, displayName: 'Friend', playerId: '' },
      code: invite.code, map: invite.map,
      createdAt: invite.createdAt, expiresAt: invite.expiresAt,
    };
  }
  listPartyInvites(account) {
    if (!account || account.guest) return [];
    const byInviter = this.partyInvites.get(account.id);
    if (!byInviter) return [];
    const now = this.now();
    for (const [fromId, invite] of [...byInviter.entries()]) {
      const room = this.rooms.get(invite.code);
      if (invite.expiresAt <= now || !room || !room.players.has(fromId) || room.players.has(account.id)) {
        byInviter.delete(fromId);
      }
    }
    if (!byInviter.size) this.partyInvites.delete(account.id);
    return [...byInviter.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((invite) => this._partyInvitePublic(invite));
  }
  respondPartyInvite(account, fromId, accept = true) {
    const inviter = this._resolveAccount(fromId);
    if (!inviter) throw new Error('party_invite_not_found');
    const invite = this.partyInvites.get(account.id)?.get(inviter.id);
    if (!invite || invite.expiresAt <= this.now()) {
      this.partyInvites.get(account.id)?.delete(inviter.id);
      throw new Error('party_invite_not_found');
    }
    this.partyInvites.get(account.id).delete(inviter.id);
    if (!accept) {
      return { accepted: false, status: 'party_declined', other: this._friendPublic(inviter), code: invite.code };
    }
    const room = this.rooms.get(invite.code);
    if (!room || !room.players.has(inviter.id)) throw new Error('party_invite_expired');
    this.joinRoom(account, invite.code);
    return {
      accepted: true, status: 'party_accepted', other: this._friendPublic(inviter),
      code: invite.code, room,
    };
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

  createRoom(account, { map = 'dust', publicRoom = true } = {}) {
    if (this.rooms.size >= 512) throw new Error('room_capacity');
    const nowMs = this.now();
    if (account._lastCreateAt && nowMs - account._lastCreateAt < 250) throw new Error('create_rate_limit');
    account._lastCreateAt = nowMs;
    let code;
    do { code = Array.from(randomBytes(4), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join(''); } while (this.rooms.has(code));
    const room = {
      code, map: MAPS.has(map) ? map : 'dust', publicRoom: !!publicRoom,
      hostId: account.id, started: false, round: 1, phase: 'lobby', buyUntil: 0, roundStartedAt: 0,
      matchId: randomBytes(6).toString('hex'),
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
    // One live room per account: switching rooms must not leave a ghost host
    // behind in the previous room (it would stay listed forever).
    for (const other of [...this.rooms.values()]) {
      if (other.code !== room.code && other.players.has(account.id)) this.leaveRoom(account, other.code);
    }
    if (!room.players.has(account.id)) {
      const counts = { CT: 0, T: 0 };
      for (const p of room.players.values()) counts[p.team]++;
      const team = counts.CT <= counts.T ? 'CT' : 'T';
      const player = this.newPlayer(account, team, room.players.size);
      // Late joiners wait for the next round instead of spawning mid-fight.
      if (room.started) { player.alive = false; player.waiting = true; }
      room.players.set(account.id, player);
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
      weapon: 'pistol', ammo: WEAPONS.pistol.mag, reloadUntil: 0, weaponState: { pistol: { ammo: WEAPONS.pistol.mag, reloadUntil: 0 } }, lastInputSeq: -1, lastInputAt: this.now(), lastShotAt: 0, lastGrenadeAt: 0, grenades: 0, violations: 0,
      money: START_MONEY, owned: new Set(['pistol']), grenadeInv: { he: 0, flash: 0, smoke: 0, molotov: 0, decoy: 0 },
      waiting: false, shotIds: new Set(), grenadeIds: new Set(), lastViolationAt: 0,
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
    room.roundStartedAt = this.now();
    room.buyUntil = this.now() + BUY_WINDOW_MS;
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

  _violate(player) {
    const now = this.now();
    if (now - (player.lastViolationAt || 0) >= 1000) {
      player.violations++;
      player.lastViolationAt = now;
    }
  }

  /* Server-owned economy: weapons/armor/shield/grenades exist only if
     bought here with server money inside the buy window (or lobby). */
  buy(account, code, item) {
    const { room, player } = this.requirePlayer(account, code);
    const id = String(item || '');
    if (!(id in PRICES)) throw new Error('unknown_item');
    if (room.started && this.now() > room.buyUntil) throw new Error('buy_closed');
    if (!player.alive && room.started) throw new Error('dead_cannot_buy');
    if (WEAPONS[id] && player.owned.has(id)) throw new Error('already_owned');
    if (id === 'armor' && player.armor >= 100) throw new Error('already_owned');
    if (id === 'shield' && player.shield >= 50) throw new Error('already_owned');
    if (GRENADE_CAPS[id] && player.grenadeInv[id] >= GRENADE_CAPS[id]) throw new Error('grenade_cap');
    if (player.money < PRICES[id]) throw new Error('insufficient_funds');
    player.money -= PRICES[id];
    if (WEAPONS[id]) {
      player.owned.add(id);
      player.weaponState[id] = { ammo: WEAPONS[id].mag, reloadUntil: 0 };
    } else if (id === 'armor') player.armor = 100;
    else if (id === 'shield') player.shield = 50;
    else { player.grenadeInv[id]++; player.grenades++; }
    return { item: id, money: player.money };
  }

  _applyDamage(room, attacker, target, damage, zone = 'chest') {
    const shieldDamage = Math.min(target.shield, damage * 0.7);
    target.shield -= shieldDamage; damage -= shieldDamage;
    const armorDamage = Math.min(target.armor, damage * 0.5);
    target.armor -= armorDamage; damage -= armorDamage;
    target.hp = Math.max(0, target.hp - damage);
    let killed = false;
    if (target.hp <= 0 && target.alive) {
      target.alive = false; target.deaths++; attacker.kills++; killed = true;
      attacker.money = Math.min(16000, attacker.money + 300);
      const shooterAccount = this._loadById(attacker.id);
      const victimAccount = this._loadById(target.id);
      if (shooterAccount && !shooterAccount.guest) { shooterAccount.stats.kills++; this.store.addStats(attacker.id, { kills: 1 }); }
      else if (shooterAccount) shooterAccount.stats.kills++;
      if (victimAccount && !victimAccount.guest) { victimAccount.stats.deaths++; this.store.addStats(target.id, { deaths: 1 }); }
      else if (victimAccount) victimAccount.stats.deaths++;
      this.maybeEndRound(room);
    }
    return { damage: Math.round(damage), hp: Math.round(target.hp), shield: Math.round(target.shield), killed, zone };
  }

  /* Server-validated grenade: inventory, rate, dedupe, origin near the
     thrower, speed cap; HE/molotov damage computed here with falloff. */
  grenade(account, code, thrown = {}) {
    const { room, player } = this.requirePlayer(account, code);
    if (!room.started || !player.alive || player.waiting) throw new Error('cannot_throw');
    const type = String(thrown.type || '');
    if (!(type in GRENADE_CAPS)) throw new Error('unknown_grenade');
    const now = this.now();
    if (now - player.lastGrenadeAt < 650) throw new Error('grenade_rate');
    const gid = String(thrown.gid || '').slice(0, 48);
    if (gid && player.grenadeIds.has(gid)) return { hit: false, reason: 'replay' };
    if (!player.grenadeInv[type]) throw new Error('no_grenade');
    const ox = clamp(thrown.x, -36, 36, player.x), oy = clamp(thrown.y, 0, 8, 1.4), oz = clamp(thrown.z, -30, 30, player.z);
    if (Math.hypot(ox - player.x, oz - player.z) > 3.5) { this._violate(player); return { hit: false, reason: 'origin' }; }
    const vx = clamp(thrown.vx, -24, 24), vy = clamp(thrown.vy, -14, 20), vz = clamp(thrown.vz, -24, 24);
    if (Math.hypot(vx, vy, vz) > 24) { this._violate(player); return { hit: false, reason: 'velocity' }; }
    player.grenadeInv[type]--; player.grenades = Math.max(0, player.grenades - 1);
    player.lastGrenadeAt = now;
    if (gid) { player.grenadeIds.add(gid); if (player.grenadeIds.size > 64) player.grenadeIds.delete(player.grenadeIds.values().next().value); }
    const spec = GRENADE_DAMAGE[type];
    const hits = [];
    if (spec) {
      // Detonation approximated at the claimed origin's landing is beyond
      // this core; damage is evaluated around the throw origin + velocity
      // * fuse, bounded to the arena. Clients render the real arc.
      const fuse = clamp(thrown.fuse, 0.05, 3, 1.6);
      const cx = clamp(ox + vx * fuse * 0.55, -32, 32), cz = clamp(oz + vz * fuse * 0.55, -26, 26);
      const colliders = this.collidersByMap?.[room.map];
      for (const target of room.players.values()) {
        if (!target.alive || target.team === player.team) continue;
        const dist = Math.hypot(target.x - cx, target.z - cz);
        if (dist > spec.radius) continue;
        let damage = spec.damage * Math.max(0, 1 - dist / spec.radius);
        if (colliders && segmentBlocked(colliders, cx, 1, cz, target.x, 1, target.z)) damage *= 0.25;
        if (damage >= 1) hits.push({ targetId: target.id, ...this._applyDamage(room, player, target, damage, 'utility') });
      }
    }
    return { hit: hits.length > 0, type, hits };
  }

  applyInput(account, code, input = {}) {
    const { room, player } = this.requirePlayer(account, code);
    if (!room.started || !player.alive) return player;
    const seq = Math.floor(clamp(input.seq, 0, Number.MAX_SAFE_INTEGER, -1));
    if (seq <= player.lastInputSeq) return player;
    if (player.lastInputSeq >= 0 && seq - player.lastInputSeq > 10000) { this._violate(player); return player; }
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
    // Turn-rate cap: view cannot snap faster than a fast flick allows.
    const wantedYaw = clamp(input.yaw, -Math.PI * 2, Math.PI * 2, player.yaw);
    let yawDelta = ((wantedYaw - player.yaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    const maxTurn = 14 * Math.max(dt, 1 / 60) + 0.6;
    if (Math.abs(yawDelta) > maxTurn) { yawDelta = Math.sign(yawDelta) * maxTurn; this._violate(player); }
    player.yaw += yawDelta;
    player.pitch = clamp(input.pitch, -1.5, 1.5, player.pitch);
    player.crouch = !!input.crouch;
    player.lean = clamp(input.lean, -1, 1);
    if (WEAPONS[input.weapon] && input.weapon !== player.weapon && !player.owned.has(input.weapon)) {
      this._violate(player); // unowned weapon claim: ignored, never granted
    } else if (WEAPONS[input.weapon] && input.weapon !== player.weapon) {
      // Per-weapon magazine state: switching away and back can never refill.
      player.weaponState ||= {};
      player.weaponState[player.weapon] = { ammo: player.ammo, reloadUntil: player.reloadUntil };
      player.weapon = input.weapon;
      const saved = player.weaponState[player.weapon] ||= { ammo: WEAPONS[player.weapon].mag, reloadUntil: 0 };
      player.ammo = saved.ammo;
      player.reloadUntil = saved.reloadUntil;
    }
    if (input.reload && player.ammo < WEAPONS[player.weapon].mag && now >= player.reloadUntil) {
      player.reloadUntil = now + WEAPONS[player.weapon].reloadMs;
    }
    if (player.reloadUntil && now >= player.reloadUntil) {
      player.ammo = WEAPONS[player.weapon].mag;
      player.reloadUntil = 0;
    }
    if (player.weaponState) player.weaponState[player.weapon] = { ammo: player.ammo, reloadUntil: player.reloadUntil };
    return player;
  }

  shoot(account, code, shot = {}) {
    const { room, player } = this.requirePlayer(account, code);
    if (!room.started || !player.alive || player.waiting) throw new Error('cannot_shoot');
    const shotId = String(shot.shotId || '').slice(0, 48);
    if (shotId && player.shotIds.has(shotId)) return { hit: false, reason: 'replay' };
    const weapon = WEAPONS[player.weapon] || WEAPONS.pistol;
    const now = this.now();
    if (now - player.lastShotAt < weapon.intervalMs) throw new Error('fire_rate');
    if (player.reloadUntil && now < player.reloadUntil) throw new Error('reloading');
    if (player.reloadUntil && now >= player.reloadUntil) { player.ammo = weapon.mag; player.reloadUntil = 0; }
    if (player.ammo <= 0) throw new Error('empty_mag');
    player.lastShotAt = now;
    player.ammo--;
    if (shotId) { player.shotIds.add(shotId); if (player.shotIds.size > 128) player.shotIds.delete(player.shotIds.values().next().value); }
    if (player.weaponState) player.weaponState[player.weapon] = { ammo: player.ammo, reloadUntil: player.reloadUntil };
    const target = room.players.get(String(shot.targetId || ''));
    if (!target || !target.alive || target.waiting || target.team === player.team) return { hit: false };
    const dx = target.x - player.x; const dz = target.z - player.z;
    const dist = Math.hypot(dx, dz);
    if (dist > weapon.range) return { hit: false, reason: 'range' };
    const aimYaw = clamp(shot.yaw, -Math.PI * 2, Math.PI * 2, player.yaw);
    // The claimed shot direction must agree with the server-tracked view;
    // a modified client cannot snap-aim at a target it is not facing.
    const viewDelta = Math.abs(((aimYaw - player.yaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
    if (viewDelta > 0.35) { this._violate(player); return { hit: false, reason: 'aim_mismatch' }; }
    const targetYaw = Math.atan2(dx, dz);
    let angle = Math.abs(((aimYaw - targetYaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
    const tolerance = Math.atan2(0.55, Math.max(1, dist)) + 0.025;
    if (angle > tolerance) return { hit: false, reason: 'miss' };
    const zoneHeights = { head: 1.62, chest: 1.28, stomach: 1.02, arm: 1.22, leg: 0.55 };
    const zoneName = ['head', 'chest', 'stomach', 'arm', 'leg'].includes(shot.zone) ? shot.zone : 'chest';
    const eyeY = (player.y || 0) + (player.crouch ? 1.12 : 1.62);
    const targetPitch = Math.atan2(((target.y || 0) + zoneHeights[zoneName]) - eyeY, Math.max(0.5, dist));
    const aimPitch = clamp(shot.pitch, -1.5, 1.5, player.pitch);
    if (Math.abs(aimPitch - targetPitch) > Math.atan2(0.55, Math.max(1, dist)) + 0.04) {
      return { hit: false, reason: 'miss' };
    }
    const zone = zoneName;
    const colliders = this.collidersByMap?.[room.map];
    if (colliders && segmentBlocked(
      colliders, player.x, eyeY, player.z,
      target.x, (target.y || 0) + zoneHeights[zoneName], target.z)) {
      return { hit: false, reason: 'los' };
    }
    const zoneMul = zone === 'head' ? weapon.head : zone === 'stomach' ? 0.92 : zone === 'arm' ? 0.72 : zone === 'leg' ? 0.75 : 1;
    const falloff = dist <= weapon.falloffStart ? 1 : Math.max(weapon.falloffMin, Math.min(1, 1 - (dist - weapon.falloffStart) / Math.max(1, weapon.falloffRange)));
    const damage = weapon.damage * zoneMul * falloff;
    const result = this._applyDamage(room, player, target, damage, zone);
    return { hit: true, ...result };
  }

  maybeEndRound(room) {
    const alive = { CT: 0, T: 0 };
    for (const p of room.players.values()) if (p.alive) alive[p.team]++;
    if (alive.CT && alive.T) return;
    const winner = alive.CT ? 'CT' : 'T';
    room.score[winner]++; room.phase = 'roundEnd';
    for (const p of room.players.values()) {
      p.money = Math.min(16000, p.money + (p.team === winner ? 2400 : 1400));
    }
    setTimeout(() => {
      if (!this.rooms.has(room.code)) return;
      room.round++; room.phase = 'live';
      room.roundStartedAt = this.now();
      room.buyUntil = this.now() + BUY_WINDOW_MS;
      let slot = 0;
      for (const p of room.players.values()) {
        const keep = {
          ready: true, kills: p.kills, deaths: p.deaths, money: p.money,
          owned: p.owned, grenadeInv: p.grenadeInv, grenades: p.grenades,
          armor: p.alive ? p.armor : 0, shield: p.alive ? p.shield : 0,
          weapon: p.alive ? p.weapon : 'pistol', weaponState: p.weaponState,
          violations: p.violations,
        };
        Object.assign(p, this.newPlayer(this._loadById(p.id) || { id: p.id, displayName: p.name }, p.team, slot++), keep);
        p.ammo = (p.weaponState[p.weapon] || { ammo: WEAPONS[p.weapon].mag }).ammo;
      }
    }, 3000).unref?.();
  }

  snapshot(room) {
    return {
      code: room.code, map: room.map, hostId: room.hostId, started: room.started, publicRoom: !!room.publicRoom, max: MAX_PLAYERS, matchId: room.matchId || '',
      phase: room.phase, round: room.round, score: { ...room.score },
      buyMsLeft: Math.max(0, (room.buyUntil || 0) - this.now()), losEnforced: !!this.collidersByMap?.[room.map],
      players: [...room.players.values()].map((p) => ({
        id: p.id, playerId: p.playerId || '', name: p.name, team: p.team, ready: p.ready, connected: p.connected,
        x: +p.x.toFixed(3), y: p.y, z: +p.z.toFixed(3), vx: +p.vx.toFixed(2), vz: +p.vz.toFixed(2),
        yaw: +p.yaw.toFixed(3), pitch: +p.pitch.toFixed(3), hp: Math.round(p.hp), armor: Math.round(p.armor),
        shield: Math.round(p.shield), alive: p.alive, kills: p.kills, deaths: p.deaths, weapon: p.weapon,
        crouch: !!p.crouch, lean: p.lean || 0, ammo: p.ammo, reloading: !!(p.reloadUntil && this.now() < p.reloadUntil),
        money: p.money, ownedWeapons: [...p.owned], grenadeInv: { ...p.grenadeInv }, waiting: !!p.waiting,
      })),
    };
  }

  publicRooms() {
    return [...this.rooms.values()].filter((r) => r.publicRoom).map((r) => ({
      code: r.code, map: r.map, players: r.players.size, max: MAX_PLAYERS, started: r.started,
    }));
  }
}
