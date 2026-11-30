// Push the current branch and open (optionally merge) a pull request.
//
//   node scripts/pr.mjs "标题" [--body "说明"] [--no-merge] [--draft]
//
// Credentials come from the git credential helper that already authorised
// `git push`; nothing is written to disk and no token is printed.

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const argv = process.argv.slice(2);
const title = argv[0];
if (!title || title.startsWith('--')) {
  console.error('用法: node scripts/pr.mjs "PR 标题" [--body "说明"] [--no-merge] [--draft]');
  process.exit(1);
}
const flag = name => argv.includes('--' + name);
const value = name => {
  const index = argv.indexOf('--' + name);
  return index > -1 ? argv[index + 1] : undefined;
};
const body = value('body') || '';
const draft = flag('draft');
const merge = !flag('no-merge');

function git(args, options = {}) {
  const result = spawnSync('git', args, { encoding: 'utf8', ...options });
  if (result.status !== 0 && !options.allowFailure) {
    console.error(`git ${args.join(' ')} 失败:\n${result.stderr || result.stdout}`);
    process.exit(1);
  }
  return (result.stdout || '').trim();
}

const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
if (branch === 'HEAD') fail('当前处于分离 HEAD 状态，请先切回分支。');
if (branch === 'main') fail('当前在 main 分支。请先新建分支提交改动，例如：git switch -c feat/说明');

function fail(message) {
  console.error(message);
  process.exit(1);
}

const remoteUrl = git(['remote', 'get-url', 'origin'], { allowFailure: true });
const match = remoteUrl.match(/github\.com[:/]+([^/]+)\/([^/.]+?)(?:\.git)?$/i);
if (!match) fail('origin 不是 GitHub 仓库：' + remoteUrl);
const [, owner, repo] = match;

function credential() {
  const request = `protocol=https\nhost=github.com\nusername=${owner}\n\n`;
  const helpers = [];
  const configured = git(['config', '--get', 'credential.helper'], { allowFailure: true });
  if (configured === 'manager') {
    const execPath = git(['--exec-path'], { allowFailure: true });
    if (execPath) helpers.push([join(dirname(dirname(execPath)), 'bin', 'git-credential-manager.exe'), ['get']]);
  }
  helpers.push(['git', ['credential', 'fill']]);
  for (const [command, args] of helpers) {
    const result = spawnSync(command, args, { input: request, encoding: 'utf8' });
    const line = (result.stdout || '').split('\n').find(entry => entry.startsWith('password='));
    if (line && line.length > 9) return line.slice('password='.length).trim();
  }
  fail('未找到 GitHub 凭据，请先执行一次 git push 完成登录。');
}

const token = credential();
async function api(path, init = {}) {
  const response = await fetch('https://api.github.com' + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'campus-wall',
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) fail(`GitHub API ${response.status}: ${data.message || text}`);
  return data;
}

const status = git(['status', '--porcelain']);
if (status) console.warn('提示：工作区还有未提交的改动，本次 PR 只包含已提交的内容。');

console.log(`→ 推送 ${branch}`);
git(['push', '-u', 'origin', branch], { stdio: 'inherit' });
const head = git(['rev-parse', 'HEAD']);
const base = 'main';

const existing = await api(`/repos/${owner}/${repo}/pulls?head=${owner}:${branch}&state=open`);
let pull = existing[0];
if (pull) {
  console.log(`→ 已有 PR #${pull.number}，已更新分支`);
} else {
  pull = await api(`/repos/${owner}/${repo}/pulls`, {
    method: 'POST',
    body: JSON.stringify({ title, body, head: branch, base, draft }),
  });
  console.log(`→ 新建 PR #${pull.number}`);
}
console.log(pull.html_url);

if (!merge) {
  console.log('（已跳过合并，等待人工评审）');
  process.exit(0);
}

// A commit with no CI configured reports state "pending" with zero statuses,
// which would otherwise stall the merge for the whole polling window.
async function checksState() {
  const combined = await api(`/repos/${owner}/${repo}/commits/${head}/status`);
  const runs = await api(`/repos/${owner}/${repo}/commits/${head}/check-runs`);
  const total = (combined.total_count || 0) + (runs.total_count || 0);
  if (!total) return 'none';
  return combined.state === 'pending' || runs.check_runs?.some(run => run.status !== 'completed') ? 'pending' : combined.state;
}

if (await checksState() === 'pending') {
  console.log('→ 有检查正在运行，等待结果…');
  for (let i = 0; i < 60; i++) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    if (await checksState() !== 'pending') break;
  }
}

const merged = await api(`/repos/${owner}/${repo}/pulls/${pull.number}/merge`, {
  method: 'PUT',
  body: JSON.stringify({
    merge_method: 'squash',
    commit_title: `${title} (#${pull.number})`,
  }),
});
if (!merged.merged) {
  console.error('合并未完成：' + (merged.message || '请到网页上查看冲突。'));
  process.exit(1);
}
console.log(`✓ 已合并到 ${base}：${merged.sha.slice(0, 7)}`);
console.log(`  本地同步：git switch ${base} && git pull`);
