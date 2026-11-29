import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ThinkingZhModelRef {
  provider: string;
  modelId: string;
}

export interface ThinkingZhConfig {
  enabled: boolean;
  model: ThinkingZhModelRef | null;
  extraPrompt: string;
}

const CONFIG_FILE = "thinking-zh.json";
const DEFAULT_MODEL: ThinkingZhModelRef = {
  provider: "huawei-252",
  modelId: "workbuddy/hy4flash-free",
};

export function getConfigPath(): string {
  return join(getAgentDir(), CONFIG_FILE);
}

export function loadConfig(): ThinkingZhConfig {
  const path = getConfigPath();
  const defaults: ThinkingZhConfig = {
    enabled: true,
    model: DEFAULT_MODEL,
    extraPrompt: "",
  };
  if (!existsSync(path)) return defaults;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const enabled = typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled;
    const extraPrompt = typeof raw.extraPrompt === "string" ? raw.extraPrompt : "";
    let model: ThinkingZhModelRef | null = defaults.model;
    if (raw.model === null) {
      model = null;
    } else if (raw.model && typeof raw.model === "object") {
      const m = raw.model as Record<string, unknown>;
      const provider = typeof m.provider === "string" ? m.provider.trim() : "";
      const modelId = typeof (m.modelId ?? m.id) === "string" ? String(m.modelId ?? m.id).trim() : "";
      model = provider && modelId ? { provider, modelId } : defaults.model;
    }
    return { enabled, model, extraPrompt };
  } catch {
    return defaults;
  }
}

export function saveConfig(next: ThinkingZhConfig): ThinkingZhConfig {
  const path = getConfigPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

function formatStatus(cfg: ThinkingZhConfig): string {
  const modelText = cfg.model ? `${cfg.model.provider}/${cfg.model.modelId}` : "未设置";
  const promptText = cfg.extraPrompt.trim() ? cfg.extraPrompt.trim() : "无";
  return [
    `thinking-zh 状态`,
    `自动翻译: ${cfg.enabled ? "开启" : "关闭"}`,
    `选用模型: ${modelText}`,
    `附加提示词: ${promptText}`,
    `配置文件: ${getConfigPath()}`,
    `提示: 可在 Pi Web「设置 → 插件 → pi-thinking-zh」中可视化修改`,
  ].join("\n");
}

function updateStatusBar(ctx: ExtensionContext, cfg: ThinkingZhConfig) {
  if (!ctx.hasUI) return;
  try {
    if (ctx.mode === "tui") {
      ctx.ui.setStatus("thinking-zh", cfg.enabled ? "思考译中: 开" : "思考译中: 关");
    }
  } catch {
    /* ignore */
  }
}

export default function thinkingZhExtension(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    updateStatusBar(ctx, loadConfig());
  });

  pi.registerCommand("thinking-zh", {
    description: "查看或配置思考翻译（/thinking-zh [status|on|off|model <provider/id>|prompt <文本>]）",
    getArgumentCompletions: (prefix) => {
      const candidates = ["status", "on", "off", "model ", "prompt "];
      return candidates
        .filter((item) => item.startsWith(prefix))
        .map((value) => ({ value, label: value.trim() }));
    },
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const cfg = loadConfig();

      if (!trimmed || trimmed === "status") {
        ctx.ui.notify(formatStatus(cfg), "info");
        return;
      }

      if (trimmed === "on" || trimmed === "off") {
        const updated = saveConfig({ ...cfg, enabled: trimmed === "on" });
        updateStatusBar(ctx, updated);
        ctx.ui.notify(`思考自动翻译已${updated.enabled ? "开启" : "关闭"}`, "info");
        return;
      }

      if (trimmed.startsWith("model ")) {
        const spec = trimmed.slice(6).trim();
        const slash = spec.indexOf("/");
        if (slash <= 0 || slash === spec.length - 1) {
          ctx.ui.notify("格式错误，请使用：/thinking-zh model <provider>/<modelId>", "warning");
          return;
        }
        const provider = spec.slice(0, slash).trim();
        const modelId = spec.slice(slash + 1).trim();
        const updated = saveConfig({ ...cfg, model: { provider, modelId } });
        ctx.ui.notify(`思考翻译模型已设置为 ${provider}/${modelId}`, "info");
        void updated;
        return;
      }

      if (trimmed.startsWith("prompt")) {
        const promptText = trimmed.slice(6).trim();
        const updated = saveConfig({ ...cfg, extraPrompt: promptText });
        ctx.ui.notify(
          updated.extraPrompt
            ? `默认附加提示词已更新为：${updated.extraPrompt}`
            : "默认附加提示词已清空",
          "info",
        );
        return;
      }

      ctx.ui.notify(
        "用法：/thinking-zh [status | on | off | model <provider/id> | prompt <内容>]",
        "info",
      );
    },
  });
}
