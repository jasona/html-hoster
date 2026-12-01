const {test}=require('node:test');
const assert=require('node:assert/strict');
const net=require('node:net');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Mailer}=require('../lib/mail');

test('SMTP transport delivers only to a local fixture sink and includes an actionable verification link',async t=>{
  const messages=[];
  const server=net.createServer(socket=>{
    socket.write('220 localhost test sink\r\n'); let buffer='',data=null;
    socket.on('data',chunk=>{
      buffer+=chunk.toString(); let end;
      while((end=buffer.indexOf('\r\n'))>=0){
        const line=buffer.slice(0,end); buffer=buffer.slice(end+2);
        if(data!==null){ if(line==='.'){messages.push(data.join('\r\n'));data=null;socket.write('250 accepted\r\n');}else data.push(line); }
        else if(/^EHLO|^HELO/i.test(line)) socket.write('250-localhost\r\n250 SIZE 1000000\r\n');
        else if(/^MAIL FROM|^RCPT TO|^RSET/i.test(line)) socket.write('250 OK\r\n');
        else if(/^DATA/i.test(line)){data=[];socket.write('354 Send content\r\n');}
        else if(/^QUIT/i.test(line)){socket.end('221 Bye\r\n');}
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sitepaste-smtp-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const mailer=new Mailer(dir,{mode:'smtp',host:'127.0.0.1',port:server.address().port,from:'noreply@example.test'});
  await mailer.send('fixture@example.test','Verify your SitePaste email','Open this link:\nhttp://127.0.0.1:3000/verify?token='+'a'.repeat(64));
  assert.equal(messages.length,1);
  assert.match(messages[0],/To: fixture@example.test/);
  assert.match(messages[0],/Subject: Verify your SitePaste email/);
  assert.ok(messages[0].replace(/=\r\n/g,'').replace(/=3D/g,'=').includes('/verify?token='+'a'.repeat(64)));
});

test('Mailer supports options.user/options.password and ignores non-JSON sink entries', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitepaste-mail-options-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authMailer = new Mailer(dir, { mode: 'smtp', host: '127.0.0.1', port: 2525, from: 'noreply@example.test', user: 'smtp-user', password: 'smtp-password' });
  assert.deepEqual(authMailer.transport.options.auth, { user: 'smtp-user', pass: 'smtp-password' });

  const sinkDir = path.join(dir, 'mail');
  fs.mkdirSync(path.join(sinkDir, 'nested-dir'), { recursive: true });
  fs.writeFileSync(path.join(sinkDir, '.DS_Store'), 'junk');
  const fileMailer = new Mailer(dir, { mode: 'file' });
  await fileMailer.send('alice@example.test', 'Test', 'Body');
  assert.equal(fileMailer.messages().length, 1);
  fileMailer.removeRecipient('alice@example.test');
  assert.equal(fileMailer.messages().length, 0);
  assert.ok(fs.existsSync(path.join(sinkDir, '.DS_Store')));
});
