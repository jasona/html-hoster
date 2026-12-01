const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { passwordAuth, verifyPassword } = require('../lib/auth');
const { SCOPES } = require('../lib/tokens');
async function app(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitepaste-accounts-'));
  const instance = createApp({dataDir:dir, mfaKey:crypto.randomBytes(32).toString('base64'), ...options});
  await new Promise(resolve => instance.server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { instance.server.closeAllConnections(); await new Promise(resolve => instance.server.close(resolve)); fs.rmSync(dir,{recursive:true,force:true}); });
  const origin = `http://127.0.0.1:${instance.server.address().port}`;
  const guest = async (route='/login') => { const r=await fetch(origin+route); const html=await r.text(); return {cookie:r.headers.getSetCookie()[0]?.split(';')[0],csrf:/name="csrf" value="([a-f0-9]+)"/.exec(html)?.[1],html}; };
  const post = (route, session, fields) => fetch(origin+route,{method:'POST',redirect:'manual',headers:{Cookie:session.cookie},body:new URLSearchParams({csrf:session.csrf,...fields})});
  const mail = destination => instance.mailer.messages().filter(m=>m.to===destination).at(-1);
  const token = destination => /(?:token|invite)=([a-f0-9]{64})/.exec(mail(destination).text)[1];
  const signup = async (handle='alice') => {
    const session=await guest('/signup'); const response=await post('/signup',session,{email:`${handle}@example.test`,handle,displayName:'Display '+handle,password:'strong-password-123'}); assert.equal(response.status,201);
    return {session,token:token(`${handle}@example.test`),id:instance.storage.user(handle).id};
  };
  const login = async (identity='alice@example.test', password='strong-password-123') => {
    const session=await guest(); const response=await post('/login',session,{identity,password}); assert.equal(response.status,303);
    const cookie=response.headers.getSetCookie()[0].split(';')[0]; const page=await fetch(origin+response.headers.get('location'),{headers:{Cookie:cookie}});
    return {cookie,csrf:/name="csrf" value="([a-f0-9]+)"/.exec(await page.text())[1]};
  };
  return {...instance,origin,guest,post,mail,token,signup,login};
}

test('signup, mail-sink verification and verified-email sign-in work end to end; link scanning does not consume tokens', async t=>{
  const i=await app(t); const registered=await i.signup();
  const rejected=await i.post('/login',registered.session,{identity:'alice@example.test',password:'strong-password-123'}); assert.equal(rejected.status,403);
  const link=await fetch(`${i.origin}/verify?token=${registered.token}`); assert.equal(link.status,200);
  assert.equal(i.storage.user('alice').verified_at,null);
  const session={cookie:link.headers.getSetCookie()[0].split(';')[0],csrf:/name="csrf" value="([a-f0-9]+)"/.exec(await link.text())[1]};
  assert.equal((await i.post('/verify',session,{token:registered.token})).status,303);
  assert.ok(i.storage.user('alice').verified_at); assert.equal(i.storage.user('alice').display_name,'Display alice');
  assert.equal((await i.post('/verify',registered.session,{token:registered.token})).status,400);
  const user=await i.login(); const dashboard=await fetch(i.origin,{headers:{Cookie:user.cookie}}); assert.match(await dashboard.text(),/Display alice/);
  assert.equal((await i.post('/signup',registered.session,{email:'other@example.test',handle:'alice',displayName:'Other',password:'strong-password-123'})).status,409);
  assert.equal(i.storage.db.prepare('SELECT * FROM account_links WHERE hash = ?').get(registered.token),undefined);
});

test('expired verification and resend links fail correctly, and recovery responses do not expose eligible identities',async t=>{
  const i=await app(t); const registered=await i.signup();
  i.storage.db.prepare('UPDATE account_links SET expires_at = 0').run();
  assert.equal((await fetch(`${i.origin}/verify?token=${registered.token}`)).status,400);
  assert.equal((await i.post('/resend',registered.session,{email:'alice@example.test'})).status,200);
  const next=i.token('alice@example.test'); assert.notEqual(next,registered.token);
  i.accounts.verify(next); const guest=await i.guest('/forgot');
  const known=await i.post('/forgot',guest,{email:'alice@example.test'}), unknown=await i.post('/forgot',guest,{email:'unknown@example.test'});
  assert.equal(known.status,unknown.status); assert.equal(await known.text(),await unknown.text());
  const reset=i.token('alice@example.test'); const user=await i.login(); const issued=i.tokens.issue(registered.id,'Old token',SCOPES);
  const response=await i.post('/reset',guest,{token:reset,password:'new-password-456'}); assert.equal(response.status,303);
  assert.match(await (await fetch(i.origin,{headers:{Cookie:user.cookie}})).text(),/name="identity"/);
  assert.equal((await fetch(`${i.origin}/api/v1/pages`,{headers:{Authorization:`Bearer ${issued.token}`}})).status,401);
  assert.equal((await i.post('/reset',guest,{token:reset,password:'another-password-789'})).status,400);
  assert.equal((await i.post('/login',guest,{identity:'alice@example.test',password:'strong-password-123'})).status,401);
  await i.login('alice@example.test','new-password-456');
});

test('password change revokes other sessions, API tokens and outstanding recovery links; session ownership is enforced',async t=>{
  const i=await app(t); const registered=await i.signup(); i.accounts.verify(registered.token);
  const current=await i.login(), another=await i.login();
  await i.accounts.recovery('alice@example.test',i.origin); const reset=i.token('alice@example.test'); const issued=i.tokens.issue(registered.id,'Old',SCOPES);
  const bob=await i.signup('bob'); i.accounts.verify(bob.token); const stranger=await i.login('bob@example.test');
  const sessions=i.accounts.sessions(registered.id,'none');
  assert.equal((await i.post('/account/sessions/revoke',stranger,{sessionId:sessions[0].id})).status,404);
  assert.equal((await i.post('/account/sessions/revoke',current,{sessionId:sessions.find(s=>s.id!==i.auth.session({headers:{cookie:current.cookie}}).hash).id})).status,303);
  assert.match(await (await fetch(i.origin,{headers:{Cookie:another.cookie}})).text(),/name="identity"/);
  assert.equal((await i.post('/account/password',current,{currentPassword:'strong-password-123',password:'replacement-password-456'})).status,303);
  assert.throws(()=>i.accounts.inspect(reset,['reset']),/expired|revoked/);
  assert.equal((await fetch(`${i.origin}/api/v1/pages`,{headers:{Authorization:`Bearer ${issued.token}`}})).status,401);
  await i.login('alice@example.test','replacement-password-456');
});

test('invite-only registration accepts one matching email, rejects expiry/reuse and rolls back consumption on conflicts',async t=>{
  const i=await app(t); const actor=i.storage.createUser('operator',await passwordAuth('operator-password')).id;
  i.admin.registration(actor,'invite-only'); await i.accounts.invite(actor,'invitee@example.test',i.origin);
  const invite=i.token('invitee@example.test');
  const session=await i.guest('/signup'); const input={email:'invitee@example.test',handle:'invitee',displayName:'Invitee',password:'strong-password-123',invite};
  assert.equal((await i.post('/signup',session,{...input,email:'wrong@example.test'})).status,403);
  assert.equal((await i.post('/signup',session,input)).status,201);
  assert.equal((await i.post('/signup',session,{...input,handle:'another'})).status,403);
  await i.accounts.invite(actor,'expired@example.test',i.origin); const expired=i.token('expired@example.test'); i.storage.db.prepare('UPDATE invites SET expires_at = 0 WHERE email = ?').run('expired@example.test');
  assert.equal((await i.post('/signup',session,{...input,email:'expired@example.test',handle:'expired',invite:expired})).status,403);
  await i.accounts.invite(actor,'conflict@example.test',i.origin); const conflict=i.token('conflict@example.test');
  assert.equal((await i.post('/signup',session,{...input,email:'conflict@example.test',handle:'invitee',invite:conflict})).status,409);
  assert.equal(i.storage.db.prepare('SELECT used_at FROM invites WHERE email = ?').get('conflict@example.test').used_at,null);
  assert.equal((await i.post('/signup',session,{...input,email:'conflict@example.test',handle:'conflict',invite:conflict})).status,201);
  i.admin.registration(actor,'closed'); assert.equal((await i.post('/signup',session,{...input,email:'new@example.test',handle:'newuser'})).status,403);
  i.admin.registration(actor,'open'); assert.equal((await i.post('/signup',session,{...input,email:'new@example.test',handle:'newuser',invite:''})).status,201);
});

test('legacy migration verifies the existing password and email while preserving namespace, page IDs and share URLs',async t=>{
  const i=await app(t); const owner=i.storage.createUser('legacy',await passwordAuth('legacy-password')).id;
  const page=i.pages.create(owner,{upload:{filename:'old.html',content:Buffer.from('<html>legacy</html>')}});
  const user=await i.login('legacy','legacy-password');
  assert.equal((await i.post('/folders/create',user,{name:'Not yet'})).status,403);
  assert.equal((await i.post('/account/migrate',user,{email:'legacy@example.test',password:'wrong-password'})).status,401);
  assert.equal((await i.post('/account/migrate',user,{email:'legacy@example.test',password:'legacy-password'})).status,200);
  const raw=i.token('legacy@example.test'); i.accounts.verify(raw);
  await i.login('legacy@example.test','legacy-password');
  assert.equal(i.storage.user('legacy').id,owner); assert.equal(i.storage.hosted('legacy',page.slug).id,page.id);
  assert.equal(await (await fetch(`${i.origin}/legacy/${page.slug}.html`)).text(),'<html>legacy</html>');
  const missing=i.storage.createUser('passwordless',{}).id; i.storage.db.prepare('UPDATE users SET auth = NULL WHERE id = ?').run(missing);
  await assert.rejects(i.accounts.operatorRecover('passwordless','recovered@example.test','operator:test','short',i.origin),/evidence/);
  await i.accounts.operatorRecover('passwordless','recovered@example.test','operator:test','Verified ownership using original deployment records',i.origin);
  await i.accounts.reset(i.token('recovered@example.test'),'recovered-password-123');
  assert.equal(i.storage.user('passwordless').id,missing); assert.ok(i.storage.user('passwordless').verified_at);
  await i.login('recovered@example.test','recovered-password-123');
});

test('account export includes all source history without secrets; deletion purges content and prevents URL or handle reuse',async t=>{
  const i=await app(t); const registered=await i.signup(); i.accounts.verify(registered.token); const user=await i.login();
  const folder=i.storage.createFolder(registered.id,'Private'); const page=i.pages.create(registered.id,{upload:{filename:'one.html',content:Buffer.from('<html>one</html>')},folderId:folder});
  i.pages.update(registered.id,page.id,{upload:{filename:'two.html',content:Buffer.from('<html>two</html>')}},1);
  const exported=await i.post('/account/export',user,{password:'strong-password-123'}); assert.equal(exported.status,200); const data=await exported.json();
  assert.equal(data.pages[0].revisions.length,2); assert.equal(data.pages[0].revisions[0].html,'<html>one</html>');
  assert.ok(!JSON.stringify(data).includes('scrypt')); assert.ok(!Object.hasOwn(data.account,'auth'));
  const files=i.storage.revisions(registered.id,page.id).map(r=>path.join(i.storage.dataDir,r.content_path));
  assert.equal((await i.post('/account/delete',user,{confirmation:'wrong',password:'strong-password-123'})).status,401);
  assert.equal((await i.post('/account/delete',user,{confirmation:'alice',password:'strong-password-123'})).status,303);
  const tombstone=i.storage.user('alice'); assert.ok(tombstone.deleted_at); assert.equal(tombstone.email,null); assert.equal(tombstone.auth,null);
  assert.ok(files.every(file=>!fs.existsSync(file))); assert.equal(i.storage.folders(registered.id).length,0); assert.equal(i.storage.hosted('alice',page.slug),undefined);
  assert.equal(i.storage.db.prepare('SELECT COUNT(*) count FROM url_reservations WHERE owner_id = ?').get(registered.id).count,1);
  const guest=await i.guest('/signup'); assert.equal((await i.post('/signup',guest,{email:'new@example.test',handle:'alice',displayName:'New',password:'strong-password-123'})).status,409);
  assert.equal(i.storage.db.prepare('SELECT COUNT(*) count FROM pending_purge').get().count,0);
  assert.throws(()=>i.admin.pageAction('operator:test',page.id,'restore'),error=>error.statusCode===410);
});

test('authentication and recovery have persistent limits across sessions',async t=>{
  const i=await app(t); const session=await i.guest();
  for(let n=0;n<10;n++) assert.equal((await i.post('/login',session,{identity:'missing@example.test',password:'wrong-password'})).status,401);
  assert.equal((await i.post('/login',session,{identity:'missing@example.test',password:'wrong-password'})).status,429);
  for(let n=0;n<10;n++) assert.equal((await i.post('/forgot',session,{email:'missing@example.test'})).status,200);
  assert.equal((await i.post('/forgot',session,{email:'missing@example.test'})).status,429);
});

test('concurrent password changes allow one winner, and expired reset links cannot change credentials',async t=>{
  const i=await app(t); const registered=await i.signup(); i.accounts.verify(registered.token);
  const results=await Promise.allSettled(['next-password-first','next-password-second'].map(next=>i.accounts.changePassword(registered.id,'strong-password-123',next)));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.statusCode,409);
  await i.accounts.recovery('alice@example.test',i.origin); const raw=i.token('alice@example.test');
  i.storage.db.prepare("UPDATE account_links SET expires_at = 0 WHERE type = 'reset'").run();
  const before=i.storage.user('alice').auth;
  await assert.rejects(i.accounts.reset(raw,'new-password-expired'),/expired/); assert.equal(i.storage.user('alice').auth,before);
});

test('optional user MFA can be enabled and disabled; administrators cannot disable it',async t=>{
  const {totp}=require('../lib/mfa'); const i=await app(t); const registered=await i.signup(); i.accounts.verify(registered.token); const user=await i.login();
  const start=await i.post('/account/mfa/start',user,{password:'strong-password-123'}); const secret=/<pre>([A-Z2-7]+)<\/pre>/.exec(await start.text())[1];
  const enrolled=await i.post('/account/mfa/enroll',user,{code:totp(secret)}); assert.equal(enrolled.status,303);
  const cookie=enrolled.headers.getSetCookie()[0].split(';')[0], page=await fetch(`${i.origin}/account/mfa`,{headers:{Cookie:cookie}});
  const verified={cookie,csrf:/name="csrf" value="([a-f0-9]+)"/.exec(await page.text())[1]};
  assert.equal((await i.post('/account/mfa/disable',verified,{password:'strong-password-123',code:totp(secret,Date.now()+30000)})).status,303);
  assert.equal(i.storage.user('alice').mfa_secret,null); await i.login();
  i.storage.db.prepare("UPDATE users SET role = 'admin', mfa_secret = ? WHERE id = ?").run(i.mfa.encrypt(registered.id,secret),registered.id);
  assert.throws(()=>i.mfa.disable({owner_id:registered.id},totp(secret)),/Administrators/);
});

test('deletion collects source paths under the write lock, including an edit committed immediately before it',async t=>{
  const i=await app(t);const registered=await i.signup();i.accounts.verify(registered.token);
  const page=i.pages.create(registered.id,{upload:{filename:'one.html',content:Buffer.from('<html>one</html>')}});
  const transaction=i.storage.transaction.bind(i.storage);let laterFile;
  i.storage.transaction=fn=>{
    i.storage.transaction=transaction;
    const updated=i.pages.update(registered.id,page.id,{upload:{filename:'later.html',content:Buffer.from('<html>later</html>')}},1);
    laterFile=path.join(i.storage.dataDir,updated.content_path);
    return transaction(fn);
  };
  await i.accounts.delete(registered.id,'strong-password-123','alice');
  assert.ok(!fs.existsSync(laterFile));assert.ok(!fs.existsSync(path.join(i.storage.dataDir,page.content_path)));
  assert.equal(i.storage.db.prepare('SELECT COUNT(*) count FROM pending_purge').get().count,0);
});

test('revoked MFA sessions cannot be promoted by a previously accepted authenticator challenge',async t=>{
  const {totp,base32}=require('../lib/mfa');const i=await app(t);const registered=await i.signup();i.accounts.verify(registered.token);
  const secret=base32(crypto.randomBytes(20));i.storage.db.prepare('UPDATE users SET mfa_secret = ? WHERE id = ?').run(i.mfa.encrypt(registered.id,secret),registered.id);
  const fresh=i.auth.create(registered.id),session=i.auth.session({headers:{cookie:fresh.cookie.split(';')[0]}});i.auth.revoke(session);
  assert.throws(()=>i.mfa.verify(session,totp(secret)),error=>error.statusCode===401);
  assert.equal(i.storage.user('alice').mfa_counter,-1);
});

test('TRUST_PROXY uses rightmost untrusted X-Forwarded-For hop, and whitespace-padded identities share buckets', async t => {
  const untrusted = await app(t, { trustProxy: 0 });
  const guest0 = await untrusted.guest();
  for (let n = 0; n < 30; n++) {
    const res = await fetch(`${untrusted.origin}/login`, { method: 'POST', headers: { Cookie: guest0.cookie, 'X-Forwarded-For': `203.0.113.${n + 1}` }, body: new URLSearchParams({ csrf: guest0.csrf, identity: `user${n}@example.test`, password: 'wrong-password' }) });
    assert.equal(res.status, 401);
  }
  const blocked0 = await fetch(`${untrusted.origin}/login`, { method: 'POST', headers: { Cookie: guest0.cookie, 'X-Forwarded-For': '203.0.113.99' }, body: new URLSearchParams({ csrf: guest0.csrf, identity: 'user99@example.test', password: 'wrong-password' }) });
  assert.equal(blocked0.status, 429);

  const trusted = await app(t, { trustProxy: 1 });
  const guest1 = await trusted.guest();
  for (let n = 0; n < 30; n++) {
    const res = await fetch(`${trusted.origin}/login`, { method: 'POST', headers: { Cookie: guest1.cookie, 'X-Forwarded-For': `198.51.100.${n + 1}, 203.0.113.10` }, body: new URLSearchParams({ csrf: guest1.cookie ? guest1.csrf : '', identity: `u${n}@example.test`, password: 'wrong-password' }) });
    assert.equal(res.status, 401);
  }
  const sameClient = await fetch(`${trusted.origin}/login`, { method: 'POST', headers: { Cookie: guest1.cookie, 'X-Forwarded-For': '198.51.100.200, 203.0.113.10' }, body: new URLSearchParams({ csrf: guest1.csrf, identity: 'another@example.test', password: 'wrong-password' }) });
  assert.equal(sameClient.status, 429);
  const otherClient = await fetch(`${trusted.origin}/login`, { method: 'POST', headers: { Cookie: guest1.cookie, 'X-Forwarded-For': '203.0.113.11' }, body: new URLSearchParams({ csrf: guest1.csrf, identity: 'other@example.test', password: 'wrong-password' }) });
  assert.equal(otherClient.status, 401);

  for (let n = 0; n < 10; n++) {
    assert.equal((await trusted.post('/login', guest1, { identity: 'trim-check@example.test', password: 'wrong-password' })).status, 401);
  }
  assert.equal((await trusted.post('/login', guest1, { identity: ' trim-check@example.test ', password: 'wrong-password' })).status, 429);
});

test('account export and MFA setup start enforce rate limits', async t => {
  const i = await app(t); const registered = await i.signup(); i.accounts.verify(registered.token); const user = await i.login();
  for (let n = 0; n < 10; n++) assert.equal((await i.post('/account/export', user, { password: 'wrong-password' })).status, 401);
  assert.equal((await i.post('/account/export', user, { password: 'wrong-password' })).status, 429);
  for (let n = 0; n < 10; n++) assert.equal((await i.post('/account/mfa/start', user, { password: 'wrong-password' })).status, 401);
  assert.equal((await i.post('/account/mfa/start', user, { password: 'wrong-password' })).status, 429);
});

test('login confirmation banners render and reserved app-route handles are rejected', async t => {
  const i = await app(t);
  for (const [param, expected] of [
    ['verified', /email is verified/i],
    ['reset', /password has been reset/i],
    ['changed', /password has been updated/i],
    ['deleted', /permanently deleted/i]
  ]) {
    const html = await (await fetch(`${i.origin}/login?${param}=1`)).text();
    assert.match(html, /class="success banner"/);
    assert.match(html, expected);
  }
  const session = await i.guest('/signup');
  for (const handle of ['tokens', 'revisions', 'folders', 'pages', 'mfa', 'logout', 'forgot', 'resend', 'verify', 'reset', 'replace']) {
    const res = await i.post('/signup', session, { email: `${handle}@example.test`, handle, displayName: 'Test', password: 'strong-password-123' });
    assert.equal(res.status, 400, handle);
  }
});

test('mail delivery failures roll back signup, invite and recovery side effects', async t => {
  const i = await app(t);
  const actor = i.storage.createUser('operator', await passwordAuth('operator-password')).id;
  i.admin.registration(actor, 'invite-only');
  const send = i.mailer.send.bind(i.mailer);

  i.mailer.send = async () => { throw new Error('SMTP down'); };
  await assert.rejects(i.accounts.invite(actor, 'broken-invite@example.test', i.origin), /SMTP down/);
  assert.equal(i.storage.db.prepare('SELECT COUNT(*) AS count FROM invites WHERE email = ?').get('broken-invite@example.test').count, 0);
  assert.equal(i.storage.db.prepare("SELECT COUNT(*) AS count FROM audit WHERE action = 'invite.create'").get().count, 0);

  const missing = i.storage.createUser('passwordless', {}).id;
  i.storage.db.prepare('UPDATE users SET auth = NULL WHERE id = ?').run(missing);
  await assert.rejects(i.accounts.operatorRecover('passwordless', 'broken-recovery@example.test', actor, 'Verified ownership records', i.origin), /SMTP down/);
  assert.equal(i.storage.db.prepare("SELECT COUNT(*) AS count FROM audit WHERE action = 'operator.recovery'").get().count, 0);

  i.mailer.send = send;
  await i.accounts.invite(actor, 'retry@example.test', i.origin);
  const invite = i.token('retry@example.test');
  const session = await i.guest('/signup');
  i.mailer.send = async () => { throw new Error('SMTP down'); };
  const failed = await i.post('/signup', session, { email: 'retry@example.test', handle: 'retry-user', displayName: 'Retry', password: 'strong-password-123', invite });
  assert.equal(failed.status, 500);
  assert.equal(i.storage.user('retry-user'), undefined);
  assert.equal(i.storage.db.prepare('SELECT used_at FROM invites WHERE email = ?').get('retry@example.test').used_at, null);
  assert.equal(i.storage.db.prepare("SELECT COUNT(*) AS count FROM audit WHERE action = 'account.register'").get().count, 0);

  i.mailer.send = send;
  const retried = await i.post('/signup', session, { email: 'retry@example.test', handle: 'retry-user', displayName: 'Retry', password: 'strong-password-123', invite });
  assert.equal(retried.status, 201);
  assert.ok(i.storage.user('retry-user'));
});

test('operator recovery sets display_name when empty and returns 409 on email conflict', async t => {
  const i = await app(t);
  const actor = i.storage.createUser('operator', await passwordAuth('operator-password')).id;
  const legacyOne = i.storage.createUser('legacy-one', {}).id;
  const legacyTwo = i.storage.createUser('legacy-two', {}).id;
  i.storage.db.prepare('UPDATE users SET auth = NULL WHERE id IN (?, ?)').run(legacyOne, legacyTwo);

  await i.accounts.operatorRecover('legacy-one', 'one@example.test', actor, 'Verified original owner records', i.origin);
  await i.accounts.reset(i.token('one@example.test'), 'recovered-password-123');
  assert.equal(i.storage.user('legacy-one').display_name, 'legacy-one');

  await i.accounts.operatorRecover('legacy-two', 'taken@example.test', actor, 'Verified original owner records', i.origin);
  const link = i.token('taken@example.test');
  const other = await i.signup('bob');
  i.accounts.verify(other.token);
  i.storage.db.prepare('UPDATE users SET email = ? WHERE id = ?').run('taken@example.test', other.id);
  await assert.rejects(i.accounts.reset(link, 'recovered-password-456'), error => error.statusCode === 409);
});

test('MFA enrollment issues single-use recovery codes shown once, supports sign-in recovery, regeneration and cleanup', async t => {
  const { totp } = require('../lib/mfa');
  let now = Date.now();
  const i = await app(t, { mfaNow: () => now });
  const registered = await i.signup();
  i.accounts.verify(registered.token);
  const user = await i.login();

  const start = await i.post('/account/mfa/start', user, { password: 'strong-password-123' });
  const secret = /<pre>([A-Z2-7]+)<\/pre>/.exec(await start.text())[1];
  const enrolled = await i.post('/account/mfa/enroll', user, { code: totp(secret, now) });
  assert.equal(enrolled.status, 303);
  const mfaCookie = enrolled.headers.getSetCookie()[0].split(';')[0];

  const firstView = await (await fetch(`${i.origin}/account/mfa`, { headers: { Cookie: mfaCookie } })).text();
  const codesBlock = /<pre class="recovery-codes">([\s\S]*?)<\/pre>/.exec(firstView)?.[1];
  assert.ok(codesBlock);
  const codes = codesBlock.trim().split('\n');
  assert.equal(codes.length, 8);
  assert.match(firstView, /Unused recovery codes: 8 of 8/);

  const secondView = await (await fetch(`${i.origin}/account/mfa`, { headers: { Cookie: mfaCookie } })).text();
  assert.ok(!secondView.includes('class="recovery-codes"'));

  const pendingSession = await i.guest();
  const pendingRes = await i.post('/login', pendingSession, { identity: 'alice@example.test', password: 'strong-password-123' });
  assert.equal(pendingRes.status, 303);
  const pendingCookie = pendingRes.headers.getSetCookie()[0].split(';')[0];
  const mfaPage = await fetch(`${i.origin}/mfa`, { headers: { Cookie: pendingCookie } });
  const pendingCsrf = /name="csrf" value="([a-f0-9]+)"/.exec(await mfaPage.text())[1];

  const used = await i.post('/mfa/verify', { cookie: pendingCookie, csrf: pendingCsrf }, { code: codes[0] });
  assert.equal(used.status, 303);
  const recoveredCookie = used.headers.getSetCookie()[0].split(';')[0];
  assert.match(await (await fetch(`${i.origin}/account/mfa`, { headers: { Cookie: recoveredCookie } })).text(), /Unused recovery codes: 7 of 8/);

  const pendingRes2 = await i.post('/login', await i.guest(), { identity: 'alice@example.test', password: 'strong-password-123' });
  const pendingCookie2 = pendingRes2.headers.getSetCookie()[0].split(';')[0];
  const mfaPage2 = await fetch(`${i.origin}/mfa`, { headers: { Cookie: pendingCookie2 } });
  const pendingCsrf2 = /name="csrf" value="([a-f0-9]+)"/.exec(await mfaPage2.text())[1];
  assert.equal((await i.post('/mfa/verify', { cookie: pendingCookie2, csrf: pendingCsrf2 }, { code: codes[0] })).status, 401);

  now += 30000;
  const secPage = await fetch(`${i.origin}/account/mfa`, { headers: { Cookie: recoveredCookie } });
  const secCsrf = /name="csrf" value="([a-f0-9]+)"/.exec(await secPage.text())[1];
  const regen = await i.post('/account/mfa/recovery-codes', { cookie: recoveredCookie, csrf: secCsrf }, { password: 'strong-password-123', code: totp(secret, now) });
  assert.equal(regen.status, 200);
  const regenCodes = /<pre class="recovery-codes">([\s\S]*?)<\/pre>/.exec(await regen.text())[1].trim().split('\n');
  assert.equal(regenCodes.length, 8);
  assert.equal((await i.post('/mfa/verify', { cookie: pendingCookie2, csrf: pendingCsrf2 }, { code: codes[1] })).status, 401);

  now += 30000;
  assert.equal((await i.post('/account/mfa/disable', { cookie: recoveredCookie, csrf: secCsrf }, { password: 'strong-password-123', code: totp(secret, now) })).status, 303);
  assert.equal(i.storage.db.prepare('SELECT COUNT(*) AS count FROM mfa_recovery_codes WHERE owner_id = ?').get(registered.id).count, 0);
});
