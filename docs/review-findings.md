# Code Review Findings (Prioritized)

Review of the local working-tree changes against upstream `c54dd05`.

## P0 — Fix before deploying (crash, lockout, or broken production behavior)

- [x] **1. Error handler crashes Node on DB errors** — [server.js](../server.js#L358-L375)
  `INSERT INTO recent_errors` inside `.catch(...)` had no `try/catch`; a DB lock/close/disk error triggers an unhandled rejection and leaves requests hanging.
- [x] **2. No graceful shutdown (`SIGTERM`/`SIGINT`) + `npm` as PID 1** — [server.js](../server.js#L379-L395), [Dockerfile](../Dockerfile#L19)
  SQLite WAL is never cleanly closed on container stop/redeploy because `server.close()` is never invoked and `CMD ["npm", "start"]` can swallow signals.
- [x] **3. Per-IP rate limiting locks out all users behind Coolify/Traefik/Cloudflare** — [server.js](../server.js#L53-L64), [server.js](../server.js#L134-L145), [lib/accounts.js](../lib/accounts.js#L24-L27)
  `req.socket.remoteAddress` is the reverse proxy's IP, so 30 auth attempts site-wide in 15 min locks out everyone. Also `.trim()` was missing on the per-account bucket key, and `/account/export`, `/account/mfa/start`, and `/api/v1/*` had no rate limits.
- [x] **4. Keep internal audit/inspection notes (`llm-docs/`) out of upstream commits** — [.gitignore](../.gitignore), [docs/](../docs/)
  Moved public/operator docs into `docs/`, sanitized private live deployment hostnames from [security-operations.md](security-operations.md), and added `llm-docs/` to `.gitignore`.

## P1 — High-value bugs to fix before pushing (quick wins, real user-facing defects)

- [x] **5. `Host` header comparison is case-sensitive and rejects explicit default ports** — [server.js](../server.js#L91-L98), [server.js](../server.js#L111-L129)
  `Host: SitePaste.app` or `Host: sitepaste.app:443` no longer fails with `404`/`421`.
- [x] **6. `HEAD` requests return `421` on hosted pages and `405` on app routes** — [server.js](../server.js#L17-L31), [server.js](../server.js#L121-L128), [server.js](../server.js#L307-L315)
  `HEAD` now returns matching headers and `Content-Length` with an empty body without creating guest session rows.
- [x] **7. Empty `Content-Security-Policy:` header sent on isolated hosted pages** — [server.js](../server.js#L26-L28), [server.js](../server.js#L126)
  Omitted the CSP header entirely when `isolated` is true instead of sending an empty string.
- [x] **8. Login confirmation banners (`?verified=1`, `?reset=1`, `?changed=1`, `?deleted=1`) are never rendered** — [server.js](../server.js#L323-L327), [lib/views.js](../lib/views.js#L18-L22)
  Rendered success confirmation banners on `/login` for `verified`, `reset`, `changed`, and `deleted` redirects.
- [x] **9. SMTP failure during signup/invite/recovery leaves half-committed DB state** — [lib/accounts.js](../lib/accounts.js#L57-L84), [lib/accounts.js](../lib/accounts.js#L163-L185)
  Compensating rollback cleans up failed unverified signups and restores invites; failed invites are deleted and failed invites/recoveries are not audited.
- [x] **10. Unhandled `UNIQUE` conflict & empty `display_name` on operator recovery reset** — [lib/accounts.js](../lib/accounts.js#L134-L141)
  Returns `409` on email collision and populates `display_name` from `namespace` when empty.
- [x] **11. MCP adapter loses status/error text on non-JSON HTTP errors** — [mcp/server.js](../mcp/server.js#L18-L30)
  Reads response text safely so proxy `502`/`413`/`421` HTML responses surface HTTP status and body instead of crashing `response.json()`.
- [x] **12. Reserved handles list omits new app routes** — [lib/accounts.js](../lib/accounts.js#L7), [lib/accounts.js](../lib/accounts.js#L53)
  Added `tokens`, `revisions`, `folders`, `pages`, `mfa`, `logout`, `forgot`, `resend`, `verify`, `reset`, and `replace` to `RESERVED_HANDLES`.

## P2 — Medium-priority UX, admin, and performance issues

- [x] **13. Synchronous `fs.readFileSync` on every public HTML page hit** — [lib/storage.js](../lib/storage.js#L290-L291), [server.js](../server.js#L126), [server.js](../server.js#L344), [lib/api.js](../lib/api.js#L46)
  Added `storage.contentAsync()` and switched public hosting, `/admin/revisions`, and `/api/v1` page/revision reads to async I/O (retaining `writeContent()`'s `fsyncSync` durability guarantees).
- [x] **14. Admin-unpublished pages look live to their owner** — [lib/views.js](../lib/views.js#L97), [lib/pages.js](../lib/pages.js#L9-L11)
  Added an `Unpublished` badge in the library UI and `published` boolean to API page responses.
- [x] **15. "Recently updated" view (`/?view=recent`) is identical to "All pages"** — [lib/views.js](../lib/views.js#L84-L104)
  Filtered `/?view=recent` to pages updated within the last 7 days with matching count copy.
- [x] **16. Admin console UX bugs** — [lib/views.js](../lib/views.js#L155-L164), [lib/admin.js](../lib/admin.js#L34-L35), [server.js](../server.js#L349-L350)
  Preserved the search query `q` input value, rendered user `display_name` and `email`, hid `Inspect revisions` on deleted-account tombstones, and blocked self-`revoke` and self-zero-byte `quota`.
- [x] **17. Folder parent selector offers invalid descendant folders** — [lib/views.js](../lib/views.js#L47-L60), [lib/views.js](../lib/views.js#L116)
  Added `descendantIds()` to exclude both the current folder and all transitive descendants from the parent selector.
- [x] **18. MFA enrollment has no `otpauth://` URI or QR code** — [lib/views.js](../lib/views.js#L148-L152)
  Added a standard `otpauth://totp/` URI with a copyable share box and link alongside the Base32 setup key.
- [x] **19. Minor UI/routing rough edges** — [server.js](../server.js#L277-L300), [server.js](../server.js#L335), [public/upload.js](../public/upload.js#L23-L46), [lib/views.js](../lib/views.js#L9-L12)
  Folder-aware redirects after `/replace` and `/pages/title`; `GET /account/migrate` redirects to `/` when already verified; `Copy URL` resets after 2s and replace button falls back to `"Choose replacement"`; timestamps render deterministic `<time datetime="...">... UTC</time>` tags.

## P3 — Nice-to-have / Follow-up features & code cleanups

- [x] **20. No user-facing page deletion** — [lib/storage.js](../lib/storage.js#L427-L435), [lib/pages.js](../lib/pages.js#L34), [server.js](../server.js#L312-L315), [lib/views.js](../lib/views.js#L101)
  Exposed `expectedRevision`-guarded page deletion in the library UI, `POST /pages/delete`, `DELETE /api/v1/pages/:id`, and `delete_page` MCP tool while keeping `url_reservations` intact.
- [x] **21. API / MCP feature gaps** — [lib/api.js](../lib/api.js#L26-L125), [mcp/server.js](../mcp/server.js#L33-L55)
  Added `PATCH`/`DELETE /api/v1/folders/:id` (`update_folder`, `delete_folder`), `folderId=unfiled` + `limit`/`offset`/`total` pagination on `GET /api/v1/pages`, `get_revision` MCP tool (13 tools total), and tightened the page route regex so trailing segments return `404`.
- [x] **22. MFA recovery codes** — [lib/storage.js](../lib/storage.js#L150-L157), [lib/mfa.js](../lib/mfa.js#L32-L130), [lib/views.js](../lib/views.js#L146-L162), [server.js](../server.js#L257-L270)
  Added schema v6 `mfa_recovery_codes`, 8 single-use hashed recovery codes generated on enrollment and regenerable with password + TOTP code, recovery code acceptance in `/mfa/verify`, and cleanup on disable/deletion/operator reset.
- [ ] **23. Unbounded `idempotency` table & non-streaming backup hashing** — [lib/storage.js](../lib/storage.js#L359), [lib/backups.js](../lib/backups.js#L7)
  Idempotency entries are retained forever; backup manifest hashing loads full files via `fs.readFileSync`.
- [x] **24. Small code cleanups** — [server.js](../server.js#L5), [public/styles.css](../public/styles.css#L431), [lib/mail.js](../lib/mail.js#L17-L43)
  Removed unused `passwordAuth` import in `server.js`, merged duplicate `.stack-form` CSS rules in `public/styles.css`, and added `options.user`/`options.password` support plus regular `.json` filtering in `lib/mail.js`.
