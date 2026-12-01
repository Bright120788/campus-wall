import { DatabaseSync } from 'node:sqlite';
import { webcrypto } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

export async function createSessionFixture() {
const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys=ON');
const migrations = new URL('../drizzle/', import.meta.url);
for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
  db.exec(await readFile(new URL(name, migrations), 'utf8'));
}
class Statement {
  constructor(sql, params = []) { this.sql = sql; this.params = params; }
  bind(...params) { return new Statement(this.sql, params); }
  async first() { return db.prepare(this.sql).get(...this.params) ?? null; }
  async all() { return { success:true, results:db.prepare(this.sql).all(...this.params), meta:{} }; }
  async run() {
    const prepared = db.prepare(this.sql);
    if (/\bRETURNING\b/i.test(this.sql)) {
      const results = prepared.all(...this.params);
      return {success:true, results, meta:{changes:Number(db.prepare('SELECT changes() AS n').get().n), last_row_id:Number(db.prepare('SELECT last_insert_rowid() AS n').get().n)}};
    }
    const result = prepared.run(...this.params);
    return {success:true, results:[], meta:{changes:Number(result.changes), last_row_id:Number(result.lastInsertRowid)}};
  }
}
const objects = new Map();
const password = 'session-fixture-password';
const salt = 'fixture-salt';
const key = await webcrypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
const bits = await webcrypto.subtle.deriveBits({name:'PBKDF2', hash:'SHA-256', salt:new TextEncoder().encode(salt), iterations:100000}, key, 256);
const stored = salt + ':' + Buffer.from(bits).toString('hex');
for (const [student,name] of [['s1','Student One'],['s2','Student Two'],['delegate','Delegate'],['owner','Owner']]) {
  db.prepare('INSERT INTO roster(student,name,password) VALUES(?,?,?)').run(student,name,stored);
}
const env = {
  DB:{prepare:sql => new Statement(sql), async batch(statements) {
    db.exec('BEGIN');
    try { const results=[]; for (const statement of statements) results.push(await statement.run()); db.exec('COMMIT'); return results; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }},
  BUCKET:{async put(key,bytes,options) { objects.set(key,{bytes:new Uint8Array(bytes),httpMetadata:options.httpMetadata}); },
    async get(key) { const object=objects.get(key); return object ? {body:object.bytes.slice(),httpMetadata:object.httpMetadata} : null; },
    async delete(key) { objects.delete(key); }},
  ADMIN_EMAIL:'owner@example.test',
  // 32-byte key so the suite exercises real AES-GCM encryption and the name blind index.
  CAMPUS_DATA_KEY:Buffer.from('campus-wall-fixture-test-key-32b').toString('base64'),
  // 自动升级历史明文会干扰下面的逐条断言，测试里显式关闭、在专门用例中再打开。
  CAMPUS_AUTO_SEAL:'off',
  CAMPUS_OWNER:JSON.stringify({student:'owner',name:'Owner',adminHash:stored,studentHash:stored}),
  CAMPUS_DELEGATE:JSON.stringify({student:'delegate',hash:stored}),
};
return { db, env, objects, password, close: () => db.close() };
}
