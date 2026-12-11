# 元聊 YuanChat — 开发与打包指南

> **最后更新**：2026-12-04（本地保险库开发与验收说明）
>
> ⚠️ **文档维护规则**：任何 `package.json` scripts、Tauri 配置、环境变量、workflow 的变更，**必须同步更新本文档**。此规则对所有会话生效。

## 项目结构

```
yuanchat/
├── apps/
│   ├── desktop/          # Tauri 2 桌面端（含 Android 移动端）
│   │   ├── src/          # React UI 源码
│   │   ├── src-tauri/    # Tauri Rust 后端
│   │   └── package.json
│   └── web/              # Web 端（Vite + React）
│       ├── src/          # React UI 源码
│       └── package.json
├── packages/
│   ├── shared/           # 共享 Store、Hooks、类型
│   ├── ui/               # 共享 UI 组件（Button, Input, MainLayout 等）
│   └── design-system/    # Material 3 设计 Tokens、i18n、全局样式
├── server/               # Go 后端
├── contracts/            # 前后端共用的黄金契约样本（见下方「跨端契约」）
├── deploy/               # Docker Compose 部署配置
├── docs/                 # 项目文档
├── pnpm-workspace.yaml   # pnpm monorepo 配置
└── turbo.json            # Turborepo 任务编排
```

所有命令在**项目根目录**执行，使用 `pnpm --filter` 指定目标应用。

### 本地保险库开发入口

当前功能分支在登录后先检查本地来源。Web 首次通过正式页面设置独立本地密码，后续
重载需解锁；原生通过系统钥匙保护，没有 Web 密码降级。Mock 开发也运行相同门禁，
不能通过注入登录态直接跳过设置或解锁。测试夹具固定测试密码只用于专用测试账号。

旧库、传输密钥、业务响应或原生待发文件出现时，页面要求确认来源归属、导入或封存，
并先关闭旧版本写者。认证完成后再开放聊天；密码或系统钥匙丢失不自动删库重建。
真实验收使用 `pnpm dev:web`、`pnpm dev:desktop` 或 `pnpm dev:android`，不启用 MSW。
本地设置和 UI 回归与真实后端、系统服务及保数据升级记录分别验收。

Linux 构建本地保险库需要 D-Bus 开发库，Debian 和 Ubuntu 对应 `libdbus-1-dev`。
原生运行需要当前桌面会话提供 Secret Service。验收使用独立的用户配置和会话总线，
可以分别验证密钥缺失和服务连接失败，避免改动正在使用的系统密钥。Linux 打包和
Android 同签名升级记录见 [本地保险库验收](superpowers/research/2026-12-04-local-vault-acceptance.md)。

Web 同源写入冻结接管可用独立验收配置复跑。准备本机真实后端的一对测试账号与单聊，用
`TASK5_LOGIN_ID`、`TASK5_LOGIN_PASSWORD`、`TASK5_LOCAL_PASSWORD`、
`TASK5_CONVERSATION_LABEL`（对端昵称）、`TASK5_CONVERSATION_ID` 配置夹具。
`TASK5_DEV_ORIGIN` 与 `TASK5_FREEZE_CDP_URL` 分别指向本地验收 Vite 和专用 Chromium
的回环端口，`TASK5_QA_DIR` 指向仓库外的证据目录。每个条件使用独立的新浏览器配置。

```bash
VITE_ENABLE_MOCK=false pnpm --filter @yuanchat/web dev --host 127.0.0.1 --port 5181 --config e2e/manual/vault-vite.config.ts
pnpm --filter @yuanchat/web exec playwright test --config e2e/manual/task5-freeze.config.ts --grep 'Locks=true'
pnpm --filter @yuanchat/web exec playwright test --config e2e/manual/task5-freeze.config.ts --grep 'Locks=false'
```

第二个验收命令前，将 CDP 地址切到新配置启动的浏览器。受保护库的租约接管与普通文件
Web 目录写入是两种机制，目录直写仍要求 Web Locks。

## 前置条件

| 工具                 | 版本要求 | 用途                          |
| -------------------- | -------- | ----------------------------- |
| Node.js              | ≥22      | 前端运行时                    |
| pnpm                 | ≥10      | 包管理器                      |
| Rust                 | ≥1.80    | 桌面/移动端编译（Tauri）      |
| Go                   | ≥1.25.7  | 后端，以 `server/go.mod` 为准 |
| Docker               | ≥24      | 后端基础设施                  |
| Android SDK + NDK 29 | —        | Android 移动端打包            |

### 一次性安装

```bash
pnpm install                # 安装所有 workspace 依赖
```

**Linux 桌面端额外依赖（语音 / 视频通话）**：

分两类，**缺哪一类的报错长相完全不同**：

```bash
# ① 编译期：通话助手要链接 gstreamer，缺了 cargo 直接挂在
#    "failed to run custom build command for gstreamer-sys"
sudo apt install libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev \
                 libgstreamer-plugins-bad1.0-dev

# ② 运行期：插件在跑通话时才按需加载，缺了能编译能启动，
#    只是通话到某一步静默失效（对应关系见下表）
sudo apt install gstreamer1.0-nice gstreamer1.0-plugins-base \
                 gstreamer1.0-plugins-good gstreamer1.0-plugins-bad
```

> 装过运行期插件包的机器往往连带装过 `-dev`，所以第 ① 类的缺失在开发机上基本
> 遇不到，只有干净环境（CI runner、新装的机器）才暴露。CI 的安装清单见
> `.github/workflows/release.yml`，踩坑记录见
> [`docs/TROUBLESHOOTING.md`](TROUBLESHOOTING.md#发版--ci-打包)。

Linux 上的通话**不经过 WebView**。Ubuntu 与 GNOME 官方 Flatpak runtime 的 WebKitGTK
都没有把 GstWebRTC 后端编进去 —— `navigator.mediaDevices` 正常，`RTCPeerConnection`
却整个类不存在（两处独立打包都如此，说明是上游默认而非发行版取舍）。媒体面因此下沉到
一个独立的 GStreamer 助手进程 `yuanchat-call-helper`，前端由
`apps/desktop/src/nativeRtc.ts` 垫片把标准 `RTCPeerConnection` 调用转成对它的命令。

助手**必须**是独立进程：`webrtcbin` 会拽进 `libnice → libgupnp-igd → libsoup-2.4`，
而 WebKitGTK 用的是 `libsoup-3.0`，两者同进程必 abort（该检查没有任何开关可关）。

Windows（WebView2）与 macOS（WKWebView）自带完整 WebRTC，既不需要这些依赖，
也不会编译这个助手。

各元件的来源与缺失后果：

| 元件                                                            | 提供方                    | 缺失后果                              |
| --------------------------------------------------------------- | ------------------------- | ------------------------------------- |
| `webrtcbin`                                                     | gstreamer1.0-plugins-bad  | 通话完全不可用                        |
| `nicesink`                                                      | gstreamer1.0-nice         | 收集不到 ICE 候选，永远停在「连接中」 |
| `opusenc` / `appsrc` / `appsink` / `videoconvert`               | gstreamer1.0-plugins-base | 语音不可用 / 视频不可用               |
| `v4l2src` `vp8enc` `vp8dec` `rtpvp8pay` `rtpvp8depay` `jpegenc` | gstreamer1.0-plugins-good | **仅视频**不可用，语音照常            |
| `input-selector`                                                | libgstreamer1.0-0（核心） | 关摄像头开关失效                      |

一次性核对是否装齐：

```bash
for e in webrtcbin nicesink opusenc appsrc appsink videoconvert \
         v4l2src vp8enc vp8dec rtpvp8pay rtpvp8depay jpegenc input-selector; do
  /usr/bin/gst-inspect-1.0 "$e" >/dev/null 2>&1 && echo "  ✔ $e" || echo "  ✘ $e 缺失"
done
```

Linux 视频通话可从通话控件中选系统可用摄像头，偏好保存在本机。助手通过
GStreamer 的视频源枚举筛选可采集的 V4L2 节点，设备缺失保持黑帧，可重新选择。

务必用绝对路径 `/usr/bin/gst-inspect-1.0`：anaconda 等环境自带旧版 GStreamer 并会在
PATH 里遮住系统版本，用 `gst-inspect-1.0` 会得到「元件全部缺失」的假象。

使用 AppImage 时，启动器为 WebView 设置的包内库和插件目录只留在主应用环境。独立通话
助手启动时排除这些包内目录，保留已有的包外路径；没有包外覆盖路径时使用宿主系统默认值。

视频另需一个可用的摄像头（`/dev/video0`）。摄像头不存在或被别的程序占着时通话仍能建立，
只是本端发送纯黑画面 —— 助手会发一条 `warn` 事件说明原因。注意 V4L2 设备**只允许一个
打开者**，所以通话期间摄像头归助手独占，此时其它程序（包括浏览器）都取不到画面。

---

## 零、一键启动（推荐入口）

`scripts/dev.mjs` 按「目标端 × 数据模式」组合拉起完整开发环境：

| 命令                    | 数据模式 | 自动完成的步骤                                                                                             |
| ----------------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `pnpm dev:web`          | 真实后端 | docker(pg/redis, `--wait` 健康检查) → seed（幂等）→ Go 服务（REST :8085 + WS :8086，健康检查）→ Vite :5173 |
| `pnpm dev:web:mock`     | Mock     | 仅 Vite :5173（MSW + demo 数据，无需后端/数据库）                                                          |
| `pnpm dev:desktop`      | 真实后端 | 同 dev:web 的后端链 → `tauri dev`（桌面窗口，Vite :1420）                                                  |
| `pnpm dev:desktop:mock` | Mock     | 仅 `tauri dev`                                                                                             |
| `pnpm dev:android`      | 真实后端 | 后端链 → `adb reverse tcp:8085/8086`（设备直连宿主机后端）→ `tauri android dev`                            |
| `pnpm dev:android:mock` | Mock     | 仅 `tauri android dev`（需 ANDROID_HOME，见第三章）                                                        |
| `pnpm dev:server`       | —        | 仅后端链（docker → seed → Go 服务），前端另起                                                              |
| `pnpm dev:stop`         | —        | 停止 5173/1420/8085/8086 上的进程 + `docker compose stop`                                                  |

行为约定：

- **Ctrl+C**：终止本次拉起的应用进程与 Go 服务（按进程组 kill，`go run` 的子二进制不会残留）；docker 容器保留以加速下次启动
- **彻底清理**：`pnpm dev:stop`
- Go 工具链不在 PATH 时自动兜底 `/home/liaojie1314/env/go/go/bin`
- 真实模式测试账号见第四章
- 三端真实验收依次启动；切换 Web / 桌面 / Android 前先 `pnpm dev:stop`，避免复用前一端的开发进程。

以下章节为**分步启动**方式（调试单个环节时使用）。

---

## 一、Web 端

| 命令                                     | 说明                                                           |
| ---------------------------------------- | -------------------------------------------------------------- |
| `pnpm --filter @yuanchat/web dev`        | 启动 Vite dev server（**Mock 模式**）→ `http://localhost:5173` |
| `pnpm --filter @yuanchat/web dev:mock`   | 同 `dev`，显式 Mock 模式                                       |
| `pnpm --filter @yuanchat/web dev:real`   | 启动 Vite dev server（**连接真实后端**）                       |
| `pnpm --filter @yuanchat/web dev:test`   | 启动 Vite dev server（**test 环境**，连接测试服务器）          |
| `pnpm --filter @yuanchat/web build`      | 生产构建 → `apps/web/dist/`                                    |
| `pnpm --filter @yuanchat/web build:test` | 测试环境构建 → `apps/web/dist/`                                |
| `pnpm --filter @yuanchat/web preview`    | 预览生产构建                                                   |
| `pnpm --filter @yuanchat/web typecheck`  | TypeScript 类型检查                                            |
| `pnpm --filter @yuanchat/web test`       | source map 流水线 node:test 回归用例                           |

#### 生产构建与 source map 去向

`build` 脚本为 `tsc -b && vite build && node scripts/sourcemap-release.mjs`。最后一步在 PWA Service Worker（含 Web Push 监听与注入的预缓存清单）生成完毕后：收集全部 `.map`（含 `service-worker.js.map`）→ 配置了 `SENTRY_AUTH_TOKEN/SENTRY_ORG/SENTRY_PROJECT_WEB`（可选 `SENTRY_URL` 指向自建/本地替身）时经 `@sentry/cli` 上传 → 从 `dist` 删除映射文件并剥除 JS/CSS 的 `sourceMappingURL` 引用。因此 `apps/web/dist` 与 `yuanchat-web-*.tar.gz` 中找不到任何单独映射或映射地址；未配置 Sentry 时只清理、不上传，构建照常成功。本地用接收替身验收可设 `YUANCHAT_SOURCEMAP_RECEIVER_URL`（multipart 协议）与 `YUANCHAT_BUILD_ID`。机制与验收要点见 `docs/RELEASE.md`「Sentry 错误监控」一节。

### Mock 接口 vs 真实后端

前端开发阶段使用 **MSW (Mock Service Worker)** 拦截 API 请求，无需启动后端即可完成登录/注册/首页全流程。

| 命令               | `VITE_ENABLE_MOCK` | 行为                                                     |
| ------------------ | ------------------ | -------------------------------------------------------- |
| `dev` / `dev:mock` | 未设置（默认启用） | 浏览器 Service Worker 拦截 API，返回 mock 数据           |
| `dev:real`         | `false`            | 所有请求直连 `http://localhost:8085`（需先启动 Go 后端） |

**切换方式**：

- 命令行：`pnpm --filter @yuanchat/web dev:real`
- 环境变量：`VITE_ENABLE_MOCK=false pnpm --filter @yuanchat/web dev`
- 已登录状态下刷新页面不影响 mock/real 模式

**Mock 覆盖的接口**：

- `POST /api/v1/auth/login` — 账号（邮箱/元聊号）+ 密码登录（密码 `wrong` 测试错误）
- `POST /api/v1/auth/register/otp` + `POST /api/v1/auth/register` — 邮箱验证码 + 密码 + 昵称注册
- `POST /api/v1/auth/logout` — 登出（始终返回成功，300ms 延迟）

**聊天数据的 Mock**：会话列表与消息不走 MSW，而是由 `useChatBootstrap` 在
Mock 模式下直接注入 demo 数据（`packages/shared/src/mocks/demoData.ts`），
发送消息用 setTimeout 模拟「送达→已读」回执，无需任何后端。

> **桌面端同理**：`pnpm --filter @yuanchat/desktop dev:mock` / `dev:real`，或 `pnpm tauri:dev` 前设置 `VITE_ENABLE_MOCK`。

### 验证离线本地库（必须生产构建 + 显式关 Mock）

离线能力**不能在 dev server 上验证**，有两个坑：

1. **dev server 没有预缓存**：Vite dev 下 JS 模块按需从服务端拉取，断网后应用代码
   本身就加载不到，页面白屏 —— 那是 dev 的特性，不是本地库失效。只有生产构建注入的
   Service Worker 预缓存了 app shell，才对应真实离线场景。
2. **`--mode development` 会把 Mock 带进构建**：`.env.development` 里有
   `VITE_ENABLE_MOCK=true`，于是断网后渲染出来的是 MSW 的 demo 数据，看着「离线可用」
   实则**假阳性**。必须显式 `VITE_ENABLE_MOCK=false`。

```bash
# 1. 起基础设施 + 真后端
pnpm dev:server

# 2. 打生产构建，指向本地后端并强制关 Mock
cd apps/web
VITE_API_BASE_URL=http://localhost:8085 \
VITE_WS_URL=ws://localhost:8086 \
VITE_ENABLE_MOCK=false \
npx vite build --mode development   # 产物含 dist/service-worker.js

# 3. 以生产方式伺服
npx vite preview --port 4173
```

浏览器里登录 → 进一条会话把历史拉进本地库 → DevTools Application → Service Workers
确认已 `activated` → Network 勾 Offline → **整页重载**。会话列表与历史消息仍能渲染，
就说明数据来自 IndexedDB（重载清空了所有内存状态，渲染得出来只可能来自本地库）。
断网横幅应出现，恢复网络后「已连接」出现并 2 秒收起。

---

## 二、桌面端（Tauri 2）

Tauri 2 桌面端同时承担**桌面端**（Windows / macOS / Linux）和**移动端**（Android）的构建。

### 桌面端

| 命令                                          | 说明                                                        |
| --------------------------------------------- | ----------------------------------------------------------- |
| `pnpm --filter @yuanchat/desktop dev`         | 仅启动 Vite dev server（**Mock 模式**）                     |
| `pnpm --filter @yuanchat/desktop dev:mock`    | 同 `dev`，显式 Mock 模式                                    |
| `pnpm --filter @yuanchat/desktop dev:real`    | Vite dev server（**连接真实后端**）                         |
| `pnpm --filter @yuanchat/desktop dev:test`    | Vite dev server（**test 环境**，连接测试服务器）            |
| `pnpm --filter @yuanchat/desktop build`       | 正式构建（含 tsc 检查 + source map 诊断流水线，见下）       |
| `pnpm --filter @yuanchat/desktop build:test`  | 测试环境构建（本地档案：保留映射、不上传、不接正式 Sentry） |
| `pnpm --filter @yuanchat/desktop tauri:dev`   | 启动 Vite + Tauri 窗口（devUrl: `http://localhost:1420`）   |
| `pnpm --filter @yuanchat/desktop tauri:build` | 编译 Rust + 打包前端 → 生成安装包                           |
| `pnpm --filter @yuanchat/desktop typecheck`   | TypeScript 类型检查                                         |

窗口配置：

- 登录页尺寸：540 × 600（固定，不可拉伸）
- 登录后自动切换为首页尺寸：1200 × 800（可拉伸，最小 900 × 600）
- 标题栏：自定义（`decorations: false`），含最小化/最大化/关闭按钮

托盘与未读角标（Linux 验证前提）：角标走 `window.setBadgeCount`（macOS/Linux）与
`window.setOverlayIcon`（Windows 静态红点），Linux 侧数字角标依赖桌面环境能按
`.desktop` 条目找到应用 —— 即 `yuanchat.desktop` 已安装（装 `.deb`，或复用
`/usr/share/applications` 里已装的条目）才能生效；`tauri dev` 开发模式下同样可验证，
但裸跑二进制而没有 desktop 条目时角标静默不显示。

构建产物位置：`apps/desktop/src-tauri/target/release/bundle/`

| 平台    | 产物格式                    |
| ------- | --------------------------- |
| Linux   | `.deb`, `.rpm`, `.AppImage` |
| macOS   | `.dmg`, `.app`              |
| Windows | `.msi`, `.exe`              |

#### 桌面端生产构建与 source map 去向

`build` 脚本为 `tsc --noEmit && vite build && node scripts/sourcemap-release.mjs`。
所有桌面构建都让 Vite 产出 source map，但 `apps/desktop/dist`（即
`src-tauri/tauri.conf.json` 的 `frontendDist: ../dist`，Tauri 打包程序收到的目录）
在**正式档案**下只保留公开资源：构建后流水线先把全部 `.map` 与配对 JS/CSS 暂存到
`apps/desktop/node_modules/.cache/yuanchat-desktop-sourcemaps/<buildId>/`
（首页入口 `assets/index-*.js.map` 与通话窗口分包 `assets/CallWindowPage-*.js.map`
缺一即硬失败），按配置上传，然后删除 dist 内全部 `.map` 并剥除 JS/CSS 末尾的
`sourceMappingURL`，最后做无残留断言。因此安装包里没有独立映射、脚本/样式也不带
映射地址；映射的 `sourcesContent` 虽含 `@yuanchat/shared` 等未单独发布的工作区包
源码，却只存在于上传的诊断包/暂存目录。

- **上传开关不影响待打包文件**：vite.config 不再挂 `@sentry/vite-plugin`，
  也不读 `SENTRY_AUTH_TOKEN` 决定是否产 map。同样源码与同一个 `VITE_SENTRY_DSN`
  构建两次（一次无任何上传设置、一次配 `YUANCHAT_SOURCEMAP_RECEIVER_URL` 或
  `SENTRY_AUTH_TOKEN/SENTRY_ORG/SENTRY_PROJECT_DESKTOP`），两次 dist 的路径与
  SHA-256 字节完全相同；未配上传时接收端收不到构建附件。
- **`TAURI_DEBUG` 真值表**：只有 `1/true/yes/on`（大小写/空白不敏感）算调试；
  从未设置与显式 `TAURI_DEBUG=false` 等价（旧写法 `!!"false"` 会误开调试档案，
  且 `envPrefix` 曾把 `TAURI_DEBUG` 注入 `import.meta.env` 造成哈希漂移，现已改为
  `envPrefix: ["VITE_"]`）。`TAURI_DEBUG=true pnpm run build` 与
  `pnpm run build:test` 走 **local 档案**：映射原样留在 dist，**不暂存、不上传、
  不净化**，即使进程里仍保留正式的 `SENTRY_AUTH_TOKEN`、接收端地址与
  `VITE_SENTRY_DSN`，也不发出构建映射或错误事件
  （运行期 DSN 门禁见 `src/buildProfile.ts`，仅 `MODE=production` 且非调试档案才
  接入 `VITE_SENTRY_DSN`；DSN 留空时 `initSentry` 静默跳过，首页照常打开）。
  这两种本地构建仍可用 `pnpm --filter @yuanchat/desktop preview` 打开首页，在
  DevTools 里用 dist 内本地映射把代码对回 `apps/desktop/src` 与
  `packages` 下各工作区包的 `src` 目录。
- **Tauri 资源地址回溯**：正式包在 Linux/macOS/iOS 的资源 Origin 是
  `tauri://localhost/`，Windows WebView2 与 Android 是
  `http://tauri.localhost/`（另有 https 变体）。`scripts/sourcemap-release.mjs`
  导出的 `normalizeTauriAssetUrl` 与 `DiagnosticMapIndex` 同时识别这两种地址，
  用上传的映射把堆栈行列精确对回仓内文件；回归用例在
  `src/__tests__/desktopSourcemapRelease.test.ts`（16 项，含两种 Origin ×
  首页入口/通话分包的真实仓内行列）与
  `src/__tests__/sentryRuntimeLoopback.test.ts`（真实 `@sentry/react` 向本机
  接收端发错误事件）。
- **本地接收替身验收**：设 `YUANCHAT_SOURCEMAP_RECEIVER_URL` 后，流水线用与 Web
  端相同的无依赖 multipart 协议（`manifest` 字段 + 可重复 `files` 字段，filename
  为相对 dist 的 POSIX 路径）POST 诊断包；`YUANCHAT_BUILD_ID` 区分同版本多次构建。
  真实 Sentry/自建兼容端走 `@sentry/cli`（`SENTRY_URL` 可指向兼容端点），上传失败
  会令构建失败。

---

## 三、移动端（Android，通过 Tauri 2）

Tauri 2 原生支持 Android 目标，复用桌面端的同一份 Rust + React 代码。

### 首次初始化

```bash
export ANDROID_HOME=/path/to/Android/Sdk
export JAVA_HOME=/usr/local/java/bellsoft-jdk17.0.11
pnpm --filter @yuanchat/desktop tauri android init
```

### 开发模式（需要模拟器或真机）

```bash
# 查看可用 AVD（模拟器列表）
$ANDROID_HOME/emulator/emulator -list-avds

# 1. 启动模拟器（选择一个 AVD）
$ANDROID_HOME/emulator/emulator -avd Medium_Phone_API_29 &

# 2. 等待模拟器启动
adb wait-for-device

# 3. 启动 Tauri Android 开发（Vite 由 beforeDevCommand 自动启动）
export ANDROID_HOME=/path/to/Android/Sdk
export JAVA_HOME=/usr/local/java/bellsoft-jdk17.0.11
pnpm --filter @yuanchat/desktop tauri android dev
# ⚠️ 保持终端运行！关闭终端 = Vite 停止 = 白屏
```

> **工作原理**：Tauri 通过 `adb forward` 将模拟器的 `localhost:1420` 转发到宿主机，所以无需设置 `TAURI_DEV_HOST`。`vite.config.ts` 中 `host` 固定为 `"0.0.0.0"` 确保所有接口可达；HMR WebSocket 复用同一 `localhost:1420` 隧道（`hmr.host: "localhost"`、`hmr.port: 1420`）。
>
> **HMR 热重载失败**：若页面能打开但改代码不刷新、控制台报
> `ws://0.0.0.0:1421 ... ERR_CONNECTION_REFUSED` —— `hmr.host` **不能**设为 `"0.0.0.0"`
> （那是服务端绑定地址，浏览器无法作为连接目标），且 1421 端口未被 `adb reverse` 转发。
> 正确做法：`hmr` 复用页面所在的 `localhost:1420` 隧道。
>
> **白屏问题**：如果应用白屏，分两类排查：
>
> **A. 页面完全空白且终端无报错（JS 语法不兼容）** — 最隐蔽，详见
> [`docs/TROUBLESHOOTING.md`](TROUBLESHOOTING.md) 的「应用白屏（旧 WebView 语法不兼容）」。
> 要点：旧 Android（如 API 29 自带 **Chrome 74**）的 System WebView 不支持
> `?.` / `??`（ES2020，需 Chrome 80+）。
>
> - **生产构建**：`vite.config.ts` 的 `build.target` 必须为 `es2019`（转译掉 `?.`/`??`），
>   **不能**用 `chrome105`/`es2020`，否则 esbuild 原样保留 → 旧 WebView 解析期 SyntaxError → 白屏。
> - **`tauri android dev`（开发模式）**：Vite 自带的 `@vite/client`、`@react-refresh` 本身就用
>   `?.`/`??`，无法转译，因此 **dev 模式无法在 Chrome 74 上运行**。请使用搭载现代 WebView 的
>   模拟器/真机（Android 7+ 且 System WebView ≥ Chrome 80）。已实测可用：
>   **`Medium_Phone`（API 35 / Android 15 / WebView Chrome 124）** —— dev 模式登录页正常渲染、HMR 正常。
>   旧的 `Medium_Phone_API_29`（Chrome 74）仅可用于 `tauri android build` 出的生产 APK。
>
> **B. 连接/可达性问题**：
>
> 1. Vite 是否在运行：`curl http://localhost:1420` 应返回 HTML
> 2. 端口转发是否生效：`adb forward --list` 应包含 `tcp:1420`
> 3. 终端是否还开着：关闭终端会杀死 Vite
> 4. `vite.config.ts` 中 `host` 是否为 `"0.0.0.0"`

首次编译需要下载 Rust Android 目标 + Gradle 依赖，约 5-15 分钟。后续增量编译仅需数十秒。

### 真机调试（Android）

```bash
# 1. 手机开启「USB 调试」，USB 连接电脑
adb devices                       # 应列出设备序列号

# 2. 若显示 unauthorized，手机上点击「允许 USB 调试」

# 3. 启动（Tauri 会自动安装 APK 并启动）
pnpm --filter @yuanchat/desktop tauri android dev
```

**无线调试（Android 11+）**：

```bash
# 手机「设置」→「开发者选项」→「无线调试」→ 查看配对码
adb pair <ip>:<port>             # 输入配对码（仅首次）
adb connect <ip>:<port>          # 连接设备
pnpm --filter @yuanchat/desktop tauri android dev
```

### 生产构建（APK / AAB）

```bash
pnpm --filter @yuanchat/desktop tauri android build
```

构建产物位置：`apps/desktop/src-tauri/gen/android/app/build/outputs/`

> 常见问题排查见 [`docs/TROUBLESHOOTING.md`](TROUBLESHOOTING.md)

### `gen/android` 的版本控制约定

`apps/desktop/src-tauri/gen/android` **纳入版本控制**（不整体忽略），因为它含手改源码：

- `app/src/main/java/.../MainActivity.kt` — 用户扩展点，Tauri **只生成一次、构建不覆盖**
  （被覆盖的是 `generated/TauriActivity.kt`）。当前含**软键盘适配**：API 30+ 用 IME inset
  调整内容区 padding，并通过 `WindowInsetsAnimationCompat` 跟随动画，避免提前套用
  终态；旧系统保留 `adjustResize`。共享 `useKeyboardAwareViewport` 在 resize 同步写
  CSS 高度，rAF 仅合并聚焦滚动。原生动画修订已通过本机 Android 35 模拟器复核，详见
  [TROUBLESHOOTING「软键盘遮挡输入框」](TROUBLESHOOTING.md#软键盘遮挡输入框--点输入框内容不上移)。
- `app/src/main/AndroidManifest.xml`、`build.gradle.kts`、`res/`、Gradle Wrapper 等。

构建产物（`build/`、`.gradle/`、`.cxx/`、`jniLibs/**/*.so`、`generated/`）由 Tauri 内置于
`gen/android/.gitignore` 与 `gen/android/app/.gitignore` 精确排除，**勿**手动 `git add -f` 这些目录。

> ⚠️ 不要对已有工程重跑 `tauri android init`（会覆盖脚手架）。若必须重跑，在干净分支上做，
> 再 diff 回填 `MainActivity.kt` 的软键盘改动。

---

## 四、Go 后端

> Go 工具链位置：`/home/liaojie1314/env/go/go/bin`（若 `go` 不在 PATH：`export PATH=/home/liaojie1314/env/go/go/bin:$PATH`）

| 命令                                                             | 说明                                                |
| ---------------------------------------------------------------- | --------------------------------------------------- |
| `cd server && make dev`                                          | 启动服务（REST :8085 + WebSocket :8086，同一进程）  |
| `cd server && go run ./cmd/server`                               | 等价于 make dev                                     |
| `cd server && go run ./cmd/seed`                                 | 灌入联调测试数据（幂等，可重复执行）                |
| `cd server && go run ./cmd/gc`                                   | 对象存储 GC 试运行（只报告；见下方「对象存储 GC」） |
| `cd server && make build`                                        | 编译为 `server/bin/yuanchat-server`                 |
| `cd server && go test -v -race -coverprofile=coverage.out ./...` | 运行测试                                            |

### 聊天功能联调（前端 + 后端全链路）

> 一键完成下面全部步骤：`pnpm dev:web`（详见第零章）。以下为手动分步方式。

```bash
# 1. 启动基础设施（PostgreSQL :5434 + Redis :6380）
docker compose -f deploy/docker-compose.yml up -d

# 2. 灌入测试数据（4 个账号：Alice/Bob/Carol + Admin 管理员，含单聊 + 群聊 + 历史消息）
cd server && go run ./cmd/seed

# 3. 启动后端（REST :8085 + WS :8086）
go run ./cmd/server

# 4. 另开终端，启动前端（真实模式，关闭 MSW）
pnpm --filter @yuanchat/web dev:real
```

**测试账号**（密码均为 `Test@1234`，seed 以邮箱为唯一键——手机号已随迁移 021 移除）：

| 昵称  | 邮箱（登录账号）    | 说明                                   |
| ----- | ------------------- | -------------------------------------- |
| Alice | `alice@example.com` | 单聊（Bob）+ 群聊（群主）；好友 Bob    |
| Bob   | `bob@example.com`   | 单聊（Alice、Carol）+ 群聊；好友双向   |
| Carol | `carol@example.com` | 单聊（Bob）+ 群聊；有发给 Alice 的申请 |
| Admin | `admin@example.com` | 管理员（可登管理后台）                 |

两个浏览器（或普通+隐身窗口）分别登录 Alice / Bob 即可互发消息，验证实时收发、已读回执（双勾变蓝）、正在输入、未读角标。

通讯录联调：登录 Alice → 通讯录「新的朋友」有 Carol 的待处理申请（同意后自动建单聊 + 打招呼消息）；「+」添加联系人支持邮箱 / 元聊号精确搜索。

> 聊天 REST 端点与 WebSocket 协议详见 [`docs/CHAT_API.md`](./CHAT_API.md)。

### 对象存储 GC（`cmd/gc`）

业务路径**从不删对象**：撤回只把 `messages.content` 置 `{}`、清空聊天记录只推进本人水位、
删贴纸只删表行。于是三类字节会永久留在 MinIO 里——被撤回消息的媒体、被删收藏贴纸的对象、
以及「上传成功但消息没发出去」的孤儿。回收由离线作业负责，**不在撤回时同步删**：
同一个 `object_key` 可被多方引用（转发逐字复制 content 含 key、不同用户可各自收藏同一对象），
同步删会打断别人的副本且需要引用计数。

```bash
cd server
go run ./cmd/gc                       # 默认 dry-run：只报告将被回收的对象
go run ./cmd/gc -delete               # 实际删除
go run ./cmd/gc -grace 720h -delete   # 宽限期 30 天（默认 7 天）
go run ./cmd/gc -prefix images/       # 只扫某前缀
go run ./cmd/gc -batch 200            # 引用判定的分批大小（默认 500）
```

判定规则：对象 `LastModified` 早于宽限期，且 key 不被 `messages.content->>'key'` /
`messages.content->>'thumb_key'`（视频封面）/ `stickers.object_key` / `users.avatar_url` /
`conversations.avatar_url` / `sticker_packs.cover_url` / `app_releases.object_key` 任何一处引用 → 可回收。
已登记版本的草稿、已发布与回滚包均保留，避免回滚后再次发布时安装包已被回收。
宽限期是必需的——前端先传字节、后发 WS 帧，刚上传的对象可能"消息还在路上"。

> **调度是独立的运维决策**：本仓不预置 cron/定时任务（改 `deploy/` 生产配置需单独评审）。
> 首次在生产执行务必先跑 dry-run 核对清单。

---

## 五、基础设施（Docker Compose）

```bash
docker compose -f deploy/docker-compose.yml up -d     # 启动
docker compose -f deploy/docker-compose.yml ps        # 状态
docker compose -f deploy/docker-compose.yml down      # 停止
```

Compose 含六个服务：**PostgreSQL**（`:5434`→5432）、**Redis**（`:6380`→6379）、**MinIO**（对象存储，图片/文件/头像）、**Prometheus**（`:9091`→9090）、**Grafana**（`:3001`→3000）、**coturn**（通话的 TURN/STUN，`network_mode: host`）。

> 宿主机端口整体避让本机 yuanai 项目占用的 5433/6379/9000/9001。

> 日志栈（Loki + Promtail）在单独的 `deploy/logging.yml`，`pnpm dev:stop` **不会**停它，
> 需要时用 `docker compose -f deploy/logging.yml down` 自行收。

### coturn（TURN/STUN，语音/视频通话用）

通话的媒体是端到端直连，两端都在 NAT 后面时要靠 TURN 中继。随 compose 一并启动，
配置在 `deploy/coturn/turnserver.dev.conf`，走 **host 网络**（TURN relay 要一整段 UDP
端口，bridge 模式逐个发布既慢又易错）。

服务端不存长期 TURN 账号，`GET /api/v1/calls/ice-servers` 现签 HMAC 临时凭据
（`username = <过期时间戳>:<user_id>`，`credential = base64(HMAC-SHA1(secret, username))`，
TTL 1h），密钥与 `turnserver.conf` 的 `static-auth-secret` 同值。

```bash
# 验证 coturn 起来了（应答 Binding Response 即正常）
docker logs yuanchat-coturn --tail 20
```

`turn.enabled=false` 或密钥为空时，`ice-servers` 端点只返回 STUN 项 —— 同一局域网内
仍能通话，跨 NAT 会连不上。安卓模拟器走 TURN over TCP 经 `adb reverse` 到宿主，
`turn.host` 同样填 `localhost`。

### MinIO（对象存储）

图片消息、文件、头像的对象存储，随 compose 一并启动，无需单独安装。

| 端口    | 用途                                                            |
| ------- | --------------------------------------------------------------- |
| `:9002` | S3 API 端点（后端签发预签名 URL、前端直传/下载都走它）          |
| `:9003` | Web 控制台（浏览器打开 `http://localhost:9003` 可视化管理对象） |

- **控制台账号**（开发默认，见 `deploy/docker-compose.yml` 与 `server/config/config.yaml`）：
  用户名 `yuanchat_minio` / 密码 `yuanchat_minio_dev`，默认桶 `yuanchat`。
- **健康检查**：`curl http://localhost:9002/minio/health/live` 返回 200 即就绪。
- 后端首次连接时幂等创建 `yuanchat` 桶，并对 `avatars/` 前缀开放匿名公共读（头像用永久 public URL，
  免签名）；图片消息落 `images/` 前缀，文件/语音消息落 `files/` 前缀，均走一次性预签名 GET
  （详见 `docs/CHAT_API.md` 的 files 端点）。
- **上传 MIME 白名单**（`server/config/config.yaml` 的 `upload.allowed_types`）：图片 4 类
  （jpeg/png/gif/webp）+ 文档（pdf/doc/docx/xlsx/pptx/txt/zip）+ 语音 `audio/webm`。
  新增可传类型时在此追加，重启后端生效；白名单外的 MIME 在 `upload-url` 阶段被 `4001` 拒绝。

> **真机联调注意**：MinIO 预签名 URL 里的 host 来自 `minio.endpoint`（默认 `localhost:9002`）。
> 手机/平板真机访问宿主机的 `localhost` 会指向设备自身而非开发机，导致图片上传/下载失败。
> 真机联调时须把 `server/config/config.yaml` 的 `minio.endpoint` 改为开发机的**局域网 IP**
> （如 `192.168.1.100:9002`），并确保防火墙放行 9002 端口；后端据此签名，真机才能直连对象存储。

---

## 六、打包构建（Desktop + Android）

`pnpm build`（即 `turbo build`）**仅构建前端代码**（Vite → JS/CSS 产物），不生成安装包。

生成可安装的桌面端/安卓端安装包，使用**交互式打包脚本**：

```bash
pnpm build:pkg
# 或直接运行
node scripts/build.mjs
```

### 交互流程

脚本会逐步询问以下选项：

1. **构建目标**：桌面端 / 安卓端 / 全平台
2. **构建类型**：正式包（Release）/ 调试包（Debug）
3. **桌面端格式**（当前平台自动检测可用格式）：

   | 平台    | 可选格式                 |
   | ------- | ------------------------ |
   | Linux   | `deb`, `AppImage`, `rpm` |
   | macOS   | `dmg`, `app`             |
   | Windows | `msi`, `nsis`            |

4. **安卓端输出**：`APK` / `AAB` / 两者
5. **安卓端架构**：ARM64、ARMv7、x86（模拟器）、x86_64
6. **安卓端拆分**：是否按 ABI 拆分（减小 APK 体积）
7. **确认摘要** → 开始构建

### 示例

```bash
$ pnpm build:pkg

╔══════════════════════════════════════╗
║   元聊 YuanChat — 交互式打包工具   ║
╚══════════════════════════════════════╝

当前平台: linux

1. 选择构建目标
  [1] 桌面端 (Windows/macOS/Linux)
  [2] 安卓端 (APK / AAB)
  [3] 全平台 (桌面 + 安卓)
请输入选项编号: 1

2. 选择构建类型
  [1] 正式包 (Release) — 优化体积和性能
  [2] 调试包 (Debug) — 包含调试符号，方便排查问题
请输入选项编号: 1

3. 选择桌面端打包格式
  [1] deb — Debian/Ubuntu (推荐 Linux)
  [2] AppImage — 通用 Linux 免安装
  [3] rpm — Fedora/RHEL/CentOS
  输入编号（逗号分隔），或直接回车选择全部
请输入: 1

╔══════════════════════════════════════╗
║           构建摘要                  ║
╚══════════════════════════════════════╝
  构建目标:     桌面端
  构建类型:     正式包 (Release)
  桌面端格式:   deb
  工作目录: apps/desktop

确认开始构建？[Y/n]: y

▶ npx tauri build --bundles deb
...
✅ 桌面端构建完成！
```

### 构建产物位置

| 平台   | 路径                                                                          |
| ------ | ----------------------------------------------------------------------------- |
| 桌面端 | `apps/desktop/src-tauri/target/release/bundle/`（debug 时为 `debug/bundle/`） |
| 安卓端 | `apps/desktop/src-tauri/gen/android/app/build/outputs/`                       |

### 纯命令行打包（不使用交互脚本）

如果需要 CI/CD 集成，可直接使用 Tauri 命令行：

```bash
# 桌面端正式包
npx tauri build                          # apps/desktop 目录下执行

# 桌面端调试包
npx tauri build --debug

# 仅打 deb
npx tauri build --bundles deb

# 安卓端正式包
npx tauri android build

# 安卓端调试包（APK）
npx tauri android build --debug --apk

# 安卓端 AAB + 按 ABI 拆分
npx tauri android build --aab --split-per-abi --target aarch64
```

---

## 七、Monorepo 全局命令

| 命令               | 说明                                                      |
| ------------------ | --------------------------------------------------------- |
| `pnpm install`     | 安装所有 workspace 依赖                                   |
| `pnpm dev:*`       | **一键启动**（见第零章）                                  |
| `pnpm dev:stop`    | 停止一键启动拉起的全部进程与容器                          |
| `pnpm typecheck`   | 所有包 TypeScript 类型检查                                |
| `pnpm lint`        | ESLint 全量检查                                           |
| `pnpm check`       | 静态门禁全跑（lint + 格式 + 样式 + i18n + 主题色类）      |
| `pnpm check:i18n`  | i18n 翻译完整性 + 代码 key 对账                           |
| `pnpm check:theme` | 主题色工具类是否都在色板里注册                            |
| `pnpm build`       | 构建所有应用（**仅前端 JS/CSS**）                         |
| `pnpm build:pkg`   | **交互式打包**（桌面安装包 + APK/AAB）                    |
| `pnpm clean`       | 清构建产物与缓存（各包 dist/coverage + `.turbo`）         |
| `pnpm clean:rust`  | 清 Tauri Rust 编译产物（`src-tauri/target`，**数十 GB**） |
| `pnpm clean:all`   | 上面两条 + 删除全部 `node_modules`（需重新 install）      |

ESLint 与 Prettier 均排除 `.superpowers/` 本地验收证据目录，其中的 Frida 等专用运行时脚本
不属于应用源码。可复用的产品回归测试仍放在正常测试目录并接受门禁检查。

### 清理命令怎么选

磁盘吃紧或构建结果可疑时按需要的力度往下选，**越往下重建代价越大**：

| 场景                                 | 命令              | 代价                                       |
| ------------------------------------ | ----------------- | ------------------------------------------ |
| 构建产物可疑、想干净重跑一次前端构建 | `pnpm clean`      | 秒级，只丢缓存与 dist                      |
| 磁盘告急                             | `pnpm clean:rust` | 下次 `tauri build` 需全量重编 Rust（很慢） |
| 依赖树坏了 / 换 Node 版本 / 彻底重来 | `pnpm clean:all`  | 还需 `pnpm install`，且 Rust 也要全量重编  |

`src-tauri/target` 是仓库里最大的目录（本机实测 **28 GB**），但它不进 `pnpm clean`：
误删一次就要花很久重编 Rust 依赖，所以单独放在 `clean:rust` 里，要删得明确说。

### 静态门禁在查什么

两个脚本都拦的是**不报错但界面出错**的一类问题，改前端时必须跑（`pnpm check` 已包含）：

| 脚本                              | 三层校验                                                                                                                                                                     | 拦住的现象                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `scripts/check-i18n.mjs`          | ① 三个 locale 对 zh-CN 对账（key 集合 + `%{var}` 占位符集合）<br>② 源码里静态 `t("key")` 的 key 必须存在<br>③ **死键**：locale 里的 key 必须在 `packages/`、`apps/` 中出现过 | 少翻译一门语言 → 该语言回落中文；key 写错 → 界面直接显示 key 字面量；词条堆积                |
| `scripts/check-theme-classes.mjs` | ① 三个 app 的 Tailwind 色板必须一致（共用同一 preset）<br>② 源码里所有主题色工具类（`surface`/`primary`/`on-*`/`outline`…）必须能在色板里找到 key                            | 色板里没注册的颜色类**不产出任何 CSS**，元素静默继承父级色——次要文字与正文同色、hover 无反应 |

### Git 钩子（husky）

`.husky/pre-commit` 两步，提交前自动跑，**不要用 `--no-verify` 绕过**：

1. `pnpm lint-staged` — 对暂存的 `.ts/.tsx` 跑 `eslint --fix` + `prettier`，`.css` 跑 `stylelint --fix`，`.json/.md` 跑 `prettier`（会把格式化结果一并写回暂存区）
2. **暂存区含 `.ts/.tsx` 时**跑 `pnpm --filter @yuanchat/web typecheck` 与 `@yuanchat/desktop typecheck`

第 2 步是全量 `tsc` 而不是只查暂存文件——`tsc` 需要整个工程的类型语义（跨文件推导、路径别名），
只喂几个文件既漏报也误报；turbo 缓存命中后耗时接近于零。查两端 app 而非 `packages/*`，
是因为两个 app 的 tsconfig 会传递覆盖到 `packages/shared`、`packages/ui` 的源码
（那两个包自己没有 tsconfig，属既有技术债）。

Go 侧**刻意不进钩子**（CI 已覆盖）：把 Go 全量测试塞进 pre-commit 会让每次提交多等一分钟以上，
而这个钩子要解的是「幽灵依赖与类型错误只在 CI 才暴露」这一个具体问题——pnpm 的本地依赖提升会掩盖前者。

---

## 八、环境变量

### 后端

后端配置读 `server/config/config.yaml`，环境变量以 **`YUANCHAT_`** 为前缀、用 `_` 连接
配置层级覆盖（viper `SetEnvPrefix` + `SetEnvKeyReplacer`），即 `database.host` 对应
`YUANCHAT_DATABASE_HOST`。**不带前缀的 `DB_HOST` 之类不会生效。**

| 变量                               | 默认值                            | 说明                                                                                             |
| ---------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------ |
| `YUANCHAT_SERVER_ENV`              | `development`                     | 运行环境                                                                                         |
| `YUANCHAT_DATABASE_HOST`           | `localhost`                       | PostgreSQL 主机                                                                                  |
| `YUANCHAT_DATABASE_PORT`           | `5434`                            | PostgreSQL 端口（compose 宿主机映射）                                                            |
| `YUANCHAT_DATABASE_USER`           | `yuanchat`                        | 数据库用户                                                                                       |
| `YUANCHAT_DATABASE_PASSWORD`       | —                                 | 数据库密码                                                                                       |
| `YUANCHAT_DATABASE_DBNAME`         | `yuanchat`                        | 数据库名                                                                                         |
| `YUANCHAT_REDIS_HOST`              | `localhost`                       | Redis 主机                                                                                       |
| `YUANCHAT_REDIS_PORT`              | `6380`                            | Redis 端口                                                                                       |
| `YUANCHAT_JWT_SECRET`              | —                                 | JWT 签名密钥                                                                                     |
| `YUANCHAT_MINIO_ENDPOINT`          | `localhost:9002`                  | MinIO S3 端点（真机联调改局域网 IP，见第五章）                                                   |
| `YUANCHAT_MINIO_ACCESS_KEY`        | `yuanchat_minio`                  | MinIO 访问密钥（对应控制台用户名）                                                               |
| `YUANCHAT_MINIO_SECRET_KEY`        | `yuanchat_minio_dev`              | MinIO 私有密钥（对应控制台密码）                                                                 |
| `YUANCHAT_MINIO_PUBLIC_ENDPOINT`   | 空                                | 下发给客户端的对外地址（生产必填，内网名客户端解析不了）                                         |
| `YUANCHAT_TURN_ENABLED`            | `true`                            | 关掉后 `ice-servers` 只返回 STUN 项                                                              |
| `YUANCHAT_TURN_HOST`               | `localhost`                       | **客户端可达**的 TURN 主机名/IP，不是容器内网名                                                  |
| `YUANCHAT_TURN_PORT`               | `3478`                            | TURN 端口                                                                                        |
| `YUANCHAT_TURN_REALM`              | `yuanchat`                        | 与 `turnserver.conf` 的 `realm` 同值                                                             |
| `YUANCHAT_TURN_STATIC_AUTH_SECRET` | dev 用 `yuanchat-dev-turn-secret` | 与 `turnserver.conf` 的 `static-auth-secret` 同值；**生产只由环境变量下发**，为空则退化为纯 STUN |
| `YUANCHAT_TURN_CREDENTIAL_TTL`     | `1h`                              | 临时凭据有效期                                                                                   |

### 生产安装脚本

`deploy/.env` 的 `LE_EMAIL` 是证书联系邮箱，`ADMIN_EMAIL` / `ADMIN_PASSWORD` 是首个
管理员账号，三者不是后端 `YUANCHAT_*` 配置。旧部署重跑安装脚本前新增 `LE_EMAIL`，
保留唯一的 `ADMIN_EMAIL`；旧 `ADMIN_PHONE` 改为既有管理员的邮箱。账号留空只跳过引导，
不会阻止证书签发，已有管理员也不会被重置。迁移说明见 [自建部署](deploy/self-hosted.md)。

### 前端

前端通过 Vite 的 `--mode` 自动加载对应的 `.env.[mode]` 文件：

| 模式          | 配置文件                   | Mock | API 地址示例                   |
| ------------- | -------------------------- | ---- | ------------------------------ |
| `development` | `apps/*/\.env.development` | 开启 | `http://localhost:8085`        |
| `test`        | `apps/*/\.env.test`        | 关闭 | `http://test-api.yuanchat.com` |
| `production`  | `apps/*/\.env.production`  | 关闭 | `https://api.yuanchat.com`     |

> **注意**：`--mode test` 时 `import.meta.env.DEV` 为 `false`，MSW 不会启动。`--mode development` 为 Vite 默认模式，无需显式指定。

| 变量                | 默认值                  | 说明                    |
| ------------------- | ----------------------- | ----------------------- |
| `VITE_API_BASE_URL` | `http://localhost:8085` | 后端 API 地址           |
| `VITE_WS_URL`       | `ws://localhost:8086`   | WebSocket 地址          |
| `VITE_ENABLE_MOCK`  | —                       | `false` 时关闭 MSW Mock |

---

## 九、测试

### 前端测试

| 包                       | 测试框架                 | 环境  | 覆盖内容                                                                                                                                |
| ------------------------ | ------------------------ | ----- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/shared`        | Vitest                   | node  | Store（auth/theme/conversation/message）、Utils（cn/formatTime/truncate/validate\*/getAvatarColor/mentionText）、语言持久化与冷启动恢复 |
| `packages/ui`            | Vitest + Testing Library | jsdom | React 组件（Avatar/Button/Input/ChatWindow 等）、录音 hook                                                                              |
| `packages/design-system` | Vitest                   | node  | Tokens、Skins、i18n                                                                                                                     |

#### 常用命令

| 命令                                           | 说明                                     |
| ---------------------------------------------- | ---------------------------------------- |
| `pnpm test`                                    | 运行**全部**测试（通过 Turborepo 编排）  |
| `pnpm test:coverage`                           | 运行全部测试 + 生成覆盖率报告            |
| `pnpm --filter @yuanchat/shared test`          | 仅运行 shared 包测试                     |
| `pnpm --filter @yuanchat/shared test:watch`    | shared 包 watch 模式（改代码自动重跑）   |
| `pnpm --filter @yuanchat/shared test:coverage` | shared 包测试 + 覆盖率（text/html/lcov） |
| `pnpm --filter @yuanchat/shared test:ui`       | shared 包 Vitest UI 界面模式             |
| `pnpm --filter @yuanchat/ui test`              | 仅运行 UI 组件测试                       |
| `pnpm --filter @yuanchat/design-system test`   | 仅运行设计系统测试                       |

> **本地自测要对齐 CI 的语言环境**：`LANG=C.UTF-8 pnpm test`。
> Node 21 起 `globalThis.navigator` 内置，`navigator.language` 取自宿主 ICU 语言环境 ——
> 中文机器报 `zh-CN`，GitHub Ubuntu runner 报 `en-US`。用到 `detectLocale()`、`Intl`、
> `toLocaleString()` 的用例若不自己打桩，就会「本地全绿、远程报错」。
> 测试里需要固定语言时，在 `vi.hoisted()` 里 `Object.defineProperty(globalThis, "navigator", …)` 钉死，
> 别依赖跑测机器的系统语言（范例：`packages/shared/src/__tests__/themeStoreLocaleBoot.test.ts`）。

#### 覆盖率报告

```
packages/shared/coverage/
├── index.html          # HTML 覆盖率报告（浏览器打开）
├── lcov.info           # LCOV 格式（CI 集成用）
└── coverage-summary.json
```

在浏览器打开 `packages/shared/coverage/index.html` 可逐行查看覆盖情况。

#### 测试文件规范

- 测试文件与源文件同目录，放在 `__tests__/` 子目录下
- 命名：`<模块名>.test.ts` 或 `<模块名>.test.tsx`
- Vitest 配置：各包根目录下的 `vitest.config.ts`
- UI 组件测试 setup：`packages/ui/src/__tests__/setup.ts`（引入 `@testing-library/jest-dom`）

#### 覆盖率阈值

覆盖率门禁在 CI 中强制执行（`.github/workflows/ci.yml`）。前端阈值配置在各包的
`vitest.config.ts`（低于阈值 `pnpm test:coverage` 直接失败）：

当前 CI 临时安装 `@vitest/coverage-v8@2.1.9` 后执行 `LANG=C.UTF-8 pnpm test:coverage`。
本地若同样临时补装，验证后只撤回该依赖造成的 manifest/lockfile 改动，保留其他工作。
共享包的覆盖率使用一个 Vitest worker。V8 插桩时，多份真实加密和大批量迁移用例并发
执行会在 GitHub runner 上争用 CPU 并超时。普通单测和 Turborepo 的包间调度沿用默认配置。

| 包                       | statements | lines | 备注                                                                  |
| ------------------------ | ---------- | ----- | --------------------------------------------------------------------- |
| `packages/shared`        | 60%        | 60%   | 另有 branches 50% / functions 60%                                     |
| `packages/ui`            | 53%        | 53%   | 目标 60%，先钉基线 -2pt，补组件测试后逐步上调                         |
| `packages/design-system` | 46%        | 46%   | 目标 60%，先钉基线 -2pt；`skins.ts`/`legacyWebViewCompat.ts` 尚未覆盖 |

> 排除规则：各包 `src/__tests__/**`、`src/index.ts`（入口）、`src/mocks/**`（MSW）、
> `src/types/**`（纯类型）、`src/i18n/**`、`src/tailwind.config.ts`（构建期配置）不计入。

后端阈值为语句覆盖率 ≥ **40%**（`scripts/check-coverage.mjs` 校验，低于阈值 CI 失败）：

```bash
cd server && go test ./... -coverprofile=coverage.out -covermode=atomic
node scripts/check-coverage.mjs 40 server/coverage.out   # 阈值以 CI 为准
```

> 后端目标 80%（见 `docs/MASTER_PLAN.md` 6.2），现状基线约 43%，先钉 40%（基线 -2pt），
> 待补齐 `internal/handler`（约 19%）、`internal/repository`（约 18%）、`internal/middleware`
> （约 7%）的测试后逐步上调。低分大户：handler、repository、middleware、ws（约 49%）。

> **排除规则**：`cmd/`（main 入口）、`internal/testutil/`（测试辅助）、
> `internal/database/`（DB 连接/迁移胶水层）不计入后端覆盖率统计。

使用隔离 Go 安装跑覆盖率时，`PATH`、`GOROOT`、`GOPATH` 必须指向同一套工具链；
仅替换 `go` 可执行文件会让 `covdata` 等子进程找不到匹配的工具。

CI 会把覆盖率报告上传为 artifact（`backend-coverage`：`server/coverage.out`；
`frontend-coverage`：`packages/*/coverage/` 含 lcov + HTML），不阻塞 PR 展示。

### Go 后端测试

| 命令                                                    | 说明                                          |
| ------------------------------------------------------- | --------------------------------------------- |
| `cd server && go test ./...`                            | 运行所有测试                                  |
| `cd server && go test -v -race ./...`                   | 详细输出 + 竞态检测                           |
| `cd server && go test -coverprofile=coverage.out ./...` | 生成覆盖率文件                                |
| `cd server && go tool cover -html=coverage.out`         | 浏览器查看覆盖率（逐行标注）                  |
| `cd server && go tool cover -func=coverage.out`         | 终端查看各函数覆盖率                          |
| `cd server && make test`                                | Makefile 封装的测试命令（含 race + coverage） |
| `cd server && go test -short ./...`                     | 跳过集成测试，仅跑单元测试                    |

#### 已有测试覆盖

| 包                      | 测试文件                  | 内容                                          |
| ----------------------- | ------------------------- | --------------------------------------------- |
| `internal/pkg/jwt`      | `jwt_test.go`             | Token 生成/验证/过期/无效                     |
| `internal/pkg/password` | `password_test.go`        | bcrypt 哈希/验证/盐值                         |
| `internal/service`      | `user_service_test.go`    | 密码哈希、strPtr、错误常量                    |
| `internal/ws`           | `hub_test.go`             | Hub 注册/注销、多设备投递、连接上限、并发安全 |
| `internal/ws`           | `protocol_test.go`        | WS 信封编解码                                 |
| `internal/ws`           | `golden_contract_test.go` | 黄金契约（见下方「跨端契约」）                |

> **注意**：`UserService` 依赖具体的 `*repository.UserRepository` 而非接口，完整的 Register/Login/Profile 集成测试需要连接测试数据库或重构为接口注入。

### 跨端契约（contracts/）

`contracts/message-send.golden.json` 为每种 `content.type` 存一个完整的 `message.send`
样本帧，**前后端跑同一份 JSON**：

| 侧   | 测试文件                                                  | 做什么                                                                              |
| ---- | --------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 前端 | `packages/shared/src/__tests__/messageSendGolden.test.ts` | 驱动 `messageStore` 真的发帧，把 `chatSocket.send` 的 payload 与样本深比较          |
| Go   | `server/internal/ws/golden_contract_test.go`              | 以 `DisallowUnknownFields` 解进 `SendPayload`，跑 `buildContent` 断言通过与落库类型 |

改帧结构的**正确顺序**：先改 golden 样本 → 再让两侧变绿。任一侧擅自改字段名/类型/嵌套
都会两端同时变红；新增 content type 忘了补样本，Go 侧的覆盖度用例会失败。

### E2E 端到端测试

**框架**：Playwright（Chromium，headless）
**界面测试环境**：测试自动启动 Vite dev server（Mock 模式，`VITE_ENABLE_MOCK=true`），使用 MSW Service Worker 拦截 API 调用，无需真实后端。

三个 E2E 入口均先执行 Web 生产构建，再运行 Playwright。生产 Service Worker 与旧缓存
迁移用例读取本轮生成的 `dist`，不能依赖之前留下的构建产物；普通界面用例仍通过
Playwright 启动的 MSW 开发实例运行。UI 和 debug 入口复用同一构建前置。

运行 CI E2E 前先停止真实后端验收的 Web 实例，让 Playwright 新建 MSW 实例；
不要复用同在 `:5173` 的 real 模式页面。浏览器目录授权、Tauri 窗口/托盘和 Android 安装器
仍需真实环境验收，MSW E2E 不能替代这些检查。

**测试文件位置**：`apps/web/e2e/`

> **界面语言被钉在 zh-CN**：`playwright.config.ts` 设了 `use.locale: "zh-CN"`，
> 因此断言与定位器里出现的中文必须与 `zh-CN.json` 词条**逐字一致**（含排版空格，
> 用 `\s*` 兼容）。用文案定位按钮时正则要**首尾锚定**：`getByRole` 的可访问名是子串匹配，
> `/登录/` 会同时命中「登录」和「扫码登录」，strict mode 直接报双命中。

#### 命令

| 命令                                                      | 说明                               |
| --------------------------------------------------------- | ---------------------------------- |
| `pnpm --filter @yuanchat/web test:e2e`                    | 运行 E2E 测试（headless Chromium） |
| `pnpm --filter @yuanchat/web test:e2e:ui`                 | 交互式 UI 模式运行                 |
| `pnpm --filter @yuanchat/web test:e2e:debug`              | 调试模式（逐个断点）               |
| `pnpm --filter @yuanchat/web exec playwright show-report` | 打开最新测试报告                   |

#### 覆盖范围

| 测试文件                            | 覆盖内容                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------- |
| `e2e/login.spec.ts`                 | 登录成功/失败、表单校验错误、API 错误、Enter 快捷键                             |
| `e2e/register.spec.ts`              | 注册成功/失败、表单校验、邮箱验证码发送/冷却、Enter 快捷键                      |
| `e2e/logout.spec.ts`                | 登出跳转、localStorage 清除、登出后路由守卫                                     |
| `e2e/route-guards.spec.ts`          | 未登录重定向（/ → /login）、已登录重定向（/login → /chat）                      |
| `e2e/navigation.spec.ts`            | 登录/注册页间跳转、表单状态独立                                                 |
| `e2e/authenticated-nav.spec.ts`     | 已登录状态下聊天/通讯录/朋友圈/表情商城/设置可访问、侧边栏导航链接              |
| `e2e/search.spec.ts`                | Ctrl/Meta+K 打开搜索弹窗、输入框自动聚焦、Escape/关闭按钮关闭                   |
| `e2e/favorites.spec.ts`             | 收藏页可访问、四个分类 Tab 按钮可见且可点击                                     |
| `e2e/moments.spec.ts`               | 朋友圈可达且渲染 feed、发布页与互动消息页可进入、导航含朋友圈不含收藏           |
| `e2e/stickers.spec.ts`              | 贴纸两 tab 渲染、官方/收藏列表数量、发贴纸、图片→收藏、删除收藏、缩略图真实出图 |
| `e2e/chat-experience.spec.ts`       | 清空聊天记录（确认后消息流清空）、群公告横幅点开全文、群内昵称编辑并保存        |
| `e2e/conversation-settings.spec.ts` | 右键会话菜单置顶/取消置顶、免打扰开关的状态翻转                                 |

#### 测试文件结构

```
apps/web/e2e/
├── playwright.config.ts          # Playwright 配置（webServer 自动启动 Vite）
├── fixtures/
│   └── auth.fixture.ts           # localStorage 认证状态设置/清除
├── pages/
│   ├── LoginPage.ts              # 登录页 Page Object Model
│   └── RegisterPage.ts           # 注册页 Page Object Model
├── utils/
│   └── msw.ts                    # MSW Service Worker 就绪等待工具
├── login.spec.ts
├── register.spec.ts
├── logout.spec.ts
├── route-guards.spec.ts
├── navigation.spec.ts
├── authenticated-nav.spec.ts     # 已登录导航（聊天/通讯录/收藏/设置）
├── search.spec.ts                # Cmd/Ctrl+K 全局搜索弹窗
└── favorites.spec.ts             # 收藏页可访问 + Tab 过滤
```

---

## 十、CI/CD 与发版

### CI（每次 push / PR 触发）

`.github/workflows/ci.yml`：推送到 dev 或目标为 dev 的 PR 触发，三个 job（`e2e` 依赖 `frontend` 完成后串行，`backend` 独立并行）：

| Job        | 依赖       | 内容                                                                                        |
| ---------- | ---------- | ------------------------------------------------------------------------------------------- |
| `frontend` | —          | i18n 门禁 + `pnpm test` + 前端覆盖率门禁 + `apps/web` 和 `apps/desktop` 分别 `tsc --noEmit` |
| `e2e`      | `frontend` | Playwright headless Chromium，MSW mock 模式（无需后端）；失败时上传 playwright-report 附件  |
| `backend`  | —          | `go vet ./...` + 全量 atomic coverage 测试 / 40% 门禁 + `go test -race ./internal/ws/`      |

### Release（tag `v*` push 触发）

`.github/workflows/release.yml`：并行打包 5 类产物 → 自动上传到 GitHub Release：

| Job                 | Runner         | 产物                                                      |
| ------------------- | -------------- | --------------------------------------------------------- |
| `web`               | ubuntu-latest  | `yuanchat-web-vX.Y.Z.tar.gz`（Vite dist）                 |
| `desktop (linux)`   | ubuntu-22.04   | `.deb` + `.AppImage`                                      |
| `desktop (windows)` | windows-latest | `.msi` + `.exe`                                           |
| `desktop (macos)`   | macos-latest   | `.dmg`（`universal-apple-darwin` = Intel + M 系列）       |
| `android`           | ubuntu-22.04   | `.apk`（`--split-per-abi`：arm64-v8a/armeabi-v7a/x86_64） |

### 发版命令（本地在 main 分支执行）

```bash
git checkout main
pnpm release            # 交互式，选 patch/minor/major
pnpm release:patch      # 0.1.0 → 0.1.1
pnpm release:minor      # 0.1.0 → 0.2.0
pnpm release:major      # 0.1.0 → 1.0.0
pnpm release:dry        # 模拟运行
```

release-it 会：跑 `pnpm test` 前置门禁 → bump version → 同步 `apps/*/package.json` +
`tauri.conf.json` 版本号（`scripts/sync-version.mjs`）→ 生成/更新 `CHANGELOG.md` →
commit + tag `vX.Y.Z` + push → 在 GitHub 创建 draft Release。

**tag push 的瞬间**触发 release workflow，20-30 分钟后所有产物 attach 到 draft，
手动 publish 即完成发布。

### GitHub Secrets（一次性配置）

Android 签名必需：

- `ANDROID_KEYSTORE_BASE64` — release keystore 的 base64
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

macOS / Windows 代码签名（可选，用 `if` 门控——secrets 存在时才签）：

- `APPLE_CERTIFICATE` / `APPLE_CERTIFICATE_PASSWORD` / `APPLE_SIGNING_IDENTITY`
- `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID`（notarize 用）
- `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（桌面更新产物的 minisign 签名；自建 OTA 管理端只登记 `.sig`）

完整流程、keystore 生成命令、签名策略详见 **[docs/RELEASE.md](RELEASE.md)**。

---

## 十一、前端约定（i18n / 旧 WebView 兼容）

### i18n：四语，零硬编码

- **词条**：`packages/design-system/src/i18n/locales/{zh-CN,en-US,ja-JP,ko-KR}.json`，
  扁平点号 key（`auth.loginTitle`），插值占位符是 `%{name}`（i18n 初始化里改过
  `interpolation.prefix/suffix`，不是 i18next 默认的 `{{}}`）
- **组件**：一律 `const { t } = useTranslation()` + `t("key")`。句子中间要给某个词单独上色时用
  `<Trans i18nKey="auth.registerHint" components={{ id: <span className="text-primary" /> }} />`，
  不要用字符串拼接——各语言词序不同，拼出来的句子在日/韩语下是错的
- **纯函数拿不到 `t()`**：`packages/shared/src/utils/validation.ts` 的校验器返回的是
  **i18n key**，由调用方 `t(result.errors[0])` 翻译。往里塞中文提示会绕过整套 i18n
- **切换语言只走 `useThemeStore.setLocale()`**（内部已 `i18n.changeLanguage`），组件里不要再自己调
  `i18n.changeLanguage`；冷启动的语言恢复由 themeStore 的 `onRehydrateStorage` 负责，
  原因见 [`docs/TROUBLESHOOTING.md`](TROUBLESHOOTING.md) 的
  「切换语言后重开应用又变回系统语言」
- **新增文案必须四语同时补齐**，否则 `pnpm check:i18n` 直接失败（见第七章）
- **`<html lang>` 自动跟随**：`packages/design-system/src/i18n/index.ts` 挂了 `languageChanged`
  监听同步 `document.documentElement.lang`（影响断词换行、读屏发音、输入法候选），
  各端入口不需要再自己写

### 旧 WebView（Android 10 自带 Chrome 74）兼容清单

`build.target=es2019` 只解决**语法**降级，下面四类是它管不到的，且**全部静默失效**——
不报错、只是界面不对，桌面浏览器上永远复现不出来：

| 层         | 约定                                                                                                                                                                                                      | 落点                                                |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 运行时内置 | ES2020+ 的**内置方法**要手动补（已补 `Object.hasOwn`，`@noble/curves` 在模块初始化就调它）；只补真正被用到的，且必须是入口第一个 import                                                                   | `packages/shared/src/polyfills.ts`                  |
| flex `gap` | `gap-*` 要 Chrome 84。JS 实测一次能力后在 `<html>` 挂 `no-flex-gap`，Tailwind 插件为该类名额外输出 margin 兜底（含四种 flex-direction）                                                                   | `packages/design-system/src/legacyWebViewCompat.ts` |
| preflight  | Tailwind preflight 用了 `:where()`（Chrome 88）。CSS 规范里选择器列表**一项非法则整条规则作废**，`button` 复位与 `[hidden]` 一起失效 → 全站按钮回落系统灰底。用不带新语法的选择器在 `global.css` 里补一遍 | `packages/design-system/src/global.css`             |
| CSS 简写   | `inset`（Chrome 87）、`place-items` / `place-content` 的单值形式在 74 上作废，一律写长写法；stylelint 的「合并回简写」规则已对这三个开例外                                                                | `stylelint.config.js`                               |

还有一条与语法无关但只在移动端出现：给 `::-webkit-scrollbar` 设过任何样式后，
Android WebView 会把「滚动时才浮现的覆盖式滚动条」换成**常驻实体滚动条**，
因此滚动条定制包在 `@media (hover: hover) and (pointer: fine)` 里，只对桌面生效。

> 验证只能靠真机/模拟器：`Medium_Phone_API_29`（Chrome 74）跑 `tauri android build` 出的
> 生产 APK。dev 模式在 74 上跑不起来（`@vite/client` 自身用 `?.`），详见第三章。

---

## 十二、搜索、下载与 OTA 联调

「设置 → 通用设置」集中主题、语言与文件下载目录。搜索快捷键设置只在非手机布局展示，
`SettingsScreen` 复用 `isMobile` 隐藏手机 Web/Android 的 `ShortcutSection`，桌面/平板
保留；手机入口副文案使用四语 `settings.generalDescMobile`（中文「外观与下载」），桌面
沿用原描述，已保存组合不变。桌面端还显示关窗行为。
原「外观」与独立「文件下载」导航已合并；共享 `DownloadDirectorySection` 用目录名、授权
状态与操作按钮组成紧凑卡片。默认搜索组合为 Ctrl/Cmd+K，自定义组合在本机持久化，
保留浏览器/编辑快捷键，不响应 IME 组合输入或重复按键。

全局与会话内搜索共用 `CommandPalette`：Tauri 桌面的全局面板在主窗口内弹出，只有
会话内搜索使用独立 `search` 窗口；手机 Web / Android 进入 `/search` 路由，Web 大屏
保留居中弹窗。会话内带 `conversation_id`；
复测须覆盖返回来源页、结果定位、已有窗口切换范围、登出/换号后关闭旧窗及拒绝旧导航。
原生窗口权限须包含 `search` label，不能为修搜索另建 WebSocket。

搜索子窗经 `search:ready` / `search:scope` 同步会话范围和 `skinId`，宿主用 `app-screen`
铺满背景。2026-11-06 的 fresh Linux Tauri 已验证暗色首次开窗、已有窗主题切换、全窗
背景及会话范围切换；修改跨窗 effect 后须完整重启再复验。开发 HMR 曾未重新执行已挂载
effect，但这只是此前主题异常的候选原因，历史根因尚未确认。

Linux 会话内搜索从主窗口通过 GTK 激活已有搜索窗，使用本次会话最近的 X11 用户输入时间。
本机新版 Tauri 在 GNOME X11 实测可见但处于后台的原窗获得焦点，保留位置和窗口层级。
Wayland、Windows、macOS 与实际最小化窗口此次未取得相同验收证据。

Web 默认下载目录依赖 **HTTPS 或 localhost 安全上下文 + File System Access API +
IndexedDB + Web Locks**；缺任一能力时不提供选目录入口，继续浏览器默认保存。
用户点击选择/重新授权才调用浏览器授权流程，目录句柄单独持久化，刷新后可恢复。
已授权时直接写盘并以 `close()` 成功作为完成；同名递增避让，失败/取消清理本次产物。
权限失效提示到「设置 → 通用设置 → 文件下载」重新授权；未设置目录时交浏览器保存，
应用无法确认或取消浏览器接管后的最终保存。恢复默认只清目录偏好，不删除已有文件。
授权目录下载完成后可「查看保存位置」：显示目录名和实际文件名，单关闭按钮；不尝试
打开系统文件夹。已保存文件的句柄另存账号本地库并按服务器隔离，刷新后可恢复。
旧 WebView 保持 `build.target=es2019` 与上述能力回落，不注入伪造的文件系统支持。

桌面/Android 由 `apps/desktop/src/fileSink.ts` 注入 plugin-fs 落盘，`main.tsx` 必须先
完成注入再挂载 React，以便设置首屏读取目录能力。桌面通过原生选择器选择目录，取消
保留原设置；偏好存 Tauri app config 下的 `download-directory.json`（Linux 默认
`~/.config/com.yuanchat.desktop/download-directory.json`），保存当前目录和历史授权。
恢复默认只影响后续下载，保留历史授权与已有文件。`open_local_file` 在 canonical 路径
检查后打开所在文件夹，仅允许应用目录、默认下载目录和已授权目录；不接受前端任意
指定授权根。Android 保持应用私有 external Download 目录和 FileProvider 打开文件，
原件随卸载删除，无需广泛存储权限。聊天与「设置 → 通用设置 → 文件下载」可进入
「已下载文件」；默认目录加载失败可重试。「另存为」由 Android 文档选择器授权目标，
保留原件并尊重系统同名避让。自动更新的安装操作仍走单独的 FileProvider 授权。
普通附件 MIME 为 `*/*` 时由 `contentResolver.getType(uri)` 识别，显式 APK MIME 保持
优先。`95f0b95` 已在重启后的 PNG 下载上验证 Google Photos 打开、`image/png` Intent
和 FileProvider 临时读取授权；合法 OTA 安装记录见下方 Android 验收说明。

原生文件读写（含 outbox 副本）每次 IPC 限制为 1 MiB，避免大字节数组在 Android 桥接中
被复制放大；JS 仍持有完整文件缓冲，并非恒定总内存。2026-11-07 的 43,866,277 字节
测试 APK 已完成下载、保存与读回，错误 SHA 被拒绝并删除文件，退出记录无新增 OOM。
附件上传前须在原生持久化可用时保存字节副本及带 MIME 的 IDB 草稿；`payload=null`
草稿不能自动发 WS。重启恢复失败气泡，由用户重试上传，真实 ACK 后清理记录及副本。

完成记录按账号/服务器存入本地库，保留每次实际路径（含同名避让后缀）与 SHA-256。
当前改目录只影响后续保存，不移动旧文件；相关小改进债务统一在 MASTER_PLAN 的
“未做清单总览”分级登记，不进入核心功能清单。
恢复、切换目录和点击完成操作时核验当前目录及字节；切回旧目录可复用有效副本。
原路径改名/丢失或内容改变时可重新下载，仍避让现有文件，不扫描任意重命名。目录读取
或权限错误须提示处理，不能当成文件丢失。下载产物不随登出、恢复默认或 LRU 清理而删除。
Web 客户端安装包列表直接使用 catalog URL 交浏览器下载，不经过聊天文件的目录设置。

桌面托盘资源 `icons/badge-dot-32.png` 必须同时登记在 `tauri.conf.json` 的
`bundle.resources`，Windows 经 `resolveResource` / `Image.fromPath` 加载 overlay。
Windows 登录/主窗/搜索窗按显示器逻辑工作区限幅；Linux/macOS 保留原尺寸。
Linux Dock 数字需要已安装 `yuanchat.desktop`，已有桌面条目时无需重打 `.deb`；
托盘 tooltip 受 libayatana 限制，未读数由菜单显示。Windows/macOS 本批没有真机验收。

OTA 管理页可登记、发布、改灰度与回滚；非法版本号返回 400，重复登记返回 409。
桌面和 Android 检查更新均按「自建服务器最多两次 → 失败后 GitHub 一次」执行，每次
检查限时 10 秒；任一次自建响应明确无更新（204）立即结束，灰度和回滚不会被后备源绕过。
桌面在 updater 的 endpoints 中重复自建 URL，包含 `version={{current_version}}` 与
`bundle_type={{bundle_type}}`，继续发送匿名 cohort 桶头；下载与签名校验仍由 Tauri SDK 完成。
Android 自建请求保留稳定设备标识，GitHub 请求不带设备标识、JWT 或自建请求头。GitHub
只接受官方仓库稳定版本资产，核验 tag、文件名、仓库 URL、大小与 SHA-256。
Android 按 `Build.SUPPORTED_ABIS` 顺序选择分包，自建源用 `abis` 传入能力列表，
GitHub 识别对应官方资产名。分包登记使用 `apk-<ABI>` 槽及真实字节数、SHA-256，
同版本通用 APK 保留在 `android/aarch64`，兼容旧客户端及缺包回退。
GitHub CDN 不提供 CORS，因此 APK 经仅 Android 启用的原生 HTTP 插件下载；插件关闭
Cookie 功能，并逐跳检查官方 asset API 与该仓库 CDN 的 URL 权限。插件固定为兼容现有
Tauri 核心的 2.7.0；下载完成后读回磁盘校验大小和 SHA-256，失败即删文件并拒绝安装。
原生端命令面板的「检查更新」直达关于页并触发检查，Android 复用更新卡和下载器，
sha256 校验通过后才经 FileProvider 调系统安装器。调试 APK 的签名和包内版本必须与
目标测试一致；仅改 OTA 登记版本不能证明应用升级成功。接口详见 [CHAT_API](CHAT_API.md#三点六更新分发ota免鉴权)。

2026-11-06 Android 35 模拟器已验证命令「检查更新」自动触发检查并消费 `checkUpdate=1`，
真实本机测试版本 `0.99.0` 出现；该历史结果只覆盖检查入口。
2026-11-07 已补齐合法 OTA：取消首处未知来源提示后重试，由系统安装器完成 0.6.0 →
测试版 0.6.1 / 6001 升级；重开打包页面显示新版本，再检查为“已是最新版本”，无新增 OOM。
范围仅 Android 35/x86_64 模拟器，更新目录的 `android/aarch64` 测试槽不证明 ARM 实机。
五条测试发布记录已回滚，设备恢复 0.6.0 / 6000 并关闭来源安装权限；APK/生成 icon 与
本轮 MinIO 对象已清理、编译缓存保留。详见本地 `final-acceptance-20261107/native-acceptance.json`。

2026-11-06 指定链路实测、README 核心截图与本地检查已完成，当时 Chromium E2E 119 / 119
通过（3.7 分钟、无重试）；运行环境已关闭、开发端口已清。源码已提交至 `a21c63d`，
这是历史记录，后续 IPC/outbox 修订的真实验证和普通文件打开/OTA 安装进度见
[实施计划](superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度)，不能沿用旧 CI 结果。

## 十三、文档更新规则

1. 任何 `package.json` scripts 的**增删改**，必须同步更新本文档的对应章节
2. 任何 Tauri 配置（`tauri.conf.json`、`capabilities/`）的变更，必须同步更新本文档
3. 环境变量的**新增/修改/删除**，必须同步更新本文档第八章
4. 故障排查 / 踩坑记录 → 追加到 `docs/TROUBLESHOOTING.md`（按平台分类）
5. 本文档和 `docs/TROUBLESHOOTING.md` 必须并行更新，所有 AI 会话必须遵守此规则
6. `.github/workflows/` 的变更须同步更新本文档"CI/CD 与发版"章节，签名策略变化须更新 `docs/RELEASE.md`

### 多实例部署配置

多实例部署需同时设置 `presence.backend=redis` 与 `dispatcher.backend=redis`（后者默认 `inproc`，仅影响实时帧跨实例投递），两功能共用 Redis 实例；限流在 Redis 客户端注入后自动走分布式令牌桶，无需额外配置。
