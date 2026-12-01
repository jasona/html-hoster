// Explicitly opted-in, isolated verification for the packaged production image.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { createApp } = require('../server');

async function main() {
  assert.equal(process.env.SITEPASTE_IMAGE_TEST, '1', 'Opt in with SITEPASTE_IMAGE_TEST=1.');
  assert.equal(process.env.NODE_ENV, 'production');
  assert.equal(process.getuid(), 1000, 'The production image must run as the node user.');
  assert.equal(Number(process.versions.node.split('.')[0]), 24);
  assert.equal(new URL(process.env.APP_ORIGIN).hostname, 'localhost');
  assert.equal(new URL(process.env.CONTENT_ORIGIN).hostname, '127.0.0.1');
  assert.equal(process.env.SMTP_HOST, '127.0.0.1');
  assert.throws(() => fs.writeFileSync('/app/image-write-probe', 'blocked'), error => ['EROFS','EACCES'].includes(error.code));
  const data = fs.mkdtempSync(path.join(process.env.DATA_DIR, 'image-check-'));
  const messages = [];
  const smtp = net.createServer(socket => {
    socket.write('220 localhost image fixture\r\n'); let buffer = '', body = null;
    socket.on('data', chunk => {
      buffer += chunk.toString(); let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0,end); buffer = buffer.slice(end+2);
        if (body !== null) {
          if (line === '.') { messages.push(body.join('\r\n')); body = null; socket.write('250 accepted\r\n'); }
          else body.push(line);
        } else if (/^EHLO|^HELO/i.test(line)) socket.write('250-localhost\r\n250 SIZE 1000000\r\n');
        else if (/^DATA/i.test(line)) { body = []; socket.write('354 Send content\r\n'); }
        else if (/^QUIT/i.test(line)) socket.end('221 Bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise(resolve => smtp.listen(Number(process.env.SMTP_PORT), '127.0.0.1', resolve));
  let app = createApp({dataDir:data});
  await new Promise(resolve => app.server.listen(Number(process.env.PORT), resolve));
  const origin = process.env.APP_ORIGIN, publicOrigin = process.env.CONTENT_ORIGIN;
  // Fresh connections avoid reusing a closed socket across the intentional server restart.
  const request = (url, options = {}) => fetch(url, {...options, headers:{...options.headers,Connection:'close'}});
  const post = (route, cookie, fields) => request(origin+route, {method:'POST',redirect:'manual',headers:{Cookie:cookie},body:fields});
  const guest = async route => {
    const response = await request(origin+route), html = await response.text();
    return {cookie:response.headers.getSetCookie()[0].split(';')[0],csrf:/name="csrf" value="([a-f0-9]+)"/.exec(html)[1]};
  };
  let visitor = await guest('/signup');
  const created = await post('/signup', visitor.cookie, new URLSearchParams({csrf:visitor.csrf,email:'image-fixture@example.test',handle:'image-fixture',displayName:'Image fixture',password:'image-fixture-password-123'}));
  assert.equal(created.status,201); assert.equal(messages.length,1);
  const raw = /token=([a-f0-9]{64})/.exec(messages[0].replace(/=\r\n/g,'').replace(/=3D/g,'='))[1];
  assert.equal((await post('/verify',visitor.cookie,new URLSearchParams({csrf:visitor.csrf,token:raw}))).status,303);
  visitor = await guest('/login');
  const signed = await post('/login',visitor.cookie,new URLSearchParams({csrf:visitor.csrf,identity:'image-fixture@example.test',password:'image-fixture-password-123'}));
  assert.equal(signed.status,303);
  const cookie = signed.headers.getSetCookie()[0].split(';')[0];
  const html = await (await request(origin,{headers:{Cookie:cookie}})).text();
  const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(html)[1];
  const fields = new URLSearchParams({csrf,name:'Image MCP harness',days:'1'});
  for (const scope of ['pages:read','pages:write','folders:read','folders:write']) fields.append('scopes',scope);
  const issued = await post('/tokens/create',cookie,fields); assert.equal(issued.status,201);
  const token = /value="(sp_[a-f0-9]{64})"/.exec(await issued.text())[1];
  const client = new Client({name:'image-harness',version:'1.0.0'});
  const transport = new StdioClientTransport({command:process.execPath,args:[path.resolve(__dirname,'../mcp/server.js')],env:{SITEPASTE_URL:origin,SITEPASTE_TOKEN:token}});
  await client.connect(transport); assert.equal((await client.listTools()).tools.length,13);
  const call = async (name,args={}) => { const result = await client.callTool({name,arguments:args}); assert.ok(!result.isError,JSON.stringify(result)); return result.structuredContent; };
  const folder = await call('create_folder',{name:'Container folder'});
  assert.equal((await call('list_folders')).folders[0].id,folder.id);
  const input = {html:'<html>container original</html>',folderId:folder.id,idempotencyKey:'image-once'};
  const page = await call('create_page',input);
  assert.equal((await call('create_page',input)).id,page.id);
  assert.equal((await call('list_pages')).pages[0].id,page.id);
  assert.equal((await call('get_page',{pageId:page.id})).html,input.html);
  await call('update_page',{pageId:page.id,html:'<html>container updated</html>',expectedRevision:1});
  const stale = await client.callTool({name:'update_page',arguments:{pageId:page.id,title:'stale',expectedRevision:1}}); assert.equal(stale.isError,true);
  await call('move_page',{pageId:page.id,folderId:null,expectedRevision:2});
  assert.equal((await call('list_revisions',{pageId:page.id})).revisions.length,3);
  const restored = await call('restore_revision',{pageId:page.id,revision:1,expectedRevision:3}); assert.equal(restored.revision,4);
  assert.equal(await (await request(page.url)).text(),input.html);
  assert.equal((await request(publicOrigin+'/admin')).status,421);
  assert.equal((await request(origin+'/admin',{headers:{Cookie:cookie}})).status,403);
  await client.close();
  app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve));
  const {backup,verify,restore} = require('../lib/backups');
  const snapshot = backup(data,'/backups','operator:image-fixture',true);
  assert.equal(verify(snapshot).migration.currentPages,1);
  const restoredData = path.join(process.env.DATA_DIR,'image-restored-'+require('node:crypto').randomUUID());
  restore(snapshot,restoredData,'operator:image-fixture');
  app = createApp({dataDir:restoredData});
  await new Promise(resolve => app.server.listen(Number(process.env.PORT),resolve));
  assert.equal((await request(origin+'/api/v1/pages/'+page.id,{headers:{Authorization:'Bearer '+token}})).status,401);
  visitor = await guest('/login');
  const freshSignIn = await post('/login',visitor.cookie,new URLSearchParams({csrf:visitor.csrf,identity:'image-fixture@example.test',password:'image-fixture-password-123'}));
  assert.equal(freshSignIn.status,303);
  const freshCookie = freshSignIn.headers.getSetCookie()[0].split(';')[0];
  const freshHtml = await (await request(origin,{headers:{Cookie:freshCookie}})).text();
  fields.set('csrf',/name="csrf" value="([a-f0-9]+)"/.exec(freshHtml)[1]);
  const freshIssue = await post('/tokens/create',freshCookie,fields);assert.equal(freshIssue.status,201);
  const freshToken = /value="(sp_[a-f0-9]{64})"/.exec(await freshIssue.text())[1];
  const persisted = await (await request(origin+'/api/v1/pages/'+page.id,{headers:{Authorization:'Bearer '+freshToken}})).json();
  assert.equal(persisted.html,input.html);assert.equal(persisted.revision,4);
  await promisify(execFile)(process.execPath,[path.join(__dirname,'healthcheck.js')]);
  console.log(JSON.stringify({status:'passed',node:process.versions.node,uid:process.getuid(),schema:app.storage.migration.schemaVersions,checks:['read-only app','writable data volume','SQLite','SMTP verification','email login','tokens','all thirteen MCP tools','idempotency','stale conflict','restore','origin/role gates','offline backup/restore','healthcheck']}));
  // Stay live for Docker's configured HEALTHCHECK; the caller stops the test container.
  const stop = async () => {
    app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve));
    await new Promise(resolve => smtp.close(resolve));
    fs.rmSync(data,{recursive:true,force:true}); fs.rmSync(restoredData,{recursive:true,force:true}); fs.rmSync(snapshot,{recursive:true,force:true}); process.exit(0);
  };
  process.once('SIGTERM',stop); process.once('SIGINT',stop);
}
main().catch(error => { console.error(error); process.exit(1); });
