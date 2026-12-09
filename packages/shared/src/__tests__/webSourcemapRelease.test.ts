/**
 * Web 发布 source map 流水线回归（跨包引用 apps/web 的构建脚本模块）。
 *
 * 任务要求 `pnpm --filter @yuanchat/shared test` 中的 sentry 用例照常通过；
 * 这里把本次修复的核心不变量纳入同一 vitest 门禁，防止
 * “service-worker.js.map 漏传 / 映射随包发布”回归。
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 构建流水线是零依赖 ESM（node:test 套件在 apps/web/scripts 下另有完整用例）。
import {
  stripMappingReferences,
  applyReleaseCleanup,
  assertDistIsMapFree,
  stageDiagnostics,
} from "../../../../apps/web/scripts/sourcemap-release.mjs";

const roots: string[] = [];
function tempRoot(label: string) {
  const root = mkdtempSync(join(tmpdir(), `yc-shared-sm-${label}-`));
  roots.push(root);
  return root;
}
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function makeDist(root: string) {
  const dist = join(root, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(
    join(dist, "assets", "index-BiKk0lo-.js"),
    'const home = "首页脚本";\n//# sourceMappingURL=index-BiKk0lo-.js.map\n',
  );
  writeFileSync(
    join(dist, "assets", "index-BiKk0lo-.js.map"),
    JSON.stringify({ version: 3, sources: ["../../src/main.tsx"], mappings: "AAAA" }),
  );
  writeFileSync(
    join(dist, "service-worker.js"),
    [
      'self.addEventListener("push",(e)=>{self.registration.showNotification("推送")});',
      'self.addEventListener("notificationclick",(e)=>{self.clients.openWindow("/chat")});',
      "//# sourceMappingURL=service-worker.js.map",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dist, "service-worker.js.map"),
    JSON.stringify({
      version: 3,
      file: "service-worker.js",
      sources: ["../src/sw/service-worker.ts"],
      mappings: "BBBB",
    }),
  );
  writeFileSync(join(dist, "pwa-192.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return dist;
}

describe("web sourcemap release pipeline", () => {
  it("剥除映射引用时不移动代码行列", () => {
    const { code, removed } = stripMappingReferences("const a=1;\n//# sourceMappingURL=x.js.map\n");
    expect(removed).toHaveLength(1);
    expect(removed[0].url).toBe("x.js.map");
    expect(code).toContain("const a=1;");
    expect(code).not.toContain("sourceMappingURL");
    expect(code.split("\n")[0]).toBe("const a=1;");
  });

  it("清理后 dist 与发布包等价：无 .map、无映射地址，Worker 处理器代码保留", () => {
    const root = tempRoot("clean");
    const dist = makeDist(root);
    const report = applyReleaseCleanup(dist);
    expect(report.deletedMaps.sort()).toEqual(
      ["assets/index-BiKk0lo-.js.map", "service-worker.js.map"].sort(),
    );
    expect(existsSync(join(dist, "service-worker.js.map"))).toBe(false);
    expect(existsSync(join(dist, "assets", "index-BiKk0lo-.js.map"))).toBe(false);
    const sw = readFileSync(join(dist, "service-worker.js"), "utf8");
    expect(sw).toContain('addEventListener("push"');
    expect(sw).toContain("showNotification");
    expect(sw).toContain('addEventListener("notificationclick"');
    expect(sw).not.toContain("sourceMappingURL");
    expect(existsSync(join(dist, "pwa-192.png"))).toBe(true);
    expect(() => assertDistIsMapFree(dist)).not.toThrow();
  });

  it("诊断暂存包含旧 Sentry 插件漏掉的 service-worker.js.map", () => {
    const root = tempRoot("stage");
    const dist = makeDist(root);
    const stageDir = join(root, "stage");
    const { manifest, mapCount } = stageDiagnostics({
      distDir: dist,
      stageDir,
      release: "0.7.2",
      version: "0.7.2",
      buildId: "vitest-build",
    });
    expect(mapCount).toBe(2);
    expect(existsSync(join(stageDir, "service-worker.js.map"))).toBe(true);
    expect(existsSync(join(stageDir, "assets", "index-BiKk0lo-.js.map"))).toBe(true);
    expect(manifest.files.some((f) => f.relPath === "service-worker.js.map")).toBe(true);
    const workerMap = JSON.parse(readFileSync(join(stageDir, "service-worker.js.map"), "utf8"));
    expect(workerMap.sources).toContain("../src/sw/service-worker.ts");
  });

  it("残留映射时干净性断言失败（打包门禁）", () => {
    const root = tempRoot("guard");
    const dist = makeDist(root);
    expect(() => assertDistIsMapFree(dist)).toThrow(/映射文件/);
  });
});
