# Security

## 安全模型

记一笔的账单和 API 配置都保存在用户本机，不经过自建服务器。用户需要在应用设置中自行填写 API Key，这些值不会出现在仓库中。

## 仓库安全规则

- 不要把任何 API Key、Secret、Token 或私钥写入源码、文档、示例文件或提交信息。
- 不要把个人专属接口地址作为默认值写入代码。
- 不要提交 `.env`、`local.properties`、`google-services.json`、`资源.txt` 等配置文件。
- 提交前运行 `npm run security:check`。

## 密钥泄露

如果密钥曾经进入过公开仓库，请立即在对应服务商后台吊销并重新生成。删除文件不等于清除历史，旧历史中的密钥仍可能被读取。

## 报告漏洞

请优先使用 GitHub 仓库的「Security - Report a vulnerability」创建私有安全公告，不要在 Issue 或公开讨论中粘贴密钥、账单截图或个人数据。
