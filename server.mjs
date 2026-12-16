/* DULA STRIKE free-online server (Railway-ready, not deployed by this code).
 *
 * HTTP:  GET /health, GET /ready, GET /rooms,
 *        POST /auth/register | /auth/login | /auth/guest
 * WS:    /ws — first message must be { k:'auth', token } (token never travels
 *        in the URL, so it cannot leak into proxy/access logs). A legacy
 *        ?token= query is still accepted for old clients.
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
const clients = new Map(); // ws -> {account, roomCode, sent, resetAt}

const allowedOrigins = String(env.DULA_ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
function corsHeaders(req) {
  const origin = req.headers.origin || '';
  const allowed = !production || allowedOrigins.includes(origin) || allowedOrigins.includes('*');
  return {
    'access-control-allow-origin': allowed && origin ? origin : (production ? 'null' : '*'),
    'access-control-allow-headers': 'content-type,authorization',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    vary: 'origin',
  };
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
  req.on('data', (chunk) => {
    data += chunk;
    if (data.length > MAX_PACKET_BYTES) { reject(new Error('too_large')); req.destroy(); }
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
  ok: true, service: 'dula-strike-free-online', version: 2,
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
      if (!authAllowed(req)) return json(req, res, 429, { error: 'rate_limit' });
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
  wss.handleUpgrade(req, socket, head, (ws) => {
    const state = { account: null, roomCode: '', sent: 0, resetAt: Date.now() + 1000 };
    clients.set(ws, state);
    const legacy = core.authenticate(url.searchParams.get('token'));
    if (legacy) welcome(ws, legacy);
    else state.authTimer = setTimeout(() => { try { ws.close(4401, 'auth_timeout'); } catch { /* gone */ } }, 5000);
    ws.on('message', (raw) => handle(ws, raw));
    ws.on('close', () => {
      clearTimeout(state.authTimer);
      const c = clients.get(ws);
      clients.delete(ws);
      if (c?.account) {
        const stillConnected = [...clients.values()].some((x) => x.account?.id === c.account.id);
        if (c.roomCode) { core.leaveRoom(c.account, c.roomCode); broadcastRoom(c.roomCode); }
        if (!stillConnected) { core.setOffline(c.account); notifyFriends(c.account); }
      }
    });
  });
});

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function welcome(ws, account) {
  const c = clients.get(ws);
  if (!c) return;
  clearTimeout(c.authTimer);
  c.account = account;
  core.setPresence(account, 'online');
  send(ws, { k: 'welcome', user: core.publicUser(account), rooms: core.publicRooms(), friends: core.listFriends(account) });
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
    const theirs = c.account.friends && c.account.friends.has(account.id);
    if (friendIds.has(c.account.id) || theirs) send(ws, packet);
  }
}
function broadcastRoom(code) {
  const room = core.rooms.get(code);
  if (!room) return;
  const snap = { k: 'snapshot', room: core.snapshot(room), ts: Date.now() };
  for (const [ws, c] of clients) if (c.roomCode === code) send(ws, snap);
}
function handle(ws, raw) {
  const c = clients.get(ws);
  if (!c) return;
  const now = Date.now();
  if (now > c.resetAt) { c.sent = 0; c.resetAt = now + 1000; }
  if (++c.sent > 90) return send(ws, { k: 'error', error: 'rate_limit' });
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return send(ws, { k: 'error', error: 'bad_json' }); }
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
      case 'input': core.applyInput(c.account, c.roomCode, msg); return;
      case 'shoot': send(ws, { k: 'shot', ...core.shoot(c.account, c.roomCode, msg) }); return broadcastRoom(c.roomCode);
      case 'friend': return send(ws, { k: 'friends', friends: core.addFriend(c.account, msg.friendId) });
      case 'friends': return send(ws, { k: 'friends', friends: core.listFriends(c.account) });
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

const tick = setInterval(() => {
  for (const room of core.rooms.values()) if (room.started) broadcastRoom(room.code);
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
