const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../lib/storage');
const { passwordAuth } = require('../lib/auth');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitepaste-storage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function legacy(dir, owner = 'jason') {
  const root = path.join(dir, 'users', owner); fs.mkdirSync(root, { recursive: true });
  const auth = await passwordAuth('password123');
  fs.writeFileSync(path.join(root, 'auth.json'), JSON.stringify(auth));
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ user: owner, pages: [{ slug: 'amber-apple-arc', originalName: 'Old title.html', bytes: 999, createdAt: '2025-01-01T00:00:00.000Z' }] }));
  fs.writeFileSync(path.join(root, 'amber-apple-arc.html'), '<html>original</html>');
  return root;
}
const upload = text => ({ filename: 'demo.html', content: Buffer.from(`<html>${text}</html>`) });

test('dry run is read-only; migration preserves content, namespaces, credentials and permanent IDs', async t => {
  const dir = fixture(t); const root = await legacy(dir);
  fs.writeFileSync(path.join(root, 'orphan-page.html'), '<html>orphan</html>');
  const before = fs.readFileSync(path.join(root, 'index.json'));
  const dry = new Storage(dir, { dryRun: true });
  assert.equal(dry.migration.users, 1); assert.equal(dry.migration.pages, 2); dry.close();
  assert.equal(fs.existsSync(path.join(dir, 'sitepaste.sqlite')), false);
  const store = new Storage(dir);
  const owner = store.user('jason'); const page = store.hosted('jason', 'amber-apple-arc');
  assert.equal(page.title, 'Old title.html'); assert.equal(page.bytes, Buffer.byteLength('<html>original</html>'));
  assert.equal(store.content(page).toString(), '<html>original</html>');
  assert.ok(owner.auth.includes('scrypt')); store.close();
  const reopened = new Storage(dir); t.after(() => reopened.close());
  assert.equal(reopened.migration.alreadyImported, true);
  assert.equal(reopened.user('jason').id, owner.id); assert.equal(reopened.hosted('jason', page.slug).id, page.id);
  assert.deepEqual(fs.readFileSync(path.join(root, 'index.json')), before);
});

test('invalid migration rolls back all owners and succeeds after repair', async t => {
  const dir = fixture(t); const root = await legacy(dir, 'alice'); await legacy(dir, 'bob');
  fs.unlinkSync(path.join(root, 'amber-apple-arc.html'));
  assert.throws(() => new Storage(dir), /ENOENT/);
  fs.writeFileSync(path.join(root, 'amber-apple-arc.html'), '<html>repaired</html>');
  const store = new Storage(dir); t.after(() => store.close());
  assert.equal(store.migration.users, 2); assert.equal(store.pages(store.user('bob').id).length, 1);
});

test('nested folder rename, move and delete preserve links; ownership and cycles are rejected', t => {
  const store = new Storage(fixture(t)); t.after(() => store.close());
  const alice = store.createUser('alice', {}).id, bob = store.createUser('bob', {}).id;
  const a = store.createFolder(alice, 'Reports', null), b = store.createFolder(alice, '2026', a), c = store.createFolder(alice, 'Archive', null);
  const page = store.createPage(alice, upload('unchanged'), b, 'Quarterly report', () => 'amber-apple-arc');
  store.editFolder(alice, a, 'Renamed', c);
  assert.equal(store.hosted('alice', page.slug).id, page.id);
  assert.throws(() => store.editFolder(alice, c, 'Archive', b), /descendants/);
  assert.throws(() => store.createFolder(alice, 'Reports', store.createFolder(bob, 'Private')), /not found/);
  assert.throws(() => store.title(bob, page.id, 'stolen'), /not found/);
  assert.throws(() => store.deleteFolder(bob, a), /not found/);
  store.deleteFolder(alice, c);
  assert.equal(store.page(alice, page.id).folder_id, null); assert.equal(store.folders(alice).length, 0);
  assert.equal(store.content(store.hosted('alice', page.slug)).toString(), '<html>unchanged</html>');
});

test('bulk move validates every page before changing any metadata', t => {
  const store = new Storage(fixture(t)); t.after(() => store.close());
  const alice = store.createUser('alice', {}).id, bob = store.createUser('bob', {}).id;
  const folder = store.createFolder(alice, 'Destination');
  const a = store.createPage(alice, upload('a'), null, '', () => 'amber-apple-arc');
  const b = store.createPage(bob, upload('b'), null, '', () => 'amber-apple-arc');
  assert.throws(() => store.movePages(alice, [a.id, b.id], folder, { [a.id]: a.revision, [b.id]: b.revision }), /not found/);
  assert.equal(store.page(alice, a.id).folder_id, null);
});

test('forced collisions never overwrite content; replacement uses a fresh filename and retains the title', t => {
  const store = new Storage(fixture(t)); t.after(() => store.close());
  const owner = store.createUser('alice', {}).id;
  const a = store.createPage(owner, upload('first'), null, 'Keep this title', () => 'amber-apple-arc');
  const b = store.createPage(owner, upload('second'), null, '', () => 'amber-apple-arc');
  assert.notEqual(a.slug, b.slug); assert.notEqual(a.content_path, b.content_path);
  assert.equal(store.content(a).toString(), '<html>first</html>');
  assert.equal(store.content(b).toString(), '<html>second</html>');
  store.replacePage(owner, a.id, upload('replacement'), a.revision);
  const replaced = store.page(owner, a.id);
  assert.equal(replaced.slug, a.slug); assert.equal(replaced.title, a.title);
  assert.notEqual(replaced.content_path, a.content_path);
  assert.equal(store.content(a).toString(), '<html>first</html>');
  assert.equal(store.content(replaced).toString(), '<html>replacement</html>');
});

test('deleted links stay reserved even if a page row is purged', t => {
  const store = new Storage(fixture(t)); t.after(() => store.close());
  const owner = store.createUser('alice', {}).id;
  const first = store.createPage(owner, upload('first'), null, '', () => 'amber-apple-arc');
  store.deletePage(owner, first.id);
  assert.equal(store.hosted('alice', first.slug), undefined); assert.equal(store.pages(owner).length, 0);
  store.db.prepare('DELETE FROM revisions WHERE page_id = ?').run(first.id);
  store.db.prepare('DELETE FROM pages WHERE id = ?').run(first.id);
  const second = store.createPage(owner, upload('second'), null, '', () => first.slug);
  assert.notEqual(second.slug, first.slug); assert.equal(store.content(first).toString(), '<html>first</html>');
});

test('bounded retry exhaustion leaves every existing file and metadata row untouched', t => {
  const dir = fixture(t); const store = new Storage(dir); t.after(() => store.close());
  const owner = store.createUser('alice', {}).id;
  const original = store.createPage(owner, upload('original'), null, '', () => 'amber-apple-arc');
  store.db.prepare('INSERT INTO url_reservations VALUES (?, ?)').run(owner, 'amber-apple-arc-fixed');
  const before = JSON.stringify(store.pages(owner)); let attempts = 0;
  assert.throws(() => store.createPage(owner, upload('failed'), null, '', () => { attempts++; return original.slug; }, () => 'fixed'), error => error.statusCode === 503);
  assert.equal(attempts, 40); assert.equal(JSON.stringify(store.pages(owner)), before);
  assert.equal(store.content(original).toString(), '<html>original</html>');
  assert.equal(fs.readdirSync(path.join(dir, 'pages')).length, 1);
});

test('content write failure rolls back its URL reservation and metadata', t => {
  const store = new Storage(fixture(t)); t.after(() => store.close());
  const owner = store.createUser('alice', {}).id; const write = store.writeContent.bind(store);
  store.writeContent = () => { throw new Error('disk unavailable'); };
  assert.throws(() => store.createPage(owner, upload('failed'), null, '', () => 'amber-apple-arc'), /disk unavailable/);
  assert.equal(store.pages(owner).length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM url_reservations').get().count, 0);
  store.writeContent = write;
  assert.equal(store.createPage(owner, upload('retry'), null, '', () => 'amber-apple-arc').slug, 'amber-apple-arc');
});

test('dry run audits existing SQLite data and validates newly written HTML without altering the database', t => {
  const dir = fixture(t); const store = new Storage(dir);
  const owner = store.createUser('alice', {}).id;
  const page = store.createPage(owner, upload('new content'), null, '', () => 'amber-apple-arc');
  store.close();
  const dbPath = path.join(dir, 'sitepaste.sqlite'), before = fs.readFileSync(dbPath);
  const dry = new Storage(dir, { dryRun: true });
  assert.equal(dry.migration.alreadyImported, true); assert.equal(dry.page(owner, page.id).id, page.id); dry.close();
  assert.deepEqual(fs.readFileSync(dbPath), before);
  fs.unlinkSync(path.join(dir, page.content_path));
  assert.throws(() => new Storage(dir, { dryRun: true }), /ENOENT/);
  assert.deepEqual(fs.readFileSync(dbPath), before);
});

test('schema v1 upgrades atomically without changing IDs, files or URL namespaces', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fixture(t); await legacy(dir);
  const store = new Storage(dir), page = store.hosted('jason', 'amber-apple-arc'), owner = store.user('jason'); store.close();
  const old = new DatabaseSync(path.join(dir, 'sitepaste.sqlite'));
  old.exec("DROP TABLE mfa_recovery_codes; DROP TABLE account_links; DROP TABLE invites; DROP TABLE pending_purge; DROP INDEX user_email; ALTER TABLE users DROP COLUMN email; ALTER TABLE users DROP COLUMN verified_at; ALTER TABLE users DROP COLUMN display_name; ALTER TABLE users DROP COLUMN deleted_at; ALTER TABLE users DROP COLUMN auth_version; ALTER TABLE sessions DROP COLUMN auth_version; ALTER TABLE sessions DROP COLUMN created_at; ALTER TABLE sessions DROP COLUMN last_seen_at; DROP TABLE settings; DROP TABLE audit; DROP TABLE recent_errors; DROP TABLE rate_limits; DROP TABLE backups; ALTER TABLE users DROP COLUMN role; ALTER TABLE users DROP COLUMN suspended_at; ALTER TABLE users DROP COLUMN quota_bytes; ALTER TABLE users DROP COLUMN mfa_secret; ALTER TABLE users DROP COLUMN mfa_counter; ALTER TABLE sessions DROP COLUMN mfa_verified; ALTER TABLE sessions DROP COLUMN mfa_pending; ALTER TABLE sessions DROP COLUMN mfa_pending_expires; ALTER TABLE pages DROP COLUMN published; DROP TABLE revisions; DROP TABLE api_tokens; DROP TABLE idempotency; DROP TABLE url_reservations; ALTER TABLE pages DROP COLUMN revision; ALTER TABLE pages DROP COLUMN deleted_at; DELETE FROM migrations WHERE version IN (2, 3, 4, 5, 6);"); old.close();
  const dry = new Storage(dir, { dryRun: true }); assert.equal(dry.hosted('jason', page.slug).id, page.id); dry.close();
  const reopened = new Storage(dir); t.after(() => reopened.close());
  assert.equal(reopened.user('jason').id, owner.id);
  assert.equal(reopened.hosted('jason', page.slug).id, page.id);
  assert.equal(reopened.db.prepare('SELECT COUNT(*) AS count FROM url_reservations').get().count, 1);
  assert.equal(reopened.content(page).toString(), '<html>original</html>');
});

test('independent processes sharing SQLite allocate colliding URLs without losing any content or metadata', async t => {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util'); const exec = promisify(execFile);
  const dir = fixture(t), store = new Storage(dir), owner = store.createUser('alice', {}).id;
  t.after(() => store.close());
  const code = `const {Storage}=require('./lib/storage'); const s=new Storage(process.argv[1]);
    for(let n=0;n<4;n++) s.createPage(process.argv[2],{filename:'worker.html',content:Buffer.from('<html>'+process.argv[3]+':'+n+'</html>')},null,'worker',()=> 'amber-apple-arc'); s.close();`;
  await Promise.all(Array.from({ length: 4 }, (_, worker) => exec(process.execPath, ['-e', code, dir, owner, String(worker)], { cwd: path.resolve(__dirname, '..') })));
  const pages = store.pages(owner); assert.equal(pages.length, 16);
  assert.equal(new Set(pages.map(p => p.slug)).size, 16);
  assert.equal(new Set(pages.map(p => store.content(p).toString())).size, 16);
});

test('deleting a nested folder appends move revisions and rejects edits from the former revision', t => {
  const store=new Storage(fixture(t));t.after(()=>store.close());
  const owner=store.createUser('alice',{}).id, parent=store.createFolder(owner,'Parent'), child=store.createFolder(owner,'Child',parent);
  const page=store.createPage(owner,upload('keep source'),child,'Report',()=> 'amber-apple-arc');
  store.deleteFolder(owner,parent);
  const moved=store.page(owner,page.id);assert.equal(moved.folder_id,null);assert.equal(moved.revision,2);
  assert.equal(store.revisions(owner,page.id).length,2);
  assert.throws(()=>store.updatePage(owner,page.id,{title:'Stale edit'},1),error=>error.statusCode===409);
  assert.equal(store.content(moved).toString(),'<html>keep source</html>');
});

test('suspended or deleted owners cannot mutate folders or bulk page metadata', t => {
  const store=new Storage(fixture(t));t.after(()=>store.close());
  const owner=store.createUser('alice',{}).id, folder=store.createFolder(owner,'Private');
  const page=store.createPage(owner,upload('source'),folder,'Report',()=> 'amber-apple-arc');
  store.db.prepare('UPDATE users SET suspended_at = ? WHERE id = ?').run(new Date().toISOString(),owner);
  for(const operation of [()=>store.createFolder(owner,'New'),()=>store.editFolder(owner,folder,'Changed',null),()=>store.deleteFolder(owner,folder),()=>store.movePages(owner,[page.id],null,{[page.id]:1})]) assert.throws(operation,error=>error.statusCode===403);
  assert.equal(store.page(owner,page.id).folder_id,folder);assert.equal(store.folders(owner)[0].name,'Private');
});

test('a directory durability failure removes failed new content and preserves the existing page', t => {
  const dir=fixture(t), store=new Storage(dir);t.after(()=>store.close());
  const owner=store.createUser('alice',{}).id, original=store.createPage(owner,upload('original'),null,'Report',()=> 'amber-apple-arc');
  const sync=fs.fsyncSync;
  fs.fsyncSync=descriptor=>{if(fs.fstatSync(descriptor).isDirectory())throw Object.assign(new Error('Directory sync failed'),{code:'EIO'});return sync(descriptor);};
  try { assert.throws(()=>store.replacePage(owner,original.id,upload('failed'),1),/Directory sync failed/); }
  finally { fs.fsyncSync=sync; }
  assert.equal(store.page(owner,original.id).revision,1);assert.equal(store.content(original).toString(),'<html>original</html>');
  assert.equal(fs.readdirSync(path.join(dir,'pages',original.id)).length,1);
  assert.equal(store.revisions(owner,original.id).length,1);
});
