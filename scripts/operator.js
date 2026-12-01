const path = require('node:path');
const os = require('node:os');
const { Storage, fail } = require('../lib/storage');
const { Admin } = require('../lib/admin');
const { MFA } = require('../lib/mfa');
const { Accounts } = require('../lib/accounts');
const { Mailer } = require('../lib/mail');
const { backup, verify, restore } = require('../lib/backups');
const [, , command, namespace, destination, reason] = process.argv;
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const actor = `operator:${os.userInfo().username}`;
(async () => {
  let storage;
  try {
    if (command === 'backup' && namespace) console.log(backup(dataDir, namespace, actor, process.argv.includes('--service-stopped')));
    else if (command === 'verify-backup' && namespace) console.log(JSON.stringify(verify(namespace).migration, null, 2));
    else if (command === 'restore' && namespace && destination) console.log(restore(namespace, destination, actor));
    else {
      storage = new Storage(dataDir);
      if (command === 'admin' && namespace) {
        new Admin(storage, false, new MFA(storage, process.env.MFA_KEY)).bootstrap(namespace, actor);
        console.log(`Administrator role granted to ${namespace}. Separate origins, verified email and MFA are still required for access.`);
      } else if (command === 'recover' && namespace && destination && reason) {
        if (!process.env.APP_ORIGIN) fail('APP_ORIGIN is required for recovery links.');
        await new Accounts(storage, new Mailer(dataDir)).operatorRecover(namespace, destination, actor, reason, new URL(process.env.APP_ORIGIN).origin);
        console.log('Recovery email submitted; the recipient must verify the link and choose a password.');
      } else if ((command === 'reset-mfa' || command === 'demote') && namespace && destination) {
        if (destination.length < 10) fail('Supply a reason documenting identity verification (at least ten characters).');
        const user = storage.user(namespace); if (!user || user.deleted_at) fail('Owner not found.');
        storage.transaction(() => {
          if (command === 'reset-mfa') {
            storage.db.prepare("UPDATE users SET mfa_secret = NULL, mfa_counter = -1, role = 'user', auth_version = auth_version + 1 WHERE id = ?").run(user.id);
            storage.db.prepare('DELETE FROM mfa_recovery_codes WHERE owner_id = ?').run(user.id);
          } else storage.db.prepare("UPDATE users SET role = 'user', auth_version = auth_version + 1 WHERE id = ?").run(user.id);
          storage.db.prepare('DELETE FROM sessions WHERE owner_id = ?').run(user.id);
          storage.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL').run(Date.now(),user.id);
          storage.db.prepare('UPDATE account_links SET consumed_at = ? WHERE owner_id = ? AND consumed_at IS NULL').run(Date.now(),user.id);
          storage.audit(actor,`operator.${command}`,user.id,{reason:destination});
        });
        console.log(`${command} complete; account access revoked and administrator role removed.`);
      } else if (command === 'purge') { new Accounts(storage, new Mailer(dataDir)).purge(); console.log('Pending file purges complete.'); }
      else fail('Usage: operator.js admin <owner> | recover <owner> <email> <reason> | reset-mfa <owner> <reason> | demote <owner> <reason> | purge | backup <root> --service-stopped | verify-backup <snapshot> | restore <snapshot> <new-data-dir>');
    }
  } catch (error) { console.error(error.message); process.exitCode=1; }
  finally { storage?.close(); }
})();
