const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

function fail(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}
function name(value) {
  const result = String(value || '').trim();
  if (!result || result.length > 200) fail('Use a name between 1 and 200 characters.');
  return result;
}

class Storage {
  constructor(dataDir, { dryRun = false, sourceDatabase = null } = {}) {
    this.dataDir = path.resolve(dataDir);
    if (!dryRun) fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dryRun ? ':memory:' : path.join(this.dataDir, 'sitepaste.sqlite'));
    if (!dryRun) fs.chmodSync(path.join(this.dataDir, 'sitepaste.sqlite'), 0o600);
    const sourcePath = sourceDatabase || path.join(this.dataDir, 'sitepaste.sqlite');
    if (dryRun && fs.existsSync(sourcePath)) {
      const source = new DatabaseSync(sourcePath, { readOnly: true });
      const quote = value => '"' + value.replaceAll('"', '""') + '"';
      try {
        this.db.exec('PRAGMA foreign_keys = OFF;');
        source.exec('BEGIN');
        const objects = source.prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all();
        for (const object of objects.filter(o => o.type === 'table')) {
          this.db.exec(object.sql);
          const rows = source.prepare(`SELECT * FROM ${quote(object.name)}`).all();
          for (const row of rows) {
            const columns = Object.keys(row);
            this.db.prepare(`INSERT INTO ${quote(object.name)} (${columns.map(quote).join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...Object.values(row));
          }
        }
        for (const object of objects.filter(o => o.type !== 'table')) this.db.exec(object.sql);
      } finally { if (source.isTransaction) source.exec('ROLLBACK'); source.close(); }
    }
    this.db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;`);
    if (!dryRun) this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, namespace TEXT NOT NULL UNIQUE, auth TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
        parent_id TEXT, name TEXT NOT NULL, UNIQUE(owner_id, id),
        FOREIGN KEY(owner_id, parent_id) REFERENCES folders(owner_id, id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS folder_names ON folders(owner_id, COALESCE(parent_id, ''), name);
      CREATE TABLE IF NOT EXISTS pages (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), slug TEXT NOT NULL,
        folder_id TEXT, title TEXT NOT NULL, original_name TEXT NOT NULL, bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, content_path TEXT NOT NULL,
        UNIQUE(owner_id, slug), FOREIGN KEY(owner_id, folder_id) REFERENCES folders(owner_id, id)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY, owner_id TEXT REFERENCES users(id), csrf TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS page_folders ON pages(owner_id, folder_id);
      CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires_at);
    `);
    try {
      this.migration = this.importLegacy();
      this.upgradeSchema();
      this.upgradeAdminSchema();
      this.upgradeAccountSchema();
      this.upgradeRecoveryCodesSchema();
      this.migration.schemaVersions = this.db.prepare('SELECT version FROM migrations ORDER BY version').all().map(row => row.version);
      this.migration.currentUsers = this.db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
      this.migration.currentPages = this.db.prepare('SELECT COUNT(*) AS count FROM pages WHERE deleted_at IS NULL').get().count;
      if (dryRun) {
        for (const page of this.db.prepare('SELECT * FROM pages WHERE deleted_at IS NULL').all()) this.content(page);
        for (const revision of this.db.prepare('SELECT r.* FROM revisions r JOIN pages p ON p.id = r.page_id WHERE p.deleted_at IS NULL').all()) this.content(revision);
        if (this.db.prepare('PRAGMA foreign_key_check').all().length) fail('Database ownership references are invalid.', 500);
      }
    } catch (error) { this.db.close(); throw error; }
  }
  upgradeSchema() {
    this.transaction(() => {
      if (this.db.prepare('SELECT version FROM migrations WHERE version = 2').get()) return;
      this.db.exec(`ALTER TABLE pages ADD COLUMN deleted_at TEXT;
        CREATE TABLE url_reservations (owner_id TEXT NOT NULL REFERENCES users(id), slug TEXT NOT NULL,
          PRIMARY KEY(owner_id, slug));
        INSERT INTO url_reservations SELECT owner_id, slug FROM pages;
        INSERT INTO migrations VALUES (2);`);
    });
    this.transaction(() => {
      if (this.db.prepare('SELECT version FROM migrations WHERE version = 3').get()) return;
      this.db.exec(`ALTER TABLE pages ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
        CREATE TABLE revisions (
          page_id TEXT NOT NULL REFERENCES pages(id), number INTEGER NOT NULL, content_path TEXT NOT NULL,
          title TEXT NOT NULL, original_name TEXT NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY(page_id, number));
        INSERT INTO revisions SELECT id, 1, content_path, title, original_name, bytes, updated_at FROM pages;
        CREATE TABLE api_tokens (
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), hash TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL, scopes TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
          created_at INTEGER NOT NULL, last_used_at INTEGER);
        CREATE TABLE idempotency (
          owner_id TEXT NOT NULL REFERENCES users(id), key TEXT NOT NULL, fingerprint TEXT NOT NULL,
          result TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(owner_id, key));
        INSERT INTO migrations VALUES (3);`);
    });
  }
  upgradeAdminSchema() {
    this.transaction(() => {
      if (this.db.prepare('SELECT version FROM migrations WHERE version = 4').get()) return;
      this.db.exec(`ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user';
        ALTER TABLE users ADD COLUMN suspended_at TEXT;
        ALTER TABLE users ADD COLUMN quota_bytes INTEGER;
        ALTER TABLE users ADD COLUMN mfa_secret TEXT;
        ALTER TABLE users ADD COLUMN mfa_counter INTEGER NOT NULL DEFAULT -1;
        ALTER TABLE sessions ADD COLUMN mfa_verified INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN mfa_pending TEXT;
        ALTER TABLE sessions ADD COLUMN mfa_pending_expires INTEGER;
        ALTER TABLE pages ADD COLUMN published INTEGER NOT NULL DEFAULT 1;
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO settings VALUES ('registration', 'open');
        CREATE TABLE audit (id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, details TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE recent_errors (id INTEGER PRIMARY KEY, method TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL);
        CREATE TABLE backups (id TEXT PRIMARY KEY, location TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL, details TEXT NOT NULL);
        INSERT INTO migrations VALUES (4);`);
    });
  }
  upgradeAccountSchema() {
    this.transaction(() => {
      if (this.db.prepare('SELECT version FROM migrations WHERE version = 5').get()) return;
      this.db.exec(`ALTER TABLE users ADD COLUMN email TEXT;
        ALTER TABLE users ADD COLUMN verified_at TEXT;
        ALTER TABLE users ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
        ALTER TABLE users ADD COLUMN deleted_at TEXT;
        ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
        CREATE UNIQUE INDEX user_email ON users(email COLLATE NOCASE) WHERE email IS NOT NULL;
        ALTER TABLE sessions ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE account_links (hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
          type TEXT NOT NULL, payload TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER,
          auth_version INTEGER NOT NULL);
        CREATE TABLE invites (hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at INTEGER NOT NULL,
          used_at INTEGER, created_by TEXT NOT NULL);
        CREATE TABLE pending_purge (path TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id));
        INSERT INTO migrations VALUES (5);`);
    });
  }
  upgradeRecoveryCodesSchema() {
    this.transaction(() => {
      if (this.db.prepare('SELECT version FROM migrations WHERE version = 6').get()) return;
      this.db.exec(`CREATE TABLE mfa_recovery_codes (
          owner_id TEXT NOT NULL REFERENCES users(id), hash TEXT NOT NULL, used_at INTEGER,
          PRIMARY KEY(owner_id, hash));
        INSERT INTO migrations VALUES (6);`);
    });
  }
  audit(actor, action, target, details = {}) {
    this.db.prepare('INSERT INTO audit(actor, action, target, details, created_at) VALUES (?, ?, ?, ?, ?)').run(actor, action, target, JSON.stringify(details), new Date().toISOString());
  }
  limit(key, max = 10, milliseconds = 15 * 60 * 1000) {
    const now = Date.now();
    this.transaction(() => {
      this.db.prepare('DELETE FROM rate_limits WHERE expires_at <= ?').run(now);
      this.db.prepare(`INSERT INTO rate_limits VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1`).run(key, now + milliseconds);
      if (this.db.prepare('SELECT count FROM rate_limits WHERE key = ?').get(key).count > max) fail('Too many attempts. Try again later.', 429);
    });
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  importLegacy() {
    if (this.db.prepare('SELECT version FROM migrations WHERE version = 1').get()) return { alreadyImported: true };
    const root = path.join(this.dataDir, 'users');
    const owners = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : [];
    const records = [];
    for (const entry of owners) {
      if (!entry.isDirectory()) fail(`Unsupported legacy entry: ${entry.name}`, 500);
      if (!/^[a-z0-9-]+$/.test(entry.name)) fail(`Unsafe owner namespace: ${entry.name}`, 500);
      const dir = path.join(root, entry.name);
      const readJson = (file) => {
        const target = path.join(dir, file);
        if (!fs.existsSync(target)) return null;
        if (!fs.lstatSync(target).isFile()) fail(`Legacy file must be regular: ${target}`, 500);
        return JSON.parse(fs.readFileSync(target, 'utf8'));
      };
      const index = readJson('index.json');
      if (index && (!Array.isArray(index.pages) || (index.user && index.user !== entry.name))) fail(`Invalid index for ${entry.name}`, 500);
      const auth = readJson('auth.json');
      const pages = [];
      const seen = new Set();
      const items = [...(index?.pages || [])];
      // Preserve unindexed HTML left by an interrupted legacy upload, too.
      for (const file of fs.readdirSync(dir)) {
        if (file.endsWith('.html') && !items.some(p => `${p.slug}.html` === file)) items.push({ slug: file.slice(0, -5), originalName: file });
      }
      for (const page of items) {
        if (!/^[a-z0-9-]+$/.test(page.slug) || seen.has(page.slug)) fail(`Invalid or duplicate legacy slug for ${entry.name}`, 500);
        seen.add(page.slug);
        const target = path.join(dir, `${page.slug}.html`);
        const stat = fs.lstatSync(target);
        if (!stat.isFile()) fail(`Legacy page must be regular: ${target}`, 500);
        const created = page.createdAt || stat.mtime.toISOString();
        const updated = page.updatedAt || created;
        if (!Number.isFinite(Date.parse(created)) || !Number.isFinite(Date.parse(updated))) fail(`Invalid legacy timestamp: ${target}`, 500);
        pages.push({ ...page, originalName: page.originalName || `${page.slug}.html`, bytes: stat.size, created, updated,
          contentPath: path.relative(this.dataDir, target) });
      }
      records.push({ namespace: entry.name, auth, pages });
    }
    return this.transaction(() => {
      if (this.db.prepare('SELECT version FROM migrations WHERE version = 1').get()) return { alreadyImported: true };
      for (const owner of records) {
        const id = crypto.randomUUID();
        this.db.prepare('INSERT INTO users(id, namespace, auth, created_at) VALUES (?, ?, ?, ?)').run(id, owner.namespace, owner.auth ? JSON.stringify(owner.auth) : null, new Date().toISOString());
        for (const p of owner.pages) this.db.prepare('INSERT INTO pages (id, owner_id, slug, folder_id, title, original_name, bytes, created_at, updated_at, content_path) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)')
          .run(crypto.randomUUID(), id, p.slug, p.originalName, p.originalName, p.bytes, p.created, p.updated, p.contentPath);
      }
      this.db.prepare('INSERT INTO migrations VALUES (1)').run();
      return { users: records.length, pages: records.reduce((n, r) => n + r.pages.length, 0), accountsWithoutCredentials: records.filter(r => !r.auth).map(r => r.namespace) };
    });
  }
  user(namespace) { return this.db.prepare('SELECT * FROM users WHERE namespace = ?').get(namespace); }
  createUser(namespace, auth) {
    this.db.prepare('INSERT OR IGNORE INTO users(id, namespace, auth, created_at) VALUES (?, ?, ?, ?)').run(crypto.randomUUID(), namespace, JSON.stringify(auth), new Date().toISOString());
    return this.user(namespace);
  }
  folders(owner) { return this.db.prepare('SELECT * FROM folders WHERE owner_id = ? ORDER BY name COLLATE NOCASE, id').all(owner); }
  folder(owner, id) {
    if (!id) return null;
    const folder = this.db.prepare('SELECT * FROM folders WHERE owner_id = ? AND id = ?').get(owner, id);
    if (!folder) fail('Folder not found.', 404);
    return folder;
  }
  createFolder(owner, label, parent) {
    return this.transaction(() => {
      this.checkQuota(owner, 0);
      this.folder(owner, parent);
      const id = crypto.randomUUID();
      try { this.db.prepare('INSERT INTO folders VALUES (?, ?, ?, ?)').run(id, owner, parent || null, name(label)); }
      catch (error) { if (error.message.includes('UNIQUE')) fail('A folder with that name already exists here.', 409); throw error; }
      return id;
    });
  }
  editFolder(owner, id, label, parent) {
    this.transaction(() => {
      this.checkQuota(owner, 0);
      this.folder(owner, id);
      let ancestor = this.folder(owner, parent);
      while (ancestor) {
        if (ancestor.id === id) fail('A folder cannot be moved inside itself or its descendants.');
        ancestor = this.folder(owner, ancestor.parent_id);
      }
      try { this.db.prepare('UPDATE folders SET name = ?, parent_id = ? WHERE owner_id = ? AND id = ?').run(name(label), parent || null, owner, id); }
      catch (error) { if (error.message.includes('UNIQUE')) fail('A folder with that name already exists here.', 409); throw error; }
    });
  }
  deleteFolder(owner, id) {
    this.transaction(() => {
      this.checkQuota(owner, 0);
      this.folder(owner, id);
      const subtree = this.db.prepare(`WITH RECURSIVE tree(id, depth) AS (
        SELECT id, 0 FROM folders WHERE owner_id = ? AND id = ? UNION ALL
        SELECT f.id, tree.depth + 1 FROM folders f JOIN tree ON f.parent_id = tree.id WHERE f.owner_id = ?
      ) SELECT * FROM tree ORDER BY depth DESC`).all(owner, id, owner);
      for (const folder of subtree) {
        const pages = this.db.prepare('SELECT id FROM pages WHERE owner_id = ? AND folder_id = ? AND deleted_at IS NULL').all(owner, folder.id);
        for (const page of pages) {
          this.db.prepare('UPDATE pages SET folder_id = NULL, revision = revision + 1, updated_at = ? WHERE id = ?').run(new Date().toISOString(), page.id);
          this.snapshot(this.page(owner, page.id));
        }
        this.db.prepare('DELETE FROM folders WHERE owner_id = ? AND id = ?').run(owner, folder.id);
      }
    });
  }
  pages(owner) { return this.db.prepare('SELECT * FROM pages WHERE owner_id = ? AND deleted_at IS NULL').all(owner); }
  page(owner, id) {
    const page = this.db.prepare('SELECT * FROM pages WHERE owner_id = ? AND id = ? AND deleted_at IS NULL').get(owner, id);
    if (!page) fail('Page not found.', 404);
    return page;
  }
  movePages(owner, ids, folder, expectedRevisions) {
    if (!ids.length) fail('Select at least one page.');
    this.transaction(() => {
      this.checkQuota(owner, 0);
      this.folder(owner, folder);
      for (const id of ids) this.expected(this.page(owner, id), expectedRevisions?.[id]);
      for (const id of new Set(ids)) {
        this.db.prepare('UPDATE pages SET folder_id = ?, updated_at = ?, revision = revision + 1 WHERE owner_id = ? AND id = ?').run(folder || null, new Date().toISOString(), owner, id);
        this.snapshot(this.page(owner, id));
      }
    });
  }
  title(owner, id, label, expectedRevision) {
    return this.updatePage(owner, id, { title: label }, expectedRevision);
  }
  content(page) { return fs.readFileSync(path.join(this.dataDir, page.content_path)); }
  async contentAsync(page) { return fs.promises.readFile(path.join(this.dataDir, page.content_path)); }
  hosted(namespace, slug) {
    return this.db.prepare('SELECT p.* FROM pages p JOIN users u ON u.id = p.owner_id WHERE u.namespace = ? AND p.slug = ? AND p.deleted_at IS NULL AND p.published = 1 AND u.deleted_at IS NULL').get(namespace, slug);
  }
  checkQuota(owner, additionalBytes) {
    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(owner);
    if (!user || user.suspended_at || user.deleted_at) fail('This account is unavailable.', 403);
    if (additionalBytes > 0 && user.quota_bytes !== null) {
      const used = this.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes FROM (SELECT r.content_path, MAX(r.bytes) AS bytes FROM revisions r JOIN pages p ON p.id = r.page_id WHERE p.owner_id = ? GROUP BY r.content_path)').get(owner).bytes;
      if (used + additionalBytes > user.quota_bytes) fail('Account storage quota exceeded.', 413);
    }
  }
  writeContent(id, content) {
    const relative = path.join('pages', id, `${crypto.randomUUID()}.html`);
    const target = path.join(this.dataDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let descriptor, created = false;
    try {
      descriptor = fs.openSync(target, 'wx', 0o600); created = true;
      fs.writeFileSync(descriptor, content); fs.fsyncSync(descriptor);
      fs.closeSync(descriptor); descriptor = undefined;
      for (const folder of [path.dirname(target), path.dirname(path.dirname(target)), this.dataDir]) {
        const directory = fs.openSync(folder, 'r');
        try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
      }
      return relative;
    } catch (error) {
      if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch {} }
      if (created) { try { fs.unlinkSync(target); } catch { error.orphanContentPath = relative; } }
      throw error;
    }
  }
  cleanupFailedContent(owner, relative, error) {
    const target = relative || error.orphanContentPath;
    if (!target) return;
    try { fs.rmSync(path.join(this.dataDir, target), { force: true }); }
    catch {
      // Record cleanup after the failed write transaction has rolled back.
      this.db.prepare('INSERT OR IGNORE INTO pending_purge VALUES (?, ?)').run(target, owner);
    }
  }
  createPage(owner, upload, folder, label, generateSlug, randomSuffix = () => crypto.randomBytes(8).toString('hex'), idempotency = null) {
    const title = name(label || upload.filename);
    for (let attempt = 0; attempt < 40; attempt++) {
      const slug = attempt < 20 ? generateSlug() : `${generateSlug()}-${randomSuffix()}`;
      if (!/^[a-z0-9-]+$/.test(slug)) fail('Invalid generated slug.', 500);
      const id = crypto.randomUUID();
      let contentPath;
      try {
        return this.transaction(() => {
          if (idempotency) {
            const existing = this.db.prepare('SELECT * FROM idempotency WHERE owner_id = ? AND key = ?').get(owner, idempotency.key);
            if (existing) {
              if (existing.fingerprint !== idempotency.fingerprint) fail('Idempotency key was already used for different input.', 409);
              return JSON.parse(existing.result);
            }
          }
          this.folder(owner, folder);
          this.checkQuota(owner, upload.content.length);
          const timestamp = new Date().toISOString();
          // A reservation survives page removal, so old links can never identify another upload.
          this.db.prepare('INSERT INTO url_reservations VALUES (?, ?)').run(owner, slug);
          this.db.prepare('INSERT INTO pages (id, owner_id, slug, folder_id, title, original_name, bytes, created_at, updated_at, content_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(id, owner, slug, folder || null, title, upload.filename, upload.content.length, timestamp, timestamp, 'pending');
          contentPath = this.writeContent(id, upload.content);
          this.db.prepare('UPDATE pages SET content_path = ? WHERE id = ?').run(contentPath, id);
          const page = this.page(owner, id);
          this.snapshot(page);
          page.folder_snapshot = this.folder(owner, page.folder_id);
          if (idempotency) this.db.prepare('INSERT INTO idempotency VALUES (?, ?, ?, ?, ?)').run(owner, idempotency.key, idempotency.fingerprint, JSON.stringify(page), Date.now());
          return page;
        });
      } catch (error) {
        this.cleanupFailedContent(owner, contentPath, error);
        if (error.message.includes('UNIQUE constraint failed: url_reservations.owner_id, url_reservations.slug')) continue;
        throw error;
      }
    }
    fail('Could not allocate a share URL. Please try again.', 503);
  }
  snapshot(page) {
    this.db.prepare('INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?)').run(page.id, page.revision, page.content_path, page.title, page.original_name, page.bytes, page.updated_at);
  }
  expected(page, revision) {
    if (!Number.isSafeInteger(revision) || revision < 1) fail('A positive expected revision is required.');
    if (page.revision !== revision) fail(`Page changed since revision ${revision}. Current revision is ${page.revision}.`, 409);
  }
  replacePage(owner, id, upload, expectedRevision) {
    return this.updatePage(owner, id, { upload }, expectedRevision);
  }
  updatePage(owner, id, changes, expectedRevision) {
    let contentPath;
    try {
      return this.transaction(() => {
        const page = this.page(owner, id); this.expected(page, expectedRevision);
        this.checkQuota(owner, changes.upload?.content.length || 0);
        const folder = Object.hasOwn(changes, 'folderId') ? changes.folderId || null : page.folder_id;
        this.folder(owner, folder);
        const title = Object.hasOwn(changes, 'title') ? name(changes.title) : page.title;
        contentPath = changes.upload ? this.writeContent(id, changes.upload.content) : page.content_path;
        const filename = changes.upload?.filename || page.original_name;
        const bytes = changes.upload ? changes.upload.content.length : page.bytes;
        this.db.prepare(`UPDATE pages SET content_path = ?, original_name = ?, bytes = ?, title = ?, folder_id = ?,
          updated_at = ?, revision = revision + 1 WHERE owner_id = ? AND id = ?`)
          .run(contentPath, filename, bytes, title, folder, new Date().toISOString(), owner, id);
        const updated = this.page(owner, id); this.snapshot(updated); return updated;
      });
    } catch (error) { this.cleanupFailedContent(owner, changes.upload ? contentPath : null, error); throw error; }
  }
  revisions(owner, id) {
    this.page(owner, id);
    return this.db.prepare('SELECT * FROM revisions WHERE page_id = ? ORDER BY number DESC').all(id);
  }
  restoreRevision(owner, id, number, expectedRevision) {
    const revision = this.revisions(owner, id).find(r => r.number === number);
    if (!revision) fail('Revision not found.', 404);
    return this.updatePage(owner, id, { title: revision.title, upload: { filename: revision.original_name, content: this.content(revision) } }, expectedRevision);
  }
  deletePage(owner, id, expectedRevision = null) {
    return this.transaction(() => {
      this.checkQuota(owner, 0);
      const page = this.page(owner, id);
      if (expectedRevision !== null) this.expected(page, expectedRevision);
      const now = new Date().toISOString();
      this.db.prepare('UPDATE pages SET deleted_at = ?, published = 0, folder_id = NULL WHERE owner_id = ? AND id = ?').run(now, owner, id);
      return { ...page, deleted_at: now, published: 0, previous_folder_id: page.folder_id, folder_id: null };
    });
  }
  close() { this.db.close(); }
}
module.exports = { Storage, fail };
