'use strict';

const http = require('http');
const { Server } = require('socket.io');
const config = require('./config');
const { Store, sanitizeAvatar } = require('./store');
const { issueToken, verifyToken } = require('./auth');
const { Engine, WORD_PAIRS } = require('./engine');
const { stats } = require('./words');

const store = new Store();
const server = http.createServer((req, res) => {
  const started = Date.now();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      service: 'mh-undercover',
      version: '1.0.0',
      uptimeSeconds: Math.round(process.uptime()),
      rooms: engine.rooms.size,
      serverNow: Date.now()
    }));
    return;
  }
  if (req.method === 'GET' && req.url === '/version') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      name: 'MH UNDERCOVER',
      version: '1.0.0',
      apiVersion: 1,
      minClientVersion: 1,
      wordPairs: stats().total,
      categories: config.categories,
      serverNow: Date.now(),
      responseMs: Date.now() - started
    }));
    return;
  }
  if (req.method === 'GET' && req.url === '/privacy') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(
      'MH UNDERCOVER privacy summary\n\n' +
      'Guest profiles store a display name, an optional avatar image you choose, language/theme/audio preferences, ' +
      'friend connections and completed match history. Voice chat is peer-to-peer when enabled, is never recorded or stored. ' +
      'Secret words are delivered only to the owning player and are never included in logs. ' +
      'Deleting your profile removes your stored record at the next maintenance run.\n'
    );
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'NOT_FOUND' }));
});

const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 512 * 1024,
  pingInterval: 20000,
  pingTimeout: 20000
});

const engine = new Engine(store, io);
const ipHits = new Map();
const actionHits = new Map();
const voiceOn = new Map(); // uid -> {enabled, windowStart, frames}

function ipRateLimited(ip) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const hits = (ipHits.get(ip) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  ipHits.set(ip, hits);
  return hits.length > 30;
}

function rateLimited(uid, action) {
  const rule = config.limits.rateLimits[action];
  if (!rule) return false;
  const [max, windowMs] = rule;
  const key = `${uid}:${action}`;
  const now = Date.now();
  const hits = (actionHits.get(key) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  actionHits.set(key, hits);
  return hits.length > max;
}

function userPayload(uid) {
  const user = store.getUser(uid);
  if (!user) return null;
  return {
    uid: user.uid,
    displayName: user.displayName,
    avatar: user.avatar,
    friendCode: user.friendCode,
    language: user.language,
    theme: user.theme,
    audioSettings: user.audioSettings,
    stats: user.aggregateStats
  };
}

function friendPayload(uid) {
  return { ...store.friendState(uid), leaderboard: store.leaderboard(uid) };
}

function reply(cb, result) {
  if (typeof cb !== 'function') return;
  try {
    cb(result);
  } catch (_) {
    /* client ack errors must never crash the server */
  }
}

io.on('connection', (socket) => {
  socket.data.uid = null;
  let uid = null;

  const auth = socket.handshake.auth || {};
  if (auth.uid && auth.token && verifyToken(auth.uid, auth.token) && store.getUser(auth.uid)) {
    uid = auth.uid;
    socket.data.uid = uid;
    engine.attach(uid, socket.id);
    store.updateUser(uid, {});
    socket.emit('auth:ok', { uid, token: auth.token, user: userPayload(uid) });
    socket.emit('friends:state', friendPayload(uid));
  } else if (auth.uid || auth.token) {
    socket.emit('auth:invalid', { reason: 'INVALID_SESSION' });
  }

  socket.on('auth:register', (payload, cb) => {
    if (uid) return reply(cb, { ok: true, uid, token: issueToken(uid), user: userPayload(uid) });
    if (ipRateLimited(socket.handshake.address || 'unknown')) {
      return reply(cb, { ok: false, error: 'RATE_LIMITED' });
    }
    const data = payload || {};
    const user = store.createUser(data.displayName || 'Player', data.language || 'en');
    uid = user.uid;
    socket.data.uid = uid;
    const token = issueToken(uid);
    engine.attach(uid, socket.id);
    socket.emit('auth:ok', { uid, token, user: userPayload(uid) });
    socket.emit('friends:state', friendPayload(uid));
    reply(cb, { ok: true, uid, token, user: userPayload(uid) });
  });

  function requireAuth(cb) {
    if (!uid) {
      reply(cb, { ok: false, error: 'AUTH_REQUIRED' });
      return false;
    }
    return true;
  }

  // ------------------------------------------------------------ profile
  socket.on('profile:update', (payload, cb) => {
    if (!requireAuth(cb)) return;
    if (rateLimited(uid, 'profileUpdate')) return reply(cb, { ok: false, error: 'RATE_LIMITED' });
    const patch = {};
    if (payload && typeof payload.displayName === 'string') {
      const name = payload.displayName.trim();
      if (name.length < config.limits.displayNameMin || name.length > config.limits.displayNameMax) {
        return reply(cb, { ok: false, error: 'INVALID_NAME' });
      }
      patch.displayName = name;
    }
    if (payload && payload.avatar !== undefined) patch.avatar = sanitizeAvatar(payload.avatar);
    if (payload && payload.language !== undefined) patch.language = payload.language;
    if (payload && payload.theme !== undefined) patch.theme = payload.theme;
    if (payload && payload.audioSettings !== undefined) patch.audioSettings = payload.audioSettings;
    const updated = store.updateUser(uid, patch);
    if (!updated) return reply(cb, { ok: false, error: 'AUTH_REQUIRED' });
    const room = engine.roomById(engine.roomOfUid.get(uid));
    if (room) engine.emitState(room);
    reply(cb, { ok: true, user: userPayload(uid) });
  });

  socket.on('profile:delete', (_payload, cb) => {
    if (!requireAuth(cb)) return;
    const room = engine.roomById(engine.roomOfUid.get(uid));
    if (room) return reply(cb, { ok: false, error: 'LEAVE_ROOM_FIRST' });
    store.deleteUser(uid);
    reply(cb, { ok: true });
    socket.disconnect(true);
  });

  // ------------------------------------------------------------ rooms
  socket.on('room:create', (payload, cb) => {
    if (!requireAuth(cb)) return;
    if (rateLimited(uid, 'roomCreate')) return reply(cb, { ok: false, error: 'RATE_LIMITED' });
    const res = engine.createRoom(uid, payload || {});
    reply(cb, res.error ? { ok: false, error: res.error } : { ok: true, room: res.room });
  });

  socket.on('room:join', (payload, cb) => {
    if (!requireAuth(cb)) return;
    if (rateLimited(uid, 'roomJoin')) return reply(cb, { ok: false, error: 'RATE_LIMITED' });
    const res = engine.joinRoom(uid, payload?.code);
    reply(cb, res.error ? { ok: false, error: res.error } : { ok: true, room: res.room });
  });

  socket.on('room:leave', (_payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.leaveRoom(uid));
  });

  socket.on('room:close', (_payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.closeRoom(uid));
  });

  socket.on('room:settings', (payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.updateSettings(uid, payload || {}));
  });

  socket.on('room:ready', (payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.setReady(uid, Boolean(payload?.ready)));
  });

  socket.on('room:kick', (payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.kickPlayer(uid, payload?.uid));
  });

  socket.on('room:invite', (payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.inviteToRoom(uid, payload?.uid));
  });

  // ------------------------------------------------------------ match
  socket.on('match:start', (payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.startMatch(uid, payload || {}));
  });

  socket.on('word:ready', (_payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.revealReady(uid));
  });

  socket.on('turn:complete', (_payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.completeTurn(uid));
  });

  socket.on('discussion:end', (_payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.endDiscussion(uid));
  });

  socket.on('vote:cast', (payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.castVote(uid, payload?.targetUid));
  });

  socket.on('guess:submit', (payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.submitGuess(uid, payload?.word));
  });

  socket.on('match:rematch', (_payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, engine.rematch(uid));
  });

  // ------------------------------------------------------------ voice relay
  socket.on('voice:set', (payload, cb) => {
    if (!requireAuth(cb)) return;
    const room = engine.roomById(engine.roomOfUid.get(uid));
    if (!room) return reply(cb, { ok: false, error: 'NOT_IN_ROOM' });
    const enabled = Boolean(payload?.enabled);
    const existing = voiceOn.get(uid);
    voiceOn.set(uid, { enabled, windowStart: Date.now(), frames: existing?.frames || 0 });
    reply(cb, { ok: true, voiceEnabled: room.settings.voiceEnabled });
  });

  socket.on('voice:frame', (payload, _cb) => {
    if (!uid) return;
    const state = voiceOn.get(uid);
    if (!state || !state.enabled) return;
    const room = engine.roomById(engine.roomOfUid.get(uid));
    if (!room || !room.settings.voiceEnabled) return;
    if (room.match?.phase !== 'DISCUSSION') return;
    const data = payload?.data;
    if (typeof data !== 'string' || data.length < 16 || data.length > 16384) return;
    const now = Date.now();
    if (now - state.windowStart >= 1000) {
      state.windowStart = now;
      state.frames = 0;
    }
    state.frames += 1;
    if (state.frames > 60) return;
    for (const p of room.players) {
      if (p.uid === uid) continue;
      const target = voiceOn.get(p.uid);
      if (!target || !target.enabled) continue;
      engine.emitToUid(p.uid, 'voice:frame', { fromUid: uid, data });
    }
  });

  // ------------------------------------------------------------ friends
  socket.on('friends:get', (_payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, { ok: true, ...friendPayload(uid) });
  });

  socket.on('friend:search', (payload, cb) => {
    if (!requireAuth(cb)) return;
    if (rateLimited(uid, 'friendSearch')) return reply(cb, { ok: false, error: 'RATE_LIMITED' });
    const other = store.findByFriendCode(payload?.code);
    if (!other) return reply(cb, { ok: false, error: 'USER_NOT_FOUND' });
    if (other.uid === uid) return reply(cb, { ok: false, error: 'SELF_FRIEND' });
    reply(cb, {
      ok: true,
      user: {
        uid: other.uid,
        displayName: other.displayName,
        avatar: other.avatar,
        isFriend: store.areFriends(uid, other.uid),
        requestPending: Boolean(store.pendingRequestBetween(uid, other.uid))
      }
    });
  });

  socket.on('friend:request', (payload, cb) => {
    if (!requireAuth(cb)) return;
    if (rateLimited(uid, 'friendRequest')) return reply(cb, { ok: false, error: 'RATE_LIMITED' });
    const res = store.createFriendRequest(uid, payload?.uid);
    if (res.error) return reply(cb, { ok: false, error: res.error });
    engine.emitToUid(payload.uid, 'friends:state', friendPayload(payload.uid));
    engine.emitToUid(payload.uid, 'friend:request:received', {
      from: userPayload(uid) ? { uid, displayName: userPayload(uid).displayName, avatar: userPayload(uid).avatar } : null
    });
    socket.emit('friends:state', friendPayload(uid));
    reply(cb, { ok: true });
  });

  socket.on('friend:respond', (payload, cb) => {
    if (!requireAuth(cb)) return;
    const res = store.respondFriendRequest(payload?.requestId, uid, Boolean(payload?.accept));
    if (res.error) return reply(cb, { ok: false, error: res.error });
    engine.emitToUid(uid, 'friends:state', friendPayload(uid));
    engine.emitToUid(res.request.fromUid, 'friends:state', friendPayload(res.request.fromUid));
    reply(cb, { ok: true });
  });

  socket.on('friend:cancel', (payload, cb) => {
    if (!requireAuth(cb)) return;
    const res = store.cancelFriendRequest(payload?.requestId, uid);
    if (res.error) return reply(cb, { ok: false, error: res.error });
    socket.emit('friends:state', friendPayload(uid));
    reply(cb, { ok: true });
  });

  socket.on('friend:remove', (payload, cb) => {
    if (!requireAuth(cb)) return;
    const res = store.removeFriend(uid, payload?.uid);
    if (res.error) return reply(cb, { ok: false, error: res.error });
    socket.emit('friends:state', friendPayload(uid));
    engine.emitToUid(payload.uid, 'friends:state', friendPayload(payload.uid));
    reply(cb, { ok: true });
  });

  // ------------------------------------------------------------ records
  socket.on('leaderboard:get', (_payload, cb) => {
    if (!requireAuth(cb)) return;
    reply(cb, { ok: true, rows: store.leaderboard(uid) });
  });

  socket.on('history:list', (payload, cb) => {
    if (!requireAuth(cb)) return;
    const limit = Math.min(50, Math.max(1, Number(payload?.limit) || 30));
    const before = Number(payload?.before) || null;
    reply(cb, { ok: true, rows: store.historyFor(uid, limit, before) });
  });

  socket.on('history:detail', (payload, cb) => {
    if (!requireAuth(cb)) return;
    const detail = store.matchDetail(payload?.matchId, uid);
    if (!detail) return reply(cb, { ok: false, error: 'NOT_FOUND' });
    reply(cb, { ok: true, match: detail });
  });

  socket.on('disconnect', () => {
    if (uid) {
      engine.detach(uid, socket.id);
      voiceOn.delete(uid);
    }
  });
});

setInterval(() => {
  engine.cleanup();
  const now = Date.now();
  for (const [key, hits] of actionHits) {
    if (!hits.length || now - hits[hits.length - 1] > 5 * 60 * 1000) actionHits.delete(key);
  }
  for (const [key, hits] of ipHits) {
    if (!hits.length || now - hits[hits.length - 1] > 5 * 60 * 1000) ipHits.delete(key);
  }
}, config.cleanupIntervalMs).unref();

server.listen(config.port, config.host, () => {
  const info = stats();
  console.log(
    `MH UNDERCOVER server v1.0.0 listening on ${config.host}:${config.port} | ` +
    `${info.total} word pairs (${Object.entries(info.byCategory).map(([k, v]) => `${k}:${v}`).join(', ')})`
  );
});

function shutdown() {
  console.log('Shutting down, flushing store...');
  store.flush();
  io.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = { server, io, engine, store, WORD_PAIRS };
