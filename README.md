# 校园表白墙

服务端使用 Cloudflare Workers 和 D1。运行 `bash scripts/build.sh` 打包。首次部署应用 `drizzle/0001_initial.sql`。

在 Sites 环境变量中把 `ADMIN_EMAIL` 设为管理员登录 Sites 使用的邮箱并重新部署。管理员登录 Sites 后，点击右上角「导入名册」。导入 UTF-8 CSV 或 TSV，首行为「学号,姓名」，学号列保留前导零。已有学号会跳过。注册使用学号、姓名及新密码，之后使用学号和密码登录。昵称在个人资料中设置。

平台目前使用仅所有者可见的私有部署。名册匹配只验证输入与记录是否一致，知道他人学号和姓名的人可能抢先注册。

## 本地运行与测试

- `node scripts/dev-server.mjs`：本地服务，默认 http://127.0.0.1:8787，数据写入 `data/`（不入库）。
- `node scripts/session-test.mjs`：真实 Worker + 内存 SQLite/R2 的会话回归。
- `node scripts/session-browser-test.mjs`、`node scripts/ui-smoke.mjs`：真实浏览器回归（需要本机安装 Edge）。
- `node scripts/build.mjs`：生成 `dist/server/index.js`。

本地服务首次启动时会**随机生成**三组密码（站点所有者、代理管理员、测试学生），写入 `data/credentials.json` 并打印在控制台；之后可用 `node scripts/credentials.mjs show` 查看。修改该文件后无需重启，下一次请求即生效。

仓库里不包含任何默认密码。对外部署请通过 `CAMPUS_OWNER` / `CAMPUS_DELEGATE` 环境变量设置自己的密码，可用 `node scripts/credentials.mjs hash --password <新密码>` 生成。

## 开源与隐私须知

以下内容**不要**提交到公开仓库，`.gitignore` 已默认排除：

- `data/`、`seed/`、`.dev/`：包含真实学号、姓名、昵称、帖子、图片和密码哈希的数据库。
- `data/credentials.json`：本机管理员密码；`*.db` 及其 WAL 文件。
- 名册导出文件（如 `data/roster.local.tsv`）：真实学生名单。
- `.wbapp_*.genie`、`.workbuddy/`：本机应用绑定信息与绝对路径。
- `.env`、私钥、部署令牌。

公开仓库前请再确认：`git status --short` 中不出现上述文件；文档与脚本里不写线上域名、分享码、真实姓名或线上密码。

## 协作流程（所有改动走 Pull Request）

直接推 `main` 的例外只有仓库初始化。之后每次改动：

```
git switch main && git pull
git switch -c feat/简短说明
# 改代码 → node scripts/session-test.mjs → node scripts/build.mjs
git commit -am "说明本次改动"
node scripts/pr.mjs "PR 标题" --body "改动说明与验证结果"
```

`scripts/pr.mjs` 会推送当前分支、创建 PR，并在检查通过后压缩合并到 `main`；加 `--no-merge` 则只开 PR 等待评审。凭据取自本机 git 凭据管理器，不写入仓库。约定细节见 [AGENTS.md](AGENTS.md)。
