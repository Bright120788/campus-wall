#!/usr/bin/env node
// Inspect campus-wall databases and merge accounts/posts additively.
// Usage:
//   node scripts/campus-data.mjs status [--data-dir data]
//   node scripts/campus-data.mjs merge --from data --to .dev            # dry run
//   node scripts/campus-data.mjs merge --from data --to .dev --apply    # writes only the target
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function resolveTarget(value) {
  const absolute = path.resolve(root, value);
  if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) {
    return { dbFile: absolute, dir: path.dirname(absolute), r2: path.dirname(absolute) + path.sep + 'r2' };
  }
  return { dbFile: path.join(absolute, 'campus.db'), dir: absolute, r2: path.join(absolute, 'r2') };
}

function openDatabase(target, writable) {
  if (!fs.existsSync(target.dbFile)) {
    throw new Error('数据库不存在：' + target.dbFile + '（请先运行 node scripts/dev-server.mjs 初始化）');
  }
  return new DatabaseSync(target.dbFile, writable ? {} : { readOnly: true });
}

const hasTable = (db, name) => !!db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name=?").get(name);
const count = (db, sql, ...params) => db.prepare(sql).get(...params);

function printStatus(dirArg) {
  const target = resolveTarget(dirArg || 'data');
  const db = openDatabase(target, false);
  try {
    const instance = hasTable(db, 'site_meta') ? db.prepare("SELECT value FROM site_meta WHERE key='instance'").get()?.value : null;
    const roster = count(db, 'SELECT COUNT(*) AS n FROM roster').n;
    const registered = count(db, 'SELECT COUNT(*) AS n FROM roster WHERE password IS NOT NULL').n;
    const posts = count(db, 'SELECT COUNT(*) AS n FROM posts WHERE deleted_at IS NULL').n;
    const deleted = count(db, 'SELECT COUNT(*) AS n FROM posts WHERE deleted_at IS NOT NULL').n;
    const latest = count(db, 'SELECT MAX(created) AS n FROM posts').n;
    console.log('数据库      ' + target.dbFile);
    console.log('实例编号    ' + (instance || '（尚未生成，首次访问 /api/status 时创建）'));
    console.log('名册账号    ' + roster + ' 个，其中已注册 ' + registered + ' 个');
    console.log('投稿        ' + posts + ' 条可见，' + deleted + ' 条已软删除');
    console.log('最新投稿    ' + (latest ? new Date(latest).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '无'));
    const credentialsFile = path.join(target.dir, 'credentials.json');
    if (fs.existsSync(credentialsFile)) {
      const credentials = JSON.parse(fs.readFileSync(credentialsFile, 'utf8'));
      console.log('管理员密码  ' + (credentials.adminPassword === 'campus1234' ? 'campus1234' : '自定义（见 ' + credentialsFile + '）'));
    } else {
      console.log('管理员密码  未设置（默认 campus1234）');
    }
  } finally {
    db.close();
  }
}

function merge(fromArg, toArg, apply) {
  const source = resolveTarget(fromArg);
  const target = resolveTarget(toArg);
  if (source.dbFile === target.dbFile) throw new Error('源数据库与目标数据库相同');
  const from = openDatabase(source, false);
  const to = openDatabase(target, true);
  const plan = { accounts: [], passwordFills: [], posts: [], comments: [], postLikes: [], commentLikes: [], images: 0 };
  try {
    for (const row of from.prepare('SELECT student,name,password,nickname FROM roster ORDER BY student').all()) {
      const existing = to.prepare('SELECT student,name,password,nickname FROM roster WHERE student=?').get(row.student);
      if (!existing) plan.accounts.push(row);
      else if (!existing.password && row.password) plan.passwordFills.push(row);
    }
    const findPost = to.prepare('SELECT id FROM posts WHERE student=? AND created=? AND body=?');
    for (const post of from.prepare('SELECT * FROM posts ORDER BY id').all()) {
      if (findPost.get(post.student, post.created, post.body)) continue;
      plan.posts.push(post);
      const comments = hasTable(from, 'comments')
        ? from.prepare('SELECT * FROM comments WHERE post=? ORDER BY id').all(post.id)
        : [];
      plan.comments.push(...comments.map(comment => ({ ...comment, post })));
      if (hasTable(from, 'post_likes')) {
        plan.postLikes.push(...from.prepare('SELECT * FROM post_likes WHERE post=?').all(post.id).map(like => ({ ...like, post })));
      }
      plan.commentLikes.push(...comments.flatMap(comment => hasTable(from, 'comment_likes')
        ? from.prepare('SELECT * FROM comment_likes WHERE comment=?').all(comment.id).map(like => ({ ...like, comment }))
        : []));
    }
    console.log('源数据库    ' + source.dbFile);
    console.log('目标数据库  ' + target.dbFile);
    console.log('待新增账号  ' + plan.accounts.length + ' 个' + (plan.accounts.length ? '：' + plan.accounts.map(row => row.student).join(', ') : ''));
    console.log('待补密码    ' + plan.passwordFills.length + ' 个' + (plan.passwordFills.length ? '：' + plan.passwordFills.map(row => row.student).join(', ') : ''));
    console.log('待新增投稿  ' + plan.posts.length + ' 条');
    console.log('待新增评论  ' + plan.comments.length + ' 条');
    console.log('待新增点赞  ' + (plan.postLikes.length + plan.commentLikes.length) + ' 条');
    if (!apply) {
      console.log('\n这是预演，没有写入任何数据。确认无误后加 --apply 执行；只会新增，不会覆盖目标已有账号密码、姓名或投稿。');
      return;
    }
    to.exec('BEGIN');
    try {
      const insertRoster = to.prepare('INSERT INTO roster(student,name,password,nickname) VALUES(?,?,?,?)');
      for (const row of plan.accounts) insertRoster.run(row.student, row.name, row.password, row.nickname);
      const fillPassword = to.prepare('UPDATE roster SET password=? WHERE student=? AND password IS NULL');
      for (const row of plan.passwordFills) fillPassword.run(row.password, row.student);
      const insertPost = to.prepare('INSERT INTO posts(student,anonymous,body,category,created,public_nickname,image_key,deleted_at) VALUES(?,?,?,?,?,?,?,?)');
      const map = new Map();
      for (const post of plan.posts) {
        let imageKey = post.image_key ?? null;
        if (imageKey && fs.existsSync(path.join(source.r2, imageKey))) {
          fs.mkdirSync(target.r2, { recursive: true });
          fs.copyFileSync(path.join(source.r2, imageKey), path.join(target.r2, imageKey));
          const meta = path.join(source.r2, imageKey + '.json');
          if (fs.existsSync(meta)) fs.copyFileSync(meta, path.join(target.r2, imageKey + '.json'));
          plan.images++;
        }
        const result = insertPost.run(post.student, post.anonymous, post.body, post.category, post.created, post.public_nickname ?? null, imageKey, post.deleted_at ?? null);
        map.set(post.id, Number(result.lastInsertRowid));
      }
      const insertComment = to.prepare('INSERT INTO comments(post,student,body,identity,public_nickname,created) VALUES(?,?,?,?,?,?)');
      const commentMap = new Map();
      for (const comment of plan.comments) {
        const result = insertComment.run(map.get(comment.post.id), comment.student, comment.body, comment.identity, comment.public_nickname ?? null, comment.created);
        commentMap.set(comment.id, Number(result.lastInsertRowid));
      }
      const insertPostLike = to.prepare('INSERT OR IGNORE INTO post_likes(post,student) VALUES(?,?)');
      for (const like of plan.postLikes) insertPostLike.run(map.get(like.post.id), like.student);
      const insertCommentLike = to.prepare('INSERT OR IGNORE INTO comment_likes(comment,student) VALUES(?,?)');
      for (const like of plan.commentLikes) insertCommentLike.run(commentMap.get(like.comment.id), like.student);
      to.exec('COMMIT');
    } catch (error) {
      to.exec('ROLLBACK');
      throw error;
    }
    console.log('\n已写入：账号 ' + plan.accounts.length + '，补密码 ' + plan.passwordFills.length + '，投稿 ' + plan.posts.length + '，评论 ' + plan.comments.length + '，图片 ' + plan.images + '。');
    console.log('私信与反馈记录不会自动合并；目标库原有数据未被修改或删除。');
  } finally {
    from.close();
    to.close();
  }
}

const { flags, positional } = parseArgs(process.argv.slice(2));
const command = positional[0];
try {
  if (command === 'status') printStatus(flags['data-dir'] || flags.dir || positional[1]);
  else if (command === 'merge') {
    if (!flags.from || !flags.to) throw new Error('用法：node scripts/campus-data.mjs merge --from <源数据目录> --to <目标数据目录> [--apply]');
    merge(flags.from, flags.to, flags.apply === true || flags.apply === 'true');
  } else {
    console.log('用法：\n  node scripts/campus-data.mjs status [--data-dir data]\n  node scripts/campus-data.mjs merge --from data --to .dev [--apply]');
    process.exitCode = command ? 1 : 0;
  }
} catch (error) {
  console.error('错误：' + (error?.message || error));
  process.exitCode = 1;
}
