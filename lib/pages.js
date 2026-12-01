const crypto = require('node:crypto');
const { fail } = require('./storage');
const { validateHtmlUpload } = require('./uploads');
class Pages {
  constructor(storage, generateSlug, maxBytes) { this.storage = storage; this.generateSlug = generateSlug; this.maxBytes = maxBytes; }
  result(owner, page, origin) {
    const user = this.storage.db.prepare('SELECT namespace FROM users WHERE id = ?').get(owner);
    const folder = Object.hasOwn(page, 'folder_snapshot') ? page.folder_snapshot : this.storage.folder(owner, page.folder_id);
    return { id: page.id, url: `${origin}/${user.namespace}/${page.slug}.html`, slug: page.slug, title: page.title,
      filename: page.original_name, folder: folder ? { id: folder.id, name: folder.name, parentId: folder.parent_id } : null,
      revision: page.revision, published: Boolean(page.published), bytes: page.bytes, createdAt: page.created_at, updatedAt: page.updated_at };
  }
  upload(html, filename = 'page.html') {
    if (typeof html !== 'string') fail('HTML must be a string.');
    const upload = validateHtmlUpload({ filename, content: Buffer.from(html) });
    if (upload.content.length > this.maxBytes) fail('Upload is too large.', 413);
    return upload;
  }
  create(owner, { upload, title, folderId, idempotencyKey }) {
    if (upload.content.length > this.maxBytes) fail('Upload is too large.', 413);
    let idempotency = null;
    if (idempotencyKey !== undefined) {
      if (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(idempotencyKey)) fail('Use an idempotency key of 1–200 printable characters.');
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ title: title || upload.filename, folderId: folderId || null, filename: upload.filename })).update(upload.content).digest('hex');
      idempotency = { key: idempotencyKey, fingerprint };
    }
    return this.storage.createPage(owner, upload, folderId, title, this.generateSlug, undefined, idempotency);
  }
  update(owner, id, changes, expectedRevision) {
    if (changes.upload && changes.upload.content.length > this.maxBytes) fail('Upload is too large.', 413);
    return this.storage.updatePage(owner, id, changes, expectedRevision);
  }
  restore(owner, id, revision, expectedRevision) { return this.storage.restoreRevision(owner, id, revision, expectedRevision); }
  delete(owner, id, expectedRevision) { return this.storage.deletePage(owner, id, expectedRevision); }
}
module.exports = { Pages };
