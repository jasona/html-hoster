const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { passwordAuth } = require('../lib/auth');

const instances = new Map();
async function app(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitepaste-http-'));
  const instance = createApp({ dataDir: dir, ...options });
  await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { instance.server.closeAllConnections(); await new Promise(resolve => instance.server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${instance.server.address().port}`; instances.set(origin, instance);
  return { ...instance, origin };
}
function token(html) { return /name="csrf" value="([a-f0-9]+)"/.exec(html)?.[1]; }
function cookie(res) { return res.headers.getSetCookie()[0]?.split(';')[0]; }
async function login(origin, owner, password = 'password12345') {
  const instance = instances.get(origin);
  if (!instance.storage.user(owner)) {
    await instance.accounts.signup({email:`${owner}@example.test`,handle:owner,displayName:owner,password}, origin);
    const message = instance.mailer.messages().filter(m => m.to === `${owner}@example.test`).at(-1);
    instance.accounts.verify(/token=([a-f0-9]{64})/.exec(message.text)[1]);
  }
  const identity = instance.storage.user(owner).email || owner;
  const welcome = await fetch(origin); const guest = cookie(welcome); const csrf = token(await welcome.text());
  const response = await fetch(`${origin}/login`, { method: 'POST', redirect: 'manual', headers: { Cookie: guest }, body: new URLSearchParams({ csrf, identity, password }) });
  assert.equal(response.status, 303);
  const authenticated = cookie(response);
  const dashboard = await fetch(origin, { headers: { Cookie: authenticated } });
  return { cookie: authenticated, csrf: token(await dashboard.text()), guest, guestCsrf: csrf };
}
async function post(origin, route, user, values = {}, headers = {}) {
  return fetch(origin + route, { method: 'POST', redirect: 'manual', headers: { Cookie: user.cookie, ...headers }, body: new URLSearchParams({ csrf: user.csrf, ...values }) });
}
async function upload(origin, user, content, fields = {}, route = '/upload') {
  const body = new FormData(); body.set('csrf', user.csrf); body.set('htmlFile', new Blob([`<html>${content}</html>`], { type: 'text/html' }), 'demo.html');
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return fetch(origin + route, { method: 'POST', redirect: 'manual', headers: { Cookie: user.cookie }, body });
}

test('username cookies are ignored, sessions rotate, CSRF and Origin are enforced, logout revokes access', async t => {
  const { origin, storage } = await app(t);
  const alice = await login(origin, 'alice');
  const forged = await fetch(origin, { headers: { Cookie: 'sitepaste_user=alice' } });
  assert.match(await forged.text(), /name="identity"/);
  assert.equal((await post(origin, '/folders/create', alice, { name: 'Protected', csrf: '' })).status, 403);
  assert.equal((await post(origin, '/folders/create', alice, { name: 'Protected', csrf: 'é'.repeat(64) })).status, 403);
  assert.equal((await post(origin, '/folders/create', alice, { name: 'Protected' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(origin, '/folders/create', alice, { name: 'Protected' }, { Origin: 'null' })).status, 403);
  assert.equal((await post(origin, '/folders/create', { cookie: alice.guest, csrf: alice.guestCsrf }, { name: 'Old session' })).status, 403);
  const rawToken = alice.cookie.split('=')[1];
  assert.equal(storage.db.prepare('SELECT * FROM sessions WHERE hash = ?').get(rawToken), undefined);
  assert.equal((await post(origin, '/logout', alice)).status, 303);
  assert.equal((await post(origin, '/folders/create', alice, { name: 'Revoked' })).status, 403);
});

test('legacy accounts without credentials cannot be claimed; existing password signs in', async t => {
  const { origin, storage } = await app(t);
  const id = storage.createUser('legacy', {}).id;
  storage.db.prepare('UPDATE users SET auth = NULL WHERE id = ?').run(id);
  const welcome = await fetch(origin); const guest = cookie(welcome), csrf = token(await welcome.text());
  const claim = await post(origin, '/setup', { cookie: guest, csrf }, { firstName: 'legacy', password: 'password123' });
  assert.equal(claim.status, 401); assert.equal(storage.user('legacy').auth, null);
  storage.createUser('existing', await passwordAuth('old-password'));
  const wrong = await post(origin, '/setup', { cookie: guest, csrf }, { firstName: 'existing', password: 'wrong-password' });
  assert.equal(wrong.status, 401);
  await login(origin, 'existing', 'old-password');
});

test('expired sessions and malformed cookies are safely unauthenticated', async t => {
  const { origin, storage } = await app(t); const user = await login(origin, 'alice');
  storage.db.prepare('UPDATE sessions SET expires_at = 0').run();
  assert.match(await (await fetch(origin, { headers: { Cookie: user.cookie } })).text(), /name="identity"/);
  assert.equal((await post(origin, '/folders/create', user, { name: 'Expired' })).status, 403);
  assert.equal((await fetch(origin, { headers: { Cookie: 'sitepaste_session=%ZZ' } })).status, 200);
});

test('folder library supports upload destinations, titles, search after moving and public stable URLs', async t => {
  const { origin, storage } = await app(t); const user = await login(origin, 'alice');
  const created = await post(origin, '/folders/create', user, { name: 'Reports' }); assert.equal(created.status, 303);
  const folderId = new URL(created.headers.get('location'), origin).searchParams.get('folder');
  assert.match(await (await fetch(`${origin}/upload?folder=${folderId}`, { headers: { Cookie: user.cookie } })).text(), new RegExp(`value="${folderId}" selected`));
  const published = await upload(origin, user, 'initial', { title: 'Quarterly report', folderId }); assert.equal(published.status, 201);
  const html = await published.text(); const owner = storage.user('alice').id, page = storage.pages(owner)[0];
  const url = `${origin}/alice/${page.slug}.html`;
  assert.ok(html.includes(url)); assert.equal(page.folder_id, folderId);
  assert.equal((await post(origin, '/pages/title', user, { pageId: page.id, title: 'Annual report', expectedRevision: 1 })).status, 303);
  const moved = await post(origin, '/pages/move', user, { pageIds: page.id, folderId: '', expectedRevisions: JSON.stringify({[page.id]:2}) }); assert.equal(moved.status, 303);
  const search = await fetch(`${origin}/?q=annual`, { headers: { Cookie: user.cookie } }); assert.match(await search.text(), /Annual report/);
  assert.equal((await post(origin, '/folders/delete', user, { folderId })).status, 303);
  const publicPage = await fetch(url); assert.equal(await publicPage.text(), '<html>initial</html>');
  assert.equal(publicPage.headers.get('content-security-policy'), 'sandbox allow-scripts allow-forms allow-popups');
  const replaced = await upload(origin, user, 'changed', { pageId: page.id, expectedRevision: 3 }, '/replace'); assert.equal(replaced.status, 303);
  assert.equal(await (await fetch(url)).text(), '<html>changed</html>'); assert.equal(storage.page(owner, page.id).title, 'Annual report');
});

test('all management operations reject another owner’s page and folder IDs', async t => {
  const { origin, storage } = await app(t); const alice = await login(origin, 'alice'), bob = await login(origin, 'bob');
  const owner = storage.user('alice').id, folder = storage.createFolder(owner, 'Private');
  assert.equal((await upload(origin, alice, 'private', { folderId: folder })).status, 201);
  const page = storage.pages(owner)[0];
  for (const [route, values] of [
    ['/folders/create', { name: 'Injected', parentId: folder }], ['/folders/edit', { folderId: folder, name: 'Stolen', parentId: '' }],
    ['/folders/delete', { folderId: folder }], ['/pages/title', { pageId: page.id, title: 'Stolen' }],
    ['/pages/move', { pageIds: page.id, folderId: '' }]
  ]) assert.equal((await post(origin, route, bob, values)).status, 404, route);
  assert.equal((await upload(origin, bob, 'stolen', { pageId: page.id }, '/replace')).status, 404);
  assert.equal((await upload(origin, bob, 'stolen', { folderId: folder })).status, 404);
  assert.equal((await fetch(`${origin}/?folder=${folder}`, { headers: { Cookie: bob.cookie } })).status, 404);
  assert.equal(storage.page(owner, page.id).title, 'demo.html');
  assert.equal(storage.content(storage.page(owner, page.id)).toString(), '<html>private</html>');
});

test('concurrent colliding uploads retain every successful upload and content', async t => {
  const { origin, storage } = await app(t, { generateSlug: () => 'amber-apple-arc' }); const user = await login(origin, 'alice');
  const responses = await Promise.all(Array.from({ length: 12 }, (_, index) => upload(origin, user, `upload ${index}`)));
  assert.ok(responses.every(res => res.status === 201));
  const pages = storage.pages(storage.user('alice').id);
  assert.equal(pages.length, 12); assert.equal(new Set(pages.map(p => p.slug)).size, 12);
  assert.deepEqual(new Set(pages.map(p => storage.content(p).toString())), new Set(Array.from({ length: 12 }, (_, index) => `<html>upload ${index}</html>`)));
});

test('secure cookie configuration and upload limits', async t => {
  const { origin } = await app(t, { secureCookies: true, maxBytes: 32 });
  const welcome = await fetch(origin); assert.ok(welcome.headers.get('set-cookie').includes('; Secure'));
  const user = await login(origin, 'alice');
  assert.equal((await upload(origin, user, 'x'.repeat(100))).status, 413);
  assert.equal((await upload(origin, user, 'ok')).status, 201);
});

test('malformed percent encoding and upload boundaries return 400', async t => {
  const { origin } = await app(t); const user = await login(origin, 'alice');
  assert.equal((await fetch(`${origin}/%ZZ`)).status, 400);
  const response = await fetch(`${origin}/upload`, { method: 'POST', headers: { Cookie: user.cookie, 'Content-Type': 'multipart/form-data' }, body: '<html>bad request</html>' });
  assert.equal(response.status, 400);
});

test('logout while a multipart body is pending prevents the pending mutation', async t => {
  const http = require('node:http');
  const { origin, storage } = await app(t); const user = await login(origin, 'alice');
  const boundary = 'pending-body';
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="csrf"\r\n\r\n${user.csrf}\r\n--${boundary}\r\nContent-Disposition: form-data; name="htmlFile"; filename="demo.html"\r\n\r\n<html>pending</html>\r\n--${boundary}--\r\n`;
  let request;
  const response = new Promise((resolve, reject) => {
    request = http.request(`${origin}/upload`, { method: 'POST', headers: { Cookie: user.cookie, 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': Buffer.byteLength(body) } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    request.on('error', reject); request.write(body.slice(0, 30));
  });
  assert.equal((await post(origin, '/logout', user)).status, 303);
  request.end(body.slice(30));
  assert.equal(await response, 403); assert.equal(storage.pages(storage.user('alice').id).length, 0);
});

test('token settings issue one-time secrets, enforce ownership and revoke their API access', async t => {
  const { origin, storage } = await app(t); const alice = await login(origin, 'alice'), bob = await login(origin, 'bob');
  const form = new URLSearchParams({ csrf: alice.csrf, name: 'UI test token', days: '7' }); form.append('scopes', 'pages:read');
  const created = await fetch(`${origin}/tokens/create`, { method: 'POST', headers: { Cookie: alice.cookie }, body: form });
  assert.equal(created.status, 201);
  const html = await created.text(), raw = /value="(sp_[a-f0-9]{64})"/.exec(html)?.[1]; assert.ok(raw);
  const settings = await fetch(`${origin}/tokens`, { headers: { Cookie: alice.cookie } }); assert.ok(!(await settings.text()).includes(raw));
  const apiHeaders = { Authorization: `Bearer ${raw}` };
  assert.equal((await fetch(`${origin}/api/v1/pages`, { headers: apiHeaders })).status, 200);
  const tokenId = storage.db.prepare('SELECT id FROM api_tokens WHERE owner_id = ?').get(storage.user('alice').id).id;
  assert.equal((await post(origin, '/tokens/revoke', bob, { tokenId })).status, 404);
  assert.equal((await post(origin, '/tokens/revoke', alice, { tokenId })).status, 303);
  assert.equal((await fetch(`${origin}/api/v1/pages`, { headers: apiHeaders })).status, 401);
});

test('website revision controls reject stale title, move and replacement forms', async t => {
  const { origin, storage } = await app(t); const user = await login(origin, 'alice');
  await upload(origin, user, 'one'); const owner = storage.user('alice').id, page = storage.pages(owner)[0];
  assert.equal((await post(origin, '/pages/title', user, { pageId: page.id, title: 'New title', expectedRevision: 1 })).status, 303);
  assert.equal((await post(origin, '/pages/title', user, { pageId: page.id, title: 'Stale title', expectedRevision: 1 })).status, 409);
  assert.equal((await post(origin, '/pages/move', user, { pageIds: page.id, folderId: '', expectedRevisions: JSON.stringify({[page.id]:1}) })).status, 409);
  assert.equal((await upload(origin, user, 'stale replacement', { pageId: page.id, expectedRevision: 1 }, '/replace')).status, 409);
  const history = await fetch(`${origin}/revisions?page=${page.id}`, { headers: { Cookie: user.cookie } }); assert.match(await history.text(), /Revision 1/);
  assert.equal((await post(origin, '/revisions/restore', user, { pageId: page.id, revision: 1, expectedRevision: 2 })).status, 303);
  assert.equal(storage.page(owner, page.id).revision, 3);
});

test('internal 500 handler records safe error code and still responds 500 when error logging fails', async t => {
  const { origin, storage } = await app(t); const user = await login(origin, 'alice');
  storage.folder = () => { throw Object.assign(new Error('sensitive internal detail'), { code: 'EIO' }); };
  const first = await fetch(origin, { headers: { Cookie: user.cookie } });
  assert.equal(first.status, 500);
  const body = await first.text();
  assert.ok(!body.includes('sensitive internal detail'));
  const logged = storage.db.prepare('SELECT message FROM recent_errors ORDER BY id DESC LIMIT 1').get();
  assert.equal(logged.message, 'Internal request failure (EIO)');
  storage.db.exec('DROP TABLE recent_errors');
  const second = await fetch(origin, { headers: { Cookie: user.cookie } });
  assert.equal(second.status, 500);
});

test('library recent filter, folder descendant exclusion, folder redirects, migrate redirect, unpublished badge and UTC timestamps work', async t => {
  const { origin, storage } = await app(t); const user = await login(origin, 'alice');
  const owner = storage.user('alice').id;
  const migrate = await fetch(`${origin}/account/migrate`, { redirect: 'manual', headers: { Cookie: user.cookie } });
  assert.equal(migrate.status, 303); assert.equal(migrate.headers.get('location'), '/');

  const root = storage.createFolder(owner, 'Root');
  const child = storage.createFolder(owner, 'Child', root);
  const grandchild = storage.createFolder(owner, 'Grandchild', child);
  const sibling = storage.createFolder(owner, 'Sibling');
  const folderHtml = await (await fetch(`${origin}/?folder=${root}`, { headers: { Cookie: user.cookie } })).text();
  const editSection = /action="\/folders\/edit"[\s\S]*?<\/form>/.exec(folderHtml)[0];
  const parentSelect = /name="parentId"[\s\S]*?<\/select>/.exec(editSection)[0];
  assert.ok(parentSelect.includes(`value="${sibling}"`));
  for (const excluded of [root, child, grandchild]) assert.ok(!parentSelect.includes(`value="${excluded}"`));

  const recentPage = storage.createPage(owner, { filename: 'recent.html', content: Buffer.from('<html>recent</html>') }, root, 'Recent page', () => 'amber-apple-arc');
  const oldPage = storage.createPage(owner, { filename: 'old.html', content: Buffer.from('<html>old</html>') }, null, 'Old page', () => 'basic-berry-box');
  storage.db.prepare('UPDATE pages SET updated_at = ?, published = 0 WHERE id = ?').run(new Date(Date.now() - 8 * 86400000).toISOString(), oldPage.id);

  const recentView = await (await fetch(`${origin}/?view=recent`, { headers: { Cookie: user.cookie } })).text();
  assert.match(recentView, /updated in the last 7 days/);
  assert.match(recentView, /Recent page/);
  assert.ok(!recentView.includes('Old page'));

  const allView = await (await fetch(origin, { headers: { Cookie: user.cookie } })).text();
  assert.match(allView, /<strong>Unpublished<\/strong>/);
  assert.match(allView, /<time datetime="[^"]+Z">[^<]+ UTC<\/time>/);

  const titled = await post(origin, '/pages/title', user, { pageId: recentPage.id, title: 'Renamed in folder', expectedRevision: 1 });
  assert.equal(titled.status, 303);
  assert.equal(titled.headers.get('location'), `/?folder=${encodeURIComponent(root)}`);

  const replaced = await upload(origin, user, 'updated in folder', { pageId: recentPage.id, expectedRevision: 2 }, '/replace');
  assert.equal(replaced.status, 303);
  assert.equal(replaced.headers.get('location'), `/?folder=${encodeURIComponent(root)}&replaced=1`);
});

test('POST /pages/delete enforces expectedRevision, keeps URL reserved, hides public page and redirects to folder', async t => {
  const { origin, storage } = await app(t); const user = await login(origin, 'alice');
  const owner = storage.user('alice').id;
  const folder = storage.createFolder(owner, 'Work');
  const page = storage.createPage(owner, { filename: 'del.html', content: Buffer.from('<html>bye</html>') }, folder, 'Delete Me', () => 'amber-apple-arc');
  assert.equal((await post(origin, '/pages/delete', user, { pageId: page.id, expectedRevision: 2 })).status, 409);
  const deleted = await post(origin, '/pages/delete', user, { pageId: page.id, expectedRevision: 1 });
  assert.equal(deleted.status, 303);
  assert.equal(deleted.headers.get('location'), `/?folder=${encodeURIComponent(folder)}`);
  assert.equal(storage.pages(owner).length, 0);
  assert.equal((await fetch(`${origin}/alice/${page.slug}.html`)).status, 404);
  assert.equal(storage.db.prepare('SELECT COUNT(*) AS count FROM url_reservations WHERE owner_id = ? AND slug = ?').get(owner, page.slug).count, 1);
});

test('serves Slap-Bot brand assets and favicon with proper headers', async t => {
  const { origin } = await app(t);
  for (const route of ['/assets/slapbot-hero.jpg', '/assets/slapbot-icon.jpg', '/favicon.ico']) {
    const res = await fetch(`${origin}${route}`);
    assert.equal(res.status, 200, `${route} should return 200`);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.length > 0, `${route} should return non-empty bytes`);
  }
  const loginRes = await fetch(`${origin}/login`);
  assert.equal(loginRes.status, 200);
  const loginHtml = await loginRes.text();
  assert.match(loginHtml, /\/assets\/slapbot-hero\.jpg\?v=[a-f0-9]+/);
  assert.match(loginHtml, /\/assets\/slapbot-icon\.jpg\?v=[a-f0-9]+/);
});
