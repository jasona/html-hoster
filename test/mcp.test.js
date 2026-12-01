const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { createApp } = require('../server');
const { SCOPES } = require('../lib/tokens');

test('actual MCP stdio harness calls every publishing tool using only hosted URL and personal token', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitepaste-mcp-'));
  const instance = createApp({ dataDir: dir });
  await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${instance.server.address().port}`;
  const owner = instance.storage.createUser('harness', {}).id;
  instance.storage.db.prepare('UPDATE users SET email = ?, verified_at = ? WHERE id = ?').run('harness@example.test',new Date().toISOString(),owner);
  const issued = instance.tokens.issue(owner, 'MCP', SCOPES);
  const client = new Client({ name: 'sitepaste-test-harness', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve(__dirname, '../mcp/server.js')], cwd: os.tmpdir(), env: { SITEPASTE_URL: origin, SITEPASTE_TOKEN: issued.token } });
  t.after(async () => { await client.close(); instance.server.closeAllConnections(); await new Promise(resolve => instance.server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  await client.connect(transport);
  const tools = await client.listTools(); assert.equal(tools.tools.length, 13);
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result)); return result.structuredContent;
  };
  const folder = await call('create_folder', { name: 'Harness folder' });
  const renamed = await call('update_folder', { folderId: folder.id, name: 'Renamed folder' });
  assert.equal(renamed.name, 'Renamed folder');
  assert.equal((await call('list_folders')).folders[0].id, folder.id);
  const input = { html: '<html>original harness source</html>', title: 'Harness page', folderId: folder.id, idempotencyKey: 'harness-create' };
  const page = await call('create_page', input);
  assert.equal((await call('create_page', input)).id, page.id);
  assert.equal((await call('list_pages', { limit: 10, offset: 0 })).pages[0].id, page.id);
  assert.equal((await call('get_page', { pageId: page.id })).html, input.html);
  const updated = await call('update_page', { pageId: page.id, html: '<html>edited</html>', expectedRevision: 1 });
  assert.equal(updated.url, page.url); assert.equal(updated.revision, 2);
  const stale = await client.callTool({ name: 'update_page', arguments: { pageId: page.id, html: '<html>stale</html>', expectedRevision: 1 } }); assert.equal(stale.isError, true);
  const moved = await call('move_page', { pageId: page.id, folderId: null, expectedRevision: 2 }); assert.equal(moved.revision, 3);
  assert.equal((await call('list_pages', { unfiled: true })).pages[0].id, page.id);
  assert.equal((await call('list_revisions', { pageId: page.id })).revisions.length, 3);
  assert.equal((await call('get_revision', { pageId: page.id, revision: 1 })).html, input.html);
  const restored = await call('restore_revision', { pageId: page.id, revision: 1, expectedRevision: 3 }); assert.equal(restored.revision, 4);
  assert.equal((await call('get_page', { pageId: page.id })).html, input.html);
  await call('delete_folder', { folderId: folder.id });
  assert.equal((await call('list_folders')).folders.length, 0);
  const deleted = await call('delete_page', { pageId: page.id, expectedRevision: 4 });
  assert.equal(deleted.id, page.id);
  assert.equal((await call('list_pages')).pages.length, 0);
  instance.tokens.revoke(owner, issued.id);
  const revoked = await client.callTool({ name: 'list_pages', arguments: {} }); assert.equal(revoked.isError, true);
});

test('MCP adapter surfaces HTTP status and body when upstream returns non-JSON errors', async t => {
  const http = require('node:http');
  const proxy = http.createServer((req, res) => {
    res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>502 Bad Gateway</body></html>');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'sitepaste-error-harness', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(__dirname, '../mcp/server.js')],
    cwd: os.tmpdir(),
    env: { SITEPASTE_URL: `http://127.0.0.1:${proxy.address().port}`, SITEPASTE_TOKEN: 'sp_' + 'a'.repeat(64) }
  });
  t.after(async () => { await client.close(); proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); });
  await client.connect(transport);
  const result = await client.callTool({ name: 'list_pages', arguments: {} });
  assert.equal(result.isError, true);
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.status, 502);
  assert.match(payload.error, /502 Bad Gateway/);
});
