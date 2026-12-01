const { fail } = require('./storage');
class Admin {
  constructor(storage, isolated, mfa) { this.storage = storage; this.isolated = isolated; this.mfa = mfa; }
  authorize(session) {
    if (!this.isolated) fail('Administration requires separate management and hosting origins.', 503);
    this.mfa.available();
    if (!session?.owner_id || session.role !== 'admin') fail('Administrator access is required.', 403);
    if (!session.verified_at) fail('Administrator access requires a verified email.', 403);
    if (!session.mfa_secret || !session.mfa_verified) fail('Administrator access requires verified MFA.', 403);
  }
  bootstrap(namespace, actor) {
    const user = this.storage.user(namespace);
    if (!user || !user.auth || user.suspended_at) fail('Choose an existing account with credentials.');
    this.storage.transaction(() => {
      this.storage.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(user.id);
      this.storage.db.prepare('DELETE FROM sessions WHERE owner_id = ?').run(user.id);
      this.storage.audit(actor, 'admin.bootstrap', user.id);
    });
  }
  summary(query = '') {
    const users = this.storage.db.prepare(`SELECT id, namespace, email, display_name, role, suspended_at, quota_bytes, created_at FROM users WHERE deleted_at IS NULL AND (namespace LIKE ? OR email LIKE ?) ORDER BY namespace LIMIT 100`).all(`%${query}%`, `%${query}%`);
    const pages = this.storage.db.prepare(`SELECT p.*, u.namespace, u.deleted_at AS owner_deleted_at FROM pages p JOIN users u ON u.id = p.owner_id WHERE p.title LIKE ? OR p.slug LIKE ? OR u.namespace LIKE ? ORDER BY p.updated_at DESC LIMIT 100`).all(...Array(3).fill(`%${query}%`));
    const counts = this.storage.db.prepare(`SELECT (SELECT COUNT(*) FROM users WHERE deleted_at IS NULL) AS users, (SELECT COUNT(*) FROM pages WHERE deleted_at IS NULL) AS pages,
      (SELECT COALESCE(SUM(bytes), 0) FROM (SELECT content_path, MAX(bytes) AS bytes FROM revisions GROUP BY content_path)) AS storage_bytes`).get();
    return { users, pages, counts, errors: this.storage.db.prepare('SELECT * FROM recent_errors ORDER BY id DESC LIMIT 30').all(),
      audit: this.storage.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 50').all(),
      backups: this.storage.db.prepare('SELECT * FROM backups ORDER BY created_at DESC LIMIT 10').all(),
      registration: this.storage.db.prepare("SELECT value FROM settings WHERE key = 'registration'").get().value };
  }
  userAction(actor, target, action, value) {
    this.storage.transaction(() => {
      const user = this.storage.db.prepare('SELECT * FROM users WHERE id = ?').get(target);
      if (!user || user.deleted_at) fail('User not found.', 404);
      if (target === actor && (action === 'suspend' || action === 'revoke')) fail('You cannot suspend or revoke your own administrator account.');
      if (target === actor && action === 'quota' && value === 0) fail('You cannot set a zero-byte quota on your own administrator account.');
      if (action === 'suspend' || action === 'resume') {
        this.storage.db.prepare('UPDATE users SET suspended_at = ? WHERE id = ?').run(action === 'suspend' ? new Date().toISOString() : null, target);
      } else if (action === 'quota') {
        if (value !== null && (!Number.isSafeInteger(value) || value < 0)) fail('Quota must be a nonnegative byte count or unlimited.');
        this.storage.db.prepare('UPDATE users SET quota_bytes = ? WHERE id = ?').run(value, target);
      } else if (action !== 'revoke') fail('Unknown user action.');
      if (action === 'suspend' || action === 'revoke') {
        this.storage.db.prepare('DELETE FROM sessions WHERE owner_id = ?').run(target);
        this.storage.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL').run(Date.now(), target);
      }
      this.storage.audit(actor, `user.${action}`, target, action === 'quota' ? { quotaBytes: value } : {});
    });
  }
  pageAction(actor, target, action) {
    this.storage.transaction(() => {
      const page = this.storage.db.prepare('SELECT * FROM pages WHERE id = ?').get(target);
      if (!page) fail('Page not found.', 404);
      const owner = this.storage.db.prepare('SELECT deleted_at FROM users WHERE id = ?').get(page.owner_id);
      if (owner?.deleted_at || !this.storage.db.prepare('SELECT page_id FROM revisions WHERE page_id = ? LIMIT 1').get(target)) fail('Permanently deleted pages cannot be restored.', 410);
      if (!['unpublish', 'restore'].includes(action)) fail('Unknown page action.');
      this.storage.db.prepare('UPDATE pages SET published = ?, deleted_at = CASE WHEN ? = 1 THEN NULL ELSE deleted_at END WHERE id = ?').run(action === 'restore' ? 1 : 0, action === 'restore' ? 1 : 0, target);
      this.storage.audit(actor, `page.${action}`, target);
    });
  }
  registration(actor, mode) {
    if (!['closed', 'invite-only', 'open'].includes(mode)) fail('Choose closed, invite-only or open registration.');
    this.storage.transaction(() => { this.storage.db.prepare("UPDATE settings SET value = ? WHERE key = 'registration'").run(mode); this.storage.audit(actor, 'registration.change', 'registration', { mode }); });
  }
}
module.exports = { Admin };
