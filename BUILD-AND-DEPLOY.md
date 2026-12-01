# 北京十一学校校园墙

## 文件
- ui.mjs：学生端和管理后台的页面、样式和交互
- worker.mjs：Cloudflare Worker，负责登录、投稿、评论、私信和后台接口
- drizzle/：数据库结构与按顺序应用的 SQL 迁移（当前到 0014）
- scripts/build.sh、scripts/build.mjs：构建脚本
- scripts/dev-server.mjs：本地 Node + SQLite/R2 开发服务
- scripts/campus-data.mjs：数据库状态检查与账号/投稿的增量合并（默认只预演）
- scripts/credentials.mjs：查看本地管理员凭据，或为线上环境生成 CAMPUS_OWNER / CAMPUS_DELEGATE 哈希

## 构建
在项目目录运行 `node scripts/build.mjs`（跨平台，无额外依赖），或沿用 `bash scripts/build.sh`。构建结果是 `dist/server/index.js`，并包含部署配置及全部 SQL 迁移。

## 本地开发与前端验证

- 使用 Node.js 22.13+ 或 24，运行 `node scripts/dev-server.mjs`，默认地址为 `http://127.0.0.1:8787`。修改源码后需重启该进程；当前服务不提供热更新。
- 数据目录由项目根目录的 `.campus-data-dir` 固定：首次运行写入实际目录（优先 `CAMPUS_DATA_DIR`，否则 `data/` 存在就用 `data/`，不存在用 `.dev/`），之后即使新增或删除 `data/` 也不会悄悄换成另一个数据库。启动日志会打印数据目录、数据库文件和凭据文件路径。
- 本地服务自动应用迁移。不同数据目录是**不同的独立数据库**，不能把其中任意一份直接覆盖到线上；排查前先确认实际数据目录，并备份数据库及对应 R2 图片目录。
- 仅当 `DEV_OWNER=1` 时才模拟站点所有者身份，默认不注入。此 Node 开发适配器不能替代生产部署配置。
- 管理员后台密码来自数据目录中的 `credentials.json`（字段 `adminPassword`、`delegatePassword`），不是学生的注册密码，也不是名册里的密码哈希。启动日志会打印当前密码；设置 `HIDE_CREDENTIALS=1` 可隐藏。修改该文件后无需重启，下一次登录即生效。
- `node scripts/campus-data.mjs status --data-dir data` 只读显示数据库路径、实例编号、账号/投稿数量和当前管理员密码来源；`merge --from <源目录> --to <目标目录>` 默认只预演，加 `--apply` 才会向目标库**增量**写入缺失的账号、缺失的注册密码、投稿、评论、点赞和图片，绝不覆盖目标已有密码或投稿。
- Windows 安装 Microsoft Edge 后，运行 `node scripts/ui-smoke.mjs`。可通过 `EDGE_PATH` 指定浏览器路径；测试使用独立 HTTP 夹具和临时浏览器配置，不访问项目数据库。
- 回归覆盖访客隐私、登录/注册切换、动态与热门列表、点赞、投稿表单、主题持久化、320/390/768px 无横向溢出、管理页隔离，以及浏览器运行时/CSP 错误。截图输出到 `artifacts/`，内容是测试夹具而非真实用户数据。

## 系统结构与本次界面设计

- `ui.mjs` 导出页面、样式、客户端脚本及校标，由 Worker 同源提供，不依赖前端框架、CDN 或第三方字体。
- `worker.mjs` 负责 `/api/*`，D1 储存关系数据，R2 储存图片；学生与管理员使用独立会话及 `X-Campus-View` 视图标识。
- 学生主页采用校园蓝、浅灰背景、卡片布局、欢迎区、动态/帮助双栏和响应式单栏；24 小时贴图区及热门列表仍按原有权限展示。
- 提供深浅主题切换，首次跟随系统、手动选择本地保存。访客只显示登录引导，不显示真实投稿。
- 视觉参考 https://bndspace.cn/ 的校园色系与卡片语言，未复制其标志、内容或业务功能。

## 登录会话修复与回归

- 浏览器使用 `X-Campus-Token` 传输本站会话，避免托管网关改写 `Authorization`；显式本站凭证优先于 Cookie，无效显式凭证不降级到其他账号。学生端、后台各用独立 sessionStorage 键和会话，退出只清理当前角色。
- 登录后用 `/api/me` 再验证，成功后才显示登录状态。Cookie 仍为 HttpOnly/Secure；若浏览器拒绝 Cookie，则本标签页通过 sessionStorage 维持登录。若同时禁用会话存储，内存回退仅限当前页面，刷新后需重新登录。
- API 与图片 URL 不再接受或包含完整会话 token；图片以带鉴权头的 fetch 读取，再显示 Blob URL，节点移除后释放。图片 CSP 只额外放行 `blob:`。
- 所有者后台会话每次仍需可信平台身份，平台身份缺失时拒绝授权；代理管理员仍按配置和撤销记录检查。
- `node scripts/session-test.mjs`：真实 Worker + 全部迁移 + SQLite 内存库 + 内存 R2，覆盖凭证优先级、过期/撤销、角色隔离、登录登出、资料、投稿、私信、图片及所有者身份校验，不读取或写入现有业务库。
- `node scripts/session-browser-test.mjs`：真实 Worker 浏览器集成，模拟 Set-Cookie 丢失与 Authorization 改写，验证登录、资料保存、带图投稿、刷新及退出，并检查请求 URL 不泄露完整凭证。
- 线上只读诊断：同一有效学生凭证 + X-Campus-Token，在没有应用 Cookie 时 `/api/me` 返回已登录；加上无效旧 `campus_session` Cookie 后，同一接口返回 profile=null（HTTP 仍为 200）。已在线确证旧 Cookie 遮蔽新凭证，而不只是推测。测试会话已退出撤销。授权学生账号可通过 `X-Campus-Token` 读取 me/posts/popular/messages/stickers，而仅通过 Authorization 无法识别；授权管理员账号在无平台所有者身份的直接请求中返回 401，未绕过身份校验或重置密码。正式后台验证需在浏览器完成站点所有者平台登录（如该账号为所有者）。
- 当前仓库不含 WorkBuddy 发布 CLI 或部署凭证；构建成功不代表线上自动更新。请通过已有 WorkBuddy 应用的发布入口更新同一站点，发布后再用原分享链接验证。无需改数据库结构、重置用户密码或清空数据。

## 管理员登录、连接异常与跨网络数据一致性（2026-11-30 晚）

- 后台管理员登录失败的原因已定位：后台密码历来取自服务端 `CAMPUS_OWNER.adminHash` / `CAMPUS_DELEGATE.hash`，本地由 `data/credentials.json` 生成；该文件曾被写成随机值，因此学生账号还能登录，管理员密码却与预期不一致。
- 修复：本地 `credentials.json` 统一为开发默认密码（该文件不入库，见 `.gitignore`）；开发服务器改为按文件修改时间重载凭据、只在空库时播种、不再每次启动改写名册密码哈希；启动日志明确打印数据目录、数据库路径和当前管理员密码，避免再次误判。
- 后台登录失败现在返回可操作的信息：密码不匹配时说明“后台密码由 credentials.json / CAMPUS_OWNER / CAMPUS_DELEGATE 决定”，站点所有者缺少平台身份时单独提示，而不是笼统的“学号或密码错误”。
- 新增公开只读接口 `GET /api/status`：返回实例编号、名册/已注册/可见投稿数量、最新投稿时间、贴图数量，以及是否配置了所有者/代理管理员。它不含姓名、学号或任何凭据，用来判断两个网址是否共用同一数据库（实例编号不同即不是同一库）。实例编号保存于新迁移 `drizzle/0014_site_meta.sql` 的 `site_meta` 表。
- 网络或托管网关异常不再被当成“退出登录”：连接中断时保留会话，页面顶部显示“与服务器连接中断，登录状态不会因此丢失”，恢复后点刷新即可；只有服务器明确返回 401 才会清除本地会话，并提示“登录已过期，请重新登录”。这样不同网络下的偶发断连不会表现为账号或数据“消失”。
- 验证：`node scripts/session-test.mjs` 现为 170 项真实 Worker 断言（新增 /api/status 无个人信息、实例编号稳定、管理员错误密码提示，以及三账号跨页共享列表）；`node scripts/session-browser-test.mjs` 与 `node scripts/ui-smoke.mjs` 均通过。另在数据副本上实测：代理管理员账号登录 200 且 `delegateAdmin=true`，学生账号登录 200，动态 5 条、后台 5 条，跨源 POST 仍为 403，测试会话已撤销，原 `data/campus.db` 未被改动。
- 跨网络的账号差异属于“多个部署各自一个数据库”，代码无法自动合并。现提供 `scripts/campus-data.mjs merge` 做增量合并（默认预演），并用 `/api/status` 的实例编号确认是否同一库。线上仍需在 WorkBuddy 中重新发布本次构建，仓库内没有发布 CLI。
- 线上后台密码由部署环境的 `CAMPUS_OWNER` / `CAMPUS_DELEGATE` 决定，与本地 `data/credentials.json` 无关。要设置线上密码，运行 `node scripts/credentials.mjs hash --password <新密码>`，把输出的两行写入部署平台环境变量后重新发布；`ADMIN_EMAIL` 必须是站点所有者平台账号的已验证邮箱。站点所有者后台登录仍需要平台身份，只有密码无法进入。
- 判断“是不是换了数据库”的步骤：分别打开两个网址的 `/api/status`，比较 `instance`。相同即同一库；不同则是两套独立数据，需要备份后用 `campus-data.mjs merge` 合并或改回指向原库。

## 后台自助修改密码（2026-11-30 夜）

- 新增迁移 `drizzle/0015_staff_credentials.sql`（表 `staff_credentials`，字段 `role` / `hash` / `updated`），用于保存从站内轮换后的后台密码。
- 新增接口 `POST /api/admin/credentials`，请求体 `{"currentPassword":"…","newPassword":"…"}`：只在已登录后台时可用，先用当前密码校验，再把新密码哈希写入 `staff_credentials`，并注销该角色其他后台会话（当前会话保留）。代理管理员轮换时同步更新名册中的密码，避免旧密码还能从学生入口登录。
- 登录解析顺序为**数据库中的轮换密码优先，配置的 `CAMPUS_OWNER` / `CAMPUS_DELEGATE` 哈希仅作初始值**。因此线上无需改部署环境变量即可作废旧密码：用当前密码登录一次 `/admin`，点“修改后台密码”，保存后旧密码立即失效。
- 入口：`/admin` 登录后工具栏出现“修改后台密码”。`GET /api/status` 的 `admin.ownerPasswordRotated` / `delegatePasswordRotated` 可确认线上是否已轮换。
- 验证：`node scripts/session-test.mjs` 现为 194 项真实 Worker 断言，新增短密码拒绝、错误当前密码 401、非管理员 403、轮换后旧密码失效、新密码可登录、同角色其他会话被注销、`/api/status` 标记已轮换；`node scripts/ui-smoke.mjs` 与 `node scripts/build.mjs` 通过。

## 会话传输：HttpOnly Cookie 优先（2026-11-30 深夜）

- 服务端登录成功后下发 `HttpOnly` 会话 Cookie：`Path=/; HttpOnly; SameSite=Lax`，只有 https 请求才追加 `Secure`（本地 http 开发仍能写入）。HttpOnly 让脚本读不到会话，`Lax` 保证从外部分享链接进来时 Cookie 仍然可用。
- 客户端优先只靠 Cookie 认证：Cookie 生效时，浏览器存储里**不保存任何令牌**，请求头里也不带令牌。
- 兼容托管网关丢弃 `Set-Cookie` 的情况：登录后先用 Cookie 请求一次 `/api/me` 校验；若拿不到身份，才回退到内存/`sessionStorage` 中的令牌并改用 `X-Campus-Token`。刷新页面时如果 `/api/me` 以访客身份返回、但存储里还有令牌，会自动用令牌再探一次，避免把"Cookie 丢了"显示成"已退出登录"。
- 图片等受保护资源同样先试 Cookie，401 再用令牌重试，且始终通过 `fetch` + `blob:` 展示，网址里不出现凭证。
- 验证：`node scripts/session-test.mjs` 220 项断言（含 `HttpOnly; Secure; SameSite=Lax` 与 http 源不加 `Secure`）；`node scripts/session-browser-test.mjs` 两阶段真实 Edge 测试——阶段一模拟网关丢弃 Cookie（走令牌回退），阶段二保留 Cookie（存储无令牌、HttpOnly 对脚本不可见、刷新后仍登录、图片靠 Cookie 加载、退出后会话被撤销）。

## 数据备份与导出（2026-12-01）

- 新增 `GET /api/admin/export`（仅后台会话可用）：一次性导出全部业务数据——`roster`、`posts`、`comments`、`post_likes`、`comment_likes`、`stickers`、`messages`、`support`、`support_messages`、`admin_messages`、`roster_reports`、`roster_report_approvals`、`revoked_admins`、`staff_credentials`、`site_meta`，并返回图片索引 `media[{key,kind,id}]`。返回 `{version:1,exportedAt,instance,tables,media}`。**会话表 `sessions` / `admin_sessions` 不导出**——它们是凭据不是内容，导出文件泄露后也无法被用来登录。
- 新增 `GET /api/admin/export/media?key=<对象键>`（仅后台会话可用）：只允许下载确实被投稿或贴图引用过的对象，找不到返回 404 `文件不存在`；响应带 `Cache-Control: no-store`。
- 新增 `scripts/export-backup.mjs`（无依赖）：`node scripts/export-backup.mjs --base <站点> --student <管理员学号> --password <密码> [--sharecode <分享码>] [--out <目录>] [--no-media]`。脚本登录后台后把 `data.json` 与 `media/` 下的图片写到本地目录（默认 `backups/<时间戳>`），只打印表行数与图片数量，不打印密码或令牌；`backups/` 已在 `.gitignore` 中。
- 迁移/重构前的标准动作：先 `export-backup` 备份，再改动；导出文件包含真实姓名与密码哈希，属于敏感数据，不要提交到仓库或外发。
- 验证：`node scripts/session-test.mjs` 现为 229 项断言（含"学生令牌导出 403""后台导出含 roster/posts 且不含 sessions""未知图片键 404""真实图片键 200 且非空"）；本地用 `data/` 副本（连同 `campus.db-wal`/`campus.db-shm`，缺 WAL 会读到空库）跑通完整导出：`roster=10 posts=5 comments=8 post_likes=3 stickers=2 site_meta=1`，3 张图片按 `Content-Type` 存为 `png/jpg`。

## 字段级加密（2026-12-01）

- 个人文本字段（名册与上报中的姓名）以 **AES-256-GCM** 加密后入库，格式 `enc:v1:<iv hex>:<密文+tag hex>`，AAD 固定为 `campus-wall`；每个值独立随机 IV。
- 密钥来自环境变量 `CAMPUS_DATA_KEY`（32 字节的 base64）。本地开发时 `scripts/dev-server.mjs` 会自动读取 `<数据目录>/data-key.txt`；两者都没有时**不加密**，明文照常读写，因此旧库、旧导出和未配置密钥的环境仍可运行。
- 需要按姓名查重/匹配的地方不比对密文，而是比对 **HMAC-SHA256 盲索引** `name_hash`（消息 `name:` + 归一化姓名，归一化为去首尾空白并折叠连续空白）。`roster`、`roster_reports`、`roster_report_approvals`、`password_resets` 因此都新增了 `name_hash` 列（迁移 `drizzle/0016_encrypted_names.sql`）。没有密钥时 `name_hash` 写入 NULL，匹配退回明文比较。
- 读取接口返回的一律是明文：`profile`、投稿作者、评论作者、私信、支持工单、名册上报、密码重置、后台用户检索都经过 `openText`/`openRows` 解密；后台用户检索改为先取 500 行再在内存中按学号/姓名/昵称匹配。
- 有密文但缺少密钥时，接口返回 `数据已加密，但当前环境缺少 CAMPUS_DATA_KEY，无法解密`，不会静默返回空值。
- 运维脚本 `scripts/db-crypt.mjs`（`node:crypto` + `node:sqlite`，无依赖）：
  - `key` 生成 `<数据目录>/data-key.txt`（权限 600），已存在需 `--force`；
  - `status` 统计各表密文/明文条数；
  - `encrypt` 把历史明文姓名升级为密文并补写 `name_hash`（可反复执行，已加密的跳过）；
  - `decrypt --yes` 还原明文并清空 `name_hash`，**仅用于本地排查**。
  两种操作都在单个 `BEGIN`/`COMMIT` 内完成，失败整体回滚；运行前先停服务并 `export-backup` 备份。
- 备份导出 `data.json` 里这些字段是密文，重新导入时必须使用同一把密钥；**密钥丢失后密文无法恢复**，请与数据库分开保存（例如放到部署平台的环境变量/密钥管理里）。
- 与 Node 脚本的互通已验证：用 `db-crypt encrypt` 加密的库，Worker 用 `CAMPUS_DATA_KEY` 启动后登录仍能拿到正确的中文姓名（逐字与原值一致），说明 WebCrypto 与 `node:crypto` 的密文格式一致。
- 验证：`node scripts/session-test.mjs` 现为 248 项断言，整个回归在 `CAMPUS_DATA_KEY` 开启下运行，覆盖"名册导入后库里是 `enc:v1:` 密文且不含明文""`name_hash` 为 64 位十六进制""按姓名注册校验""后台检索返回明文姓名""上报审核入名册仍为密文""密码重置存密文并可完成"。`db-crypt` 在 `data/` 副本上实测：加密 10 条 → 状态 10 密文/0 明文 → 解密 10 条 → 0 密文/10 明文。

## 接口限流与操作审计（2026-12-01）

限流全部落在既有的 `attempts(bucket,count,expires)` 表上，一个固定窗口计数、一次写库完成，不依赖内存状态，多实例共享同一份 D1 也成立：

| 场景 | 额度 | 维度 |
| --- | --- | --- |
| 登录 / 注册（学生与后台） | 60 次 / 15 分钟；同一学号 12 次 | IP + 学号 |
| 找回密码申请 | 20 次 / 小时 | IP |
| 名册上报 | 20 次 / 小时 | IP |
| 投稿 / 贴图 | 60 次 / 小时 | 学号 |
| 评论 | 240 次 / 小时 | 学号 |
| 私信 | 120 次 / 小时 | 学号 |
| 修改昵称 | 30 次 / 小时 | 学号 |

- 超限统一返回 429 `操作过于频繁，请稍后再试` / `提交次数过多，请稍后再试`，客户端把提示显示在消息栏。
- `CAMPUS_RATE_LIMIT=off` 关闭全部计数（回归测试默认关闭，否则整轮用例的登录次数会撞上限）；`CAMPUS_RATE_<名称>` 可单独改某个上限，例如 `CAMPUS_RATE_COMMENT=2`，供测试验证 429 路径。

审计表 `audit_log(id,at,actor,role,action,target,outcome,ip,detail)`（迁移 `drizzle/0017_audit_log.sql`）：

- 记录的动作：`login`、`admin.login`（成功与失败）、`register`、`credentials.rotate`、`roster.import`、`post.delete`、`sticker.delete`、`admin.revoke`、`export`、`reset.issue`、`reset.complete`、`report.approve`、`report.reject`、`profile.update`。
- `actor` 是学号，`role` 是 `admin`/`student`/`guest`，`ip` 存 `SHA-256("ip:"+IP)` 的前 16 个十六进制字符（可聚类、不可反查），`detail` 只放计数类说明，**从不写入正文、姓名或密码**。
- 写入是 best-effort：没有 0017 迁移的旧库、或审计本身出错，都不会影响原请求。
- 读取接口 `GET /api/admin/audit?limit=50&before=<id>`（仅后台），按时间倒序分页；后台界面「操作日志」按钮直接展示。
- 验证：`node scripts/session-test.mjs` 现为 260 项断言，新增"评论第 3 次 429""学生读审计 403""审计含 login/register/credentials.rotate/roster.import/reset.issue""审计行不含密码"。

## 前端资源、缓存与前后端拆分（2026-12-01）

前端本来就不在 Worker 里拼字符串：`ui.mjs` 分别导出 `page`（HTML 骨架）、`style`（CSS）、`client`（浏览器脚本）和 `schoolMark`，Worker 只做三件事——按路径返回这三份资源、校验接口、读写数据库。这次把这条边界补完整：

- **缓存策略按内容类型分开**：HTML 由实时数据渲染，`Cache-Control: no-store`；`/style.css`、`/app.js`、`/school-mark.png` 是每次部署才变的静态资源，`Cache-Control: no-cache` + `ETag: "<内容哈希前 16 位>"`，浏览器带 `If-None-Match` 回来时直接 `304`（空 body），既不重复下载也不会拿旧版本。ETag 在 isolate 内算一次后缓存，不逐请求哈希。
- **构建产物分两份**：`node scripts/build.mjs` 除 `dist/server/index.js` 外，还落 `dist/public/{index.html,style.css,app.js,school-mark.png}`，可直接放到任意静态托管或 CDN；Worker 里仍内嵌同一份资源，单文件部署不需要额外绑定。两份内容来自同一个 `ui.mjs`，不会漂移。
- **接口与页面同源**：所有 `/api/*` 由 Worker 处理，页面只通过 `fetch` 调接口，前端没有直连数据库的能力；CSP 仍是 `default-src 'self'; img-src 'self' blob:`，页面只有 `/app.js` 一个脚本、`/style.css` 一份样式，没有内联脚本。
- 若把前端放 CDN：页面里的 `/app.js`、`/style.css` 要改成 CDN 地址，并把 `img-src`/`script-src` 加到 CSP；接口域名不同的话还要按跨域规则配置 `Origin` 白名单。
- 验证：`node scripts/session-test.mjs` 现为 267 项断言，新增"`/style.css` 返回 `no-cache` 与 16 位十六进制 ETag""带 `If-None-Match` 返回 304 且 body 为空""`/` 返回 `no-store` 且引用 `/app.js`"。

## 存量姓名加密（2026-12-01）

启用加密的线上库通常已经存着一批明文姓名，光设置 `CAMPUS_DATA_KEY` 不会自动转换它们（新写入的行才会加密）。为此提供一个幂等的后台接口：

- `POST /api/admin/encrypt-names`（仅后台）：把 `roster`、`roster_reports`、`roster_report_approvals`、`password_resets` 里未加密的姓名就地封成 `enc:v1:` 密文，同时补齐 `name_hash` 盲索引；返回 `{ok:true, changed, tables:{...}}`。
- 已加密的行按 `name NOT LIKE 'enc:v1:%'` 过滤，因此重复执行是空操作（`changed: 0`）；没配 `CAMPUS_DATA_KEY` 时返回 409 `尚未配置 CAMPUS_DATA_KEY，无法加密姓名`，不会写坏数据。
- **配置密钥后不需要手动操作**：首次访问 `/api/status` 时（页面启动必然请求）自动执行一次存量升级，用 `site_meta.names_sealed` 认领，多实例/并发也只会跑一次，升级条数记入审计（`data.encrypt`，detail 形如 `自动升级 roster=10 …`）。想自己掌控时机就把 `CAMPUS_AUTO_SEAL=off`，再点后台的「加密已有姓名」按钮。
- 后台界面「加密已有姓名」按钮调用同一接口，成功后提示条显示加密条数；操作记入审计（`data.encrypt`，detail 形如 `roster=10 …`）。
- 正确顺序：平台环境变量设置 `CAMPUS_DATA_KEY`（`node scripts/db-crypt.mjs key` 生成 32 字节 base64）→ 重新发布 → 打开站点即可，姓名自动升级为密文。密钥一旦丢失，已加密的姓名不可恢复，请与数据库备份分开保存。
- 验证：回归 278 项断言，新增"学生调用 403""明文行全部封存且 `changed` 等于明文条数""blind index 全部补齐""第二次调用 0 变更""无密钥 409""审计出现 `data.encrypt`""首次访问自动封存遗留明文并留下 `names_sealed` 标记""有标记后不再重复封存"。

## 多账号可见性与数据源诊断（2026-11-30）

- 真实 Worker 回归覆盖三个账号读取相同公共投稿列表、实名/匿名/昵称投稿及 24 条分页边界；未发现按作者隔离投稿的逻辑。
- 本机 `.dev/campus.db`、`data/campus.db`、`data/campus-clean.db`、`seed/campus.db` 的账号/投稿摘要相同：0003 在名册中但未设置密码，20260000 有密码，未删除投稿为编号 1～5。该结果不是线上数据库的直接审计，也不能证明原数据已被删除。
- 线上授权 0002 读取到的帖子编号及创建时间与这些本地记录一致；前端脚本与当前本地版本一致。仅凭这些不能认定线上与本地数据库完全相同，更不能确定数据回退发生在哪里。
- 要恢复疑似缺失账号/帖子，仍需用户确认 0003 原访问完整网址、当前网址与错误截图，并由原部署平台核对实际持久化存储/历史备份。禁止把当前种子库覆盖到现有数据库、重新播种或自动重置密码。

## 预览站点与 8787 端口的归属（2026-11-30 夜）

分享链接（形如 `https://<站点域名>/?sharecode=<码>`）由 WorkBuddy 的隧道代理到**本机 8787 端口上的开发服务**，不是独立的云端部署：

- 该进程由 WorkBuddy 启动（`node --experimental-sqlite scripts/dev-server.mjs`，工作目录即本项目），并由它托管端口；外部再启动一个同类服务会被替换或抢占，表现为 `504 Gateway Timeout`。
- 因此**不要**在与 WorkBuddy 预览并行时手动占用 8787 来“上线”。更新线上内容的正确做法是在 WorkBuddy 里重新运行/发布该应用，让它用自己的进程加载最新源码。
- 判断线上是否已换成新构建，直接看 `GET /api/status`：返回 JSON 说明是新代码；返回 `{"error":"页面不存在"}` 说明仍在跑旧代码。再用 `instance` 与本地对比可确认是否同一数据库。
- 同一目录可能同时被 WorkBuddy 内置助手操作（本次日志显示它删除过 `data/campus-clean.db`）。修改数据前先确认没有另一个代理正在写同一份库。

## 部署
当前源码面向 OpenAI Sites。运行环境需提供 D1 的 DB 绑定和 R2 的 BUCKET 绑定。新数据库应按文件名顺序应用 drizzle/ 中的全部迁移。部署到新站点时，在 .openai/hosting.json 中使用该站点自己的项目 ID。

管理员配置通过服务端环境变量提供。ADMIN_EMAIL 是站点所有者邮箱。CAMPUS_OWNER 包含 student、name、adminHash、studentHash。可选的 CAMPUS_DELEGATE 包含 student、hash。哈希格式为 salt:hex，使用 PBKDF2-SHA256、100000 次迭代、32 字节输出。站点所有者的管理员登录依赖 Sites 提供的已验证身份。

进入 /admin 后可导入 UTF-8 CSV 或 TSV 名册。表头可用「学号,姓名」，保留学号前导零。学生凭名册中的学号和姓名注册，再用学号和本站密码登录。
