#!/usr/bin/env node
/* Reset a login's password:  node reset-password.js <username> <new-password>  */
'use strict';
process.removeAllListeners('warning');
const path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const [user, pass] = process.argv.slice(2);
if (!user || !pass || pass.length < 8) { console.log('Usage: node reset-password.js <username> <new-password (8+ characters)>'); process.exit(1); }
const db = new DatabaseSync(path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'oms.db'));
const salt = crypto.randomBytes(16).toString('hex'), hash = salt + ':' + crypto.scryptSync(pass, salt, 64).toString('hex');
const u = db.prepare('SELECT id FROM users WHERE lower(username)=lower(?)').get(user);
if (!u) { console.log('No login named', user); process.exit(1); }
db.prepare('UPDATE users SET pass=?, active=1 WHERE id=?').run(hash, u.id);
db.prepare('DELETE FROM sessions WHERE uid=?').run(u.id);
console.log('Password changed for', user);
