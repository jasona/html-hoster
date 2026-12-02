const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assetVersion = file => crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', 'public', file))).digest('hex').slice(0,12);
const cssVersion = assetVersion('styles.css'), jsVersion = assetVersion('upload.js'), iconVersion = assetVersion('slapbot-icon.jpg'), heroVersion = assetVersion('slapbot-hero.jpg');
function escape(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
function formatTime(value) {
  const iso = new Date(value).toISOString();
  return `<time datetime="${escape(iso)}">${escape(iso.slice(0, 16).replace('T', ' '))} UTC</time>`;
}
const csrf = session => `<input type="hidden" name="csrf" value="${escape(session.csrf)}">`;
function layout(title, session, body, active = 'home') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="theme-color" content="#0A0B0E"><link rel="icon" type="image/jpeg" href="/assets/slapbot-icon.jpg?v=${iconVersion}">
    <title>${escape(title)} · SitePaste.</title><link rel="stylesheet" href="/assets/styles.css?v=${cssVersion}"></head><body>
    <header class="topbar"><a class="brand" href="/"><img class="brand-icon" src="/assets/slapbot-icon.jpg?v=${iconVersion}" alt="" width="30" height="30"><span>SitePaste<span class="brand-dot">.</span></span></a>
    <nav aria-label="Primary">${session?.owner_id ? `<a class="${active === 'home' ? 'active' : ''}" href="/">Files</a><a class="${active === 'upload' ? 'active' : ''}" href="/upload">Upload</a><a class="${active === 'tokens' ? 'active' : ''}" href="/tokens">API tokens</a><a class="${active === 'account' ? 'active' : ''}" href="/account">Account</a><a class="${active === 'mfa' ? 'active' : ''}" href="/account/mfa">Security</a>${session.role === 'admin' ? `<a class="${active === 'admin' ? 'active' : ''}" href="/admin">Admin</a>` : ''}<span class="owner">${escape(session.display_name || session.namespace)}</span><form method="post" action="/logout">${csrf(session)}<button class="secondary" type="submit">Log out</button></form>` : `<a class="${active === 'login' ? 'active' : ''}" href="/login">Sign in</a><a class="${active === 'signup' ? 'active' : ''}" href="/signup">Create account</a>`}</nav></header>
    <main>${body}</main><script src="/assets/upload.js?v=${jsVersion}" defer></script></body></html>`;
}
function welcome(session, error = '', notice = '') {
  return layout('Sign in', session?.owner_id ? session : null, `<div class="welcome-shell"><section class="intro"><img class="slapbot-hero-img" src="/assets/slapbot-hero.jpg?v=${heroVersion}" alt="Slap-Bot mascot" width="160" height="160"><h1>Drop HTML. <span class="hero-accent">Zap it live.</span></h1><p>Sign in with your verified email. Existing owners can use their owner key to migrate their account without changing shared links.</p></section>
    <form class="name-card" method="post" action="/login">${csrf(session)}<label for="identity">Email or legacy owner key</label><input id="identity" name="identity" type="text" autocomplete="username" required maxlength="254" autofocus><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required maxlength="1024">
    ${notice ? `<p class="success banner">${escape(notice)}</p>` : ''}${error ? `<p class="error">${escape(error)}</p>` : ''}<button type="submit">Sign in</button><div class="auth-links"><a href="/signup">Create an account</a><a href="/forgot">Forgot password?</a><a href="/resend">Resend verification email</a></div></form></div>`, 'login');
}
function signup(session, invite = '') {
  return layout('Create account', session, `<section class="panel"><h1>Create your account</h1><form class="stack-form" method="post" action="/signup">${csrf(session)}<input type="hidden" name="invite" value="${escape(invite)}"><label>Email <input type="email" name="email" autocomplete="email" required maxlength="254"></label><label>Display name <input type="text" name="displayName" required maxlength="100" autocomplete="name"></label><label>Public handle <input type="text" name="handle" required minlength="3" maxlength="40" pattern="[a-z0-9]+(-[a-z0-9]+)*" autocomplete="username"></label><p>Your handle appears in share URLs and stays permanently reserved.</p><label>Password <input type="password" name="password" required minlength="12" maxlength="1024" autocomplete="new-password"></label><button type="submit">Create account</button><a href="/login">Sign in instead</a></form></section>`, 'signup');
}
function emailRequest(session, route) {
  return layout(route === '/forgot' ? 'Password recovery' : 'Email verification', session, `<section class="panel"><h1>${route === '/forgot' ? 'Reset your password' : 'Resend verification'}</h1><form class="stack-form" method="post" action="${route}">${csrf(session)}<label>Email <input type="email" name="email" required maxlength="254" autocomplete="email"></label><button type="submit">Send email</button></form><a href="/login">Back to sign in</a></section>`, '');
}
function accountNotice(session, title, message) { return layout(title, session, `<section class="panel"><h1>${escape(title)}</h1><p>${escape(message)}</p><a href="/login">Go to sign in</a></section>`, ''); }
function accountLink(session, route, token) {
  return layout(route === '/verify' ? 'Verify email' : 'New password', session, `<section class="panel"><h1>${route === '/verify' ? 'Verify your email' : 'Choose a new password'}</h1><form class="stack-form" method="post" action="${route}">${csrf(session)}<input type="hidden" name="token" value="${escape(token)}">${route === '/reset' ? '<label>New password <input type="password" name="password" required minlength="12" maxlength="1024" autocomplete="new-password"></label>' : '<p>Confirm to verify the email address that received this link.</p>'}<button type="submit">${route === '/verify' ? 'Verify email' : 'Reset password'}</button></form></section>`, '');
}
function legacyMigration(session) {
  return layout('Migrate your account', session, `<section class="panel"><h1>Keep your links. Verify your email.</h1><p>Your existing owner key is ${escape(session.namespace)}. Attach an email after confirming your current password.</p><form class="stack-form" method="post" action="/account/migrate">${csrf(session)}<label>Email <input type="email" name="email" required maxlength="254" autocomplete="email"></label><label>Current password <input type="password" name="password" required maxlength="1024" autocomplete="current-password"></label><button type="submit">Send verification email</button></form></section>`, '');
}
function accountSettings(session, sessions) {
  return layout('Account settings', session, `<section class="panel"><h1>Your account</h1><p>Verified email: ${escape(session.email)} · Permanent handle: ${escape(session.namespace)}</p><form class="stack-form" method="post" action="/account/profile">${csrf(session)}<label>Display name <input type="text" name="displayName" value="${escape(session.display_name)}" required maxlength="100"></label><button type="submit">Save display name</button></form>
    <h2>Password</h2><form class="stack-form" method="post" action="/account/password">${csrf(session)}<label>Current password <input type="password" name="currentPassword" autocomplete="current-password" required maxlength="1024"></label><label>New password <input type="password" name="password" autocomplete="new-password" required minlength="12" maxlength="1024"></label><button type="submit">Change password and revoke sessions</button></form>
    <h2>Active sessions</h2>${sessions.map(s => `<article class="file-row"><div><p>${s.current ? 'This session' : 'Another session'} · Last active ${formatTime(s.lastSeenAt)} · Expires ${formatTime(s.expiresAt)}</p></div><form method="post" action="/account/sessions/revoke">${csrf(session)}<input type="hidden" name="sessionId" value="${s.id}"><button type="submit" class="secondary">Revoke session</button></form></article>`).join('')}
    <h2>Export your account</h2><form class="stack-form" method="post" action="/account/export">${csrf(session)}<label>Current password <input type="password" name="password" autocomplete="current-password" required maxlength="1024"></label><button type="submit">Download account JSON</button></form>
    <h2>Delete account</h2><p>Deletion removes active account details, folders and all HTML revisions. Your handle and old share URLs remain reserved forever. Security audit identifiers remain; offline backups retain their snapshot data until the operator deletes them under the documented retention policy.</p><form class="stack-form" method="post" action="/account/delete">${csrf(session)}<label>Type your handle to confirm <input type="text" name="confirmation" required maxlength="40"></label><label>Current password <input type="password" name="password" autocomplete="current-password" required maxlength="1024"></label><button type="submit" class="secondary">Delete account permanently</button></form></section>`, 'account');
}
function descendantIds(folders, rootId) {
  const excluded = new Set([rootId]);
  let added = true;
  while (added) {
    added = false;
    for (const f of folders) {
      if (f.parent_id && excluded.has(f.parent_id) && !excluded.has(f.id)) {
        excluded.add(f.id);
        added = true;
      }
    }
  }
  return [...excluded];
}
function folderPaths(folders) {
  const byId = new Map(folders.map(f => [f.id, f]));
  return folders.map(f => {
    const names = [f.name]; let parent = byId.get(f.parent_id);
    while (parent) { names.unshift(parent.name); parent = byId.get(parent.parent_id); }
    return { ...f, path: names.join(' / ') };
  }).sort((a, b) => a.path.localeCompare(b.path));
}
function folderSelect(folders, selected = '', field = 'folderId', excluded = []) {
  return `<select name="${field}" aria-label="Destination folder"><option value="">Unfiled</option>${folderPaths(folders).filter(f => !excluded.includes(f.id)).map(f =>
    `<option value="${f.id}" ${f.id === selected ? 'selected' : ''}>${escape(f.path)}</option>`).join('')}</select>`;
}
function share(origin, owner, page) { return `${origin}/${owner}/${page.slug}.html`; }
function shareBox(url) {
  return `<div class="share-box"><input readonly value="${escape(url)}" aria-label="Share URL"><button type="button" class="secondary copy-url" data-url="${escape(url)}">Copy URL</button>
    <a class="icon-link" href="${escape(url)}" target="_blank" rel="noopener" title="Open page" aria-label="Open page">↗</a></div>`;
}
function library(session, allPages, folders, params, origin) {
  const folderId = params.get('folder') || '';
  const view = params.get('view') || 'all';
  const query = (params.get('q') || '').trim().slice(0, 200);
  const sort = params.get('sort') || 'updated';
  const current = folders.find(f => f.id === folderId);
  const recentCutoff = Date.now() - 7 * 86400000;
  let pages = allPages.filter(p => (!folderId || p.folder_id === folderId)
    && (view !== 'unfiled' || !p.folder_id)
    && (folderId || view !== 'recent' || Date.parse(p.updated_at) >= recentCutoff));
  if (query) pages = pages.filter(p => `${p.title}\n${p.original_name}\n${p.slug}`.toLowerCase().includes(query.toLowerCase()));
  pages.sort((a, b) => sort === 'title' ? a.title.localeCompare(b.title) : (sort === 'created' ? b.created_at.localeCompare(a.created_at) : b.updated_at.localeCompare(a.updated_at)) || a.id.localeCompare(b.id));
  const paths = folderPaths(folders);
  const breadcrumbs = []; let ancestor = current;
  while (ancestor) { breadcrumbs.unshift(`<a href="/?folder=${ancestor.id}">${escape(ancestor.name)}</a>`); ancestor = folders.find(f => f.id === ancestor.parent_id); }
  const scope = current ? current.name : view === 'unfiled' ? 'Unfiled' : view === 'recent' ? 'Recently updated' : 'All pages';
  const rows = pages.map(p => `<article class="file-row">
    <div><label class="page-check"><input type="checkbox" name="pageIds" value="${p.id}" form="bulk-move"> Select ${escape(p.title)}</label>
    <h2>${escape(p.title)}</h2><p>${escape(p.original_name)} · Updated ${formatTime(p.updated_at)}</p>
    <p>${escape(paths.find(f => f.id === p.folder_id)?.path || 'Unfiled')} · Revision ${p.revision}${p.published ? '' : ' · <strong>Unpublished</strong>'} · <a href="/revisions?page=${p.id}">History</a></p>
    <details><summary>Edit title or folder</summary><form class="inline-form" method="post" action="/pages/title">${csrf(session)}<input type="hidden" name="pageId" value="${p.id}"><input type="hidden" name="expectedRevision" value="${p.revision}">
    <label>Title <input type="text" name="title" value="${escape(p.title)}" required maxlength="200"></label><button type="submit">Save title</button></form>
    <form class="inline-form" method="post" action="/pages/move">${csrf(session)}<input type="hidden" name="pageIds" value="${p.id}"><input type="hidden" name="expectedRevisions" value="${escape(JSON.stringify({[p.id]:p.revision}))}">${folderSelect(folders, p.folder_id)}<button type="submit">Move page</button></form>
    <form class="inline-form" method="post" action="/pages/delete">${csrf(session)}<input type="hidden" name="pageId" value="${p.id}"><input type="hidden" name="expectedRevision" value="${p.revision}"><button type="submit" class="secondary">Delete page</button></form></details></div>
    <div>${shareBox(share(origin, session.namespace, p))}<form class="replace-form" method="post" action="/replace" enctype="multipart/form-data">${csrf(session)}
    <input type="hidden" name="pageId" value="${p.id}"><input type="hidden" name="expectedRevision" value="${p.revision}"><label class="button secondary replace-button" for="replace-${p.id}">Choose replacement</label>
    <input id="replace-${p.id}" class="replace-input" name="htmlFile" type="file" accept=".html,text/html" required><button class="replace-submit" type="submit" disabled>Replace</button></form></div></article>`).join('');
  return layout('Files', session, `<section class="panel"><div class="section-head"><div><p class="eyebrow">Your library</p><h1>${escape(scope)}</h1><p>${pages.length} page${pages.length === 1 ? '' : 's'}${!folderId && view === 'recent' ? ' updated in the last 7 days' : ''}</p></div>
    <a class="button" href="/upload${folderId ? `?folder=${folderId}` : ''}">Upload</a></div>
    ${params.has('replaced') ? '<p class="success banner">File replaced. The share URL stayed the same.</p>' : ''}
    <div class="library"><aside class="folder-nav"><nav aria-label="Library views"><a href="/" ${!folderId && view === 'all' ? 'aria-current="page"' : ''}>All pages</a><a href="/?view=unfiled" ${view === 'unfiled' ? 'aria-current="page"' : ''}>Unfiled</a><a href="/?view=recent" ${view === 'recent' ? 'aria-current="page"' : ''}>Recently updated</a></nav>
    <h2>Folders</h2><nav aria-label="Folders">${paths.map(f => `<a href="/?folder=${f.id}" ${f.id === folderId ? 'aria-current="page"' : ''}>${escape(f.path)}</a>`).join('') || '<p>No folders yet.</p>'}</nav>
    <details><summary>Create folder</summary><form class="stack-form" method="post" action="/folders/create">${csrf(session)}<label>Name <input type="text" name="name" required maxlength="200"></label>
    <label>Parent ${folderSelect(folders, folderId, 'parentId')}</label><button type="submit">Create folder</button></form></details></aside>
    <div class="library-content"><div class="breadcrumbs"><a href="/">All pages</a>${breadcrumbs.length ? ' / ' + breadcrumbs.join(' / ') : ''}</div>
    <form class="filters" method="get">${folderId ? `<input type="hidden" name="folder" value="${folderId}">` : `<input type="hidden" name="view" value="${escape(view)}">`}
    <label>Search <input type="text" name="q" value="${escape(query)}" placeholder="Title, filename or URL" maxlength="200"></label><label>Sort <select name="sort">${[['updated','Recently updated'],['created','Newest created'],['title','Title A–Z']].map(([value, label]) => `<option value="${value}" ${sort === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label><button type="submit">Apply</button></form>
    ${current ? `<details class="folder-settings"><summary>Rename, move or delete this folder</summary><form class="inline-form" method="post" action="/folders/edit">${csrf(session)}<input type="hidden" name="folderId" value="${current.id}">
    <label>Name <input type="text" name="name" value="${escape(current.name)}" required maxlength="200"></label><label>Parent ${folderSelect(folders, current.parent_id, 'parentId', descendantIds(folders, current.id))}</label><button type="submit">Save folder</button></form>
    <form class="inline-form" method="post" action="/folders/delete">${csrf(session)}<input type="hidden" name="folderId" value="${current.id}"><p>Delete this folder and its subfolders. All pages will move to Unfiled.</p><button type="submit" class="secondary">Delete folder</button></form></details>` : ''}
    ${pages.length ? `<form id="bulk-move" class="inline-form" method="post" action="/pages/move">${csrf(session)}<input type="hidden" name="expectedRevisions" value="${escape(JSON.stringify(Object.fromEntries(pages.map(p => [p.id,p.revision]))))}">${folderSelect(folders, folderId)}<button type="submit">Move selected</button></form><div class="file-list">${rows}</div>` : '<p class="empty-library">No pages here. Upload a page or try another search.</p>'}
    </div></div></section>`);
}
function upload(session, folders, folderId) {
  return layout('Upload', session, `<section class="upload-panel"><p class="eyebrow">Upload a page</p><h1>Choose one standalone HTML file.</h1>
    <form class="upload-form" method="post" action="/upload" enctype="multipart/form-data">${csrf(session)}
    <label>Title (optional) <input type="text" name="title" maxlength="200" placeholder="Defaults to the filename"></label><label>Destination ${folderSelect(folders, folderId)}</label>
    <label class="dropzone" for="htmlFile"><span class="upload-icon">↑</span><span class="drop-title">Select .html file</span><span class="drop-copy">Saved under your owner key: ${escape(session.namespace)}</span>
    <input id="htmlFile" name="htmlFile" type="file" accept=".html,text/html" required></label><button type="submit">Upload</button></form></section>`, 'upload');
}
function uploaded(session, page, origin) {
  return layout('Uploaded', session, `<section class="uploaded"><p class="eyebrow">Ready to share</p><h1>${escape(page.title)}</h1>${shareBox(share(origin, session.namespace, page))}<a class="button secondary" href="/${page.folder_id ? `?folder=${page.folder_id}` : ''}">Back to files</a></section>`, 'upload');
}
function tokenSettings(session, tokens, scopes, issued) {
  return layout('API tokens', session, `<section class="panel"><p class="eyebrow">Harness access</p><h1>Personal API tokens</h1>
    ${issued ? `<div class="success banner"><p>Copy this token now. It will not be shown again.</p><input readonly aria-label="New API token" value="${escape(issued.token)}"></div>` : ''}
    <form class="stack-form" method="post" action="/tokens/create">${csrf(session)}<label>Name <input type="text" name="name" required maxlength="100"></label>
    <label>Expires in days <input type="number" name="days" min="1" max="365" value="30" required></label>
    <fieldset><legend>Allowed operations</legend>${scopes.map(scope => `<label><input type="checkbox" name="scopes" value="${scope}" checked> ${scope}</label>`).join(' ')}</fieldset><button type="submit">Create token</button></form>
    <div class="file-list">${tokens.map(token => `<article class="file-row"><div><h2>${escape(token.name)}</h2><p>${escape(JSON.parse(token.scopes).join(', '))}</p><p>Expires ${formatTime(token.expires_at)}${token.revoked_at ? ' · Revoked' : ''}</p></div>
      ${token.revoked_at ? '' : `<form method="post" action="/tokens/revoke">${csrf(session)}<input type="hidden" name="tokenId" value="${token.id}"><button type="submit" class="secondary">Revoke</button></form>`}</article>`).join('')}</div></section>`, 'tokens');
}
function revisionHistory(session, page, revisions) {
  return layout('Revision history', session, `<section class="panel"><p class="eyebrow">Same URL, saved history</p><h1>${escape(page.title)}</h1><p>Current revision: ${page.revision}</p>
    <div class="file-list">${revisions.map(revision => `<article class="file-row"><div><h2>Revision ${revision.number}</h2><p>${escape(revision.title)} · ${escape(revision.original_name)} · ${revision.bytes} bytes</p><p>${formatTime(revision.created_at)}</p></div>
    <form method="post" action="/revisions/restore">${csrf(session)}<input type="hidden" name="pageId" value="${page.id}"><input type="hidden" name="expectedRevision" value="${page.revision}"><input type="hidden" name="revision" value="${revision.number}"><button type="submit" class="secondary">Restore as new revision</button></form></article>`).join('')}</div></section>`, 'home');
}
function mfaChallenge(session) {
  return layout('Authenticator verification', session, `<section class="panel"><h1>Verify your authenticator</h1><form class="stack-form" method="post" action="/mfa/verify">${csrf(session)}<label>Six-digit code or recovery code <input type="text" name="code" autocomplete="one-time-code" required maxlength="20"></label><button type="submit">Verify</button></form></section>`, '');
}
function mfaSettings(session, secret, recovery = {}) {
  const otpauth = secret ? `otpauth://totp/${encodeURIComponent('SitePaste:' + (session.email || session.namespace))}?secret=${secret}&issuer=SitePaste&algorithm=SHA1&digits=6&period=30` : '';
  const codesBanner = recovery.recoveryCodes?.length ? `<div class="success banner"><p>Save these single-use recovery codes somewhere safe. Each code works once if you lose your authenticator; they will not be shown again.</p><pre class="recovery-codes">${escape(recovery.recoveryCodes.join('\n'))}</pre></div>` : '';
  return layout('Account security', session, `<section class="panel"><p class="eyebrow">Account security</p><h1>Authenticator protection</h1>
    ${codesBanner}
    ${session.mfa_secret ? `<p>MFA is enabled. You will need an authenticator code when signing in.</p><p>Unused recovery codes: ${recovery.remainingCodes ?? 0} of 8</p>
      <form class="stack-form" method="post" action="/account/mfa/recovery-codes">${csrf(session)}<label>Current password <input type="password" name="password" required maxlength="1024" autocomplete="current-password"></label><label>Fresh authenticator code <input type="text" name="code" inputmode="numeric" pattern="[0-9]{6}" required maxlength="6" autocomplete="one-time-code"></label><button type="submit" class="secondary">Regenerate recovery codes</button></form>
      ${session.role === 'admin' ? '<p>Administrators must keep MFA enabled.</p>' : `<form class="stack-form" method="post" action="/account/mfa/disable">${csrf(session)}<label>Current password <input type="password" name="password" required maxlength="1024" autocomplete="current-password"></label><label>Fresh authenticator code <input type="text" name="code" inputmode="numeric" pattern="[0-9]{6}" required maxlength="6" autocomplete="one-time-code"></label><button type="submit" class="secondary">Disable MFA and revoke access</button></form>`}` : secret ? `<p>Add this setup key to your authenticator as a time-based, six-digit account:</p><pre>${escape(secret)}</pre>
      <div class="share-box"><input readonly value="${escape(otpauth)}" aria-label="Authenticator setup URI"><button type="button" class="secondary copy-url" data-url="${escape(otpauth)}" data-label="Copy URI">Copy URI</button><a class="icon-link" href="${escape(otpauth)}" title="Open in authenticator" aria-label="Open in authenticator">↗</a></div>
      <p>Account: SitePaste / ${escape(session.namespace)}. Code refreshes every 30 seconds. Keep the setup key private.</p><form class="stack-form" method="post" action="/account/mfa/enroll">${csrf(session)}<label>Six-digit code <input name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" required maxlength="6" autocomplete="one-time-code"></label><button type="submit">Enable MFA</button></form>` : `<p>Use an authenticator app to protect your account. Administrators must enable MFA before accessing the admin console.</p><form class="stack-form" method="post" action="/account/mfa/start">${csrf(session)}<label>Current password <input type="password" name="password" autocomplete="current-password" required maxlength="1024"></label><button type="submit">Set up authenticator</button></form>`}
    <p>If you lose your authenticator, use a single-use recovery code or contact the operator for identity-verified account recovery.</p></section>`, 'mfa');
}
function adminConsole(session, data, query = '') {
  const userForm = (user, action, label) => `<form method="post" action="/admin/users">${csrf(session)}<input type="hidden" name="userId" value="${user.id}"><input type="hidden" name="action" value="${action}"><button type="submit" class="secondary">${label}</button></form>`;
  return layout('Administration', session, `<section class="panel"><p class="eyebrow">Administration</p><h1>Service overview</h1>
    <p>${data.counts.users} users · ${data.counts.pages} pages · ${data.counts.storage_bytes} stored revision bytes</p>
    <form class="filters" method="get"><label>Search users and pages <input type="text" name="q" value="${escape(query)}" maxlength="200"></label><button type="submit">Search</button></form>
    <h2>Registration</h2><form class="inline-form" method="post" action="/admin/registration">${csrf(session)}<select name="mode" aria-label="Registration mode">${['closed','invite-only','open'].map(mode => `<option ${data.registration === mode ? 'selected' : ''}>${mode}</option>`).join('')}</select><button type="submit">Save registration policy</button></form>
    <h2>Invite an account</h2><form class="stack-form" method="post" action="/admin/invites">${csrf(session)}<label>Email <input type="email" name="email" required maxlength="254"></label><label>Expires in days <input type="number" name="days" min="1" max="30" value="7" required></label><button type="submit">Send invitation</button></form><h2>Users</h2><div class="file-list">${data.users.map(user => `<article class="file-row"><div><h3>${escape(user.namespace)}</h3><p>${user.display_name && user.display_name !== user.namespace ? `${escape(user.display_name)} · ` : ''}${user.email ? escape(user.email) : 'No verified email'} · ${user.role}${user.suspended_at ? ' · Suspended' : ''} · Quota ${user.quota_bytes ?? 'unlimited'}</p></div><div class="inline-form">${userForm(user,user.suspended_at ? 'resume':'suspend',user.suspended_at ? 'Resume':'Suspend')}${userForm(user,'revoke','Revoke sessions and tokens')}
    <form class="inline-form" method="post" action="/admin/users">${csrf(session)}<input type="hidden" name="userId" value="${user.id}"><input type="hidden" name="action" value="quota"><label>Quota in bytes (blank = unlimited) <input type="number" name="quota" min="0" value="${user.quota_bytes ?? ''}"></label><button type="submit">Set quota</button></form></div></article>`).join('')}</div>
    <h2>Pages</h2><div class="file-list">${data.pages.map(page => `<article class="file-row"><div><h3>${escape(page.title)}</h3><p>${escape(page.namespace)} / ${escape(page.slug)} · Revision ${page.revision}${page.deleted_at ? ' · Deleted' : page.published ? ' · Published' : ' · Unpublished'}</p>${page.owner_deleted_at ? '' : `<a href="/admin/revisions?page=${page.id}">Inspect revisions</a>`}</div>
    ${page.owner_deleted_at ? '<p>Source permanently deleted; URL reserved.</p>' : `<form method="post" action="/admin/pages">${csrf(session)}<input type="hidden" name="pageId" value="${page.id}"><input type="hidden" name="action" value="${page.published && !page.deleted_at ? 'unpublish':'restore'}"><button type="submit" class="secondary">${page.published && !page.deleted_at ? 'Unpublish':'Restore publication'}</button></form>`}</article>`).join('')}</div>
    <h2>Backup status</h2>${data.backups.length ? data.backups.map(b => `<p>${escape(b.created_at)} · ${escape(b.status)} · ${escape(b.location)}</p>`).join('') : '<p>No recorded backups. Run the operator backup command before deployment.</p>'}
    <h2>Recent server errors</h2>${data.errors.map(error => `<p>${escape(error.created_at)} · ${error.status} ${escape(error.method)} ${escape(error.route)} · ${escape(error.message)}</p>`).join('') || '<p>No recorded server errors.</p>'}
    <h2>Audit trail</h2><div class="audit-list">${data.audit.map(entry => `<p>${escape(entry.created_at)} · ${escape(entry.actor)} · ${escape(entry.action)} · ${escape(entry.target)} · ${escape(entry.details)}</p>`).join('')}</div></section>`, 'admin');
}
function adminRevisions(session, page, revisions, storage) {
  return layout('Inspect revisions', session, `<section class="panel"><h1>${escape(page.title)}</h1>${revisions.map(r => `<details><summary>Revision ${r.number} · ${escape(r.title)} · ${r.bytes} bytes</summary><pre class="source-preview">${escape(r.source ?? storage.content(r).toString('utf8'))}</pre></details>`).join('')}<a href="/admin">Back to administration</a></section>`, 'admin');
}
module.exports = { escape, layout, welcome, library, upload, uploaded, tokenSettings, revisionHistory, mfaSettings, mfaChallenge, adminConsole, adminRevisions, signup, emailRequest, accountNotice, accountLink, legacyMigration, accountSettings };
