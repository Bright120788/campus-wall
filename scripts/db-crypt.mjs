#!/usr/bin/env node
// 字段级加密工具：生成密钥、查看加密状态、把已有明文姓名加密、临时解密排查。
//
//   node scripts/db-crypt.mjs key                 # 生成 32 字节密钥写入 <data>/data-key.txt
//   node scripts/db-crypt.mjs status              # 统计名册里密文/明文条数
//   node scripts/db-crypt.mjs encrypt             # 把历史明文姓名升级为密文（可重复执行）
//   node scripts/db-crypt.mjs decrypt --yes       # 把密文还原为明文（仅用于本地排查）
//
// 注意：encrypt / decrypt 会直接改数据库文件，运行前请先停掉 dev-server 并做好备份
// （node scripts/export-backup.mjs）。密钥丢失后密文无法恢复，data-key.txt 必须单独妥善保存。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AAD = Buffer.from('campus-wall');
const FIELDS = [
  ['roster', 'name'],
  ['roster_reports', 'name'],
  ['roster_report_approvals', 'name'],
  ['password_resets', 'name'],
];

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const [name, inline] = arg.slice(2).split('=');
    if (inline !== undefined) flags[name] = inline;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[name] = argv[++i];
    else flags[name] = true;
  }
  return { flags, positional };
}

function dataDir(flags) {
  if (flags['data-dir']) return path.resolve(root, String(flags['data-dir']));
  if (process.env.CAMPUS_DATA_DIR) return path.resolve(root, process.env.CAMPUS_DATA_DIR);
  const pointer = path.join(root, '.campus-data-dir');
  if (fs.existsSync(pointer)) return path.resolve(root, fs.readFileSync(pointer, 'utf8').trim());
  return path.join(root, 'data');
}

const seal = (key, value) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const body = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return 'enc:v1:' + iv.toString('hex') + ':' + body.toString('hex');
};

const open = (key, value) => {
  const [, , iv, body] = value.split(':');
  const bytes = Buffer.from(body, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'));
  decipher.setAAD(AAD);
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString('utf8');
};

const nameHash = (key, name) => createHmac('sha256', key).update('name:' + String(name).trim().replace(/\s+/g, ' ')).digest('hex');
const isSealed = value => typeof value === 'string' && value.startsWith('enc:v1:');

function loadKey(dir, { required = true } = {}) {
  const fromEnv = (process.env.CAMPUS_DATA_KEY || '').trim();
  const raw = fromEnv || (() => {
    try { return fs.readFileSync(path.join(dir, 'data-key.txt'), 'utf8').trim(); } catch { return ''; }
  })();
  if (!raw) {
    if (required) throw new Error('缺少密钥：先运行 node scripts/db-crypt.mjs key，或设置 CAMPUS_DATA_KEY');
    return null;
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('密钥必须是 32 字节的 base64');
  return key;
}

const { flags } = parseArgs(process.argv.slice(2));
const command = process.argv[2];
const dir = dataDir(flags);
const dbFile = path.join(dir, 'campus.db');
const keyFile = path.join(dir, 'data-key.txt');

if (command === 'key') {
  if (fs.existsSync(keyFile) && !flags.force) {
    console.log('密钥已存在：' + keyFile + '（需要覆盖请加 --force）');
    process.exit(0);
  }
  const key = randomBytes(32).toString('base64');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keyFile, key + '\n', { mode: 0o600 });
  console.log('已生成密钥：' + keyFile);
  console.log('部署时把它设为环境变量 CAMPUS_DATA_KEY（内容：' + key + '）');
  console.log('提醒：密钥丢失后已加密的数据无法恢复，请与数据库分开保存。');
  process.exit(0);
}

if (!fs.existsSync(dbFile)) {
  console.error('数据库不存在：' + dbFile + '（先运行 npm start 初始化）');
  process.exit(1);
}

if (command === 'status') {
  const key = loadKey(dir, { required: false });
  const db = new DatabaseSync(dbFile, { readOnly: true });
  for (const [table, column] of FIELDS) {
    let rows;
    try { rows = db.prepare(`SELECT ${column} AS value FROM ${table}`).all(); } catch { continue; }
    const sealed = rows.filter(row => isSealed(row.value)).length;
    console.log(`${table}.${column}: 密文 ${sealed} 条，明文 ${rows.length - sealed} 条`);
  }
  console.log('密钥：' + (key ? '已配置' : '未配置' + (fs.existsSync(keyFile) ? '（文件存在但读取失败）' : '（' + keyFile + ' 不存在）')));
  db.close();
  process.exit(0);
}

if (command !== 'encrypt' && command !== 'decrypt') {
  console.error('用法: node scripts/db-crypt.mjs key|status|encrypt|decrypt [--yes] [--data-dir data]');
  process.exit(2);
}

const key = loadKey(dir);
if (command === 'decrypt' && !flags.yes) {
  console.error('decrypt 会把密文还原成明文，确认请加 --yes');
  process.exit(2);
}

const db = new DatabaseSync(dbFile);
let changed = 0;
try {
  db.exec('BEGIN');
  for (const [table, column] of FIELDS) {
    let rows;
    try { rows = db.prepare(`SELECT rowid AS rid,${column} AS value FROM ${table}`).all(); } catch { continue; }
    const hasHash = (() => { try { db.prepare(`SELECT name_hash FROM ${table} LIMIT 1`).get(); return true; } catch { return false; } })();
    const update = hasHash ? db.prepare(`UPDATE ${table} SET ${column}=?, name_hash=? WHERE rowid=?`) : db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`);
    for (const row of rows) {
      if (row.value === null || row.value === undefined) continue;
      if (command === 'encrypt') {
        if (isSealed(row.value)) continue;
        const value = seal(key, row.value);
        if (hasHash) update.run(value, nameHash(key, row.value), row.rid); else update.run(value, row.rid);
        changed += 1;
      } else {
        if (!isSealed(row.value)) continue;
        const value = open(key, row.value);
        if (hasHash) update.run(value, null, row.rid); else update.run(value, row.rid);
        changed += 1;
      }
    }
  }
  db.exec('COMMIT');
} catch (error) {
  try { db.exec('ROLLBACK'); } catch {}
  console.error('处理失败，未写入任何改动：' + (error?.message || error));
  process.exit(1);
} finally {
  db.close();
}
console.log((command === 'encrypt' ? '已加密 ' : '已解密 ') + changed + ' 条记录（' + dir + '）');
