/**
 * sourcemap-release.mjs 回归用例（node:test，零外部依赖）。
 *
 * 运行：`pnpm --filter @yuanchat/web test`
 * 或：`node --test apps/web/scripts/sourcemap-release.test.mjs`
 *
 * 覆盖本次修复的核心不变量：
 * 1. 剥除 JS/CSS 末尾 sourceMappingURL 引用但不移动代码行列；
 * 2. 发布清理删除全部 .map 并断言 dist 无映射残留；
 * 3. 诊断暂存必须包含 service-worker.js.map（旧 Sentry 插件漏掉的那张）；
 * 4. 本地接收替身 multipart 能收到 Worker 映射；
 * 5. run() 在“无任何 Sentry 设置”时也能完成净化且不上传；
 * 6. 配置了 SENTRY_AUTH_TOKEN 时上传器收到的暂存目录含 Worker 映射。
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  stripMappingReferences,
  findMappingReferences,
  applyReleaseCleanup,
  assertDistIsMapFree,
  stageDiagnostics,
  uploadGenericReceiver,
  run,
} from "./sourcemap-release.mjs";

/** 创建一个模拟 web dist 的夹具目录 */
function createFixtureDist(root, { withWorkerMap = true, withCssMap = true } = {}) {
  const dist = join(root, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  mkdirSync(join(root, "app"), { recursive: true });
  writeFileSync(
    join(root, "app", "package.json"),
    JSON.stringify({ name: "@yuanchat/web", version: "0.7.2" }),
  );

  writeFileSync(
    join(dist, "index.html"),
    '<!doctype html><html><script type="module" src="/assets/index-a.js"></script></html>\n',
  );
  writeFileSync(join(dist, "pwa-192.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  writeFileSync(join(dist, "registerSW.js"), "window.__reg=1;\n");

  const entryJs =
    'const entryMarker = "homepage-entry";\nconsole.log(entryMarker);\n//# sourceMappingURL=index-a.js.map\n';
  writeFileSync(join(dist, "assets", "index-a.js"), entryJs);
  writeFileSync(
    join(dist, "assets", "index-a.js.map"),
    JSON.stringify({
      version: 3,
      file: "index-a.js",
      sources: ["../src/main.tsx"],
      mappings: "AAAA",
      sourcesContent: ["main"],
    }),
  );

  const css = ".root{color:rgb(74,124,196)}\n/*# sourceMappingURL=index-a.css.map */\n";
  writeFileSync(join(dist, "assets", "index-a.css"), css);
  if (withCssMap) {
    writeFileSync(
      join(dist, "assets", "index-a.css.map"),
      JSON.stringify({ version: 3, file: "index-a.css", sources: ["global.css"], mappings: "AA" }),
    );
  }

  const workerJs =
    'self.addEventListener("push",(e)=>{self.registration.showNotification("t")});\n' +
    'self.addEventListener("notificationclick",(e)=>{self.clients.openWindow("/chat")});\n' +
    "//# sourceMappingURL=service-worker.js.map\n";
  writeFileSync(join(dist, "service-worker.js"), workerJs);
  if (withWorkerMap) {
    writeFileSync(
      join(dist, "service-worker.js.map"),
      JSON.stringify({
        version: 3,
        file: "service-worker.js",
        sources: ["../src/sw/service-worker.ts"],
        mappings: "AAAA",
        sourcesContent: ["push/click handlers"],
        marker: "WORKER_MAP_MARKER_42",
      }),
    );
  }
  return { dist, appDir: join(root, "app") };
}

/** 启动一个记录全部 multipart 请求的本地接收替身 */
function startRecordingReceiver() {
  /** @type {Buffer[]} */
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, received: bodies.length }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}/upload`,
        bodies,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

let workRoot;
before(() => {
  workRoot = mkdtempSync(join(tmpdir(), "yc-sourcemap-test-"));
});
after(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

test("stripMappingReferences 移除 JS/CSS 映射注释且保留代码行列", () => {
  const js = "const a = 1;\nconst b = 2;\n//# sourceMappingURL=index.js.map\n";
  const jsOut = stripMappingReferences(js);
  assert.equal(jsOut.removed.length, 1);
  assert.equal(jsOut.removed[0].url, "index.js.map");
  assert.ok(jsOut.code.startsWith("const a = 1;\nconst b = 2;"));
  assert.ok(!jsOut.code.includes("sourceMappingURL"));
  // 代码仍在第 1、2 行（注释原本独占第 3 行），行列不移动
  assert.equal(jsOut.code.split("\n")[1], "const b = 2;");

  const css = ".a{color:red}\n/*# sourceMappingURL=index.css.map */\n";
  const cssOut = stripMappingReferences(css);
  assert.equal(cssOut.removed[0].url, "index.css.map");
  assert.ok(!cssOut.code.includes("sourceMappingURL"));
  assert.ok(cssOut.code.includes(".a{color:red}"));

  const dataRefs = findMappingReferences(
    "console.log(1);\n//# sourceMappingURL=data:application/json;base64,AAAA\n",
  );
  assert.equal(dataRefs.length, 1);
  assert.equal(dataRefs[0].data, true);
});

test("applyReleaseCleanup 删除全部 map 并剥除引用，assertDistIsMapFree 通过", () => {
  const root = mkdtempSync(join(workRoot, "cleanup-"));
  const { dist } = createFixtureDist(root);
  const report = applyReleaseCleanup(dist);

  assert.ok(report.deletedMaps.includes("service-worker.js.map"));
  assert.ok(report.deletedMaps.includes(join("assets", "index-a.js.map").split("\\").join("/")));
  assert.equal(report.deletedMaps.length, 3);
  assert.ok(!existsSync(join(dist, "service-worker.js.map")));
  assert.ok(!existsSync(join(dist, "assets", "index-a.js.map")));

  const sw = readFileSync(join(dist, "service-worker.js"), "utf8");
  assert.ok(!sw.includes("sourceMappingURL"));
  assert.ok(sw.includes('addEventListener("push"'));
  assert.ok(sw.includes('addEventListener("notificationclick"'));
  const entry = readFileSync(join(dist, "assets", "index-a.js"), "utf8");
  assert.ok(entry.includes('entryMarker = "homepage-entry"'));
  assert.ok(!entry.includes("sourceMappingURL"));
  const css = readFileSync(join(dist, "assets", "index-a.css"), "utf8");
  assert.ok(!css.includes("sourceMappingURL"));
  // 非映射资源原样保留
  assert.ok(existsSync(join(dist, "pwa-192.png")));
  assert.ok(existsSync(join(dist, "index.html")));
  assert.doesNotThrow(() => assertDistIsMapFree(dist));
});

test("assertDistIsMapFree 对残留 map 抛错", () => {
  const root = mkdtempSync(join(workRoot, "leftover-"));
  const { dist } = createFixtureDist(root, { withCssMap: false });
  // 不执行清理，直接断言应失败
  assert.throws(() => assertDistIsMapFree(dist), /映射文件/);
});

test("stageDiagnostics 必须包含推送 Worker 的 map 与清单", () => {
  const root = mkdtempSync(join(workRoot, "stage-"));
  const { dist } = createFixtureDist(root);
  const stageDir = join(root, "stage");
  const { manifest, mapCount } = stageDiagnostics({
    distDir: dist,
    stageDir,
    release: "0.7.2",
    version: "0.7.2",
    buildId: "unit-build-1",
  });
  assert.equal(mapCount, 3);
  assert.ok(existsSync(join(stageDir, "service-worker.js.map")));
  assert.ok(existsSync(join(stageDir, "assets", "index-a.js.map")));
  assert.ok(existsSync(join(stageDir, "diagnostics-manifest.json")));
  assert.equal(manifest.release, "0.7.2");
  assert.equal(manifest.buildId, "unit-build-1");
  const workerMap = JSON.parse(readFileSync(join(stageDir, "service-worker.js.map"), "utf8"));
  assert.equal(workerMap.marker, "WORKER_MAP_MARKER_42");
  const writtenManifest = JSON.parse(
    readFileSync(join(stageDir, "diagnostics-manifest.json"), "utf8"),
  );
  assert.ok(
    writtenManifest.files.some((f) => f.relPath === "service-worker.js.map" && f.type === "map"),
  );
});

test("uploadGenericReceiver 以 multipart 收到 Worker 映射与 manifest", async () => {
  const root = mkdtempSync(join(workRoot, "upload-"));
  const { dist } = createFixtureDist(root);
  const stageDir = join(root, "stage");
  const { manifest } = stageDiagnostics({
    distDir: dist,
    stageDir,
    release: "0.7.2",
    version: "0.7.2",
    buildId: "unit-build-2",
  });
  const receiver = await startRecordingReceiver();
  try {
    const result = await uploadGenericReceiver({ url: receiver.url, stageDir, manifest });
    assert.equal(result.status, 200);
    assert.equal(receiver.bodies.length, 1);
    const raw = receiver.bodies[0].toString("latin1");
    assert.ok(raw.includes("WORKER_MAP_MARKER_42"), "接收体应包含 worker map 内容");
    assert.ok(raw.includes('filename="service-worker.js.map"'), "应携带 worker map 的相对文件名");
    assert.ok(raw.includes('name="manifest"'), "应携带 manifest 字段");
  } finally {
    await receiver.close();
  }
});

test("run() 无上传设置时仅净化 dist 且不访问网络", async () => {
  const root = mkdtempSync(join(workRoot, "run-empty-"));
  const { dist, appDir } = createFixtureDist(root);
  const logs = [];
  const result = await run({
    appsWebDir: appDir,
    distDir: dist,
    stageDir: join(root, "stage"),
    env: { PATH: process.env.PATH }, // 无 SENTRY_*、无接收端
    logger: { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  });
  assert.equal(result.targets.length, 0);
  assert.equal(result.mapCount, 3);
  assert.ok(logs.some((l) => l.includes("未配置 Sentry 上传设置")));
  assert.ok(!existsSync(join(dist, "service-worker.js.map")));
  assert.doesNotThrow(() => assertDistIsMapFree(dist));
});

test("run() 配置本地接收端时完成上传并净化，返回目标记录", async () => {
  const root = mkdtempSync(join(workRoot, "run-receiver-"));
  const { dist, appDir } = createFixtureDist(root);
  const receiver = await startRecordingReceiver();
  try {
    const result = await run({
      appsWebDir: appDir,
      distDir: dist,
      stageDir: join(root, "stage"),
      env: {
        PATH: process.env.PATH,
        YUANCHAT_SOURCEMAP_RECEIVER_URL: receiver.url,
        YUANCHAT_BUILD_ID: "unit-run-2",
      },
      logger: { log() {}, warn() {}, error() {} },
    });
    assert.ok(result.targets.some((t) => t.startsWith("local-receiver:")));
    assert.equal(receiver.bodies.length, 1);
    assert.ok(receiver.bodies[0].toString("latin1").includes("WORKER_MAP_MARKER_42"));
    assert.ok(!existsSync(join(dist, "service-worker.js.map")));
  } finally {
    await receiver.close();
  }
});

test("run() 配置 SENTRY_AUTH_TOKEN 时把含 Worker map 的暂存目录交给上传器", async () => {
  const root = mkdtempSync(join(workRoot, "run-sentry-"));
  const { dist, appDir } = createFixtureDist(root);
  /** @type {any} */
  let uploadedArgs = null;
  const result = await run({
    appsWebDir: appDir,
    distDir: dist,
    stageDir: join(root, "stage"),
    env: {
      PATH: process.env.PATH,
      SENTRY_AUTH_TOKEN: "tok",
      SENTRY_ORG: "org",
      SENTRY_PROJECT_WEB: "web",
      SENTRY_URL: "http://127.0.0.1:9/stub",
      YUANCHAT_BUILD_ID: "unit-sentry-1",
    },
    logger: { log() {}, warn() {}, error() {} },
    sentryUploader: async (args) => {
      uploadedArgs = args;
      assert.ok(existsSync(join(args.stageDir, "service-worker.js.map")));
    },
  });
  assert.ok(uploadedArgs, "sentryUploader 应被调用");
  assert.equal(uploadedArgs.release, "0.7.2");
  assert.equal(uploadedArgs.org, "org");
  assert.equal(uploadedArgs.project, "web");
  assert.ok(result.targets[0].startsWith("sentry-cli:org/web@http://127.0.0.1:9/stub#0.7.2"));
  assert.ok(!existsSync(join(dist, "service-worker.js.map")));
});

test("run() 在诊断包缺少 service-worker.js.map 时硬失败（防回归旧缺陷）", async () => {
  const root = mkdtempSync(join(workRoot, "run-missing-worker-map-"));
  const { dist, appDir } = createFixtureDist(root, { withWorkerMap: false });
  await assert.rejects(
    run({
      appsWebDir: appDir,
      distDir: dist,
      stageDir: join(root, "stage"),
      env: { PATH: process.env.PATH },
      logger: { log() {}, warn() {}, error() {} },
    }),
    /service-worker\.js\.map/,
  );
});
