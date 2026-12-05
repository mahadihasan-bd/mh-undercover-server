'use strict';

// All tunable/authoritative game constants live here. Clients never decide these.
const config = {
  port: Number(process.env.PORT || 8080),
  host: process.env.HOST || '0.0.0.0',

  minPlayers: 4,
  maxPlayers: 10,

  reconnectGraceMs: 60 * 1000,
  roomIdleExpiryMs: 2 * 60 * 60 * 1000,
  waitingRoomTtlMs: 6 * 60 * 60 * 1000,
  cleanupIntervalMs: 60 * 1000,

  maxSafetyRounds: 12,

  // Host-selectable phase timers (seconds). Hint turns have no timer by design.
  timers: {
    discussionOptions: [60, 120, 180, 300],
    votingOptions: [30, 45, 60, 90],
    finalGuessSeconds: 30,
    minDiscussionSeconds: 30,
    maxDiscussionSeconds: 600,
    minVotingSeconds: 15,
    maxVotingSeconds: 180
  },

  scoring: {
    civilianCorrectVote: 2,
    undercoverSurvivesRound: 2,
    roundParticipation: 1,
    finalGuessBonus: 3
  },

  // Implemented, but documented as an optional rule. Never reverses a team win.
  features: {
    undercoverFinalGuess: true
  },

  limits: {
    displayNameMin: 2,
    displayNameMax: 20,
    maxAvatarBytes: 300 * 1024,
    maxWordGuessLength: 30,
    // Per-action sliding window rate limits: [maxEvents, windowMs]
    rateLimits: {
      roomCreate: [5, 60 * 1000],
      roomJoin: [12, 60 * 1000],
      friendRequest: [20, 60 * 1000],
      friendSearch: [40, 60 * 1000],
      profileUpdate: [12, 60 * 1000]
    }
  },

  categories: ['Food', 'Animals', 'Objects']
};

module.exports = config;
