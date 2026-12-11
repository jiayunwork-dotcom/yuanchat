import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";
import { readFileSync } from "node:fs";

const version = JSON.parse(readFileSync("./package.json", "utf-8")).version as string;

/**
 * 解析布尔型环境变量。环境变量永远是字符串：只有显式真值
 * （1/true/yes/on，大小写与首尾空白不敏感）才算开启；undefined 与
 * `"false"` 必须等价。旧写法 `process.env.TAURI_DEBUG ? false : "esbuild"`
 * 中字符串 `"false"` 为真值，导致 `TAURI_DEBUG=false` 反而关闭压缩、
 * 打开 sourcemap，正式版待打包文件发生字节漂移。
 *
 * 与 scripts/sourcemap-release.mjs 的 isTruthyEnv / resolveBuildProfile
 * 保持同一真值表；构建档案语义由这两处共同执行。
 */
function isTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

// 手工验收与任务约定使用旧名 TAURI_DEBUG；Tauri CLI 2.x 给
// beforeBuildCommand 注入的是 TAURI_ENV_DEBUG，两者任一为真即本地调试档案。
const tauriDebug = isTruthyEnv(process.env.TAURI_DEBUG) || isTruthyEnv(process.env.TAURI_ENV_DEBUG);

// 注意：Sentry source map 上传不在本配置里用 @sentry/vite-plugin 完成。
// 旧插件把 sourcemap 开关绑在 SENTRY_AUTH_TOKEN 上：有 token 的构建才产
// .map，且插件上传后映射与 sourceMappingURL 仍留在 dist（Tauri frontendDist
// 会原样打包，map 的 sourcesContent 还带着未单独发布的工作区包源码）。
// 现在所有桌面构建一律产 sourcemap，由 package.json 的 build 脚本在
// vite build 结束后执行 scripts/sourcemap-release.mjs：
//   正式档案（pnpm run build，含 TAURI_DEBUG=false）→ 暂存全部映射 →
//   按配置上传（本地 multipart 接收替身或 @sentry/cli）→ 从 dist 删除 .map
//   并剥除 sourceMappingURL → 无残留断言。上传配置不参与本配置，因此
//   “配/不配上传”两次正式构建的 dist 路径与字节完全相同。
//   本地档案（TAURI_DEBUG=true 或 build:test --mode test）→ 映射保留在 dist，
//   供 pnpm preview + DevTools 按本地映射回溯源码，且绝不上传。
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // 始终监听所有接口（0.0.0.0），桌面端和移动端均可达。
    // TAURI_DEV_HOST 仅用于告诉 Tauri WebView 加载哪个 URL，
    // 不应用于 Vite 自身的 host（模拟器中 10.0.2.2 在宿主机上不存在）
    host: "0.0.0.0",
    // HMR WebSocket 复用页面所在的 localhost:1420 隧道：
    // tauri android dev 通过 `adb reverse tcp:1420` 把设备 localhost:1420 转发到宿主机，
    // HMR 走同一端口即可被设备访问；桌面端 WebView 直接走 localhost 同样生效。
    // ⚠️ host 不能用 "0.0.0.0"——那是服务端绑定地址，浏览器无法把它作为连接目标，
    // 会导致 ws://0.0.0.0:1421 ERR_CONNECTION_REFUSED、热重载失效（页面能开但改代码不刷新）。
    hmr: {
      protocol: "ws",
      host: "localhost",
      port: 1420,
    },
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  // 只把 VITE_ 前缀注入 import.meta.env。历史上这里还带 "TAURI_"，于是
  // `TAURI_DEBUG=false`（字符串）即使被下面的真值解析正确判为正式档案，
  // 仍会作为 TAURI_DEBUG:"false" 进入产物里的 import.meta.env 对象，
  // 改变入口字节与全部 chunk 哈希（“未设置 vs 改为 false 产物不一致”）。
  // 档案开关一律在本配置里直接读 process.env.TAURI_DEBUG(_ENV)，
  // 不需要经 import.meta.env 暴露；src 也没有读取 import.meta.env.TAURI_*。
  envPrefix: ["VITE_"],
  define: {
    __APP_VERSION__: JSON.stringify(version),
    // 供 main.tsx 决定运行期 Sentry DSN 是否接入：调试档案强制关闭，
    // 即使进程里残留正式版 VITE_SENTRY_DSN 也不发错误事件。
    __TAURI_DEBUG_BUILD__: JSON.stringify(tauriDebug),
  },
  build: {
    // 目标设为 es2019：转译可选链 ?. 和空值合并 ?? 等 ES2020 语法。
    // 原因：Android System WebView 在旧机型/模拟器上可能停留在 Chrome 74
    //（API 29 自带），不支持 ES2020。若保留 chrome105/es2020，esbuild 不转译
    // ?./??，旧 WebView 解析期直接 SyntaxError → React 不挂载 → 白屏且无报错。
    // es2019 在所有现代桌面 WebView（WebView2 / WebKitGTK）上同样兼容。
    target: "es2019",
    // CSS 另设浏览器目标：es2019 是 JS 年份，esbuild 据此无法判断 CSS 特性支持度，
    // 会当作「什么都支持」——不仅不降级新语法，还会把 top/right/bottom/left
    // 主动合并成 Chrome 87 才有的 inset 简写，手写长写法也会被合回去。
    // 指名 chrome74（Android 10 自带 WebView 版本）后，esbuild 才会反过来
    // 拆简写、降级 :where()/:is() 等选择器。
    cssTarget: "chrome74",
    // 仅真正的调试档案（TAURI_DEBUG/TAURI_ENV_DEBUG 真值）关闭压缩；
    // TAURI_DEBUG=false 与未设置等价，保持正式压缩。
    minify: tauriDebug ? false : "esbuild",
    // 始终生成映射：正式构建由 sourcemap-release.mjs 上传后净化 dist；
    // 本地档案保留映射供 preview 排错。mode 仅用于运行期环境门禁
    //（build:test 的 MODE=test 不初始化正式 Sentry）。
    sourcemap: true,
  },
});
