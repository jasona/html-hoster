const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const nodemailer = require('nodemailer');
const { fail } = require('./storage');
class Mailer {
  constructor(dataDir, options = {}) {
    this.mode = options.mode || process.env.MAIL_MODE || 'file';
    this.directory = options.directory || path.join(dataDir, 'mail');
    this.from = options.from || process.env.MAIL_FROM || 'noreply@sitepaste.test';
    if (process.env.NODE_ENV === 'production' && !options.from && !process.env.MAIL_FROM) throw new Error('Production requires MAIL_FROM.');
    if (this.mode === 'smtp') {
      const host = options.host || process.env.SMTP_HOST;
      if (!host) throw new Error('SMTP_HOST is required for SMTP mail.');
      const local = ['localhost', '127.0.0.1', '::1', 'mailpit'].includes(host);
      const port = Number(options.port || process.env.SMTP_PORT || 587);
      const user = options.user ?? process.env.SMTP_USER;
      const pass = options.password ?? process.env.SMTP_PASSWORD;
      this.transport = nodemailer.createTransport({ host, port, secure: port === 465, requireTLS: !local && port !== 465,
        ...(user ? { auth: { user, pass } } : {}),
        connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000, disableFileAccess: true, disableUrlAccess: true });
    } else if (this.mode !== 'file') throw new Error('MAIL_MODE must be file or smtp.');
    if (process.env.NODE_ENV === 'production' && this.mode !== 'smtp') throw new Error('Production requires MAIL_MODE=smtp. The file sink is for local testing.');
  }
  async send(to, subject, text) {
    if (this.transport) return this.transport.sendMail({ from: { name: 'SitePaste', address: this.from }, to: { address: to }, subject, text });
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(this.directory, `${crypto.randomUUID()}.json`), JSON.stringify({ to, from: this.from, subject, text, createdAt: new Date().toISOString() }, null, 2), { flag: 'wx', mode: 0o600 });
  }
  messages() {
    if (this.mode !== 'file') fail('Mailbox inspection is only available for the local file sink.');
    if (!fs.existsSync(this.directory)) return [];
    return fs.readdirSync(this.directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => JSON.parse(fs.readFileSync(path.join(this.directory, entry.name), 'utf8')))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  removeRecipient(email) {
    if (this.mode !== 'file' || !fs.existsSync(this.directory)) return;
    for (const entry of fs.readdirSync(this.directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const target = path.join(this.directory, entry.name);
      if (JSON.parse(fs.readFileSync(target, 'utf8')).to === email) fs.unlinkSync(target);
    }
  }
}
module.exports = { Mailer };
