# 发布到 GitHub 前必读

本文件是公开仓库的上传规则。发布前请逐条确认，避免把个人资料、密钥和构建产物提交到公网。

## 允许上传

- Web 源码：`index.html`、`app.html`、`js/`
- Android 源码：`android/app/src/`、Gradle 配置
- 依赖清单：`package.json`、`package-lock.json`、`capacitor.config.json`
- 离线 OCR 资源：`js/lib/`、`js/ocr/`
- 构建工具源码：`build/`
- 项目脚本：`scripts/`
- 文档与许可：`README.md`、`LICENSE`、`docs/`

## 禁止上传

- 任何 API Key、Secret、Token、私钥、密码
- `资源.txt`、`local.properties`、`.env`、`google-services.json`
- 个人专属接口地址，例如带有账号标识的 `aliyuncs.com` 域名
- `*.apk`、`*.aab` 等安装包和签名文件
- `node_modules/`、`.gradle/`、`build/` 生成目录、`.idea/`、`.vscode/`
- 本地数据库、日志、截图、聊天记录等个人数据

## 提交前检查

每次提交前执行：

```bash
git status
git diff
npm run security:check
```

`security:check` 会检查当前将被 Git 跟踪的文件中是否有常见密钥格式和禁止文件名。它只能辅助检查，不能替代人工确认。

加入暂存区后再确认一次：

```bash
git add .
git diff --cached --stat
npm run security:check
```

如果看到 `*.apk`、`资源.txt`、`local.properties` 或任何 `sk-...`、`AKIA...`，先修复再提交。

## 首次推送到 GitHub

如果仓库还没有远端，可以按下面步骤操作：

```bash
git init
git add .
git commit -m "docs: prepare public release"
git branch -M main
git remote add origin https://github.com/<你的用户名>/<仓库名>.git
git push -u origin main
```

如果本地已经存在远端，直接执行：

```bash
git push -u origin main
```

## 误提交了密钥怎么办

1. 立即在对应服务商后台吊销或轮换该密钥，不要只删除文件后继续使用。
2. 从当前分支移除文件，并加入 `.gitignore`。
3. 如果仓库已经公开或已经推送过，旧历史中的内容仍可能被访问，必须处理历史。
4. 重写历史有风险，请先备份仓库，并确认仓库没有其他协作者依赖旧提交。

处理历史后需要强制推送：

```bash
git push --force
```

如果无法确定历史是否已经暴露，最稳妥的做法是轮换密钥，而不是依赖历史清理。
