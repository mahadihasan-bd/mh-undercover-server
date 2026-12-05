'use strict';

const crypto = require('crypto');
const { readSecret } = require('./store');

const secret = readSecret();

// Guest-identity architecture: the device holds an opaque uid + token.
// The token is an HMAC of the uid, so identities survive server restarts and
// no separate credential database is required. Rotating TOKEN_SECRET revokes all.
function issueToken(uid) {
  return crypto.createHmac('sha256', secret).update(`mh:${uid}`).digest('hex');
}

function verifyToken(uid, token) {
  if (!uid || !token) return false;
  const expected = issueToken(uid);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(token), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function safeEqualString(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

module.exports = { issueToken, verifyToken, safeEqualString };
