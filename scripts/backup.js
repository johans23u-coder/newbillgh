#!/usr/bin/env node
/* Makes a safe copy of the database into data/backups and keeps the last 14. Run nightly from cron. */
'use strict';
process.removeAllListeners('warning');
const fs = require('node:fs'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const out = path.join(dir, 'backups'); fs.mkdirSync(out, { recursive: true });
const file = path.join(out, 'oms-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.db');
new DatabaseSync(path.join(dir, 'oms.db')).exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
const old = fs.readdirSync(out).filter(f => /^oms-.*\.db$/.test(f)).sort().slice(0, -14);
old.forEach(f => fs.unlinkSync(path.join(out, f)));
console.log('Backup saved:', file);
