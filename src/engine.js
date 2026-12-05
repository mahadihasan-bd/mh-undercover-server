'use strict';

const crypto = require('crypto');
const config = require('./config');
const { pairsForCategory, pairById, WORD_PAIRS } = require('./words');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PHASE = {
  WAITING: 'WAITING',
  STARTING: 'STARTING',
  WORD_REVEAL: 'WORD_REVEAL',
  CLUE_TURN: 'CLUE_TURN',
  DISCUSSION: 'DISCUSSION',
  VOTING: 'VOTING',
  TIE_REVOTE: 'TIE_REVOTE',
  ROUND_RESULT: 'ROUND_RESULT',
  FINAL_GUESS: 'FINAL_GUESS',
  MATCH_COMPLETE: 'MATCH_COMPLETE',
  CLOSED: 'CLOSED'
};

function makeRoomCode() {
  let code = '';
  for (let i = 0; i < 5; i += 1) code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  return code;
}

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code).trim().toUpperCase()).digest('hex');
}

function shuffle(array) {
  const copy = [...array];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

class Engine {
  constructor(store, io) {
    this.store = store;
    this.io = io;
    this.rooms = new Map(); // roomId -> room
    this.codeIndex = new Map(); // codeHash -> roomId
    this.connections = new Map(); // uid -> Set<socketId>
    this.roomOfUid = new Map(); // uid -> roomId
  }

  // ------------------------------------------------------------------ sockets
  attach(uid, socketId) {
    let set = this.connections.get(uid);
    if (!set) {
      set = new Set();
      this.connections.set(uid, set);
    }
    set.add(socketId);
    const room = this.roomById(this.roomOfUid.get(uid));
    if (room) {
      const player = room.players.find((p) => p.uid === uid);
      if (player) {
        player.connectionState = 'online';
        player.reconnectUntil = null;
        if (room._forfeitTimers && room._forfeitTimers[uid]) {
          clearTimeout(room._forfeitTimers[uid]);
          delete room._forfeitTimers[uid];
        }
        if (player.forfeited && room.status === 'playing') {
          // A forfeited match seat cannot be revived; only pre-forfeit seats can.
          player.connectionState = 'online';
        }
      }
      this.emitState(room);
    }
    return room || null;
  }

  detach(uid, socketId) {
    const set = this.connections.get(uid);
    if (!set) return;
    set.delete(socketId);
    if (set.size > 0) return;
    this.connections.delete(uid);
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room) return;
    const player = room.players.find((p) => p.uid === uid);
    if (!player) return;

    player.connectionState = 'reconnecting';
    player.reconnectUntil = Date.now() + config.reconnectGraceMs;
    this.emitState(room);

    clearTimeout(room._forfeitTimers?.[uid]);
    room._forfeitTimers = room._forfeitTimers || {};
    room._forfeitTimers[uid] = setTimeout(() => {
      this._onGraceExpired(room.id, uid);
    }, config.reconnectGraceMs + 50);
  }

  _onGraceExpired(roomId, uid) {
    const room = this.roomById(roomId);
    if (!room) return;
    const player = room.players.find((p) => p.uid === uid);
    if (!player) return;
    if (this.connections.has(uid)) return;
    delete (room._forfeitTimers || {})[uid];

    if (room.status === 'lobby') {
      if (player.isHost) {
        this._closeRoom(room, 'HOST_LEFT');
      } else {
        this._removePlayer(room, uid);
        this.emitState(room);
      }
      return;
    }

    if (room.status !== 'playing' || !room.match) return;

    // Deterministic disconnect policy: after the 60s grace, the seat forfeits.
    player.forfeited = true;
    player.connectionState = 'offline';
    if (player.isHost) {
      this._closeRoom(room, 'HOST_LOST');
      return;
    }
    const m = room.match;
    m.votes.delete(uid);

    if (m.undercoverUid === uid && m.phase !== PHASE.MATCH_COMPLETE) {
      this._awardRoundPoints(room);
      this._finishMatch(room, 'civilians', 'UNDERCOVER_FORFEIT');
      return;
    }

    if (m.phase === PHASE.CLUE_TURN && m.round.currentTurnUid === uid) {
      m.round.completed.add(uid);
      this._advanceTurn(room);
    } else if (m.phase === PHASE.WORD_REVEAL) {
      m.revealReady.add(uid);
      this._maybeStartClues(room);
    } else if (m.phase === PHASE.VOTING || m.phase === PHASE.TIE_REVOTE) {
      this._maybeTally(room);
    } else if (m.phase === PHASE.FINAL_GUESS && m.finalGuess?.uid === uid) {
      m.finalGuess = null;
      this._finishMatch(room, 'civilians', 'FINAL_GUESS_TIMEOUT');
      return;
    }
    this._checkEliminationWin(room);
    this.emitState(room);
  }

  // ------------------------------------------------------------------ helpers
  roomById(id) {
    return (id && this.rooms.get(id)) || null;
  }

  roomByCode(code) {
    const id = this.codeIndex.get(hashCode(code));
    return this.roomById(id);
  }

  emitToUid(uid, event, payload) {
    const set = this.connections.get(uid);
    if (!set) return;
    for (const socketId of set) this.io.to(socketId).emit(event, payload);
  }

  roomView(room) {
    const m = room.match;
    return {
      id: room.id,
      code: room.code,
      hostUid: room.hostUid,
      status: room.status,
      capacity: config.maxPlayers,
      minPlayers: config.minPlayers,
      createdAt: room.createdAt,
      settings: { ...room.settings },
      players: room.players
        .slice()
        .sort((a, b) => a.seat - b.seat)
        .map((p) => {
          const user = this.store.getUser(p.uid);
          return {
            uid: p.uid,
            seat: p.seat,
            displayName: user ? user.displayName : 'Player',
            avatar: user ? user.avatar : { type: 'default', id: 'avatar_default_1' },
            isHost: p.isHost,
            ready: p.ready,
            connected: p.connectionState === 'online',
            connectionState: p.connectionState,
            reconnectUntil: p.reconnectUntil,
            eliminated: p.isEliminated || p.forfeited,
            forfeited: p.forfeited,
            score: m ? m.scores[p.uid] || 0 : 0
          };
        }),
      serverNow: Date.now()
    };
  }

  matchView(room, uid) {
    if (!room.match) return null;
    const m = room.match;
    const me = room.players.find((p) => p.uid === uid);
    const active = room.players.filter((p) => !p.isEliminated && !p.forfeited);
    const canSeeReveal = m.phase === PHASE.MATCH_COMPLETE;
    const isUndercover = m.undercoverUid === uid;
    const hasAssignment = !me?.forfeited || me;

    let candidates = [];
    if (m.phase === PHASE.VOTING) {
      candidates = active.filter((p) => p.uid !== uid).map((p) => p.uid);
    } else if (m.phase === PHASE.TIE_REVOTE) {
      candidates = m.tiedUids.filter((id) => id !== uid);
    }

    return {
      matchId: m.matchId,
      phase: m.phase,
      roundNumber: m.roundNumber,
      category: m.category,
      pairId: canSeeReveal ? m.pairId : undefined,
      startedAt: m.startedAt,
      serverNow: Date.now(),
      deadline: m.deadline || m.round.deadline || (m.finalGuess ? m.finalGuess.deadline : null),
      turnOrder: m.round.turnOrder,
      currentTurnUid: m.phase === PHASE.CLUE_TURN ? m.round.currentTurnUid : null,
      completedUids: [...m.round.completed],
      activeUids: active.map((p) => p.uid),
      votesSubmitted: m.votes.size,
      eligibleVoters: m.phase === PHASE.VOTING || m.phase === PHASE.TIE_REVOTE
        ? room.players.filter((p) => !p.isEliminated && !p.forfeited).length
        : 0,
      tiedUids: m.tiedUids,
      lastRound: m.lastRound || null,
      finalGuess: m.finalGuess
        ? {
            uid: m.finalGuess.uid,
            deadline: m.finalGuess.deadline,
            submitted: Boolean(m.finalGuess.submitted),
            active: m.phase === PHASE.FINAL_GUESS
          }
        : null,
      winner: canSeeReveal ? m.winner : null,
      endReason: canSeeReveal ? m.endReason : null,
      reveal: canSeeReveal
        ? {
            undercoverUid: m.undercoverUid,
            civilianWord: m.words.civilian,
            undercoverWord: m.words.undercover,
            roles: Object.fromEntries(
              room.players.map((p) => [p.uid, p.uid === m.undercoverUid ? 'UNDERCOVER' : 'CIVILIAN'])
            ),
            eliminatedOrder: m.eliminatedOrder,
            guess: m.finalGuess
              ? { correct: Boolean(m.finalGuess.correct), guess: m.finalGuess.guess || null }
              : null
          }
        : null,
      my: {
        role: hasAssignment ? (isUndercover ? 'UNDERCOVER' : 'CIVILIAN') : null,
        word: hasAssignment
          ? isUndercover
            ? m.words.undercover
            : m.words.civilian
          : null,
        isUndercover,
        isEliminated: Boolean(me?.isEliminated || me?.forfeited),
        needsReveal: m.phase === PHASE.WORD_REVEAL && !m.revealReady.has(uid),
        isCurrentTurn: m.phase === PHASE.CLUE_TURN && m.round.currentTurnUid === uid,
        voteCandidates: candidates,
        hasVoted: m.votes.has(uid),
        voteTarget: canSeeReveal ? m.votes.get(uid) || null : m.votes.has(uid) ? m.votes.get(uid) : null,
        canVote:
          (m.phase === PHASE.VOTING || m.phase === PHASE.TIE_REVOTE) &&
          !me?.forfeited &&
          !me?.isEliminated &&
          !m.votes.has(uid) &&
          candidates.length > 0,
        canSubmitGuess: m.phase === PHASE.FINAL_GUESS && m.finalGuess?.uid === uid,
        guessSubmitted: Boolean(m.finalGuess?.submitted)
      },
      scores: room.players.map((p) => ({ uid: p.uid, score: m.scores[p.uid] || 0 }))
    };
  }

  emitState(room) {
    if (!room) return;
    const base = this.roomView(room);
    for (const p of room.players) {
      const set = this.connections.get(p.uid);
      if (!set || set.size === 0) continue;
      const payload = {
        room: base,
        match: this.matchView(room, p.uid),
        serverNow: Date.now()
      };
      for (const socketId of set) this.io.to(socketId).emit('state', payload);
    }
  }

  _player(room, uid) {
    return room.players.find((p) => p.uid === uid) || null;
  }

  _requireHost(room, uid) {
    const player = this._player(room, uid);
    if (!player || !player.isHost) return { error: 'NOT_HOST' };
    if (player.connectionState !== 'online') return { error: 'HOST_DISCONNECTED' };
    return { player };
  }

  _active(room) {
    return room.players.filter((p) => !p.isEliminated && !p.forfeited);
  }

  _clearTimers(room) {
    for (const key of Object.keys(room._timers || {})) {
      clearTimeout(room._timers[key]);
    }
    room._timers = {};
  }

  _setDeadlineTimer(room, ms, fn) {
    this._clearTimers(room);
    const phase = room.match?.phase;
    const round = room.match?.roundNumber;
    room._timers.main = setTimeout(() => {
      if (!room.match || room.match.phase !== phase || room.match.roundNumber !== round) return;
      fn();
    }, Math.max(0, ms));
  }

  // ------------------------------------------------------------------ rooms
  createRoom(uid, settings = {}) {
    const user = this.store.getUser(uid);
    if (!user) return { error: 'AUTH_REQUIRED' };
    if (this.roomOfUid.has(uid)) return { error: 'ALREADY_IN_ROOM' };
    if (this.rooms.size >= 5000) return { error: 'SERVER_BUSY' };

    let code;
    do {
      code = makeRoomCode();
    } while (this.codeIndex.has(hashCode(code)));

    const roomId = crypto.randomUUID();
    const now = Date.now();
    const room = {
      id: roomId,
      code,
      codeHash: hashCode(code),
      hostUid: uid,
      status: 'lobby',
      createdAt: now,
      lastActivity: now,
      settings: normalizeSettings(settings),
      players: [
        {
          uid,
          seat: 0,
          isHost: true,
          ready: true,
          connectionState: 'online',
          reconnectUntil: null,
          isEliminated: false,
          forfeited: false,
          joinedAt: now
        }
      ],
      usedPairIds: [],
      match: null,
      _timers: {},
      _forfeitTimers: {}
    };
    this.rooms.set(roomId, room);
    this.codeIndex.set(room.codeHash, roomId);
    this.roomOfUid.set(uid, roomId);
    this.emitState(room);
    return { room: this.roomView(room) };
  }

  joinRoom(uid, code) {
    const user = this.store.getUser(uid);
    if (!user) return { error: 'AUTH_REQUIRED' };
    if (!code || String(code).trim().length < 4) return { error: 'INVALID_CODE' };
    const room = this.roomByCode(code);
    if (!room) return { error: 'ROOM_NOT_FOUND' };

    const existing = this._player(room, uid);
    if (existing) {
      this.roomOfUid.set(uid, room.id);
      this.emitState(room);
      return { room: this.roomView(room) };
    }
    if (this.roomOfUid.has(uid) && this.roomOfUid.get(uid) !== room.id) {
      return { error: 'ALREADY_IN_ROOM' };
    }
    if (room.status !== 'lobby') return { error: 'MATCH_STARTED' };
    if (room.players.length >= config.maxPlayers) return { error: 'ROOM_FULL' };
    if (Date.now() > room.createdAt + config.waitingRoomTtlMs) {
      this._closeRoom(room, 'EXPIRED');
      return { error: 'ROOM_EXPIRED' };
    }

    const usedSeats = new Set(room.players.map((p) => p.seat));
    let seat = 0;
    while (usedSeats.has(seat)) seat += 1;

    room.players.push({
      uid,
      seat,
      isHost: false,
      ready: false,
      connectionState: 'online',
      reconnectUntil: null,
      isEliminated: false,
      forfeited: false,
      joinedAt: Date.now()
    });
    room.lastActivity = Date.now();
    this.roomOfUid.set(uid, room.id);
    this.emitState(room);
    return { room: this.roomView(room) };
  }

  leaveRoom(uid) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room) return { error: 'NOT_IN_ROOM' };
    if (room.status === 'playing') {
      // Phase-consistent behavior: an active-match leave is a disconnect with
      // the reserved seat and reconnect grace, not an instant seat release.
      return { error: 'MATCH_IN_PROGRESS' };
    }
    const player = this._player(room, uid);
    if (player?.isHost) {
      this._closeRoom(room, 'HOST_CLOSED');
      return { ok: true };
    }
    this._removePlayer(room, uid);
    this.emitState(room);
    return { ok: true };
  }

  closeRoom(uid) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room) return { error: 'NOT_IN_ROOM' };
    const check = this._requireHost(room, uid);
    if (check.error) return check;
    this._closeRoom(room, 'HOST_CLOSED');
    return { ok: true };
  }

  _removePlayer(room, uid) {
    room.players = room.players.filter((p) => p.uid !== uid);
    this.roomOfUid.delete(uid);
    room.lastActivity = Date.now();
    if (room.players.length === 0) this._closeRoom(room, 'EMPTY');
  }

  _closeRoom(room, reason) {
    this._clearTimers(room);
    for (const handle of Object.values(room._forfeitTimers || {})) clearTimeout(handle);
    room._forfeitTimers = {};
    room.status = 'closed';
    if (room.match) room.match.phase = PHASE.CLOSED;
    for (const p of room.players) {
      this.emitToUid(p.uid, 'room:closed', { reason });
      if (this.roomOfUid.get(p.uid) === room.id) this.roomOfUid.delete(p.uid);
    }
    this.codeIndex.delete(room.codeHash);
    this.rooms.delete(room.id);
  }

  updateSettings(uid, settings) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room) return { error: 'NOT_IN_ROOM' };
    if (room.status !== 'lobby') return { error: 'MATCH_STARTED' };
    const check = this._requireHost(room, uid);
    if (check.error) return check;
    room.settings = normalizeSettings({ ...room.settings, ...settings });
    room.lastActivity = Date.now();
    this.emitState(room);
    return { ok: true };
  }

  setReady(uid, ready) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room) return { error: 'NOT_IN_ROOM' };
    if (room.status !== 'lobby') return { error: 'MATCH_STARTED' };
    const player = this._player(room, uid);
    if (!player) return { error: 'NOT_IN_ROOM' };
    player.ready = Boolean(ready);
    this.emitState(room);
    return { ok: true };
  }

  kickPlayer(uid, targetUid) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room) return { error: 'NOT_IN_ROOM' };
    if (room.status !== 'lobby') return { error: 'MATCH_STARTED' };
    const check = this._requireHost(room, uid);
    if (check.error) return check;
    if (targetUid === uid) return { error: 'INVALID_TARGET' };
    if (!this._player(room, targetUid)) return { error: 'INVALID_TARGET' };
    this.emitToUid(targetUid, 'room:kicked', {});
    this._removePlayer(room, targetUid);
    this.emitState(room);
    return { ok: true };
  }

  // ------------------------------------------------------------------ match
  startMatch(uid, options = {}) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room) return { error: 'NOT_IN_ROOM' };
    const check = this._requireHost(room, uid);
    if (check.error) return check;
    if (room.status !== 'lobby') return { error: 'ALREADY_STARTED' };
    if (room.players.length < config.minPlayers) return { error: 'MIN_PLAYERS' };
    if (room.players.length > config.maxPlayers) return { error: 'ROOM_FULL' };
    if (room.players.some((p) => p.connectionState !== 'online')) {
      return { error: 'PLAYER_DISCONNECTED' };
    }

    const locale = room.settings.language === 'bn' ? 'bn' : 'en';
    const available = config.categories
      .flatMap((category) => pairsForCategory(category, locale).map((pair) => ({ pair, category })))
      .filter(({ pair }) => !room.usedPairIds.includes(pair.pairId));

    if (available.length === 0) return { error: 'WORD_BANK_EXHAUSTED' };

    // Random category from the approved pool, then a random unused pair in it.
    const categories = config.categories.filter((c) =>
      available.some((entry) => entry.category === c)
    );
    const category = categories[crypto.randomInt(0, categories.length)];
    const pool = available.filter((entry) => entry.category === category);
    const chosen = options.__testPairId
      ? available.find((e) => e.pair.pairId === options.__testPairId)
      : pool[crypto.randomInt(0, pool.length)];
    if (!chosen) return { error: 'WORD_BANK_EXHAUSTED' };

    const pair = pairById(chosen.pair.pairId);
    const undercoverUid =
      options.__testUndercoverUid && this._player(room, options.__testUndercoverUid)
        ? options.__testUndercoverUid
        : room.players[crypto.randomInt(0, room.players.length)].uid;

    room.usedPairIds.push(pair.pairId);
    room.status = 'playing';
    room.match = {
      matchId: crypto.randomUUID(),
      category: chosen.category,
      pairId: pair.pairId,
      locale,
      words: { civilian: pair[locale].civilian, undercover: pair[locale].undercover },
      undercoverUid,
      startedAt: Date.now(),
      phase: PHASE.STARTING,
      roundNumber: 0,
      revealReady: new Set(),
      round: { turnOrder: [], currentTurnUid: null, completed: new Set(), deadline: null, orderIndex: 0 },
      votes: new Map(),
      voteStage: 'first',
      tiedUids: [],
      scores: Object.fromEntries(room.players.map((p) => [p.uid, 0])),
      eliminatedOrder: [],
      lastRound: null,
      winner: null,
      endReason: null,
      finalGuess: null,
      rounds: [],
      deadline: null
    };
    for (const p of room.players) {
      p.isEliminated = false;
      p.forfeited = false;
      p.ready = false;
    }
    room.match.phase = PHASE.WORD_REVEAL;
    room.match.deadline = null;
    room.lastActivity = Date.now();
    this.emitState(room);
    return { ok: true };
  }

  revealReady(uid) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room?.match) return { error: 'NOT_IN_MATCH' };
    const m = room.match;
    if (m.phase !== PHASE.WORD_REVEAL) return { error: 'INVALID_PHASE' };
    const player = this._player(room, uid);
    if (!player || player.forfeited) return { error: 'NOT_ELIGIBLE' };
    m.revealReady.add(uid);
    this._maybeStartClues(room);
    this.emitState(room);
    return { ok: true };
  }

  _maybeStartClues(room) {
    const m = room.match;
    if (!m || m.phase !== PHASE.WORD_REVEAL) return;
    const active = this._active(room);
    if (!active.every((p) => m.revealReady.has(p.uid))) return;
    this._startClueRound(room);
  }

  _startClueRound(room) {
    const m = room.match;
    m.roundNumber += 1;
    m.phase = PHASE.CLUE_TURN;
    m.deadline = null;
    m.finalGuess = null;
    m.votes = new Map();
    m.voteStage = 'first';
    m.tiedUids = [];
    m.round.completed = new Set();
    m.round.turnOrder = this._active(room)
      .slice()
      .sort((a, b) => a.seat - b.seat)
      .map((p) => p.uid);
    m.round.orderIndex = 0;
    m.round.currentTurnUid = m.round.turnOrder[0] || null;
    m.lastRound = null;
    room.lastActivity = Date.now();
    this.emitState(room);
  }

  completeTurn(uid) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room?.match) return { error: 'NOT_IN_MATCH' };
    const m = room.match;
    if (m.phase !== PHASE.CLUE_TURN) return { error: 'INVALID_PHASE' };
    if (m.round.currentTurnUid !== uid) return { error: 'NOT_YOUR_TURN' };
    if (m.round.completed.has(uid)) return { error: 'ALREADY_COMPLETED' };
    const player = this._player(room, uid);
    if (!player || player.forfeited || player.isEliminated) return { error: 'NOT_ELIGIBLE' };
    m.round.completed.add(uid);
    this._advanceTurn(room);
    this.emitState(room);
    return { ok: true };
  }

  _advanceTurn(room) {
    const m = room.match;
    if (!m || m.phase !== PHASE.CLUE_TURN) return;
    const active = this._active(room);
    const order = m.round.turnOrder.filter((id) => active.some((p) => p.uid === id));
    if (order.length === 0 || order.every((id) => m.round.completed.has(id))) {
      this._beginDiscussion(room);
      return;
    }
    const currentIndex = order.indexOf(m.round.currentTurnUid);
    for (let step = 1; step <= order.length; step += 1) {
      const candidate = order[(currentIndex + step) % order.length];
      if (!m.round.completed.has(candidate)) {
        m.round.currentTurnUid = candidate;
        return;
      }
    }
  }

  _beginDiscussion(room) {
    const m = room.match;
    m.phase = PHASE.DISCUSSION;
    m.voteStage = 'first';
    m.votes = new Map();
    m.deadline = Date.now() + room.settings.discussionSeconds * 1000;
    room.lastActivity = Date.now();
    this._setDeadlineTimer(room, room.settings.discussionSeconds * 1000, () => {
      this._startVoting(room, 'TIMER');
    });
    this.emitState(room);
  }

  endDiscussion(uid) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room?.match) return { error: 'NOT_IN_MATCH' };
    const check = this._requireHost(room, uid);
    if (check.error) return check;
    if (room.match.phase !== PHASE.DISCUSSION) return { error: 'INVALID_PHASE' };
    this._startVoting(room, 'HOST');
    return { ok: true };
  }

  _startVoting(room, reason) {
    const m = room.match;
    if (!m || m.phase !== PHASE.DISCUSSION) return;
    m.phase = PHASE.VOTING;
    m.voteStage = 'first';
    m.votes = new Map();
    m.tiedUids = [];
    m.voteReason = reason;
    m.deadline = Date.now() + room.settings.votingSeconds * 1000;
    room.lastActivity = Date.now();
    this._setDeadlineTimer(room, room.settings.votingSeconds * 1000, () => this._tally(room));
    this.emitState(room);
  }

  castVote(uid, targetUid) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room?.match) return { error: 'NOT_IN_MATCH' };
    const m = room.match;
    if (m.phase !== PHASE.VOTING && m.phase !== PHASE.TIE_REVOTE) return { error: 'INVALID_PHASE' };
    const voter = this._player(room, uid);
    if (!voter || voter.forfeited || voter.isEliminated) return { error: 'NOT_ELIGIBLE' };
    if (!targetUid || targetUid === uid) return { error: 'SELF_VOTE' };
    const target = this._player(room, targetUid);
    if (!target || target.isEliminated || target.forfeited) return { error: 'INVALID_TARGET' };
    if (m.phase === PHASE.TIE_REVOTE && !m.tiedUids.includes(targetUid)) {
      return { error: 'INVALID_TARGET' };
    }
    if (m.votes.has(uid)) return { error: 'ALREADY_VOTED' };
    m.votes.set(uid, targetUid);
    this._maybeTally(room);
    this.emitState(room);
    return { ok: true };
  }

  _eligibleVoterIds(room) {
    return room.players
      .filter((p) => !p.isEliminated && !p.forfeited)
      .map((p) => p.uid);
  }

  _maybeTally(room) {
    const m = room.match;
    if (!m) return;
    if (m.phase !== PHASE.VOTING && m.phase !== PHASE.TIE_REVOTE) return;
    const eligible = this._eligibleVoterIds(room);
    if (eligible.length === 0) {
      this._tally(room);
      return;
    }
    if (eligible.every((id) => m.votes.has(id))) this._tally(room);
  }

  _tally(room) {
    const m = room.match;
    if (!m) return;
    if (m.phase !== PHASE.VOTING && m.phase !== PHASE.TIE_REVOTE) return;
    this._clearTimers(room);

    const counts = new Map();
    for (const [voter, target] of m.votes) {
      if (!this._eligibleVoterIds(room).includes(voter)) continue;
      counts.set(target, (counts.get(target) || 0) + 1);
    }
    const total = [...counts.values()].reduce((a, b) => a + b, 0);

    if (total === 0) {
      m.phase = PHASE.ROUND_RESULT;
      m.deadline = Date.now() + 5000;
      m.lastRound = { round: m.roundNumber, eliminatedUid: null, tie: false, noElimination: true, reason: 'NO_VOTES' };
      m.rounds.push({ ...m.lastRound, counts: {} });
      this._awardRoundPoints(room);
      this._scheduleNextRound(room);
      this.emitState(room);
      return;
    }

    const max = Math.max(...counts.values());
    const tied = [...counts.entries()].filter(([, c]) => c === max).map(([id]) => id);
    const countsView = Object.fromEntries(counts.entries());

    if (tied.length > 1) {
      if (m.voteStage === 'first') {
        m.phase = PHASE.TIE_REVOTE;
        m.voteStage = 'revote';
        m.tiedUids = tied;
        m.votes = new Map();
        m.deadline = Date.now() + room.settings.votingSeconds * 1000;
        this._setDeadlineTimer(room, room.settings.votingSeconds * 1000, () => this._tally(room));
        this.emitState(room);
        return;
      }
      m.phase = PHASE.ROUND_RESULT;
      m.deadline = Date.now() + 5000;
      m.lastRound = {
        round: m.roundNumber,
        eliminatedUid: null,
        tie: true,
        noElimination: true,
        reason: 'SECOND_TIE',
        counts: countsView
      };
      m.rounds.push({ ...m.lastRound });
      this._awardRoundPoints(room);
      this._scheduleNextRound(room);
      this.emitState(room);
      return;
    }

    const eliminatedUid = tied[0];
    this._eliminate(room, eliminatedUid, countsView);
  }

  _eliminate(room, uid, countsView) {
    const m = room.match;
    const player = this._player(room, uid);
    if (!player) return;
    player.isEliminated = true;
    m.eliminatedOrder.push(uid);
    m.lastRound = {
      round: m.roundNumber,
      eliminatedUid: uid,
      tie: false,
      noElimination: false,
      reason: 'ELIMINATED',
      counts: countsView,
      wasUndercover: uid === m.undercoverUid
    };
    m.rounds.push({ ...m.lastRound });
    m.deadline = Date.now() + 5000;
    this._awardRoundPoints(room);

    if (uid === m.undercoverUid) {
      m.phase = PHASE.ROUND_RESULT;
      if (config.features.undercoverFinalGuess) {
        m.phase = PHASE.FINAL_GUESS;
        m.finalGuess = {
          uid,
          deadline: Date.now() + config.timers.finalGuessSeconds * 1000,
          submitted: false,
          guess: null,
          correct: false
        };
        m.deadline = m.finalGuess.deadline;
        this._setDeadlineTimer(room, config.timers.finalGuessSeconds * 1000, () => {
          const mm = room.match;
          if (mm && mm.phase === PHASE.FINAL_GUESS) {
            mm.finalGuess = null;
            this._finishMatch(room, 'civilians', 'UNDERCOVER_ELIMINATED');
          }
        });
      } else {
        this._finishMatch(room, 'civilians', 'UNDERCOVER_ELIMINATED');
        return;
      }
    } else {
      m.phase = PHASE.ROUND_RESULT;
      const active = this._active(room);
      if (active.length <= 2 && active.some((p) => p.uid === m.undercoverUid)) {
        this._finishMatch(room, 'undercover', 'LAST_TWO');
        return;
      }
      if (m.roundNumber >= config.maxSafetyRounds) {
        this._finishMatch(room, 'draw', 'SAFETY_ROUNDS');
        return;
      }
      this._scheduleNextRound(room);
    }
    this.emitState(room);
  }

  submitGuess(uid, guess) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room?.match) return { error: 'NOT_IN_MATCH' };
    const m = room.match;
    if (m.phase !== PHASE.FINAL_GUESS || m.finalGuess?.uid !== uid) return { error: 'INVALID_PHASE' };
    if (m.finalGuess.submitted) return { error: 'ALREADY_SUBMITTED' };
    const cleaned = String(guess || '').trim().slice(0, config.limits.maxWordGuessLength);
    if (!cleaned) return { error: 'EMPTY_GUESS' };
    this._clearTimers(room);
    m.finalGuess.submitted = true;
    m.finalGuess.guess = cleaned;
    m.finalGuess.correct = normalizeWord(cleaned) === normalizeWord(m.words.civilian);
    if (m.finalGuess.correct) {
      m.scores[uid] = (m.scores[uid] || 0) + config.scoring.finalGuessBonus;
    }
    this._finishMatch(room, 'civilians', 'UNDERCOVER_ELIMINATED');
    return { ok: true, correct: m.finalGuess.correct };
  }

  _awardRoundPoints(room) {
    const m = room.match;
    if (!m) return;
    const awarded = {};
    const undercoverEliminated = m.eliminatedOrder.includes(m.undercoverUid);
    for (const p of this._active(room)) {
      if (m.round.completed.has(p.uid)) {
        m.scores[p.uid] = (m.scores[p.uid] || 0) + config.scoring.roundParticipation;
        awarded[p.uid] = (awarded[p.uid] || 0) + config.scoring.roundParticipation;
      }
      if (p.uid === m.undercoverUid && !undercoverEliminated) {
        m.scores[p.uid] += config.scoring.undercoverSurvivesRound;
        awarded[p.uid] = (awarded[p.uid] || 0) + config.scoring.undercoverSurvivesRound;
      }
    }
    if (undercoverEliminated) {
      for (const [voter, target] of m.votes.entries()) {
        if (target === m.undercoverUid && voter !== m.undercoverUid) {
          m.scores[voter] = (m.scores[voter] || 0) + config.scoring.civilianCorrectVote;
          awarded[voter] = (awarded[voter] || 0) + config.scoring.civilianCorrectVote;
        }
      }
    }
    if (m.lastRound) m.lastRound.pointsAwarded = awarded;
  }

  _scheduleNextRound(room) {
    const m = room.match;
    const roundNumber = m.roundNumber;
    if (roundNumber >= config.maxSafetyRounds) {
      this._finishMatch(room, 'draw', 'SAFETY_ROUNDS');
      return;
    }
    this._setDeadlineTimer(room, 5000, () => {
      const current = room.match;
      if (!current || current.phase !== PHASE.ROUND_RESULT || current.roundNumber !== roundNumber) return;
      if (room.players.filter((p) => !p.isEliminated && !p.forfeited).length === 0) {
        this._finishMatch(room, 'draw', 'NO_PLAYERS');
        return;
      }
      this._startClueRound(room);
    });
  }

  _checkEliminationWin(room) {
    const m = room.match;
    if (!m || m.phase === PHASE.MATCH_COMPLETE) return;
    if (!room.players.some((p) => p.uid === m.undercoverUid && !p.isEliminated && !p.forfeited)) {
      this._finishMatch(room, 'civilians', 'UNDERCOVER_GONE');
      return;
    }
    const active = this._active(room);
    if (active.length <= 2) this._finishMatch(room, 'undercover', 'LAST_TWO');
  }

  _finishMatch(room, winner, reason) {
    const m = room.match;
    if (!m || m.phase === PHASE.MATCH_COMPLETE) return;
    this._clearTimers(room);
    m.phase = PHASE.MATCH_COMPLETE;
    m.winner = winner;
    m.endReason = reason;
    m.completedAt = Date.now();
    m.deadline = null;
    room.status = 'complete';
    room.lastActivity = Date.now();

    const participants = room.players.map((p) => ({
      uid: p.uid,
      side: p.uid === m.undercoverUid ? 'undercover' : 'civilians',
      role: p.uid === m.undercoverUid ? 'UNDERCOVER' : 'CIVILIAN',
      points: m.scores[p.uid] || 0,
      eliminated: Boolean(p.isEliminated),
      forfeited: Boolean(p.forfeited),
      displayName: this.store.getUser(p.uid)?.displayName || 'Player'
    }));

    const record = {
      matchId: m.matchId,
      roomId: room.id,
      category: m.category,
      pairId: m.pairId,
      locale: m.locale,
      winner,
      endReason: reason,
      startedAt: m.startedAt,
      completedAt: m.completedAt,
      undercoverUid: m.undercoverUid,
      civiliansWord: m.words.civilian,
      undercoverWord: m.words.undercover,
      participants,
      rounds: m.rounds.map((r) => ({
        round: r.round,
        eliminatedUid: r.eliminatedUid,
        tie: r.tie,
        noElimination: r.noElimination,
        reason: r.reason,
        counts: r.counts || {},
        pointsAwarded: r.pointsAwarded || {}
      })),
      scores: m.scores,
      guess: m.finalGuess
        ? { correct: Boolean(m.finalGuess.correct), guess: m.finalGuess.guess || null }
        : null
    };
    this.store.recordMatch(record);
    room.matchRecordId = m.matchId;

    for (const p of room.players) {
      p.ready = false;
    }
    this.emitState(room);
    for (const p of room.players) {
      this.emitToUid(p.uid, 'match:completed', {
        matchId: m.matchId,
        winner,
        reason,
        reveal: this.matchView(room, p.uid).reveal
      });
    }
  }

  rematch(uid) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room) return { error: 'NOT_IN_ROOM' };
    const check = this._requireHost(room, uid);
    if (check.error) return check;
    if (room.status !== 'complete') return { error: 'INVALID_PHASE' };
    room.status = 'lobby';
    room.match = null;
    room.lastActivity = Date.now();
    room._forfeitTimers = room._forfeitTimers || {};
    for (const p of room.players) {
      p.isEliminated = false;
      p.forfeited = false;
      p.ready = false;
      p.connectionState = this.connections.has(p.uid) ? 'online' : 'reconnecting';
      p.reconnectUntil = p.connectionState === 'online' ? null : Date.now() + config.reconnectGraceMs;
      // A disconnect during MATCH_COMPLETE is not forfeited (the result screen keeps
      // the seat), so the rematch must start a fresh grace timer for that seat.
      clearTimeout(room._forfeitTimers[p.uid]);
      if (p.connectionState !== 'online') {
        room._forfeitTimers[p.uid] = setTimeout(
          () => this._onGraceExpired(room.id, p.uid),
          config.reconnectGraceMs + 50
        );
      } else {
        delete room._forfeitTimers[p.uid];
      }
    }
    this.emitState(room);
    return { ok: true };
  }

  inviteToRoom(uid, targetUid) {
    const room = this.roomById(this.roomOfUid.get(uid));
    if (!room) return { error: 'NOT_IN_ROOM' };
    if (room.status !== 'lobby') return { error: 'MATCH_STARTED' };
    if (room.players.length >= config.maxPlayers) return { error: 'ROOM_FULL' };
    if (!this.store.areFriends(uid, targetUid)) return { error: 'NOT_FRIENDS' };
    if (this.roomOfUid.get(targetUid) === room.id) return { error: 'ALREADY_IN_ROOM' };
    const host = this.store.getUser(uid);
    this.emitToUid(targetUid, 'invite:received', {
      roomId: room.id,
      code: room.code,
      fromUid: uid,
      fromName: host?.displayName || 'Friend',
      createdAt: Date.now()
    });
    this.emitToUid(uid, 'invite:sent', { targetUid, code: room.code });
    return { ok: true };
  }

  // ------------------------------------------------------------------ cleanup
  cleanup() {
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      const idleLimit =
        room.status === 'lobby'
          ? Math.min(config.waitingRoomTtlMs, config.roomIdleExpiryMs)
          : config.roomIdleExpiryMs;
      if (now - room.lastActivity > idleLimit) this._closeRoom(room, 'EXPIRED');
    }
  }
}

function normalizeSettings(settings) {
  const discussion = Number(settings.discussionSeconds);
  const voting = Number(settings.votingSeconds);
  return {
    discussionSeconds:
      Number.isFinite(discussion) && discussion >= config.timers.minDiscussionSeconds && discussion <= config.timers.maxDiscussionSeconds
        ? Math.round(discussion)
        : 120,
    votingSeconds:
      Number.isFinite(voting) && voting >= config.timers.minVotingSeconds && voting <= config.timers.maxVotingSeconds
        ? Math.round(voting)
        : 60,
    voiceEnabled: Boolean(settings.voiceEnabled),
    language: settings.language === 'bn' ? 'bn' : 'en'
  };
}

function normalizeWord(word) {
  return String(word || '')
    .toLowerCase()
    .replace(/[\s\u200c\u200d]+/g, '')
    .replace(/[.,!?'"`]/g, '');
}

module.exports = { Engine, PHASE, hashCode, normalizeSettings, WORD_PAIRS };
