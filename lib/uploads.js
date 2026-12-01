const path = require('node:path');
const { fail } = require('./storage');
function parseMultipart(buffer, contentType) {
  const match = /(?:^|;)\s*boundary=(?:"([^"\r\n]+)"|([^;\s]+))/i.exec(contentType || '');
  const value = match?.[1] || match?.[2];
  if (!value || value.length > 70 || /[\r\n]/.test(value)) fail('Missing or invalid upload boundary.');
  const boundary = Buffer.from(`--${value}`), delimiter = Buffer.from(`\r\n--${value}`);
  if (!buffer.subarray(0, boundary.length).equals(boundary)) fail('Invalid multipart upload.');
  const parts = []; let cursor = boundary.length;
  while (true) {
    if (buffer.subarray(cursor, cursor + 2).toString() === '--') return parts;
    if (buffer.subarray(cursor, cursor + 2).toString() !== '\r\n') fail('Invalid multipart separator.');
    cursor += 2;
    const end = buffer.indexOf('\r\n\r\n', cursor);
    if (end < 0 || end - cursor > 16 * 1024) fail('Invalid multipart headers.');
    const headers = buffer.subarray(cursor, end).toString('utf8');
    const disposition = /content-disposition:\s*form-data;\s*([^\r\n]+)/i.exec(headers)?.[1];
    const field = /(?:^|;)\s*name="([^"]+)"/i.exec(disposition || '')?.[1];
    const filename = /(?:^|;)\s*filename="([^"]*)"/i.exec(disposition || '')?.[1];
    if (!field) fail('Missing multipart field name.');
    let next = buffer.indexOf(delimiter, end + 4);
    while (next >= 0) {
      const suffix = buffer.subarray(next + delimiter.length, next + delimiter.length + 2).toString();
      if (suffix === '\r\n' || suffix === '--') break;
      next = buffer.indexOf(delimiter, next + 1);
    }
    if (next < 0) fail('Unterminated multipart upload.');
    parts.push({ name: field, filename, content: buffer.subarray(end + 4, next), headers });
    if (parts.length > 200) fail('Too many multipart fields.');
    cursor = next + delimiter.length;
  }
}
function validateHtmlUpload(upload) {
  if (!upload) fail('Choose an HTML file first.');
  if (!upload.filename.toLowerCase().endsWith('.html')) fail('Only .html files can be uploaded.');
  const start = upload.content.subarray(0, 2048).toString('utf8').toLowerCase();
  if (!start.includes('<html') && !start.includes('<!doctype html')) fail('That file does not look like an HTML document.');
  return { ...upload, filename: path.basename(upload.filename.replaceAll('\\', '/')) };
}
module.exports = { parseMultipart, validateHtmlUpload };
