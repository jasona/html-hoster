const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { passwordAuth, verifyPassword } = require('./auth');
const { fail } = require('./storage');
const digest = token => crypto.createHash('sha256').update(token).digest('hex');
const RESERVED_HANDLES = new Set(['admin','api','assets','account','signup','login','setup','upload','tokens','revisions','folders','pages','mfa','logout','forgot','resend','verify','reset','replace']);
function email(value) {
  const result = String(value || '').trim().toLowerCase();
  if (result.length > 254 || !/^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9.-]+\.[a-z]{2,63}$/.test(result) || result.includes('..')) fail('Use a valid email address.');
  return result;
}
function password(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 1024) fail('Use a password between 12 and 1024 characters.');
  return value;
}
class Accounts {
  constructor(storage, mailer) { this.storage = storage; this.mailer = mailer; }
  user(id) {
    const user = this.storage.db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL AND suspended_at IS NULL').get(id);
    if (!user) fail('This account is unavailable.', 403);
    return user;
  }
  rate(action, identity, address) {
    this.storage.limit(`${action}:ip:${address}`, 30);
    this.storage.limit(`${action}:account:${digest(String(identity || '').trim().toLowerCase())}`, 10);
  }
  link(owner, type, payload, minutes) {
    const user = this.user(owner);
    if (type === 'attach' && user.verified_at) fail('Email was already attached.', 409);
    const raw = crypto.randomBytes(32).toString('hex');
    this.storage.db.prepare('UPDATE account_links SET consumed_at = ? WHERE owner_id = ? AND type = ? AND consumed_at IS NULL').run(Date.now(), owner, type);
    this.storage.db.prepare('INSERT INTO account_links VALUES (?, ?, ?, ?, ?, NULL, ?)').run(digest(raw), owner, type, JSON.stringify(payload), Date.now() + minutes * 60000, user.auth_version);
    return raw;
  }
  inspect(raw, types) {
    if (!/^[a-f0-9]{64}$/.test(raw || '')) fail('Invalid or expired account link.');
    const link = this.storage.db.prepare('SELECT * FROM account_links WHERE hash = ? AND expires_at > ? AND consumed_at IS NULL').get(digest(raw), Date.now());
    if (!link || !types.includes(link.type)) fail('Invalid or expired account link.');
    const user = this.user(link.owner_id);
    if (user.auth_version !== link.auth_version) fail('This account link has been revoked.');
    return { ...link, payload: JSON.parse(link.payload), user };
  }
  async sendLink(owner, type, destination, origin, minutes = 30) {
    const raw = this.link(owner, type, { email: destination }, minutes);
    const route = type === 'reset' || type === 'recovery' ? '/reset' : '/verify';
    try { await this.mailer.send(destination, type === 'reset' || type === 'recovery' ? 'Reset your SitePaste password' : 'Verify your SitePaste email', `Open this link to continue:\n${origin}${route}?token=${raw}\n\nThis link expires in ${minutes} minutes and can be used once. If you did not request it, ignore this email.`); }
    catch (error) { this.storage.db.prepare('UPDATE account_links SET consumed_at = ? WHERE hash = ?').run(Date.now(), digest(raw)); throw error; }
  }
  async signup(input, origin) {
    const destination = email(input.email), handle = String(input.handle || '').trim().toLowerCase();
    const display = String(input.displayName || '').trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(handle) || handle.length < 3 || handle.length > 40 || RESERVED_HANDLES.has(handle)) fail('Choose a public handle of 3–40 letters, numbers or hyphens.');
    if (!display || display.length > 100) fail('Use a display name of 1–100 characters.');
    const auth = await passwordAuth(password(input.password)); let id, inviteHash = null;
    this.storage.transaction(() => {
      const policy = this.storage.db.prepare("SELECT value FROM settings WHERE key = 'registration'").get().value;
      if (policy === 'closed') fail('Registration is closed.', 403);
      if (policy === 'invite-only') {
        const invite = this.storage.db.prepare('SELECT * FROM invites WHERE hash = ? AND email = ? AND expires_at > ? AND used_at IS NULL').get(digest(input.invite || ''), destination, Date.now());
        if (!invite) fail('A valid invitation for this email is required.', 403);
        this.storage.db.prepare('UPDATE invites SET used_at = ? WHERE hash = ?').run(Date.now(), invite.hash);
        inviteHash = invite.hash;
      }
      id = crypto.randomUUID();
      try { this.storage.db.prepare('INSERT INTO users(id, namespace, auth, created_at, email, display_name) VALUES (?, ?, ?, ?, ?, ?)').run(id, handle, JSON.stringify(auth), new Date().toISOString(), destination, display); }
      catch (error) { if (error.message.includes('UNIQUE')) fail('That email or public handle is already registered.', 409); throw error; }
      this.storage.audit(id, 'account.register', id);
    });
    try {
      await this.sendLink(id, 'verification', destination, origin, 60);
    } catch (error) {
      this.storage.transaction(() => {
        const user = this.storage.db.prepare('SELECT verified_at FROM users WHERE id = ?').get(id);
        if (user && !user.verified_at) {
          this.storage.db.prepare('DELETE FROM account_links WHERE owner_id = ?').run(id);
          this.storage.db.prepare("DELETE FROM audit WHERE actor = ? AND target = ? AND action = 'account.register'").run(id, id);
          this.storage.db.prepare('DELETE FROM users WHERE id = ? AND verified_at IS NULL').run(id);
          if (inviteHash) this.storage.db.prepare('UPDATE invites SET used_at = NULL WHERE hash = ?').run(inviteHash);
        }
      });
      throw error;
    }
    return id;
  }
  async login(identity, suppliedPassword) {
    const value = String(identity || '').trim().toLowerCase();
    const user = value.includes('@') ? this.storage.db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(value) : this.storage.db.prepare('SELECT * FROM users WHERE namespace = ? AND email IS NULL').get(value);
    // Perform the expensive derivation for unknown identities too.
    if (!user?.auth) { await passwordAuth(String(suppliedPassword || '').slice(0,1024)); fail('Email/owner key or password does not match.', 401); }
    if (String(suppliedPassword || '').length > 1024 || !(await verifyPassword(user, suppliedPassword || '')) || user.deleted_at || user.suspended_at) fail('Email/owner key or password does not match.', 401);
    if (user.email && !user.verified_at) fail('Verify your email before signing in.', 403);
    const current = this.user(user.id);
    if (current.auth_version !== user.auth_version) fail('Credentials changed. Sign in again.', 409);
    return current;
  }
  verify(raw) {
    return this.storage.transaction(() => {
      const link = this.inspect(raw, ['verification','attach']);
      if (link.type === 'attach' && link.user.verified_at) fail('Email was already attached.', 409);
      try { this.storage.db.prepare('UPDATE users SET email = ?, verified_at = ?, display_name = CASE WHEN display_name = \'\' THEN namespace ELSE display_name END WHERE id = ?').run(link.payload.email, new Date().toISOString(), link.owner_id); }
      catch (error) { if (error.message.includes('UNIQUE')) fail('This email is already attached to another account.', 409); throw error; }
      this.storage.db.prepare('UPDATE account_links SET consumed_at = ? WHERE hash = ?').run(Date.now(), link.hash);
      this.storage.audit(link.owner_id, 'email.verify', link.owner_id);
      return link.owner_id;
    });
  }
  async resend(destination, origin) {
    const value = email(destination), user = this.storage.db.prepare('SELECT * FROM users WHERE email = ? AND verified_at IS NULL AND deleted_at IS NULL AND suspended_at IS NULL').get(value);
    if (user) await this.sendLink(user.id, 'verification', value, origin, 60);
  }
  async attach(owner, destination, suppliedPassword, origin) {
    const user = this.user(owner), value = email(destination);
    if (user.verified_at) fail('This account already has a verified email.');
    if (!(await verifyPassword(user, suppliedPassword || ''))) fail('Current password does not match.', 401);
    if (this.user(owner).auth_version !== user.auth_version) fail('Credentials changed. Sign in again.', 409);
    if (this.storage.db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(value, owner)) fail('This email is already registered.', 409);
    await this.sendLink(owner, 'attach', value, origin, 60);
  }
  async recovery(destination, origin) {
    const value = email(destination), user = this.storage.db.prepare('SELECT * FROM users WHERE email = ? AND verified_at IS NOT NULL AND deleted_at IS NULL AND suspended_at IS NULL').get(value);
    if (user) await this.sendLink(user.id, 'reset', value, origin);
  }
  invalidate(owner) {
    this.storage.db.prepare('DELETE FROM sessions WHERE owner_id = ?').run(owner);
    this.storage.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL').run(Date.now(), owner);
    this.storage.db.prepare('UPDATE account_links SET consumed_at = ? WHERE owner_id = ? AND consumed_at IS NULL').run(Date.now(), owner);
  }
  async reset(raw, newPassword) {
    const auth = await passwordAuth(password(newPassword));
    this.storage.transaction(() => {
      const link = this.inspect(raw, ['reset','recovery']);
      this.storage.db.prepare('UPDATE users SET auth = ?, auth_version = auth_version + 1 WHERE id = ?').run(JSON.stringify(auth), link.owner_id);
      if (link.type === 'recovery') {
        try {
          this.storage.db.prepare("UPDATE users SET email = ?, verified_at = ?, display_name = CASE WHEN display_name = '' THEN namespace ELSE display_name END WHERE id = ?").run(link.payload.email, new Date().toISOString(), link.owner_id);
        } catch (error) {
          if (error.message.includes('UNIQUE')) fail('This email is already attached to another account.', 409);
          throw error;
        }
      }
      this.invalidate(link.owner_id); this.storage.audit(link.owner_id, 'password.reset', link.owner_id);
    });
  }
  async changePassword(owner, current, next) {
    const user = this.user(owner);
    if (!(await verifyPassword(user, current || ''))) fail('Current password does not match.', 401);
    const auth = await passwordAuth(password(next));
    this.storage.transaction(() => {
      if (this.user(owner).auth_version !== user.auth_version) fail('Credentials changed. Sign in again.', 409);
      this.storage.db.prepare('UPDATE users SET auth = ?, auth_version = auth_version + 1 WHERE id = ?').run(JSON.stringify(auth), owner);
      this.invalidate(owner); this.storage.audit(owner, 'password.change', owner);
    });
  }
  sessions(owner, currentHash) {
    return this.storage.db.prepare('SELECT hash, created_at, last_seen_at, expires_at, mfa_verified FROM sessions WHERE owner_id = ? AND expires_at > ? ORDER BY created_at DESC').all(owner, Date.now()).map(session => ({ id: session.hash, createdAt: session.created_at, lastSeenAt: session.last_seen_at, expiresAt: session.expires_at, current: session.hash === currentHash, mfaVerified: Boolean(session.mfa_verified) }));
  }
  revokeSession(owner, hash) {
    const result = this.storage.db.prepare('DELETE FROM sessions WHERE owner_id = ? AND hash = ?').run(owner, hash);
    if (!result.changes) fail('Session not found.', 404);
    this.storage.audit(owner, 'session.revoke', owner);
  }
  async invite(actor, destination, origin, days = 7) {
    const value = email(destination);
    if (!Number.isInteger(days) || days < 1 || days > 30) fail('Invite expiry must be 1–30 days.');
    const raw = crypto.randomBytes(32).toString('hex');
    const hash = digest(raw);
    this.storage.db.prepare('INSERT INTO invites VALUES (?, ?, ?, NULL, ?)').run(hash, value, Date.now() + days * 86400000, actor);
    try {
      await this.mailer.send(value, 'SitePaste invitation', `You are invited to create an account:\n${origin}/signup?invite=${raw}\nUse this email address: ${value}\nThis invitation expires in ${days} days and can be used once.`);
    } catch (error) {
      this.storage.db.prepare('DELETE FROM invites WHERE hash = ? AND used_at IS NULL').run(hash);
      throw error;
    }
    this.storage.audit(actor, 'invite.create', 'registration');
  }
  async operatorRecover(namespace, destination, actor, reason, origin) {
    const user = this.storage.user(namespace), value = email(destination);
    if (!user || user.auth || user.deleted_at || user.suspended_at) fail('Recovery is only for an active legacy owner lacking credentials.');
    if (!reason || reason.length < 10) fail('Record the identity-verification evidence in a reason of at least ten characters.');
    if (this.storage.db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(value, user.id)) fail('Email already belongs to another account.');
    await this.sendLink(user.id, 'recovery', value, origin);
    this.storage.audit(actor, 'operator.recovery', user.id, { reason });
  }
  export(owner, publicOrigin) { return this.storage.transaction(() => this.exportSnapshot(owner, publicOrigin)); }
  exportSnapshot(owner, publicOrigin) {
    const user = this.user(owner);
    return { version: 1, exportedAt: new Date().toISOString(), account: { id: user.id, handle: user.namespace, email: user.email, displayName: user.display_name, verifiedAt: user.verified_at, createdAt: user.created_at }, folders: this.storage.folders(owner).map(f => ({ id:f.id, name:f.name, parentId:f.parent_id })),
      pages: this.storage.db.prepare('SELECT * FROM pages WHERE owner_id = ?').all(owner).map(p => ({ id:p.id, slug:p.slug, url:`${publicOrigin}/${user.namespace}/${p.slug}.html`, title:p.title, filename:p.original_name, folderId:p.folder_id, revision:p.revision, published:Boolean(p.published), deletedAt:p.deleted_at,
        revisions:this.storage.db.prepare('SELECT * FROM revisions WHERE page_id = ? ORDER BY number').all(p.id).map(r => ({ revision:r.number, title:r.title, filename:r.original_name, createdAt:r.created_at, html:this.storage.content(r).toString('utf8') })) })) };
  }
  async delete(owner, suppliedPassword, confirmation) {
    const user = this.user(owner);
    if (user.role === 'admin') fail('An operator must remove the administrator role before account deletion.');
    if (confirmation !== user.namespace || !(await verifyPassword(user, suppliedPassword || ''))) fail('Confirm your handle and current password to delete this account.', 401);
    this.storage.transaction(() => {
      const current = this.user(owner);
      if (current.role === 'admin') fail('An operator must remove the administrator role before account deletion.');
      if (current.auth_version !== user.auth_version) fail('Credentials changed. Sign in again.', 409);
    const content = this.storage.db.prepare('SELECT DISTINCT r.content_path FROM revisions r JOIN pages p ON p.id = r.page_id WHERE p.owner_id = ?').all(owner);
    for (const file of ['auth.json','index.json']) { const relative = path.join('users', user.namespace, file); if (fs.existsSync(path.join(this.storage.dataDir, relative))) content.push({content_path: relative}); }
      for (const row of content) this.storage.db.prepare('INSERT OR IGNORE INTO pending_purge VALUES (?, ?)').run(row.content_path, owner);
      this.invalidate(owner);
      this.storage.db.prepare('DELETE FROM api_tokens WHERE owner_id = ?').run(owner);
      this.storage.db.prepare('DELETE FROM mfa_recovery_codes WHERE owner_id = ?').run(owner);
      this.storage.db.prepare('DELETE FROM account_links WHERE owner_id = ?').run(owner);
      this.storage.db.prepare('DELETE FROM idempotency WHERE owner_id = ?').run(owner);
      this.storage.db.prepare('DELETE FROM revisions WHERE page_id IN (SELECT id FROM pages WHERE owner_id = ?)').run(owner);
      this.storage.db.prepare("UPDATE pages SET folder_id = NULL, published = 0, deleted_at = ?, title = '[deleted]', original_name = '', content_path = '', bytes = 0 WHERE owner_id = ?").run(new Date().toISOString(), owner);
      this.storage.db.prepare('UPDATE folders SET parent_id = NULL WHERE owner_id = ?').run(owner);
      this.storage.db.prepare('DELETE FROM folders WHERE owner_id = ?').run(owner);
      this.storage.db.prepare("UPDATE users SET email = NULL, verified_at = NULL, auth = NULL, display_name = '', mfa_secret = NULL, mfa_counter = -1, deleted_at = ?, suspended_at = ?, auth_version = auth_version + 1 WHERE id = ?").run(new Date().toISOString(), new Date().toISOString(), owner);
      this.storage.db.prepare("UPDATE audit SET details = '{}' WHERE actor = ? OR target = ?").run(owner, owner);
      this.storage.audit(owner, 'account.delete', owner);
    });
    this.purge(); this.mailer.removeRecipient(user.email);
    // Old legacy credential/index files are no longer authoritative and must not retain deleted credentials.
    const legacy = path.join(this.storage.dataDir, 'users', user.namespace);
    if (fs.existsSync(legacy)) fs.rmSync(legacy, { recursive:true, force:true });
  }
  purge() {
    for (const row of this.storage.db.prepare('SELECT * FROM pending_purge').all()) {
      const target = path.resolve(this.storage.dataDir, row.path);
      if (!target.startsWith(this.storage.dataDir + path.sep)) fail('Unsafe purge path.', 500);
      fs.rmSync(target, { force:true }); this.storage.db.prepare('DELETE FROM pending_purge WHERE path = ?').run(row.path);
    }
  }
}
module.exports = { Accounts, email, password };
