/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL: string;
  readonly VITE_WS_URL: string;
  readonly TAURI_DEV_HOST?: string;
  readonly TAURI_PLATFORM?: string;
  readonly TAURI_DEBUG?: boolean;
  readonly VITE_SENTRY_DSN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __APP_VERSION__: string;
/** 构建期注入：TAURI_DEBUG/TAURI_ENV_DEBUG 为真值时为 true（本地调试档案） */
declare const __TAURI_DEBUG_BUILD__: boolean;
