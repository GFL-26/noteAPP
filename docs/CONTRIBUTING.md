# 贡献指南

感谢你愿意参与维护。

## 开发流程

1. 克隆仓库并安装依赖：

```bash
npm install
```

2. 根目录的 `index.html`、`app.html`、`js/` 是 Web 源码入口。`www/` 由脚本生成，不要直接修改。

3. 修改源码后同步 Web 目录：

```bash
npm run prepare:web
```

4. 如果修改了 OCR 核心或依赖版本，需要重新构建：

```bash
npm run build:ocr
```

5. 提交前检查安全：

```bash
npm run security:check
```

6. 写清晰的提交信息，提交内容应聚焦单一改动。

## 代码约定

- 保持现有 JavaScript 风格和项目结构。
- 不要把个人密钥、接口地址、账号信息写进代码或文档。
- 不要把 `www/`、APK、IDE 配置、数据库文件加入提交。
- 不提交会暴露用户账单或隐私的截图和日志。

## 提交内容建议

每个 Pull Request 尽量只处理一件事：修复、功能、文档或依赖升级。提交前先在本地运行预览和 `security:check`，确认改动可用。
