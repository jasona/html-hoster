# Security and operator controls

## Hosting boundaries

Set `CONTENT_ORIGIN` to the **existing public share hostname**, and `APP_ORIGIN` to a dedicated management hostname. They must have different hostnames; changing only the port is insufficient because cookies are not port-scoped. For example:

```sh
APP_ORIGIN=https://app.sitepaste.example
CONTENT_ORIGIN=https://sitepaste.example
```

Route both hosts to the app's HTTP service behind TLS. Hosted HTML is served only from CONTENT_ORIGIN. Management, API, account and admin routes reject the public hostname and any unrecognized hostname. The public root redirects to the management origin. Host-only HttpOnly SameSite cookies are set only by management routes. HTTPS APP_ORIGIN enables Secure cookies. The app validates request origins and session-bound CSRF tokens, and does not enable CORS for uploaded HTML.

In isolated mode, hosted HTML can use its own origin normally; it is not subjected to the interim opaque-origin sandbox. Legacy deployments without CONTENT_ORIGIN retain the sandbox, and administration remains disabled. Browser testing used separate `app.localhost` and `pages.localhost` hostnames with an authenticated administrator and uploaded scripts attempting credentialed GET/POST requests to management: responses were unreadable, mutations failed, and the audit trail recorded no policy change.

## Administrator bootstrap and MFA

Generate a 32-byte encryption key and configure `MFA_KEY` as canonical base64. Store it in deployment secrets and retain it securely for restores. Never commit the key, log it, or store it inside the data volume. Without the key, MFA and administration remain unavailable. Changing/loss of the key makes existing encrypted authenticator seeds unusable; key rotation and recovery require an explicit operator procedure.

Create an ordinary account, then run in the deployment environment:

```sh
DATA_DIR=/app/data node scripts/operator.js admin <existing-owner>
```

The operator command grants the role and revokes existing sessions. The initial role alone does not grant admin access: sign in, open **Security**, verify the current password, configure an authenticator with the displayed setup key or `otpauth://` URI (SHA-1 TOTP, 6 digits, 30-second period), confirm a code, and save the generated single-use recovery codes. Only a verified MFA session on the isolated management hostname can access `/admin`. There is no API-token path to administrative authority.

TOTP secrets use AES-256-GCM encryption bound to the permanent user ID. Enrollment expires after ten minutes, successful enrollment revokes older sessions, and code reuse is rejected using a persisted counter. MFA challenges are rate limited. Password-authenticated pending MFA sessions expire after ten minutes; ordinary completed sessions last seven days. Setup or verification rotates the session token. Lost-authenticator recovery uses the audited operator `reset-mfa` command and removes admin authority before re-enrollment; see accounts.md.

## Admin operations

The console summarizes users, pages, retained revision storage, recent internal errors and backup status. Search finds users by namespace or email and pages by title, slug or owner. Administrators can suspend/resume accounts, set byte quotas, revoke sessions/tokens, unpublish/restore pages, inspect escaped revision source, and change registration policy. Every administrative mutation records actor ID, action, target, details and timestamp. Bootstrap uses `operator:<OS username>` as actor. Revision inspection is audited too.

Suspension revokes sessions and tokens. Resume does not reactivate old credentials. An administrator cannot suspend their own account. Storage quotas include retained, distinct revision content; title/folder metadata changes do not consume additional storage. Unpublishing keeps content/history and permanently reserves the URL. Restoring publication reuses its original page ID and URL. The invite-only policy requires a single-use, expiring invitation for the exact registration email. Administrators issue invites from the console; new accounts must still verify email.

## Offline backups and restores

Stop the service before running a backup. Online snapshots are not supported in this release. Store backups **outside** DATA_DIR, with access limited to trusted operators; they contain password hashes, account metadata, sessions and retained HTML. MFA_KEY is backed up separately.

```sh
DATA_DIR=/app/data node scripts/operator.js backup /backups --service-stopped
node scripts/operator.js verify-backup /backups/<snapshot-id>
node scripts/operator.js restore /backups/<snapshot-id> /new-data-volume
```

Backup checkpoints the stopped SQLite database, copies the complete data directory, writes a SHA-256 file manifest, checks database integrity, and validates current/historical content on a temporary inspection copy. It records verified backup status and an audit event in the live database. Verification rejects missing, additional or modified files. Restore only accepts a nonexistent destination, verifies first, copies into a new volume and checks it before returning. It revokes restored sessions, API tokens and account links and advances the MFA counter past the restore-time window; users sign in again, issue new harness tokens and wait for a fresh authenticator code (up to a minute). The restore actor and credential invalidation are audited. Never restore directly over the active volume.

`test/backups.test.js` rehearses a backup, subsequent live edits, restoration to a separate directory, credential login, folder/history/URL checks, and checksum tampering. A separate rehearsal restores a pre-migration legacy snapshot with its original index, password and shared HTML after the migrated copy has changed. Rehearse the same process on a copied deployment volume before release, as described in the migration runbook.

## Outstanding production configuration

Provide the hosting/management hostnames and TLS routing, MFA_KEY, email delivery settings for the account release, protected backup storage and a retention policy. No DNS changes, production migration, live email or deployment have been performed. Docker image/runtime verification passed in an isolated temporary rootless daemon without changing the system Docker service or permissions. The compose template mounts a dedicated writable backup volume at `/backups`; its root filesystem remains read-only.

### Existing public-host aliases

Set `CONTENT_ORIGIN_ALIASES` to comma-separated additional public origins already used in shared links. For example, `CONTENT_ORIGIN=https://sitepaste.example`, `CONTENT_ORIGIN_ALIASES=https://legacy.sitepaste.example`, and a separate `APP_ORIGIN=https://app.sitepaste.example`. Retain proxy routing for all public hostnames. Aliases serve the original owner/slug paths, set no management cookies, reject management/API routes, and cannot use the management hostname. New share links use the canonical CONTENT_ORIGIN.
