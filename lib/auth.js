const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { fail } = require('./storage');
const scrypt = promisify(crypto.scrypt);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const SESSION_SECONDS = 60 * 60 * 24 * 7;

async function passwordAuth(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return { algorithm: 'scrypt', keyLength: 64, salt: salt.toString('base64'), hash: key.toString('base64'), createdAt: new Date().toISOString() };
}
async function verifyPassword(user, password) {
  if (!user.auth) return false;
  const auth = JSON.parse(user.auth);
  if (auth.algorithm !== 'scrypt' || !auth.salt || !auth.hash) return false;
  const expected = Buffer.from(auth.hash, 'base64');
  if (expected.length !== 64 || (auth.keyLength && auth.keyLength !== 64)) return false;
  const actual = await scrypt(password, Buffer.from(auth.salt, 'base64'), 64);
  return crypto.timingSafeEqual(expected, actual);
}
function cookies(header = '') {
  const values = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    try { values[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim()); } catch { /* Invalid cookies are unauthenticated. */ }
  }
  return values;
}
class Auth {
  constructor(storage, secure) { this.storage = storage; this.secure = secure; }
  cookie(token, seconds = SESSION_SECONDS) {
    return `sitepaste_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${this.secure ? '; Secure' : ''}`;
  }
  session(req) {
    const token = cookies(req.headers.cookie).sitepaste_session;
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const session = this.storage.db.prepare(`SELECT s.*, u.namespace, u.role, u.mfa_secret, u.suspended_at, u.email, u.verified_at, u.display_name, u.deleted_at FROM sessions s LEFT JOIN users u ON u.id = s.owner_id
      WHERE s.hash = ? AND s.expires_at > ? AND (s.owner_id IS NULL OR (u.suspended_at IS NULL AND u.deleted_at IS NULL AND s.auth_version = u.auth_version))`).get(hash(token), Date.now());
    if (session) this.storage.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE hash = ?').run(Date.now(), session.hash);
    return session || null;
  }
  create(owner = null, mfaVerified = false) {
    const token = crypto.randomBytes(32).toString('hex');
    const sessionHash = hash(token);
    const csrf = crypto.randomBytes(32).toString('hex');
    const user = owner ? this.storage.db.prepare('SELECT * FROM users WHERE id = ?').get(owner) : null;
    const requiresMfa = user?.mfa_secret;
    const seconds = requiresMfa && !mfaVerified ? 600 : owner ? SESSION_SECONDS : 60 * 30;
    this.storage.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
    this.storage.db.prepare('INSERT INTO sessions(hash, owner_id, csrf, expires_at, mfa_verified, auth_version, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(sessionHash, owner, csrf, Date.now() + seconds * 1000, mfaVerified ? 1 : 0, user?.auth_version || 0, Date.now(), Date.now());
    return { cookie: this.cookie(token, seconds), csrf, hash: sessionHash };
  }
  revoke(session) { this.storage.db.prepare('DELETE FROM sessions WHERE hash = ?').run(session.hash); }
  csrf(session, token) {
    if (!session || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) ||
      !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(session.csrf))) fail('This form expired. Reload the page and try again.', 403);
  }
}
module.exports = { Auth, passwordAuth, verifyPassword };
