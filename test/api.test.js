const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { SCOPES } = require('../lib/tokens');
async function app(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitepaste-api-'));
  const instance = createApp({ dataDir: dir });
  await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { instance.server.closeAllConnections(); await new Promise(resolve => instance.server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${instance.server.address().port}`;
  const owner = instance.storage.createUser('alice', {}).id;
  instance.storage.db.prepare('UPDATE users SET email = ?, verified_at = ? WHERE id = ?').run('alice@example.test',new Date().toISOString(),owner);
  const token = instance.tokens.issue(owner, 'Harness', SCOPES).token;
  const api = async (route, method = 'GET', body, credential = token) => {
    const response = await fetch(`${origin}/api/v1/${route}`, { method, headers: { Authorization: `Bearer ${credential}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  return { ...instance, origin, owner, token, api };
}

test('API publish, retrieve, stale update, move, revision inspection and restore preserve URL', async t => {
  const { api, origin, storage, owner } = await app(t);
  const folder = (await api('folders', 'POST', { name: 'Reports' })).body;
  const created = await api('pages', 'POST', { html: '<html>one</html>', filename: 'one.html', title: 'Report', folderId: folder.id, idempotencyKey: 'create-one' });
  assert.equal(created.status, 201); const page = created.body;
  assert.equal(page.folder.id, folder.id); assert.equal(page.revision, 1); assert.ok(page.url.startsWith(origin));
  assert.equal((await api(`pages/${page.id}`)).body.html, '<html>one</html>');
  assert.equal((await api(`pages/${page.id}`, 'PATCH', { html: '<html>two</html>' })).status, 400);
  const updated = await api(`pages/${page.id}`, 'PATCH', { html: '<html>two</html>', expectedRevision: 1 });
  assert.equal(updated.status, 200); assert.equal(updated.body.revision, 2); assert.equal(updated.body.url, page.url);
  assert.equal((await api(`pages/${page.id}`, 'PATCH', { html: '<html>stale</html>', expectedRevision: 1 })).status, 409);
  const moved = await api(`pages/${page.id}/move`, 'POST', { folderId: null, expectedRevision: 2 }); assert.equal(moved.body.revision, 3); assert.equal(moved.body.folder, null);
  const revisions = await api(`pages/${page.id}/revisions`); assert.equal(revisions.body.revisions.length, 3);
  assert.equal((await api(`pages/${page.id}/revisions/1`)).body.html, '<html>one</html>');
  const restored = await api(`pages/${page.id}/restore`, 'POST', { revision: 1, expectedRevision: 3 });
  assert.equal(restored.status, 200); assert.equal(restored.body.revision, 4); assert.equal(restored.body.url, page.url);
  assert.equal(await (await fetch(page.url)).text(), '<html>one</html>');
  assert.equal(storage.page(owner, page.id).revision, 4);
});

test('concurrent idempotent create retries publish one page and preserve the original response after edits', async t => {
  const { api, storage, owner } = await app(t);
  const folder = (await api('folders', 'POST', { name: 'Temporary' })).body;
  const input = { html: '<html>idempotent</html>', title: 'Original', folderId: folder.id, idempotencyKey: 'retry-key' };
  const responses = await Promise.all(Array.from({ length: 10 }, () => api('pages', 'POST', input)));
  assert.ok(responses.every(r => r.status === 201));
  assert.equal(new Set(responses.map(r => r.body.id)).size, 1); assert.equal(storage.pages(owner).length, 1);
  assert.equal((await api('pages', 'POST', { ...input, html: '<html>changed</html>' })).status, 409);
  const original = responses[0].body;
  await api(`pages/${original.id}`, 'PATCH', { title: 'New title', expectedRevision: 1 });
  storage.deleteFolder(owner, folder.id);
  const replay = await api('pages', 'POST', input);
  // A retry does not create another page, even if the old destination was removed.
  assert.equal(replay.status, 201); assert.deepEqual(replay.body, original);
});

test('tokens are hashed, scoped, expire and revoke; ownership and validation apply to every API operation', async t => {
  const { api, tokens, storage, owner } = await app(t);
  const issued = tokens.issue(owner, 'Read only', ['pages:read']);
  assert.equal(storage.db.prepare('SELECT * FROM api_tokens WHERE hash = ?').get(issued.token), undefined);
  assert.equal((await api('pages', 'POST', { html: '<html>bad</html>' }, issued.token)).status, 403);
  assert.equal((await api('pages', 'GET', undefined, issued.token)).status, 200);
  tokens.revoke(owner, issued.id); assert.equal((await api('pages', 'GET', undefined, issued.token)).status, 401);
  const expiring = tokens.issue(owner, 'Expired', SCOPES); storage.db.prepare('UPDATE api_tokens SET expires_at = 0 WHERE id = ?').run(expiring.id);
  assert.equal((await api('pages', 'GET', undefined, expiring.token)).status, 401);
  const stranger = storage.createUser('bob', {}).id;
  storage.db.prepare('UPDATE users SET email = ?, verified_at = ? WHERE id = ?').run('bob@example.test',new Date().toISOString(),stranger);
  const strangerToken = tokens.issue(stranger, 'Bob', SCOPES).token;
  const page = (await api('pages', 'POST', { html: '<html>private source</html>' })).body;
  const folder = (await api('folders', 'POST', { name: 'Private' })).body;
  for (const [route, method, body] of [[`pages/${page.id}`, 'GET'], [`pages/${page.id}`, 'PATCH', { html: '<html>stolen</html>', expectedRevision: 1 }], [`pages/${page.id}/revisions`, 'GET'], [`pages/${page.id}/restore`, 'POST', { revision: 1, expectedRevision: 1 }], [`pages/${page.id}/move`, 'POST', { folderId: null, expectedRevision: 1 }], ['folders', 'POST', { name: 'Nested', parentId: folder.id }], ['pages', 'POST', { html: '<html>new</html>', folderId: folder.id }]]) {
    assert.equal((await api(route, method, body, strangerToken)).status, 404, route);
  }
  assert.equal((await api('pages', 'POST', { html: '<html>new</html>', unexpected: true })).status, 400);
});

test('concurrent expected-revision edits allow one winner and retain the losing edit’s source', async t => {
  const { api } = await app(t);
  const page = (await api('pages', 'POST', { html: '<html>original</html>' })).body;
  const responses = await Promise.all(['first', 'second'].map(text => api(`pages/${page.id}`, 'PATCH', { html: `<html>${text}</html>`, expectedRevision: 1 })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.equal((await api(`pages/${page.id}/revisions`)).body.revisions.length, 2);
  assert.equal((await api(`pages/${page.id}/revisions/1`)).body.html, '<html>original</html>');
});

test('a token revoked while its request body is pending cannot mutate pages', async t => {
  const http = require('node:http');
  const { origin, storage, owner, tokens } = await app(t);
  const issued = tokens.issue(owner, 'Pending request', ['pages:write']);
  const body = JSON.stringify({ html: '<html>pending token</html>' }); let request;
  const response = new Promise((resolve, reject) => {
    request = http.request(`${origin}/api/v1/pages`, { method: 'POST', headers: { Authorization: `Bearer ${issued.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    request.on('error', reject); request.write(body.slice(0, 5));
  });
  tokens.revoke(owner, issued.id); request.end(body.slice(5));
  assert.equal(await response, 401); assert.equal(storage.pages(owner).length, 0);
});

test('repeated failed API authentication attempts are rate-limited', async t => {
  const { api } = await app(t);
  for (let n = 0; n < 30; n++) assert.equal((await api('pages', 'GET', undefined, 'sp_' + '0'.repeat(64))).status, 401);
  assert.equal((await api('pages', 'GET', undefined, 'sp_' + '0'.repeat(64))).status, 429);
});

test('API page responses expose published status', async t => {
  const { api, storage } = await app(t);
  const created = await api('pages', 'POST', { html: '<html>live</html>' });
  assert.equal(created.status, 201);
  assert.equal(created.body.published, true);
  storage.db.prepare('UPDATE pages SET published = 0 WHERE id = ?').run(created.body.id);
  const fetched = await api(`pages/${created.body.id}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.published, false);
});

test('API supports folder PATCH/DELETE, page DELETE, unfiled/pagination filters and rejects extra path segments', async t => {
  const { api, storage, owner } = await app(t);
  const parent = (await api('folders', 'POST', { name: 'Parent' })).body;
  const child = (await api('folders', 'POST', { name: 'Child', parentId: parent.id })).body;
  const patched = await api(`folders/${child.id}`, 'PATCH', { name: 'Renamed', parentId: null });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.name, 'Renamed');
  assert.equal(patched.body.parentId, null);

  const p1 = (await api('pages', 'POST', { html: '<html>1</html>', title: 'Filed', folderId: child.id })).body;
  const p2 = (await api('pages', 'POST', { html: '<html>2</html>', title: 'Unfiled A' })).body;
  const p3 = (await api('pages', 'POST', { html: '<html>3</html>', title: 'Unfiled B' })).body;

  const unfiled = await api('pages?folderId=unfiled');
  assert.equal(unfiled.status, 200);
  assert.equal(unfiled.body.total, 2);
  assert.deepEqual(new Set(unfiled.body.pages.map(p => p.id)), new Set([p2.id, p3.id]));

  const paged = await api('pages?limit=2&offset=1');
  assert.equal(paged.status, 200);
  assert.equal(paged.body.total, 3);
  assert.equal(paged.body.pages.length, 2);
  assert.equal(paged.body.limit, 2);
  assert.equal(paged.body.offset, 1);

  assert.equal((await api(`pages/${p1.id}/move/123`, 'POST', { folderId: null, expectedRevision: 1 })).status, 404);
  assert.equal((await api(`pages/${p1.id}/restore/123`, 'POST', { revision: 1, expectedRevision: 1 })).status, 404);

  const stranger = storage.createUser('bob', {}).id;
  storage.db.prepare('UPDATE users SET email = ?, verified_at = ? WHERE id = ?').run('bob@example.test', new Date().toISOString(), stranger);
  const strangerToken = storage.db ? require('../lib/tokens').Tokens : null;
  const bobToken = new strangerToken(storage).issue(stranger, 'Bob', SCOPES).token;
  assert.equal((await api(`folders/${child.id}`, 'PATCH', { name: 'Stolen' }, bobToken)).status, 404);
  assert.equal((await api(`folders/${child.id}`, 'DELETE', undefined, bobToken)).status, 404);
  assert.equal((await api(`pages/${p1.id}?expectedRevision=1`, 'DELETE', undefined, bobToken)).status, 404);

  const delFolder = await api(`folders/${child.id}`, 'DELETE');
  assert.equal(delFolder.status, 200);
  assert.equal(storage.page(owner, p1.id).folder_id, null);

  assert.equal((await api(`pages/${p1.id}?expectedRevision=1`, 'DELETE')).status, 409);
  const delPage = await api(`pages/${p1.id}?expectedRevision=2`, 'DELETE');
  assert.equal(delPage.status, 200);
  assert.equal(delPage.body.id, p1.id);
  assert.equal(storage.pages(owner).length, 2);
});
