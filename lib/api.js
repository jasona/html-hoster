const { z } = require('zod');
const { fail } = require('./storage');
const id = z.string().uuid();
const expectedRevision = z.number().int().positive().safe();
const folderId = id.nullable().optional();
const title = z.string().trim().min(1).max(200).optional();
function schema(shape, input) {
  const result = z.object(shape).strict().safeParse(input);
  if (!result.success) fail(result.error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; '));
  return result.data;
}
function createApi(storage, pages, tokens) {
  return async (req, pathname, url, origin, readJSON) => {
    const route = pathname.slice('/api/v1'.length);
    const method = req.method;
    const folderRoute = route.startsWith('/folders');
    const scope = `${folderRoute ? 'folders' : 'pages'}:${method === 'GET' ? 'read' : 'write'}`;
    const owner = tokens.verify(req, scope);
    const read = readJSON;
    readJSON = async () => {
      const body = await read();
      if (tokens.verify(req, scope) !== owner) fail('Token identity changed.', 401);
      return body;
    };
    const result = page => pages.result(owner, page, origin);
    if (route === '/pages' && method === 'GET') {
      const query = (url.searchParams.get('q') || '').toLowerCase();
      const folder = url.searchParams.get('folderId');
      const unfiled = folder === 'unfiled' || folder === 'null';
      if (folder && !unfiled) storage.folder(owner, folder);
      const limitParam = url.searchParams.get('limit');
      const offsetParam = url.searchParams.get('offset');
      let limit = null, offset = 0;
      if (limitParam !== null) {
        if (!/^\d+$/.test(limitParam)) fail('limit must be an integer between 1 and 200.');
        limit = Number(limitParam);
        if (limit < 1 || limit > 200) fail('limit must be an integer between 1 and 200.');
      }
      if (offsetParam !== null) {
        if (!/^\d+$/.test(offsetParam)) fail('offset must be a nonnegative integer.');
        offset = Number(offsetParam);
        if (!Number.isSafeInteger(offset)) fail('offset must be a nonnegative integer.');
      }
      const all = storage.pages(owner).filter(p => (unfiled ? !p.folder_id : !folder || p.folder_id === folder) && (!query || `${p.title}\n${p.original_name}\n${p.slug}`.toLowerCase().includes(query)));
      all.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
      const total = all.length;
      const paged = limit !== null ? all.slice(offset, offset + limit) : offset ? all.slice(offset) : all;
      return { status: 200, body: { pages: paged.map(result), total, ...(limit !== null ? { limit } : {}), ...(offset ? { offset } : {}) } };
    }
    if (route === '/pages' && method === 'POST') {
      const input = schema({ html: z.string(), filename: z.string().max(200).optional(), title, folderId, idempotencyKey: z.string().max(200).optional() }, await readJSON());
      const key = req.headers['idempotency-key'];
      if (key && input.idempotencyKey && key !== input.idempotencyKey) fail('Idempotency header and body keys must match.');
      const page = pages.create(owner, { upload: pages.upload(input.html, input.filename), title: input.title, folderId: input.folderId, idempotencyKey: key || input.idempotencyKey });
      return { status: 201, body: result(page) };
    }
    const pageRoute = /^\/pages\/([^/]+)(?:\/(?:(revisions)(?:\/(\d+))?|(restore|move)))?$/.exec(route);
    if (pageRoute) {
      const [, pageId, revisionsOp, revisionNumber, actionOp] = pageRoute;
      const operation = revisionsOp || actionOp;
      if (!id.safeParse(pageId).success) fail('Invalid page ID.');
      const page = storage.page(owner, pageId);
      if (!operation && method === 'GET') return { status: 200, body: { ...result(page), html: (await storage.contentAsync(page)).toString('utf8') } };
      if (!operation && method === 'PATCH') {
        const input = schema({ html: z.string().optional(), filename: z.string().max(200).optional(), title, folderId, expectedRevision }, await readJSON());
        if (input.html === undefined && input.title === undefined && input.folderId === undefined) fail('Supply HTML, title or folderId to update.');
        if (input.filename !== undefined && input.html === undefined) fail('A filename requires replacement HTML.');
        const changes = {};
        if (input.html !== undefined) changes.upload = pages.upload(input.html, input.filename || page.original_name);
        if (input.title !== undefined) changes.title = input.title;
        if (input.folderId !== undefined) changes.folderId = input.folderId;
        return { status: 200, body: result(pages.update(owner, pageId, changes, input.expectedRevision)) };
      }
      if (!operation && method === 'DELETE') {
        const revParam = url.searchParams.get('expectedRevision');
        let rev;
        if (revParam !== null) {
          if (!/^[1-9]\d*$/.test(revParam)) fail('A positive expected revision is required.');
          rev = Number(revParam);
        } else {
          rev = schema({ expectedRevision }, await readJSON()).expectedRevision;
        }
        const deleted = pages.delete(owner, pageId, rev);
        return { status: 200, body: { id: deleted.id, slug: deleted.slug, deletedAt: deleted.deleted_at } };
      }
      if (operation === 'move' && method === 'POST') {
        const input = schema({ folderId: id.nullable(), expectedRevision }, await readJSON());
        return { status: 200, body: result(pages.update(owner, pageId, { folderId: input.folderId }, input.expectedRevision)) };
      }
      if (operation === 'revisions' && method === 'GET') {
        const revisions = storage.revisions(owner, pageId);
        if (revisionNumber) {
          const revision = revisions.find(r => r.number === Number(revisionNumber));
          if (!revision) fail('Revision not found.', 404);
          return { status: 200, body: { ...result(page), revision: revision.number, title: revision.title, filename: revision.original_name, bytes: revision.bytes, html: (await storage.contentAsync(revision)).toString('utf8') } };
        }
        return { status: 200, body: { ...result(page), revisions: revisions.map(r => ({ revision: r.number, title: r.title, filename: r.original_name, bytes: r.bytes, createdAt: r.created_at })) } };
      }
      if (operation === 'restore' && method === 'POST') {
        const input = schema({ revision: expectedRevision, expectedRevision }, await readJSON());
        return { status: 200, body: result(pages.restore(owner, pageId, input.revision, input.expectedRevision)) };
      }
    }
    if (route === '/folders' && method === 'GET') return { status: 200, body: { folders: storage.folders(owner).map(f => ({ id: f.id, name: f.name, parentId: f.parent_id })) } };
    if (route === '/folders' && method === 'POST') {
      const input = schema({ name: z.string().trim().min(1).max(200), parentId: id.nullable().optional() }, await readJSON());
      const folderId = storage.createFolder(owner, input.name, input.parentId);
      const folder = storage.folder(owner, folderId);
      return { status: 201, body: { id: folder.id, name: folder.name, parentId: folder.parent_id } };
    }
    const folderItemRoute = /^\/folders\/([^/]+)$/.exec(route);
    if (folderItemRoute) {
      const folderId = folderItemRoute[1];
      if (!id.safeParse(folderId).success) fail('Invalid folder ID.');
      if (method === 'PATCH') {
        const input = schema({ name: z.string().trim().min(1).max(200).optional(), parentId: id.nullable().optional() }, await readJSON());
        if (input.name === undefined && !Object.hasOwn(input, 'parentId')) fail('Supply name or parentId to update.');
        const existing = storage.folder(owner, folderId);
        storage.editFolder(owner, folderId, input.name ?? existing.name, Object.hasOwn(input, 'parentId') ? input.parentId : existing.parent_id);
        const updated = storage.folder(owner, folderId);
        return { status: 200, body: { id: updated.id, name: updated.name, parentId: updated.parent_id } };
      }
      if (method === 'DELETE') {
        storage.deleteFolder(owner, folderId);
        return { status: 200, body: { deleted: true, id: folderId } };
      }
    }
    fail('API route not found.', 404);
  };
}
module.exports = { createApi };
