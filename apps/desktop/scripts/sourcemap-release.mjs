/**
 * 元聊桌面版（Tauri）— 发布产物 source map 诊断流水线（构建后最后一步）
 *
 * @description
 * 背景（任务修复，与 apps/web/scripts/sourcemap-release.mjs 同构）：
 * - 旧 vite.config.ts 用 @sentry/vite-plugin：只要进程里有 SENTRY_AUTH_TOKEN，
 *   `build.sourcemap` 就打开，于是 `apps/desktop/dist` 里留下全部 `.js.map`，
 *   每个 JS/CSS 末尾还带 `//# sourceMappingURL=...`。Tauri 的
 *   `frontendDist = ../dist` 会把这些映射原样打进安装包；映射的
 *   `sourcesContent` 里包含 `@yuanchat/shared`、`@yuanchat/ui`、
 *   `@yuanchat/design-system` 等**不单独发布的工作区包源码**。
 * - 上传开关还反过来改变 vite 配置（有无 SENTRY_AUTH_TOKEN 决定是否产 map），
 *   导致「不配上传」与「配齐上传」两次构建的待打包文件无法做到路径/字节一致。
 *
 * 本模块由 `apps/desktop/package.json` 的 `build` 脚本在 `vite build` 完成后
 * 调用，严格保证顺序（release 档案）：
 *   1. 收集 dist 内全部映射（首页入口 index-*.js 与通话窗口分包
 *      CallWindowPage-*.js 的映射缺一即硬失败）；
 *   2. 暂存自包含诊断包并上传（Sentry CLI 协议 / 本地接收替身的简单 multipart）；
 *   3. 从 dist 删除全部 `.map` 并剥除 JS/CSS 末尾的 sourceMappingURL 引用，
 *      再做一次干净性断言。
 *
 * 因此无论是否配置上传，`pnpm run build` 产出的 `dist` 路径与字节完全相同
 * （上传配置只影响暂存目录与网络，不影响 dist），Tauri 打包程序拿到的文件里
 * 没有独立映射，脚本/样式也不带映射数据或地址。
 *
 * 本地档案（`TAURI_DEBUG=true pnpm run build` 或 `pnpm run build:test`，
 * 脚本以 `--profile local` 调用）：**不暂存、不上传、不净化**，映射原样留在
 * dist，供 `pnpm run preview` + 浏览器 DevTools 用本地映射回溯应用代码；
 * 即使进程里残留正式版 SENTRY_AUTH_TOKEN / 接收端 / VITE_SENTRY_DSN 也不会
 * 发出任何构建映射（运行期 DSN 的门禁在 src/buildProfile.ts + main.tsx）。
 *
 * Tauri 资源地址识别（DiagnosticMapIndex / normalizeTauriAssetUrl）：
 * 正式包在不同平台的 WebView 里有两种资源 Origin —— Linux/macOS/iOS 是
 * `tauri://localhost/`，Windows WebView2 与 Android 是
 * `http://tauri.localhost/`（另有 https 变体）。错误堆栈里的
 * `tauri://localhost/assets/index-*.js:行:列` 与
 * `http://tauri.localhost/assets/CallWindowPage-*.js:行:列`
 * 都必须能借本次上传的映射查回仓内文件（apps/desktop/src 与
 * packages 下各工作区包的 src 目录）与准确行列。
 *
 * 环境变量（全部可选；留空 Sentry 设置时 release 流水线只做清理、不上传）：
 * - `SENTRY_AUTH_TOKEN`     非空即启用 Sentry CLI 上传（真实 Sentry 或 SENTRY_URL 兼容端）
 * - `SENTRY_ORG`            Sentry 组织 slug
 * - `SENTRY_PROJECT_DESKTOP` Desktop 项目 slug（回退 `SENTRY_PROJECT`）
 * - `SENTRY_URL`            自定义 Sentry 基址（本地替身 / 自建实例）
 * - `SENTRY_RELEASE`        覆盖 release 名（默认 apps/desktop/package.json version）
 * - `YUANCHAT_SOURCEMAP_RECEIVER_URL`
 *                            配置后额外用无依赖 multipart 协议把诊断包 POST 到本地接收替身
 * - `YUANCHAT_BUILD_ID`      本次诊断批次标识（同版本多次构建各自隔离）
 * - `SOURCEMAP_STAGE_DIR`   诊断暂存目录（默认 apps/desktop/node_modules/.cache 下）
 * - `TAURI_DEBUG` / `TAURI_ENV_DEBUG`
 *                            真值（1/true/yes/on）切换 local 档案；`"false"` 不算
 */
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  copyFileSync,
  existsSync,
  statSync,
} from "node:fs";
import { join, resolve, dirname, relative, isAbsolute, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomBytes } from "node:crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
/** apps/desktop 包根目录（scripts/ 的上一级） */
export const DESKTOP_APP_DIR = resolve(__dirname, "..");
/**  monorepo 根目录（apps/desktop 的上两级），用于把映射 sources 对回仓内文件 */
export const REPO_ROOT = resolve(DESKTOP_APP_DIR, "../..");

/** 会被剥除映射引用的文本资源扩展名 */
export const MAPPED_TEXT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".css"]);
/** 诊断收集时需要暂存/上传的资源扩展名 */
export const DIAGNOSTIC_EXTENSIONS = new Set([".map", ".js", ".mjs", ".cjs", ".css"]);

/** TAauri WebView 两种（含 https 变体）资源 Origin 的主机名判定 */
const TAURI_LOCALHOST_HOST = "tauri.localhost";

/**
 * 把 Tauri / HTTP 资源地址归一为 dist 内 POSIX 相对资产路径。
 *
 * 识别：
 * - `tauri://localhost/assets/index-abc.js`（Linux/macOS/iOS WebView）
 * - `http://tauri.localhost/assets/CallWindowPage-x.js`（Windows WebView2）
 * - `https://tauri.localhost/...`（Android 等 https 变体）
 * - `http://localhost:1420/assets/...`、`/assets/...`（preview/浏览器排错）
 *
 * query/hash 与堆栈串尾的 `:行:列` 会被剥除；无法识别（如 `data:`、
 * `blob:`、非法 URL）返回 null。
 * @param {string} input 堆栈帧里的资源 URL 或路径
 * @returns {{ origin:string, assetRel:string, tauri:boolean }|null}
 */
export function normalizeAssetResourceUrl(input) {
  if (typeof input !== "string") return null;
  const raw = input.trim();
  if (!raw || /^(data|blob|javascript):/i.test(raw)) return null;

  // 根相对路径（如 vite preview 下的 /assets/index.js）
  if (raw.startsWith("/")) {
    return {
      origin: "",
      assetRel: normalize(raw.replace(/^\/+/, "")).split("\\").join("/"),
      tauri: false,
    };
  }

  /** @type {URL} */
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const isTauri =
    url.protocol.toLowerCase() === "tauri:" || url.hostname.toLowerCase() === TAURI_LOCALHOST_HOST;
  let origin;
  if (url.protocol.toLowerCase() === "tauri:") {
    origin = "tauri://localhost";
  } else {
    origin = `${url.protocol}//${url.host}`;
  }
  // 堆栈字符串可能把行列直接拼在资源地址尾部（x.js:12:34），剥掉。
  let pathPart = url.pathname.replace(/^\/+/, "");
  pathPart = pathPart.replace(/\.(js|mjs|cjs|css):\d+:\d+$/i, ".$1");
  if (!pathPart) return null;
  let assetRel;
  try {
    assetRel = normalize(decodeURIComponent(pathPart)).split("\\").join("/");
  } catch {
    assetRel = normalize(pathPart).split("\\").join("/");
  }
  if (!assetRel) return null;
  return { origin, assetRel, tauri: isTauri };
}

/**
 * 匹配一行“仅包含 sourceMappingURL 引用”的注释（JS 行注释或 CSS 块注释）。
 * 捕获组 1 为映射地址（可能是相对路径或 data: URL）。
 */
const MAPPING_LINE_RE = /^\s*(?:\/\/|\/\*)\s*[#@]?\s*sourceMappingURL=([^\s*]+?)(?:\s*\*\/)?\s*$/i;
/** 任意位置的 sourceMappingURL 声明（用于干净性扫描） */
const MAPPING_DECL_RE = /[#@]\s*sourceMappingURL=/i;
/** 内联 data: 映射（理论上本项目不产生，防御性检测） */
const MAPPING_DATA_RE = /sourceMappingURL=data:/i;

/** 布尔型环境变量的真值集合；字符串 "false"/"" /undefined 均为假 */
const TRUTHY_ENV_VALUES = new Set(["1", "true", "yes", "on"]);

/**
 * 解析布尔型环境变量。
 *
 * 环境变量永远是字符串：旧代码 `!!process.env.TAURI_DEBUG` 会把
 * `TAURI_DEBUG=false`（非空字符串）误判为真，导致正式构建关压缩、出映射、
 * dist 字节漂移。只有显式真值（大小写/首尾空白不敏感）才算开启。
 * @param {string|undefined|null} value 环境变量原始值
 * @returns {boolean}
 */
export function isTruthyEnv(value) {
  if (value === undefined || value === null) return false;
  return TRUTHY_ENV_VALUES.has(value.trim().toLowerCase());
}

/**
 * 递归列出目录下所有文件的相对路径（POSIX 风格，便于跨平台与清单比对）。
 * @param {string} dir 根目录
 * @returns {string[]} 相对路径列表（按字典序）
 */
export function listFilesRecursive(dir) {
  /** @type {string[]} */
  const out = [];
  /**
   * @param {string} current
   * @param {string} relBase
   */
  const walk = (current, relBase) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        out.push(rel.split("\\").join("/"));
      }
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out.sort();
}

/**
 * 找出内容中全部 sourceMappingURL 声明。
 * @param {string} content 文件文本
 * @returns {Array<{index:number, url:string, data:boolean}>}
 */
export function findMappingReferences(content) {
  /** @type {Array<{index:number, url:string, data:boolean}>} */
  const refs = [];
  const lines = content.split("\n");
  let offset = 0;
  for (const line of lines) {
    const m = line.match(MAPPING_LINE_RE);
    if (m) {
      refs.push({ index: offset, url: m[1], data: m[1].startsWith("data:") });
    } else if (MAPPING_DECL_RE.test(line)) {
      // 注释与代码同行等非标准形态：记录声明位置，交给调用方决定。
      const idx = line.search(MAPPING_DECL_RE);
      refs.push({
        index: offset + idx,
        url: line.slice(idx).trim(),
        data: MAPPING_DATA_RE.test(line),
      });
    }
    offset += line.length + 1;
  }
  return refs;
}

/**
 * 剥除生成文本末尾/独占行的 sourceMappingURL 注释，保留其余字节与行列。
 *
 * 映射注释始终位于产物最后一行（esbuild/vite 均如此），删除它不会移动任何
 * 代码行列，因此已上传的 source map 与剥注释后的发布文件仍然逐行逐列对齐。
 *
 * @param {string} content 原始 JS/CSS 文本
 * @returns {{ code:string, removed:Array<{url:string}> }} 清理后文本与被剥引用
 */
export function stripMappingReferences(content) {
  const removed = [];
  const lines = content.split("\n");
  const kept = lines.filter((line) => {
    const m = line.match(MAPPING_LINE_RE);
    if (m) {
      removed.push({ url: m[1] });
      return false;
    }
    return true;
  });
  let code = kept.join("\n").replace(/\s+$/, "");
  if (code.length > 0) code += "\n";
  return { code, removed };
}

/**
 * 扫描 dist，返回映射文件与待剥引用的文本资产计划。
 * @param {string} distDir
 * @returns {{ mapFiles:string[], mappedTextFiles:Array<{relPath:string, refs:Array<{url:string}>}> }}
 */
export function planCleanup(distDir) {
  const all = listFilesRecursive(distDir);
  const mapFiles = all.filter((rel) => rel.endsWith(".map"));
  /** @type {Array<{relPath:string, refs:Array<{url:string}>}>} */
  const mappedTextFiles = [];
  for (const rel of all) {
    const ext = rel.slice(rel.lastIndexOf("."));
    if (!MAPPED_TEXT_EXTENSIONS.has(ext)) continue;
    const content = readFileSync(join(distDir, rel), "utf8");
    const refs = findMappingReferences(content);
    if (refs.length > 0) mappedTextFiles.push({ relPath: rel, refs });
  }
  return { mapFiles, mappedTextFiles };
}

/**
 * 执行发布前硬化：删除全部 `.map`，剥除 JS/CSS 中的映射地址注释。
 * @param {string} distDir
 * @returns {{ deletedMaps:string[], stripped:Array<{relPath:string, removed:Array<{url:string}>}> }}
 */
export function applyReleaseCleanup(distDir) {
  const plan = planCleanup(distDir);
  /** @type {string[]} */
  const deletedMaps = [];
  for (const rel of plan.mapFiles) {
    rmSync(join(distDir, rel), { force: true });
    deletedMaps.push(rel);
  }
  /** @type {Array<{relPath:string, removed:Array<{url:string}>}>} */
  const stripped = [];
  for (const item of plan.mappedTextFiles) {
    const full = join(distDir, item.relPath);
    const original = readFileSync(full, "utf8");
    const { code, removed } = stripMappingReferences(original);
    if (removed.length > 0) {
      writeFileSync(full, code, "utf8");
      stripped.push({ relPath: item.relPath, removed });
    }
  }
  return { deletedMaps, stripped };
}

/**
 * 断言 dist 中不存在任何单独映射文件或映射地址/数据（打包前最后防线）。
 * @param {string} distDir
 * @throws {Error} 发现残留映射时抛出
 */
export function assertDistIsMapFree(distDir) {
  const all = listFilesRecursive(distDir);
  const leftoverMaps = all.filter((rel) => rel.endsWith(".map"));
  /** @type {string[]} */
  const problems = [];
  if (leftoverMaps.length > 0) problems.push(`仍存在映射文件: ${leftoverMaps.join(", ")}`);
  for (const rel of all) {
    const ext = rel.slice(rel.lastIndexOf("."));
    if (!MAPPED_TEXT_EXTENSIONS.has(ext)) continue;
    const content = readFileSync(join(distDir, rel), "utf8");
    if (MAPPING_DECL_RE.test(content)) {
      problems.push(`${rel} 仍含 sourceMappingURL 声明`);
    }
    if (MAPPING_DATA_RE.test(content)) {
      problems.push(`${rel} 仍含内联 sourceMappingURL=data`);
    }
  }
  if (problems.length > 0)
    throw new Error(`发布产物映射泄漏检查失败：\n - ${problems.join("\n - ")}`);
}

/**
 * 从 dist/index.html 解析首页入口脚本与其映射，并找出通话窗口分包映射。
 *
 * 首页入口与 `/call` 通话窗口分包是任务点名的两条诊断链路；哈希文件名随
 * 构建变化，因此按 index.html 的 script src 与 `CallWindowPage-*.js.map`
 * 模式定位，绝不硬编码哈希。
 *
 * @param {string} distDir
 * @returns {{ entryAsset:string|null, entryMap:string|null, callWindowMaps:string[] }}
 */
export function findRequiredChunkMaps(distDir) {
  const htmlPath = join(distDir, "index.html");
  /** @type {string|null} */
  let entryAsset = null;
  if (existsSync(htmlPath)) {
    const html = readFileSync(htmlPath, "utf8");
    const m = html.match(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/i);
    if (m) {
      entryAsset = m[1]
        .split("?")[0]
        .split("#")[0]
        .replace(/^https?:\/\/[^/]+/i, "")
        .replace(/^\/+/, "");
    }
  }
  const entryMap = entryAsset ? `${entryAsset}.map` : null;
  const callWindowMaps = listFilesRecursive(distDir).filter((rel) =>
    /^assets\/CallWindowPage-[^/]+\.js\.map$/i.test(rel),
  );
  return { entryAsset, entryMap, callWindowMaps };
}

/**
 * 只认 Tauri 两种（含 https）Origin 的资源地址；非 Tauri 地址返回 null。
 * 任务验收要求两种 Tauri 地址都能解析，本函数是该约定的显式入口。
 * @param {string} input
 * @returns {{ origin:string, assetRel:string }|null}
 */
export function normalizeTauriAssetUrl(input) {
  const normalized = normalizeAssetResourceUrl(input);
  return normalized && normalized.tauri
    ? { origin: normalized.origin, assetRel: normalized.assetRel }
    : null;
}

// ---------------------------------------------------------------------------
// 零依赖 Source Map v3 解码与行列定位（供接收端/回归把堆栈帧对回仓内源码）
// ---------------------------------------------------------------------------

const VLQ_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VLQ_B64_INDEX = new Map([...VLQ_B64].map((ch, i) => [ch, i]));

/**
 * 解码一个 VLQ 段为整数数组（每字段一个 delta）。
 * @param {string} segment
 * @returns {number[]}
 */
export function decodeVlqSegment(segment) {
  /** @type {number[]} */
  const values = [];
  let shift = 0;
  let value = 0;
  for (const ch of segment) {
    const digit = VLQ_B64_INDEX.get(ch);
    if (digit === undefined) throw new Error(`非法 VLQ 字符: ${ch}`);
    const continuation = digit & 32;
    value += (digit & 31) << shift;
    if (continuation) {
      shift += 5;
    } else {
      const sign = value & 1;
      const magnitude = value >> 1;
      values.push(sign ? -magnitude : magnitude);
      value = 0;
      shift = 0;
    }
  }
  return values;
}

/**
 * 解码 source map 的 mappings 字符串为按生成行组织的段列表。
 * 每段形如 `{ generatedColumn, sourceIndex?, originalLine?, originalColumn?, nameIndex? }`，
 * 其中原始位置字段已是累计绝对值。
 * @param {string} mappings
 * @returns {Array<Array<{generatedColumn:number, sourceIndex?:number, originalLine?:number, originalColumn?:number, nameIndex?:number}>>}
 */
export function decodeSourceMapMappings(mappings) {
  /** @type {Array<Array<any>>} */
  const lines = [];
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;
  mappings.split(";").forEach((lineText) => {
    /** @type {Array<any>} */
    const segments = [];
    let generatedColumn = 0;
    if (lineText) {
      for (const segmentText of lineText.split(",")) {
        if (!segmentText) continue;
        const fields = decodeVlqSegment(segmentText);
        let p = 0;
        generatedColumn += fields[p++];
        /** @type {any} */
        const segment = { generatedColumn };
        if (fields.length >= 4) {
          sourceIndex += fields[p++];
          originalLine += fields[p++];
          originalColumn += fields[p++];
          segment.sourceIndex = sourceIndex;
          segment.originalLine = originalLine;
          segment.originalColumn = originalColumn;
          if (fields.length >= 5) {
            nameIndex += fields[p++];
            segment.nameIndex = nameIndex;
          }
        }
        segments.push(segment);
      }
    }
    lines.push(segments);
  });
  return lines;
}

/**
 * 在已解码映射中按生成行列（行 1-based、列 0-based，与 Error.stack/
 * SourceMapConsumer 约定一致）找最近的前置段，返回原始位置。
 * @param {{mappings:string, sources?:string[], names?:string[]}} map
 * @param {number} generatedLine 1-based
 * @param {number} generatedColumn 0-based
 * @returns {{sourceIndex:number, source:string|null, line:number, column:number, name:string|null}|null}
 */
export function resolveOriginalPosition(map, generatedLine, generatedColumn) {
  const decoded = decodeSourceMapMappings(map.mappings || "");
  const lineSegments = decoded[generatedLine - 1];
  if (!lineSegments || lineSegments.length === 0) return null;
  /** @type {any} */
  let best = null;
  for (const seg of lineSegments) {
    if (seg.generatedColumn <= generatedColumn) best = seg;
    else break;
  }
  if (!best || best.originalLine === undefined) return null;
  return {
    sourceIndex: best.sourceIndex ?? 0,
    source: map.sources?.[best.sourceIndex ?? 0] ?? null,
    line: best.originalLine + 1, // map 内 0-based → 仓内文件行号 1-based
    column: best.originalColumn ?? 0,
    name: best.nameIndex !== undefined ? (map.names?.[best.nameIndex] ?? null) : null,
  };
}

/**
 * 把 map 里的 source 路径（相对 map 所在的 dist/assets 目录，或绝对路径）
 * 对回 monorepo 仓内文件。
 *
 * 例：map 位于 `dist/assets/index-x.js.map`，source
 * `../../src/main.tsx` → `apps/desktop/src/main.tsx`；
 * `../../../../packages/shared/src/observability/sentry.ts`
 * → `packages/shared/src/observability/sentry.ts`。
 *
 * @param {object} args
 * @param {string} args.assetRel 资产相对 dist 的 POSIX 路径，如 `assets/index-x.js`
 * @param {string} args.source map.sources 条目
 * @param {string} [args.sourceRoot] map.sourceRoot
 * @param {string} [args.appDir] 桌面包根
 * @param {string} [args.repoRoot] monorepo 根
 * @returns {{ absPath:string, repoPath:string|null, exists:boolean, lineText?:string }}
 */
export function resolveSourceRepoFile({
  assetRel,
  source,
  sourceRoot = "",
  appDir = DESKTOP_APP_DIR,
  repoRoot = REPO_ROOT,
}) {
  /** @type {string} */
  let absPath;
  if (isAbsolute(source)) {
    absPath = normalize(source);
  } else {
    const assetDir = dirname(assetRel || "");
    absPath = resolve(appDir, "dist", assetDir, sourceRoot || "", source);
  }
  const relToRepo = relative(repoRoot, absPath).split("\\").join("/");
  const repoPath =
    relToRepo && !relToRepo.startsWith("../") && !isAbsolute(relToRepo) ? relToRepo : null;
  const exists = existsSync(absPath) && statSync(absPath).isFile();
  return { absPath, repoPath, exists };
}

/**
 * 诊断映射索引：从暂存/接收目录加载全部 source map，支持按 Tauri/HTTP
 * 资源地址把堆栈帧解析回仓内文件与准确行列。
 */
export class DiagnosticMapIndex {
  /**
   * @param {Array<{assetRel:string, mapRel:string, map:any}>} entries
   */
  constructor(entries) {
    this.entries = entries;
    /** @type {Map<string, {assetRel:string, mapRel:string, map:any}>} */
    this.byAsset = new Map();
    for (const entry of entries) {
      this.byAsset.set(entry.assetRel, entry);
      const base = entry.assetRel.split("/").pop();
      if (base && !this.byAsset.has(base)) this.byAsset.set(base, entry);
    }
  }

  /**
   * 递归扫描诊断目录（暂存目录或接收端落盘目录），为每个 `.map` 建索引。
   * 兼容接收端按 buildId/日期再套一层目录的落盘方式：优先取 map JSON 的
   * `file` 字段，其次取路径中 `assets/` 之后的部分，最后用去 `.map` 路径。
   * @param {string} dir
   * @returns {DiagnosticMapIndex}
   */
  static fromDirectory(dir) {
    /** @type {Array<{assetRel:string, mapRel:string, map:any}>} */
    const entries = [];
    if (existsSync(dir)) {
      for (const rel of listFilesRecursive(dir)) {
        if (!rel.endsWith(".map")) continue;
        let map;
        try {
          map = JSON.parse(readFileSync(join(dir, rel), "utf8"));
        } catch {
          continue;
        }
        const mapRel = rel;
        /** @type {string} */
        let assetRel;
        if (typeof map.file === "string" && map.file) {
          assetRel = map.file.split("?")[0].replace(/^\/+/, "").split("\\").join("/");
        } else {
          const assetsIdx = rel.indexOf("assets/");
          assetRel = assetsIdx >= 0 ? rel.slice(assetsIdx, -4) : rel.slice(0, -4);
        }
        entries.push({ assetRel, mapRel, map });
      }
    }
    return new DiagnosticMapIndex(entries);
  }

  /**
   * 按资产相对路径找映射条目（精确 → 后缀 → basename）。
   * @param {string} assetRel
   * @returns {{assetRel:string, mapRel:string, map:any}|null}
   */
  findEntry(assetRel) {
    const direct = this.byAsset.get(assetRel);
    if (direct) return direct;
    const suffix = `/${assetRel}`;
    for (const entry of this.entries) {
      if (entry.assetRel.endsWith(suffix) || entry.mapRel.endsWith(suffix + ".map")) return entry;
    }
    const base = assetRel.split("/").pop();
    return this.byAsset.get(base) ?? null;
  }

  /**
   * 解析一个堆栈帧。帧字段兼容 Sentry 风格（filename/url + lineno/line +
   * colno/column）；行 1-based、列 0-based（若调用方给 1-based 列请先 -1）。
   * @param {object} frame
   * @param {string} [frame.url] 资源地址（也可用 filename）
   * @param {string} [frame.filename]
   * @param {number} frame.line 1-based 生成行
   * @param {number} [frame.lineno]
   * @param {number} frame.column 0-based 生成列
   * @param {number} [frame.colno]
   * @param {string} [frame.columnBase] 传 "1" 表示列是 1-based
   * @returns {object|null}
   */
  resolveFrame(frame) {
    const resource = frame.url ?? frame.filename ?? "";
    const normalized = normalizeAssetResourceUrl(resource);
    if (!normalized) return null;
    const entry = this.findEntry(normalized.assetRel);
    if (!entry) return null;
    const generatedLine = Number(frame.line ?? frame.lineno ?? 0);
    let generatedColumn = Number(frame.column ?? frame.colno ?? 0);
    if (frame.columnBase === "1") generatedColumn -= 1;
    const pos = resolveOriginalPosition(entry.map, generatedLine, generatedColumn);
    if (!pos || !pos.source) return null;
    const sourceFile = resolveSourceRepoFile({
      assetRel: entry.assetRel,
      source: pos.source,
      sourceRoot: entry.map.sourceRoot,
    });
    /** @type {string|undefined} */
    let sourceLineText;
    if (sourceFile.exists && pos.line > 0) {
      const lines = readFileSync(sourceFile.absPath, "utf8").split("\n");
      sourceLineText = lines[pos.line - 1];
    }
    return {
      resource,
      tauri: normalized.tauri,
      origin: normalized.origin,
      assetRel: normalized.assetRel,
      mapRel: entry.mapRel,
      generatedLine,
      generatedColumn,
      sourceRaw: pos.source,
      sourceIndex: pos.sourceIndex,
      sourceLine: pos.line,
      sourceColumn: pos.column,
      sourceName: pos.name,
      repoPath: sourceFile.repoPath,
      repoAbsPath: sourceFile.absPath,
      repoExists: sourceFile.exists,
      sourceLineText,
    };
  }
}

/**
 * 把 dist 中的诊断资料（全部 `.map` 及与之配对的 JS/CSS）暂存到独立目录，
 * 并生成 `diagnostics-manifest.json`。暂存发生在清理之前，因此暂存的代码
 * 仍保留 sourceMappingURL 关联，供 Sentry CLI 自动配对。
 *
 * @param {object} args
 * @param {string} args.distDir
 * @param {string} args.stageDir
 * @param {string} args.release
 * @param {string} args.version
 * @param {string} args.buildId
 * @returns {{ manifest: DiagnosticsManifest, mapCount:number }}
 * @typedef {Object} DiagnosticsManifestFile
 * @property {string} relPath
 * @property {number} bytes
 * @property {string} sha256
 * @property {"map"|"code"|"css"|"manifest"} type
 * @typedef {Object} DiagnosticsManifest
 * @property {string} kind
 * @property {string} app
 * @property {string} release
 * @property {string} version
 * @property {string} buildId
 * @property {string} createdAt
 * @property {Array<DiagnosticsManifestFile>} files
 */
export function stageDiagnostics({ distDir, stageDir, release, version, buildId }) {
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  const files = listFilesRecursive(distDir).filter((rel) => {
    const ext = rel.slice(rel.lastIndexOf("."));
    return DIAGNOSTIC_EXTENSIONS.has(ext);
  });
  /** @type {Array<DiagnosticsManifestFile>} */
  const manifestFiles = [];
  let mapCount = 0;
  for (const rel of files) {
    const src = join(distDir, rel);
    const dst = join(stageDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    const buf = readFileSync(src);
    const ext = rel.slice(rel.lastIndexOf("."));
    const type = ext === ".map" ? "map" : ext === ".css" ? "css" : "code";
    if (type === "map") mapCount += 1;
    manifestFiles.push({
      relPath: rel,
      bytes: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
      type,
    });
  }
  const manifest = {
    kind: "yuanchat-desktop-sourcemap-diagnostics",
    app: "@yuanchat/desktop",
    release,
    version,
    buildId,
    createdAt: new Date().toISOString(),
    files: manifestFiles,
  };
  writeFileSync(
    join(stageDir, "diagnostics-manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  return { manifest, mapCount };
}

/**
 * 用无依赖的 multipart/form-data 把诊断包 POST 给本地接收替身。
 *
 * 协议（与 apps/web 流水线一致，接收端只需把每个 part 落盘）：
 * - 字段 `manifest`：diagnostics-manifest.json 的 JSON 字符串；
 * - 字段 `files`（可重复）：每个诊断文件，filename 为相对 dist 的 POSIX 路径，
 *   例如 `assets/index-abc.js.map`、`assets/CallWindowPage-x.js.map`。
 *
 * @param {object} args
 * @param {string} args.url 接收端完整 URL
 * @param {string} args.stageDir
 * @param {DiagnosticsManifest} args.manifest
 * @returns {Promise<{status:number, body:string}>}
 */
export async function uploadGenericReceiver({ url, stageDir, manifest }) {
  const form = new FormData();
  form.append("manifest", JSON.stringify(manifest));
  for (const f of manifest.files) {
    const buf = readFileSync(join(stageDir, f.relPath));
    form.append("files", new Blob([buf], { type: "application/octet-stream" }), f.relPath);
  }
  const res = await fetch(url, { method: "POST", body: form });
  const body = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`本地接收端 ${url} 返回 ${res.status}: ${body.slice(0, 500)}`);
  }
  return { status: res.status, body };
}

/**
 * 通过官方 `@sentry/cli` 上传诊断目录（真实 Sentry 或 SENTRY_URL 兼容端）。
 *
 * 在整个 vite 构建结束后才执行，目录里包含首页入口与全部懒加载分包映射。
 * `live: "rejectOnError"` 让上传失败直接令构建失败，不会“日志报成功、接收端缺映射”。
 *
 * @param {object} args
 * @param {string} args.stageDir
 * @param {string} args.release
 * @param {string} args.org
 * @param {string} args.project
 * @param {string} args.token
 * @param {string} [args.url]
 * @returns {Promise<void>}
 */
export async function uploadSentryCli({ stageDir, release, org, project, token, url }) {
  // @sentry/cli 是 apps/desktop 的直接 devDependency；动态导入避免纯测试加载原生包装。
  const SentryCli = (await import("@sentry/cli")).default;
  const cli = new SentryCli(null, {
    authToken: token,
    org,
    project,
    url: url || undefined,
    silent: false,
  });
  await cli.releases.uploadSourceMaps(release, {
    include: [{ paths: [stageDir], rewrite: false }],
    projects: [project],
    live: "rejectOnError",
  });
}

/**
 * 生成批次标识：同版本多次构建必须可区分，接收端据此隔离两次上传。
 * @param {string} version
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveBuildId(version, env = process.env) {
  if (env.YUANCHAT_BUILD_ID) return env.YUANCHAT_BUILD_ID;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${version}-${stamp}-${randomBytes(3).toString("hex")}`;
}

/**
 * 解析构建档案：
 * - `--profile local|release` 显式指定（package.json 的 build:test 传 local）；
 * - `TAURI_DEBUG` / `TAURI_ENV_DEBUG` 真值 → local（`TAURI_DEBUG=false` 仍是 release）；
 * - 默认 release。
 * @param {string[]} [argv]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {"release"|"local"}
 */
export function resolveBuildProfile(argv = process.argv, env = process.env) {
  const eq = argv.find((a) => a.startsWith("--profile="));
  if (eq) {
    const value = eq.split("=", 2)[1];
    return value === "local" ? "local" : "release";
  }
  const flagIdx = argv.indexOf("--profile");
  if (flagIdx >= 0 && argv[flagIdx + 1]) {
    return argv[flagIdx + 1] === "local" ? "local" : "release";
  }
  if (isTruthyEnv(env.TAURI_DEBUG) || isTruthyEnv(env.TAURI_ENV_DEBUG)) return "local";
  return "release";
}

/**
 * local 档案：只校验本地映射齐全并保留在 dist，不触碰网络与清理。
 * @param {object} args
 * @param {string} args.distDir
 * @param {Console} args.logger
 * @returns {{profile:"local", mapCount:number, required:ReturnType<typeof findRequiredChunkMaps>}}
 */
function runLocalProfile({ distDir, logger }) {
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    throw new Error(`dist 目录不存在: ${distDir}；请先运行 vite build`);
  }
  const required = findRequiredChunkMaps(distDir);
  const mapFiles = listFilesRecursive(distDir).filter((rel) => rel.endsWith(".map"));
  if (!required.entryMap || !mapFiles.includes(required.entryMap)) {
    throw new Error(
      `本地构建缺少首页入口 source map：${required.entryMap ?? "(index.html 未找到入口脚本)"}`,
    );
  }
  if (required.callWindowMaps.length === 0) {
    throw new Error("本地构建缺少通话窗口分包映射 assets/CallWindowPage-*.js.map");
  }
  logger.log?.(
    `[sourcemap-release] local 档案：保留 ${mapFiles.length} 张本地映射（含 ${required.entryMap} 与通话窗口 ${required.callWindowMaps.length} 张）于 dist；不上传、不净化，可用 pnpm run preview + DevTools 回溯源码`,
  );
  return { profile: "local", mapCount: mapFiles.length, required };
}

/**
 * release 档案主流程（可注入依赖以便测试）。
 * @param {object} [options]
 * @param {string} [options.appDir]
 * @param {string} [options.distDir]
 * @param {string} [options.stageDir]
 * @param {"release"|"local"} [options.profile]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {Console} [options.logger]
 * @param {(args:any)=>Promise<void>} [options.sentryUploader]
 * @param {(args:any)=>Promise<{status:number,body:string}>} [options.genericUploader]
 * @returns {Promise<{profile:string, release:string, version:string, buildId:string, mapCount:number, targets:string[], cleanup?:ReturnType<typeof applyReleaseCleanup>, manifest?:DiagnosticsManifest, local?:any}>}
 */
export async function run(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  const appDir = options.appDir ?? DESKTOP_APP_DIR;
  const distDir = options.distDir ?? join(appDir, "dist");
  const profile = options.profile ?? resolveBuildProfile(process.argv, env);

  if (profile === "local") {
    const local = runLocalProfile({ distDir, logger });
    return {
      profile,
      release: "",
      version: "",
      buildId: "",
      mapCount: local.mapCount,
      targets: [],
      local,
    };
  }

  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    throw new Error(`dist 目录不存在: ${distDir}；请先运行 vite build`);
  }
  const pkgPath = join(appDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const version = env.YUANCHAT_APP_VERSION || pkg.version;
  const release = env.SENTRY_RELEASE || version;
  const buildId = resolveBuildId(version, env);
  const stageDir =
    options.stageDir ||
    env.SOURCEMAP_STAGE_DIR ||
    join(appDir, "node_modules", ".cache", "yuanchat-desktop-sourcemaps", buildId);

  const required = findRequiredChunkMaps(distDir);
  const { manifest, mapCount } = stageDiagnostics({ distDir, stageDir, release, version, buildId });
  const stagedRels = new Set(manifest.files.map((f) => f.relPath));
  if (!required.entryMap || !stagedRels.has(required.entryMap)) {
    throw new Error(
      `诊断包缺少首页入口映射 ${required.entryMap ?? "(index.html 未找到入口脚本)"}：不能上传`,
    );
  }
  if (!required.callWindowMaps.some((rel) => stagedRels.has(rel))) {
    throw new Error("诊断包缺少通话窗口分包映射 assets/CallWindowPage-*.js.map：不能上传");
  }
  logger.log?.(
    `[sourcemap-release] 已暂存诊断包 buildId=${buildId}：${manifest.files.length} 个文件，其中 ${mapCount} 个 source map（含首页入口 ${required.entryMap} 与通话窗口 ${required.callWindowMaps.join(", ")}）`,
  );

  /** @type {string[]} */
  const targets = [];

  const receiverUrl = env.YUANCHAT_SOURCEMAP_RECEIVER_URL || "";
  if (receiverUrl) {
    const uploader = options.genericUploader ?? uploadGenericReceiver;
    const result = await uploader({ url: receiverUrl, stageDir, manifest });
    targets.push(`local-receiver:${receiverUrl}#${result.status}`);
    logger.log?.(
      `[sourcemap-release] 诊断资料已上传到本地接收替身 ${receiverUrl}（HTTP ${result.status}）`,
    );
  }

  const token = env.SENTRY_AUTH_TOKEN || "";
  const org = env.SENTRY_ORG || "";
  const project = env.SENTRY_PROJECT_DESKTOP || env.SENTRY_PROJECT || "";
  if (token) {
    if (!org || !project) {
      logger.warn?.(
        "[sourcemap-release] 已设置 SENTRY_AUTH_TOKEN 但 SENTRY_ORG/SENTRY_PROJECT_DESKTOP 为空，跳过 Sentry 上传（清理仍执行）",
      );
    } else {
      const uploader = options.sentryUploader ?? uploadSentryCli;
      await uploader({
        stageDir,
        release,
        org,
        project,
        token,
        url: env.SENTRY_URL || "",
      });
      const endpoint = env.SENTRY_URL || "https://sentry.io";
      targets.push(`sentry-cli:${org}/${project}@${endpoint}#${release}`);
      logger.log?.(
        `[sourcemap-release] ${mapCount} 个 source map 已通过 Sentry CLI 上传：${org}/${project} release=${release} endpoint=${endpoint}`,
      );
    }
  } else if (!receiverUrl) {
    logger.log?.(
      "[sourcemap-release] 未配置 Sentry 上传设置（SENTRY_AUTH_TOKEN 为空且无本地接收端），仅执行发布清理",
    );
  }

  const cleanup = applyReleaseCleanup(distDir);
  assertDistIsMapFree(distDir);
  logger.log?.(
    `[sourcemap-release] dist 已净化：删除 ${cleanup.deletedMaps.length} 个 .map，剥除 ${cleanup.stripped.length} 个文本资产的映射引用；上传目标：${
      targets.length ? targets.join("；") : "无"
    }`,
  );

  return { profile, release, version, buildId, mapCount, targets, cleanup, manifest };
}

// 仅在被直接执行时运行流水线（被测试 import 时不触发）。
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (
  invokedPath === __filename ||
  (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
) {
  run().catch((err) => {
    console.error("[sourcemap-release] 构建后诊断流水线失败：", err);
    process.exit(1);
  });
}
