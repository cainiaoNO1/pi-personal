/**
 * thinking-zh —— 思考链自动译中（macOS / 全平台通用，不依赖定制前端）
 *
 * 工作机制：
 *   1. `message_end`：assistant 消息里的 thinking 块如果基本不是中文，就用配置的模型翻译，
 *      并把译文写回消息本身 —— 因此 Pi Web、TUI、落盘会话里看到的都是中文。
 *   2. `context`：把译文换回原文再发给模型 —— 模型上下文不受污染，Anthropic 的
 *      thinkingSignature 也不会因为改文本而失效。
 *   3. 译文 ↔ 原文映射落在 `~/.pi/agent/thinking-zh-cache.jsonl`（追加写，跨进程共享），
 *      所以旧会话重新打开时仍能换回原文。
 *
 * 命令：
 *   /thinking-zh                        查看状态
 *   /thinking-zh on|off                 开关自动翻译
 *   /thinking-zh model <provider>/<id>  切换翻译模型
 *   /thinking-zh prompt <文本>          追加翻译要求
 *   /thinking-zh test                   用当前模型试译一句，输出耗时
 *   /thinking-zh models                 列出可选的 provider/model
 *   /thinking-zh restore on|off         是否在发给模型前恢复原文（默认 on）
 *   /thinking-zh clear-cache            清空译文映射缓存
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ThinkingZhModelRef {
  provider: string;
  modelId: string;
}

export interface BilibiliConfig {
  baseUrl: string;
  /** Index-Translate-2B / 9B / 35B-A3B */
  model: string;
  targetLang: string;
}

/** bilibili = Index-Translate 免费公网 API；pi = 用 pi 里配置的 provider 模型 */
export type TranslatorKind = "bilibili" | "pi";

export interface ThinkingZhConfig {
  enabled: boolean;
  translator: TranslatorKind;
  bilibili: BilibiliConfig;
  model: ThinkingZhModelRef | null;
  extraPrompt: string;
  /** 翻译请求的思考等级（模型支持才生效，仅 pi 模式） */
  thinkingLevel: ThinkingLevel;
  /** 单次翻译请求的超时，毫秒 */
  timeoutMs: number;
  /** 单个 thinking 块的字符上限，超长则跳过（避免大请求拖慢回合） */
  maxChars: number;
  /** 发给模型前把译文换回原文（防止污染上下文 / 破坏 thinkingSignature） */
  restoreForModel: boolean;
}

const CONFIG_FILE = "thinking-zh.json";
const CACHE_FILE = "thinking-zh-cache.jsonl";
const LOG_FILE = "thinking-zh.log";
const VERSION = "1.3.1";
const CACHE_MAX_LINES = 5000;
const CACHE_KEEP_LINES = 2000;

const DEFAULT_MODEL: ThinkingZhModelRef = {
  provider: "huawei-252",
  modelId: "workbuddy/hy4flash-free",
};

const DEFAULTS: ThinkingZhConfig = {
  enabled: true,
  translator: "bilibili",
  bilibili: {
    baseUrl: "https://index-translate.bilibili.com/v1",
    model: "Index-Translate-35B-A3B",
    targetLang: "zh",
  },
  model: DEFAULT_MODEL,
  extraPrompt: "",
  thinkingLevel: "off",
  timeoutMs: 25000,
  maxChars: 12000,
  restoreForModel: true,
};

/** Index-Translate 对长输入会 30s 网关超时，必须分块；实测 800 字≈5.6s、1500 字≈10s */
const BILIBILI_CHUNK_CHARS = 900;
const BILIBILI_CONCURRENCY = 3;
const BILIBILI_MAX_CHARS = 12000;
const BILIBILI_UA = "Index-Translate-Client/1.0";
const BILIBILI_MODELS: Record<string, string> = {
  "2b": "Index-Translate-2B",
  "9b": "Index-Translate-9B",
  "35b": "Index-Translate-35B-A3B",
  "35b-a3b": "Index-Translate-35B-A3B",
};

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const BASE_PROMPT = [
  "你是翻译器。把用户提供的这段 AI 思考过程翻译成简体中文。",
  "规则：",
  "1. 只输出译文，不要前言、解释、总结，也不要用代码块包裹整段译文。",
  "2. 保持原有 Markdown 结构与换行：列表、标题、缩进、空行照原样。",
  "3. 代码、命令、文件路径、标识符、URL、报错原文一律不改。",
  "4. 术语保留英文原词（token、cache、session、commit 等）。",
  "5. 不要增删信息，不要替用户下结论。",
].join("\n");

// ---------------------------------------------------------------- 诊断日志

function logLine(message: string) {
  try {
    const path = join(getAgentDir(), LOG_FILE);
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path) && statSync(path).size > 512 * 1024) {
      writeFileSync(path, "", "utf8");
    }
    appendFileSync(path, `${new Date().toISOString()} ${message}\n`, "utf8");
  } catch {
    /* 日志失败不影响主流程 */
  }
}

// ---------------------------------------------------------------- 配置

export function getConfigPath(): string {
  return join(getAgentDir(), CONFIG_FILE);
}

function coerceConfig(raw: Record<string, unknown>): ThinkingZhConfig {
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : DEFAULTS.enabled;
  const extraPrompt = typeof raw.extraPrompt === "string" ? raw.extraPrompt : "";
  let model: ThinkingZhModelRef | null = DEFAULTS.model;
  if (raw.model === null) {
    model = null;
  } else if (raw.model && typeof raw.model === "object") {
    const m = raw.model as Record<string, unknown>;
    const provider = typeof m.provider === "string" ? m.provider.trim() : "";
    const modelId =
      typeof (m.modelId ?? m.id) === "string" ? String(m.modelId ?? m.id).trim() : "";
    model = provider && modelId ? { provider, modelId } : DEFAULTS.model;
  }
  const timeoutMs =
    typeof raw.timeoutMs === "number" && raw.timeoutMs >= 1000
      ? Math.min(raw.timeoutMs, 120000)
      : DEFAULTS.timeoutMs;
  const maxChars =
    typeof raw.maxChars === "number" && raw.maxChars >= 200
      ? Math.min(raw.maxChars, 200000)
      : DEFAULTS.maxChars;
  const restoreForModel =
    typeof raw.restoreForModel === "boolean" ? raw.restoreForModel : DEFAULTS.restoreForModel;
  const thinking =
    typeof raw.thinkingLevel === "string" && (THINKING_LEVELS as readonly string[]).includes(raw.thinkingLevel)
      ? (raw.thinkingLevel as ThinkingLevel)
      : DEFAULTS.thinkingLevel;

  const translator: TranslatorKind = raw.translator === "pi" ? "pi" : "bilibili";
  const rawBili = (raw.bilibili && typeof raw.bilibili === "object" ? raw.bilibili : {}) as Record<
    string,
    unknown
  >;
  const bilibili: BilibiliConfig = {
    baseUrl:
      typeof rawBili.baseUrl === "string" && rawBili.baseUrl.trim()
        ? rawBili.baseUrl.trim().replace(/\/+$/, "")
        : DEFAULTS.bilibili.baseUrl,
    model:
      typeof rawBili.model === "string" && rawBili.model.trim()
        ? rawBili.model.trim()
        : DEFAULTS.bilibili.model,
    targetLang:
      typeof rawBili.targetLang === "string" && rawBili.targetLang.trim()
        ? rawBili.targetLang.trim()
        : DEFAULTS.bilibili.targetLang,
  };

  return {
    enabled,
    translator,
    bilibili,
    model,
    extraPrompt,
    thinkingLevel: thinking,
    timeoutMs,
    maxChars,
    restoreForModel,
  };
}

export function loadConfig(): ThinkingZhConfig {
  const path = getConfigPath();
  if (!existsSync(path)) return { ...DEFAULTS };
  try {
    return coerceConfig(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveConfig(next: ThinkingZhConfig): ThinkingZhConfig {
  const path = getConfigPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

// ---------------------------------------------------------------- 译文/原文缓存

let cacheIndex: Map<string, string> | null = null;
let cacheLines = 0;
let cacheBytes = -1;

function getCachePath(): string {
  return join(getAgentDir(), CACHE_FILE);
}

function hashText(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function ensureCache(): Map<string, string> {
  if (cacheIndex) return cacheIndex;
  const index = new Map<string, string>();
  const path = getCachePath();
  if (existsSync(path)) {
    try {
      const lines = readFileSync(path, "utf8").split("\n");
      cacheLines = lines.length;
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { h?: string; o?: string };
          if (typeof rec.h === "string" && typeof rec.o === "string") index.set(rec.h, rec.o);
        } catch {
          /* 跳过坏行 */
        }
      }
    } catch {
      /* 读不到就当空缓存 */
    }
  }
  cacheIndex = index;
  try {
    cacheBytes = statSync(path).size;
  } catch {
    cacheBytes = -1;
  }
  return index;
}

/** 其它会话进程可能往缓存里追加了新映射，查不到时按文件大小重载一次 */
function refreshCacheIfChanged() {
  if (!cacheIndex) {
    ensureCache();
    return;
  }
  try {
    if (statSync(getCachePath()).size === cacheBytes) return;
  } catch {
    return;
  }
  cacheIndex = null;
  cacheBytes = -1;
  ensureCache();
}

function rememberTranslation(translated: string, original: string) {
  const index = ensureCache();
  const key = hashText(translated);
  if (index.get(key) === original) return;
  index.set(key, original);
  try {
    const path = getCachePath();
    mkdirSync(dirname(path), { recursive: true });
    if (cacheLines >= CACHE_MAX_LINES) {
      // 压缩：只保留最近一部分
      const entries = Array.from(index.entries()).slice(-CACHE_KEEP_LINES);
      index.clear();
      const body = entries
        .map(([h, o]) => JSON.stringify({ h, o }))
        .join("\n");
      writeFileSync(path, body + (body ? "\n" : ""), "utf8");
      cacheLines = entries.length;
      return;
    }
    appendFileSync(path, JSON.stringify({ h: key, o: original }) + "\n", "utf8");
    cacheLines += 1;
  } catch {
    /* 写失败不影响翻译 */
  }
}

function originalForTranslated(text: string): string | undefined {
  const key = hashText(text);
  const hit = ensureCache().get(key);
  if (hit) return hit;
  refreshCacheIfChanged();
  return ensureCache().get(key);
}

export function clearCache() {
  cacheIndex = new Map();
  cacheLines = 0;
  try {
    writeFileSync(getCachePath(), "", "utf8");
  } catch {
    /* ignore */
  }
}

export function cacheSize(): number {
  return ensureCache().size;
}

// ---------------------------------------------------------------- 翻译

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LETTER_RE = /[A-Za-z]/g;

/** 判断文本是否已经是中文（中文占比够高就跳过翻译） */
export function isMostlyChinese(text: string): boolean {
  const stripped = text.replace(/```[\s\S]*?```/g, " ");
  if (!stripped.trim()) return true;
  const cjk = stripped.match(CJK_RE)?.length ?? 0;
  const letters = stripped.match(LETTER_RE)?.length ?? 0;
  if (cjk === 0) return false;
  return cjk >= letters * 0.6 && cjk >= stripped.length * 0.12;
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

function buildSystemPrompt(cfg: ThinkingZhConfig): string {
  const extra = cfg.extraPrompt.trim();
  return extra ? `${BASE_PROMPT}\n\n附加要求：\n${extra}` : BASE_PROMPT;
}

/** 按段落/行切块，尽量不切断代码块；超长行硬切 */
function splitChunks(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let current = "";

  const flush = () => {
    if (current.trim()) parts.push(current.trim());
    current = "";
  };

  for (const paragraph of text.split(/\n{2,}/)) {
    const piece = paragraph.trim();
    if (!piece) continue;
    if (current && current.length + piece.length + 2 > limit) flush();
    if (piece.length <= limit) {
      current = current ? `${current}\n\n${piece}` : piece;
      continue;
    }
    flush();
    for (const line of piece.split("\n")) {
      if (line.length > limit) {
        flush();
        for (let i = 0; i < line.length; i += limit) parts.push(line.slice(i, i + limit));
        continue;
      }
      if (current && current.length + line.length + 1 > limit) flush();
      current = current ? `${current}\n${line}` : line;
    }
  }
  flush();
  return parts.length ? parts : [text];
}

function buildBilibiliPrompt(text: string, cfg: ThinkingZhConfig): string {
  const langName = cfg.bilibili.targetLang === "zh" ? "中文" : cfg.bilibili.targetLang;
  const constraints = cfg.extraPrompt
    .trim()
    .split("\n")
    .map((line) => line.trim().replace(/^\d+[.、)]\s*/, ""))
    .filter(Boolean);
  if (!constraints.length) {
    return `请将以下文本翻译为${langName}，直接输出翻译结果，不要进行任何解释。\n\n${text}`;
  }
  const reqLines = constraints.map((line, index) => `${index + 1}. 【注意】${line}`).join("\n");
  return [
    `请将以下文本翻译为${langName}，并且严格遵循所有约束要求。`,
    "",
    "【源文】",
    text,
    "",
    "【约束要求】",
    reqLines,
    "",
    "只输出译文，不要有任何额外说明。",
  ].join("\n");
}

function stripThinkTags(text: string): string {
  let out = text;
  if (out.includes("</think>")) out = out.split("</think>").pop() ?? out;
  return out.replace(/^\s*<think>\s*/i, "").trim();
}

/** 调用 Index-Translate 免费公网 API（兼容 OpenAI，无需 API Key） */
async function translateChunkBilibili(
  text: string,
  cfg: ThinkingZhConfig,
  signal: AbortSignal,
): Promise<{ text: string | null; error?: string }> {
  try {
    const res = await fetch(`${cfg.bilibili.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": BILIBILI_UA },
      body: JSON.stringify({
        model: cfg.bilibili.model,
        messages: [{ role: "user", content: buildBilibiliPrompt(text, cfg) }],
        temperature: 0,
        max_tokens: 4096,
        stream: false,
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal,
    });
    if (!res.ok) return { text: null, error: `HTTP ${res.status}` };
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string") return { text: null, error: "no content field" };
    const cleaned = stripThinkTags(content);
    return { text: cleaned || null, error: cleaned ? undefined : "empty after strip" };
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    return { text: null, error: name === "AbortError" ? "timeout" : `fetch error: ${name}` };
  }
}

async function translateWithBilibili(text: string, cfg: ThinkingZhConfig): Promise<string | null> {
  if (text.length > BILIBILI_MAX_CHARS) {
    logLine(`skip bilibili: ${text.length} chars > ${BILIBILI_MAX_CHARS}`);
    return null;
  }
  const chunks = splitChunks(text, BILIBILI_CHUNK_CHARS);
  // 网关 30s 硬超时，单请求不能用更长的超时
  const perChunkTimeout = Math.min(cfg.timeoutMs, 28000);
  const results: Array<string | null> = new Array(chunks.length).fill(null);
  let cursor = 0;
  let failure = "";

  const worker = async () => {
    while (cursor < chunks.length) {
      const index = cursor++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), perChunkTimeout);
      try {
        const result = await translateChunkBilibili(chunks[index], cfg, controller.signal);
        results[index] = result.text;
        if (!result.text) failure = `chunk ${index} (${chunks[index].length} chars): ${result.error}`;
      } finally {
        clearTimeout(timer);
      }
      if (!results[index]) return; // 任何一块失败就整体保持原文
    }
  };

  const startedAt = Date.now();
  await Promise.all(
    Array.from({ length: Math.min(BILIBILI_CONCURRENCY, chunks.length) }, () => worker()),
  );
  const elapsed = Date.now() - startedAt;
  if (results.some((item) => !item)) {
    logLine(
      `fail bilibili: ${text.length} chars, ${chunks.length} chunks, ${elapsed}ms, ${failure}`,
    );
    return null;
  }
  logLine(`ok bilibili: ${text.length} chars, ${chunks.length} chunks, ${elapsed}ms`);
  return results.join("\n\n");
}

/**
 * 用配置的翻译器翻译一段思考文本。失败返回 null（调用方保持原文）。
 */
export async function translateText(
  ctx: ExtensionContext,
  text: string,
  cfg: ThinkingZhConfig,
): Promise<string | null> {
  if (cfg.translator === "bilibili") {
    return translateWithBilibili(text, cfg);
  }
  return translateWithPiModel(ctx, text, cfg);
}

async function translateWithPiModel(
  ctx: ExtensionContext,
  text: string,
  cfg: ThinkingZhConfig,
): Promise<string | null> {
  if (!cfg.model) {
    logLine("fail pi: no model configured");
    return null;
  }
  const model = ctx.modelRegistry.find(cfg.model.provider, cfg.model.modelId);
  if (!model) {
    logLine(`fail pi: model not found ${cfg.model.provider}/${cfg.model.modelId}`);
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const options: Record<string, unknown> = {
    maxTokens: 8192,
    temperature: 0.2,
    signal: controller.signal,
  };
  if (cfg.thinkingLevel !== "off") {
    // openai-completions 用 reasoningEffort，其它适配器用 reasoning
    options.reasoningEffort = cfg.thinkingLevel;
    options.reasoning = cfg.thinkingLevel;
  }
  try {
    const res = await ctx.modelRegistry.complete(
      model,
      {
        systemPrompt: buildSystemPrompt(cfg),
        messages: [
          {
            role: "user",
            content: [{ type: "text", text }],
            timestamp: Date.now(),
          },
        ],
      },
      options as never,
    );
    const out = res.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    if (!out) return null;
    const cleaned = stripFence(out);
    if (!cleaned || !isMostlyChinese(cleaned)) {
      logLine(`fail pi: output not Chinese (${out.length} chars)`);
      return null;
    }
    return cleaned;
  } catch (error) {
    logLine(`fail pi: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- 类型（结构性，避免依赖内部类型导出）

interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
}

interface AssistantLike {
  role: string;
  content?: unknown;
  stopReason?: string;
}

function thinkingBlocks(message: AssistantLike): ThinkingBlock[] {
  if (!Array.isArray(message.content)) return [];
  return message.content.filter(
    (block): block is ThinkingBlock =>
      !!block &&
      typeof block === "object" &&
      (block as ThinkingBlock).type === "thinking" &&
      typeof (block as ThinkingBlock).thinking === "string",
  );
}

// ---------------------------------------------------------------- 插件装配

function formatStatus(cfg: ThinkingZhConfig): string {
  const modelText = cfg.model ? `${cfg.model.provider}/${cfg.model.modelId}` : "未设置";
  const translatorText =
    cfg.translator === "bilibili"
      ? `bilibili（${cfg.bilibili.model} → ${cfg.bilibili.targetLang}，${cfg.bilibili.baseUrl}）`
      : `pi 模型（${modelText}，思考 ${cfg.thinkingLevel}）`;
  return [
    "thinking-zh 状态",
    `自动翻译: ${cfg.enabled ? "开启" : "关闭"}`,
    `翻译器: ${translatorText}`,
    `发给模型前恢复原文: ${cfg.restoreForModel ? "开启" : "关闭"}`,
    `单块字符上限: ${cfg.maxChars} · 超时: ${cfg.timeoutMs}ms`,
    `附加提示词: ${cfg.extraPrompt.trim() || "无"}`,
    `译文缓存: ${cacheSize()} 条`,
    `配置文件: ${getConfigPath()}`,
  ].join("\n");
}

function listConfiguredModels(): string[] {
  const path = join(getAgentDir(), "models.json");
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      providers?: Record<string, { models?: Array<{ id?: string } | string> }>;
    };
    const lines: string[] = [];
    for (const [provider, conf] of Object.entries(raw.providers ?? {})) {
      const models = (conf.models ?? []).map((m) => (typeof m === "string" ? m : m?.id ?? "")).filter(Boolean);
      if (!models.length) continue;
      lines.push(`${provider}: ${models.join(", ")}`);
    }
    return lines;
  } catch {
    return [];
  }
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

export function thinkingZhExtension(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const cfg = loadConfig();
    logLine(
      `session_start v${VERSION} translator=${cfg.translator} model=${cfg.translator === "bilibili" ? cfg.bilibili.model : `${cfg.model?.provider}/${cfg.model?.modelId}`} enabled=${cfg.enabled}`,
    );
    updateStatusBar(ctx, cfg);
  });

  // 1) 消息结束后把 thinking 翻成中文，写回消息（Pi Web / TUI / 落盘都看得到）
  pi.on("message_end", async (event, ctx) => {
    const cfg = loadConfig();
    if (!cfg.enabled) return;

    const message = event.message as unknown as AssistantLike;
    if (message.role !== "assistant") return;
    if (message.stopReason === "error" || message.stopReason === "aborted") return;

    const blocks = thinkingBlocks(message);
    if (!blocks.length) return;

    const targets = blocks.filter(
      (block) =>
        !block.redacted &&
        block.thinking.trim().length >= 20 &&
        block.thinking.length <= cfg.maxChars &&
        !isMostlyChinese(block.thinking),
    );
    if (!targets.length) {
      logLine(
        `skip message_end: ${blocks.length} thinking block(s), none eligible (${blocks.map((b) => b.thinking.length).join("/")} chars)`,
      );
      return;
    }

    logLine(
      `translate start: ${targets.length} block(s), ${targets.reduce((sum, b) => sum + b.thinking.length, 0)} chars, translator=${cfg.translator}`,
    );

    const translated = await Promise.all(
      targets.map(async (block) => ({ block, text: await translateText(ctx, block.thinking, cfg) })),
    );

    let changed = false;
    const content = (message.content as unknown[]).map((block) => {
      const hit = translated.find((item) => item.block === block);
      if (!hit?.text || hit.text === hit.block.thinking) return block;
      rememberTranslation(hit.text, hit.block.thinking);
      changed = true;
      return { ...(block as object), thinking: hit.text };
    });
    if (!changed) return;
    logLine(`translate applied: ${translated.filter((item) => item.text).length} block(s)`);
    return { message: { ...(message as object), content } as never };
  });

  // 2) 发给模型前把译文换回原文（保持上下文与签名一致）
  pi.on("context", async (event) => {
    const cfg = loadConfig();
    if (!cfg.restoreForModel) return;

    let changed = false;
    const messages = event.messages.map((message) => {
      const candidate = message as unknown as AssistantLike;
      if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return message;
      let touched = false;
      const content = (candidate.content as unknown[]).map((block) => {
        const thinking = block as ThinkingBlock;
        if (!thinking || thinking.type !== "thinking" || typeof thinking.thinking !== "string") return block;
        const original = originalForTranslated(thinking.thinking);
        if (!original) return block;
        touched = true;
        changed = true;
        return { ...(block as object), thinking: original };
      });
      return touched ? ({ ...(message as object), content } as never) : message;
    });
    if (!changed) return;
    return { messages };
  });

  pi.registerCommand("thinking-zh", {
    description:
      "思考链中文翻译（/thinking-zh [status|on|off|bilibili <2b|9b|35b>|translator bilibili|pi|model <provider/id> [等级]|thinking <等级>|prompt <文本>|test|models|restore on|off|clear-cache]）",
    getArgumentCompletions: (prefix) => {
      const candidates = [
        "status",
        "on",
        "off",
        "bilibili 2b",
        "bilibili 9b",
        "bilibili 35b",
        "translator bilibili",
        "translator pi",
        "model ",
        "thinking ",
        "prompt ",
        "test",
        "models",
        "restore on",
        "restore off",
        "clear-cache",
      ];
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
        const tokens = trimmed.slice(6).trim().split(/\s+/);
        const spec = tokens[0] ?? "";
        const level = tokens[1];
        const slash = spec.indexOf("/");
        if (slash <= 0 || slash === spec.length - 1) {
          ctx.ui.notify(
            "格式错误，请使用：/thinking-zh model <provider>/<modelId> [思考等级]",
            "warning",
          );
          return;
        }
        if (level && !(THINKING_LEVELS as readonly string[]).includes(level)) {
          ctx.ui.notify(`思考等级只能是：${THINKING_LEVELS.join(" / ")}`, "warning");
          return;
        }
        const provider = spec.slice(0, slash).trim();
        const modelId = spec.slice(slash + 1).trim();
        const exists = ctx.modelRegistry.find(provider, modelId);
        saveConfig({
          ...cfg,
          translator: "pi",
          model: { provider, modelId },
          thinkingLevel: (level as ThinkingLevel) ?? cfg.thinkingLevel,
        });
        ctx.ui.notify(
          exists
            ? `翻译器已切到 pi 模型 ${provider}/${modelId}（思考 ${level ?? cfg.thinkingLevel}）`
            : `已保存 ${provider}/${modelId}，但当前模型目录里找不到它，翻译会跳过。用 /thinking-zh models 查看可用项。`,
          exists ? "info" : "warning",
        );
        return;
      }

      if (trimmed.startsWith("thinking ")) {
        const level = trimmed.slice(9).trim();
        if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
          ctx.ui.notify(`思考等级只能是：${THINKING_LEVELS.join(" / ")}`, "warning");
          return;
        }
        saveConfig({ ...cfg, thinkingLevel: level as ThinkingLevel });
        ctx.ui.notify(`翻译请求的思考等级已设置为 ${level}`, "info");
        return;
      }

      if (trimmed === "models") {
        const lines = listConfiguredModels();
        ctx.ui.notify(
          lines.length
            ? `可用 provider/model：\n${lines.join("\n")}\n\n当前: ${cfg.model ? `${cfg.model.provider}/${cfg.model.modelId}` : "未设置"}`
            : "models.json 里没有读可用的 provider/model",
          "info",
        );
        return;
      }

      if (trimmed === "test") {
        const sample =
          "The user asked to adapt the extension to macOS. I need to check whether the global pi-web build still serves the custom thinking renderer.";
        const startedAt = Date.now();
        const out = await translateText(ctx, sample, cfg);
        const elapsed = Date.now() - startedAt;
        const target =
          cfg.translator === "bilibili"
            ? `bilibili/${cfg.bilibili.model}`
            : cfg.model
              ? `${cfg.model.provider}/${cfg.model.modelId}`
              : "未设置模型";
        ctx.ui.notify(
          out
            ? `试译成功（${elapsed}ms，${target}）\n原文: ${sample}\n译文: ${out}`
            : `试译失败（${elapsed}ms，${target}）：不可用、超时或译文不是中文`,
          out ? "info" : "error",
        );
        return;
      }

      if (trimmed.startsWith("bilibili")) {
        const arg = trimmed.slice(8).trim().toLowerCase();
        if (!arg) {
          ctx.ui.notify(
            `Index-Translate 当前: ${cfg.bilibili.model}\n用法：/thinking-zh bilibili <2b|9b|35b>\n（免费公网 API，无需 API Key）`,
            "info",
          );
          return;
        }
        const modelName = BILIBILI_MODELS[arg];
        if (!modelName) {
          ctx.ui.notify("可用值：/thinking-zh bilibili 2b | 9b | 35b", "warning");
          return;
        }
        const updated = saveConfig({ ...cfg, translator: "bilibili", bilibili: { ...cfg.bilibili, model: modelName } });
        ctx.ui.notify(`翻译器已切到 bilibili Index-Translate（${updated.bilibili.model}）`, "info");
        return;
      }

      if (trimmed === "translator bilibili" || trimmed === "translator pi") {
        const kind = trimmed.endsWith("pi") ? "pi" : "bilibili";
        const updated = saveConfig({ ...cfg, translator: kind });
        ctx.ui.notify(
          kind === "bilibili"
            ? `翻译器已切到 bilibili Index-Translate（${updated.bilibili.model}）`
            : `翻译器已切到 pi 模型${updated.model ? `（${updated.model.provider}/${updated.model.modelId}）` : "（未设置模型，需 /thinking-zh model …）"}`,
          "info",
        );
        return;
      }

      if (trimmed === "restore on" || trimmed === "restore off") {
        const updated = saveConfig({ ...cfg, restoreForModel: trimmed === "restore on" });
        ctx.ui.notify(
          `发给模型前${updated.restoreForModel ? "会" : "不会"}把译文换回原文`,
          "info",
        );
        return;
      }

      if (trimmed === "clear-cache") {
        clearCache();
        ctx.ui.notify("译文映射缓存已清空（旧会话里的译文将无法自动换回原文）", "warning");
        return;
      }

      if (trimmed.startsWith("prompt")) {
        const promptText = trimmed.slice(6).trim();
        const updated = saveConfig({ ...cfg, extraPrompt: promptText });
        ctx.ui.notify(
          updated.extraPrompt ? `附加翻译要求已更新为：${updated.extraPrompt}` : "附加翻译要求已清空",
          "info",
        );
        return;
      }

      ctx.ui.notify(
        "用法：/thinking-zh [status | on | off | bilibili <2b|9b|35b> | translator bilibili|pi | model <provider/id> [思考等级] | thinking <等级> | prompt <内容> | test | models | restore on|off | clear-cache]",
        "info",
      );
    },
  });
}
