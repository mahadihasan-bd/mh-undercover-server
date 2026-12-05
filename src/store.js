'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readSecret() {
  ensureDir();
  if (process.env.TOKEN_SECRET) return process.env.TOKEN_SECRET;
  if (fs.existsSync(SECRET_FILE)) return fs.readFileSync(SECRET_FILE, 'utf8').trim();
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
  return secret;
}

const emptyDb = () => ({
  version: 1,
  users: {},
  friendRequests: {},
  friendships: {},
  history: [],
  matches: {}
});

class Store {
  constructor() {
    ensureDir();
    this.db = emptyDb();
    this._saveTimer = null;
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(DB_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        this.db = Object.assign(emptyDb(), parsed);
      }
    } catch (err) {
      console.error('[store] failed to load db, starting empty:', err.message);
      this.db = emptyDb();
    }
  }

  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flush();
    }, 400);
  }

  flush() {
    ensureDir();
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.db));
    fs.renameSync(tmp, DB_FILE);
  }

  // ---------- users ----------
  createUser(displayName, language = 'en') {
    let uid;
    do {
      uid = crypto.randomBytes(12).toString('hex');
    } while (this.db.users[uid]);

    let friendCode;
    do {
      friendCode = randomFriendCode();
    } while (this.findByFriendCode(friendCode));

    const user = {
      uid,
      friendCode,
      displayName: sanitizeName(displayName),
      avatar: { type: 'default', id: 'avatar_default_1' },
      language: language === 'bn' ? 'bn' : 'en',
      theme: 'dark',
      audioSettings: { music: 0.6, sfx: 0.8, voice: 0.8, master: true },
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      aggregateStats: { matches: 0, wins: 0, points: 0, eliminations: 0 }
    };
    this.db.users[uid] = user;
    this.save();
    return user;
  }

  getUser(uid) {
    return this.db.users[uid] || null;
  }

  updateUser(uid, patch) {
    const user = this.db.users[uid];
    if (!user) return null;
    if (patch.displayName !== undefined) user.displayName = sanitizeName(patch.displayName);
    if (patch.avatar !== undefined) user.avatar = sanitizeAvatar(patch.avatar);
    if (patch.language !== undefined) user.language = patch.language === 'bn' ? 'bn' : 'en';
    if (patch.theme !== undefined) user.theme = patch.theme === 'light' ? 'light' : 'dark';
    if (patch.audioSettings !== undefined) {
      const a = patch.audioSettings || {};
      user.audioSettings = {
        music: clamp01(a.music, user.audioSettings.music),
        sfx: clamp01(a.sfx, user.audioSettings.sfx),
        voice: clamp01(a.voice, user.audioSettings.voice),
        master: typeof a.master === 'boolean' ? a.master : user.audioSettings.master
      };
    }
    user.lastSeenAt = Date.now();
    this.save();
    return user;
  }

  findByFriendCode(code) {
    const wanted = String(code || '').trim().toUpperCase();
    if (!wanted) return null;
    return Object.values(this.db.users).find((u) => u.friendCode === wanted) || null;
  }

  deleteUser(uid) {
    if (!this.db.users[uid]) return false;
    delete this.db.users[uid];
    for (const [id, req] of Object.entries(this.db.friendRequests)) {
      if (req.fromUid === uid || req.toUid === uid) delete this.db.friendRequests[id];
    }
    for (const [key, friendship] of Object.entries(this.db.friendships)) {
      if (friendship.userA === uid || friendship.userB === uid) delete this.db.friendships[key];
    }
    this.db.history = this.db.history.filter((h) => h.uid !== uid);
    this.save();
    return true;
  }

  publicUser(uid) {    const u = this.getUser(uid);
    if (!u) return null;
    return {
      uid: u.uid,
      displayName: u.displayName,
      avatar: u.avatar,
      friendCode: u.friendCode,
      language: u.language,
      theme: u.theme,
      audioSettings: u.audioSettings,
      stats: u.aggregateStats
    };
  }

  // ---------- friends ----------
  friendKey(a, b) {
    return [a, b].sort().join('|');
  }

  areFriends(a, b) {
    return Boolean(this.db.friendships[this.friendKey(a, b)]);
  }

  pendingRequestBetween(a, b) {
    return Object.values(this.db.friendRequests).find(
      (r) =>
        r.status === 'pending' &&
        ((r.fromUid === a && r.toUid === b) || (r.fromUid === b && r.toUid === a))
    );
  }

  createFriendRequest(fromUid, toUid) {
    if (fromUid === toUid) return { error: 'SELF_FRIEND' };
    if (!this.getUser(toUid)) return { error: 'USER_NOT_FOUND' };
    if (this.areFriends(fromUid, toUid)) return { error: 'ALREADY_FRIENDS' };
    if (this.pendingRequestBetween(fromUid, toUid)) return { error: 'REQUEST_EXISTS' };
    const id = crypto.randomBytes(8).toString('hex');
    const now = Date.now();
    this.db.friendRequests[id] = {
      id,
      fromUid,
      toUid,
      status: 'pending',
      createdAt: now,
      updatedAt: now
    };
    this.save();
    return { request: this.db.friendRequests[id] };
  }

  respondFriendRequest(requestId, uid, accept) {
    const req = this.db.friendRequests[requestId];
    if (!req || req.toUid !== uid || req.status !== 'pending') return { error: 'REQUEST_NOT_FOUND' };
    req.status = accept ? 'accepted' : 'declined';
    req.updatedAt = Date.now();
    if (accept) {
      const key = this.friendKey(req.fromUid, req.toUid);
      this.db.friendships[key] = {
        userA: req.fromUid,
        userB: req.toUid,
        status: 'accepted',
        createdAt: Date.now()
      };
    }
    this.save();
    return { request: req };
  }

  cancelFriendRequest(requestId, uid) {
    const req = this.db.friendRequests[requestId];
    if (!req || req.fromUid !== uid || req.status !== 'pending') return { error: 'REQUEST_NOT_FOUND' };
    delete this.db.friendRequests[requestId];
    this.save();
    return { ok: true };
  }

  removeFriend(uid, otherUid) {
    const key = this.friendKey(uid, otherUid);
    if (!this.db.friendships[key]) return { error: 'NOT_FRIENDS' };
    delete this.db.friendships[key];
    this.save();
    return { ok: true };
  }

  friendsOf(uid) {
    return Object.values(this.db.friendships)
      .filter((f) => f.userA === uid || f.userB === uid)
      .map((f) => (f.userA === uid ? f.userB : f.userA));
  }

  friendState(uid) {
    const friends = this.friendsOf(uid).map((id) => {
      const u = this.getUser(id);
      return u
        ? {
            uid: u.uid,
            displayName: u.displayName,
            avatar: u.avatar,
            stats: u.aggregateStats
          }
        : null;
    }).filter(Boolean);

    const incoming = Object.values(this.db.friendRequests)
      .filter((r) => r.toUid === uid && r.status === 'pending')
      .map((r) => this._requestView(r, uid));
    const outgoing = Object.values(this.db.friendRequests)
      .filter((r) => r.fromUid === uid && r.status === 'pending')
      .map((r) => this._requestView(r, uid));

    return { friends, incoming, outgoing };
  }

  _requestView(r, uid) {
    const otherId = r.fromUid === uid ? r.toUid : r.fromUid;
    const other = this.getUser(otherId);
    return {
      id: r.id,
      fromUid: r.fromUid,
      toUid: r.toUid,
      createdAt: r.createdAt,
      user: other ? { uid: other.uid, displayName: other.displayName, avatar: other.avatar } : null
    };
  }

  leaderboard(uid) {
    const ids = new Set(this.friendsOf(uid));
    ids.add(uid);
    const rows = [...ids]
      .map((id) => {
        const u = this.getUser(id);
        if (!u) return null;
        return {
          uid: u.uid,
          displayName: u.displayName,
          avatar: u.avatar,
          points: u.aggregateStats.points,
          wins: u.aggregateStats.wins,
          matches: u.aggregateStats.matches
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.points - a.points || b.wins - a.wins || a.displayName.localeCompare(b.displayName));

    let rank = 0;
    let prev = null;
    let seen = 0;
    for (const row of rows) {
      seen += 1;
      if (!prev || row.points !== prev.points || row.wins !== prev.wins) rank = seen;
      row.rank = rank;
      prev = row;
    }
    return rows;
  }

  historyFor(uid, limit = 30, before = null) {
    return this.db.history
      .filter((h) => h.uid === uid && (!before || h.playedAt < before))
      .sort((a, b) => b.playedAt - a.playedAt)
      .slice(0, limit);
  }

  matchDetail(matchId, uid) {
    const m = this.db.matches[matchId];
    if (!m) return null;
    if (!m.participants.some((p) => p.uid === uid)) return null;
    return m;
  }

  recordMatch(match) {
    this.db.matches[match.matchId] = match;
    for (const p of match.participants) {
      const user = this.getUser(p.uid);
      if (!user) continue;
      user.aggregateStats.matches += 1;
      if (match.winner === p.side) user.aggregateStats.wins += 1;
      user.aggregateStats.points += p.points;
      this.db.history.push({
        id: crypto.randomBytes(8).toString('hex'),
        uid: p.uid,
        matchId: match.matchId,
        result: match.winner,
        side: p.side,
        points: p.points,
        category: match.category,
        locale: match.locale,
        playerCount: match.participants.length,
        playedAt: match.completedAt,
        durationMs: match.completedAt - match.startedAt
      });
    }
    this.save();
  }
}

function randomFriendCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i += 1) code += alphabet[crypto.randomInt(0, alphabet.length)];
  return code;
}

function sanitizeName(name) {
  let s = String(name || '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
  s = s.replace(/[<>]/g, '');
  if (s.length < 2) s = 'Player';
  return s.slice(0, 20);
}

function sanitizeAvatar(avatar) {
  if (!avatar || typeof avatar !== 'object') return { type: 'default', id: 'avatar_default_1' };
  if (avatar.type === 'image') {
    const data = String(avatar.dataUrl || '');
    if (data.startsWith('data:image/jpeg;base64,') || data.startsWith('data:image/png;base64,')) {
      if (Buffer.byteLength(data, 'utf8') <= 300 * 1024) {
        return { type: 'image', dataUrl: data };
      }
    }
    return { type: 'default', id: 'avatar_default_1' };
  }
  return { type: 'default', id: String(avatar.id || 'avatar_default_1').slice(0, 32) };
}

function clamp01(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

module.exports = { Store, readSecret, sanitizeName, sanitizeAvatar };
