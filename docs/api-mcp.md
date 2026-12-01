# API and MCP publishing

## Personal API tokens

Sign in and open **API tokens** (`/tokens`). Create a named token with only the scopes needed: `pages:read`, `pages:write`, `folders:read`, `folders:write`. Expiry is 1–365 days, default 30. The secret is displayed once; only its SHA-256 digest is persisted. Revocation takes effect on the next request and is rechecked after request-body reads. Tokens grant the owner's application operations, never administrative authority.

## Versioned API

Send `Authorization: Bearer <token>` to the application's configured origin. Write bodies require `Content-Type: application/json`. API errors are JSON with an `error` field. Authentication failures return 401, insufficient scope 403, missing or foreign records 404, invalid input 400, and stale revisions or incompatible idempotency retries 409.

| Method | Endpoint | Body / response |
| --- | --- | --- |
| GET | `/api/v1/pages?q=...&folderId=...&limit=...&offset=...` | `{pages: [...], total}`; search title, filename or slug (`folderId=unfiled` for unfiled) |
| GET | `/api/v1/pages/:id` | Metadata plus `html` source |
| POST | `/api/v1/pages` | `html`, optional `filename`, `title`, `folderId`, `idempotencyKey` |
| PATCH | `/api/v1/pages/:id` | Required `expectedRevision`; optional `html`, `filename`, `title`, `folderId` |
| DELETE | `/api/v1/pages/:id?expectedRevision=...` | Soft-delete page while retaining permanent URL reservation |
| POST | `/api/v1/pages/:id/move` | `folderId` (UUID or null), `expectedRevision` |
| GET | `/api/v1/pages/:id/revisions` | Current page metadata plus saved revision summaries |
| GET | `/api/v1/pages/:id/revisions/:number` | Saved title, filename, byte count and HTML source |
| POST | `/api/v1/pages/:id/restore` | `revision` to restore, `expectedRevision` of current page |
| GET | `/api/v1/folders` | `{folders: [{id, name, parentId}]}` |
| POST | `/api/v1/folders` | `name`, optional `parentId` |
| PATCH | `/api/v1/folders/:id` | Optional `name`, `parentId` |
| DELETE | `/api/v1/folders/:id` | Delete folder (and subfolders), moving pages to Unfiled |

Page results include `id`, full `url`, `slug`, `title`, `filename`, `folder` (object or null), `revision`, `published`, `bytes`, `createdAt`, and `updatedAt`. Folder metadata is owner-private. Public hosting never exposes the source-management API without a token.

Every accepted edit creates a new revision, including title changes and moves. Fetch the page before editing and submit its current `revision`. The server checks and updates atomically. Restoration creates a new revision instead of erasing history; it restores saved HTML, filename and title while keeping the current folder and permanent URL. The website uses the same operations and includes expected revisions in edit/replace/move forms.

For retry-safe creation, supply an `idempotencyKey` (1–200 printable characters), or an `Idempotency-Key` header. If both are present they must match. Matching retries return the original creation response, even after later edits; different content or metadata under the same key returns 409. Keys are owner-scoped and retained; do not reuse a key for another publication.

## stdio MCP adapter

Install dependencies with `npm ci`. The adapter uses the official Model Context Protocol SDK and accesses the hosted API; it does not need the deployment's data volume or database. Remote deployment URLs require HTTPS; HTTP is accepted only for loopback development.

Example harness configuration (substitute the absolute checkout path and secret through your harness's environment mechanism):

```json
{
  "mcpServers": {
    "sitepaste": {
      "command": "node",
      "args": ["/absolute/path/to/sitepaste/mcp/server.js"],
      "env": {
        "SITEPASTE_URL": "https://app.sitepaste.example",
        "SITEPASTE_TOKEN": "<personal API token>"
      }
    }
  }
}
```

Tools: `list_pages`, `get_page`, `create_page`, `update_page`, `delete_page`, `list_folders`, `create_folder`, `update_folder`, `delete_folder`, `move_page`, `list_revisions`, `get_revision`, `restore_revision`. Tool results include structured API results and readable JSON. Errors set `isError` and include the HTTP status when available. `update_page`, `delete_page`, `move_page`, and `restore_revision` require an expected revision. `create_page` supports idempotency keys.

The adapter emits protocol data only on stdout. Configuration/errors go to stderr. Fetch requests have a 30-second timeout and reject redirects so credentials cannot be forwarded to an unexpected destination. Keep token secrets out of Git and rotate/revoke them when harness access is no longer needed.

`test/mcp.test.js` launches a real SDK stdio client from an unrelated working directory and exercises every tool, including an idempotent retry, a stale update, source retrieval, restoration at the same URL, and token revocation. Remote Streamable HTTP is intentionally unnecessary for the local harness described in the plan; add it only if a remote harness requires that transport and its authorization flow.
