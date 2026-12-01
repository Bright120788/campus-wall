import { page, style, client, schoolMark } from './ui.mjs';

const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const digest = async value => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
const clean = (value, max) => typeof value === 'string' && value.trim().length <= max ? value.trim() : '';
// HttpOnly so a script can never read the session; Secure only over https so local
// development over http still stores the cookie; Lax keeps the cookie on normal
// navigations (Strict dropped it for visitors arriving from an external link).
const cookieOptions = secure => 'Path=/; HttpOnly; ' + (secure ? 'Secure; ' : '') + 'SameSite=Lax';
const sessionTime = 7 * 86400;
const adminTime = 8 * 3600;
const stickerAge = 86400000;
const imageLimit = 3 * 1024 * 1024;
const emptyHash = '0'.repeat(64) + ':' + '0'.repeat(64);
const setSession = (key, value, seconds, secure = true) => key + '=' + value + '; Max-Age=' + seconds + '; ' + cookieOptions(secure);
function json(data, status = 200, headers = {}) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('Cache-Control', 'no-store');
  return Response.json(data, { status, headers: responseHeaders });
}
const error = (message, status = 400) => json({ error: message }, status);
let autoSealed = null;
const assets = {
  '/': [page, 'text/html'],
  '/admin': [page, 'text/html'],
  '/school-mark.png': [schoolMark, 'image/png'],
  '/style.css': [style, 'text/css'],
  '/app.js': [client, 'text/javascript'],
};

// Content tag for conditional GETs; computed once per isolate, not per request.
const assetTags = new Map();
async function assetTag(path, body) {
  if (!assetTags.has(path)) {
    const bytes = typeof body === 'string' ? encoder.encode(body) : body;
    assetTags.set(path, '"' + hex(await crypto.subtle.digest('SHA-256', bytes)).slice(0, 16) + '"');
  }
  return assetTags.get(path);
}

async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: 100000 }, key, 256);
  return hex(bits);
}

function equal(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

// ── 字段级加密 ────────────────────────────────────────────────────────────
// 姓名等个人文本以 AES-256-GCM 密文存储，格式 "enc:v1:<iv>:<密文>"，密钥只在
// CAMPUS_DATA_KEY（base64，32 字节）里，不随数据库导出，因此拿到数据库副本也读不出姓名。
// 需要精确比对的场景（注册、找回密码）用带密钥的 HMAC 盲索引 name_hash，
// 数据库里从不出现明文姓名。未配置密钥时所有函数原样返回，旧库照常工作。
const subtles = new Map();
const base64Bytes = value => Uint8Array.from(atob(String(value).trim()), c => c.charCodeAt(0));
async function subtleFor(env, usage) {
  const raw = env?.CAMPUS_DATA_KEY;
  if (!raw) return null;
  const cacheKey = usage + ':' + raw;
  if (subtles.has(cacheKey)) return subtles.get(cacheKey);
  const bytes = base64Bytes(raw);
  if (bytes.length !== 32) throw new Error('CAMPUS_DATA_KEY 必须是 32 字节的 base64');
  const algorithm = usage === 'sign' ? { name: 'HMAC', hash: 'SHA-256' } : { name: 'AES-GCM' };
  const promise = crypto.subtle.importKey('raw', bytes, algorithm, false, [usage]);
  subtles.set(cacheKey, promise);
  return promise;
}
const hexBytes = text => Uint8Array.from(text.match(/../g) ?? [], h => parseInt(h, 16));
async function sealText(env, value) {
  if (value === null || value === undefined || value === '') return value;
  const key = await subtleFor(env, 'encrypt');
  if (!key) return value;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode('campus-wall') }, key, encoder.encode(String(value)));
  return 'enc:v1:' + hex(iv) + ':' + hex(sealed);
}
async function openText(env, value) {
  if (typeof value !== 'string' || !value.startsWith('enc:v1:')) return value;
  const key = await subtleFor(env, 'decrypt');
  if (!key) throw new Error('数据已加密，但当前环境缺少 CAMPUS_DATA_KEY，无法解密');
  const [, , iv, body] = value.split(':');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: hexBytes(iv), additionalData: encoder.encode('campus-wall') }, key, hexBytes(body));
  return new TextDecoder().decode(plain);
}
const normalizeName = name => String(name).trim().replace(/\s+/g, ' ');
async function nameHash(env, name) {
  if (!env?.CAMPUS_DATA_KEY || !name) return null;
  const key = await subtleFor(env, 'sign');
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode('name:' + normalizeName(name))));
}
// Decrypt every listed text field of one row / a page of rows, leaving the SQL untouched.
async function openFields(env, row, fields = ['name']) {
  for (const field of fields) {
    if (typeof row?.[field] === 'string') row[field] = await openText(env, row[field]);
  }
  return row;
}
const openRows = (env, rows, fields) => Promise.all(rows.map(row => openFields(env, row, fields)));

async function readBody(request, limit) {
  if (Number(request.headers.get('Content-Length')) > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let size = 0;
  let body = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return body + decoder.decode();
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(value, { stream: true });
  }
}

function identifyImage(value) {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(imageLimit / 3)) return null;
  let binary;
  try { binary = atob(value); } catch { return null; }
  if (!binary.length || binary.length > imageLimit) return null;
  let type;
  if (binary.startsWith('\x89PNG\r\n\x1a\n')) type = 'image/png';
  else if (binary.startsWith('\xff\xd8\xff')) type = 'image/jpeg';
  else if (binary.startsWith('GIF87a') || binary.startsWith('GIF89a')) type = 'image/gif';
  else if (binary.startsWith('RIFF') && binary.slice(8, 12) === 'WEBP') type = 'image/webp';
  return type ? { type, bytes: Uint8Array.from(binary, character => character.charCodeAt(0)) } : null;
}

async function saveImage(bucket, image, insert) {
  const key = random();
  await bucket.put(key, image.bytes, { httpMetadata: { contentType: image.type } });
  const result = await insert(key).run();
  if (result.meta.changes === 1) return true;
  await bucket.delete(key);
  return false;
}

const commentFields = `c.id,c.body,c.created,
  CASE c.identity WHEN 'named' THEN r.name WHEN 'nickname' THEN c.public_nickname END AS author,
  (SELECT COUNT(*) FROM comment_likes WHERE comment=c.id) AS likes,
  EXISTS (SELECT 1 FROM comment_likes WHERE comment=c.id AND student=?) AS liked`;

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const secureCookies = url.protocol === 'https:';
  if (request.method === 'GET' && Object.hasOwn(assets, path)) {
    const [body, type] = assets[path];
    const headers = new Headers({
      'Content-Type': type === 'image/png' ? type : type + '; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'",
    });
    // The page is composed from live data, so it must never be replayed from cache.
    // Styles, scripts and the logo are immutable per deploy: hand out an ETag and let
    // the browser revalidate cheaply (304) instead of re-downloading on every visit.
    if (type === 'text/html') {
      headers.set('Cache-Control', 'no-store');
    } else {
      headers.set('Cache-Control', 'no-cache');
      const tag = await assetTag(path, body);
      headers.set('ETag', tag);
      const ifNoneMatch = request.headers.get('If-None-Match') || '';
      if (ifNoneMatch.split(',').some(value => value.trim() === tag)) return new Response(null, { status: 304, headers });
    }
    return new Response(body, { headers });
  }
  if (!path.startsWith('/api/')) return error('页面不存在', 404);
  const write = request.method === 'POST';
  if (!write && request.method !== 'GET') return error('请求方式无效', 405);
  if (write && (request.headers.get('Origin') !== url.origin || !request.headers.get('Content-Type')?.startsWith('application/json'))) {
    return error('请求来源无效', 403);
  }
  const view = request.headers.get('X-Campus-View');
  const db = env.DB;
  const stmt = (sql, ...params) => db.prepare(sql).bind(...params);
  const now = Date.now();
  const cookieSession = request.headers.get('Cookie')?.match(/(?:^|;\s*)campus_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  const cookieAdmin = request.headers.get('Cookie')?.match(/(?:^|;\s*)campus_admin=([a-f0-9]{64})(?:;|$)/)?.[1];
  // A hosting gateway may replace Authorization and retain an old cookie.
  // Authorization is therefore only an app credential when it has our token shape;
  // anything else is the platform's own identity header and must be ignored, never
  // rejected — the gateway injects it on every request, public ones included.
  const headerToken = request.headers.get('X-Campus-Token');
  const authorization = (request.headers.get('Authorization') || '').trim();
  const bearer = /^Bearer\s+([a-f0-9]{64})$/i.exec(authorization)?.[1];
  // X-Campus-Token is ours alone: a malformed value fails closed instead of falling
  // back to a cookie that could silently authenticate another account.
  if (headerToken !== null && !/^[a-f0-9]{64}$/.test(headerToken)) return error('登录凭证无效，请重新登录', 401);
  const portableToken = headerToken !== null ? headerToken : bearer;

  const token = view === 'admin' ? undefined : portableToken ?? cookieSession;
  const tokenHash = token && await digest(token);
  const account = tokenHash && await stmt('SELECT r.student,r.name,r.nickname FROM sessions s JOIN roster r ON r.student=s.student WHERE s.token=? AND s.expires>?', tokenHash, now).first();
  const email = request.headers.get('oai-authenticated-user-email');
  const platformIdentity = request.headers.get('oai-authenticated-user-id');
  const owner = !!(env.ADMIN_EMAIL && email && platformIdentity && email.toLowerCase() === env.ADMIN_EMAIL.trim().toLowerCase());
  const adminToken = view === 'student' ? undefined : portableToken ?? cookieAdmin;
  const delegate = env.CAMPUS_DELEGATE ? JSON.parse(env.CAMPUS_DELEGATE) : null;
  const adminHash = adminToken && await digest(adminToken);
  const adminSession = view !== 'student' && adminHash && await stmt(
    'SELECT delegate FROM admin_sessions WHERE token=? AND expires>? AND ((delegate IS NULL AND ?=1) OR (delegate=? AND NOT EXISTS (SELECT 1 FROM revoked_admins WHERE student=admin_sessions.delegate)))',
    adminHash, now, +owner, delegate?.student ?? ''
  ).first();
  const admin = !!adminSession;
  const ownerAdmin = admin && adminSession.delegate === null && owner;
  const delegateAdmin = admin && adminSession.delegate !== null;
  const profile = account
    ? { name: await openText(env, account.name), nickname: account.nickname }
    : null;

  // A password changed from the site itself wins over the configured hash, so the
  // publicly known starter password can be retired without redeploying.
  async function staffCredential(role) {
    try {
      return (await stmt('SELECT hash FROM staff_credentials WHERE role=?', role).first())?.hash ?? null;
    } catch {
      // Databases that have not applied migration 0015 keep using the configured hash.
      return null;
    }
  }

  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For')?.split(',')[0].trim() || 'local';
  const maskedIp = async () => (await digest('ip:' + ip)).slice(0, 16);

  // Fixed-window counters kept in the shared attempts table: one round trip, works on
  // D1, and enough to blunt floods and accidental loops. The regression suite sets
  // CAMPUS_RATE_LIMIT=off and then raises a single limit to prove the 429 path.
  async function allow(name, limit, windowMs, subject = account?.student || 'ip:' + ip) {
    if (env.CAMPUS_RATE_LIMIT === 'off') return true;
    const override = Number(env['CAMPUS_RATE_' + name.toUpperCase()]);
    if (Number.isFinite(override) && override > 0) limit = override;
    const window = Math.floor(now / windowMs);
    const bucket = await digest(name + ':' + subject + ':' + window);
    const row = await stmt(
      'INSERT INTO attempts(bucket,count,expires) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count',
      bucket, (window + 1) * windowMs
    ).first();
    return (row?.count ?? 0) <= limit;
  }

  // Security-relevant events only: who did what, from where, and whether it worked.
  // Message bodies and passwords never enter this table.
  async function audit(action, outcome = 'ok', target = null, detail = null, actor = null) {
    try {
      await stmt(
        'INSERT INTO audit_log(at,actor,role,action,target,outcome,ip,detail) VALUES(?,?,?,?,?,?,?,?)',
        now,
        actor ?? account?.student ?? adminSession?.delegate ?? (owner ? 'owner' : null),
        admin ? 'admin' : account ? 'student' : 'guest',
        action,
        target === null ? null : String(target).slice(0, 80),
        outcome,
        await maskedIp(),
        detail === null ? null : String(detail).slice(0, 200)
      ).run();
    } catch {
      // Auditing must never break the request it observes (old DB without migration 0017).
    }
  }

  // 把历史明文姓名一次性升级为密文：按表扫描未加密的行就地封存，并补齐盲索引。
  // 只有配置了 CAMPUS_DATA_KEY 才可能执行；重复调用是空操作。
  async function sealPlaintextNames() {
    const targets = [
      ['roster', 'student'],
      ['roster_reports', 'id'],
      ['roster_report_approvals', 'id'],
      ['password_resets', 'id'],
    ];
    const counts = {};
    let changed = 0;
    for (const [table, key] of targets) {
      let rows = [];
      try {
        rows = (await stmt('SELECT ' + key + ' AS id,name FROM ' + table + " WHERE name IS NOT NULL AND name<>'' AND name NOT LIKE 'enc:v1:%'").all()).results;
      } catch {
        counts[table] = 0;
        continue;
      }
      const statements = [];
      for (const row of rows) {
        statements.push(stmt('UPDATE ' + table + ' SET name=?, name_hash=? WHERE ' + key + '=?', await sealText(env, row.name), await nameHash(env, row.name), row.id));
      }
      if (statements.length) await db.batch(statements);
      counts[table] = statements.length;
      changed += statements.length;
    }
    return { changed, tables: counts };
  }

  // 配置密钥后的首次访问自动升级历史数据，用 site_meta 认领一次，避免并发重复执行；
  // 想手动控制时把 CAMPUS_AUTO_SEAL 设为 off。
  async function sealIfConfigured() {
    if (!env?.CAMPUS_DATA_KEY || env.CAMPUS_AUTO_SEAL === 'off') return null;
    autoSealed ??= (async () => {
      try {
        const claim = await stmt("INSERT INTO site_meta(key,value) VALUES('names_sealed',?) ON CONFLICT(key) DO NOTHING RETURNING key", String(now)).first();
        if (!claim) return null;
        const result = await sealPlaintextNames();
        if (result.changed) {
          await audit('data.encrypt', 'ok', result.changed + ' rows', '自动升级 ' + Object.entries(result.tables).map(([table, count]) => table + '=' + count).join(' '));
        }
        return result;
      } catch {
        return null;
      }
    })();
    return autoSealed;
  }

  if (!write && path === '/api/status') {
    // Public, aggregate-only: lets two URLs prove whether they share one database.
    await sealIfConfigured();
    let instance = null;
    try {
      instance = (await stmt("SELECT value FROM site_meta WHERE key='instance'").first())?.value;
      if (!instance) {
        await stmt("INSERT INTO site_meta(key,value) VALUES('instance',?) ON CONFLICT(key) DO NOTHING", random().slice(0, 16)).run();
        instance = (await stmt("SELECT value FROM site_meta WHERE key='instance'").first())?.value;
      }
    } catch {
      // A database that has not applied migration 0014 can still report counts.
    }
    const counts = await stmt(
      `SELECT (SELECT COUNT(*) FROM roster) AS roster,
              (SELECT COUNT(*) FROM roster WHERE password IS NOT NULL) AS registered,
              (SELECT COUNT(*) FROM posts WHERE deleted_at IS NULL) AS posts,
              (SELECT MAX(created) FROM posts WHERE deleted_at IS NULL) AS latestPostAt,
              (SELECT COUNT(*) FROM stickers WHERE created>?) AS stickers`,
      now - stickerAge
    ).first();
    return json({ ok: true, instance, now, data: counts, admin: {
      ownerConfigured: !!env.CAMPUS_OWNER,
      delegateConfigured: !!env.CAMPUS_DELEGATE,
      ownerPasswordRotated: !!(await staffCredential('owner')),
      delegatePasswordRotated: !!(await staffCredential('delegate')),
    } });
  }
  if (!write && path === '/api/me') return json({ profile, admin, owner, ownerAdmin, delegateAdmin, delegateStudent: delegateAdmin ? adminSession.delegate : null });
  if (!write && path === '/api/admin/team') {
    if (!ownerAdmin) return error('需要站点所有者权限', 403);
    const revoked = delegate && await stmt('SELECT 1 FROM revoked_admins WHERE student=?', delegate.student).first();
    return json({ admins: delegate ? [{ student:delegate.student, active:!revoked }] : [] });
  }
  if (!write && path === '/api/admin/team/chat') {
    if (!ownerAdmin && !delegateAdmin) return error('需要管理员权限', 403);
    const student = url.searchParams.get('student');
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!delegate || student !== delegate.student || !Number.isSafeInteger(before) || before < 1) return error('会话不存在', 404);
    if (!ownerAdmin && student !== adminSession.delegate) return error('会话不存在', 404);
    if (await stmt('SELECT 1 FROM revoked_admins WHERE student=?', student).first()) return error('管理员账号已移除', 404);
    const { results } = await stmt(
      'SELECT id,body,created,(from_owner=?) AS outgoing FROM admin_messages WHERE delegate=? AND id<? ORDER BY id DESC LIMIT 51',
      +ownerAdmin, student, before
    ).all();
    return json({ messages: results.slice(0, 50), next: results.length === 51 ? results[49].id : null });
  }
  if (!write && path === '/api/admin/users') {
    if (!admin) return error('需要管理员权限', 403);
    const query = (url.searchParams.get('q') ?? '').trim();
    const after = url.searchParams.get('after') ?? '';
    if (query.length > 80 || after.length > 40) return error('搜索词或页码无效');
    const ownerStudent = env.CAMPUS_OWNER ? JSON.parse(env.CAMPUS_OWNER).student : '';
    // 姓名是密文，无法在 SQL 里做包含匹配：取一段名册解密后再筛选。
    const { results } = await stmt(
      'SELECT student,name,nickname FROM roster WHERE student>? AND (password IS NOT NULL OR student=?) ORDER BY student LIMIT 500',
      after, ownerStudent
    ).all();
    const users = [];
    for (const row of results) {
      if (users.length === 30) break;
      const name = await openText(env, row.name);
      const haystack = [row.student, name, row.nickname ?? ''].join(' ').toLowerCase();
      if (query && !haystack.includes(query.toLowerCase())) continue;
      users.push({ ...row, name });
    }
    return json({ users, next: results.length === 500 || results.length === 0 ? null : users.at(-1)?.student ?? null });
  }
  if (!write && path === '/api/admin/audit') {
    // Read-only security trail for the administrators themselves.
    if (!admin) return error('需要管理员权限', 403);
    const raw = Number(url.searchParams.get('limit') ?? 50);
    const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 200) : 50;
    const before = Number(url.searchParams.get('before') ?? 0);
    const { results } = Number.isFinite(before) && before > 0
      ? await stmt('SELECT id,at,actor,role,action,target,outcome,ip,detail FROM audit_log WHERE id<? ORDER BY id DESC LIMIT ?', before, limit).all()
      : await stmt('SELECT id,at,actor,role,action,target,outcome,ip,detail FROM audit_log ORDER BY id DESC LIMIT ?', limit).all();
    return json({ entries: results, next: results.length === limit ? results.at(-1)?.id ?? null : null });
  }
  if (write && path === '/api/admin/encrypt-names') {
    // 手动入口：配置密钥后把已有明文姓名封存。与自动升级共用同一段逻辑。
    if (!admin) return error('需要管理员权限', 403);
    if (!env?.CAMPUS_DATA_KEY) return error('尚未配置 CAMPUS_DATA_KEY，无法加密姓名', 409);
    const result = await sealPlaintextNames();
    await audit('data.encrypt', 'ok', result.changed + ' rows', Object.entries(result.tables).map(([table, count]) => table + '=' + count).join(' '));
    return json({ ok: true, ...result });
  }
  if (!write && path === '/api/admin/export') {
    // Full, admin-only data dump so the content can be backed up before any migration.
    // Session tables are deliberately excluded: they are credentials, not content.
    if (!admin) return error('需要管理员权限', 403);
    const dump = async table => {
      try { return (await stmt('SELECT * FROM ' + table).all()).results; } catch { return []; }
    };
    const [roster, posts, comments, postLikes, commentLikes, stickers, messages, support, supportMessages, adminMessages, reports, approvals, revoked, staff, meta] = await Promise.all([
      dump('roster'), dump('posts'), dump('comments'), dump('post_likes'), dump('comment_likes'),
      dump('stickers'), dump('messages'), dump('support'), dump('support_messages'), dump('admin_messages'),
      dump('roster_reports'), dump('roster_report_approvals'), dump('revoked_admins'), dump('staff_credentials'), dump('site_meta'),
    ]);
    const media = [
      ...posts.filter(post => post.image_key).map(post => ({ key: post.image_key, kind: 'posts', id: post.id })),
      ...stickers.filter(sticker => sticker.image_key).map(sticker => ({ key: sticker.image_key, kind: 'stickers', id: sticker.id })),
    ];
    await audit('export', 'ok', null, roster.length + ' 人 / ' + posts.length + ' 帖');
    return json({
      version: 1,
      exportedAt: now,
      instance: meta.find(row => row.key === 'instance')?.value ?? null,
      tables: { roster, posts, comments, post_likes: postLikes, comment_likes: commentLikes, stickers, messages, support, support_messages: supportMessages, admin_messages: adminMessages, roster_reports: reports, roster_report_approvals: approvals, revoked_admins: revoked, staff_credentials: staff, site_meta: meta },
      media,
    });
  }
  if (!write && path === '/api/admin/export/media') {
    if (!admin) return error('需要管理员权限', 403);
    const key = (url.searchParams.get('key') ?? '').trim();
    if (!key || key.length > 200) return error('文件不存在', 404);
    const known = await stmt('SELECT 1 AS found FROM posts WHERE image_key=? UNION SELECT 1 FROM stickers WHERE image_key=? LIMIT 1', key, key).first();
    if (!known) return error('文件不存在', 404);
    const object = await env.BUCKET.get(key);
    if (!object) return error('文件不存在', 404);
    return new Response(object.body, { headers: {
      'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream',
      'Cache-Control': 'no-store',
    } });
  }
  if (!write && path === '/api/admin/posts') {
    if (!admin) return error('需要管理员权限', 403);
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return error('页码无效');
    const { results } = await stmt(
      'SELECT p.id,p.body,p.created,p.anonymous,p.public_nickname,p.student,r.name,p.deleted_at AS deletedAt,(p.image_key IS NOT NULL) AS hasImage FROM posts p JOIN roster r ON r.student=p.student WHERE p.id<? ORDER BY p.id DESC LIMIT 25',
      before
    ).all();
    return json({ posts: await openRows(env, results.slice(0, 24)), next: results.length === 25 ? results[23].id : null });
  }
  if (!write && path === '/api/admin/stickers') {
    if (!admin) return error('需要管理员权限', 403);
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return error('页码无效');
    const { results } = await stmt(
      'SELECT s.id,s.created,s.student,r.name,1 AS hasImage FROM stickers s JOIN roster r ON r.student=s.student WHERE s.id<? AND s.created>? ORDER BY s.id DESC LIMIT 25',
      before, now - stickerAge
    ).all();
    return json({ stickers: await openRows(env, results.slice(0, 24)), next: results.length === 25 ? results[23].id : null });
  }
  if (!write && path === '/api/posts/popular') {
    if (!account) return error('请登录后查看热门投稿', 401);
    const { results } = await stmt(
      `SELECT p.id,p.body,p.created,(p.image_key IS NOT NULL) AS hasImage,
         COALESCE(p.public_nickname,CASE WHEN p.anonymous=0 THEN r.name END) AS author,
         ranking.likes,EXISTS(SELECT 1 FROM post_likes WHERE post=p.id AND student=?) AS liked
       FROM (SELECT post,COUNT(*) AS likes FROM post_likes GROUP BY post) ranking
       JOIN posts p ON p.id=ranking.post JOIN roster r ON r.student=p.student
       WHERE p.deleted_at IS NULL ORDER BY ranking.likes DESC,p.id DESC LIMIT 10`,
      account.student
    ).all();
    return json({ posts: await openRows(env, results, ['author']) });
  }
  if (!write && path === '/api/posts') {
    if (!account) return error('请登录后查看投稿', 401);
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return error('页码无效');
    const { results } = await stmt(
      `SELECT p.id,p.body,p.created,(p.image_key IS NOT NULL) AS hasImage,
        CASE WHEN p.public_nickname IS NOT NULL THEN p.public_nickname WHEN p.anonymous=0 THEN r.name END AS author,
        CASE WHEN p.anonymous=0 AND p.public_nickname IS NULL AND p.student<>? THEN 1 ELSE 0 END AS canMessage,
        (SELECT COUNT(*) FROM post_likes WHERE post=p.id) AS likes,
        EXISTS(SELECT 1 FROM post_likes WHERE post=p.id AND student=?) AS liked,
        (SELECT COUNT(*) FROM comments WHERE post=p.id) AS commentCount,
        (SELECT json_group_array(json_object('id',id,'body',body,'created',created,'author',author,'likes',likes,'liked',liked))
          FROM (SELECT ${commentFields}
                FROM comments c JOIN roster r ON r.student=c.student WHERE c.post=p.id ORDER BY likes DESC,c.id DESC LIMIT 2)
        ) AS commentPreview
       FROM posts p JOIN roster r ON r.student=p.student WHERE p.id<? AND p.deleted_at IS NULL ORDER BY p.id DESC LIMIT 25`, account.student, account.student, account.student, before
    ).all();
    const posts = await openRows(env, results.slice(0, 24), ['author']);
    for (const post of posts) {
      post.commentPreview = await openRows(env, JSON.parse(post.commentPreview), ['author']);
    }
    return json({ posts, next: results.length === 25 ? results[23].id : null });
  }
  if (!write && path === '/api/posts/comments') {
    if (!account) return error('请登录后查看评论', 401);
    const post = Number(url.searchParams.get('post'));
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    const beforeLikes = Number(url.searchParams.get('beforeLikes') ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(post) || post < 1 || !Number.isSafeInteger(before) || before < 1 || !Number.isSafeInteger(beforeLikes) || beforeLikes < 0) return error('投稿或页码无效');
    const visible = await stmt('SELECT 1 FROM posts WHERE id=? AND deleted_at IS NULL', post).first();
    if (!visible) return error('投稿已删除或不存在', 404);
    const { results } = await stmt(
      `SELECT * FROM (SELECT ${commentFields}
       FROM comments c JOIN roster r ON r.student=c.student JOIN posts p ON p.id=c.post
       WHERE c.post=? AND p.deleted_at IS NULL)
       WHERE likes<? OR (likes=? AND id<?) ORDER BY likes DESC,id DESC LIMIT 21`,
      account.student, post, beforeLikes, beforeLikes, before
    ).all();
    return json({ comments: await openRows(env, results.slice(0, 20), ['author']), next: results.length === 21 ? { id:results[19].id, likes:results[19].likes } : null });
  }
  if (!write && path === '/api/stickers') {
    if (!account) return error('请先登录', 401);
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return error('页码无效');
    const { results } = await stmt(
      'SELECT id,created FROM stickers WHERE id<? AND created>? ORDER BY id DESC LIMIT 25',
      before, now - stickerAge
    ).all();
    return json({ stickers: results.slice(0, 24), next: results.length === 25 ? results[23].id : null });
  }
  const media = path.match(/^\/api\/media\/(posts|stickers)\/(\d+)$/);
  if (!write && media) {
    const [, kind, id] = media;
    const mediaAccount = account;
    const mediaAdmin = admin;
    if (!mediaAccount && !mediaAdmin) return error('请先登录', 401);
    const item = kind === 'posts'
      ? await stmt('SELECT image_key FROM posts WHERE id=? AND (deleted_at IS NULL OR ?=1)', id, +mediaAdmin).first()
      : await stmt('SELECT image_key FROM stickers WHERE id=? AND created>?', id, now - stickerAge).first();
    if (!item?.image_key) return error('图片不存在或已过期', 404);
    const object = await env.BUCKET.get(item.image_key);
    if (!object) return error('图片不存在或已过期', 404);
    return new Response(object.body, { headers: {
      'Content-Type': object.httpMetadata.contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    } });
  }
  if (!write && path === '/api/messages/thread') {
    if (!account) return error('请先登录', 401);
    const fromPost = url.searchParams.has('postId');
    const id = Number(url.searchParams.get(fromPost ? 'postId' : 'replyTo'));
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(before) || before < 1) return error('会话编号无效');
    const peer = fromPost
      ? await stmt('SELECT student FROM posts WHERE id=? AND deleted_at IS NULL AND anonymous=0 AND public_nickname IS NULL AND student<>?', id, account.student).first()
      : await stmt('SELECT CASE WHEN sender=? THEN recipient ELSE sender END AS student FROM messages WHERE id=? AND (sender=? OR recipient=?)', account.student, id, account.student, account.student).first();
    if (!peer) return error('会话不存在', 404);
    const { results } = await stmt(
      'SELECT id,body,created,(sender=?) AS outgoing FROM messages WHERE id<? AND ((sender=? AND recipient=?) OR (sender=? AND recipient=?)) ORDER BY id DESC LIMIT 51',
      account.student, before, account.student, peer.student, peer.student, account.student
    ).all();
    return json({ messages: results.slice(0, 50), next: results.length === 51 ? results[49].id : null });
  }
  if (!write && path === '/api/messages') {
    if (!account) return error('请先登录', 401);
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return error('页码无效');
    const { results } = await stmt(
      `WITH latest AS (
         SELECT m.*,CASE WHEN m.sender=? THEN m.recipient ELSE m.sender END AS peer,
           ROW_NUMBER() OVER (PARTITION BY CASE WHEN m.sender=? THEN m.recipient ELSE m.sender END ORDER BY m.id DESC) AS rank
         FROM messages m WHERE m.sender=? OR m.recipient=?
       ) SELECT m.id,m.body,m.created,(m.sender=?) AS outgoing,r.name FROM latest m JOIN roster r ON r.student=m.peer
       WHERE m.rank=1 AND m.id<? ORDER BY m.id DESC LIMIT 25`,
      account.student, account.student, account.student, account.student, account.student, before
    ).all();
    return json({ messages: await openRows(env, results.slice(0, 24)), next: results.length === 25 ? results[23].id : null });
  }
  if (!write && path === '/api/support/thread') {
    if (!admin && !account) return error('请先登录', 401);
    const id = url.searchParams.has('id') ? Number(url.searchParams.get('id')) : null;
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if ((id !== null && (!Number.isSafeInteger(id) || id < 1)) || !Number.isSafeInteger(before) || before < 1) return error('会话编号无效');
    const thread = admin
      ? await stmt("SELECT id,body,created,reply FROM support WHERE id=? AND kind='admin_message'", id).first()
      : await stmt("SELECT id,body,created,reply FROM support WHERE student=? AND kind='admin_message' AND (? IS NULL OR id=?) ORDER BY id DESC LIMIT 1", account.student, id, id).first();
    if (!thread) {
      return !admin && id === null ? json({ id: null, messages: [], next: null }) : error('会话不存在', 404);
    }
    const { results } = await stmt(
      'SELECT id,body,created,(from_admin=?) AS outgoing,from_admin AS administrator FROM support_messages WHERE thread=? AND id<? ORDER BY id DESC LIMIT 51',
      +admin, thread.id, before
    ).all();
    const messages = results.slice(0, 50);
    if (results.length < 51) {
      if (thread.reply) messages.push({ id: 0, body: thread.reply, outgoing: +admin, administrator: 1 });
      messages.push({ id: -1, body: thread.body, created: thread.created, outgoing: +!admin, administrator: 0 });
    }
    return json({ id: thread.id, messages, next: results.length === 51 ? results[49].id : null });
  }
  if (!write && path === '/api/support') {
    if (!admin && !account) return error('请先登录', 401);
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return error('页码无效');
    const query = admin
      ? stmt('SELECT s.id,s.kind,s.body,s.created,s.reply,r.name,s.student FROM support s JOIN roster r ON r.student=s.student WHERE s.id<? ORDER BY s.id DESC LIMIT 25', before)
      : stmt('SELECT id,kind,body,created,reply FROM support WHERE student=? AND id<? ORDER BY id DESC LIMIT 25', account.student, before);
    const { results } = await query.all();
    return json({ entries: await openRows(env, results.slice(0, 24)), next: results.length === 25 ? results[23].id : null });
  }
  if (!write && path === '/api/roster-reports') {
    if (!admin) return error('需要管理员权限', 403);
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return error('页码无效');
    const approved = url.searchParams.get('status') === 'approved';
    const query = approved
      ? 'SELECT id,student,name,created,approved_at FROM roster_report_approvals WHERE id<? ORDER BY id DESC LIMIT 25'
      : 'SELECT id,student,name,created FROM roster_reports WHERE id<? ORDER BY id DESC LIMIT 25';
    const { results } = await stmt(query, before).all();
    return json({ reports: await openRows(env, results.slice(0, 24)), next: results.length === 25 ? results[23].id : null });
  }
  if (!write && path === '/api/password-resets') {
    if (!admin) return error('需要管理员权限', 403);
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) return error('页码无效');
    const { results } = await stmt(
      'SELECT id,student,name,created,expires FROM password_resets WHERE id<? ORDER BY id DESC LIMIT 25', before
    ).all();
    return json({ requests: await openRows(env, results.slice(0, 24)), next: results.length === 25 ? results[23].id : null });
  }
  if (!write) return error('页面不存在', 404);
  if ((path === '/api/roster' || path === '/api/support/reply' || path === '/api/roster-reports/review' || path === '/api/password-resets/issue') && !admin) return error('需要管理员权限', 403);
  const moderation = path === '/api/admin/posts/delete' || path === '/api/admin/stickers/delete';
  if (moderation && !admin) return error('需要管理员权限', 403);
  const imageEndpoint = path === '/api/posts' || path === '/api/stickers';
  if (imageEndpoint && !account) return error('请先登录', 401);
  const raw = await readBody(request, imageEndpoint ? 4 * Math.ceil(imageLimit / 3) + 6000 : path === '/api/roster' ? 16000 : 6000);
  if (raw === null) return error('内容太长', 413);
  let data;
  try { data = JSON.parse(raw); } catch { return error('数据格式无效'); }
  if (!data || typeof data !== 'object') return error('数据格式无效');

  // Per-account publish/comment/message ceilings. Login, resets and roster reports keep
  // their own IP-based counters above; these cover the remaining write endpoints.
  const limits = [
    [/^\/api\/(posts|stickers)$/, 'publish', 60, 3600000],
    [/^\/api\/posts\/comments$/, 'comment', 240, 3600000],
    [/^\/api\/messages$/, 'message', 120, 3600000],
    [/^\/api\/profile$/, 'profile', 30, 3600000],
  ];
  for (const [pattern, name, limit, windowMs] of limits) {
    if (!pattern.test(path)) continue;
    if (!await allow(name, limit, windowMs)) return error('操作过于频繁，请稍后再试', 429);
    break;
  }

  if (moderation) {
    if (!Number.isSafeInteger(data.id) || data.id < 1) return error('编号无效');
    if (path === '/api/admin/posts/delete') {
      const [, lookup] = await db.batch([
        stmt('UPDATE posts SET deleted_at=? WHERE id=? AND deleted_at IS NULL', now, data.id),
        stmt('SELECT deleted_at FROM posts WHERE id=?', data.id),
      ]);
      const post = lookup.results[0];
      if (!post) return error('投稿不存在', 404);
      await audit('post.delete', 'ok', data.id);
      return json({ ok: true, deletedAt: post.deleted_at });
    }
    const removed = await stmt('DELETE FROM stickers WHERE id=? RETURNING image_key', data.id).first();
    if (removed?.image_key) {
      try { await env.BUCKET.delete(removed.image_key); }
      catch { console.error('Deleted campus item image could not be removed from storage'); }
    }
    if (removed) await audit('sticker.delete', 'ok', data.id);
    return json({ ok: true });
  }

  if (path === '/api/admin/team/remove') {
    if (!ownerAdmin) return error('需要站点所有者权限', 403);
    if (!delegate || data.student !== delegate.student) return error('管理员账号不存在', 404);
    await db.batch([
      stmt('INSERT INTO revoked_admins(student,revoked_at) VALUES(?,?) ON CONFLICT(student) DO NOTHING', delegate.student, now),
      stmt('DELETE FROM admin_sessions WHERE delegate=?', delegate.student),
    ]);
    await audit('admin.revoke', 'ok', delegate.student);
    return json({ ok:true });
  }
  if (path === '/api/admin/team/chat') {
    if (!ownerAdmin && !delegateAdmin) return error('需要管理员权限', 403);
    const body = clean(data.body, 1000);
    if (!body) return error('请填写 1 至 1000 个字符');
    if (!delegate || data.student !== delegate.student || (!ownerAdmin && data.student !== adminSession.delegate)) return error('会话不存在', 404);
    const inserted = await stmt(
      'INSERT INTO admin_messages(delegate,from_owner,body,created) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM revoked_admins WHERE student=?)',
      delegate.student, +ownerAdmin, body, now, delegate.student
    ).run();
    return inserted.meta.changes === 1 ? json({ ok:true }, 201) : error('管理员账号已移除', 404);
  }

  if (path === '/api/admin/credentials') {
    // Rotate the signed-in administrator's own password from the site itself.
    if (!admin) return error('需要管理员权限', 403);
    const role = ownerAdmin ? 'owner' : 'delegate';
    const current = typeof data.currentPassword === 'string' ? data.currentPassword : '';
    const next = typeof data.newPassword === 'string' ? data.newPassword : '';
    if (next.length < 8 || next.length > 128) return error('新密码需要 8 至 128 个字符');
    if (next === current) return error('新密码不能与当前密码相同');
    const credential = await staffCredential(role)
      || (role === 'owner' ? JSON.parse(env.CAMPUS_OWNER || '{}').adminHash : delegate?.hash);
    if (!credential) return error('当前密码不正确', 401);
    const [salt, expected] = credential.split(':');
    if (!equal(expected, await passwordHash(current, salt))) return error('当前密码不正确', 401);
    const freshSalt = random();
    const stored = freshSalt + ':' + await passwordHash(next, freshSalt);
    const commands = [
      stmt('INSERT INTO staff_credentials(role,hash,updated) VALUES(?,?,?) ON CONFLICT(role) DO UPDATE SET hash=excluded.hash,updated=excluded.updated', role, stored, now),
      // Keep the roster copy in step, otherwise the old password would still open the student form.
      role === 'delegate'
        ? stmt('UPDATE roster SET password=? WHERE student=? AND password IS NOT NULL', stored, delegate.student)
        : null,
      role === 'owner'
        ? stmt('DELETE FROM admin_sessions WHERE delegate IS NULL AND token<>?', adminHash)
        : stmt('DELETE FROM admin_sessions WHERE delegate=? AND token<>?', delegate.student, adminHash),
    ].filter(Boolean);
    await db.batch(commands);
    await audit('credentials.rotate', 'ok', role);
    return json({ ok: true, role });
  }

  if (path === '/api/password-resets') {
    const student = clean(data.student, 40);
    const name = clean(data.name, 40);
    if (!student || !name) return error('请填写学号和姓名');
    const window = Math.floor(now / 3600000);
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const bucket = 'reset:' + await digest(ip) + ':' + window;
    const rate = await stmt(
      'INSERT INTO attempts(bucket,count,expires) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count',
      bucket, (window + 1) * 3600000
    ).first();
    if (rate.count > 20) return error('提交次数过多，请稍后再试', 429);
    await stmt('DELETE FROM attempts WHERE expires<=?', now).run();
    const protectedStudent = env.CAMPUS_OWNER ? JSON.parse(env.CAMPUS_OWNER).student : '';
    const requestedHash = await nameHash(env, name);
    await stmt(
      'INSERT INTO password_resets(student,name,name_hash,created) SELECT student,name,?,? FROM roster WHERE student=? AND (name_hash=? OR name=?) AND student<>? AND password IS NOT NULL ON CONFLICT(student) DO NOTHING',
      requestedHash, now, student, requestedHash, name, protectedStudent
    ).run();
    return json({ ok: true }, 202);
  }
  if (path === '/api/password-resets/issue') {
    if (!Number.isSafeInteger(data.id) || data.id < 1) return error('申请编号无效');
    const code = random().slice(0, 24);
    const expires = now + 30 * 60000;
    const protectedStudent = env.CAMPUS_OWNER ? JSON.parse(env.CAMPUS_OWNER).student : '';
    const result = await stmt(
      'UPDATE password_resets SET code_hash=?,expires=? WHERE id=? AND student<>? AND (expires IS NULL OR expires<=?) AND EXISTS (SELECT 1 FROM roster WHERE roster.student=password_resets.student AND (roster.name_hash IS password_resets.name_hash OR roster.name=password_resets.name) AND roster.password IS NOT NULL)',
      await digest(code), expires, data.id, protectedStudent, now
    ).run();
    if (result.meta.changes !== 1) return error('申请不可处理，或已有有效重置码', 409);
    await audit('reset.issue', 'ok', data.id);
    return json({ code, expires });
  }
  if (path === '/api/password-resets/complete') {
    const student = clean(data.student, 40);
    const code = clean(data.code, 24).toLowerCase();
    const password = data.password;
    if (!student || !/^[a-f0-9]{24}$/.test(code) || typeof password !== 'string' || password.length < 8 || password.length > 128) return error('请检查学号、重置码和新密码');
    const codeHash = await digest(code);
    const match = await stmt('SELECT 1 FROM password_resets WHERE student=? AND code_hash=? AND expires>?', student, codeHash, now).first();
    const invalid = () => error('重置码无效或已过期', 401);
    if (!match) return invalid();
    const salt = random();
    const stored = salt + ':' + await passwordHash(password, salt);
    const usableAt = Date.now();
    const [updated] = await db.batch([
      stmt('UPDATE roster SET password=? WHERE student=? AND password IS NOT NULL AND EXISTS (SELECT 1 FROM password_resets WHERE student=roster.student AND (name_hash IS roster.name_hash OR name=roster.name) AND code_hash=? AND expires>?)', stored, student, codeHash, usableAt),
      stmt('DELETE FROM sessions WHERE student=? AND EXISTS (SELECT 1 FROM roster WHERE student=? AND password=?)', student, student, stored),
      stmt('DELETE FROM password_resets WHERE student=? AND code_hash=? AND EXISTS (SELECT 1 FROM roster WHERE student=? AND password=?)', student, codeHash, student, stored),
    ]);
    if (updated.meta.changes !== 1) return invalid();
    await audit('reset.complete', 'ok', student);
    return json({ ok: true });
  }

  if (path === '/api/roster-reports') {
    const student = clean(data.student, 40);
    const name = clean(data.name, 40);
    if (!student || !name) return error('请填写学号和姓名');
    const window = Math.floor(now / 3600000);
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const bucket = 'report:' + await digest(ip) + ':' + window;
    const rate = await stmt(
      'INSERT INTO attempts(bucket,count,expires) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count',
      bucket, (window + 1) * 3600000
    ).first();
    if (rate.count > 20) return error('提交次数过多，请稍后再试', 429);
    await stmt('DELETE FROM attempts WHERE expires<=?', now).run();
    const reportHash = await nameHash(env, name);
    const storedName = await sealText(env, name);
    const duplicate = await stmt('SELECT 1 FROM roster_reports WHERE student=? AND (name_hash IS ? OR name=?)', student, reportHash, storedName).first();
    if (!duplicate) await stmt('INSERT INTO roster_reports(student,name,name_hash,created) VALUES(?,?,?,?)', student, storedName, reportHash, now).run();
    return json({ ok: true }, 202);
  }

  if (path === '/api/roster-reports/review') {
    const { id, decision } = data;
    if (!Number.isSafeInteger(id) || id < 1 || !['approve','reject'].includes(decision)) return error('审核操作无效');
    if (decision === 'reject') {
      const result = await stmt('DELETE FROM roster_reports WHERE id=?', id).run();
      if (result.meta.changes !== 1) return error('该上报已处理', 409);
      await audit('report.reject', 'ok', id);
      return json({ ok: true });
    }
    const protectedStudent = env.CAMPUS_OWNER ? JSON.parse(env.CAMPUS_OWNER).student : '';
    const [, , removed] = await db.batch([
      stmt(
        'INSERT INTO roster(student,name,name_hash) SELECT student,name,name_hash FROM roster_reports WHERE id=? AND student<>? ON CONFLICT(student) DO UPDATE SET name=excluded.name,name_hash=excluded.name_hash WHERE roster.password IS NULL',
        id, protectedStudent
      ),
      stmt(
        `INSERT INTO roster_report_approvals(report_id,student,name,name_hash,created,approved_at)
         SELECT report.id,report.student,report.name,report.name_hash,report.created,?
         FROM roster_reports report JOIN roster r ON r.student=report.student
         WHERE report.id=? AND report.student<>? AND (r.name_hash IS report.name_hash OR r.name=report.name) AND r.password IS NULL`,
        now, id, protectedStudent
      ),
      stmt('DELETE FROM roster_reports WHERE id=? AND EXISTS (SELECT 1 FROM roster_report_approvals WHERE report_id=?)', id, id),
    ]);
    if (removed.meta.changes !== 1) return error('该上报已处理，或学号已注册、无法修改', 409);
    await audit('report.approve', 'ok', id);
    return json({ ok: true });
  }

  if (path === '/api/roster') {
    if (!Array.isArray(data.rows) || !data.rows.length || data.rows.length > 50) return error('每批须有 1 至 50 条记录');
    const seen = new Set();
    const batch = [];
    for (const row of data.rows) {
      const student = clean(row?.student, 40);
      const name = clean(row?.name, 40);
      if (!student || !name || seen.has(student)) return error('该批名册存在空字段或重复学号');
      seen.add(student);
      batch.push(stmt('INSERT INTO roster(student,name,name_hash) VALUES(?,?,?) ON CONFLICT(student) DO NOTHING', student, await sealText(env, name), await nameHash(env, name)));
    }
    const results = await db.batch(batch);
    const added = results.reduce((sum, result) => sum + result.meta.changes, 0);
    await audit('roster.import', 'ok', null, '新增 ' + added + ' 条');
    return json({ added });
  }

  if (path === '/api/register' || path === '/api/login') {
    const student = clean(data.student, 40);
    const name = clean(data.name, 40);
    const password = typeof data.password === 'string' ? data.password : '';
    const register = path === '/api/register';
    if (!student || (register && !name) || password.length < 8 || password.length > 128) return error('请检查填写内容，密码需要 8 至 128 个字符');
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const window = Math.floor(now / 900000);
    const expiration = (window + 1) * 900000;
    const subjects = await Promise.all([digest('ip:' + ip), digest('student:' + student)]);
    const counters = await db.batch(subjects.map(subject => stmt(
      'INSERT INTO attempts(bucket,count,expires) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count', subject + ':' + window, expiration
    )));
    if (counters[0].results[0].count > 60 || counters[1].results[0].count > 12) return error('尝试次数过多，请稍后再试', 429);
    const configured = env.CAMPUS_OWNER ? JSON.parse(env.CAMPUS_OWNER) : null;
    const special = configured && student === configured.student;
    if (special && register) return error('此账号已启用，请直接登录', 401);
    const delegated = !register && !special && delegate && student === delegate.student;
    const adminRole = special && owner ? 'owner' : delegated ? 'delegate' : null;
    // A password rotated from /admin is stored in the database and outranks the
    // configured hash; the configured hash only seeds the first login.
    const adminCredential = adminRole
      ? (await staffCredential(adminRole)) || (adminRole === 'owner' ? configured.adminHash : delegate.hash)
      : null;
    if (adminCredential) {
      const [salt, expected] = adminCredential.split(':');
      if (equal(expected, await passwordHash(password, salt))) {
        const session = random();
        const sessionHash = await digest(session);
        const expires = now + adminTime * 1000;
        const insert = delegated
          ? stmt('INSERT INTO admin_sessions(token,expires,delegate) SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM revoked_admins WHERE student=?)', sessionHash, expires, student, student)
          : stmt('INSERT INTO admin_sessions(token,expires) VALUES(?,?)', sessionHash, expires);
        const commands = [insert, stmt('DELETE FROM admin_sessions WHERE expires<=?', now)];
        if (adminHash) commands.push(stmt('DELETE FROM admin_sessions WHERE token=?', adminHash));
        const [created] = await db.batch(commands);
        if (created.meta.changes !== 1) return error('学号或密码错误', 401);
        const headers = new Headers();
        headers.append('Set-Cookie', setSession('campus_admin', session, adminTime, secureCookies));
        await audit('admin.login', 'ok', student, null, student);
        return json({ profile: null, admin: true, adminSession: session, ownerAdmin: !delegated, delegateAdmin: !!delegated, delegateStudent: delegated ? student : null }, 200, headers);
      }
    }
    if (view === 'admin' && (special || delegated)) {
      // Do not fall through to the student login: administrators have their own password.
      await audit('admin.login', 'fail', student, null, student);
      return special && !owner
        ? error('站点所有者需通过平台账号登录，只填密码无法进入后台。', 403)
        : error('管理员密码不正确。后台密码由服务端 credentials.json / CAMPUS_OWNER / CAMPUS_DELEGATE 决定，与学生密码不同。', 401);
    }
    let row = await stmt('SELECT name,name_hash,password,nickname FROM roster WHERE student=?', student).first();
    let verifiedHash = row?.password;
    if (register) {
      const requestedHash = await nameHash(env, name);
      const nameMatches = row && (requestedHash ? row.name_hash === requestedHash : row.name === name);
      if (!row || !nameMatches || row.password) return error('学号和姓名无法用于注册，请检查信息或尝试登录', 401);
      const salt = random();
      const stored = salt + ':' + await passwordHash(password, salt);
      const updated = await stmt('UPDATE roster SET password=? WHERE student=? AND (name_hash IS ? OR name=?) AND password IS NULL', stored, student, requestedHash, name).run();
      verifiedHash = stored;
      if (updated.meta.changes !== 1) return error('无法注册，请尝试登录', 409);
      await audit('register', 'ok', student, null, student);
    } else {
      const stored = special ? configured.studentHash : row?.password;
      const [salt, expected] = (stored || emptyHash).split(':');
      const actual = await passwordHash(password, salt);
      if (!equal(expected, actual) || !stored) {
        await audit('login', 'fail', student, null, student);
        return error('学号或密码错误', 401);
      }
      if (special) {
        row = await stmt(
          'INSERT INTO roster(student,name,name_hash) VALUES(?,?,?) ON CONFLICT(student) DO UPDATE SET name=excluded.name,name_hash=excluded.name_hash RETURNING name,nickname',
          student, await sealText(env, configured.name), await nameHash(env, configured.name)
        ).first();
      }
    }
    const session = random();
    const sessionHash = await digest(session);
    const expires = now + sessionTime * 1000;
    const insertSession = special
      ? stmt('INSERT INTO sessions(token,student,expires) VALUES(?,?,?)', sessionHash, student, expires)
      : stmt('INSERT INTO sessions(token,student,expires) SELECT ?,student,? FROM roster WHERE student=? AND password=?', sessionHash, expires, student, verifiedHash);
    const commands = [
      insertSession,
      stmt('DELETE FROM sessions WHERE expires<=?', now),
      stmt('DELETE FROM attempts WHERE expires<=?', now),
    ];
    if (tokenHash) commands.push(stmt('DELETE FROM sessions WHERE token=?', tokenHash));
    const [inserted] = await db.batch(commands);
    if (inserted.meta.changes !== 1) return error('学号或密码错误', 401);
    const headers = new Headers();
    headers.append('Set-Cookie', setSession('campus_session', session, sessionTime, secureCookies));
    await audit('login', 'ok', student, null, student);
    return json({ profile: { name: await openText(env, row.name), nickname: row.nickname }, admin: false, session }, 200, headers);
  }

  if (path === '/api/logout') {
    const headers = new Headers();
    if (view !== 'admin') {
      if (tokenHash) await stmt('DELETE FROM sessions WHERE token=?', tokenHash).run();
      headers.append('Set-Cookie', setSession('campus_session', '', 0, secureCookies));
    }
    if (view !== 'student') {
      if (adminHash) await stmt('DELETE FROM admin_sessions WHERE token=?', adminHash).run();
      headers.append('Set-Cookie', setSession('campus_admin', '', 0, secureCookies));
    }
    return json({ ok: true }, 200, headers);
  }
  if (path === '/api/support/thread') {
    if (!admin && !account) return error('请先登录', 401);
    const body = clean(data.body, 1000);
    if (!body || !Number.isSafeInteger(data.id) || data.id < 1) return error('请填写 1 至 1000 个字符');
    const result = await stmt(
      "INSERT INTO support_messages(thread,from_admin,body,created) SELECT id,?,?,? FROM support WHERE id=? AND kind='admin_message' AND (?=1 OR student=?)",
      +admin, body, now, data.id, +admin, account?.student ?? ''
    ).run();
    return result.meta.changes === 1 ? json({ ok: true }, 201) : error('会话不存在', 404);
  }
  if (path === '/api/support/reply') {
    const reply = clean(data.body, 1000);
    if (!reply || !Number.isSafeInteger(data.id) || data.id < 1) return error('请填写 1 至 1000 个字符');
    const result = await stmt('UPDATE support SET reply=? WHERE id=? AND kind=? AND reply IS NULL', reply, data.id, 'admin_message').run();
    return result.meta.changes === 1 ? json({ ok: true }) : error('这条私信不存在或已回复', 409);
  }
  if (!account) return error('请先登录', 401);

  if (path === '/api/support') {
    const body = clean(data.body, 1000);
    const kind = data.kind;
    if (!body || (kind !== 'feedback' && kind !== 'admin_message')) return error('请填写 1 至 1000 个字符');
    const result = await stmt(
      'INSERT INTO support(student,kind,body,created) SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM support WHERE student=? AND created>?)<8',
      account.student, kind, body, now, account.student, now - 3600000
    ).run();
    return result.meta.changes === 1 ? json({ ok: true, id: result.meta.last_row_id }, 201) : error('提交次数过多，请稍后再试', 429);
  }

  if (path === '/api/profile') {
    if (typeof data.nickname !== 'string' || data.nickname.trim().length > 20) return error('昵称最多 20 个字符');
    const nickname = data.nickname.trim();
    await stmt('UPDATE roster SET nickname=? WHERE student=?', nickname, account.student).run();
    await audit('profile.update', 'ok', null, nickname ? '设置昵称' : '清空昵称');
    return json({ profile: { name: await openText(env, account.name), nickname } });
  }
  if (path === '/api/posts/like') {
    if (!Number.isSafeInteger(data.id) || data.id < 1 || typeof data.liked !== 'boolean') return error('投稿或操作无效');
    const change = data.liked
      ? stmt('INSERT INTO post_likes(post,student) SELECT id,? FROM posts WHERE id=? AND deleted_at IS NULL ON CONFLICT(post,student) DO NOTHING', account.student, data.id)
      : stmt('DELETE FROM post_likes WHERE student=? AND post IN (SELECT id FROM posts WHERE id=? AND deleted_at IS NULL)', account.student, data.id);
    const [, lookup] = await db.batch([
      change,
      stmt(
        'SELECT (SELECT COUNT(*) FROM post_likes WHERE post=p.id) AS likes, EXISTS(SELECT 1 FROM post_likes WHERE post=p.id AND student=?) AS liked FROM posts p WHERE p.id=? AND p.deleted_at IS NULL',
        account.student, data.id
      ),
    ]);
    return lookup.results[0] ? json(lookup.results[0]) : error('投稿已删除或不存在', 404);
  }
  if (path === '/api/posts/comments/like') {
    if (!Number.isSafeInteger(data.id) || data.id < 1 || typeof data.liked !== 'boolean') return error('评论或操作无效');
    const visible = 'SELECT c.id FROM comments c JOIN posts p ON p.id=c.post WHERE c.id=? AND p.deleted_at IS NULL';
    if (!await stmt(visible, data.id).first()) return error('评论不可见或不存在', 404);
    if (data.liked) {
      await stmt('INSERT INTO comment_likes(comment,student) SELECT c.id,? FROM comments c JOIN posts p ON p.id=c.post WHERE c.id=? AND p.deleted_at IS NULL ON CONFLICT(comment,student) DO NOTHING', account.student, data.id).run();
    } else {
      await stmt('DELETE FROM comment_likes WHERE student=? AND comment IN (' + visible + ')', account.student, data.id).run();
    }
    return json({ ok: true });
  }
  if (path === '/api/posts/comments') {
    const body = clean(data.body, 300);
    const identity = data.identity;
    if (!body || !['named','nickname'].includes(identity) || !Number.isSafeInteger(data.post) || data.post < 1) return error('请填写 1 至 300 个字符并选择发布身份');
    if (identity === 'nickname' && !account.nickname) return error('请先在我的资料中设置昵称');
    const result = await stmt(
      'INSERT INTO comments(post,student,body,identity,public_nickname,created) SELECT id,?,?,?,?,? FROM posts WHERE id=? AND deleted_at IS NULL',
      account.student, body, identity, identity === 'nickname' ? account.nickname : null, now, data.post
    ).run();
    if (result.meta.changes !== 1) return error('投稿已删除或不存在', 404);
    return json({ comment: {id:result.meta.last_row_id, body, created:now, likes:0, liked:0, author:identity === 'named' ? await openText(env, account.name) : identity === 'nickname' ? account.nickname : null} }, 201);
  }
  if (imageEndpoint) {
    const sticker = path === '/api/stickers';
    const body = clean(data.body, 500);
    const image = data.image == null ? null : identifyImage(data.image);
    if (data.image != null && !image) return error('请上传 3 MB 以内的 JPG、PNG、GIF 或 WebP 图片');
    if (sticker) {
      if (!image) return error('请选择图片或表情包');
      const saved = await saveImage(env.BUCKET, image, key => stmt(
        'INSERT INTO stickers(student,image_key,created) SELECT ?,?,? WHERE (SELECT COUNT(*) FROM stickers WHERE student=? AND created>?)<12',
        account.student, key, now, account.student, now - stickerAge
      ));
      return saved ? json({ ok: true }, 201) : error('24 小时内最多发布 12 张贴图', 429);
    }
    const identity = data.identity ?? (typeof data.anonymous === 'boolean' ? (data.anonymous ? 'anonymous' : 'named') : null);
    if (typeof data.body !== 'string' || data.body.trim().length > 500 || (!body && !image) || !['named','anonymous','nickname'].includes(identity)) {
      return error('请填写 500 字以内的正文或上传图片，并选择发布身份');
    }
    if (identity === 'nickname' && !account.nickname) return error('请先在我的资料中设置昵称');
    const insert = key => stmt('INSERT INTO posts(student,anonymous,body,category,created,image_key,public_nickname) VALUES(?,?,?,?,?,?,?)', account.student, +(identity === 'anonymous'), body, '', now, key, identity === 'nickname' ? account.nickname : null);
    if (image) await saveImage(env.BUCKET, image, insert);
    else await insert(null).run();
    return json({ ok: true }, 201);
  }
  if (path === '/api/messages') {
    const body = clean(data.body, 500);
    const id = data.postId ?? data.replyTo;
    if (!body || !Number.isSafeInteger(id) || id < 1) return error('请填写 1 至 500 个字符并选择收件人');
    const result = data.postId != null
      ? await stmt(
        'INSERT INTO messages(sender,recipient,body,created) SELECT ?,student,?,? FROM posts WHERE id=? AND deleted_at IS NULL AND anonymous=0 AND public_nickname IS NULL AND student<>?',
        account.student, body, now, id, account.student
      ).run()
      : await stmt(
        'INSERT INTO messages(sender,recipient,body,created) SELECT ?,CASE WHEN sender=? THEN recipient ELSE sender END,?,? FROM messages WHERE id=? AND (sender=? OR recipient=?)',
        account.student, account.student, body, now, id, account.student, account.student
      ).run();
    return result.meta.changes === 1 ? json({ ok: true, id: result.meta.last_row_id }, 201) : error('无法向该收件人发送私信', 404);
  }
  return error('页面不存在', 404);
}

export default {
  async fetch(request, env) {
    try { return await route(request, env); }
    catch (failure) {
      console.error('Campus wall request failed:', failure?.name);
      return error('暂时无法处理请求，请稍后再试', 500);
    }
  },
};
