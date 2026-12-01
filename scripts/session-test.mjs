// Real worker integration tests: all database/storage state stays in memory.
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker from '../worker.mjs';
import { createSessionFixture } from './session-fixture.mjs';

const { db, env, password } = await createSessionFixture();
// 限流默认关闭，专门用例里再打开并把上限调小；否则整轮回归的登录次数会撞上限。
env.CAMPUS_RATE_LIMIT='off';
const origin = 'https://campus.example.test';
const ownerHeaders = {'oai-authenticated-user-email':'owner@example.test','oai-authenticated-user-id':'trusted-owner'};
let assertions=0;
async function call(path,{view='student',token,cookie,authorization,headers={},data}={}) {
  const requestHeaders = new Headers({'X-Campus-View':view,...headers});
  if (token !== undefined) requestHeaders.set('X-Campus-Token',token);
  if (cookie) requestHeaders.set('Cookie',cookie);
  if (authorization !== undefined) requestHeaders.set('Authorization',authorization);
  if (data !== undefined) { requestHeaders.set('Content-Type','application/json'); requestHeaders.set('Origin',origin); }
  return worker.fetch(new Request(origin+'/api/'+path,{method:data===undefined?'GET':'POST',headers:requestHeaders,body:data===undefined?undefined:JSON.stringify(data)}),env);
}
async function expect(path,options,status=200) {
  const response=await call(path,options);
  assert.equal(response.status,status,`${path}: expected ${status}, got ${response.status}: ${await response.clone().text()}`);
  assertions++;
  return response;
}
async function login(student,options={}) {
  const response=await expect('login',{...options,data:{student,password}});
  const result=await response.json();
  const admin=!!result.admin;
  const token=admin?result.adminSession:result.session;
  assert.match(token,/^[a-f0-9]{64}$/); assertions++;
  const cookieName=admin?'campus_admin':'campus_session';
  assert.ok(response.headers.get('set-cookie').includes(cookieName+'='+token)); assertions++;
  assert.match(response.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Lax/); assertions++;
  // http origin (local dev) must still be able to store the cookie: no Secure attribute there.
  const insecure=await worker.fetch(new Request('http://localhost/api/login',{method:'POST',headers:new Headers({'Content-Type':'application/json',Origin:'http://localhost','X-Campus-View':'student'}),body:JSON.stringify({student:'s2',password})}),env);
  const insecureCookie=insecure.headers.get('set-cookie');
  assert.ok(insecureCookie); assert.doesNotMatch(insecureCookie,/Secure/); assertions+=2;
  const hash=Buffer.from(await webcrypto.subtle.digest('SHA-256',new TextEncoder().encode(token))).toString('hex');
  const table=admin?'admin_sessions':'sessions';
  const row=db.prepare(`SELECT expires FROM ${table} WHERE token=?`).get(hash);
  assert.ok(row); assert.equal(db.prepare(`SELECT 1 FROM ${table} WHERE token=?`).get(token),undefined); assertions+=2;
  const duration=admin?8*3600:7*86400;
  assert.ok(Math.abs(row.expires-Date.now()-duration*1000)<10000); assertions++;
  return {token,cookie:cookieName+'='+token,hash};
}
try {
  const a=await login('s1');
  for (const credentials of [{cookie:a.cookie},{token:a.token},{authorization:'Bearer '+a.token}]) {
    const me=await (await expect('me',credentials)).json();
    assert.equal(me.profile.name,'Student One'); assertions++;
    for (const path of ['posts','posts/popular','messages','stickers']) await expect(path,credentials);
  }
  await expect('profile',{token:a.token,data:{nickname:'Fixture'}});
  const b=await login('s2');
  const old='0'.repeat(64);
  const fresh=await login('s1',{cookie:a.cookie});
  await expect('posts',{cookie:a.cookie,token:fresh.token});
  await expect('posts',{cookie:'campus_session='+old,token:fresh.token});
  const me=await (await expect('me',{cookie:b.cookie,token:fresh.token,authorization:'Bearer '+b.token})).json();
  assert.equal(me.profile.name,'Student One','custom header wins over valid bearer and cookie'); assertions++;
  await expect('posts',{cookie:fresh.cookie,token:old,authorization:'Bearer '+fresh.token},401);
  await expect('posts',{cookie:fresh.cookie,token:'invalid'},401);
  // A non-token Authorization (hosting gateway identity JWT) must be ignored, not fatal:
  // the gateway injects/rewrites Authorization on every request, public ones included.
  await expect('posts',{cookie:fresh.cookie,authorization:'Bearer invalid'});
  await expect('status',{cookie:fresh.cookie,authorization:'Bearer eyJhbGciOiJIUzI1NiJ9.platform.payload'});
  // A 64-hex Authorization that is not a live session still fails closed (no cookie fallback).
  await expect('posts',{cookie:fresh.cookie,authorization:'Bearer '+old},401);
  await expect('posts?token='+fresh.token,{},401);
  await expect('posts',{},401);
  await expect('posts',{token:a.token},401);

  // Actual writes, object storage and message recipient checks.
  await expect('posts',{token:b.token,data:{body:'Peer post',identity:'named'}},201);
  const peerPost=Number(db.prepare('SELECT MAX(id) AS id FROM posts').get().id);
  await expect('messages',{token:fresh.token,data:{postId:peerPost,body:'Hello'}},201);
  const inbox=await (await expect('messages',{token:b.token})).json();
  assert.ok(JSON.stringify(inbox).includes('Hello')); assertions++;
  await expect('messages/thread?postId='+peerPost,{token:fresh.token});
  const image=Buffer.from([137,80,78,71,13,10,26,10,0]).toString('base64');
  await expect('posts',{token:fresh.token,data:{body:'Image',identity:'named',image}},201);
  const imagePost=Number(db.prepare('SELECT MAX(id) AS id FROM posts').get().id);
  const media=await expect('media/posts/'+imagePost,{token:fresh.token});
  assert.equal(media.headers.get('content-type'),'image/png');
  assert.equal(Buffer.from(await media.arrayBuffer()).toString('base64'),image); assertions+=2;
  await expect('media/posts/'+imagePost,{},401);
  await expect('media/posts/'+imagePost+'?token='+fresh.token,{},401);

  // Every student sees the same shared wall, including anonymous/nickname posts.
  db.prepare('INSERT INTO roster(student,name,password,nickname) SELECT ?,?,password,? FROM roster WHERE student=?').run('s3','Student Three','Third','s1');
  const third=await login('s3');
  for (const [credentials,identity] of [[fresh,'named'],[b,'anonymous'],[third,'nickname']]) {
    await expect('posts',{token:credentials.token,data:{body:'Shared visibility '+identity,identity}},201);
  }
  // Cross the page boundary so equality cannot hide an account-specific cursor bug.
  for(let i=0;i<25;i++) db.prepare('INSERT INTO posts(student,anonymous,body,category,created) VALUES(?,?,?,?,?)').run('s3',0,'Pagination '+i,'',Date.now());
  async function sharedIds(credentials) {
    const ids=[]; let cursor;
    do {
      const result=await (await expect('posts'+(cursor?'?before='+cursor:''),{token:credentials.token})).json();
      ids.push(...result.posts.map(post=>post.id)); cursor=result.next;
    } while(cursor);
    return ids;
  }
  const allIds=db.prepare('SELECT id FROM posts WHERE deleted_at IS NULL ORDER BY id DESC').all().map(row=>row.id);
  for(const credentials of [fresh,b,third]) { assert.deepEqual(await sharedIds(credentials),allIds,'all accounts see all authors across pages'); assertions++; }

  // Public data-source fingerprint: proves whether two URLs share one database.
  const status=await (await expect('status',{})).json();
  assert.match(status.instance,/^[a-f0-9]{16}$/); assertions++;
  assert.equal(status.admin.ownerConfigured,true); assert.equal(status.admin.delegateConfigured,true); assertions+=2;
  assert.equal(status.data.registered,db.prepare('SELECT COUNT(*) AS n FROM roster WHERE password IS NOT NULL').get().n); assertions++;
  assert.equal(status.data.posts,db.prepare('SELECT COUNT(*) AS n FROM posts WHERE deleted_at IS NULL').get().n); assertions++;
  assert.equal((await (await expect('status',{})).json()).instance,status.instance); assertions++;
  const statusText=JSON.stringify(status);
  const storedPass=db.prepare("SELECT password FROM roster WHERE student='s1'").get().password;
  for(const secret of ['Student One','Student Three','fixture-salt',storedPass]) { assert.equal(statusText.includes(secret),false,'status leaks '+secret); assertions++; }
  const wrong=await call('login',{view:'admin',data:{student:'delegate',password:'wrong-password'}});
  assert.equal(wrong.status,401); assert.match((await wrong.json()).error,/管理员密码不正确/); assertions+=2;

  const delegate=await login('delegate',{view:'admin'});
  for (const credentials of [{cookie:delegate.cookie},{token:delegate.token}]) {
    const me=await (await expect('me',{view:'admin',...credentials})).json();
    assert.equal(me.admin,true); assert.equal(me.delegateAdmin,true); assertions+=2;
    await expect('admin/posts',{view:'admin',...credentials});
    await expect('media/posts/'+imagePost,{view:'admin',...credentials});
  }
  await expect('admin/team',{view:'admin',token:delegate.token},403);
  // Full backup dump: admins only, content tables present, credentials excluded.
  await expect('admin/export',{token:fresh.token},403);
  await expect('admin/export',{view:'admin',cookie:delegate.cookie});
  const backup=await (await call('admin/export',{view:'admin',cookie:delegate.cookie})).json();
  assert.equal(backup.version,1); assertions++;
  assert.ok(backup.tables.roster.length>0 && backup.tables.posts.length>0); assertions++;
  assert.ok(!('sessions' in backup.tables) && !('admin_sessions' in backup.tables),'backup must never include session credentials'); assertions++;
  assert.ok(Array.isArray(backup.media) && backup.media.some(item=>item.kind==='posts' && item.id===imagePost)); assertions++;
  await expect('admin/export/media?key=nope.png',{view:'admin',cookie:delegate.cookie},404);
  const imageKey=backup.media.find(item=>item.kind==='posts' && item.id===imagePost).key;
  const exported=await call('admin/export/media?key='+encodeURIComponent(imageKey),{view:'admin',cookie:delegate.cookie});
  assert.equal(exported.status,200); assert.ok((await exported.arrayBuffer()).byteLength>0); assertions+=2;
  await expect('admin/posts',{token:fresh.token},403);
  await expect('posts',{view:'admin',cookie:fresh.cookie},401);
  await expect('posts',{token:delegate.token},401);
  await expect('admin/posts',{view:'admin',token:fresh.token},403);
  await expect('admin/posts',{view:'student',cookie:delegate.cookie},403);
  await expect('media/posts/'+imagePost,{view:'student',cookie:delegate.cookie},401);
  await expect('media/posts/'+imagePost,{view:'admin',cookie:fresh.cookie},401);
  await expect('admin/posts',{view:'admin',cookie:'campus_admin='+old,token:delegate.token});
  await expect('admin/posts',{view:'admin',cookie:delegate.cookie,token:old},403);
  const studentMe=await (await expect('me',{cookie:fresh.cookie+'; '+delegate.cookie})).json();
  assert.equal(studentMe.admin,false); assertions++;
  const adminMe=await (await expect('me',{view:'admin',cookie:fresh.cookie+'; '+delegate.cookie})).json();
  assert.equal(adminMe.profile,null); assertions++;

  const owner=await login('owner',{view:'admin',headers:ownerHeaders});
  await expect('admin/team',{view:'admin',token:owner.token,headers:ownerHeaders});
  await expect('admin/posts',{view:'admin',token:owner.token},403);
  await expect('media/posts/'+imagePost,{view:'admin',token:owner.token},401);
  const noIdentity=await (await expect('me',{view:'admin',token:owner.token})).json();
  assert.equal(noIdentity.admin,false); assert.equal(noIdentity.ownerAdmin,false); assertions+=2;
  await expect('admin/posts',{view:'admin',token:owner.token,headers:{'oai-authenticated-user-email':'other@example.test','oai-authenticated-user-id':'other'}},403);
  await expect('admin/posts',{view:'admin',headers:ownerHeaders},403);

  await expect('logout',{cookie:'campus_session='+old,token:fresh.token,data:{}});
  await expect('posts',{token:fresh.token},401);
  await expect('posts',{cookie:fresh.cookie},401);
  await expect('admin/posts',{view:'admin',token:delegate.token});
  await expect('logout',{view:'admin',cookie:'campus_admin='+old,token:delegate.token,data:{}});
  await expect('admin/posts',{view:'admin',token:delegate.token},403);
  await expect('posts',{token:b.token});
  const revoked=await login('delegate',{view:'admin'});
  await expect('admin/team/remove',{view:'admin',token:owner.token,headers:ownerHeaders,data:{student:'delegate'}});
  await expect('admin/posts',{view:'admin',token:revoked.token},403);
  await expect('media/posts/'+imagePost,{view:'admin',token:revoked.token},401);
  const cookieStudent=await login('s2');
  await expect('logout',{cookie:cookieStudent.cookie,data:{}});
  await expect('posts',{token:cookieStudent.token},401);
  await expect('admin/posts',{view:'admin',cookie:owner.cookie,headers:ownerHeaders});
  await expect('logout',{view:'admin',cookie:owner.cookie,headers:ownerHeaders,data:{}});
  await expect('admin/posts',{view:'admin',token:owner.token,headers:ownerHeaders},403);
  // Rotating a staff password from the site outranks the configured hash.
  const rotateOwner=await login('owner',{view:'admin',headers:ownerHeaders});
  const siblingOwner=await login('owner',{view:'admin',headers:ownerHeaders});
  const rotatedOwner='Owner9xRotated';
  const short=await call('admin/credentials',{view:'admin',token:rotateOwner.token,headers:ownerHeaders,data:{currentPassword:password,newPassword:'short'}});
  assert.equal(short.status,400); assertions++;
  await expect('admin/credentials',{view:'admin',token:rotateOwner.token,headers:ownerHeaders,data:{currentPassword:password,newPassword:rotatedOwner}});
  assert.equal((await (await expect('status',{})).json()).admin.ownerPasswordRotated,true); assertions++;
  const badCurrent=await call('admin/credentials',{view:'admin',token:rotateOwner.token,headers:ownerHeaders,data:{currentPassword:'wrong-current',newPassword:'Another9xPass'}});
  assert.equal(badCurrent.status,401); assertions++;
  await expect('admin/credentials',{token:fresh.token,data:{currentPassword:rotatedOwner,newPassword:'Student9xPass'}},403);
  await expect('admin/posts',{view:'admin',token:rotateOwner.token,headers:ownerHeaders});
  await expect('admin/posts',{view:'admin',token:siblingOwner.token,headers:ownerHeaders},403);
  assert.equal((await call('login',{view:'admin',headers:ownerHeaders,data:{student:'owner',password}})).status,401,'configured hash retired'); assertions++;
  assert.equal((await call('login',{view:'admin',headers:ownerHeaders,data:{student:'owner',password:rotatedOwner}})).status,200); assertions++;
  db.prepare('UPDATE sessions SET expires=0 WHERE token=?').run(b.hash);
  await expect('posts',{token:b.token},401);
  // ── 字段级加密：姓名以密文落库，接口返回明文，盲索引保证注册与找回密码仍可用 ──
  const secretName='隐私 测试';
  assert.equal((await call('roster',{view:'admin',token:rotateOwner.token,headers:ownerHeaders,data:{rows:[{student:'enc1001',name:secretName},{student:'enc1002',name:'备份 名单'}]}})).status,200); assertions++;
  const storedName=db.prepare('SELECT name,name_hash FROM roster WHERE student=?').get('enc1001');
  assert.ok(storedName.name.startsWith('enc:v1:'),'name must be stored as ciphertext'); assertions++;
  assert.ok(!storedName.name.includes('隐私'),'plaintext name must not remain in the database'); assertions++;
  assert.match(storedName.name_hash,/^[a-f0-9]{64}$/); assertions++;
  const search=await (await call('admin/users?q='+encodeURIComponent('隐私'),{view:'admin',token:rotateOwner.token,headers:ownerHeaders})).json();
  await expect('register',{data:{student:'enc1001',name:secretName,password:'Enc9xPassw0rd'}});
  assert.equal((await call('register',{data:{student:'enc1002',name:'错误 姓名',password:'Enc9xPassw0rd'}})).status,401); assertions++;
  assert.equal((await call('login',{data:{student:'enc1001',password:'Enc9xPassw0rd'}})).status,200); assertions++;
  const searchAfter=await (await call('admin/users?q='+encodeURIComponent('隐私'),{view:'admin',token:rotateOwner.token,headers:ownerHeaders})).json();
  assert.equal(search.users.length,0); assert.equal(searchAfter.users.length,1); assert.equal(searchAfter.users[0].name,secretName); assertions+=3;
  await expect('password-resets',{data:{student:'enc1001',name:secretName}},202);
  const resetName=db.prepare('SELECT id,name,name_hash FROM password_resets WHERE student=?').get('enc1001');
  assert.ok(resetName.name.startsWith('enc:v1:') && /^[a-f0-9]{64}$/.test(resetName.name_hash)); assertions++;
  await expect('password-resets/issue',{view:'admin',token:rotateOwner.token,headers:ownerHeaders,data:{id:resetName.id}});
  // 上报 → 审核通过：名册里的姓名仍然是密文，管理员列表仍显示明文。
  await expect('roster-reports',{data:{student:'enc2001',name:'上报 姓名'}},202);
  const report=db.prepare('SELECT id,name FROM roster_reports WHERE student=?').get('enc2001');
  assert.ok(report.name.startsWith('enc:v1:')); assertions++;
  await expect('roster-reports/review',{view:'admin',token:rotateOwner.token,headers:ownerHeaders,data:{id:report.id,decision:'approve'}});
  assert.ok(db.prepare('SELECT name FROM roster WHERE student=?').get('enc2001').name.startsWith('enc:v1:')); assertions++;
  const approvedList=await (await call('admin/users?q=enc2001',{view:'admin',token:rotateOwner.token,headers:ownerHeaders})).json();
  await expect('register',{data:{student:'enc2001',name:'上报 姓名',password:'Report9xPass'}});
  assert.equal((await (await call('login',{data:{student:'enc2001',password:'Report9xPass'}})).json()).profile.name,'上报 姓名'); assertions++;
  // A real hosting gateway injects its own Authorization (identity JWT) on every request
  // and may rewrite ours; app auth must keep working through X-Campus-Token / cookie.
  const gatewayJwt='Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig';
  await expect('me',{token:rotateOwner.token,authorization:gatewayJwt,headers:ownerHeaders});
  const gatewayLogin=await call('login',{view:'admin',headers:ownerHeaders,authorization:gatewayJwt,data:{student:'owner',password:rotatedOwner}});
  assert.equal(gatewayLogin.status,200,'gateway Authorization must not block login'); assertions++;
  const gatewayToken=(await gatewayLogin.json()).adminSession;
  await expect('me',{view:'admin',token:gatewayToken,authorization:gatewayJwt,headers:ownerHeaders});
  await expect('logout',{view:'admin',token:gatewayToken,headers:ownerHeaders,data:{}});
  env.CAMPUS_RATE_LIMIT='on'; env.CAMPUS_RATE_COMMENT='2';
  const limiter=(await (await call('login',{data:{student:'s1',password}})).json()).session;
  await expect('posts',{token:limiter,data:{body:'限流测试投稿',identity:'named'}},201);
  const throttlePost=db.prepare('SELECT MAX(id) AS id FROM posts').get().id;
  const comment=()=>call('posts/comments',{token:limiter,data:{post:throttlePost,body:'限流测试',identity:'named'}});
  assert.equal((await comment()).status,201); assert.equal((await comment()).status,201); assert.equal((await comment()).status,429); assertions+=3;
  delete env.CAMPUS_RATE_COMMENT; env.CAMPUS_RATE_LIMIT='off';
  // 审计：登录、注册、改密码、导入、删除都留痕，且不含密码或正文。
  const trail=await (await call('admin/audit',{view:'admin',token:rotateOwner.token,headers:ownerHeaders})).json();
  const actions=trail.entries.map(entry=>entry.action);
  assert.ok(actions.includes('login'),'audit must record logins'); assertions++;
  assert.ok(actions.includes('register'),'audit must record registrations'); assertions++;
  assert.ok(actions.includes('credentials.rotate'),'audit must record password rotation'); assertions++;
  assert.ok(actions.includes('roster.import'),'audit must record roster imports'); assertions++;
  assert.ok(actions.includes('reset.issue'),'audit must record reset codes'); assertions++;
  assert.equal((await call('admin/audit',{token:limiter})).status,403,'only admins may read the audit log'); assertions++;
  assert.ok(trail.entries.every(entry=>entry.role&&entry.action&&entry.at>0),'audit rows must carry role/action/time'); assertions++;
  assert.ok(trail.entries.every(entry=>!/password|Enc9xPassw0rd|Report9xPass/.test(String(entry.detail||''))),'audit details must not hold passwords'); assertions++;
  // ── 存量明文姓名一次性加密（幂等、仅后台、缺密钥时拒绝） ──
  const plainText=db.prepare("SELECT COUNT(*) AS n FROM roster WHERE name<>'' AND name NOT LIKE 'enc:v1:%'").get().n;
  assert.ok(plainText>0,'fixture keeps plaintext rows so the upgrade path is covered'); assertions++;
  assert.equal((await call('admin/encrypt-names',{token:limiter,data:{}})).status,403,'only admins may seal names'); assertions++;
  const sealed=await (await call('admin/encrypt-names',{view:'admin',token:rotateOwner.token,headers:ownerHeaders,data:{}})).json();
  assert.equal(sealed.changed,plainText,'every plaintext name must be sealed'); assertions++;
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM roster WHERE name<>'' AND name NOT LIKE 'enc:v1:%'").get().n,0); assertions++;
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM roster WHERE name<>'' AND (name_hash IS NULL OR name_hash='')").get().n,0,'sealing must also fill the blind index for every named row'); assertions++;
  const resealed=await (await call('admin/encrypt-names',{view:'admin',token:rotateOwner.token,headers:ownerHeaders,data:{}})).json();
  assert.equal(resealed.changed,0,'sealing again must change nothing'); assertions++;
  const keptKey=env.CAMPUS_DATA_KEY; delete env.CAMPUS_DATA_KEY;
  assert.equal((await call('admin/encrypt-names',{view:'admin',token:rotateOwner.token,headers:ownerHeaders,data:{}})).status,409,'sealing without a key must be refused'); assertions++;
  env.CAMPUS_DATA_KEY=keptKey;
  const afterSeal=await (await call('admin/audit',{view:'admin',token:rotateOwner.token,headers:ownerHeaders})).json();
  assert.ok(afterSeal.entries.some(entry=>entry.action==='data.encrypt'),'sealing must leave an audit entry'); assertions++;
  // 配置密钥后的首次访问自动升级遗留明文（用 site_meta 认领，只跑一次）。
  db.prepare("INSERT INTO roster(student,name,nickname) VALUES('auto1','遗留 明文','')").run();
  db.prepare("DELETE FROM site_meta WHERE key='names_sealed'").run();
  delete env.CAMPUS_AUTO_SEAL;
  await call('status',{});
  assert.ok(db.prepare('SELECT name FROM roster WHERE student=?').get('auto1').name.startsWith('enc:v1:'),'first request after enabling the key must seal leftover plaintext'); assertions++;
  assert.ok(db.prepare("SELECT value FROM site_meta WHERE key='names_sealed'").get(),'sealing must leave a one-time marker'); assertions++;
  db.prepare("INSERT INTO roster(student,name,nickname) VALUES('auto2','另一 明文','')").run();
  await call('status',{});
  assert.ok(!db.prepare('SELECT name FROM roster WHERE student=?').get('auto2').name.startsWith('enc:v1:'),'the marker must stop repeated seals'); assertions++;
  // ── 静态资源：页面不缓存，样式/脚本用 ETag 条件请求 ──
  const css=await worker.fetch(new Request(origin+'/style.css'),env);
  assert.equal(css.status,200); assert.equal(css.headers.get('cache-control'),'no-cache'); const etag=css.headers.get('etag'); assert.match(etag,/^"[a-f0-9]{16}"$/); assertions+=3;
  const revalidated=await worker.fetch(new Request(origin+'/style.css',{headers:{'If-None-Match':etag}}),env);
  assert.equal(revalidated.status,304); assert.equal(await revalidated.text(),''); assertions+=2;
  const pageResponse=await worker.fetch(new Request(origin+'/'),env);
  assert.equal(pageResponse.headers.get('cache-control'),'no-store'); assert.match(await pageResponse.text(),/<script defer src="\/app\.js">/); assertions+=2;
  console.log(`PASS: ${assertions} real-worker session assertions; SQLite :memory: + in-memory R2; no persistent data touched.`);
} finally { db.close(); }
