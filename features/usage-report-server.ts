// /usage-report 独立后台服务（由扩展用 detached 子进程拉起，不依附单个 pi 会话生命周期）
// 端口默认 30142；若已被占用则直接退出（说明已有实例在跑）。空闲 10 分钟无请求自动退出。
import { createServer } from "node:http";
import { buildUsageReport, renderUsageReportHtml } from "./usage-report.ts";

const PORT = Number(process.env.PI_USAGE_REPORT_PORT || 30142);
const IDLE_MS = 10 * 60 * 1000;

let idleTimer: ReturnType<typeof setTimeout> | null = null;
function touchIdle(srv: ReturnType<typeof createServer>) {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    srv.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  }, IDLE_MS);
  idleTimer.unref();
}

const server = createServer(async (req, res) => {
  touchIdle(server);
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    return;
  }
  if (url.pathname !== "/") {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("未找到");
    return;
  }
  try {
    const report = await buildUsageReport();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderUsageReportHtml(report));
  } catch (error) {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`生成用量看板失败：${error instanceof Error ? error.message : String(error)}`);
  }
});

server.once("error", () => process.exit(0));
server.listen(PORT, "127.0.0.1", () => touchIdle(server));
