const crypto = require('node:crypto');
const { fail } = require('./storage');
const SCOPES = ['pages:read', 'pages:write', 'folders:read', 'folders:write'];
const digest = token => crypto.createHash('sha256').update(token).digest('hex');
class Tokens {
  constructor(storage) { this.storage = storage; }
  issue(owner, name, scopes, days = 30) {
    if (!name || name.length > 100 || !Array.isArray(scopes) || !scopes.length || scopes.some(s => !SCOPES.includes(s))) fail('Choose a name and valid token scopes.');
    if (!Number.isInteger(days) || days < 1 || days > 365) fail('Token expiry must be between 1 and 365 days.');
    const id = crypto.randomUUID(), token = `sp_${crypto.randomBytes(32).toString('hex')}`;
    const expiresAt = Date.now() + days * 86400000;
    this.storage.db.prepare('INSERT INTO api_tokens VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)').run(id, owner, digest(token), name, JSON.stringify([...new Set(scopes)]), expiresAt, Date.now());
    return { id, token, expiresAt, scopes };
  }
  verify(req, scope) {
    const match = /^Bearer (sp_[a-f0-9]{64})$/.exec(req.headers.authorization || '');
    if (!match) fail('A personal API token is required.', 401);
    const token = this.storage.db.prepare('SELECT t.* FROM api_tokens t JOIN users u ON u.id = t.owner_id WHERE t.hash = ? AND t.revoked_at IS NULL AND t.expires_at > ? AND u.suspended_at IS NULL AND u.deleted_at IS NULL AND u.verified_at IS NOT NULL').get(digest(match[1]), Date.now());
    if (!token) fail('Invalid, expired or revoked API token.', 401);
    if (!JSON.parse(token.scopes).includes(scope)) fail(`Token requires ${scope}.`, 403);
    this.storage.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), token.id);
    return token.owner_id;
  }
  list(owner) { return this.storage.db.prepare('SELECT id, name, scopes, expires_at, revoked_at, created_at, last_used_at FROM api_tokens WHERE owner_id = ? ORDER BY created_at DESC').all(owner); }
  revoke(owner, id) {
    const result = this.storage.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE owner_id = ? AND id = ?').run(Date.now(), owner, id);
    if (!result.changes) fail('Token not found.', 404);
  }
}
module.exports = { Tokens, SCOPES };
