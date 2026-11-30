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
console.log('Built dist/server/index.js with hosting config and database migrations.');
