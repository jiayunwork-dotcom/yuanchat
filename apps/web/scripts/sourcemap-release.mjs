/**
 * 元聊 Web — 发布产物 source map 诊断流水线（构建后最后一步）
 *
 * @description
 * 背景（任务修复）：
 * - `vite.config.ts` 开启 `build.sourcemap` 后，主包 46 个 JS chunk 与
 *   `vite-plugin-pwa` 在 `closeBundle` 阶段单独构建的 `service-worker.js`
 *   都会产出 `.map`，且每个 JS 末尾带 `//# sourceMappingURL=...`。
 *   发布打包（`cd apps/web/dist && tar czf yuanchat-web-*.tar.gz .`）会把
 *   这些映射一并带进 release 包，属于不应随站点发出的诊断资料。
 * - 旧的 `@sentry/vite-plugin` 在主 Vite 构建的 `writeBundle` 钩子里上传，
 *   而 PWA 的 Service Worker 在更晚的 `closeBundle` 才生成
 *   `service-worker.js.map`，因此“上传成功”但接收方永远拿不到推送 Worker
 *   的映射（首页脚本映射正常）。
 *
 * 本模块由 `apps/web/package.json` 的 `build` 脚本在 `vite build` 完成后
 * 调用（`node scripts/sourcemap-release.mjs`），严格保证顺序：
 *   1. 收集 dist 内全部映射（含 workbox 注入清单后已对齐的 Worker map）；
 *   2. 暂存自包含诊断包并上传（Sentry CLI 协议 / 本地接收替身的简单 multipart）；
 *   3. 从 dist 删除全部 `.map` 并剥除 JS/CSS 末尾的 sourceMappingURL 引用，
 *      再做一次干净性断言。
 *
 * 这样 `apps/web/dist` 与 `yuanchat-web-*.tar.gz` 都只含可公开站点资源，
 * 而 Sentry/本地接收端拿到的是与发布文件行列对齐的完整诊断映射。
 *
 * 环境变量（全部可选；留空 Sentry 设置时只做清理、不上传、进程成功）：
 * - `SENTRY_AUTH_TOKEN`     非空即启用 Sentry CLI 上传（真实 Sentry 或
 *                            `SENTRY_URL` 指向的兼容接收端）。
 * - `SENTRY_ORG`            Sentry 组织 slug。
 * - `SENTRY_PROJECT_WEB`    Web 项目 slug（回退 `SENTRY_PROJECT`）。
 * - `SENTRY_URL`            自定义 Sentry 基址（本地替身 / 自建实例）。
 * - `SENTRY_RELEASE`        覆盖 release 名（默认取 apps/web/package.json
 *                            的 version，即与 `__APP_VERSION__` 一致）。
 * - `YUANCHAT_SOURCEMAP_RECEIVER_URL`
 *                            配置后额外用无依赖的 multipart 协议把诊断包
 *                            POST 到该本地接收替身（回归测试与离线验收用）。
 * - `YUANCHAT_BUILD_ID`     本次构建的诊断批次标识（两份同版本归档各自不同，
 *                            便于接收端隔离两次上传）。
 * - `SOURCEMAP_STAGE_DIR`   诊断暂存目录（默认 node_modules/.cache 下）。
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
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomBytes } from "node:crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
/** apps/web 包根目录（scripts/ 的上一级） */
export const WEB_APP_DIR = resolve(__dirname, "..");

/** 会被剥除映射引用的文本资源扩展名 */
export const MAPPED_TEXT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".css"]);
/** 诊断收集时需要暂存/上传的资源扩展名 */
export const DIAGNOSTIC_EXTENSIONS = new Set([".map", ".js", ".mjs", ".cjs", ".css"]);

/**
 * 匹配一行“仅包含 sourceMappingURL 引用”的注释（JS 行注释或 CSS 块注释）。
 * 捕获组 1 为映射地址（可能是相对路径或 data: URL）。
 */
const MAPPING_LINE_RE = /^\s*(?:\/\/|\/\*)\s*[#@]?\s*sourceMappingURL=([^\s*]+?)(?:\s*\*\/)?\s*$/i;
/** 任意位置的 sourceMappingURL 声明（用于干净性扫描） */
const MAPPING_DECL_RE = /[#@]\s*sourceMappingURL=/i;
/** 内联 data: 映射（理论上本项目不产生，防御性检测） */
const MAPPING_DATA_RE = /sourceMappingURL=data:/i;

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
 * 映射注释始终位于产物最后一行（esbuild/vite/workbox 均如此），删除它
 * 不会移动任何代码行列，因此已上传的 source map 与剥注释后的发布文件
 * 仍然逐行逐列对齐。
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
    kind: "yuanchat-web-sourcemap-diagnostics",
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
 * 协议（接收端实现只需把每个 part 落盘）：
 * - 字段 `manifest`：diagnostics-manifest.json 的 JSON 字符串；
 * - 字段 `files`（可重复）：每个诊断文件，filename 为相对 dist 的 POSIX 路径，
 *   例如 `service-worker.js.map`、`assets/index-abc.js.map`。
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
 * 与旧 vite 插件的关键区别：本函数在整个 vite 构建（含 PWA Worker 生成与
 * workbox 清单注入后的 map 校正）全部结束后才执行，因此目录里包含
 * `service-worker.js.map`。`live: "rejectOnError"` 让上传失败直接令构建失败，
 * 不会再出现“日志报成功、接收端缺映射”。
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
  // @sentry/cli 是 apps/web 的直接 devDependency；动态导入避免纯测试加载原生包装。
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
 * 生成批次标识：同版本两次构建（如首张图标 / 新增一张同尺寸 PNG）必须可区分，
 * 接收端据此隔离两次上传，后一次上传不得改写前一份归档的诊断结果。
 * @param {string} version
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function resolveBuildId(version, env = process.env) {
  if (env.YUANCHAT_BUILD_ID) return env.YUANCHAT_BUILD_ID;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${version}-${stamp}-${randomBytes(3).toString("hex")}`;
}

/**
 * 流水线主入口（可注入依赖以便测试）。
 * @param {object} [options]
 * @param {string} [options.appsWebDir]
 * @param {string} [options.distDir]
 * @param {string} [options.stageDir]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {Console} [options.logger]
 * @param {(args:any)=>Promise<void>} [options.sentryUploader] 测试可替换
 * @param {(args:any)=>Promise<{status:number,body:string}>} [options.genericUploader]
 * @returns {Promise<{release:string,version:string,buildId:string,mapCount:number,targets:string[],cleanup:ReturnType<typeof applyReleaseCleanup>,manifest:DiagnosticsManifest}>}
 */
export async function run(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  const appsWebDir = options.appsWebDir ?? WEB_APP_DIR;
  const distDir = options.distDir ?? join(appsWebDir, "dist");
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    throw new Error(`dist 目录不存在: ${distDir}；请先运行 vite build`);
  }
  const pkgPath = join(appsWebDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const version = env.YUANCHAT_APP_VERSION || pkg.version;
  const release = env.SENTRY_RELEASE || version;
  const buildId = resolveBuildId(version, env);
  const stageDir =
    options.stageDir ||
    env.SOURCEMAP_STAGE_DIR ||
    join(appsWebDir, "node_modules", ".cache", "yuanchat-sourcemaps", buildId);

  const { manifest, mapCount } = stageDiagnostics({ distDir, stageDir, release, version, buildId });
  logger.log?.(
    `[sourcemap-release] 已暂存诊断包 buildId=${buildId}：${manifest.files.length} 个文件，其中 ${mapCount} 个 source map（含 service-worker.js.map）`,
  );
  if (!manifest.files.some((f) => f.relPath === "service-worker.js.map")) {
    throw new Error("诊断包缺少 service-worker.js.map：PWA Worker 映射未生成，不能上传");
  }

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
  const project = env.SENTRY_PROJECT_WEB || env.SENTRY_PROJECT || "";
  if (token) {
    if (!org || !project) {
      logger.warn?.(
        "[sourcemap-release] 已设置 SENTRY_AUTH_TOKEN 但 SENTRY_ORG/SENTRY_PROJECT_WEB 为空，跳过 Sentry 上传（清理仍执行）",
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

  return { release, version, buildId, mapCount, targets, cleanup, manifest };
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
