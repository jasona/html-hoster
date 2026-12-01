const path = require('node:path');
const { Storage } = require('../lib/storage');
try {
  const storage = new Storage(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), { dryRun: process.argv.includes('--dry-run') });
  console.log(JSON.stringify(storage.migration, null, 2));
  storage.close();
} catch (error) { console.error(`Migration failed: ${error.message}`); process.exitCode = 1; }
