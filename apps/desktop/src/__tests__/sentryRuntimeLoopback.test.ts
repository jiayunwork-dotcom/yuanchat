/**
 * 正式包运行期 Sentry 上报链路回归（本地 Sentry 兼容接收端）。
 *
 * 与 desktopSourcemapRelease.test.ts 的分工：
 * - 那个文件锁定构建期映射流水线与 Tauri 地址解析；
 * - 本文件用真实的 @sentry/react（不 mock）+ 仓库自己的 initSentry/captureException，
 *   把 DSN 指向本机临时接收端，验证“配了运行期上报地址的正式构建仍然会发错误事件”，
 *   且事件体里能找到本次标记错误。DSN 为空时 initSentry 直接跳过（由 shared 的
 *   sentry.test.ts 覆盖），buildProfile.test 锁定调试/测试档案会拿到空 DSN。
 */
import { describe, it, expect, afterAll, afterEach } from "vitest";
import http from "node:http";
import { initSentry, captureException } from "@yuanchat/shared";
import * as Sentry from "@sentry/react";

interface RecordedRequest {
  url: string;
  body: string;
}

/** 最小 Sentry 接收端：记录所有 POST 的原始 envelope 体并回 200 */
function startSentryReceiver() {
  /** @type {RecordedRequest[]} */
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      requests.push({ url: req.url ?? "/", body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "loopback-event-id" }));
    });
  });
  return new Promise<{
    dsn: string;
    requests: RecordedRequest[];
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        dsn: `http://0123456789abcdef0123456789abcdef@127.0.0.1:${port}/42`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

let receiver: Awaited<ReturnType<typeof startSentryReceiver>> | null = null;

afterEach(async () => {
  await Sentry.close(1000).catch(() => {});
});

afterAll(async () => {
  await receiver?.close();
});

describe("桌面端运行期 Sentry 上报", () => {
  it("配置 DSN 后 captureException 的错误事件到达本地接收端且带 release", async () => {
    receiver = await startSentryReceiver();
    const marker = `desktop-loopback-marker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    initSentry({ dsn: receiver.dsn, release: "0.7.2", environment: "production" });
    captureException(new Error(marker));
    await Sentry.flush(5000);

    const envelopeText = receiver.requests.map((r) => r.body).join("\n");
    expect(receiver.requests.length).toBeGreaterThan(0);
    expect(envelopeText).toContain(marker);
    // release 与桌面版本号一致，接收端可据此关联本次上传的 source map
    expect(envelopeText).toContain('"release":"0.7.2"');
    // DSN 对应的 project 路径出现在上报请求 URL 中
    expect(receiver.requests.some((r) => r.url.includes("/api/42/"))).toBe(true);
  }, 15000);
});
