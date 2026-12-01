# SQLite migration and rollback

## Before deployment

1. Stop the old service so no upload or replacement can race with the backup or import.
2. Snapshot the entire persistent `DATA_DIR` and record the old image or commit. Keep this snapshot separate from the live volume. A backup of only `index.json` is insufficient.
3. With Node.js 24+, run against the source directory:

   ```sh
   DATA_DIR=/path/to/data npm run migrate:dry-run
   ```

   The dry run uses an in-memory database, validates every index and referenced HTML file, and reports user/page counts plus owners without credentials. It creates no files in the source directory. When SQLite exists, it copies its schema and rows into memory using a read-only source connection, applies pending schema upgrades there, and validates active and historical content. Without SQLite it validates legacy sources.
4. Resolve malformed indexes, missing HTML, duplicate/unsafe slugs or non-regular files before continuing. Passwordless accounts require an operator-assisted recovery process; do not assign a password based solely on knowing the owner key.
5. Test a **copy** of the volume first, then run `DATA_DIR=/path/to/data npm run migrate` against the stopped live volume, or let the new service perform the same migration on startup. Keep the existing public HTTPS origin as `CONTENT_ORIGIN`, add other existing public hostnames in `CONTENT_ORIGIN_ALIASES`, and set `APP_ORIGIN` to a separate management hostname.
6. Verify a returning user's password, known public URLs and HTML contents, page counts, and an upload. Legacy cookies are deliberately invalidated. Check folder moves and logout before reopening traffic.

## Migration behavior

The database is `DATA_DIR/sitepaste.sqlite`, with SQLite WAL sidecars while running. Migration version 1 is recorded only after all owners and pages are imported successfully. Restarts retain the assigned user/page IDs and do not re-import old indexes. A failed validation leaves no partially imported owners or pages, though a real migration may create an empty database/schema. After repairing the source, rerun the migration.

Existing `users/<owner>/index.json`, `auth.json` and HTML files remain untouched. New uploads and replacements write exclusive files beneath `pages/<page-id>/<random-id>.html`; SQLite points to the active file. Replacement keeps the page ID, URL and title. Every current page begins at revision 1; subsequent edits and moves append history. `/revisions?page=<id>` exposes saved versions and restoration. Do not remove those files manually.

Do not run old and new versions against the same volume at the same time. After migration, SQLite is the source of truth; legacy indexes are not updated. Running old code would serve stale metadata and content.

## Backups after migration

For this release, stop the service and snapshot the **entire** volume, including the database, any WAL sidecars, legacy files and `pages/`. Restore revokes saved sessions, API tokens and account links; users must sign in and reissue harness tokens, with a fresh MFA code after the restore-time window. Restore to a separate volume and launch the same application version to verify passwords, metadata and known page contents before replacing production. Online backups and scheduled restore exercises are part of the admin release.

## Rollback

1. Stop the new service and snapshot its full current volume so post-upgrade uploads and changes can be recovered later.
2. Restore the complete pre-upgrade snapshot onto a separate volume.
3. Start the recorded old image or commit against that restored volume and verify known links and password login.
4. Reopen traffic only after validation. This rolls back to the snapshot time: new uploads, replacements, titles and folders are not present in the old version. Keep the newer snapshot for a later forward recovery; never simply point the old server at the migrated live volume.

## Regression evidence

`npm test` builds isolated legacy fixtures and checks dry-run immutability, stable IDs after restart, preserved content/authentication, repair after a failed import, folder ownership/cycle checks, atomic bulk moves, revoked/expired sessions, CSRF/origin rejection, stable URLs through title/move/replace operations, and concurrent forced-collision uploads. These tests do not migrate a production volume; the copied-volume rehearsal above is still required for deployment.
