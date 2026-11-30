# 协作约定

本仓库的 main 分支受保护性约定：**任何改动都通过 Pull Request 合并，不直接推 main。**

## 每次改动的标准流程

1. 从最新 main 切分支：`git switch main && git pull && git switch -c feat/简短说明`
2. 修改代码，补充或更新测试。
3. 本地验证：
   - `node scripts/session-test.mjs` —— 真实 Worker 会话回归
   - `node scripts/build.mjs` —— 构建
   - 涉及界面时再跑 `node scripts/ui-smoke.mjs`
4. 提交：信息写清"改了什么、为什么"，一个提交只做一件事。
5. 开 PR（自动推送分支、创建 PR 并压缩合并）：
   ```
   node scripts/pr.mjs "PR 标题" --body "改动说明与验证结果"
   ```
   - 加 `--no-merge` 只开 PR 不合并，等人工评审。
   - 脚本使用的 GitHub 凭据来自本机 git 凭据管理器，不落盘、不打印。
6. 合并后同步：`git switch main && git pull`

## 禁止事项

- 不提交 `data/`、`seed/`、`.dev/`、`*.db`、名册导出、`data/credentials.json`、`.env`、私钥。
- 不在代码、文档、提交信息里写线上域名、分享码、真实姓名、线上密码。
- 不把本地生成的密码写进文档、提交信息或测试，也不用于任何对外部署。
- 不直接 `git push origin main`。

## 提交前自查

```
git status --short          # 确认没有数据库/名册/凭据
git diff --cached           # 确认没有密钥、真实姓名
```
