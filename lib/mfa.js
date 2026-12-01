const crypto = require('node:crypto');
const { fail } = require('./storage');
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32(buffer) {
  let bits = 0, value = 0, result = '';
  for (const byte of buffer) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { bits -= 5; result += alphabet[(value >>> bits) & 31]; } }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}
function decode(secret) {
  if (!/^[A-Z2-7]+$/.test(secret)) throw new Error('Invalid TOTP secret');
  let bits = 0, value = 0; const bytes = [];
  for (const letter of secret) { value = (value << 5) | alphabet.indexOf(letter); bits += 5; if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 255); } }
  return Buffer.from(bytes);
}
function totp(secret, timestamp = Date.now(), digits = 6) {
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30000)));
  const hash = crypto.createHmac('sha1', decode(secret)).update(counter).digest();
  const offset = hash[hash.length - 1] & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits)).padStart(digits, '0');
}
class MFA {
  constructor(storage, key, now = Date.now) {
    this.storage = storage; this.now = now; this.pendingDisplay = new Map();
    if (key) {
      this.key = Buffer.from(key, 'base64');
      if (this.key.length !== 32 || this.key.toString('base64') !== key) throw new Error('MFA_KEY must be canonical base64 for 32 random bytes.');
    }
  }
  available() { if (!this.key) fail('MFA requires the operator to configure MFA_KEY.', 503); }
  encrypt(owner, value) {
    this.available(); const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(owner));
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64');
  }
  decrypt(owner, value) {
    this.available(); const bytes = Buffer.from(value, 'base64'), decipher = crypto.createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(owner)); decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  }
  start(session) {
    const user = this.storage.db.prepare('SELECT * FROM users WHERE id = ?').get(session.owner_id);
    if (user.mfa_secret) fail('MFA is already enabled.');
    const secret = base32(crypto.randomBytes(20));
    this.storage.db.prepare('UPDATE sessions SET mfa_pending = ?, mfa_pending_expires = ? WHERE hash = ?').run(this.encrypt(user.id, secret), this.now() + 10 * 60000, session.hash);
    return secret;
  }
  counter(secret, code, previous = -1) {
    if (!/^[0-9]{6}$/.test(code || '')) fail('Use the six-digit code from your authenticator.', 401);
    const current = Math.floor(this.now() / 30000);
    for (const counter of [current, current - 1, current + 1]) {
      if (counter <= previous || counter < 0) continue;
      if (crypto.timingSafeEqual(Buffer.from(code), Buffer.from(totp(secret, counter * 30000)))) return counter;
    }
    fail('Invalid, expired or already used authenticator code.', 401);
  }
  normalizeRecoveryCode(value) {
    return String(value || '').trim().replace(/[\s-]+/g, '').toUpperCase();
  }
  hashRecoveryCode(owner, normalized) {
    return crypto.createHash('sha256').update(`${owner}:${normalized}`).digest('hex');
  }
  replaceRecoveryCodes(owner) {
    this.storage.db.prepare('DELETE FROM mfa_recovery_codes WHERE owner_id = ?').run(owner);
    const codes = [];
    for (let i = 0; i < 8; i++) {
      const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
      codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
      this.storage.db.prepare('INSERT INTO mfa_recovery_codes (owner_id, hash, used_at) VALUES (?, ?, NULL)').run(owner, this.hashRecoveryCode(owner, raw));
    }
    return codes;
  }
  remainingRecoveryCodes(owner) {
    return this.storage.db.prepare('SELECT COUNT(*) AS count FROM mfa_recovery_codes WHERE owner_id = ? AND used_at IS NULL').get(owner).count;
  }
  stashRecoveryCodes(sessionHash, codes) {
    if (this.pendingDisplay.size > 1000) this.pendingDisplay.clear();
    this.pendingDisplay.set(sessionHash, codes);
  }
  takeRecoveryCodes(sessionHash) {
    const codes = this.pendingDisplay.get(sessionHash) || null;
    if (codes) this.pendingDisplay.delete(sessionHash);
    return codes;
  }
  enroll(session, code) {
    return this.storage.transaction(() => {
      const pending = this.storage.db.prepare('SELECT * FROM sessions WHERE hash = ?').get(session.hash);
      if (!pending?.mfa_pending || pending.mfa_pending_expires < this.now()) fail('MFA setup expired. Start again.');
      const counter = this.counter(this.decrypt(session.owner_id, pending.mfa_pending), code);
      const changed = this.storage.db.prepare('UPDATE users SET mfa_secret = ?, mfa_counter = ? WHERE id = ? AND mfa_secret IS NULL').run(pending.mfa_pending, counter, session.owner_id);
      if (!changed.changes) fail('MFA was already configured.', 409);
      this.storage.db.prepare('DELETE FROM sessions WHERE owner_id = ? AND hash != ?').run(session.owner_id, session.hash);
      this.storage.db.prepare('UPDATE sessions SET mfa_verified = 1, mfa_pending = NULL, mfa_pending_expires = NULL WHERE hash = ?').run(session.hash);
      const codes = this.replaceRecoveryCodes(session.owner_id);
      this.storage.audit(session.owner_id, 'mfa.enroll', session.owner_id);
      return codes;
    });
  }
  regenerateRecoveryCodes(session, code) {
    return this.storage.transaction(() => {
      const user = this.storage.db.prepare('SELECT * FROM users WHERE id = ?').get(session.owner_id);
      if (!user?.mfa_secret || user.suspended_at || user.deleted_at) fail('Account MFA is unavailable.', 401);
      const currentSession = this.storage.db.prepare('SELECT hash FROM sessions WHERE hash = ? AND owner_id = ? AND expires_at > ? AND auth_version = ? AND mfa_verified = 1').get(session.hash, user.id, Date.now(), user.auth_version);
      if (!currentSession) fail('Session was revoked or expired.', 401);
      const counter = this.counter(this.decrypt(user.id, user.mfa_secret), String(code || '').trim(), user.mfa_counter);
      this.storage.db.prepare('UPDATE users SET mfa_counter = ? WHERE id = ?').run(counter, user.id);
      const codes = this.replaceRecoveryCodes(user.id);
      this.storage.audit(user.id, 'mfa.recovery_regenerate', user.id);
      return codes;
    });
  }
  disable(session, code) {
    const user = this.storage.db.prepare('SELECT * FROM users WHERE id = ?').get(session.owner_id);
    if (user?.role === 'admin') fail('Administrators cannot disable MFA.');
    this.verify(session, code);
    this.storage.transaction(() => {
      const current = this.storage.db.prepare('SELECT * FROM users WHERE id = ?').get(session.owner_id);
      if (!current || current.role === 'admin' || current.suspended_at || current.deleted_at) fail('Account cannot disable MFA.');
      this.storage.db.prepare('UPDATE users SET mfa_secret = NULL, mfa_counter = -1, auth_version = auth_version + 1 WHERE id = ?').run(current.id);
      this.storage.db.prepare('DELETE FROM mfa_recovery_codes WHERE owner_id = ?').run(current.id);
      this.storage.db.prepare('DELETE FROM sessions WHERE owner_id = ?').run(current.id);
      this.storage.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL').run(Date.now(), current.id);
      this.storage.db.prepare('UPDATE account_links SET consumed_at = ? WHERE owner_id = ? AND consumed_at IS NULL').run(Date.now(), current.id);
      this.storage.audit(current.id, 'mfa.disable', current.id);
    });
  }

  verify(session, code) {
    this.storage.transaction(() => {
      const user = this.storage.db.prepare('SELECT * FROM users WHERE id = ?').get(session.owner_id);
      if (!user?.mfa_secret || user.suspended_at || user.deleted_at) fail('Account MFA is unavailable.', 401);
      const currentSession = this.storage.db.prepare('SELECT hash FROM sessions WHERE hash = ? AND owner_id = ? AND expires_at > ? AND auth_version = ?').get(session.hash, user.id, Date.now(), user.auth_version);
      if (!currentSession) fail('Session was revoked or expired.', 401);
      const raw = String(code || '').trim();
      if (/^[0-9]{6}$/.test(raw)) {
        const counter = this.counter(this.decrypt(user.id, user.mfa_secret), raw, user.mfa_counter);
        this.storage.db.prepare('UPDATE users SET mfa_counter = ? WHERE id = ?').run(counter, user.id);
        this.storage.db.prepare('UPDATE sessions SET mfa_verified = 1 WHERE hash = ?').run(session.hash);
        this.storage.audit(user.id, 'mfa.verify', user.id);
        return;
      }
      const normalized = this.normalizeRecoveryCode(raw);
      if (/^[A-F0-9]{10}$/.test(normalized)) {
        const codeHash = this.hashRecoveryCode(user.id, normalized);
        const changed = this.storage.db.prepare('UPDATE mfa_recovery_codes SET used_at = ? WHERE owner_id = ? AND hash = ? AND used_at IS NULL').run(Date.now(), user.id, codeHash);
        if (changed.changes) {
          this.storage.db.prepare('UPDATE sessions SET mfa_verified = 1 WHERE hash = ?').run(session.hash);
          this.storage.audit(user.id, 'mfa.recovery_use', user.id);
          return;
        }
      }
      fail('Invalid, expired or already used authenticator or recovery code.', 401);
    });
  }
}
module.exports = { MFA, totp, base32 };
