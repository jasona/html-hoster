const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { Storage, fail } = require('./lib/storage');
const { Auth, verifyPassword } = require('./lib/auth');
const { parseMultipart, validateHtmlUpload } = require('./lib/uploads');
const generateSlug = require('./lib/slugs');
const views = require('./lib/views');
const { Pages } = require('./lib/pages');
const { Tokens, SCOPES } = require('./lib/tokens');
const { createApi } = require('./lib/api');
const { MFA } = require('./lib/mfa');
const { Admin } = require('./lib/admin');
const { Accounts } = require('./lib/accounts');
const { Mailer } = require('./lib/mail');

function send(res, status, body, headers = {}, head = false) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const merged = {
    'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'Content-Length': payload.length,
    ...headers
  };
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined || value === null) delete merged[key];
  }
  res.writeHead(status, merged);
  res.end(head ? undefined : payload);
}
function redirect(res, location, headers = {}) { res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...headers }); res.end(); }
async function readBody(req, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) fail('Upload is too large.', 413); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
async function form(req, limit) {
  const body = await readBody(req, limit);
  const type = req.headers['content-type'] || '';
  if (type.startsWith('multipart/form-data')) {
    const parts = parseMultipart(body, type);
    return { get: key => parts.find(p => p.name === key && !p.filename)?.content.toString('utf8'),
      getAll: key => parts.filter(p => p.name === key && !p.filename).map(p => p.content.toString('utf8')),
      file: parts.find(p => p.name === 'htmlFile' && p.filename) };
  }
  if (!type.startsWith('application/x-www-form-urlencoded')) fail('Unsupported form content type.', 415);
  const values = new URLSearchParams(body.toString('utf8'));
  return { get: key => values.get(key), getAll: key => values.getAll(key) };
}
function parseTrustProxy(value) {
  if (value === undefined || value === null || value === '' || value === false || value === 'false' || value === 0 || value === '0') return 0;
  if (typeof value === 'string' && !/^[1-9]\d*$/.test(value.trim())) throw new Error('TRUST_PROXY must be false, 0, or a hop count from 1 to 10.');
  const hops = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(hops) || hops < 1 || hops > 10) throw new Error('TRUST_PROXY must be false, 0, or a hop count from 1 to 10.');
  return hops;
}
function createApp(options = {}) {
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data');
  const maxBytes = options.maxBytes || 1024 * 1024 * Number(process.env.MAX_UPLOAD_MB || 5);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new Error('MAX_UPLOAD_MB must be a positive number.');
  const trustProxy = parseTrustProxy(options.trustProxy ?? process.env.TRUST_PROXY);
  const clientAddress = req => {
    const peer = req.socket?.remoteAddress || 'unknown';
    if (!trustProxy) return peer;
    const header = req.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header.join(',') : header;
    if (!raw) return peer;
    const forwarded = raw.split(',').map(value => value.trim()).filter(Boolean);
    if (!forwarded.length) return peer;
    const hops = [...forwarded, peer];
    return hops[Math.max(0, hops.length - 1 - trustProxy)];
  };
  const canonicalOrigin = value => {
    const parsed = new URL(value);
    if (!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('Origins must be plain HTTP(S) origins without credentials or paths.');
    if (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(parsed.hostname) && !parsed.hostname.endsWith('.localhost')) throw new Error('Production public origins must use HTTPS.');
    return parsed.origin;
  };
  const configuredOrigin = options.appOrigin || process.env.APP_ORIGIN;
  const appOrigin = configuredOrigin ? canonicalOrigin(configuredOrigin) : null;
  const configuredContentOrigin = options.contentOrigin || process.env.CONTENT_ORIGIN;
  const contentOrigin = configuredContentOrigin ? canonicalOrigin(configuredContentOrigin) : null;
  const isolated = Boolean(appOrigin && contentOrigin && new URL(appOrigin).hostname !== new URL(contentOrigin).hostname);
  if (contentOrigin && !isolated) throw new Error('CONTENT_ORIGIN requires APP_ORIGIN on a different hostname.');
  const aliasValues = options.contentAliases || (process.env.CONTENT_ORIGIN_ALIASES || '').split(',').map(value => value.trim()).filter(Boolean);
  if (!Array.isArray(aliasValues)) throw new Error('Content aliases must be an array of origins.');
  const contentAliases = aliasValues.map(canonicalOrigin);
  if (contentAliases.length && !isolated) throw new Error('Content aliases require isolated hosting.');
  if (contentAliases.some(alias => new URL(alias).hostname === new URL(appOrigin).hostname)) throw new Error('A hosting alias cannot use the management hostname.');
  const acceptedHosts = value => {
    const parsed = new URL(value);
    const hosts = [parsed.host];
    if (!parsed.port) hosts.push(`${parsed.hostname}:${parsed.protocol === 'https:' ? 443 : 80}`);
    return hosts;
  };
  const appHosts = appOrigin ? new Set(acceptedHosts(appOrigin)) : null;
  const contentHosts = new Set([contentOrigin, ...contentAliases].filter(Boolean).flatMap(acceptedHosts));
  const storage = new Storage(dataDir);
  const auth = new Auth(storage, options.secureCookies ?? (process.env.COOKIE_SECURE === 'true' || appOrigin?.startsWith('https:')));
  const slug = options.generateSlug || generateSlug;
  const pages = new Pages(storage, slug, maxBytes);
  const tokens = new Tokens(storage);
  const api = createApi(storage, pages, tokens);
  const mfa = new MFA(storage, options.mfaKey || process.env.MFA_KEY, options.mfaNow);
  const admin = new Admin(storage, isolated, mfa);
  const mailer = options.mailer || new Mailer(dataDir, options.mail || {});
  const accounts = new Accounts(storage, mailer);
  if (process.env.NODE_ENV === 'production' && (!appOrigin || !isolated || !mfa.key)) throw new Error('Production requires separate APP_ORIGIN/CONTENT_ORIGIN and MFA_KEY.');
  async function route(req, res) {
    const host = String(req.headers.host || '').trim().toLowerCase();
    const head = req.method === 'HEAD';
    const isRead = req.method === 'GET' || head;
    const reply = (status, body, headers = {}) => send(res, status, body, headers, head);
    const origin = appOrigin || `http://${req.headers.host}`;
    const url = new URL(req.url, origin);
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { fail('Malformed request URL.'); }
    // Public hosted content is sandboxed into an opaque origin. Scripts still run,
    // but cannot read management forms or make credentialed same-origin requests.
    if (isRead && /^\/[a-z0-9-]+\/[a-z0-9-]+\.html$/.test(pathname)) {
      if (isolated && !contentHosts.has(host)) return reply(404, 'Hosted pages use the public hosting hostname.');
      const [, owner, file] = pathname.split('/');
      const page = storage.hosted(owner, file.slice(0, -5));
      if (!page) return reply(404, 'Page not found.');
      return reply(200, await storage.contentAsync(page), { 'Content-Security-Policy': isolated ? undefined : 'sandbox allow-scripts allow-forms allow-popups', 'Cache-Control': 'public, max-age=300' });
    }
    if (isolated && contentHosts.has(host) && pathname === '/' && isRead) return redirect(res, appOrigin);
    if (appHosts && !appHosts.has(host)) return reply(421, 'Use the configured application hostname.');
    if (pathname.startsWith('/api/')) {
      if (req.headers.origin && req.headers.origin !== origin) fail('Request origin is not allowed.', 403);
      if (req.headers['sec-fetch-site'] === 'cross-site') fail('Cross-site requests are not allowed.', 403);
      if (!pathname.startsWith('/api/v1/')) fail('API version not found.', 404);
      storage.limit(`api:ip:${clientAddress(req)}`, 120, 60 * 1000);
      let response;
      try {
        response = await api(req, pathname, url, contentOrigin || origin, async () => {
          if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail('JSON content type is required.', 415);
          try { return JSON.parse((await readBody(req, maxBytes + 64 * 1024)).toString('utf8')); }
          catch (error) { if (error.statusCode) throw error; fail('Invalid JSON body.'); }
        });
      } catch (error) {
        if (error.statusCode === 401) storage.limit(`api-auth:ip:${clientAddress(req)}`, 30);
        throw error;
      }
      return send(res, response.status, JSON.stringify(response.body), { 'Content-Type': 'application/json; charset=utf-8' });
    }
    if (pathname === '/favicon.ico' && isRead) {
      return reply(200, await fs.readFile(path.join(__dirname, 'public', 'slapbot-icon.jpg')), {
        'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    }
    if (pathname.startsWith('/assets/') && isRead) {
      const assets = {
        'styles.css': { type: 'text/css; charset=utf-8', cache: 'public, max-age=3600' },
        'upload.js': { type: 'application/javascript; charset=utf-8', cache: 'public, max-age=3600' },
        'slapbot-hero.jpg': { type: 'image/jpeg', cache: 'public, max-age=86400' },
        'slapbot-icon.jpg': { type: 'image/jpeg', cache: 'public, max-age=86400' },
      };
      const file = pathname.slice('/assets/'.length);
      const asset = Object.hasOwn(assets, file) ? assets[file] : null;
      if (!asset) return reply(404, 'Not found.');
      return reply(200, await fs.readFile(path.join(__dirname, 'public', file)), {
        'Content-Type': asset.type, 'Cache-Control': asset.cache });
    }
    let session = auth.session(req);
    if (req.method === 'POST') {
      // The session-bound token is required even when a client omits Origin.
      if (req.headers.origin && req.headers.origin !== origin) fail('Request origin is not allowed.', 403);
      if (req.headers['sec-fetch-site'] === 'cross-site') fail('Cross-site requests are not allowed.', 403);
      const fields = await form(req, pathname === '/upload' || pathname === '/replace' ? maxBytes + 64 * 1024 : 64 * 1024);
      session = auth.session(req);
      auth.csrf(session, fields.get('csrf'));
      if (pathname === '/login' || pathname === '/setup') {
        const identity = fields.get('identity') || fields.get('firstName');
        accounts.rate('login', identity, clientAddress(req));
        const user = await accounts.login(identity, fields.get('password'));
        session = auth.session(req); if (!session) fail('This sign-in form expired.', 403);
        auth.revoke(session);
        const fresh = auth.create(user.id);
        return redirect(res, user.mfa_secret ? '/mfa' : user.verified_at ? '/' : '/account/migrate', { 'Set-Cookie': [fresh.cookie, 'sitepaste_user=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'] });
      }
      if (pathname === '/signup') {
        accounts.rate('signup', fields.get('email'), clientAddress(req));
        await accounts.signup({ email:fields.get('email'), handle:fields.get('handle'), displayName:fields.get('displayName'), password:fields.get('password'), invite:fields.get('invite') }, origin);
        return send(res, 201, views.accountNotice(session, 'Check your email', 'Verify your email address before signing in.'));
      }
      if (pathname === '/forgot' || pathname === '/resend') {
        accounts.rate('recovery', fields.get('email'), clientAddress(req));
        if (pathname === '/forgot') await accounts.recovery(fields.get('email'), origin);
        else await accounts.resend(fields.get('email'), origin);
        return send(res, 200, views.accountNotice(session, 'Check your email', 'If an eligible account exists, an email has been sent.'));
      }
      if (pathname === '/verify') {
        accounts.rate('verification', fields.get('token'), clientAddress(req));
        accounts.verify(fields.get('token'));
        auth.revoke(session);
        return redirect(res, '/login?verified=1', { 'Set-Cookie': auth.cookie('', 0) });
      }
      if (pathname === '/reset') {
        accounts.rate('reset', fields.get('token'), clientAddress(req));
        await accounts.reset(fields.get('token'), fields.get('password'));
        return redirect(res, '/login?reset=1', { 'Set-Cookie': auth.cookie('', 0) });
      }
      if (!session.owner_id) fail('Sign in to manage your pages.', 401);
      const owner = session.owner_id;
      if (pathname === '/logout') {
        auth.revoke(session);
        return redirect(res, '/', { 'Set-Cookie': auth.cookie('', 0) });
      }
      if (pathname === '/mfa/verify') {
        storage.limit(`mfa:${owner}`, 10);
        mfa.verify(session, fields.get('code'));
        auth.revoke(session);
        return redirect(res, '/', { 'Set-Cookie': auth.create(owner, true).cookie });
      }
      if (session.mfa_secret && !session.mfa_verified) fail('Complete authenticator verification before continuing.', 403);
      if (pathname === '/account/migrate') {
        accounts.rate('attach', owner, clientAddress(req));
        await accounts.attach(owner, fields.get('email'), fields.get('password'), origin);
        return send(res, 200, views.accountNotice(session, 'Check your email', 'Verify your email to finish migrating your existing owner key. Your share URLs stay the same.'));
      }
      if (!session.verified_at) fail('Attach and verify an email before managing your account.', 403);
      if (pathname === '/account/password') {
        accounts.rate('password', owner, clientAddress(req));
        await accounts.changePassword(owner, fields.get('currentPassword'), fields.get('password'));
        return redirect(res, '/login?changed=1', { 'Set-Cookie': auth.cookie('', 0) });
      }
      if (pathname === '/account/profile') {
        const label = String(fields.get('displayName') || '').trim();
        if (!label || label.length > 100) fail('Use a display name of 1–100 characters.');
        storage.db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(label, owner);
        storage.audit(owner, 'profile.update', owner);
        return redirect(res, '/account');
      }
      if (pathname === '/account/sessions/revoke') {
        accounts.revokeSession(owner, fields.get('sessionId'));
        return redirect(res, fields.get('sessionId') === session.hash ? '/login' : '/account');
      }
      if (pathname === '/account/export') {
        accounts.rate('export', owner, clientAddress(req));
        const user = accounts.user(owner);
        if (!(await verifyPassword(user, fields.get('password') || ''))) fail('Current password does not match.', 401);
        session = auth.session(req); if (!session?.owner_id) fail('Session expired.', 401);
        return send(res, 200, JSON.stringify(accounts.export(owner, contentOrigin || origin), null, 2), { 'Content-Type':'application/json; charset=utf-8', 'Content-Disposition':'attachment; filename="sitepaste-account.json"' });
      }
      if (pathname === '/account/delete') {
        accounts.rate('delete', owner, clientAddress(req));
        await accounts.delete(owner, fields.get('password'), fields.get('confirmation'));
        return redirect(res, '/login?deleted=1', { 'Set-Cookie': auth.cookie('', 0) });
      }
      if (pathname === '/account/mfa/start') {
        accounts.rate('mfa-start', owner, clientAddress(req));
        const user = storage.db.prepare('SELECT * FROM users WHERE id = ?').get(owner);
        if (!(await verifyPassword(user, fields.get('password') || ''))) fail('Password does not match.', 401);
        session = auth.session(req); if (!session?.owner_id) fail('Session expired.', 401);
        const secret = mfa.start(session);
        return send(res, 200, views.mfaSettings(session, secret));
      }
      if (pathname === '/account/mfa/disable') {
        accounts.rate('mfa-disable', owner, clientAddress(req));
        if (!(await verifyPassword(accounts.user(owner), fields.get('password') || ''))) fail('Current password does not match.', 401);
        session = auth.session(req); if (!session?.owner_id) fail('Session expired.', 401);
        mfa.disable(session, fields.get('code'));
        return redirect(res, '/login', {'Set-Cookie':auth.cookie('',0)});
      }
      if (pathname === '/account/mfa/enroll') {
        storage.limit(`mfa:${owner}`, 10);
        const codes = mfa.enroll(session, fields.get('code'));
        auth.revoke(session);
        const fresh = auth.create(owner, true);
        mfa.stashRecoveryCodes(fresh.hash, codes);
        return redirect(res, '/account/mfa', { 'Set-Cookie': fresh.cookie });
      }
      if (pathname === '/account/mfa/recovery-codes') {
        accounts.rate('mfa-recovery', owner, clientAddress(req));
        const user = accounts.user(owner);
        if (!(await verifyPassword(user, fields.get('password') || ''))) fail('Current password does not match.', 401);
        session = auth.session(req); if (!session?.owner_id) fail('Session expired.', 401);
        const codes = mfa.regenerateRecoveryCodes(session, fields.get('code'));
        return send(res, 200, views.mfaSettings(session, null, { recoveryCodes: codes, remainingCodes: codes.length }));
      }
      if (pathname.startsWith('/admin')) {
        admin.authorize(session);
        if (pathname === '/admin/users') admin.userAction(owner, fields.get('userId'), fields.get('action'), fields.get('quota') === '' ? null : Number(fields.get('quota')));
        else if (pathname === '/admin/pages') admin.pageAction(owner, fields.get('pageId'), fields.get('action'));
        else if (pathname === '/admin/registration') admin.registration(owner, fields.get('mode'));
        else if (pathname === '/admin/invites') await accounts.invite(owner, fields.get('email'), origin, Number(fields.get('days')));
        else fail('Admin operation not found.', 404);
        return redirect(res, '/admin');
      }
      if (pathname === '/upload' || pathname === '/replace') {
        const upload = validateHtmlUpload(fields.file);
        if (upload.content.length > maxBytes) fail('Upload is too large.', 413);
        if (pathname === '/upload') {
          const page = pages.create(owner, { upload, folderId: fields.get('folderId'), title: fields.get('title') });
          return send(res, 201, views.uploaded(session, page, contentOrigin || origin));
        }
        const updated = pages.update(owner, fields.get('pageId'), { upload }, Number(fields.get('expectedRevision')));
        return redirect(res, updated.folder_id ? `/?folder=${encodeURIComponent(updated.folder_id)}&replaced=1` : '/?replaced=1');
      }
      if (pathname === '/tokens/create') {
        const issued = tokens.issue(owner, String(fields.get('name') || '').trim(), fields.getAll('scopes'), Number(fields.get('days')));
        return send(res, 201, views.tokenSettings(session, tokens.list(owner), SCOPES, issued));
      }
      if (pathname === '/tokens/revoke') { tokens.revoke(owner, fields.get('tokenId')); return redirect(res, '/tokens'); }
      if (pathname === '/revisions/restore') {
        pages.restore(owner, fields.get('pageId'), Number(fields.get('revision')), Number(fields.get('expectedRevision')));
        return redirect(res, `/revisions?page=${encodeURIComponent(fields.get('pageId'))}`);
      }
      if (pathname === '/folders/create') {
        const id = storage.createFolder(owner, fields.get('name'), fields.get('parentId'));
        return redirect(res, `/?folder=${id}`);
      }
      if (pathname === '/folders/edit') {
        storage.editFolder(owner, fields.get('folderId'), fields.get('name'), fields.get('parentId'));
        return redirect(res, `/?folder=${encodeURIComponent(fields.get('folderId'))}`);
      }
      if (pathname === '/folders/delete') { storage.deleteFolder(owner, fields.get('folderId')); return redirect(res, '/?view=unfiled'); }
      if (pathname === '/pages/title') {
        const updated = pages.update(owner, fields.get('pageId'), { title: fields.get('title') }, Number(fields.get('expectedRevision')));
        return redirect(res, updated.folder_id ? `/?folder=${encodeURIComponent(updated.folder_id)}` : '/');
      }
      if (pathname === '/pages/delete') {
        const deleted = pages.delete(owner, fields.get('pageId'), Number(fields.get('expectedRevision')));
        return redirect(res, deleted.previous_folder_id ? `/?folder=${encodeURIComponent(deleted.previous_folder_id)}` : '/');
      }
      if (pathname === '/pages/move') {
        let expected;
        try { expected = JSON.parse(fields.get('expectedRevisions') || '{}'); } catch { fail('Invalid revision values.'); }
        storage.movePages(owner, fields.getAll('pageIds'), fields.get('folderId'), expected);
        return redirect(res, fields.get('folderId') ? `/?folder=${encodeURIComponent(fields.get('folderId'))}` : '/?view=unfiled');
      }
      return send(res, 404, 'Not found.');
    }
    if (!isRead) return reply(405, 'Method not allowed.', { Allow: 'GET, HEAD, POST' });
    const publicAccountRoutes = ['/', '/login', '/signup', '/forgot', '/resend', '/verify', '/reset', '/upload'];
    if (['/login','/signup','/forgot','/resend','/verify','/reset'].includes(pathname) || !session?.owner_id) {
      if (!publicAccountRoutes.includes(pathname)) return reply(404, 'Not found.');
      let cookie;
      if (!session) {
        if (head) session = { csrf: '' };
        else { const guest = auth.create(); session = { csrf: guest.csrf }; cookie = guest.cookie; }
      }
      const headers = cookie ? {'Set-Cookie':cookie} : {};
      if (pathname === '/signup') return reply(200, views.signup(session, url.searchParams.get('invite')), headers);
      if (pathname === '/forgot' || pathname === '/resend') return reply(200, views.emailRequest(session, pathname), headers);
      if (pathname === '/verify' || pathname === '/reset') {
        accounts.inspect(url.searchParams.get('token'), pathname === '/verify' ? ['verification','attach'] : ['reset','recovery']);
        return reply(200, views.accountLink(session, pathname, url.searchParams.get('token')), headers);
      }
      const notice = url.searchParams.has('verified') ? 'Your email is verified. Sign in to continue.'
        : url.searchParams.has('reset') ? 'Your password has been reset. Sign in with your new password.'
        : url.searchParams.has('changed') ? 'Your password has been updated and other sessions were revoked. Sign in again.'
        : url.searchParams.has('deleted') ? 'Your account has been permanently deleted.' : '';
      return reply(200, views.welcome(session, '', notice), headers);
    }
    if (pathname === '/mfa') return reply(200, views.mfaChallenge(session));
    if (session.mfa_secret && !session.mfa_verified) return redirect(res, '/mfa');
    if (!session.verified_at) return reply(200, views.legacyMigration(session));
    if (pathname === '/account/migrate') return redirect(res, '/');
    if (pathname === '/account') return reply(200, views.accountSettings(session, accounts.sessions(session.owner_id, session.hash)));
    if (pathname === '/account/mfa') return reply(200, views.mfaSettings(session, null, { recoveryCodes: mfa.takeRecoveryCodes(session.hash), remainingCodes: mfa.remainingRecoveryCodes(session.owner_id) }));
    if (pathname.startsWith('/admin')) {
      admin.authorize(session);
      if (pathname === '/admin/revisions') {
        const page = storage.db.prepare('SELECT * FROM pages WHERE id = ?').get(url.searchParams.get('page'));
        if (!page) fail('Page not found.', 404);
        const revisions = storage.db.prepare('SELECT * FROM revisions WHERE page_id = ? ORDER BY number DESC').all(page.id);
        const hydrated = await Promise.all(revisions.map(async r => ({ ...r, source: (await storage.contentAsync(r)).toString('utf8') })));
        storage.audit(session.owner_id, 'page.inspect', page.id);
        return reply(200, views.adminRevisions(session, page, hydrated, storage));
      }
      if (pathname !== '/admin') fail('Admin route not found.', 404);
      const query = (url.searchParams.get('q') || '').slice(0, 200);
      return reply(200, views.adminConsole(session, admin.summary(query), query));
    }
    if (pathname === '/tokens') return reply(200, views.tokenSettings(session, tokens.list(session.owner_id), SCOPES));
    if (pathname === '/revisions') {
      const page = storage.page(session.owner_id, url.searchParams.get('page'));
      return reply(200, views.revisionHistory(session, page, storage.revisions(session.owner_id, page.id)));
    }
    if (pathname === '/' || pathname === '/upload') {
      storage.folder(session.owner_id, url.searchParams.get('folder'));
      const folders = storage.folders(session.owner_id);
      return reply(200, pathname === '/' ? views.library(session, storage.pages(session.owner_id), folders, url.searchParams, contentOrigin || origin) : views.upload(session, folders, url.searchParams.get('folder')));
    }
    return reply(404, 'Not found.');
  }
  const server = http.createServer((req, res) => {
    route(req, res).catch(error => {
      if (!error.statusCode || error.statusCode >= 500) {
        console.error(error);
        const message = error?.code ? `Internal request failure (${String(error.code).slice(0, 40)})` : 'Internal request failure';
        try {
          storage.db.prepare('INSERT INTO recent_errors(method, route, status, message, created_at) VALUES (?, ?, ?, ?, ?)').run(req.method, String(req.url).split('?')[0].slice(0, 200), error.statusCode || 500, message, new Date().toISOString());
          storage.db.exec('DELETE FROM recent_errors WHERE id NOT IN (SELECT id FROM recent_errors ORDER BY id DESC LIMIT 100)');
        } catch (logError) {
          console.error(logError);
        }
      }
      const head = req.method === 'HEAD';
      if (!res.headersSent && req.url.startsWith('/api/')) return send(res, error.statusCode || 500, JSON.stringify({ error: error.statusCode ? error.message : 'Internal server error.' }), { 'Content-Type': 'application/json; charset=utf-8' }, head);
      if (!res.headersSent) send(res, error.statusCode || 500, views.layout('Error', null, `<section class="empty"><h1>Unable to complete the request.</h1><p>${views.escape(error.statusCode ? error.message : 'Please try again.')}</p><a href="/">Back to files</a></section>`), {}, head);
      else res.end();
    });
  });
  server.on('close', () => storage.close());
  return { server, storage, pages, tokens, auth, mfa, admin, accounts, mailer };
}
if (require.main === module) {
  const { server, storage } = createApp();
  const port = Number(process.env.PORT || 3000);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const force = setTimeout(() => { server.closeAllConnections(); process.exit(1); }, 10000);
    force.unref();
    if (!server.listening) { storage.close(); clearTimeout(force); process.exit(0); }
    server.close(() => { clearTimeout(force); process.exit(0); });
    server.closeIdleConnections?.();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.listen(port, () => console.log(`SitePaste.app listening on http://localhost:${server.address().port}`));
}
module.exports = { createApp };
