const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseMultipart } = require('../lib/uploads');
const generateSlug = require('../lib/slugs');

test('each curated URL position has 1,000 unique words and cryptographic selection produces valid labels', () => {
  assert.equal(generateSlug.wordLists.reduce((total, words) => total * words.length, 1), 1_000_000_000);
  for (const words of generateSlug.wordLists) assert.equal(new Set(words).size, 1000);
  for (let i = 0; i < 100; i++) {
    const parts = generateSlug().split('-'); assert.equal(parts.length, 3);
    parts.forEach((word, position) => assert.ok(generateSlug.wordLists[position].includes(word)));
  }
});
test('multipart parser preserves boundary-like HTML bytes and trailing newlines', () => {
  const content = '<!doctype html><html>--test-boundary\r\n--test-boundary-extra\n</html>\r\n';
  const body = Buffer.from(`--test-boundary\r\nContent-Disposition: form-data; name="htmlFile"; filename="demo.html"\r\nContent-Type: text/html\r\n\r\n${content}\r\n--test-boundary--\r\n`);
  const parts = parseMultipart(body, 'multipart/form-data; boundary=test-boundary');
  assert.equal(parts.length, 1); assert.equal(parts[0].content.toString(), content);
});
test('malformed multipart requests fail as client errors rather than partial successful uploads', () => {
  for (const [body, type] of [['--b\r\n', 'multipart/form-data; boundary=b'], ['', 'multipart/form-data'], ['--b\r\nContent-Disposition: form-data; name="htmlFile"\r\n\r\n<html>', 'multipart/form-data; boundary=b']]) {
    assert.throws(() => parseMultipart(Buffer.from(body), type), error => error.statusCode === 400);
  }
});
