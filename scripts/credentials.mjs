#!/usr/bin/env node
// Print the credentials in effect locally, or generate environment hashes for a hosted deployment.
// Usage:
//   node scripts/credentials.mjs show [--data-dir data]
//   node scripts/credentials.mjs hash --password campus1234 [--student 20269999] [--delegate 20260000]
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
async function pbkdf2(password, salt) {
  const key = await webcrypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await webcrypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: 100000 }, key, 256);
  return hex(bits);
}
async function makeHash(password) {
  const salt = hex(webcrypto.getRandomValues(new Uint8Array(32)));
  return salt + ':' + await pbkdf2(password, salt);
}

const args = process.argv.slice(2);
const flags = {};
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith('--')) continue;
  const [name, inline] = args[i].slice(2).split('=');
  flags[name] = inline ?? (args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : true);
}

if (args[0] === 'hash') {
  const password = typeof flags.password === 'string' ? flags.password : '';
  if (password.length < 8 || password.length > 128) {
    console.error('密码需为 8 至 128 个字符：node scripts/credentials.mjs hash --password <密码>');
    process.exit(1);
  }
  const student = flags.student || '20269999';
  const delegate = flags.delegate || '20260000';
  const adminHash = await makeHash(password);
  const delegateHash = await makeHash(password);
  console.log('把下面两行粘贴到部署平台的环境变量（值中的哈希已包含随机盐，只在生成时出现一次）：\n');
  console.log('CAMPUS_OWNER=' + JSON.stringify({ student, name: '站点所有者', adminHash, studentHash: adminHash }));
  console.log('CAMPUS_DELEGATE=' + JSON.stringify({ student: delegate, hash: delegateHash }));
  console.log('\nADMIN_EMAIL 必须是站点所有者平台账号的已验证邮箱；所有者后台登录仍需平台身份。');
} else if (args[0] === 'show' || !args[0]) {
  const dataDir = path.resolve(root, flags['data-dir'] || flags.dir || fs.readFileSync(path.join(root, '.campus-data-dir'), 'utf8').trim());
  const file = path.join(dataDir, 'credentials.json');
  if (!fs.existsSync(file)) {
    console.log('未找到 ' + file + '；本地服务会使用默认密码 campus1234。');
  } else {
    const credentials = JSON.parse(fs.readFileSync(file, 'utf8'));
    console.log('凭据文件      ' + file);
    console.log('代理管理员    20260000 / ' + credentials.delegatePassword);
    console.log('站点所有者    20269999 / ' + credentials.adminPassword + '（后台还需平台所有者身份）');
    console.log('测试学生      20260001 / ' + credentials.studentPassword);
    console.log('\n修改该文件后无需重启，下一次登录即生效；为线上环境生成哈希请用：');
    console.log('node scripts/credentials.mjs hash --password <密码>');
  }
} else {
  console.log('用法：\n  node scripts/credentials.mjs show [--data-dir data]\n  node scripts/credentials.mjs hash --password <密码> [--student 20269999] [--delegate 20260000]');
  process.exitCode = 1;
}
