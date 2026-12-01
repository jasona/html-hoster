const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process');
const {promisify}=require('node:util');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const exec=promisify(execFile);

test('production configuration starts with separated loopback hosts and SMTP, and its health check succeeds',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sitepaste-production-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const env={...process.env,NODE_ENV:'production',DATA_DIR:dir,PORT:'0',APP_ORIGIN:'http://app.localhost',CONTENT_ORIGIN:'http://pages.localhost',MFA_KEY:crypto.randomBytes(32).toString('base64'),MAIL_MODE:'smtp',SMTP_HOST:'127.0.0.1',SMTP_PORT:'2525',MAIL_FROM:'noreply@example.test'};
  const child=spawn(process.execPath,[path.resolve(__dirname,'../server.js')],{env,stdio:['ignore','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null)child.kill();});
  const port=await new Promise((resolve,reject)=>{
    let output=''; const timer=setTimeout(()=>reject(new Error('Production startup timed out')),10000);
    child.stdout.on('data',chunk=>{output+=chunk;const match=/localhost:(\d+)/.exec(output);if(match){clearTimeout(timer);resolve(match[1]);}});
    child.on('exit',code=>{clearTimeout(timer);reject(new Error(`Production startup exited ${code}`));});
  });
  const response=await exec(process.execPath,[path.resolve(__dirname,'../scripts/healthcheck.js')],{env:{...env,PORT:port}});assert.equal(response.stderr,'');
  await new Promise(resolve=>{child.once('exit',resolve);child.kill();});
});

test('production startup rejects missing mail configuration and insecure public origins',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sitepaste-config-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const base={...process.env,NODE_ENV:'production',DATA_DIR:path.join(root,'data'),APP_ORIGIN:'https://app.example.test',CONTENT_ORIGIN:'https://pages.example.test',MFA_KEY:crypto.randomBytes(32).toString('base64'),MAIL_FROM:'noreply@example.test',MAIL_MODE:'file'};
  await assert.rejects(exec(process.execPath,[path.resolve(__dirname,'../server.js')],{env:base}),error=>error.stderr.includes('Production requires MAIL_MODE=smtp'));
  await assert.rejects(exec(process.execPath,[path.resolve(__dirname,'../server.js')],{env:{...base,APP_ORIGIN:'http://app.example.test'}}),error=>error.stderr.includes('must use HTTPS'));
});

test('server shuts down cleanly on SIGTERM and Dockerfile runs node directly',async t=>{
  const dockerfile=fs.readFileSync(path.resolve(__dirname,'../Dockerfile'),'utf8');
  assert.match(dockerfile,/CMD \["node", "server\.js"\]/);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sitepaste-sigterm-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const child=spawn(process.execPath,[path.resolve(__dirname,'../server.js')],{env:{...process.env,DATA_DIR:dir,PORT:'0'},stdio:['ignore','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null)child.kill('SIGKILL');});
  await new Promise((resolve,reject)=>{
    let output='';const timer=setTimeout(()=>reject(new Error('Startup timed out')),10000);
    child.stdout.on('data',chunk=>{output+=chunk;if(/listening on/.test(output)){clearTimeout(timer);resolve();}});
    child.on('exit',code=>{clearTimeout(timer);reject(new Error(`Exited early ${code}`));});
  });
  const exit=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  child.kill('SIGTERM');
  assert.deepEqual(await exit,{code:0,signal:null});
});

test('invalid TRUST_PROXY values fail startup cleanly',t=>{
  const {createApp}=require('../server');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sitepaste-trust-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const bad of ['true','-1','11','1abc']){
    assert.throws(()=>createApp({dataDir:dir,trustProxy:bad}),/TRUST_PROXY must be false, 0, or a hop count from 1 to 10/);
  }
});
