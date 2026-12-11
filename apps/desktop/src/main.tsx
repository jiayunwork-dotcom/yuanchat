/**
 * 桌面端入口 — 初始化 i18n、M3 主题、Sentry、MSW Mock（仅 dev），挂载 React 应用
 *
 * 与 Web 端的区别：
 * - 监听 auth-success 事件（来自注册窗口），自动跳转到聊天页
 */
// 旧 WebView 补丁必须排在所有 import 之前：依赖会在模块初始化阶段就调用
// ES2022 API（如 @noble/curves 用 Object.hasOwn），补晚了整屏空白
import "@yuanchat/shared/polyfills";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "@yuanchat/design-system/i18n";
import "@yuanchat/design-system/global.css";
import { useThemeStore, initSentry, restoreSafeAreaTop } from "@yuanchat/shared";
import { platform } from "@tauri-apps/plugin-os";
import App from "./App";
import { resolveRuntimeSentryDsn } from "./buildProfile";
import { installVaultLifecycle } from "@yuanchat/shared/store/localStoreLifecycle";
import { setLegacyNativeFiles } from "@yuanchat/shared/vault/legacySources";

// 初始化 M3 主题（在 React 渲染前，避免首屏闪烁）
useThemeStore.getState().applyTheme();

// 安卓顶部安全区：整页跳转会把原生下发的 --safe-area-top 一起带走，
// 这里在首帧前补回来，否则浮层会压住系统状态栏
restoreSafeAreaTop();

// Sentry 错误监控初始化（无 DSN 时静默跳过，适用于开发/未配置环境）。
// 只有正式构建（MODE=production 且非 TAURI_DEBUG）才接入 VITE_SENTRY_DSN；
// TAURI_DEBUG=true 与 build:test 即使继承了正式 DSN 也不上报（见 buildProfile.ts）。
initSentry({
  dsn: resolveRuntimeSentryDsn({
    mode: import.meta.env.MODE,
    tauriDebug: __TAURI_DEBUG_BUILD__,
    dsn: import.meta.env.VITE_SENTRY_DSN,
  }),
  release: __APP_VERSION__,
  environment: import.meta.env.MODE,
});

// 监听来自注册窗口的登录成功事件
// 桌面端注册在独立窗口中完成，完成后 emit "auth-success" 事件
if ("__TAURI_INTERNALS__" in window) {
  const os = platform();
  if (os !== "android" && os !== "ios") {
    // 在冒泡末端仅取消 WebView 默认菜单，保留消息菜单传播和键盘编辑行为。
    document.addEventListener("contextmenu", (event) => event.preventDefault());
  }
  import("@tauri-apps/api/event").then(({ listen }) => {
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      if (getCurrentWindow().label !== "main") return;
      void listen("auth-success", () => {
        // 注册成功只交主窗切换，不能把搜索/通话子窗变成持久化聊天窗口。
        window.location.href = "/chat";
      });
    });
  });
}

async function bootstrap() {
  // 设置页首屏与下载记录恢复都要读取落盘能力，必须在挂载 React 前完成注入。
  if ("__TAURI_INTERNALS__" in window) {
    const { installSessionRetirement } = await import("./auth/sessionRetirement");
    installSessionRetirement();
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    if (getCurrentWindow().label === "main") {
      // 子窗只处理各自的只读搜索/通话，主密钥和原生文件能力仅主窗安装。
      const { installNativeVault } = await import("./vault/provider");
      const { nativeLegacyFiles } = await import("./vault/files");
      installNativeVault();
      setLegacyNativeFiles(nativeLegacyFiles);
      if (platform() !== "android" && platform() !== "ios") {
        const { installVaultWindowAccess } = await import("./vault/windowAccess");
        installVaultWindowAccess();
      }
    }
    const { installFileSink } = await import("./fileSink");
    installFileSink();
  }
  installVaultLifecycle();
  // 开发阶段且 VITE_ENABLE_MOCK=true 时启动 MSW Mock Service Worker
  // 联调真实后端：VITE_ENABLE_MOCK=false pnpm --filter @yuanchat/desktop dev
  // 动态 import 确保 MSW 在 production build 中被 tree-shake
  if (import.meta.env.DEV && import.meta.env.VITE_ENABLE_MOCK === "true") {
    const { startMockWorker } = await import("@yuanchat/shared/mocks/browser");
    await startMockWorker();
  }

  // Linux 的 WebKitGTK 没有 RTCPeerConnection，媒体面走进程内 GStreamer。
  // 必须在渲染之前装好：通话入口用 canUseWebRTC() 判的就是 window.RTCPeerConnection，
  // 装晚了按钮已经被收起来了。其余平台自带 WebRTC，这里会直接返回 false
  const { installNativeRtc, nativeVideoUrl } = await import("./nativeRtc");
  const installed = await installNativeRtc();
  if (installed) {
    // 远端画面不在 MediaStream 里而在本地 MJPEG 服务上，CallView 需要一个
    // 「流 → 地址」的查询入口才知道 <img> 该指向哪。装在这里而不是通话窗口页：
    // 取帧器必须在首次渲染前就位，渲染期间它是同步调用的
    const { setNativeVideoResolver } = await import("@yuanchat/ui");
    setNativeVideoResolver(nativeVideoUrl);
  }
  // WebKitGTK 没有可外接的开发者工具；通话不通时，第一件要确认的就是垫片到底
  // 装上没有。仅 dev 打印，发布版不输出
  if (import.meta.env.DEV) {
    console.log(
      "[nativeRtc] installed=" +
        installed +
        " RTCPeerConnection=" +
        typeof window.RTCPeerConnection,
    );
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  );
}

bootstrap();
