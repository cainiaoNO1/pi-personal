/**
 * pi-personal —— 自用扩展包入口
 *
 * 一个包，多个功能，按文件拆在 features/ 下，这里只做装配：
 *   - features/thinking-zh.ts   思维链自动译中（/thinking-zh）
 *   - features/usage-report.ts  token 用量看板（/usage-report）
 *   - features/bg-jobs.ts       后台命令看板（/jobs，pi-web 底部一个命令一个 tab）
 *
 * 每个功能导出一个 `(pi: ExtensionAPI) => void` 的装配函数，内部各自 registerCommand / on。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { thinkingZhExtension } from "./features/thinking-zh";
import { ensureUsageReportServer, openInBrowser } from "./features/usage-report";
import { bgJobsExtension } from "./features/bg-jobs";

export default function piPersonalExtension(pi: ExtensionAPI) {
  // ---- 思维链译中 ----
  thinkingZhExtension(pi);

  // ---- /jobs：后台命令看板（每个未结束的后台命令一个可展开 tab） ----
  bgJobsExtension(pi);

  // ---- /usage-report：生成用量看板并用浏览器打开 ----
  pi.registerCommand("usage-report", {
    description: "生成 token 用量看板（按模型汇总 + 请求明细）并在浏览器打开",
    handler: async (_args, ctx) => {
      try {
        const { url, fresh } = await ensureUsageReportServer();
        openInBrowser(url);
        ctx.ui.notify(
          `${fresh ? "已启动" : "已复用"}用量看板服务，正在浏览器打开：${url}\n（页面上的「刷新」会重新扫描会话；服务空闲 10 分钟后自动关闭）`,
          "info",
        );
      } catch (error) {
        ctx.ui.notify(`用量看板启动失败：${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
