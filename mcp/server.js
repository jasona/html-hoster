#!/usr/bin/env node
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const base = process.env.SITEPASTE_URL;
const token = process.env.SITEPASTE_TOKEN;
if (!base || !token) { console.error('Set SITEPASTE_URL and SITEPASTE_TOKEN.'); process.exit(1); }
const url = new URL(base);
if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid deployment URL.');
if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Remote deployment URLs must use HTTPS.');
const api = new URL('/api/v1/', url).href;
const server = new McpServer({ name: 'sitepaste', version: '1.0.0' });
const id = z.string().uuid(), revision = z.number().int().positive();
function tool(name, description, inputSchema, request) {
  server.registerTool(name, { description, inputSchema }, async input => {
    try {
      const { path, method = 'GET', body } = request(input);
      const response = await fetch(api + path, { method, redirect: 'error', headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
      const text = await response.text();
      let result = null;
      if (text) { try { result = JSON.parse(text); } catch {} }
      if (!response.ok) {
        const errorBody = result && typeof result === 'object' ? result : { error: text.slice(0, 500) || response.statusText || 'Request failed.' };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ status: response.status, ...errorBody }) }] };
      }
      if (!result || typeof result !== 'object') {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ status: response.status, error: 'Unexpected non-JSON API response.' }) }] };
      }
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
  });
}
tool('list_pages', 'List or search your published pages.', { query: z.string().optional(), folderId: id.optional(), unfiled: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional() }, input => {
  if (input.unfiled && input.folderId) throw new Error('Specify either folderId or unfiled, not both.');
  const params = new URLSearchParams();
  if (input.query) params.set('q', input.query);
  if (input.unfiled) params.set('folderId', 'unfiled');
  else if (input.folderId) params.set('folderId', input.folderId);
  if (input.limit !== undefined) params.set('limit', String(input.limit));
  if (input.offset !== undefined) params.set('offset', String(input.offset));
  const qs = params.toString();
  return { path: qs ? `pages?${qs}` : 'pages' };
});
tool('get_page', 'Retrieve page metadata and HTML source.', { pageId: id }, input => ({ path: `pages/${input.pageId}` }));
tool('create_page', 'Publish a standalone HTML page. Reuse an idempotency key when retrying.', { html: z.string(), filename: z.string().optional(), title: z.string().optional(), folderId: id.nullable().optional(), idempotencyKey: z.string().optional() }, input => ({ path: 'pages', method: 'POST', body: input }));
tool('update_page', 'Edit an existing URL; the expected revision prevents overwriting newer work.', { pageId: id, expectedRevision: revision, html: z.string().optional(), filename: z.string().optional(), title: z.string().optional(), folderId: id.nullable().optional() }, ({ pageId, ...body }) => ({ path: `pages/${pageId}`, method: 'PATCH', body }));
tool('delete_page', 'Delete a page while keeping its share URL permanently reserved.', { pageId: id, expectedRevision: revision }, ({ pageId, expectedRevision }) => ({ path: `pages/${pageId}?expectedRevision=${expectedRevision}`, method: 'DELETE' }));
tool('list_folders', 'List private organizational folders.', {}, () => ({ path: 'folders' }));
tool('create_folder', 'Create a private folder, optionally nested under a parent.', { name: z.string(), parentId: id.nullable().optional() }, input => ({ path: 'folders', method: 'POST', body: input }));
tool('update_folder', 'Rename or move a private folder.', { folderId: id, name: z.string().optional(), parentId: id.nullable().optional() }, ({ folderId, ...body }) => ({ path: `folders/${folderId}`, method: 'PATCH', body }));
tool('delete_folder', 'Delete a private folder and move its pages to Unfiled.', { folderId: id }, ({ folderId }) => ({ path: `folders/${folderId}`, method: 'DELETE' }));
tool('move_page', 'Move a page without changing its share URL.', { pageId: id, folderId: id.nullable(), expectedRevision: revision }, ({ pageId, ...body }) => ({ path: `pages/${pageId}/move`, method: 'POST', body }));
tool('list_revisions', 'List saved versions of a page.', { pageId: id }, input => ({ path: `pages/${input.pageId}/revisions` }));
tool('get_revision', 'Retrieve a specific saved revision including its HTML source.', { pageId: id, revision }, ({ pageId, revision: rev }) => ({ path: `pages/${pageId}/revisions/${rev}` }));
tool('restore_revision', 'Restore a saved version as a new revision at the same URL.', { pageId: id, revision, expectedRevision: revision }, ({ pageId, ...body }) => ({ path: `pages/${pageId}/restore`, method: 'POST', body }));
server.connect(new StdioServerTransport()).catch(error => { console.error(error.message); process.exitCode = 1; });
