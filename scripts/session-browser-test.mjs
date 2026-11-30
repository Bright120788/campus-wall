// Edge integration against the real worker. No production requests or persistent DBs.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';
import { createSessionFixture } from './session-fixture.mjs';

const fixture=await createSessionFixture();
const requests=[];
const failures=[];
let origin;
const stale='0'.repeat(64);
// Phase 1 (default) mimics a gateway that strips Set-Cookie; phase 2 keeps it.
let keepCookies=false, injectStale=true;
const server=http.createServer(async (req,res) => {
  try {
    if(req.url==='/favicon.ico') { res.writeHead(204); res.end(); return; }
    // Gateway replaces Authorization, injects an obsolete app cookie in phase 1,
    // and only survives X-Campus-Token there.
    const headers=new Headers();
    for (const [key,value] of Object.entries(req.headers)) if (value!==undefined && key!=='host') headers.set(key,Array.isArray(value)?value.join(', '):value);
    // Phase 1 simulates a gateway that rewrites Authorization with a bogus 64-hex token;
    // phase 2 uses the platform identity JWT a real gateway injects.
    headers.set('Authorization', keepCookies ? 'Bearer eyJhbGciOiJIUzI1NiJ9.platform.payload' : 'Bearer '+'f'.repeat(64));
    if (injectStale) headers.set('Cookie','campus_session='+stale);
    const chunks=[]; for await (const chunk of req) chunks.push(chunk);
    const body=Buffer.concat(chunks);
    const response=await worker.fetch(new Request(origin+req.url,{method:req.method,headers,body:['GET','HEAD'].includes(req.method)?undefined:body}),fixture.env);
    requests.push({url:req.url,method:req.method,status:response.status,token:headers.get('X-Campus-Token')});
    const output={};
    for (const [key,value] of response.headers) if (keepCookies || key.toLowerCase()!=='set-cookie') output[key]=value;
    if (keepCookies) {
      const cookies=response.headers.getSetCookie();
      if (cookies.length) output['set-cookie']=cookies;
    }
    res.writeHead(response.status,output); res.end(Buffer.from(await response.arrayBuffer()));
  } catch(error) { failures.push(String(error)); res.writeHead(500);res.end('Fixture failure'); }
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
origin='http://127.0.0.1:'+server.address().port;
// Reserve an ephemeral CDP port instead of colliding with another browser run.
const reservation=http.createServer();
await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
const debugPort=reservation.address().port;
await new Promise(resolve=>reservation.close(resolve));
const profileDir=await mkdtemp(path.join(os.tmpdir(),'campus-session-browser-'));
const edge=process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser=spawn(edge,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port='+debugPort,'--remote-allow-origins=*','--user-data-dir='+profileDir,'about:blank'],{stdio:'ignore'});
let socket;
try {
  let targets;
  for(let i=0;i<100;i++) { try {targets=await (await fetch('http://127.0.0.1:'+debugPort+'/json/list')).json();break;} catch {await new Promise(resolve=>setTimeout(resolve,100));} }
  assert.ok(targets,'Edge CDP must start');
  socket=new WebSocket(targets.find(target=>target.type==='page').webSocketDebuggerUrl);
  await new Promise(resolve=>socket.addEventListener('open',resolve,{once:true}));
  let sequence=0;
  const waiting=new Map();
  const browserErrors=[];
  socket.addEventListener('message',({data})=>{
    const message=JSON.parse(data);
    if(message.id) { const pending=waiting.get(message.id); waiting.delete(message.id); if(message.error) pending.reject(new Error(JSON.stringify(message.error)));else pending.resolve(message.result); }
    if(message.method==='Fetch.requestPaused') {
      const local=message.params.request.url.startsWith(origin+'/');
      send(local?'Fetch.continueRequest':'Fetch.failRequest',local?{requestId:message.params.requestId}:{requestId:message.params.requestId,errorReason:'BlockedByClient'}).catch(error=>browserErrors.push(String(error)));
    }
    if(message.method==='Runtime.exceptionThrown') browserErrors.push(JSON.stringify(message.params.exceptionDetails));
    if(message.method==='Log.entryAdded' && message.params.entry.level==='error') browserErrors.push(message.params.entry.text);
  });
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence;waiting.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(result.exceptionDetails)throw new Error(JSON.stringify(result.exceptionDetails));return result.result.value;};
  const until=async expression=>{for(let i=0;i<150;i++){if(await evaluate(expression))return;await new Promise(resolve=>setTimeout(resolve,50));}throw new Error('Timed out: '+expression+'; browser errors: '+JSON.stringify(browserErrors));};
  await send('Runtime.enable');await send('Page.enable');await send('Log.enable');
  await send('Network.enable');
  await send('Fetch.enable',{patterns:[{urlPattern:'http://*',requestStage:'Request'},{urlPattern:'https://*',requestStage:'Request'}]});
  await send('Page.navigate',{url:origin});
  await until('document.querySelector("#hero-entry")?.onclick && document.querySelector("#entry").textContent === "登录 / 注册"');
  await evaluate('document.querySelector("#hero-entry").click()');
  await evaluate('document.querySelector("input[name=student]").value="s1";document.querySelector("input[name=password]").value='+JSON.stringify(fixture.password)+';document.querySelector("#dialog-content form").requestSubmit(document.querySelector("#dialog-content .primary"))');
  await until('document.querySelector("#entry").textContent === "我的资料" && !document.querySelector("#dialog").open');
  const token=await evaluate('sessionStorage.getItem("campus_session")');
  assert.match(token,/^[a-f0-9]{64}$/);
  assert.ok(requests.some(request=>request.url==='/api/me' && request.token===token),'login verified by subsequent real /me');
  assert.equal(await evaluate('document.cookie.includes("campus_session")'),false,'gateway dropped Set-Cookie');
  await evaluate('document.querySelector("#entry").click();document.querySelector("input[name=nickname]").value="Browser Fixture";document.querySelector("#dialog-content form").requestSubmit(document.querySelector("#dialog-content .primary"))');
  await until('document.querySelector("#message").textContent === "昵称已保存。"');
  assert.equal(fixture.db.prepare('SELECT nickname FROM roster WHERE student=?').get('s1').nickname,'Browser Fixture');
  await evaluate('document.querySelector("#close").click();document.querySelector("#write").click()');
  // A valid one-pixel PNG, submitted through the actual file input/FileReader path.
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=';
  await evaluate('(()=>{const bytes=Uint8Array.from(atob('+JSON.stringify(png)+'),c=>c.charCodeAt(0));const transfer=new DataTransfer();transfer.items.add(new File([bytes],"pixel.png",{type:"image/png"}));document.querySelector("input[name=image]").files=transfer.files;document.querySelector("textarea[name=body]").value="Browser real-worker image";document.querySelector("select[name=identity]").value="named";document.querySelector("#dialog-content form").requestSubmit(document.querySelector("#dialog-content .primary"));})()');
  await until('[...document.querySelectorAll("#posts img")].some(img=>img.src.startsWith("blob:") && img.complete && img.naturalWidth === 1)');
  assert.equal(fixture.objects.size,1,'image persisted only to memory R2');
  assert.ok(requests.some(request=>/^\/api\/media\/posts\/\d+$/.test(request.url) && request.status===200 && request.token===token));
  await send('Page.reload');
  await until('document.querySelector("#entry")?.textContent === "我的资料" && [...document.querySelectorAll("#posts img")].some(img=>img.src.startsWith("blob:") && img.complete && img.naturalWidth === 1)');
  await evaluate('document.querySelector("#entry").click();document.querySelector("#logout").click()');
  await until('document.querySelector("#entry").textContent === "登录 / 注册"');
  assert.equal(await evaluate('sessionStorage.getItem("campus_session")'),null);
  assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n,0,'logout revoked actual portable session despite stale cookie');
  assert.ok(requests.every(request=>!/[?&]token=/.test(request.url) && !/[a-f0-9]{64}/.test(request.url)),'no full session credentials in any request URL');
  assert.deepEqual(failures,[]);
  assert.deepEqual(browserErrors,[],'no browser runtime/CSP/image errors');
  console.log('PASS phase 1: real Edge → HTTP gateway (no Set-Cookie) → worker: stale cookie, overwritten Authorization, header-transported session, profile, PNG upload/blob image, reload, logout revocation, no token URLs.');

  // Phase 2: same worker, but the gateway keeps Set-Cookie. The session must then live
  // only in the HttpOnly cookie: nothing readable from JS, and still valid after reload.
  keepCookies=true; injectStale=false;
  const mediaFrom=requests.length;
  await send('Page.navigate',{url:origin});
  await until('document.querySelector("#hero-entry")?.onclick && document.querySelector("#entry").textContent === "登录 / 注册"');
  await evaluate('document.querySelector("#hero-entry").click()');
  await until('document.querySelector("input[name=student]") && document.querySelector("#dialog").open');
  await evaluate('document.querySelector("input[name=student]").value="s2";document.querySelector("input[name=password]").value='+JSON.stringify(fixture.password)+';document.querySelector("#dialog-content form").requestSubmit(document.querySelector("#dialog-content .primary"))');
  await until('document.querySelector("#entry").textContent === "我的资料" && !document.querySelector("#dialog").open');
  assert.equal(await evaluate('sessionStorage.getItem("campus_session")'),null,'cookie mode must not persist a token');
  assert.equal(await evaluate('document.cookie.includes("campus_session")'),false,'HttpOnly cookie is invisible to scripts');
  await send('Page.reload');
  await until('document.querySelector("#entry")?.textContent === "我的资料" && [...document.querySelectorAll("#posts img")].some(img=>img.src.startsWith("blob:") && img.complete && img.naturalWidth === 1)');
  assert.equal(await evaluate('sessionStorage.getItem("campus_session")'),null,'reload authenticated by the cookie alone');
  assert.ok(requests.slice(mediaFrom).some(request=>/^\/api\/media\/posts\/\d+$/.test(request.url) && request.status===200 && request.token===null),'media loaded with the cookie, no header token');
  await evaluate('document.querySelector("#entry").click();document.querySelector("#logout").click()');
  await until('document.querySelector("#entry").textContent === "登录 / 注册"');
  assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n,0,'logout revoked the cookie session');
  assert.deepEqual(browserErrors,[],'no browser runtime/CSP/image errors in cookie mode');
  console.log('PASS phase 2: cookie-only session over HttpOnly, no token in storage, media via cookie, reload and logout.');
} finally {
  if(socket) socket.close();
  browser.kill();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  fixture.close();
}
