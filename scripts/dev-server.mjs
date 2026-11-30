import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { webcrypto } from 'node:crypto';
import worker from '../worker.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pointerFile = path.join(root, '.campus-data-dir');
// The data directory decides which database is authoritative. Pin it on first run so
// adding or removing a data/ folder never silently switches accounts to another database.
function resolveDataDir() {
  if (process.env.CAMPUS_DATA_DIR) return path.resolve(root, process.env.CAMPUS_DATA_DIR);
  try {
    const saved = fs.readFileSync(pointerFile, 'utf8').trim();
    if (saved) return path.resolve(root, saved);
  } catch {}
  const initial = fs.existsSync(path.join(root, 'data')) ? 'data' : '.dev';
  try { fs.writeFileSync(pointerFile, initial + '\n'); } catch {}
  return path.join(root, initial);
}
const dataDir = resolveDataDir();
const r2Dir = path.join(dataDir, 'r2');
const dbFile = path.join(dataDir, 'campus.db');
fs.mkdirSync(r2Dir, { recursive: true });

function removeDatabaseFiles() {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(dbFile + suffix, { force: true }); } catch {}
  }
}
function openDatabase() {
  let instance;
  try {
    instance = new DatabaseSync(dbFile);
    instance.exec('PRAGMA journal_mode = WAL');
    const check = instance.prepare('PRAGMA integrity_check').get();
    if (check?.integrity_check !== 'ok') throw new Error('integrity check failed');
    return instance;
  } catch (error) {
    try { instance?.close(); } catch {}
    console.warn('数据库不可用，正在从种子重建:', error.message);
    removeDatabaseFiles();
    const fresh = new DatabaseSync(dbFile);
    fresh.exec('PRAGMA journal_mode = WAL');
    return fresh;
  }
}

let db = openDatabase();
db.exec('PRAGMA foreign_keys = ON');

db.exec('CREATE TABLE IF NOT EXISTS dev_migrations(name TEXT PRIMARY KEY)');
const migrationDir = path.join(root, 'drizzle');
for (const file of fs.readdirSync(migrationDir).filter(name => name.endsWith('.sql')).sort()) {
  if (db.prepare('SELECT 1 FROM dev_migrations WHERE name = ?').get(file)) continue;
  db.exec(fs.readFileSync(path.join(migrationDir, file), 'utf8'));
  db.prepare('INSERT INTO dev_migrations(name) VALUES (?)').run(file);
}

const seedFile = path.join(dataDir, 'seed.json');
if (db.prepare('SELECT COUNT(*) AS count FROM roster').get().count === 0 && fs.existsSync(seedFile)) {
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  db.exec('BEGIN');
  try {
    for (const [table, rows] of Object.entries(seed)) {
      if (!Array.isArray(rows) || !rows.length) continue;
      const columns = Object.keys(rows[0]);
      const insert = db.prepare(
        'INSERT INTO "' + table + '" (' + columns.map(column => '"' + column + '"').join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')'
      );
      for (const row of rows) insert.run(...columns.map(column => row[column]));
    }
    db.exec('COMMIT');
    console.log('已从 data/seed.json 恢复数据');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const r2SeedFile = path.join(dataDir, 'r2-seed.json');
if (fs.existsSync(r2SeedFile)) {
  const seed = JSON.parse(fs.readFileSync(r2SeedFile, 'utf8'));
  for (const [key, item] of Object.entries(seed)) {
    const target = path.join(r2Dir, key);
    const bytes = Buffer.from(item.data, 'base64');
    if (!fs.existsSync(target) || !fs.readFileSync(target).equals(bytes)) fs.writeFileSync(target, bytes);
    const metaFile = target + '.json';
    if (!fs.existsSync(metaFile)) fs.writeFileSync(metaFile, JSON.stringify(item.meta || {}));
  }
}

const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
const random = (size = 32) => hex(webcrypto.getRandomValues(new Uint8Array(size)));
async function pbkdf2(password, salt, iterations = 100000) {
  const key = await webcrypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await webcrypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations }, key, 256);
  return hex(bits);
}
async function makeHash(password) {
  const salt = random();
  return salt + ':' + await pbkdf2(password, salt);
}

const credentialsFile = path.join(dataDir, 'credentials.json');
// No shipped default password: a fresh checkout generates one and prints where it lives,
// so a public deployment can never be reached with a password that is in the README.
function generatePassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = webcrypto.getRandomValues(new Uint8Array(14));
  return Array.from(bytes, byte => alphabet[byte % alphabet.length]).join('');
}
const generated = {
  adminPassword: process.env.ADMIN_PASSWORD || generatePassword(),
  delegatePassword: process.env.DELEGATE_PASSWORD || generatePassword(),
  studentPassword: process.env.STUDENT_PASSWORD || generatePassword(),
};
const fallbackCredentials = generated;
if (!fs.existsSync(credentialsFile)) {
  fs.writeFileSync(credentialsFile, JSON.stringify(fallbackCredentials, null, 2));
  console.log(`已生成新的本地密码并写入 ${credentialsFile}`);
  if (!process.env.HIDE_CREDENTIALS) {
    console.log(`  站点所有者 ${generated.adminPassword}`);
    console.log(`  代理管理员 ${generated.delegatePassword}`);
    console.log(`  测试学生   ${generated.studentPassword}`);
  }
}
function readCredentials() {
  try { return { ...fallbackCredentials, ...JSON.parse(fs.readFileSync(credentialsFile, 'utf8')) }; }
  catch { return fallbackCredentials; }
}
// Cache by role + password: editing credentials.json changes the password without a restart.
const hashCache = new Map();
async function hashFor(password, role) {
  const key = role + '|' + password;
  if (!hashCache.has(key)) hashCache.set(key, await makeHash(password));
  return hashCache.get(key);
}

const adminEmail = process.env.ADMIN_EMAIL || 'owner@campus.local';
// 字段级加密：密钥优先取环境变量，其次取数据目录下的 data-key.txt（已被 .gitignore 排除）。
// 生成一个：node scripts/db-crypt.mjs key
const dataKeyFile = path.join(dataDir, 'data-key.txt');
const dataKey = (() => {
  const fromEnv = (process.env.CAMPUS_DATA_KEY || '').trim();
  if (fromEnv) return fromEnv;
  try { return fs.readFileSync(dataKeyFile, 'utf8').trim() || null; } catch { return null; }
})();
const initialCredentials = readCredentials();
const initialHashes = {
  adminHash: await hashFor(initialCredentials.adminPassword, 'owner'),
  delegateHash: await hashFor(initialCredentials.delegatePassword, 'delegate'),
  studentHash: await hashFor(initialCredentials.studentPassword, 'student'),
};

const rosterCount = db.prepare('SELECT COUNT(*) AS count FROM roster').get().count;
if (!rosterCount) {
  const insert = db.prepare('INSERT INTO roster(student,name,password,nickname) VALUES(?,?,?,?)');
  insert.run('20260000', '测试管理员', initialHashes.delegateHash, '管理员');
  insert.run('20260001', '测试同学', initialHashes.studentHash, '');
  insert.run('20260002', '李小明', null, '');
  insert.run('20260003', '王小雨', null, '');
  insert.run('20269999', '站点所有者', initialHashes.adminHash, '所有者');
}
// Keep the two staff accounts usable from the front door too, but only rewrite a hash
// when it no longer matches credentials.json (never rotate salts on every start).
// Runs at boot and again whenever credentials.json changes, so an edited password
// cannot leave the roster row accepting the old one.
async function syncStaffPasswords(credentials) {
  for (const [student, password, role] of [
    ['20269999', credentials.adminPassword, 'owner'],
    ['20260000', credentials.delegatePassword, 'delegate'],
  ]) {
    const row = db.prepare('SELECT password FROM roster WHERE student=?').get(student);
    if (!row) continue;
    const [salt, expected] = String(row.password || '').split(':');
    const matches = row.password && salt && expected && await pbkdf2(password, salt) === expected;
    if (!matches) {
      db.prepare('UPDATE roster SET password=? WHERE student=?').run(await hashFor(password, role), student);
      console.log(`已把 ${student} 的密码同步为 credentials.json 中的 ${role === 'owner' ? '站点所有者' : '代理管理员'}密码`);
    }
  }
}
await syncStaffPasswords(initialCredentials);


function hasReturning(sql) {
  return /\bRETURNING\b/i.test(sql);
}

class Statement {
  constructor(sql, params = []) {
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new Statement(this.sql, params);
  }
  async first() {
    const row = db.prepare(this.sql).get(...this.params);
    return row ?? null;
  }
  async all() {
    return { results: db.prepare(this.sql).all(...this.params), success: true, meta: {} };
  }
  async run() {
    const prepared = db.prepare(this.sql);
    if (hasReturning(this.sql)) {
      const results = prepared.all(...this.params);
      const changes = Number(db.prepare('SELECT changes() AS count').get().count);
      const last = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
      return { success: true, results, meta: { changes, last_row_id: last } };
    }
    const result = prepared.run(...this.params);
    return {
      success: true,
      results: [],
      meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
    };
  }
}

const d1 = {
  prepare(sql) {
    return new Statement(sql);
  },
  async batch(statements) {
    const output = [];
    for (const statement of statements) output.push(await statement.run());
    return output;
  },
  async exec(sql) {
    db.exec(sql);
  },
};

const bucket = {
  async put(key, value, options = {}) {
    const target = path.join(r2Dir, key);
    fs.writeFileSync(target, Buffer.from(value));
    fs.writeFileSync(target + '.json', JSON.stringify(options.httpMetadata || {}));
    return { key };
  },
  async get(key) {
    const target = path.join(r2Dir, key);
    if (!fs.existsSync(target)) return null;
    const metaFile = target + '.json';
    const httpMetadata = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
    return { body: new Uint8Array(fs.readFileSync(target)), httpMetadata };
  },
  async delete(key) {
    const target = path.join(r2Dir, key);
    if (fs.existsSync(target)) fs.unlinkSync(target);
    if (fs.existsSync(target + '.json')) fs.unlinkSync(target + '.json');
  },
};

let credentialState = { mtimeMs: -1, credentials: initialCredentials, env: null };
async function currentEnv() {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(credentialsFile).mtimeMs; } catch {}
  if (mtimeMs !== credentialState.mtimeMs) {
    const credentials = readCredentials();
    await syncStaffPasswords(credentials);
    credentialState = {
      mtimeMs,
      credentials,
      env: {
        DB: d1,
        BUCKET: bucket,
        ADMIN_EMAIL: adminEmail,
        ...(dataKey ? { CAMPUS_DATA_KEY: dataKey } : {}),
        CAMPUS_OWNER: JSON.stringify({
          student: '20269999',
          name: '站点所有者',
          adminHash: await hashFor(credentials.adminPassword, 'owner'),
          studentHash: await hashFor(credentials.adminPassword, 'owner'),
        }),
        CAMPUS_DELEGATE: JSON.stringify({ student: '20260000', hash: await hashFor(credentials.delegatePassword, 'delegate') }),
      },
    };
  }
  return credentialState.env;
}

const skipHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

const port = Number(process.env.PORT) || 8787;
const host = process.env.HOST || '0.0.0.0';
const publicOriginFile = path.join(dataDir, 'public-origin.txt');
const configuredOrigin = fs.existsSync(publicOriginFile)
  ? fs.readFileSync(publicOriginFile, 'utf8').trim()
  : (process.env.PUBLIC_ORIGIN || '');

const server = http.createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const forwardedProto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const forwardedHost = String(request.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const proto = forwardedProto || (request.socket.encrypted ? 'https' : 'http');
    const hostHeader = forwardedHost || request.headers.host || `127.0.0.1:${port}`;
    const isLocalHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHeader);
    const normalizeOrigin = value => {
      try { return new URL(value).origin; } catch { return ''; }
    };
    const isTrustedPreview = value => {
      try {
        const url = new URL(value);
        if (url.protocol !== 'https:') return false;
        const name = url.hostname.toLowerCase();
        return name === 'workbuddy.host' || name.endsWith('.workbuddy.host')
          || name === 'workbuddy.cn' || name.endsWith('.workbuddy.cn')
          || name === 'cloudstudio.club' || name.endsWith('.cloudstudio.club');
      } catch { return false; }
    };
    const allowedOrigins = new Set();
    for (const value of [
      configuredOrigin,
      isLocalHost ? `${proto}://${hostHeader}` : '',
      `https://${hostHeader}`,
    ]) {
      const normalized = normalizeOrigin(value);
      if (normalized) allowedOrigins.add(normalized);
    }
    const requestOriginRaw = request.headers.origin;
    const requestOrigin = requestOriginRaw === 'null' ? 'null' : normalizeOrigin(requestOriginRaw);
    const fetchSite = request.headers['sec-fetch-site'];
    const originAllowed = !!requestOrigin && requestOrigin !== 'null'
      && (allowedOrigins.has(requestOrigin) || isTrustedPreview(requestOrigin));
    const nullOriginAllowed = requestOrigin === 'null' && (fetchSite === 'same-origin' || fetchSite === 'same-site');
    const origin = originAllowed
      ? requestOrigin
      : (normalizeOrigin(configuredOrigin) || `${proto}://${hostHeader}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (skipHeaders.has(name.toLowerCase()) || value == null) continue;
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else headers.set(name, value);
    }
    if (process.env.DEV_OWNER === '1') {
      headers.set('oai-authenticated-user-email', adminEmail);
      headers.set('oai-authenticated-user-id', 'dev-owner');
    }
    if (originAllowed) headers.set('Origin', origin);
    else if ((requestOrigin === 'null' && nullOriginAllowed)
      || (!requestOriginRaw && (fetchSite === 'same-origin' || fetchSite === 'same-site'))) {
      headers.set('Origin', origin);
    }
    const fetchRequest = new Request(origin + request.url, {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : body,
    });
    const result = await worker.fetch(fetchRequest, await currentEnv(), {});
    const outputHeaders = {};
    for (const [name, value] of result.headers) outputHeaders[name] = value;
    const cookies = typeof result.headers.getSetCookie === 'function' ? result.headers.getSetCookie() : [];
    if (cookies.length) outputHeaders['set-cookie'] = cookies;
    response.writeHead(result.status, outputHeaders);
    response.end(Buffer.from(await result.arrayBuffer()));
  } catch (error) {
    console.error(error);
    response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Server error: ' + (error?.message || String(error)));
  }
});

server.on('error', error => {
  console.error(`Server failed: ${error.code || error.message}`);
  process.exitCode = 1;
});

server.listen(port, host, () => {
  console.log(`Campus wall server: http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`);
  console.log(`Data directory: ${dataDir}`);
  console.log(`Database: ${dbFile}`);
  console.log(`Credentials: ${credentialsFile} (edit it, then log in again — no restart needed)`);
  if (process.env.HIDE_CREDENTIALS !== '1') {
    console.log(`Delegate admin: 20260000 / ${initialCredentials.delegatePassword}`);
    console.log(`Owner admin: 20269999 / ${initialCredentials.adminPassword}（需平台所有者身份）`);
    console.log(`Test student: 20260001 / ${initialCredentials.studentPassword}`);
  }
});

function shutdown() {
  server.close(() => {
    try { db.close(); } catch {}
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
