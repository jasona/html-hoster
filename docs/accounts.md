# Registration, recovery and retention

## Account identity

Sign-up (`/signup`) is separate from sign-in (`/login`). New accounts choose a unique permanent public handle, a display name and an email. The handle stays reserved for the life of the service, including after deletion, so shared namespaces cannot be taken over. Display names can change independently. Email is normalized to lowercase and becomes the sign-in identity only after verification.

New passwords require 12–1024 characters and use salted scrypt. Legacy password hashes and namespaces remain intact; existing owners can sign in with the old owner key, then confirm their current password to attach and verify an email before resuming management. Migration retains the permanent user ID, page IDs, folders and URLs. Legacy weak passwords are accepted for migration and can be upgraded through account settings. Modern accounts sign in by verified email, not their public handle.

## Email delivery

Development defaults to `MAIL_MODE=file`, a local sink that writes protected JSON messages under `DATA_DIR/mail`. Inspect those files locally to follow verification/reset/invite links. The sink is never served through HTTP. It must not be used as a production transport.

Production requires `MAIL_MODE=smtp`, `SMTP_HOST`, `MAIL_FROM` and the canonical application/hosting origins plus MFA_KEY. Configure `SMTP_PORT` (587 by default, 465 for immediate TLS), and optional SMTP_USER/SMTP_PASSWORD. Remote SMTP requires TLS and certificate validation. Only loopback/internal `mailpit` is allowed to omit TLS for local testing. Set the sender address authorized by your provider. If verification email delivery fails during signup, the unverified registration is rolled back and any consumed invite is restored so the user can retry cleanly; for existing unverified accounts, `/resend` retries safely. No live mail has been sent during implementation.

`test/mail.test.js` exercises the real Nodemailer SMTP transport against a loopback-only fixture sink. `test/accounts.test.js` uses the isolated file sink and follows actual mailed links through HTTP or the same account operations.

## Links and recovery

Verification/legacy-email-attachment links expire after 60 minutes. Password-reset and operator-assisted recovery links expire after 30 minutes. All use 32 random bytes; the database stores only SHA-256 hashes. Opening the link displays a confirmation form but does not consume it, preventing ordinary mail scanners from completing the action. Completion requires POST and a session-bound CSRF token. Successful use consumes the link; resending invalidates earlier links of that type. Expired, consumed, suspended-account or revoked-credential links fail.

Password-recovery requests return the same message for eligible and unknown email addresses. Only verified active accounts receive ordinary recovery mail. Password reset/change increments the credential version and revokes sessions, personal API tokens and other outstanding account links. It preserves MFA enrollment, so email access alone cannot bypass an administrator's authenticator. Concurrent password changes cannot silently replace one another.

Authentication, sign-up and recovery use persistent per-address and per-identity rate limits. By default limits use the direct socket peer (`TRUST_PROXY=0`), ignoring untrusted forwarded headers. Behind a reverse proxy, set `TRUST_PROXY` to the number of trusted proxy hops (1–10) so the right-most untrusted `X-Forwarded-For` client address is used instead of a shared proxy IP. MFA verification/enrollment and sensitive account actions are limited too.

## Invites

An MFA-authenticated administrator chooses registration policy (`closed`, `invite-only`, `open`) and sends an invite to one email. Invitations expire in 1–30 days (default 7), are single-use and stored only as hashes. Invite-only sign-up checks email, expiry and unused status in the same transaction as account creation. A uniqueness conflict rolls back invitation consumption. The invitation does not replace email verification. Closed registration blocks even invited sign-up; existing owners can still sign in and migrate.

## Account controls

`/account` edits the display name, changes the password, lists active sessions, revokes a selected session and downloads a JSON export. Session revocation is owner-scoped; revoking the current session signs it out. Export requires the current password and any enrolled MFA session; it includes account details, private folders, permanent page URLs and all retained HTML history. It excludes password hashes, MFA seeds and credential secrets.

`/account/mfa` enables an authenticator after password confirmation and issues eight single-use recovery codes (shown once; regenerable with your password and a fresh authenticator code). Each recovery code can satisfy `/mfa/verify` once if your authenticator is unavailable. Ordinary users may disable MFA with their password and a fresh unused code, which revokes sessions, API tokens, recovery codes and outstanding account links. Administrators cannot disable MFA. Lost-factor recovery without a recovery code is an explicit operator action; it removes administrative authority, clears recovery codes, increments the credential version and revokes access before allowing re-enrollment.

## Operator-assisted recovery

Accounts without credentials cannot be claimed through sign-up/sign-in or ordinary email recovery. After independent ownership verification, record a reason and send a single-use recovery link:

```sh
DATA_DIR=/app/data APP_ORIGIN=https://app.sitepaste.example \
  node scripts/operator.js recover <legacy-owner> <verified-recovery-email> "Evidence from original deployment ownership records"
```

The recipient proves control of the recovery mailbox and chooses a password; the existing owner ID, namespace and page URLs remain. The operator action is audited. For a lost authenticator:

```sh
node scripts/operator.js reset-mfa <owner> "Identity verified using operator-held records"
```

This also removes the admin role; bootstrap it again only after verified-email sign-in and MFA re-enrollment. To allow an administrator's account deletion, explicitly demote first:

```sh
node scripts/operator.js demote <owner> "Administrator requested account closure"
```

These commands require trusted access to the data volume; they are not HTTP endpoints.

## Deletion and retention

Deletion requires the current password, an already completed MFA session when enrolled, and typing the permanent handle. Administrator accounts must be demoted by an operator first. It immediately disables public pages and access, removes email/display name/password/MFA data, sessions, API tokens, links, folders, creation-idempotency results and revision metadata, and purges retained HTML and legacy auth/index files. Local development mailbox messages for the deleted email are removed. Audit details involving the owner are scrubbed; event identifiers, actions and timestamps remain for security review.

Permanent tombstones retain owner ID/handle and page ID/slug reservations so neither namespace nor old URL can be reused. Deleted pages cannot be restored by admin publication controls because their source history is gone. Security audit identifiers and URL reservations are retained indefinitely. The app does not promise erasure from third-party caches or copies already shared publicly.

Offline backups are immutable snapshots and may contain pre-deletion data. **Operator retention policy: keep backups for at most 30 days, then remove them from all backup destinations.** No scheduler has been installed; the operator must enforce that policy and account for external replicated backups. Restore revokes saved sessions, API tokens and account links automatically and requires a fresh authenticator code; it cannot revive those saved access credentials. Restoring an older snapshot can still restore pre-deletion accounts/content, so reconcile post-snapshot deletion audit records before reopening traffic. Keep a protected deletion ledger or newer snapshot for that reconciliation.

If file removal fails, deletion still revokes access and leaves tombstones; pending paths remain in the purge queue. Fix volume permissions/storage errors and run `node scripts/operator.js purge`, then verify the queue is empty before reporting physical cleanup complete. Do not remove tombstones to reclaim a public namespace.
