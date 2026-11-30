// Dependency-free browser smoke test. Uses isolated fixtures; never opens .dev/campus.db.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { page, style, client, schoolMark } from '../ui.mjs';

const edge = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const output = path.resolve('artifacts');
await mkdir(output, { recursive: true });
const profileDir = await mkdtemp(path.join(os.tmpdir(), 'campus-ui-'));
let signedIn = false;
const post = {id:1,body:'今天在校园里发现了一场很美的日落。\n愿每一份平凡的日常，都有被记录的意义。',author:'测试同学',created:Date.now(),likes:3,liked:false,commentCount:0,commentPreview:[],canMessage:true};
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const assets = {'/':[page,'text/html'], '/admin':[page,'text/html'], '/style.css':[style,'text/css'], '/app.js':[client,'text/javascript'], '/school-mark.png':[schoolMark,'image/png']};
  if (assets[pathname]) {
    res.writeHead(200, {'content-type':assets[pathname][1], 'content-security-policy':"default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'"});
    res.end(assets[pathname][0]); return;
  }
  let data = {};
  if (pathname === '/api/login') signedIn = true;
  if (pathname === '/api/me' || pathname === '/api/login') data = {profile:signedIn ? {name:'测试同学',nickname:'小十一'} : null,admin:false,owner:false,ownerAdmin:false};
  else if (pathname === '/api/posts' || pathname === '/api/posts/popular') data = {posts:signedIn ? [post] : [],next:null};
  else if (pathname === '/api/stickers') data = {stickers:[],next:null};
  else if (pathname === '/api/posts/like') { post.liked = !post.liked; post.likes += post.liked ? 1 : -1; data = post; }
  res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify(data));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = spawn(edge, ['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port=9335','--remote-allow-origins=*','--user-data-dir=' + profileDir,'about:blank'], {stdio:'ignore'});
let socket;
try {
  let targets;
  for (let attempt=0; attempt<100; attempt++) {
    try { targets = await (await fetch('http://127.0.0.1:9335/json/list')).json(); break; }
    catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  assert.ok(targets, 'Edge CDP must be available');
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise(resolve => socket.addEventListener('open', resolve, {once:true}));
  let sequence = 0;
  const waiting = new Map();
  const errors = [];
  socket.addEventListener('message', ({data}) => {
    const message = JSON.parse(data);
    if (message.id) { const pending=waiting.get(message.id); waiting.delete(message.id); if (message.error) pending.reject(new Error(JSON.stringify(message.error))); else pending.resolve(message.result); }
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text + ' ' + JSON.stringify(message.params.exceptionDetails.exception));
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') errors.push(message.params.entry.text);
  });
  const send = (method, params={}) => new Promise((resolve,reject) => { const id=++sequence; waiting.set(id,{resolve,reject}); socket.send(JSON.stringify({id,method,params})); });
  const evaluate = async expression => {
    const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const until = async expression => {
    for(let i=0;i<100;i++) { if(await evaluate(expression)) return; await new Promise(resolve=>setTimeout(resolve,50)); }
    throw new Error('Timed out: '+expression);
  };
  const screenshot = async name => {
    const {data}=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
    await writeFile(path.join(output,name+'.png'),Buffer.from(data,'base64'));
  };
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1100,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:origin});
  await until('document.querySelector(".empty-state button") && document.querySelector("#refresh-feed").onclick');
  assert.equal(await evaluate('document.querySelectorAll("#posts .student-post").length'),0);
  assert.equal(await evaluate('document.querySelector("#sticker-wall").hidden'),true);
  const ids = await evaluate('[...document.querySelectorAll("[id]")].map(e=>e.id)');
  assert.equal(ids.length,new Set(ids).size,'DOM ids must be unique');
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'),'Desktop must not overflow');
  await screenshot('home-desktop');
  await evaluate('document.querySelector("#hero-entry").click()');
  assert.ok(await evaluate('document.querySelector("#dialog").open'),'Hero CTA opens login');
  await evaluate('document.querySelector("#switch").click()');
  assert.ok(await evaluate('!!document.querySelector("input[name=name]")'),'Registration switch works');
  await evaluate('document.querySelector("#switch").click(); document.querySelector("input[name=student]").value="20260001"; document.querySelector("input[name=password]").value="smoke-test-only"; document.querySelector("#dialog-content form").requestSubmit(document.querySelector("#dialog-content .primary"))');
  await until('document.querySelectorAll("#posts .student-post").length === 1');
  assert.equal(await evaluate('document.querySelector("#entry").textContent'),'我的资料');
  await until('!document.querySelector("#popular-wall").hidden');
  await evaluate('document.querySelector(".post-like").click()');
  await until('document.querySelector(".post-like").getAttribute("aria-pressed") === "true"');
  await screenshot('feed-desktop');
  await evaluate('document.querySelector("#write").click()');
  assert.ok(await evaluate('!!document.querySelector("textarea[name=body]")'),'Compose remains available');
  await evaluate('document.querySelector("#close").click(); document.querySelector("#theme-toggle").click()');
  const theme = await evaluate('document.documentElement.dataset.theme');
  await screenshot('feed-theme');
  await send('Page.reload');
  await until('document.querySelector("#entry").textContent === "我的资料"');
  assert.equal(await evaluate('document.documentElement.dataset.theme'),theme,'Theme persists');
  for(const width of [320,390,768]) {
    await send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:true});
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'),'No overflow at '+width);
    if(width === 390) await screenshot('feed-mobile');
  }
  await send('Page.navigate',{url:origin+'/admin'});
  await until('document.querySelector("#admin-panel") && !document.querySelector("#admin-panel").hidden && document.querySelector("#admin-login").onclick');
  assert.ok(await evaluate('document.querySelector("#home-hero").hidden && document.querySelector("#community-layout").hidden'),'Admin page hides student content');
  await evaluate('document.querySelector("#admin-login").click()');
  assert.ok(await evaluate('!!document.querySelector("#admin-content input[name=student]")'),'Admin form mounts in admin panel');
  await screenshot('admin-mobile');
  assert.deepEqual(errors,[],'No browser runtime/CSP errors');
  console.log('PASS: guest privacy, unique IDs, login/register, authenticated feed, popular posts, likes, compose, persisted theme, 320/390/768px layouts, admin isolation, zero runtime/CSP errors.');
  console.log('Screenshots: '+output);
} finally {
  socket?.close(); browser.kill(); await new Promise(resolve=>server.close(resolve));
}
