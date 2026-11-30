// Cross-platform equivalent of build.sh; no dependencies required.
import { readFile, writeFile, mkdir, copyFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = path.join(root, 'dist');
for (const directory of ['server', '.openai', 'drizzle']) {
  await mkdir(path.join(dist, directory), { recursive: true });
}
const ui = await readFile(path.join(root, 'ui.mjs'), 'utf8');
const worker = await readFile(path.join(root, 'worker.mjs'), 'utf8');
const entry = path.join(dist, 'server', 'index.js');
await writeFile(entry, ui + '\n' + worker.replace(/^import[^\n]+\r?\n/, ''), 'utf8');
await copyFile(path.join(root, '.openai', 'hosting.json'), path.join(dist, '.openai', 'hosting.json'));
for (const name of await readdir(path.join(root, 'drizzle'))) {
  if (name.endsWith('.sql')) await copyFile(path.join(root, 'drizzle', name), path.join(dist, 'drizzle', name));
}
const checked = spawnSync(process.execPath, ['--check', entry], { stdio:'inherit' });
if (checked.error) throw checked.error;
if (checked.status !== 0) process.exit(checked.status || 1);

// 前后端分离产物：同一份前端资源也单独落盘，便于放到任意静态托管/CDN；
// Worker 仍内嵌一份，保证单文件部署时无需额外绑定。
const { page, style, client, schoolMark } = await import(new URL('../ui.mjs', import.meta.url));
const publicDir = path.join(dist, 'public');
await mkdir(publicDir, { recursive: true });
await writeFile(path.join(publicDir, 'index.html'), page, 'utf8');
await writeFile(path.join(publicDir, 'style.css'), style, 'utf8');
await writeFile(path.join(publicDir, 'app.js'), client, 'utf8');
await writeFile(path.join(publicDir, 'school-mark.png'), schoolMark);
console.log('Built dist/server/index.js with hosting config and database migrations.');
console.log('Built dist/public/{index.html,style.css,app.js,school-mark.png} for static hosting.');
