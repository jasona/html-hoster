# SitePaste.app

Publish standalone HTML pages at permanent share URLs, organize them privately, and edit them through the website or an authenticated harness.

## Run locally

Requires Node.js 24+.

```sh
npm ci
npm start
npm test
```

Open `http://localhost:3000`, choose **Create an account**, and register an email, display name, permanent public handle and password. Development mail is written to protected JSON files under `data/mail`; open the verification link from that local sink, verify, then sign in with email. Upload an `.html` file to get a URL such as `/jason/amber-apple-arc.html`.

Existing owners sign in with their original owner key/password, then attach and verify an email. Their namespace, pages and share URLs stay intact. Passwordless legacy owners need audited operator-assisted recovery; knowing the owner key cannot claim an account.

## Library and revisions

Nested folders, breadcrumbs, All/Unfiled/Recently updated views, independent titles, search, sorting and bulk moves organize your library without changing URLs. Uploads default to the open folder. Deleting folders moves their pages to Unfiled. Copy URL copies the full public link.

Every accepted edit appends a revision. Replacement, title edits, moves and restoration require the expected revision so stale forms cannot overwrite newer work. History lets you restore saved HTML/title/filename as a new revision at the original URL. Pages can also be deleted while keeping their share URLs permanently reserved.

## API and MCP

Create scoped, expiring personal API tokens under **API tokens** (`/tokens`). The versioned API and 13-tool stdio MCP adapter support publication, source retrieval, folders, editing, deletion, history and restoration, including idempotent creation retries. See [API/MCP setup](docs/api-mcp.md).

## Accounts and administration

Account settings manage display name, password, active sessions, JSON export and deletion. Authenticator MFA (with single-use recovery codes) is optional for users and required for administrators. Password changes/recovery revoke sessions and API tokens. See [account and retention behavior](docs/accounts.md).

Administration requires different management/hosting hostnames, verified email and a verified MFA session. The operator grants the initial role; the console supports search, suspension, quotas, session/token revocation, publication controls, revision inspection, registration policy/invites, audit records and backup status. See [security and operator commands](docs/security-operations.md).

## Docker / Coolify

The image uses Node.js 24 and runs as UID/GID 1000. Mount persistent storage at `/app/data`. Existing root-owned volumes require an operator-approved permission migration before the upgrade. Prepare environment and TLS routing from [the release checklist](docs/release-checklist.md).

```sh
docker build -t sitepaste .
# Review and configure deploy/.env from deploy/.env.example first.
docker compose --env-file deploy/.env -f deploy/compose.yml up -d
```

Production requires SMTP, MFA_KEY and separate application/hosting origins. Keep the existing share hostname as CONTENT_ORIGIN, and use a new dedicated hostname for APP_ORIGIN. Production public hosts must use HTTPS. Without isolation, development retains an opaque-origin hosted-HTML sandbox and disables administration.

## Environment

- `PORT`: HTTP port, default `3000`.
- `DATA_DIR`: persistent storage, default `./data` locally and `/app/data` in Docker.
- `MAX_UPLOAD_MB`: HTML content limit, default `5`.
- `APP_ORIGIN`: canonical management origin, e.g. `https://app.sitepaste.example`.
- `CONTENT_ORIGIN`: canonical public share origin on a different hostname, e.g. `https://sitepaste.example`.
- `CONTENT_ORIGIN_ALIASES`: comma-separated additional existing share origins. They serve the same original page paths and reject management/API routes.
- `MFA_KEY`: canonical base64 for 32 random bytes, kept in deployment secrets and backed up separately.
- `COOKIE_SECURE`: `true` forces Secure cookies; HTTPS APP_ORIGIN enables this automatically.
- `TRUST_PROXY`: number of trusted reverse-proxy hops (`0` or `false` by default; `1`–`10` reads the right-most untrusted hop from `X-Forwarded-For` for rate limiting).
- `MAIL_MODE`: `file` for local development, `smtp` required for production.
- `MAIL_FROM`, `SMTP_HOST`, `SMTP_PORT` (default `587`), `SMTP_USER`, `SMTP_PASSWORD`: mail delivery configuration. Remote SMTP requires TLS.

Origins reject credentials, paths, query parameters and fragments. Management validates Host and request Origin, uses host-only HttpOnly session cookies and CSRF tokens, and does not trust forwarded headers unless `TRUST_PROXY` is configured.

## Storage, migration and backups

SQLite holds identity, private organization, sessions/tokens, revision metadata and audit records; HTML stays on the volume. New content uses exclusive immutable filenames. Atomic URL reservations and 1,000 curated words per position prevent accidental overwrites. Deleted handles/URLs remain permanently reserved.

First startup validates/imports legacy data and applies versioned schema upgrades. The migration dry run validates upgrades in memory. Missing or malformed legacy sources stop migration rather than silently dropping pages. See [migration/rollback](docs/migration.md), [backup/restore operations](docs/security-operations.md), and [deletion retention](docs/accounts.md).

## Verification and release

Run `npm test` on Node.js 24+ to execute the regression suite, and complete the operator configuration in [the release checklist](docs/release-checklist.md) before an authorized production deployment.
