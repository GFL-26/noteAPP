# 记一笔

记一笔是一个本地优先的语音 AI 记账应用，支持 Android（Capacitor）和浏览器预览。它可以把自然语言语音直接转换成结构化账单，也可以拍照识别小票和付款截图。

## 功能

- 语音记账：按住说话，百度短语音识别后交给兼容 OpenAI 接口的大模型解析为账单
- 图片记账：识别小票、收据、付款截图，支持 GLM-4.6V 云端识别和 PP-OCRv5 离线降级
- 多账目解析：一句话可以包含多笔支出或收入
- 本地存储：账单和设置保存在本地 SQLite / localStorage，不依赖服务器
- 完整记账流程：首页、手动记账、记录、统计、预算、设置

## 技术栈

- Web：原生 HTML / CSS / JavaScript
- 数据：sql.js（SQLite WebAssembly）
- Android：Capacitor 8
- 语音识别：百度短语音识别 API
- AI 解析：OpenAI 兼容 Chat Completions API
- 图片识别：智谱 GLM-4.6V + PP-OCRv5 离线 OCR

## 目录结构

```text
.
├── index.html / app.html    # 浏览器开发入口
├── js/                      # Web 源码和离线 OCR 资源
├── www/                     # 运行 prepare:web 后生成的 Capacitor Web 目录
├── android/                 # Capacitor Android 工程
├── build/                   # OCR 核心构建脚本
├── scripts/                 # Web 同步、预览、安全检查脚本
└── docs/                    # 发布、安全、贡献文档
```

## 本地运行

环境要求：Node.js 20+、npm，以及构建 Android 时需要的 Android Studio 和 Android SDK。

```bash
npm install
npm run prepare:web
npm start
```

浏览器会打开 `http://localhost:8080`。浏览器中百度语音接口受 CORS 限制，语音识别和百度连接测试需要在 Android 应用内使用；手动记账和界面预览不受影响。

## 构建 Android APK

```bash
npm install
npm run prepare:web
npm run android:sync
npm run android:open
```

使用 Android Studio 打开后可以直接运行。也可以在命令行构建：

```bash
npm run android:build
```

Debug APK 通常生成在 `android/app/build/outputs/apk/debug/`。

## 配置 API

打开应用，进入「设置 - API Key 配置」：

- AI 记账大模型：填写模型名称、API Key、OpenAI 兼容的接口地址
- 图片识别：填写 GLM-4.6V 模型名称、API Key、接口地址（可选）
- 百度语音识别：填写百度智能云短语音识别的 API Key 和 Secret Key

所有密钥只保存在本机数据库，仓库不会内置或提交任何密钥。

## 常用命令

```bash
npm run prepare:web   # 从根目录源码生成 www/
npm run build:ocr     # 重新构建离线 OCR 核心
npm start             # 本地预览
npm run android:sync  # 同步 Web 资源到 Android
npm run android:open  # 用 Android Studio 打开工程
npm run android:build # 生成 Android 安装包
npm run security:check # 提交前检查密钥和禁止文件
```

## 提交与发布

发布到 GitHub 前请阅读 [docs/PUBLISHING.md](docs/PUBLISHING.md)，至少执行一次：

```bash
npm run security:check
```

## License

[MIT](LICENSE)
