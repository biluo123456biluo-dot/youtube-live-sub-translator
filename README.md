# YouTube 零延迟听译与视频内透明字幕插件 (v2.0)

面向无字幕或无中文字幕的 YouTube 日语 / 英语视频，直接截取 YouTube 播放器原生超前音频缓冲（提前 30-90 秒），由本地 RTX GPU `faster-whisper` 提前完成语音识别与批量翻译，按精准时间轴在 **视频画面下部以透明无框电影字幕** 零延迟同步显示；同时保留直播流实时听译模式与多种外置布局。

## 核心升级（v2.0）

1. **视频内下部透明电影字幕（默认 `overlay`）**
   - 直接挂载于 `#movie_player` 视频内部下方，告别视频外独立大框与常驻工具条。
   - 支持 **轻柔半透黑底** 与 **纯描边全透明** 两种电影字幕风格，`pointer-events: none` 不拦截鼠标点击与双击全屏。
   - 自动侦测 YouTube 控制条显隐（`ytp-autohide`）：控制条隐藏时贴合底部，悬停弹出进度条时自动平滑上移避让；普通视图、影院模式、全屏模式一致呈现。
   - 右上角提供极低透明度迷你状态胶囊，鼠标悬停即可一键重缓存、切换双语/纯中文、调节字号、微调时间轴（`±0.2s`）或弹出独立悬浮窗。

2. **超前缓存零延迟时间轴同步（默认 `precache`）**
   - **原生 MSE 超前缓冲截取（零 Bot 检测、零 Cookie、零额外流量）**：`content/audio_tap.js` 在 `MAIN` 世界被动镜像 YouTube 播放器原本就会提前缓冲的 30-90 秒音频（支持 WebM Opus 与 fMP4 AAC，自动过滤广告段），本地 `PyAV` 精准解析原始容器 PTS 时间戳后交由 RTX GPU 提前批量听译。
   - **0.00s 同步渲染**：前端以 80ms 节拍对照 `video.currentTime` 精准同步字幕，支持快进/回退/倍速/暂停无缝对齐；相同视频再次观看直接命中本地磁盘缓存（`server/cache/`），毫秒级秒出全片字幕。
   - **直播流兜底（`live`）**：直播页面可随时按 `Alt+T` 切换为低延迟实时标签页音频听译（预览间隔优化至 550ms，停顿切句 360ms）。

## 启动与升级步骤

### 1. 启动本地 GPU 听译服务

双击 [start_server.bat](start_server.bat)，或在 PowerShell 执行：

```powershell
e:\Antigravity\youtube-live-sub-translator\start_server.ps1 -Model small
```

### 2. 在 Chrome 中加载 / 刷新扩展至 v2.0

1. 打开 `chrome://extensions`。
2. 首次安装：开启 **Developer mode（开发者模式）** -> 点击 **Load unpacked（加载未打包的扩展程序）** 选择 `e:\Antigravity\youtube-live-sub-translator\extension`。
3. 已安装升级：点击本扩展卡片右下角的 **刷新（Reload）** 图标，然后按 `F5` 刷新已打开的 YouTube 标签页。

### 3. 验证命令

```powershell
Set-Location e:\Antigravity\youtube-live-sub-translator\server
.\.venv\Scripts\python.exe test_mse_e2e.py
```
