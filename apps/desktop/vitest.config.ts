import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { resolve } from "path";

// 与 vite.config.ts 的档案解析保持同一真值表：测试进程默认无 TAURI_DEBUG，
// 因此 main.tsx 里的 __TAURI_DEBUG_BUILD__ 在单测中按正式档案（false）替换。
// 直接 import main.tsx 的用例（entryVaultBootstrap/contextMenu）依赖该构建常量；
// __APP_VERSION__ 仍由各用例 vi.stubGlobal 提供，不在此定义。
const TRUTHY = new Set(["1", "true", "yes", "on"]);
const tauriDebug =
  TRUTHY.has((process.env.TAURI_DEBUG ?? "").trim().toLowerCase()) ||
  TRUTHY.has((process.env.TAURI_ENV_DEBUG ?? "").trim().toLowerCase());

export default defineConfig({
  plugins: [react()],
  define: {
    __TAURI_DEBUG_BUILD__: JSON.stringify(tauriDebug),
  },
  test: {
    environment: "jsdom",
    globals: true,
  },
  resolve: {
    alias: {
      "@yuanchat/design-system": resolve(__dirname, "../../packages/design-system/src"),
      "@yuanchat/shared": resolve(__dirname, "../../packages/shared/src"),
      "@yuanchat/ui": resolve(__dirname, "../../packages/ui/src"),
    },
  },
});
