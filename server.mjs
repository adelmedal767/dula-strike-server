/* DULA STRIKE free-online server (Railway-ready, not deployed by this code).
 *
 * HTTP:  GET /health, GET /ready, GET /rooms,
 *        POST /auth/register | /auth/login | /auth/guest
 * WS:    /ws — first message must be { k:'auth', token } (token never travels
 *        in the URL, so it cannot leak into proxy/access logs; the legacy
 *        ?token= query was removed in v1.6 for exactly that reason).
 *
 * Environment (names only; values live in the Railway dashboard):
 *   PORT                      injected by Railway
 *   DULA_ONLINE_SECRET        REQUIRED in production, >= 32 random chars
 *   DULA_DB_DRIVER            sqlite (production) | memory (local only)
 *   DULA_DB_PATH              optional; defaults to <volume>/dula-strike.sqlite
 *   RAILWAY_VOLUME_MOUNT_PATH injected by Railway when a Volume is attached
 *   DULA_ALLOWED_ORIGINS      comma list, e.g. the game site origin(s)
 *   DULA_ALLOW_EPHEMERAL_DB   "1" only for a throwaway smoke test
 */
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { FreeOnlineCore, MAX_PACKET_BYTES } from './core.mjs';
import { createAccountStore } from './store.mjs';

const env = process.env;
const production = env.NODE_ENV === 'production' || !!env.RAILWAY_ENVIRONMENT_NAME || !!env.RAILWAY_ENVIRONMENT;
const port = Number(env.PORT || 8787);

const secret = env.DULA_ONLINE_SECRET || '';
if (production && secret.length < 32) {
  console.error('FATAL: set DULA_ONLINE_SECRET (32+ random chars) in the Railway service variables.');
  process.exit(1);
}
let store;
try {
  store = createAccountStore(env);
} catch (e) {
  console.error(`FATAL: durable storage not configured: ${e.message}`);
  console.error('Attach a Railway Volume (mount path /data) and set DULA_DB_DRIVER=sqlite, or see server/free-online/README.md.');
  process.exit(1);
}
const core = new FreeOnlineCore({ secret: secret || undefined, store });
const startedAt = Date.now();
const clients = new Map();
const pendingLeaves = new Map(); // accountId -> timer (reconnect grace) // ws -> {account, roomCode, sent, resetAt}

const allowedOrigins = String(env.DULA_ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
/* First-party app shells do not have a normal web origin:
 * - Electron/Tauri desktop loads the game from file:// (the WebSocket
 *   handshake sends Origin: file://; fetch sends the opaque Origin: null).
 * - Capacitor uses capacitor://localhost / https://localhost.
 * - Tauri uses tauri://localhost / https://tauri.localhost.
 * These must work even when DULA_ALLOWED_ORIGINS only lists the Surge site,
 * otherwise account creation succeeds over HTTP and the live WebSocket is
 * destroyed, which the client used to misreport as "Server unreachable".
 * Auth is a bearer token sent in the first WS message / POST body, never a
 * cookie, so allowing these shell origins does not create a CSRF session. */
const FIRST_PARTY_APP_ORIGINS = new Set([
  'null', 'file://',
  'capacitor://localhost', 'ionic://localhost',
  'https://localhost', 'http://localhost',
  'tauri://localhost', 'https://tauri.localhost',
  'app://.', 'app://dula-strike',
  'https://itch.io', 'https://html-classic.itch.zone',
]);
function isAllowedOrigin(origin) {
  if (!production || !origin) return true;
  if (!allowedOrigins.length || allowedOrigins.includes('*')) return true;
  if (allowedOrigins.includes(origin) || FIRST_PARTY_APP_ORIGINS.has(origin)) return true;
  // Local development / preview servers on any port.
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
function corsHeaders(req) {
  const origin = req.headers.origin || '';
  const headers = {
    'access-control-allow-headers': 'content-type,authorization',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    vary: 'origin',
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['access-control-allow-origin'] = origin;
  } else if (!origin && !production) {
    headers['access-control-allow-origin'] = '*';
  }
  // Disallowed origins get no ACAO header at all; returning the literal
  // string "null" for them only masked the real desktop-origin bug.
  return headers;
}
const json = (req, res, status, body) => {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json', 'content-length': Buffer.byteLength(data),
    'x-content-type-options': 'nosniff', 'cache-control': 'no-store', ...corsHeaders(req),
  });
  res.end(data);
};
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  let bytes = 0;
  req.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > MAX_PACKET_BYTES) { reject(new Error('too_large')); req.destroy(); return; }
    data += chunk;
  });
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad_json')); } });
  req.on('error', reject);
});

const authBuckets = new Map();
function authAllowed(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const bucket = authBuckets.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + 60_000; }
  bucket.count++;
  authBuckets.set(ip, bucket);
  if (authBuckets.size > 5000) authBuckets.clear();
  return bucket.count <= 30;
}

const healthBody = () => ({
  ok: true, service: 'dula-strike-free-online', version: 5,
  uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
  rooms: core.rooms.size, players: [...clients.values()].filter((c) => c.account).length,
  queued: core.queue.length,
  db: store.kind, persistent: !!store.persistent,
});

const http = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders(req)); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/health') return json(req, res, 200, healthBody());
    if (req.method === 'GET' && url.pathname === '/ready') {
      let dbOk = false;
      try { dbOk = store.ping(); } catch { dbOk = false; }
      return json(req, res, dbOk ? 200 : 503, { ...healthBody(), ok: dbOk, ready: dbOk });
    }
    if (req.method === 'GET' && url.pathname === '/rooms') return json(req, res, 200, { rooms: core.publicRooms() });
    if (req.method === 'POST' && ['/auth/register', '/auth/login', '/auth/guest'].includes(url.pathname)) {
      if (!authAllowed(req)) {
        res.setHeader('retry-after', '60');
        return json(req, res, 429, { error: 'rate_limit' });
      }
      const body = await readBody(req);
      const session = url.pathname.endsWith('register') ? core.register(body)
        : url.pathname.endsWith('login') ? core.login(body)
          : core.guest(body.displayName);
      return json(req, res, 200, session);
    }
    return json(req, res, 404, { error: 'not_found' });
  } catch (e) {
    const status = e.message === 'too_large' ? 413 : 400;
    return json(req, res, status, { error: e.message || 'bad_request' });
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PACKET_BYTES });
http.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') return socket.destroy();
  // Browser/app-shell origin gate in production. Electron file:// and the
  // other first-party shells above are allowed; unknown web origins are not.
  if (production && req.headers.origin && !isAllowedOrigin(req.headers.origin)) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    const state = { account: null, roomCode: '', sent: 0, resetAt: Date.now() + 1000, kindBuckets: {} };
    clients.set(ws, state);
    state.authTimer = setTimeout(() => { try { ws.close(4401, 'auth_timeout'); } catch { /* gone */ } }, 5000);
    ws.on('message', (raw) => handle(ws, raw));
    ws.on('close', () => {
      clearTimeout(state.authTimer);
      const c = clients.get(ws);
      clients.delete(ws);
      if (c?.account) {
        const stillConnected = [...clients.values()].some((x) => x.account?.id === c.account.id);
        if (c.roomCode && !stillConnected) {
          // Reconnect grace: a dropped socket mid-match must not eject the
          // player from the room. Membership is held 30 s; welcome()
          // restores it if the client reconnects in time.
          const room = core.rooms.get(c.roomCode);
          if (room?.started && room.players.has(c.account.id)) {
            const account = c.account, code = c.roomCode;
            clearTimeout(pendingLeaves.get(account.id));
            pendingLeaves.set(account.id, setTimeout(() => {
              pendingLeaves.delete(account.id);
              const back = [...clients.values()].some((x) => x.account?.id === account.id);
              if (!back) { core.leaveRoom(account, code); broadcastRoom(code); }
            }, 30000));
          } else {
            core.leaveRoom(c.account, c.roomCode); broadcastRoom(c.roomCode);
          }
        }
        if (!stillConnected) { core.setOffline(c.account); notifyFriends(c.account); }
      }
    });
  });
});

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function friendPacket(account, extra = {}) {
  const state = core.friendState(account);
  return {
    k: 'friends', friends: state.friends,
    friendRequests: { incoming: state.incoming, outgoing: state.outgoing },
    partyInvites: state.partyInvites, ...extra,
  };
}
function sendFriendState(ws, account, extra = {}) { send(ws, friendPacket(account, extra)); }
function notifyAccount(accountId, packet) {
  for (const [ws, c] of clients) if (c.account?.id === accountId) send(ws, packet);
}
function notifyFriendState(accountId, extra = {}) {
  const account = core._loadById(accountId);
  if (account) notifyAccount(accountId, friendPacket(account, extra));
}
function welcome(ws, account) {
  const c = clients.get(ws);
  if (!c) return;
  clearTimeout(c.authTimer);
  c.account = account;
  clearTimeout(pendingLeaves.get(account.id));
  pendingLeaves.delete(account.id);
  core.setPresence(account, 'online');
  // Restore room membership after a mid-match reconnect.
  for (const room of core.rooms.values()) {
    if (room.players.has(account.id)) { c.roomCode = room.code; break; }
  }
  const friendState = core.friendState(account);
  send(ws, {
    k: 'welcome', user: core.publicUser(account), rooms: core.publicRooms(),
    friends: friendState.friends, friendRequests: {
      incoming: friendState.incoming, outgoing: friendState.outgoing,
    }, partyInvites: friendState.partyInvites,
  });
  if (c.roomCode) {
    const room = core.rooms.get(c.roomCode);
    if (room) send(ws, { k: 'room', room: core.snapshot(room) });
  }
  notifyFriends(account);
}
function notifyFriends(account) {
  const presence = core.presenceOf(account.id);
  const packet = {
    k: 'presence', userId: account.id, playerId: account.playerId || '',
    status: presence.status, room: presence.room,
  };
  const friendIds = new Set(core.listFriends(account).map((f) => f.id));
  for (const [ws, c] of clients) {
    if (!c.account || c.account.id === account.id) continue;
    if (friendIds.has(c.account.id)) send(ws, packet);
  }
}
function broadcastRoom(code) {
  const room = core.rooms.get(code);
  if (!room) return;
  const snap = { k: 'snapshot', room: core.snapshot(room), ts: Date.now() };
  for (const [ws, c] of clients) if (c.roomCode === code) send(ws, snap);
}
function checkViolations(ws, c) {
  const room = core.rooms.get(c.roomCode);
  const player = room?.players.get(c.account?.id);
  if (player && player.violations >= 30) {
    try { ws.close(4403, 'violations'); } catch { /* gone */ }
  }
}
function handle(ws, raw) {
  const c = clients.get(ws);
  if (!c) return;
  const now = Date.now();
  if (now > c.resetAt) { c.sent = 0; c.resetAt = now + 1000; }
  if (++c.sent > 90) return send(ws, { k: 'error', error: 'rate_limit' });
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return send(ws, { k: 'error', error: 'bad_json' }); }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.k !== 'string') {
    return send(ws, { k: 'error', error: 'bad_packet' });
  }
  // Per-kind ceilings on top of the global socket budget.
  const KIND_LIMIT = { input: 40, shoot: 20, buy: 10, grenade: 4, create: 4, join: 8, quick: 8, friend: 10, friendRequest: 10, friendRespond: 10, friendCancel: 10, friendRemove: 10, partyInvite: 10, partyRespond: 10, game: 90, presence: 10, ping: 10 };
  const kindLimit = KIND_LIMIT[msg.k] ?? 20;
  const bucket = c.kindBuckets[msg.k] || { count: 0, resetAt: now + 1000 };
  if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + 1000; }
  c.kindBuckets[msg.k] = bucket;
  if (++bucket.count > kindLimit) return send(ws, { k: 'error', error: 'rate_limit' });
  if (!c.account) {
    if (msg.k === 'auth') {
      const account = core.authenticate(msg.token);
      if (!account) { send(ws, { k: 'error', error: 'invalid_token' }); return ws.close(4401, 'invalid_token'); }
      return welcome(ws, account);
    }
    return send(ws, { k: 'error', error: 'auth_required' });
  }
  try {
    let room;
    switch (msg.k) {
      case 'create': room = core.createRoom(c.account, msg); c.roomCode = room.code; break;
      case 'join': room = core.joinRoom(c.account, msg.code); c.roomCode = room.code; break;
      case 'quick': {
        const result = core.queueMatch(c.account, msg);
        if (result.room) {
          room = result.room;
          for (const [peerWs, peer] of clients) {
            if (peer.account && room.players.has(peer.account.id) && peer.roomCode !== room.code) {
              peer.roomCode = room.code;
              send(peerWs, { k: 'room', room: core.snapshot(room), matched: true });
            }
          }
          c.roomCode = room.code;
        } else return send(ws, { k: 'queued', position: result.position });
        break;
      }
      case 'cancelQueue': return send(ws, { k: 'queueCancelled', ...core.cancelQueue(c.account) });
      case 'team': room = core.setTeam(c.account, c.roomCode, msg.team); break;
      case 'ready': room = core.setReady(c.account, c.roomCode, msg.ready); break;
      case 'start': room = core.startRoom(c.account, c.roomCode); break;
      case 'input': core.applyInput(c.account, c.roomCode, msg); return checkViolations(ws, c);
      case 'buy': send(ws, { k: 'bought', ...core.buy(c.account, c.roomCode, msg.item) }); broadcastRoom(c.roomCode); return;
      case 'grenade': send(ws, { k: 'grenadeResult', ...core.grenade(c.account, c.roomCode, msg) }); broadcastRoom(c.roomCode); return checkViolations(ws, c);
      case 'shoot': send(ws, { k: 'shot', ...core.shoot(c.account, c.roomCode, msg) }); broadcastRoom(c.roomCode); return checkViolations(ws, c);
      case 'friend':
      case 'friendRequest': {
        const result = core.requestFriend(c.account, msg.friendId);
        sendFriendState(ws, c.account, { status: result.status, other: result.other });
        if (result.status === 'request_sent') {
          notifyAccount(result.other.id, {
            k: 'friendRequest', from: core.publicUser(c.account),
          });
          notifyFriendState(result.other.id, { status: 'request_received', other: core.publicUser(c.account) });
        } else if (result.status === 'request_accepted') {
          notifyAccount(result.other.id, {
            k: 'friendRequestResult', status: result.status, from: core.publicUser(c.account),
          });
          notifyFriendState(result.other.id, { status: result.status, other: core.publicUser(c.account) });
          notifyFriends(c.account);
          const otherAccount = core._loadById(result.other.id);
          if (otherAccount) notifyFriends(otherAccount);
        }
        return;
      }
      case 'friendRespond': {
        const result = core.respondFriendRequest(c.account, msg.friendId, msg.accept !== false);
        sendFriendState(ws, c.account, { status: result.status, other: result.other });
        notifyAccount(result.other.id, {
          k: 'friendRequestResult', status: result.status, from: core.publicUser(c.account),
        });
        notifyFriendState(result.other.id, { status: result.status, other: core.publicUser(c.account) });
        notifyFriends(c.account);
        const otherAccount = core._loadById(result.other.id);
        if (otherAccount) notifyFriends(otherAccount);
        return;
      }
      case 'friendCancel': {
        const result = core.cancelFriendRequest(c.account, msg.friendId);
        sendFriendState(ws, c.account, { status: result.status, other: result.other });
        notifyFriendState(result.other.id, { status: result.status, other: core.publicUser(c.account) });
        return;
      }
      case 'friendRemove': {
        const result = core.removeFriend(c.account, msg.friendId);
        sendFriendState(ws, c.account, { status: result.status, other: result.other });
        notifyFriendState(result.other.id, { status: result.status, other: core.publicUser(c.account) });
        return;
      }
      case 'partyInvite': {
        const result = core.createPartyInvite(c.account, msg.friendId, c.roomCode);
        send(ws, { k: 'partyInviteSent', invite: result.invite, other: result.other });
        sendFriendState(ws, c.account, { status: 'party_invite_sent', other: result.other });
        notifyAccount(result.other.id, {
          k: 'partyInvite', invite: result.invite, from: core.publicUser(c.account),
        });
        notifyFriendState(result.other.id, { status: 'party_invite_received', other: core.publicUser(c.account) });
        return;
      }
      case 'partyRespond': {
        const result = core.respondPartyInvite(c.account, msg.fromId, msg.accept !== false);
        notifyAccount(result.other.id, {
          k: 'partyInviteResult', status: result.status, accepted: result.accepted,
          from: core.publicUser(c.account), code: result.code,
        });
        notifyFriendState(result.other.id, { status: result.status, other: core.publicUser(c.account) });
        if (result.accepted && result.room) {
          c.roomCode = result.room.code;
          send(ws, { k: 'room', room: core.snapshot(result.room), partyAccepted: true });
          broadcastRoom(result.room.code);
          notifyFriends(c.account);
        }
        sendFriendState(ws, c.account, { status: result.status, other: result.other });
        return;
      }
      case 'game': {
        // Gameplay relay for server rooms/party/quick match. This removes
        // the public MQTT dependency for server matches. Identity fields are
        // overwritten from the authenticated room membership; gameplay is
        // still host-relayed, not full authoritative anti-cheat.
        const room = c.roomCode ? core.rooms.get(c.roomCode) : null;
        const member = room?.players.get(c.account.id);
        const packet = msg.packet;
        const allowed = new Set([
          'hi', 'ready', 'team', 'start', 'assign', 'syncRequest', 'snap', 'me',
          'hit', 'hitAck', 'dead', 'grenade', 'restart', 'round', 'bye', 'shot',
        ]);
        if (!room || !member || !room.started || !packet || typeof packet !== 'object'
          || !allowed.has(packet.k) || JSON.stringify(packet).length > 16384) {
          return send(ws, { k: 'error', error: 'game_packet_rejected' });
        }
        const relay = {
          ...packet,
          id: c.account.id,
          session: c.account.id,
          n: member.name,
          pid: c.account.playerId,
          team: member.team,
          from: room.hostId === c.account.id ? 'host' : 'player',
          map: room.map,
          started: true,
        };
        for (const [peerWs, peer] of clients) {
          if (peerWs !== ws && peer.roomCode === room.code && peer.account) {
            send(peerWs, { k: 'game', packet: relay, fromId: c.account.id });
          }
        }
        return;
      }
      case 'friends': return sendFriendState(ws, c.account);
      case 'presence': {
        const presence = core.setPresence(c.account, msg.status, c.roomCode);
        notifyFriends(c.account);
        return send(ws, { k: 'presence', userId: c.account.id, playerId: c.account.playerId || '', ...presence });
      }
      case 'ping': {
        const cur = core.presenceOf(c.account.id);
        core.setPresence(c.account, cur.status === 'offline' ? 'online' : cur.status, c.roomCode);
        return send(ws, { k: 'pong', ts: msg.ts, serverTs: Date.now() });
      }
      case 'leave': {
        const code = c.roomCode;
        if (code) { core.leaveRoom(c.account, code); c.roomCode = ''; broadcastRoom(code); notifyFriends(c.account); }
        return send(ws, { k: 'left' });
      }
      default: return send(ws, { k: 'error', error: 'unknown_packet' });
    }
    send(ws, { k: 'room', room: core.snapshot(room) });
    broadcastRoom(room.code);
    notifyFriends(c.account);
  } catch (e) { send(ws, { k: 'error', error: e.message || 'bad_request' }); }
}

// Lobby heartbeat only. Broadcasting full room snapshots at 15 Hz during a
// match competed with gameplay packets on the same socket for no benefit:
// clients already receive room state on every lobby change.
let tickCount = 0;
const tick = setInterval(() => {
  tickCount++;
  for (const room of core.rooms.values()) {
    if (!room.started || tickCount % 15 === 0) broadcastRoom(room.code);
  }
}, 1000 / 15);
tick.unref?.();

http.listen(port, '0.0.0.0', () => {
  console.log(`DULA STRIKE free-online listening on ${port} (db=${store.kind}, persistent=${!!store.persistent}, production=${production})`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`${signal}: closing free-online server`);
    for (const ws of clients.keys()) { try { ws.close(1001, 'server_shutdown'); } catch { /* gone */ } }
    http.close(() => { store.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 4000).unref?.();
  });
}
