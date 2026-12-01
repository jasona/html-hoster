# Deployment release checklist

Implementation is local and reviewable. This checklist does not authorize production migration, DNS changes, real mail or deployment.

## Required verification

- Run `npm ci`, the complete test suite (`npm test` on Node.js 24+), and `npm audit`.
- Build the Docker image from the committed lockfile, run an isolated production-config smoke test with a local SMTP sink, and verify its health check before rollout.
- Review registration/recovery/security behavior, hostname separation, admin MFA, escaped revision inspection and account export/deletion.
- Rehearse migration on a copy of the deployment volume with `npm run migrate:dry-run`, then a real import. Verify known passwords, share URLs and HTML bytes. Existing owners must verify email before management; old username cookies grant no access.
- Rehearse offline backup verification, restore into a new volume, and rollback to the recorded pre-upgrade snapshot. Include current schema, verified emails and encrypted MFA state; keep MFA_KEY separately.

## Operator configuration

1. Keep the existing share hostname as CONTENT_ORIGIN. Choose a separate management hostname as APP_ORIGIN; HTTPS is required for production routing. Route both hosts to the service and redirect the public root to management. Management routes never run on the public host.
2. Generate and securely store MFA_KEY (32 random bytes as canonical base64). Back it up separately. Configure SMTP_HOST/PORT/USER/PASSWORD and the provider-authorized MAIL_FROM address. Verify delivery using operator-owned test recipients only after explicit approval for real mail.
3. Prepare persistent DATA_DIR, protected external backup storage and the 30-day backup retention procedure. The image runs as UID/GID 1000 (`node`); existing root-owned volumes need an operator-approved ownership/permission migration before startup. Never migrate live data concurrently with the old service.
4. Use `deploy/compose.yml` and `deploy/.env.example` as a production configuration template, or supply the same environment and `/app/data` mount in Coolify. Secrets must remain outside Git. The compose service is read-only except the data/backup volumes and temporary scratch space, drops Linux capabilities and prevents privilege escalation.
5. Stop the old service, save a complete pre-upgrade snapshot and record the old image/commit. Perform the approved migration and smoke checks before reopening traffic.
6. Migrate and verify the first administrator's email; use `operator.js admin <owner>`, enroll MFA and verify that ordinary users and uploaded scripts cannot access the console. Choose closed/invite-only/open registration deliberately.
7. Take and verify the first post-migration offline backup. Confirm the status appears in the console and that restoration works with the separately stored key. Reconcile any deletion records after a restore.

## Release handoff

Provide the test/audit/Docker evidence, migration/restore rehearsal results, remaining operator configuration, and known limitations. Obtain approval for the concrete production rollout only after preparation is complete. See [migration.md](migration.md) and [security-operations.md](security-operations.md) for the runbooks.
