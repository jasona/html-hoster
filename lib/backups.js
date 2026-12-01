const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { Storage, fail } = require('./storage');
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function files(root, relative = '') {
  return fs.readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap(entry => {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) return files(root, name);
    if (!entry.isFile()) fail(`Backup sources must contain regular files: ${name}`);
    return [name];
  });
}
function inspect(data) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sitepaste-verify-'));
  try {
    const copy = path.join(scratch, 'sitepaste.sqlite');
    for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(path.join(data, 'sitepaste.sqlite' + suffix))) fs.copyFileSync(path.join(data, 'sitepaste.sqlite' + suffix), copy + suffix);
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') fail('Backup database integrity check failed.');
    } finally { db.close(); }
    const dry = new Storage(data, { dryRun: true, sourceDatabase: copy });
    try { return dry.migration; } finally { dry.close(); }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}
function verify(snapshot) {
  const root = path.resolve(snapshot), data = path.join(root, 'data');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  if (manifest.format !== 1 || !Array.isArray(manifest.files)) fail('Unsupported backup manifest.');
  const actual = files(data).sort(), recorded = manifest.files.map(file => file.path).sort();
  if (JSON.stringify(actual) !== JSON.stringify(recorded)) fail('Backup file inventory does not match its manifest.');
  for (const file of manifest.files) {
    const target = path.resolve(data, file.path);
    if (!target.startsWith(data + path.sep) || digest(target) !== file.sha256) fail(`Backup checksum failed: ${file.path}`);
  }
  return { manifest, migration: inspect(data) };
}
function backup(dataDir, backupRoot, actor = 'operator', stopped = false) {
  if (!stopped) fail('Stop the service first, then pass --service-stopped. Online backup is not supported.');
  const data = path.resolve(dataDir), targetRoot = path.resolve(backupRoot);
  if (targetRoot === data || targetRoot.startsWith(data + path.sep)) fail('Backup storage must be outside DATA_DIR.');
  const storage = new Storage(data);
  try {
    const checkpoint = storage.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (checkpoint.busy) fail('Database is busy; stop the service before backup.');
  } finally { storage.close(); }
  const id = crypto.randomUUID(), snapshot = path.join(targetRoot, id);
  fs.mkdirSync(snapshot, { recursive: true, mode: 0o700 });
  fs.cpSync(data, path.join(snapshot, 'data'), { recursive: true, errorOnExist: true, force: false });
  const manifest = { format: 1, id, createdAt: new Date().toISOString(), files: files(path.join(snapshot, 'data')).map(name => ({ path: name, sha256: digest(path.join(snapshot, 'data', name)) })) };
  fs.writeFileSync(path.join(snapshot, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
  verify(snapshot);
  const current = new Storage(data);
  try {
    current.transaction(() => {
      current.db.prepare('INSERT INTO backups VALUES (?, ?, ?, ?, ?)').run(id, snapshot, manifest.createdAt, 'verified', JSON.stringify({ files: manifest.files.length }));
      current.audit(actor, 'backup.create', id, { location: snapshot });
    });
  } finally { current.close(); }
  return snapshot;
}
function restore(snapshot, destination, actor = 'operator:restore') {
  const evidence = verify(snapshot);
  const target = path.resolve(destination);
  if (fs.existsSync(target)) fail('Restore destination must not exist. Restore into a new volume or directory.');
  fs.cpSync(path.join(path.resolve(snapshot), 'data'), target, { recursive: true, errorOnExist: true, force: false });
  inspect(target);
  const restored = new Storage(target);
  try { restored.transaction(() => {
    restored.db.prepare('UPDATE users SET auth_version = auth_version + 1, mfa_counter = CASE WHEN mfa_secret IS NOT NULL THEN MAX(mfa_counter, ?) ELSE mfa_counter END').run(Math.floor(Date.now()/30000)+1);
    restored.db.exec('DELETE FROM sessions');
    restored.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(Date.now());
    restored.db.prepare('UPDATE account_links SET consumed_at = ? WHERE consumed_at IS NULL').run(Date.now());
    restored.audit(actor, 'backup.restore', evidence.manifest.id, { credentialsRevoked:true });
  }); } finally { restored.close(); }
  return target;
}
module.exports = { backup, verify, restore };
