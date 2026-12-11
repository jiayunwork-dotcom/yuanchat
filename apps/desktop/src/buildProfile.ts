/**
 * 桌面端构建档案 → 运行期 Sentry 上报地址门禁
 *
 * @description
 * 三种构建档案对运行期错误上报的约定（与 vite.config.ts、
 * scripts/sourcemap-release.mjs 的档案语义一致）：
 * - 正式构建 `pnpm run build`（MODE=production 且非 TAURI_DEBUG）：
 *   接入构建期注入的 `VITE_SENTRY_DSN`；留空时 initSentry 静默跳过，
 *   首页照常打开、接收端收不到事件。
 * - 本地调试 `TAURI_DEBUG=true pnpm run build`：即使进程里残留正式的
 *   `VITE_SENTRY_DSN`，也返回空 DSN，不初始化 Sentry、不发错误事件。
 * - 测试环境构建 `pnpm run build:test`（vite --mode test，MODE=test）：
 *   同样强制关闭，避免测试包把错误发进正式 Sentry 项目。
 *
 * 该函数是纯函数，回归用例直接锁定四种组合，防止门禁被改回
 * “只要有 DSN 就初始化”。
 */

/** 运行期 Sentry 门禁输入 */
export interface RuntimeSentryDsnInput {
  /** Vite 注入的 import.meta.env.MODE（正式构建为 "production"，build:test 为 "test"） */
  mode: string;
  /** vite.config.ts 注入的 __TAURI_DEBUG_BUILD__ */
  tauriDebug: boolean;
  /** 构建期可见的 VITE_SENTRY_DSN（可能来自 .env 或进程环境） */
  dsn?: string;
}

/**
 * 计算本次构建真正传给 initSentry 的 DSN。
 * @param input 构建档案与 DSN
 * @returns 应使用的 DSN；本地/测试档案或未配置时为空串
 */
export function resolveRuntimeSentryDsn({ mode, tauriDebug, dsn }: RuntimeSentryDsnInput): string {
  if (tauriDebug) return "";
  if (mode !== "production") return "";
  return dsn ?? "";
}
