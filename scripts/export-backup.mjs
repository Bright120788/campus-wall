// Export the complete site content (accounts, posts, comments, likes, messages,
// stickers, admin records) plus every uploaded image into a local folder.
// Read-only: it never writes to the server. Use it before any migration or refactor.
//
//   node scripts/export-backup.mjs --base https://<site> --student <管理员学号> --password <密码>
//   node scripts/export-backup.mjs --base https://<site> --sharecode <分享码> --student ... --password ...
//
// Options: --out <目录> (默认 backups/<时间戳>), --no-media (只导出 JSON), --view admin|student.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

function argument(name, fallback = '') {
  const index = process.argv.indexOf('--' + name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) return true;
  return value;
}

const base = String(argument('base')).replace(/\/+$/, '');
const student = String(argument('student'));
const password = String(argument('password'));
const sharecode = String(argument('sharecode', ''));
const view = String(argument('view', 'admin'));
const withMedia = !argument('no-media', false);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve(String(argument('out', path.join('backups', stamp))));

if (!base.startsWith('http') || !student || !password) {
  console.error('用法: node scripts/export-backup.mjs --base <站点地址> --student <学号> --password <密码> [--sharecode <分享码>] [--out <目录>] [--no-media]');
  process.exit(2);
}

const jar = new Map();
function absorb(response) {
  for (const cookie of response.headers.getSetCookie?.() ?? []) {
    const [pair] = cookie.split(';');
    const at = pair.indexOf('=');
    if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
}
const cookieHeader = () => [...jar].map(([key, value]) => key + '=' + value).join('; ');

async function request(pathname, init = {}) {
  const headers = new Headers(init.headers || {});
  const cookie = cookieHeader();
  if (cookie) headers.set('Cookie', cookie);
  const response = await fetch(base + pathname, { ...init, headers, redirect: 'follow' });
  absorb(response);
  return response;
}

async function readJson(response, what) {
  const type = response.headers.get('Content-Type') || '';
  if (!type.includes('application/json')) {
    throw new Error(what + ' 返回的不是 JSON（HTTP ' + response.status + '），请确认地址与分享码');
  }
  return response.json();
}

async function main() {
  // Some hosting gateways only expose the app after the share link has been opened once.
  if (sharecode) {
    const landing = await request('/?sharecode=' + encodeURIComponent(sharecode), { headers: { Accept: 'text/html' } });
    absorb(landing);
    console.log('已通过分享码打开站点：' + landing.status);
  }

  const login = await request('/api/login', {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-Campus-View': view },
    body: JSON.stringify({ student, password }),
  });
  const loginResult = await readJson(login, '登录');
  if (!login.ok || !loginResult.admin) {
    throw new Error('后台登录失败：' + (loginResult.error || 'HTTP ' + login.status));
  }

  const token = loginResult.adminSession || loginResult.session;
  async function adminGet(pathname) {
    const first = await request(pathname);
    if (first.status !== 401 || !token) return first;
    return request(pathname, { headers: { 'X-Campus-Token': token } });
  }

  const dump = await adminGet('/api/admin/export');
  const data = await readJson(dump, '导出');
  if (!dump.ok) throw new Error('导出失败：' + (data.error || 'HTTP ' + dump.status));

  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'data.json'), JSON.stringify(data, null, 2));
  const counts = Object.entries(data.tables).map(([table, rows]) => table + '=' + rows.length).join(' ');
  console.log('已写入 ' + path.join(outDir, 'data.json'));
  console.log('数据表：' + counts);

  if (withMedia) {
    const mediaDir = path.join(outDir, 'media');
    await mkdir(mediaDir, { recursive: true });
    const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
    let saved = 0, missing = 0;
    for (const item of data.media) {
      const response = await adminGet('/api/admin/export/media?key=' + encodeURIComponent(item.key));
      if (!response.ok) {
        missing += 1;
        console.warn('图片缺失：' + item.key + '（HTTP ' + response.status + '）');
        continue;
      }
      const type = (response.headers.get('Content-Type') || '').toLowerCase();
      const extension = extensions[type.split(';')[0].trim()] || 'bin';
      const bytes = Buffer.from(await response.arrayBuffer());
      await writeFile(path.join(mediaDir, item.kind + '-' + item.id + '.' + extension), bytes);
      saved += 1;
    }
    console.log('图片：已保存 ' + saved + ' 个' + (missing ? '，缺失 ' + missing + ' 个' : ''));
  }
  console.log('备份完成：' + outDir);
}

main().catch(error => {
  console.error('备份失败：' + (error && error.message ? error.message : error));
  process.exit(1);
});
