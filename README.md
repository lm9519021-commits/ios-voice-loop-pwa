# 循环语音提醒（iOS 离线 PWA 版）

专为 iPhone（iOS Safari 主屏幕独立模式）打造的纯本地「录音定时无限循环提醒」离线网页应用。零框架、零构建工具、零外部 CDN 依赖。

## 目录结构

- `index.html`：应用主界面、iOS 专属 PWA Meta 标签与真实 `<audio loop playsinline>` 挂载点
- `style.css`：移动端深色主题样式，适配 iPhone 灵动岛与底部安全区域（`safe-area-inset`）
- `db.js`：纯本地 `IndexedDB` 持久化存储模块（刷新或断网绝不丢失）
- `audio-engine.js`：iOS 核心防坑音频引擎（`audio/mp4` 兼容录音、即时释放麦克风轨道、16000Hz 单声道 16-bit PCM 重采样、±2 微弱底噪防休眠拼接、标准 RIFF WAV 编码、Canvas 应用图标生成）
- `app.js`：录音管理、后台预合成 WAV 流、同步用户手势解锁、`audioSession` 强制媒体外放声道、`mediaSession` 锁屏与灵动岛控制
- `manifest.json`：PWA 独立应用配置清单（`display: standalone`）
- `sw.js`：离线缓存全部静态资源的 Service Worker
- `icons/`：应用图标资源（`apple-touch-icon.png` 180×180、`icon-192.png`、`icon-512.png`、`icon.svg`）

## 部署与 iPhone 使用指南

1. **一键静态部署（必须为 HTTPS 环境以启用麦克风与 Service Worker）**：
   - **Cloudflare Pages**：进入控制台 → Create application → Pages → Upload assets，直接将本文件夹拖拽上传即可生成 `https://*.pages.dev` 链接。
   - **GitHub Pages**：将本文件夹内全部文件推送至仓库分支，开启 Pages 即可（所有资源均采用 `./` 相对路径，完美兼容根域名与子路径部署）。
2. **添加到 iPhone 主屏幕**：
   - 使用 iPhone 自带 **Safari** 打开部署后的网址 → 点击底部**「分享」**按钮 → 选择**「添加到主屏幕」**。
   - 从桌面图标启动即可进入全屏无地址栏独立模式，断网/飞行模式下依然秒开可用。
