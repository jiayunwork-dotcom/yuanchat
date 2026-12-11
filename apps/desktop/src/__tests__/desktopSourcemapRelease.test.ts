// @vitest-environment node
/**
 * 桌面端（Tauri）发布 source map 流水线回归。
 *
 * 运行：`pnpm --filter @yuanchat/desktop test -- src/__tests__/desktopSourcemapRelease.test.ts`
 * （或在 apps/desktop 下 `pnpm test src/__tests__/desktopSourcemapRelease.test.ts`）
 *
 * 本文件只测 Node 侧构建流水线（fs/http/Source Map 解码），固定 node 环境：
 * multipart 上传走 Node 全局 fetch/FormData/Blob，避免 jsdom 的同名全局
 * 与 undici 传输层不兼容导致请求挂起。
 *
 * 锁定本次修复的不变量：
 * 1. 正式构建后 dist 无 .map、无 sourceMappingURL，代码行列不被移动；
 * 2. 上传配置（SENTRY_AUTH_TOKEN / 本地接收端）只影响暂存与网络，不改变 dist；
 * 3. local 档案（TAURI_DEBUG=true / build:test --profile local）即使残留正式
 *    上传设置也不上传、不净化，映射保留供 preview 本地回溯；
 * 4. `tauri://localhost/` 与 `http://tauri.localhost/` 两种地址都能把
 *    首页入口与通话窗口分包的生成行列精确对回仓内真实文件；
 * 5. package.json 构建脚本与 vite.config.ts 的接线不回退。
 */
import { describe, it, expect, afterAll } from "vitest";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync as readFile } from "node:fs";
// 构建流水线是零依赖 ESM；类型由 scripts/sourcemap-release.d.mts 提供。
import {
  isTruthyEnv,
  resolveBuildProfile,
  stripMappingReferences,
  applyReleaseCleanup,
  assertDistIsMapFree,
  run,
  normalizeTauriAssetUrl,
  DiagnosticMapIndex,
} from "../../scripts/sourcemap-release.mjs";
import { resolveRuntimeSentryDsn } from "../buildProfile";

/** Sentry CLI 上传器收到的参数（与 sourcemap-release.d.mts 的签名一致） */
interface SentryUploadArgs {
  stageDir: string;
  release: string;
  org: string;
  project: string;
  token: string;
  url?: string;
}

const roots: string[] = [];
function tempRoot(label: string) {
  const root = mkdtempSync(join(tmpdir(), `yc-desktop-sm-${label}-`));
  roots.push(root);
  return root;
}
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** 测试用 VLQ 编码器（与脚本内解码器互为逆运算） */
function encodeVlq(value: number): string {
  let v = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>= 5;
    if (v > 0) digit |= 32;
    out += B64[digit];
  } while (v > 0);
  return out;
}
function vlqSegment(fields: number[]) {
  return fields.map(encodeVlq).join("");
}

/**
 * 构造一个模拟正式 dist 的夹具：首页入口 + 通话窗口分包（各带 map 与
 * sourceMappingURL）、一份 CSS map、一个无关静态资源。
 */
function createFixtureDist(root: string) {
  const dist = join(root, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  mkdirSync(join(root, "app"), { recursive: true });
  writeFileSync(
    join(root, "app", "package.json"),
    JSON.stringify({ name: "@yuanchat/desktop", version: "0.7.2" }),
  );

  writeFileSync(
    join(dist, "index.html"),
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-test.css"></head>' +
      '<body><script type="module" crossorigin src="/assets/index-HOME123.js"></script></body></html>\n',
  );
  writeFileSync(join(dist, "yuanchat-icon.svg"), "<svg></svg>");

  const entryJs =
    'const entryMarker = "homepage-entry";\ninitSentry({dsn:__DSN__});\n//# sourceMappingURL=index-HOME123.js.map\n';
  writeFileSync(join(dist, "assets", "index-HOME123.js"), entryJs);
  writeFileSync(
    join(dist, "assets", "index-HOME123.js.map"),
    JSON.stringify({
      version: 3,
      file: "assets/index-HOME123.js",
      sources: ["../../src/main.tsx"],
      mappings: "AAAA",
      sourcesContent: ["main"],
    }),
  );

  const callJs =
    'const callMarker = "call-window";\nexport{CallWindowPage};\n//# sourceMappingURL=CallWindowPage-CALL456.js.map\n';
  writeFileSync(join(dist, "assets", "CallWindowPage-CALL456.js"), callJs);
  writeFileSync(
    join(dist, "assets", "CallWindowPage-CALL456.js.map"),
    JSON.stringify({
      version: 3,
      file: "assets/CallWindowPage-CALL456.js",
      sources: ["../../src/pages/CallWindowPage.tsx"],
      mappings: "BBBB",
      sourcesContent: ["call"],
    }),
  );

  const css = ".root{color:#123}\n/*# sourceMappingURL=index-test.css.map */\n";
  writeFileSync(join(dist, "assets", "index-test.css"), css);
  writeFileSync(
    join(dist, "assets", "index-test.css.map"),
    JSON.stringify({
      version: 3,
      file: "assets/index-test.css",
      sources: ["../../src/index.css"],
      mappings: "AA",
    }),
  );
  return { dist, appDir: join(root, "app") };
}

/** 启动记录全部 multipart 请求体的本地接收替身 */
function startRecordingReceiver() {
  /** @type {Buffer[]} */
  const bodies: Buffer[] = [];
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      paths.push(req.url ?? "/");
      bodies.push(Buffer.concat(chunks));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise<{
    url: string;
    bodies: Buffer[];
    paths: string[];
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://127.0.0.1:${port}/sourcemaps`,
        bodies,
        paths,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

describe("桌面 sourcemap 清理不变量", () => {
  it("剥除映射注释不移动代码行列", () => {
    const js = "const a = 1;\nconst b = 2;\n//# sourceMappingURL=index.js.map\n";
    const out = stripMappingReferences(js);
    expect(out.removed).toHaveLength(1);
    expect(out.removed[0].url).toBe("index.js.map");
    expect(out.code).toContain("const a = 1;\nconst b = 2;");
    expect(out.code).not.toContain("sourceMappingURL");
    expect(out.code.split("\n")[1]).toBe("const b = 2;");

    const css = ".a{color:red}\n/*# sourceMappingURL=index.css.map */\n";
    const cssOut = stripMappingReferences(css);
    expect(cssOut.removed[0].url).toBe("index.css.map");
    expect(cssOut.code).toContain(".a{color:red}");
  });

  it("release 清理删除全部 map 与映射地址，业务代码和静态资源保留", () => {
    const root = tempRoot("cleanup");
    const { dist } = createFixtureDist(root);
    const report = applyReleaseCleanup(dist);
    expect(report.deletedMaps.sort()).toEqual(
      [
        "assets/CallWindowPage-CALL456.js.map",
        "assets/index-HOME123.js.map",
        "assets/index-test.css.map",
      ].sort(),
    );
    expect(existsSync(join(dist, "assets", "index-HOME123.js.map"))).toBe(false);
    expect(existsSync(join(dist, "assets", "CallWindowPage-CALL456.js.map"))).toBe(false);
    const entry = readFileSync(join(dist, "assets", "index-HOME123.js"), "utf8");
    expect(entry).toContain('entryMarker = "homepage-entry"');
    expect(entry).not.toContain("sourceMappingURL");
    const call = readFileSync(join(dist, "assets", "CallWindowPage-CALL456.js"), "utf8");
    expect(call).toContain('callMarker = "call-window"');
    expect(call).not.toContain("sourceMappingURL");
    const css = readFileSync(join(dist, "assets", "index-test.css"), "utf8");
    expect(css).not.toContain("sourceMappingURL");
    expect(existsSync(join(dist, "index.html"))).toBe(true);
    expect(existsSync(join(dist, "yuanchat-icon.svg"))).toBe(true);
    expect(() => assertDistIsMapFree(dist)).not.toThrow();
  });

  it("残留 map 时干净性断言失败（打包门禁）", () => {
    const root = tempRoot("guard");
    const { dist } = createFixtureDist(root);
    expect(() => assertDistIsMapFree(dist)).toThrow(/映射文件/);
  });
});

describe("构建档案与 TAURI_DEBUG 真值解析", () => {
  it("isTruthyEnv 把未设置与字符串 false 视为假", () => {
    expect(isTruthyEnv(undefined)).toBe(false);
    expect(isTruthyEnv("")).toBe(false);
    expect(isTruthyEnv("false")).toBe(false);
    expect(isTruthyEnv("FALSE")).toBe(false);
    expect(isTruthyEnv(" 0 ")).toBe(false);
    expect(isTruthyEnv("true")).toBe(true);
    expect(isTruthyEnv("TRUE")).toBe(true);
    expect(isTruthyEnv("1")).toBe(true);
    expect(isTruthyEnv("yes")).toBe(true);
    expect(isTruthyEnv(" on ")).toBe(true);
  });

  it("resolveBuildProfile：TAURI_DEBUG=false/未设置都是 release，true 是 local", () => {
    expect(resolveBuildProfile(["node", "script.mjs"], {})).toBe("release");
    expect(resolveBuildProfile(["node", "script.mjs"], { TAURI_DEBUG: "false" })).toBe("release");
    expect(resolveBuildProfile(["node", "script.mjs"], { TAURI_DEBUG: "0" })).toBe("release");
    expect(resolveBuildProfile(["node", "script.mjs"], { TAURI_DEBUG: "true" })).toBe("local");
    expect(resolveBuildProfile(["node", "script.mjs"], { TAURI_ENV_DEBUG: "1" })).toBe("local");
    expect(
      resolveBuildProfile(["node", "script.mjs", "--profile", "local"], {
        TAURI_DEBUG: "",
        SENTRY_AUTH_TOKEN: "retained-release-token",
      }),
    ).toBe("local");
    expect(
      resolveBuildProfile(["node", "script.mjs", "--profile=release"], { TAURI_DEBUG: "true" }),
    ).toBe("release");
  });

  it("运行期 DSN 门禁：仅正式 production 且非调试档案接入 DSN", () => {
    const dsn = "http://pk@receiver.example/9";
    expect(resolveRuntimeSentryDsn({ mode: "production", tauriDebug: false, dsn })).toBe(dsn);
    expect(resolveRuntimeSentryDsn({ mode: "production", tauriDebug: false, dsn: "" })).toBe("");
    expect(resolveRuntimeSentryDsn({ mode: "production", tauriDebug: true, dsn })).toBe("");
    expect(resolveRuntimeSentryDsn({ mode: "test", tauriDebug: false, dsn })).toBe("");
    expect(resolveRuntimeSentryDsn({ mode: "development", tauriDebug: false, dsn })).toBe("");
  });
});

describe("Tauri 资源地址 → 仓内文件精确行列", () => {
  /**
   * 用真实仓内文件 buildProfile.ts / main.tsx 作为 map.sources，
   * 手工编码一条已知映射，验证两种 Tauri Origin 都能定位到真实行列。
   */
  function buildRealRepoMapIndex(root: string) {
    const stage = join(root, "diagnostics");
    mkdirSync(join(stage, "assets"), { recursive: true });

    const profileSrc = readFileSync(join(process.cwd(), "src", "buildProfile.ts"), "utf8").split(
      "\n",
    );
    const profileLineIdx = profileSrc.findIndex((l) =>
      l.includes("export function resolveRuntimeSentryDsn"),
    );
    const profileCol = profileSrc[profileLineIdx].indexOf("resolveRuntimeSentryDsn");
    // 生成行 5（1-based）、列 10（0-based）→ buildProfile.ts 真实函数名位置
    const callSegment = vlqSegment([10, 0, profileLineIdx, profileCol]);
    const callMap = {
      version: 3,
      file: "assets/CallWindowPage-REGRESS.js",
      sources: ["../../src/buildProfile.ts"],
      sourcesContent: [profileSrc.join("\n")],
      mappings: ";;;;" + callSegment,
    };
    writeFileSync(join(stage, "assets", "CallWindowPage-REGRESS.js.map"), JSON.stringify(callMap));

    const mainSrc = readFileSync(join(process.cwd(), "src", "main.tsx"), "utf8").split("\n");
    const mainLineIdx = mainSrc.findIndex((l) => l.includes("initSentry({"));
    const mainCol = mainSrc[mainLineIdx].indexOf("initSentry");
    const entrySegment = vlqSegment([0, 0, mainLineIdx, mainCol]);
    const entryMap = {
      version: 3,
      file: "assets/index-REGRESS.js",
      sources: ["../../src/main.tsx"],
      sourcesContent: [mainSrc.join("\n")],
      mappings: entrySegment,
    };
    writeFileSync(join(stage, "assets", "index-REGRESS.js.map"), JSON.stringify(entryMap));

    return {
      stage,
      profileLine: profileLineIdx + 1,
      profileCol,
      mainLine: mainLineIdx + 1,
      mainCol,
    };
  }

  it("归一化两种 Tauri 地址与变体，拒绝无关协议", () => {
    expect(normalizeTauriAssetUrl("tauri://localhost/assets/index-HOME123.js")).toEqual({
      origin: "tauri://localhost",
      assetRel: "assets/index-HOME123.js",
    });
    expect(
      normalizeTauriAssetUrl("http://tauri.localhost/assets/CallWindowPage-CALL456.js"),
    ).toEqual({
      origin: "http://tauri.localhost",
      assetRel: "assets/CallWindowPage-CALL456.js",
    });
    expect(normalizeTauriAssetUrl("https://tauri.localhost/assets/x.js?bust=1#frag")).toEqual({
      origin: "https://tauri.localhost",
      assetRel: "assets/x.js",
    });
    expect(normalizeTauriAssetUrl("tauri://localhost/assets/x.js:12:34")?.assetRel).toBe(
      "assets/x.js",
    );
    expect(normalizeTauriAssetUrl("http://localhost:1420/assets/x.js")).toBeNull();
    expect(normalizeTauriAssetUrl("data:application/json;base64,AAAA")).toBeNull();
  });

  it.each([["tauri://localhost"], ["http://tauri.localhost"]])(
    "%s 下首页入口与通话分包都能查回仓内文件和准确行列",
    (origin) => {
      const root = tempRoot("tauri-resolve");
      const { stage, profileLine, profileCol, mainLine, mainCol } = buildRealRepoMapIndex(root);
      const index = DiagnosticMapIndex.fromDirectory(stage);

      const callFrame = index.resolveFrame({
        url: `${origin}/assets/CallWindowPage-REGRESS.js`,
        line: 5,
        column: 10,
      });
      expect(callFrame).not.toBeNull();
      expect(callFrame?.repoPath).toBe("apps/desktop/src/buildProfile.ts");
      expect(callFrame?.repoExists).toBe(true);
      expect(callFrame?.sourceLine).toBe(profileLine);
      expect(callFrame?.sourceColumn).toBe(profileCol);
      expect(callFrame?.sourceLineText).toContain("resolveRuntimeSentryDsn");
      expect(callFrame?.tauri).toBe(true);

      const entryFrame = index.resolveFrame({
        url: `${origin}/assets/index-REGRESS.js`,
        line: 1,
        column: 0,
      });
      expect(entryFrame).not.toBeNull();
      expect(entryFrame?.repoPath).toBe("apps/desktop/src/main.tsx");
      expect(entryFrame?.repoExists).toBe(true);
      expect(entryFrame?.sourceLine).toBe(mainLine);
      expect(entryFrame?.sourceColumn).toBe(mainCol);
      expect(entryFrame?.sourceLineText).toContain("initSentry");
    },
  );
});

describe("run() 流水线档案与上传开关", () => {
  it("release 无任何上传设置：仅暂存+净化，不访问网络", async () => {
    const root = tempRoot("run-empty");
    const { dist, appDir } = createFixtureDist(root);
    const logs: string[] = [];
    const result = await run({
      appDir,
      distDir: dist,
      stageDir: join(root, "stage"),
      env: { PATH: process.env.PATH },
      logger: { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    });
    expect(result.profile).toBe("release");
    expect(result.targets).toHaveLength(0);
    expect(result.mapCount).toBe(3);
    expect(logs.some((l) => l.includes("未配置 Sentry 上传设置"))).toBe(true);
    expect(existsSync(join(dist, "assets", "CallWindowPage-CALL456.js.map"))).toBe(false);
    expect(() => assertDistIsMapFree(dist)).not.toThrow();
    expect(existsSync(join(root, "stage", "assets", "CallWindowPage-CALL456.js.map"))).toBe(true);
    const manifest = JSON.parse(
      readFileSync(join(root, "stage", "diagnostics-manifest.json"), "utf8"),
    );
    expect(manifest.kind).toBe("yuanchat-desktop-sourcemap-diagnostics");
    expect(
      manifest.files.some(
        (f: { relPath: string }) => f.relPath === "assets/CallWindowPage-CALL456.js.map",
      ),
    ).toBe(true);
  });

  it("release 配本地接收端：multipart 收到首页与通话映射，dist 仍净化", async () => {
    const root = tempRoot("run-receiver");
    const { dist, appDir } = createFixtureDist(root);
    const receiver = await startRecordingReceiver();
    try {
      const result = await run({
        appDir,
        distDir: dist,
        stageDir: join(root, "stage"),
        env: {
          PATH: process.env.PATH,
          YUANCHAT_SOURCEMAP_RECEIVER_URL: receiver.url,
          YUANCHAT_BUILD_ID: "vitest-receiver-1",
        },
        logger: { log() {}, warn() {}, error() {} },
      });
      expect(result.targets.some((t) => t.startsWith("local-receiver:"))).toBe(true);
      expect(receiver.bodies).toHaveLength(1);
      const raw = receiver.bodies[0].toString("latin1");
      expect(raw).toContain('filename="assets/CallWindowPage-CALL456.js.map"');
      expect(raw).toContain('filename="assets/index-HOME123.js.map"');
      expect(raw).toContain("CallWindowPage");
      expect(raw).toContain('name="manifest"');
      expect(existsSync(join(dist, "assets", "index-HOME123.js.map"))).toBe(false);
    } finally {
      await receiver.close();
    }
  });

  it("release 配 SENTRY_AUTH_TOKEN 时把含两条关键映射的暂存目录交给 CLI 上传器", async () => {
    const root = tempRoot("run-sentry");
    const { dist, appDir } = createFixtureDist(root);
    // 用 holder 接收回调参数：闭包内赋值不参与外层控制流窄化。
    const uploaded: { current: SentryUploadArgs | null } = { current: null };
    const result = await run({
      appDir,
      distDir: dist,
      stageDir: join(root, "stage"),
      env: {
        PATH: process.env.PATH,
        SENTRY_AUTH_TOKEN: "tok",
        SENTRY_ORG: "org",
        SENTRY_PROJECT_DESKTOP: "desktop",
        SENTRY_URL: "http://127.0.0.1:9/stub",
        YUANCHAT_BUILD_ID: "vitest-sentry-1",
      },
      logger: { log() {}, warn() {}, error() {} },
      sentryUploader: async (args) => {
        uploaded.current = args;
        expect(existsSync(join(args.stageDir, "assets", "index-HOME123.js.map"))).toBe(true);
        expect(existsSync(join(args.stageDir, "assets", "CallWindowPage-CALL456.js.map"))).toBe(
          true,
        );
      },
    });
    expect(uploaded.current).not.toBeNull();
    const sentryArgs = uploaded.current!;
    expect(sentryArgs.release).toBe("0.7.2");
    expect(sentryArgs.project).toBe("desktop");
    expect(result.targets[0]).toContain("sentry-cli:org/desktop@http://127.0.0.1:9/stub#0.7.2");
    expect(existsSync(join(dist, "assets", "CallWindowPage-CALL456.js.map"))).toBe(false);
  });

  it("local 档案即使残留全部正式上传设置也不上传、不清理，映射留在 dist", async () => {
    const root = tempRoot("run-local");
    const { dist, appDir } = createFixtureDist(root);
    const result = await run({
      profile: "local",
      appDir,
      distDir: dist,
      env: {
        PATH: process.env.PATH,
        SENTRY_AUTH_TOKEN: "retained-token",
        SENTRY_ORG: "org",
        SENTRY_PROJECT_DESKTOP: "desktop",
        YUANCHAT_SOURCEMAP_RECEIVER_URL: "http://127.0.0.1:9999/upload",
        VITE_SENTRY_DSN: "http://pk@127.0.0.1:9999/1",
      },
      logger: { log() {}, warn() {}, error() {} },
      sentryUploader: async () => {
        throw new Error("local 档案不得调用 Sentry 上传器");
      },
      genericUploader: async () => {
        throw new Error("local 档案不得调用接收端上传器");
      },
    });
    expect(result.profile).toBe("local");
    expect(result.targets).toHaveLength(0);
    // 本地映射与 sourceMappingURL 原样保留，供 preview + DevTools 回溯
    expect(existsSync(join(dist, "assets", "CallWindowPage-CALL456.js.map"))).toBe(true);
    expect(readFileSync(join(dist, "assets", "CallWindowPage-CALL456.js"), "utf8")).toContain(
      "sourceMappingURL=CallWindowPage-CALL456.js.map",
    );
  });

  it("release 诊断包缺少通话窗口映射时硬失败（防回归旧缺陷）", async () => {
    const root = tempRoot("run-missing-call");
    const dist = join(root, "dist");
    mkdirSync(join(dist, "assets"), { recursive: true });
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "package.json"), JSON.stringify({ version: "0.7.2" }));
    writeFileSync(
      join(dist, "index.html"),
      '<script type="module" src="/assets/index-X.js"></script>',
    );
    writeFileSync(
      join(dist, "assets", "index-X.js"),
      "const x=1;\n//# sourceMappingURL=index-X.js.map\n",
    );
    writeFileSync(
      join(dist, "assets", "index-X.js.map"),
      JSON.stringify({ version: 3, mappings: "AA" }),
    );
    await expect(
      run({
        appDir: join(root, "app"),
        distDir: dist,
        stageDir: join(root, "stage"),
        env: { PATH: process.env.PATH },
        logger: { log() {}, warn() {}, error() {} },
      }),
    ).rejects.toThrow(/CallWindowPage/);
  });
});

describe("仓库接线不回退", () => {
  it("package.json 的 build/build:test 接入流水线且档案正确", () => {
    const pkg = JSON.parse(readFile(join(process.cwd(), "package.json"), "utf8"));
    expect(pkg.scripts.build).toContain("vite build && node scripts/sourcemap-release.mjs");
    expect(pkg.scripts["build:test"]).toContain("vite build --mode test");
    expect(pkg.scripts["build:test"]).toContain("--profile local");
    expect(pkg.devDependencies["@sentry/cli"]).toBe("2.58.6");
  });

  it("vite.config 不再把上传插件绑进构建，且始终产映射、正确解析 TAURI_DEBUG", () => {
    const config = readFile(join(process.cwd(), "vite.config.ts"), "utf8");
    expect(config).not.toContain("sentryVitePlugin");
    expect(config).not.toContain("SENTRY_AUTH_TOKEN ?");
    expect(config).toMatch(/sourcemap:\s*true/);
    expect(config).toContain('["1", "true", "yes", "on"]');
    expect(config).toContain("__TAURI_DEBUG_BUILD__");
    // TAURI_DEBUG 只能经 process.env 参与档案判断，不得进 import.meta.env，
    // 否则 TAURI_DEBUG=false 会让正式产物的 env 对象/哈希漂移。
    expect(config).toMatch(/envPrefix:\s*\["VITE_"\]/);
    expect(config).not.toContain('envPrefix: ["VITE_", "TAURI_"]');
  });
});
