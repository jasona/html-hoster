const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createApp } = require('../server');
const { base32, totp } = require('../lib/mfa');
const { passwordAuth } = require('../lib/auth');
const { SCOPES } = require('../lib/tokens');

async function app(t, isolated = true, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitepaste-admin-'));
  let now = Date.now();
  const instance = createApp({ dataDir: dir, appOrigin: isolated ? 'http://app.localhost' : undefined, contentOrigin: isolated ? 'http://pages.localhost' : undefined, mfaKey: crypto.randomBytes(32).toString('base64'), mfaNow: () => now, ...extra });
  await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { instance.server.closeAllConnections(); await new Promise(resolve => instance.server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${instance.server.address().port}`;
  const request = (route, options = {}) => new Promise((resolve, reject) => {
    const body = options.body?.toString();
    const req = require('node:http').request(origin + route, { method: options.method || 'GET', headers: { ...(isolated ? { Host: 'app.localhost' } : {}), ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...options.headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => {
        const headers = new Headers(); for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i+1]);
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers }));
      });
    }); req.on('error', reject); req.end(body);
  });
  const alice = instance.storage.createUser('alice', await passwordAuth('password123')).id;
  const bob = instance.storage.createUser('bob', await passwordAuth('password123')).id;
  for (const [id, name] of [[alice,'alice'],[bob,'bob']]) instance.storage.db.prepare('UPDATE users SET email = ?, verified_at = ? WHERE id = ?').run(`${name}@example.test`,new Date().toISOString(),id);
  const login = async owner => {
    const response = await request('/'); const cookie = response.headers.getSetCookie()[0].split(';')[0], csrf = /name="csrf" value="([a-f0-9]+)"/.exec(await response.text())[1];
    const logged = await request('/login', { method: 'POST', headers: { Cookie: cookie }, body: new URLSearchParams({ csrf, identity: `${owner}@example.test`, password: 'password123' }) });
    assert.equal(logged.status, 303);
    const authenticated = logged.headers.getSetCookie()[0].split(';')[0];
    const page = await request(logged.headers.get('location'), { headers: { Cookie: authenticated } });
    const token = /name="csrf" value="([a-f0-9]+)"/.exec(await page.text())?.[1];
    return { cookie: authenticated, csrf: token };
  };
  const post = (route, user, body) => request(route, { method: 'POST', headers: { Cookie: user.cookie }, body: new URLSearchParams({ csrf: user.csrf, ...body }) });
  return { ...instance, request, login, post, alice, bob, now: () => now, advance: () => { now += 30000; } };
}

test('RFC 6238 SHA-1 vectors and TOTP encrypted secrets authenticate with tamper and replay protection', () => {
  const secret = base32(Buffer.from('12345678901234567890'));
  for (const [seconds, expected] of [[59,'94287082'],[1111111109,'07081804'],[1111111111,'14050471'],[1234567890,'89005924'],[2000000000,'69279037'],[20000000000,'65353130']]) {
    assert.equal(totp(secret, seconds * 1000, 8), expected);
  }
});

test('administration requires separate hostnames, role and verified MFA on every route', async t => {
  const noIsolation = await app(t, false); noIsolation.admin.bootstrap('alice', 'operator:test');
  const unisolated = await noIsolation.login('alice'); assert.equal((await noIsolation.request('/admin', { headers: { Cookie: unisolated.cookie } })).status, 503);
  const instance = await app(t); const user = await instance.login('bob');
  assert.equal((await instance.request('/admin', { headers: { Cookie: user.cookie } })).status, 403);
  for (const route of ['/admin/users', '/admin/pages', '/admin/registration']) assert.equal((await instance.post(route, user, {})).status, 403);
  instance.admin.bootstrap('alice', 'operator:test');
  const admin = await instance.login('alice'); assert.equal((await instance.request('/admin', { headers: { Cookie: admin.cookie } })).status, 403);
  const setup = await instance.post('/account/mfa/start', admin, { password: 'password123' }); assert.equal(setup.status, 200);
  const secret = /<pre>([A-Z2-7]+)<\/pre>/.exec(await setup.text())[1];
  const enrolled = await instance.post('/account/mfa/enroll', admin, { code: totp(secret, instance.now()) }); assert.equal(enrolled.status, 303);
  const verifiedCookie = enrolled.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await instance.request('/admin', { headers: { Cookie: verifiedCookie } })).status, 200);
  assert.equal((await instance.request('/admin', { headers: { Cookie: admin.cookie } })).status, 404); // Revoked session has no privileged access.
  const stored = instance.storage.user('alice').mfa_secret; assert.ok(!stored.includes(secret));
  assert.equal(instance.mfa.decrypt(instance.alice, stored), secret);
  assert.throws(() => instance.mfa.decrypt(instance.bob, stored));
  const altered = Buffer.from(stored, 'base64'); altered[15] ^= 1; assert.throws(() => instance.mfa.decrypt(instance.alice, altered.toString('base64')));
  const pending = await instance.login('alice');
  assert.equal((await instance.post('/tokens/create', pending, { name: 'Bypass', days: 1, scopes: 'pages:write' })).status, 403);
  assert.equal((await instance.post('/mfa/verify', pending, { code: totp(secret, instance.now()) })).status, 401);
  instance.advance();
  const verified = await instance.post('/mfa/verify', pending, { code: totp(secret, instance.now()) }); assert.equal(verified.status, 303);
  const privileged = verified.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await instance.request('/admin', { headers: { Cookie: privileged } })).status, 200);
  const html = await (await instance.request('/admin', { headers: { Cookie: privileged } })).text();
  const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(html)[1];
  assert.equal((await instance.post('/admin/users', {cookie: privileged, csrf}, {userId: instance.bob, action: 'quota', quota: '1000'})).status, 303);
  assert.equal(instance.storage.user('bob').quota_bytes, 1000);
  assert.equal((await instance.post('/admin/registration', {cookie: privileged, csrf}, {mode: 'closed'})).status, 303);
  assert.equal(instance.admin.summary().registration, 'closed');
});

test('hosting preserves public URLs while refusing management routes and app-origin HTML execution', async t => {
  const instance = await app(t); const page = instance.pages.create(instance.alice, { upload: { filename: 'attack.html', content: Buffer.from('<html><script>fetch("/admin")</script></html>') } });
  const published = await instance.request(`/alice/${page.slug}.html`, { headers: { Host: 'pages.localhost' } }); assert.equal(published.status, 200);
  assert.equal(published.headers.get('set-cookie'), null);
  assert.equal((await instance.request(`/alice/${page.slug}.html`)).status, 404);
  for (const route of ['/admin', '/tokens', '/api/v1/pages']) assert.equal((await instance.request(route, { headers: { Host: 'pages.localhost' } })).status, 421);
  const owner = await instance.login('alice');
  const crossOrigin = await instance.request('/folders/create', { method: 'POST', headers: { Cookie: owner.cookie, Origin: 'http://pages.localhost' }, body: new URLSearchParams({ csrf: owner.csrf, name: 'attack' }) }); assert.equal(crossOrigin.status, 403);
  assert.equal((await instance.request('/tokens', { headers: { Host: 'evil.example' } })).status, 421);
  const body = await (await instance.request('/', { headers: { Cookie: owner.cookie } })).text(); assert.ok(body.includes(`http://pages.localhost/alice/${page.slug}.html`));
});

test('authorized admin actions suspend/revoke, enforce quotas, restore publication and record the actor', async t => {
  const instance = await app(t); instance.admin.bootstrap('alice', 'operator:test');
  const owner = await instance.login('bob'), token = instance.tokens.issue(instance.bob, 'Bob harness', SCOPES);
  const page = instance.pages.create(instance.bob, { upload: { filename: 'demo.html', content: Buffer.from('<html>original</html>') } });
  instance.admin.userAction(instance.alice, instance.bob, 'quota', page.bytes);
  assert.throws(() => instance.pages.update(instance.bob, page.id, { upload: { filename: 'new.html', content: Buffer.from('<html>too large</html>') } }, 1), /quota/);
  instance.pages.update(instance.bob, page.id, { title: 'Metadata only' }, 1);
  instance.admin.pageAction(instance.alice, page.id, 'unpublish'); assert.equal(instance.storage.hosted('bob', page.slug), undefined);
  instance.admin.pageAction(instance.alice, page.id, 'restore'); assert.equal(instance.storage.hosted('bob', page.slug).id, page.id);
  instance.admin.userAction(instance.alice, instance.bob, 'suspend');
  assert.equal((await instance.request('/api/v1/pages', { headers: { Authorization: `Bearer ${token.token}` } })).status, 401);
  assert.match(await (await instance.request('/', { headers: { Cookie: owner.cookie } })).text(), /name="identity"/);
  assert.throws(() => instance.pages.create(instance.bob, { upload: { filename: 'demo.html', content: Buffer.from('<html>suspended</html>') } }), /unavailable/);
  instance.admin.userAction(instance.alice, instance.bob, 'resume');
  assert.equal((await instance.request('/api/v1/pages', { headers: { Authorization: `Bearer ${token.token}` } })).status, 401);
  instance.admin.registration(instance.alice, 'closed');
  const summary = instance.admin.summary('bob'); assert.equal(summary.users.length, 1); assert.equal(summary.registration, 'closed');
  assert.ok(summary.audit.some(entry => entry.actor === instance.alice && entry.action === 'page.restore'));
  assert.ok(summary.audit.some(entry => entry.actor === 'operator:test' && entry.action === 'admin.bootstrap'));
});


test('legacy hosting aliases serve the original share paths and never expose management or API routes', async t => {
  const instance = await app(t, true, {contentAliases:['http://legacy.localhost']});
  const page = instance.pages.create(instance.alice,{upload:{filename:'old.html',content:Buffer.from('<html>original share</html>')}});
  for(const host of ['pages.localhost','legacy.localhost']) {
    const response = await instance.request(`/alice/${page.slug}.html`,{headers:{Host:host}});
    assert.equal(response.status,200);assert.equal(await response.text(),'<html>original share</html>');
    assert.equal(response.headers.get('set-cookie'),null);
    for(const route of ['/admin','/login','/api/v1/pages']) assert.equal((await instance.request(route,{headers:{Host:host}})).status,421);
  }
  assert.equal((await instance.request(`/alice/${page.slug}.html`)).status,404);
  const user=await instance.login('alice');
  assert.equal((await instance.request('/folders/create',{method:'POST',headers:{Cookie:user.cookie,Origin:'http://legacy.localhost'},body:new URLSearchParams({csrf:user.csrf,name:'blocked'})})).status,403);
});

test('host matching normalizes case and default ports, HEAD works without creating sessions, and isolated pages omit CSP', async t => {
  const instance = await app(t);
  const html = '<html><body>hello</body></html>';
  const page = instance.pages.create(instance.alice, { upload: { filename: 'hello.html', content: Buffer.from(html) } });
  for (const host of ['PAGES.LOCALHOST', 'pages.localhost:80']) {
    const res = await instance.request(`/alice/${page.slug}.html`, { headers: { Host: host } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), null);
    assert.equal(await res.text(), html);
  }
  assert.equal((await instance.request('/', { headers: { Host: 'APP.LOCALHOST:80' } })).status, 200);
  assert.equal((await instance.request('/', { headers: { Host: 'app.localhost:443' } })).status, 421);
  const headPage = await instance.request(`/alice/${page.slug}.html`, { method: 'HEAD', headers: { Host: 'pages.localhost' } });
  assert.equal(headPage.status, 200);
  assert.equal(headPage.headers.get('content-length'), String(Buffer.byteLength(html)));
  assert.equal(headPage.headers.get('content-security-policy'), null);
  assert.equal(await headPage.text(), '');
  const headRoot = await instance.request('/', { method: 'HEAD', headers: { Host: 'pages.localhost' } });
  assert.equal(headRoot.status, 303);
  assert.equal(headRoot.headers.get('location'), 'http://app.localhost');
  const sessionsBefore = instance.storage.db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count;
  const headAsset = await instance.request('/assets/styles.css', { method: 'HEAD', headers: { Host: 'app.localhost' } });
  assert.equal(headAsset.status, 200);
  assert.equal(await headAsset.text(), '');
  const headApp = await instance.request('/', { method: 'HEAD', headers: { Host: 'app.localhost' } });
  assert.equal(headApp.status, 200);
  assert.equal(await headApp.text(), '');
  const sessionsAfter = instance.storage.db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count;
  assert.equal(sessionsAfter, sessionsBefore);
});

test('admin console preserves search query, shows user details, hides deleted tombstone links, blocks self-lockout and MFA setup shows otpauth URI', async t => {
  const instance = await app(t);
  instance.admin.bootstrap('alice', 'operator:test');
  instance.storage.db.prepare("UPDATE users SET display_name = 'Alice Display' WHERE id = ?").run(instance.alice);
  const admin = await instance.login('alice');
  const setup = await instance.post('/account/mfa/start', admin, { password: 'password123' });
  const setupHtml = await setup.text();
  const secret = /<pre>([A-Z2-7]+)<\/pre>/.exec(setupHtml)[1];
  assert.ok(setupHtml.includes(`otpauth://totp/${encodeURIComponent('SitePaste:alice@example.test')}?secret=${secret}&amp;issuer=SitePaste`));
  const enrolled = await instance.post('/account/mfa/enroll', admin, { code: totp(secret, instance.now()) });
  const cookie = enrolled.headers.getSetCookie()[0].split(';')[0];

  const page = instance.pages.create(instance.bob, { upload: { filename: 'tombstone.html', content: Buffer.from('<html>tomb</html>') }, title: 'Tombstone Page' });
  await instance.accounts.delete(instance.bob, 'password123', 'bob');

  const consoleHtml = await (await instance.request('/admin?q=alice', { headers: { Cookie: cookie } })).text();
  assert.match(consoleHtml, /name="q" value="alice"/);
  assert.match(consoleHtml, /Alice Display/);
  assert.match(consoleHtml, /alice@example\.test/);

  const allConsole = await (await instance.request('/admin', { headers: { Cookie: cookie } })).text();
  assert.ok(!allConsole.includes(`/admin/revisions?page=${page.id}`));

  assert.throws(() => instance.admin.userAction(instance.alice, instance.alice, 'revoke'), /suspend or revoke your own/);
  assert.throws(() => instance.admin.userAction(instance.alice, instance.alice, 'quota', 0), /zero-byte quota on your own/);
});
