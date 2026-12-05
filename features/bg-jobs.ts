/**
 * 后台命令看板（/jobs）
 *
 * 解决的问题：会话里用 bash 起过 `pnpm dev &` 这类常驻命令后，进程一旦脱离工具调用就
 * 没人知道它还在不在、日志在哪、该不该杀。这里把每个未结束的后台命令注册成 pi 的一个
 * widget：pi-web 底部会给每个 widget 一个可点击的 tab，展开就能看到该命令的最新输出。
 *
 * 两个来源：
 *   1. 受管（tracked）：bash 工具调用的命令若以 `&` 结尾，自动改写成把输出重定向到
 *      `~/.pi/agent/bg-jobs/<sessionId>/<id>.log`，并回显 `__PI_BG_PID__:<pid>`。
 *      能拿到 PID、退出码和完整输出。
 *   2. 收养（adopted）：定期扫描 cwd 位于本会话目录下的 dev 类进程（pnpm dev / vite /
 *      uvicorn …），覆盖「命令里已带重定向」「不是本扩展启动的」等情况。这类进程拿不到
 *      输出，只显示 PID / 端口 / 存活时长。
 *
 * 兼容性：仅 macOS / Linux 启用进程扫描；Windows 下退化为只统计受管任务。
 */

import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

export interface BgJob {
  /** 稳定 id，`j1`、`j2`… */
  id: string;
  pid: number;
  /** tab 上显示的短标签，例如 `pnpm dev` */
  label: string;
  /** 完整命令行 */
  command: string;
  cwd: string;
  startedAt: number;
  logPath?: string;
  port?: number;
  source: "tracked" | "adopted";
  status: "running" | "exited";
  exitCode?: number;
  exitedAt?: number;
  /** 实际使用的 widget key（pi-web 底部 tab 文案） */
  widgetKey?: string;
}

export interface BgJobsConfig {
  enabled: boolean;
  /** 轮询间隔：检查存活 + 刷新日志尾部 */
  tickMs: number;
  /** 扫描外部进程的间隔 */
  scanMs: number;
  /** 面板里显示多少行日志 */
  tailLines: number;
  /** 是否收养不是本扩展启动的 dev 进程 */
  adoptScan: boolean;
}

export const DEFAULT_CONFIG: BgJobsConfig = {
  enabled: true,
  tickMs: 1500,
  scanMs: 6000,
  tailLines: 18,
  adoptScan: true,
};

/** 面板里最多渲染多少行 */
const MAX_PANEL_LINES = 26;
/** 超过这个大小的日志不再读取，避免把 GB 级构建日志读进内存 */
const MAX_LOG_BYTES = 2 * 1024 * 1024;
/** 已退出任务在 tab 上保留的时间 */
const EXITED_LINGER_MS = 2_000;
/** pending 超过这个时间没等到 tool_result 就丢弃 */
const PENDING_TTL_MS = 10 * 60 * 1000;

export const PID_MARKER = "__PI_BG_PID__:";
const EXIT_MARKER = "__PI_BG_EXIT__:";
export const STATUS_KEY = "command:/jobs";
export const STATE_DIR = path.join(homedir(), ".pi", "agent", "bg-jobs");
const CONFIG_PATH = path.join(homedir(), ".pi", "agent", "bg-jobs.json");

// ---------------------------------------------------------------------------
// 纯函数（导出以便测试）
// ---------------------------------------------------------------------------

/**
 * 判断一条 bash 命令是否以单个 `&` 结尾（后台启动）；是则返回改写后的命令。
 *
 * 改写为：
 *   { ( <原命令> ); echo "__PI_BG_EXIT__:$?"; } </dev/null >>'<log>' 2>&1 &
 *   echo "__PI_BG_PID__:$!"
 *
 * 输出和退出码都落到日志，工具调用立即返回；`$!` 是后台复合命令的 PID。
 */
export function planBackgroundLaunch(
  command: string,
  options: { logPath: string },
): { rewritten: string; logPath: string } | null {
  const trimmed = command.trimEnd();
  if (!trimmed.endsWith("&")) return null;
  if (trimmed.endsWith("&&")) return null;
  if (trimmed.includes(PID_MARKER) || trimmed.includes(EXIT_MARKER)) return null;

  const body = trimmed.slice(0, -1).trimEnd();
  if (!body) return null;

  const rewritten =
    `{ ( ${body} ); echo "${EXIT_MARKER}$?"; } </dev/null >>'${options.logPath}' 2>&1 & ` +
    `echo "${PID_MARKER}$!"`;
  return { rewritten, logPath: options.logPath };
}

/** 从 bash 工具输出里取回后台任务 PID */
export function parsePidLine(output: string): number | null {
  const match = output.match(new RegExp(`${PID_MARKER}(\\d+)`));
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/** 从日志里取退出码标记 */
export function parseExitMarker(text: string): number | null {
  const match = text.match(new RegExp(`${EXIT_MARKER}(\\d+)`));
  if (!match) return null;
  const code = Number(match[1]);
  return Number.isFinite(code) ? code : null;
}

/** 日志里去掉内部标记行（退出码/pid 回显），只留真实输出 */
export function stripMarkers(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.includes(EXIT_MARKER) && !line.includes(PID_MARKER))
    .join("\n");
}

/** 去掉工具输出里的 PID 回显行，避免污染模型上下文 */
export function stripPidMarker(output: string): string {
  return output
    .split("\n")
    .filter((line) => !line.includes(PID_MARKER))
    .join("\n");
}

export interface ProcessRow {
  pid: number;
  ppid: number;
  /** 已运行毫秒数（来自 ps 的 etime） */
  elapsedMs: number;
  /** ps 的状态字段（S/R/Z/T…） */
  stat: string;
  command: string;
}

/** 解析 `ps -Ao pid=,ppid=,stat=,etime=,command=` */
export function parsePs(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      stat: match[3],
      elapsedMs: parseElapsed(match[4]),
      command: match[5],
    });
  }
  return rows;
}

/** ps 的 etime 形如 `12:34`、`1:02:03`、`2-03:04:05` */
export function parseElapsed(value: string): number {
  const [dayPart, ...rest] = value.split("-");
  const clock = rest.length > 0 ? rest.join("-") : dayPart;
  const days = rest.length > 0 ? Number(dayPart) || 0 : 0;
  const parts = clock.split(":").map((part) => Number(part) || 0);
  let seconds: number;
  if (parts.length >= 3) seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 2) seconds = parts[0] * 60 + parts[1];
  else seconds = parts[0] || 0;
  return (days * 86400 + seconds) * 1000;
}

/** 解析 `lsof -nP -iTCP -sTCP:LISTEN -Fpn`，返回 pid → 监听端口 */
export function parseListeningPorts(text: string): Map<number, number[]> {
  const result = new Map<number, number[]>();
  let current: number | null = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (line.startsWith("p")) {
      current = Number(line.slice(1)) || null;
      if (current !== null && !result.has(current)) result.set(current, []);
    } else if (line.startsWith("n") && current !== null) {
      const match = line.match(/:(\d+)$/);
      if (!match) continue;
      const port = Number(match[1]);
      const list = result.get(current) ?? [];
      if (!list.includes(port)) list.push(port);
      result.set(current, list);
    }
  }
  return result;
}

/** 解析 `lsof -a -d cwd -p 1,2 -Fpn`，返回 pid → cwd */
export function parseCwds(text: string): Map<number, string> {
  const result = new Map<number, string>();
  let current: number | null = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (line.startsWith("p")) current = Number(line.slice(1)) || null;
    else if (line.startsWith("n") && current !== null) result.set(current, line.slice(1));
  }
  return result;
}

/**
 * 解析 `lsof -a -p <pid> -d 1,2 -Ffn`：返回 pid → stdout/stderr 指向的普通文件路径。
 *
 * 被收养的外部进程拿不到启动命令里的重定向写法，但可以从它打开的文件描述符
 * 反推出日志在哪（nohup ... >/tmp/x.log 2>&1 这种）。
 * 排除 /dev/null、pipe、socket 等非普通文件。
 */
export function parseStdioLogs(text: string): Map<number, string[]> {
  const result = new Map<number, string[]>();
  let currentPid: number | null = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (line.startsWith("p")) {
      currentPid = Number(line.slice(1)) || null;
      continue;
    }
    if (line.startsWith("n") && currentPid !== null) {
      const name = line.slice(1);
      if (
        !name.startsWith("/") ||
        name === "/dev/null" ||
        name.startsWith("/dev/") ||
        name.startsWith("/System/") ||
        name.includes(" (deleted)")
      ) {
        continue;
      }
      const list = result.get(currentPid) ?? [];
      if (!list.includes(name)) list.push(name);
      result.set(currentPid, list);
    }
  }
  return result;
}

/** ps 的进程状态：真正活着（排除 zombie / 停止 / 僵死） */
export function isRunnableState(state: string): boolean {
  // Z=defunct/zombie, T=stopped, X=dead；这些都不算「后台命令还在跑」
  return !/^[ZTX]/.test(state.trim().toUpperCase());
}

/** 解析 `ps -Ao pid=,stat=,etime=`：pid → {stat, elapsedMs} */
export function parseProcStates(text: string): Map<number, { stat: string; elapsedMs: number }> {
  const result = new Map<number, { stat: string; elapsedMs: number }>();
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\S+)\s+(\S+)/);
    if (!match) continue;
    result.set(Number(match[1]), { stat: match[2], elapsedMs: parseElapsed(match[3]) });
  }
  return result;
}

/**
 * 判断一个已登记的 job 是否仍是「原来那个进程」。
 * 仅 pid 存活不够：macOS 的 zombie 仍能被 kill -0 命中，pid 也可能被复用。
 * 三重校验：pid 在 ps 里、状态可运行、实际运行时长与 startedAt 大致吻合。
 */
export function isSameLiveProcess(
  job: Pick<BgJob, "pid" | "startedAt">,
  proc: { stat: string; elapsedMs: number } | undefined,
  now = Date.now(),
): boolean {
  if (!proc || !isRunnableState(proc.stat)) return false;
  const expected = now - job.startedAt;
  // etime 精度到秒；允许 5s 误差（时钟漂移 + 取整）。pid 复用时长度差会非常大。
  return Math.abs(proc.elapsedMs - expected) < 5_000;
}

/** 形如 `3m12s` / `1h05m` / `8s` */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d${String(hours).padStart(2, "0")}h`;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

/** dev 类进程的识别规则（收养用） */
const DEV_PATTERNS: RegExp[] = [
  /\b(vite|next-server|nuxt|webpack-dev-server|nodemon|tsx\s+watch|ts-node-dev)\b/,
  /\b(pnpm|npm|yarn|bun)\s+(run\s+)?(dev|start|serve|preview)\b/,
  /\b(uvicorn|gunicorn|hypercorn|flask\s+run|manage\.py\s+runserver)\b/,
  /\b(spring-boot:run|java\s+.*-jar\s+.*\.jar)\b/,
  /\b(ng\s+serve|expo\s+start|docker[- ]compose\s+up)\b/,
  /\b(deno\s+(run\s+)?dev|air|watchexec|entr)\b/,
];

/** 明确不该出现在看板里的进程 */
const IGNORE_PATTERNS: RegExp[] = [
  /chrome-devtools-mcp/,
  /\/\.pi\/agent\//,
  /\bpi-web\b/,
  /--service=\d/,
  /\bCode Helper\b/,
  /language[- ]?server/i,
  /\b(mcp-server|eslint|prettier)\b/,
];

export function looksLikeDevServer(command: string): boolean {
  if (IGNORE_PATTERNS.some((pattern) => pattern.test(command))) return false;
  return DEV_PATTERNS.some((pattern) => pattern.test(command));
}

export interface AdoptCandidate {
  pid: number;
  command: string;
  cwd: string;
  elapsedMs: number;
  port?: number;
}

export interface AdoptContext {
  selfPid: number;
  /** 会话工作目录（已 realpath），只有 cwd 落在其下的进程才会被收养 */
  cwd: string;
  ports: Map<number, number[]>;
  cwds: Map<number, string>;
  /** 已登记过的 pid，避免重复 */
  knownPids: Set<number>;
  /** false 时只按特征粗筛（用于先算候选 pid 列表，再查 lsof） */
  filterByCwd?: boolean;
}

/**
 * 从 ps 快照里挑出可收养的 dev 进程：
 *   - 排除自身进程树、已登记 pid、忽略名单
 *   - filterByCwd 时要求 cwd 落在会话目录内（拿不到 cwd 就跳过，宁缺毋滥）
 *   - 祖先也是候选时只保留最外层：pnpm dev → vite → esbuild 只留 pnpm dev，
 *     并把子进程的监听端口提升给父进程
 */
export function pickAdoptable(rows: ProcessRow[], context: AdoptContext): AdoptCandidate[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const childrenOf = new Map<number, number[]>();
  for (const row of rows) {
    const list = childrenOf.get(row.ppid) ?? [];
    list.push(row.pid);
    childrenOf.set(row.ppid, list);
  }

  const ownTree = new Set<number>();
  const stack = [context.selfPid];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (ownTree.has(pid)) continue;
    ownTree.add(pid);
    for (const child of childrenOf.get(pid) ?? []) stack.push(child);
  }

  const candidates = rows.filter(
    (row) =>
      row.pid !== context.selfPid &&
      !ownTree.has(row.pid) &&
      !context.knownPids.has(row.pid) &&
      isRunnableState(row.stat) &&
      looksLikeDevServer(row.command),
  );
  const candidatePids = new Set(candidates.map((row) => row.pid));

  const hasCandidateAncestor = (pid: number): boolean => {
    let current = byPid.get(pid);
    for (let guard = 0; current && guard < 64; guard += 1) {
      if (candidatePids.has(current.ppid)) return true;
      current = byPid.get(current.ppid);
    }
    return false;
  };

  const portsInSubtree = (pid: number): number | undefined => {
    const seen = new Set<number>();
    const queue = [pid];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (seen.has(current)) continue;
      seen.add(current);
      const port = context.ports.get(current)?.[0];
      if (port) return port;
      for (const child of childrenOf.get(current) ?? []) queue.push(child);
    }
    return undefined;
  };

  const result: AdoptCandidate[] = [];
  for (const row of candidates) {
    const cwd = context.cwds.get(row.pid);
    if (context.filterByCwd !== false) {
      if (!cwd || !isInside(context.cwd, cwd)) continue;
    }
    if (hasCandidateAncestor(row.pid)) continue;
    result.push({
      pid: row.pid,
      command: row.command,
      cwd: cwd ?? context.cwd,
      elapsedMs: row.elapsedMs,
      port: portsInSubtree(row.pid),
    });
  }
  return result;
}

/** 从命令行猜一个短标签，例如 `pnpm dev`、`vite`、`uvicorn app:app` */
export function shortLabel(command: string): string {
  let text = command.trim();
  text = text.replace(/^[({]+\s*/, "");
  text = text.replace(/^(?:cd\s+\S+\s*&&\s*)+/, "");
  text = text.replace(/^(?:nohup|command|exec|env)\s+/g, "");
  text = text.replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, "");
  text = text.replace(/\s*\d?>>?\s*\S+.*$/, "");
  text = text.replace(/\s*\|.*$/, "");
  text = text.replace(/[)\]};&\s]+$/, "");

  // node /path/to/vite.js → vite；node /x/node_modules/.bin/vite → vite
  text = text.replace(
    /^\S*node\s+(\S+)/,
    (_match, target: string) => path.basename(target).replace(/\.(c|m)?js$/, ""),
  );

  const tokens = text
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => !token.startsWith("-"))
    .filter((token) => !token.includes("="))
    .filter((token) => !/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(token)) // 127.0.0.1:5273
    .filter((token) => !/^:\d+$/.test(token));
  if (tokens.length === 0) return "";

  const normalized = tokens.map((token) =>
    token.replace(/^\S*\/node_modules\/\.bin\//, "").replace(/^\S*\/bin\/(\w+)$/, "$1"),
  );
  const head = normalized[0];
  if (/^(pnpm|npm|yarn|bun)$/.test(head)) {
    const sub = normalized
      .slice(1)
      .find((token) => /^(run|dev|start|serve|preview|watch)(:.*)?$/.test(token));
    return sub ? `${head} ${sub}` : head;
  }
  if (/^(docker|docker-compose)$/.test(head)) {
    const sub = normalized.slice(1).find((token) => /^(compose|up|run)$/.test(token));
    return sub ? `${head} ${sub}` : head;
  }
  if (head === "sh" || head === "bash" || head === "zsh") {
    return normalized.slice(1, 4).join(" ") || head;
  }
  return normalized.slice(0, 2).join(" ");
}

/** 去掉 ANSI 转义，避免 widget 里出现乱码 */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/** 取文本最后 n 行 */
export function tailLines(text: string, count: number): string[] {
  const lines = stripAnsi(text).replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines
    .slice(Math.max(0, lines.length - count))
    .map((line) => (line.length > 300 ? `${line.slice(0, 299)}…` : line));
}

// ---------------------------------------------------------------------------
// 运行期工具
// ---------------------------------------------------------------------------

function run(cmd: string, args: string[], timeout = 4000): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 << 20, encoding: "utf8" }, (error, stdout) => {
      resolve(stdout ?? (error ? "" : ""));
    });
  });
}

async function realpathSafe(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return target;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 读取日志尾部；文件不存在或过大时返回空串 */
async function readLogTail(logPath: string, bytes = 64 * 1024): Promise<string> {
  try {
    const stat = await fs.stat(logPath);
    if (stat.size === 0 || stat.size > MAX_LOG_BYTES) return "";
    const start = Math.max(0, stat.size - bytes);
    const handle = await fs.open(logPath, "r");
    try {
      const buffer = Buffer.alloc(stat.size - start);
      await handle.read(buffer, 0, buffer.length, start);
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// 看板
// ---------------------------------------------------------------------------

export interface BgJobsUi {
  setStatus(key: string, text: string | undefined): void;
  setWidget(key: string, lines: string[] | undefined): void;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

interface PendingLaunch {
  command: string;
  logPath: string;
  id: string;
  startedAt: number;
  cwd: string;
}

export class BgJobsBoard {
  readonly jobs = new Map<string, BgJob>();
  private pending = new Map<string, PendingLaunch>();
  private published = new Map<string, string>();
  private counter = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastScanAt = 0;
  private lastStatus: string | undefined;
  private disposed = false;
  private readonly config: BgJobsConfig;
  private readonly ui: BgJobsUi;
  private readonly cwd: string;
  private readonly stateDir: string;
  private readonly logDir: string;
  private realCwd: string;
  private realCwdCache = new Map<string, string>();
  private logDirReady = false;
  readonly sessionId: string;

  constructor(
    config: BgJobsConfig,
    ui: BgJobsUi,
    cwd: string,
    sessionId: string,
    stateDir: string,
  ) {
    this.config = config;
    this.ui = ui;
    this.cwd = cwd;
    this.sessionId = sessionId;
    this.stateDir = stateDir;
    this.logDir = path.join(stateDir, sessionId);
    this.realCwd = cwd;
  }

  get stateFile(): string {
    return path.join(this.stateDir, `${this.sessionId}.json`);
  }

  // ---- 生命周期 ---------------------------------------------------------

  async start(): Promise<void> {
    this.realCwd = await realpathSafe(this.cwd);
    await this.restore();
    this.timer = setInterval(() => {
      void this.refresh().catch(() => undefined);
    }, this.config.tickMs);
    this.timer.unref?.();
    await this.refresh();
  }

  stop(): void {
    this.disposed = true;
    void fs.rmdir(this.logDir).catch(() => undefined);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const key of this.published.keys()) this.ui.setWidget(key, undefined);
    this.published.clear();
    this.ui.setStatus(STATUS_KEY, undefined);
    void this.persist();
  }

  // ---- 入口：bash 工具调用 ----------------------------------------------

  /** 若命令以 `&` 结尾则接管，返回改写后的命令；否则返回 null */
  interceptToolCall(toolCallId: string, command: string): string | null {
    if (!this.config.enabled) return null;
    const id = this.nextId();
    const plan = planBackgroundLaunch(command, {
      logPath: path.join(this.logDir, `${id}.log`),
    });
    // 首次接管时才建目录，避免每个会话都留一个空目录
    if (plan && !this.logDirReady) {
      this.logDirReady = true;
      try {
        mkdirSync(this.logDir, { recursive: true });
      } catch {
        /* 建不了目录就让命令自己失败，不阻断工具调用 */
      }
    }
    if (!plan) return null;
    this.pending.set(toolCallId, {
      command,
      logPath: plan.logPath,
      id,
      startedAt: Date.now(),
      cwd: this.cwd,
    });
    return plan.rewritten;
  }

  /** 从工具输出里取出 PID 并登记 */
  completeToolCall(toolCallId: string, output: string): BgJob | undefined {
    const pending = this.pending.get(toolCallId);
    if (!pending) return undefined;
    this.pending.delete(toolCallId);
    const pid = parsePidLine(output);
    if (!pid) return undefined;
    const job = this.register({
      id: pending.id,
      pid,
      label: shortLabel(pending.command) || `pid ${pid}`,
      command: pending.command,
      cwd: pending.cwd,
      startedAt: pending.startedAt,
      logPath: pending.logPath,
      source: "tracked",
    });
    void this.refresh();
    return job;
  }

  /** 查询 pending（测试与调试用） */
  pendingFor(toolCallId: string): PendingLaunch | undefined {
    return this.pending.get(toolCallId);
  }

  // ---- 登记 / 清理 ------------------------------------------------------

  private nextId(): string {
    this.counter += 1;
    return `j${this.counter}`;
  }

  register(input: Omit<BgJob, "status" | "widgetKey">): BgJob {
    const existing = this.byPid(input.pid);
    if (existing) return existing;
    const job: BgJob = { ...input, status: "running" };
    job.widgetKey = this.widgetKeyFor(job);
    this.jobs.set(job.id, job);
    return job;
  }

  byPid(pid: number): BgJob | undefined {
    for (const job of this.jobs.values()) if (job.pid === pid) return job;
    return undefined;
  }

  all(): BgJob[] {
    return Array.from(this.jobs.values()).sort((a, b) => a.startedAt - b.startedAt);
  }

  running(): BgJob[] {
    return this.all().filter((job) => job.status === "running");
  }

  private widgetKeyFor(job: BgJob): string {
    let base = job.label || `pid ${job.pid}`;
    if (job.port) base = `${base} :${job.port}`;
    if (base.length > 22) base = `${base.slice(0, 21)}…`;
    const dot =
      job.status === "running"
        ? "●"
        : job.exitCode === 0
          ? "✓"
          : job.exitCode === undefined
            ? "◦"
            : "✗";
    let key = `${dot} ${base}`;
    let suffix = 2;
    const occupied = new Set(
      Array.from(this.jobs.values())
        .filter((other) => other.id !== job.id)
        .map((other) => other.widgetKey),
    );
    while (occupied.has(key)) key = `${dot} ${base} #${suffix++}`;
    return key;
  }

  private drop(job: BgJob): void {
    if (job.widgetKey) {
      this.ui.setWidget(job.widgetKey, undefined);
      this.published.delete(job.widgetKey);
    }
    this.jobs.delete(job.id);
    // 只删自己写的日志；收养任务的日志是用户自己的（如 /private/tmp/bi-dev.log），绝不能删
    if (job.source === "tracked" && job.logPath) {
      void fs.rm(job.logPath, { force: true }).catch(() => undefined);
    }
  }

  /**
   * 批量探测 pid 的 stdout/stderr 日志文件（外部进程的输出回溯）。
   * 只探测还在运行的 pid；失败时静默返回空。
   */
  private async probeLogs(pids: number[]): Promise<Map<number, string>> {
    const result = new Map<number, string>();
    const alive = pids.filter((pid) => isAlive(pid));
    if (alive.length === 0) return result;
    const text = await run("lsof", ["-a", "-p", alive.join(","), "-d", "1,2", "-Ffn"]);
    for (const [pid, paths] of parseStdioLogs(text)) {
      if (paths.length > 0) result.set(pid, paths[0]);
    }
    return result;
  }

  // ---- 刷新循环 ---------------------------------------------------------

  async refresh(): Promise<void> {
    if (this.disposed) return;

    const now = Date.now();

    // 1. 存活检测 + 退出状态
    //    用 ps 批量取真实状态：kill(pid,0) 会把 zombie 和 pid 复用误判为「还在跑」，
    //    必须同时校验 stat 和 etime 才能及时发现后台命令已经停止。
    const jobPids = Array.from(this.jobs.values())
      .filter((job) => job.status === "running")
      .map((job) => job.pid);
    let procStates = new Map<number, { stat: string; elapsedMs: number }>();
    if (jobPids.length > 0) {
      procStates = parseProcStates(
        await run("ps", ["-o", "pid=,stat=,etime=", "-p", jobPids.join(",")]),
      );
    }
    for (const job of Array.from(this.jobs.values())) {
      if (job.status === "running" && !isSameLiveProcess(job, procStates.get(job.pid), now)) {
        job.status = "exited";
        job.exitedAt = now;
        job.exitCode = await this.detectExitCode(job);
        this.rekey(job);
      }
      if (job.status === "exited" && now - (job.exitedAt ?? 0) > EXITED_LINGER_MS) {
        this.drop(job);
      }
    }

    // 2. 清理超时的 pending（命令被中断/没回显 PID）
    for (const [id, pending] of Array.from(this.pending.entries())) {
      if (now - pending.startedAt > PENDING_TTL_MS) this.pending.delete(id);
    }

    // 3. 定期扫描外部 dev 进程
    if (this.config.adoptScan && now - this.lastScanAt >= this.config.scanMs) {
      this.lastScanAt = now;
      await this.scanProcesses();
    }

    // 4. 补全收养任务的日志路径（含刚恢复的旧会话：pid 还在就能探测到）
    const needLog = this.all().filter(
      (job) => job.source === "adopted" && !job.logPath && job.status === "running",
    );
    if (needLog.length > 0) {
      const logs = await this.probeLogs(needLog.map((job) => job.pid));
      for (const job of needLog) {
        const logPath = logs.get(job.pid);
        if (logPath) job.logPath = logPath;
      }
    }

    await this.publish();
    await this.persist();
  }

  /** 状态变化后换一个 tab（● → ✓/✗） */
  private rekey(job: BgJob): void {
    if (job.widgetKey) {
      this.ui.setWidget(job.widgetKey, undefined);
      this.published.delete(job.widgetKey);
    }
    job.widgetKey = this.widgetKeyFor(job);
  }

  private async detectExitCode(job: BgJob): Promise<number | undefined> {
    if (!job.logPath) return undefined;
    return parseExitMarker(await readLogTail(job.logPath)) ?? undefined;
  }

  /** 已登记的收养任务若互为父子，只保留最外层（pnpm dev → vite 只留 pnpm） */
  private dedupeAdopted(rows: ProcessRow[]): void {
    const parentOf = new Map(rows.map((row) => [row.pid, row.ppid]));
    const adopted = this.all().filter((job) => job.source === "adopted");
    const adoptedPids = new Set(adopted.map((job) => job.pid));
    for (const job of adopted) {
      let current = parentOf.get(job.pid);
      for (let guard = 0; current && guard < 64; guard += 1) {
        if (adoptedPids.has(current)) {
          this.drop(job);
          break;
        }
        current = parentOf.get(current);
      }
    }
  }

  private async scanProcesses(): Promise<void> {
    if (process.platform === "win32") return;
    const rows = parsePs(await run("ps", ["-Ao", "pid=,ppid=,stat=,etime=,command="]));
    if (rows.length === 0) return;

    this.dedupeAdopted(rows);
    const knownPids = new Set(Array.from(this.jobs.values()).map((job) => job.pid));
    const rough = pickAdoptable(rows, {
      selfPid: process.pid,
      cwd: this.realCwd,
      knownPids,
      cwds: new Map(),
      ports: new Map(),
      filterByCwd: false,
    });
    if (rough.length === 0) return;

    const ports = parseListeningPorts(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]));
    const pidList = rough.map((row) => row.pid).join(",");
    const cwds = parseCwds(await run("lsof", ["-a", "-d", "cwd", "-p", pidList, "-Fpn"]));

    // lsof 返回的是解析过符号链接的真实路径（/tmp → /private/tmp），先归一化再比较
    const realCwds = new Map<number, string>();
    for (const [pid, cwd] of cwds) realCwds.set(pid, await this.realpathCached(cwd));

    const finalCandidates = pickAdoptable(rows, {
      selfPid: process.pid,
      cwd: this.realCwd,
      knownPids,
      cwds: realCwds,
      ports,
      filterByCwd: true,
    });
    // 一次性探测所有新候选的 stdout/stderr 日志文件
    const logs = await this.probeLogs(finalCandidates.map((item) => item.pid));
    for (const candidate of finalCandidates) {
      this.register({
        id: this.nextId(),
        pid: candidate.pid,
        label: shortLabel(candidate.command) || `pid ${candidate.pid}`,
        command: candidate.command,
        cwd: candidate.cwd,
        startedAt: Date.now() - candidate.elapsedMs,
        port: candidate.port,
        logPath: logs.get(candidate.pid),
        source: "adopted",
      });
    }
  }

  private async realpathCached(target: string): Promise<string> {
    const cached = this.realCwdCache.get(target);
    if (cached) return cached;
    const resolved = await realpathSafe(target);
    this.realCwdCache.set(target, resolved);
    return resolved;
  }

  // ---- UI ---------------------------------------------------------------

  private async publish(): Promise<void> {
    const active = new Set<string>();
    for (const job of this.all()) {
      const key = job.widgetKey;
      if (!key) continue;
      active.add(key);
      const lines = await this.renderJob(job);
      const fingerprint = lines.join("\u0000");
      if (this.published.get(key) !== fingerprint) {
        this.ui.setWidget(key, lines);
        this.published.set(key, fingerprint);
      }
    }
    for (const key of Array.from(this.published.keys())) {
      if (active.has(key)) continue;
      this.ui.setWidget(key, undefined);
      this.published.delete(key);
    }

    const running = this.running();
    const status =
      running.length === 0
        ? undefined
        : `▶ ${running.length} 个后台命令 · ${running
            .slice(0, 3)
            .map((job) => job.label)
            .join(" · ")}`;
    if (status !== this.lastStatus) {
      this.ui.setStatus(STATUS_KEY, status);
      this.lastStatus = status;
    }
  }

  private async renderJob(job: BgJob): Promise<string[]> {
    const lived = (job.status === "exited" ? job.exitedAt ?? Date.now() : Date.now()) - job.startedAt;
    const portText = job.port ? ` · http://127.0.0.1:${job.port}` : "";
    const stateText =
      job.status === "running"
        ? `运行中 ${formatDuration(lived)}`
        : `已退出${job.exitCode === undefined ? "" : ` code=${job.exitCode}`} · 存活 ${formatDuration(lived)}`;

    const head = [
      `#${job.id} ${stripAnsi(job.command).trim()}`,
      `pid ${job.pid} · ${stateText}${portText}`,
    ];
    if (job.source === "adopted") {
      head.push(
        job.logPath
          ? `外部启动 · 日志 ${job.logPath}`
          : `外部启动（找不到输出文件）· ${job.cwd}`,
      );
    } else if (job.logPath) {
      head.push(`日志 ${job.logPath}`);
    }
    head.push("─".repeat(20));

    let body: string[];
    if (job.logPath) {
      const text = stripMarkers(await readLogTail(job.logPath));
      body = text.trim() ? tailLines(text, this.config.tailLines) : ["(暂无输出)"];
    } else {
      body = [
        "输出未捕获：该进程不是本扩展启动的，也没重定向到文件。",
        `结束它：/jobs kill ${job.id}`,
      ];
    }
    return [...head, ...body].slice(0, MAX_PANEL_LINES);
  }

  // ---- 命令 -------------------------------------------------------------

  find(idOrPid: string): BgJob | undefined {
    const key = idOrPid.replace(/^#/, "");
    const byId = this.jobs.get(key);
    if (byId) return byId;
    const pid = Number(key);
    return Number.isFinite(pid) ? this.byPid(pid) : undefined;
  }

  async describe(idOrPid?: string): Promise<string> {
    if (!idOrPid) {
      const running = this.running();
      const exited = this.all().filter((job) => job.status === "exited");
      if (running.length === 0 && exited.length === 0) return "当前没有登记在案的后台命令。";
      const lines = [`后台命令：${running.length} 个运行中 · ${exited.length} 个刚退出`];
      for (const job of this.all()) {
        const state = job.status === "running" ? "运行中" : `退出 code=${job.exitCode ?? "?"}`;
        const port = job.port ? ` :${job.port}` : "";
        lines.push(
          `#${job.id} ${job.label}${port} · ${state} · pid ${job.pid} · ${formatDuration(
            Date.now() - job.startedAt,
          )} · ${job.source === "tracked" ? "日志已捕获" : "外部进程"}`,
        );
      }
      lines.push("用法：/jobs <编号> 看输出 · /jobs kill <编号> 结束 · /jobs clean 清理已退出");
      return lines.join("\n");
    }

    const job = this.find(idOrPid);
    if (!job) return `找不到后台命令 ${idOrPid}`;
    const lines = await this.renderJob(job);
    if (!job.logPath) return lines.join("\n");
    const text = stripMarkers(await readLogTail(job.logPath));
    const body = text.trim() ? tailLines(text, 60) : ["(暂无输出)"];
    return [...lines.slice(0, 3), "─".repeat(20), ...body].join("\n");
  }

  async kill(idOrPid: string): Promise<string> {
    const job = this.find(idOrPid);
    if (!job) return `找不到后台命令 ${idOrPid}`;
    if (job.status !== "running") {
      this.drop(job);
      return `#${job.id} 已经退出，已从看板移除。`;
    }
    const targets = await collectTree(job.pid);
    for (const pid of targets) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* 已退出 */
      }
    }
    await sleep(1200);
    for (const pid of targets) {
      if (!isAlive(pid)) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
    job.status = "exited";
    job.exitedAt = Date.now();
    job.exitCode = await this.detectExitCode(job);
    this.rekey(job);
    await this.refresh();
    return `已结束 #${job.id} ${job.label}（${targets.length} 个进程）`;
  }

  clean(): string {
    const exited = this.all().filter((job) => job.status === "exited");
    for (const job of exited) {
      this.drop(job);
      if (job.logPath) void fs.rm(job.logPath, { force: true }).catch(() => undefined);
    }
    void this.refresh();
    return exited.length === 0 ? "没有已退出的后台命令。" : `已清理 ${exited.length} 个已退出任务。`;
  }

  // ---- 持久化 -----------------------------------------------------------

  private async persist(): Promise<void> {
    if (this.jobs.size === 0) {
      await fs.rm(this.stateFile, { force: true }).catch(() => undefined);
      return;
    }
    try {
      await fs.writeFile(
        this.stateFile,
        JSON.stringify({ sessionId: this.sessionId, cwd: this.cwd, jobs: this.all() }, null, 2),
        "utf8",
      );
    } catch {
      /* 状态文件只是锦上添花 */
    }
  }

  private async restore(): Promise<void> {
    try {
      const raw = await fs.readFile(this.stateFile, "utf8");
      const parsed = JSON.parse(raw) as { jobs?: BgJob[] };
      // 一次性取真实进程状态：zombie / pid 复用都要在恢复时就识别出来
      const pids = (parsed.jobs ?? [])
        .filter((job) => job?.status === "running" && job?.pid)
        .map((job) => job.pid);
      const states = pids.length > 0
        ? parseProcStates(await run("ps", ["-o", "pid=,stat=,etime=", "-p", pids.join(",")]))
        : new Map<number, { stat: string; elapsedMs: number }>();
      const now = Date.now();
      for (const job of parsed.jobs ?? []) {
        if (!job?.pid) continue;
        // 已退出且已超过停留时间的任务不再恢复
        if (job.status === "exited" && now - (job.exitedAt ?? 0) > EXITED_LINGER_MS) continue;
        const restored: BgJob = {
          ...job,
          status:
            job.status === "running" && isSameLiveProcess(job, states.get(job.pid), now)
              ? "running"
              : "exited",
        };
        if (restored.status === "exited") restored.exitedAt = restored.exitedAt ?? now;
        this.jobs.set(restored.id, restored);
        const numericId = Number(restored.id.replace(/^j/, ""));
        if (Number.isFinite(numericId)) this.counter = Math.max(this.counter, numericId);
      }
      for (const job of this.all()) {
        job.widgetKey = this.widgetKeyFor(job);
      }
    } catch {
      /* 首次运行没有状态文件 */
    }
  }
}

function isInside(parent: string, child: string): boolean {
  const normalized = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child === parent || child.startsWith(normalized);
}

/** 收集 pid 及其所有后代（先叶子后父节点） */
export async function collectTree(pid: number): Promise<number[]> {
  const psText = await run("ps", ["-Ao", "pid=,ppid="]);
  const children = new Map<number, number[]>();
  for (const line of psText.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
    if (!match) continue;
    const child = Number(match[1]);
    const parent = Number(match[2]);
    const list = children.get(parent) ?? [];
    list.push(child);
    children.set(parent, list);
  }
  const result: number[] = [];
  const stack = [pid];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (result.includes(current)) continue;
    result.push(current);
    for (const child of children.get(current) ?? []) stack.push(child);
  }
  return result.reverse();
}

// ---------------------------------------------------------------------------
// 装配
// ---------------------------------------------------------------------------

export function loadConfig(configPath = CONFIG_PATH): BgJobsConfig {
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<BgJobsConfig>;
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function sessionKey(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager.getSessionId() || "unknown";
  } catch {
    return "unknown";
  }
}

export function bgJobsExtension(pi: ExtensionAPI): void {
  let board: BgJobsBoard | undefined;

  pi.on("session_start", async (_event, ctx) => {
    // 同一进程可能因 reload / resume 再次触发，先收掉旧看板，避免两个定时器互相覆盖
    board?.stop();
    board = undefined;
    if (process.env.PI_BG_JOBS_DISABLED === "1") return;
    const config = loadConfig();
    if (!config.enabled) return;

    const ui: BgJobsUi = {
      setStatus: (key, text) => {
        if (ctx.hasUI) ctx.ui.setStatus(key, text);
      },
      setWidget: (key, lines) => {
        if (ctx.hasUI) ctx.ui.setWidget(key, lines, { placement: "aboveEditor" });
      },
      notify: (message, type) => {
        if (ctx.hasUI) ctx.ui.notify(message, type);
      },
    };
    board = new BgJobsBoard(config, ui, ctx.cwd, sessionKey(ctx), STATE_DIR);
    await board.start();
  });

  pi.on("session_shutdown", () => {
    board?.stop();
    board = undefined;
  });

  pi.on("tool_call", (event) => {
    if (!board || event.toolName !== "bash") return;
    const input = event.input as { command?: unknown };
    if (typeof input.command !== "string") return;
    const rewritten = board.interceptToolCall(event.toolCallId, input.command);
    if (rewritten) input.command = rewritten;
  });

  pi.on("tool_result", (event) => {
    if (!board || event.toolName !== "bash") return;
    if (!event.input || typeof event.input.command !== "string") return;
    if (!board.pendingFor(event.toolCallId)) return;
    const text = event.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const job = board.completeToolCall(event.toolCallId, text);
    const cleaned = stripPidMarker(text);
    if (!job || cleaned === text) return;
    return {
      content: event.content.map((part) =>
        part.type === "text" ? { type: "text" as const, text: stripPidMarker(part.text) } : part,
      ),
    };
  });

  pi.registerCommand("jobs", {
    description: "查看 / 结束本会话登记的后台命令（pnpm dev 等）",
    handler: async (args, ctx) => {
      if (!board) {
        ctx.ui.notify("后台命令看板未启动（可能被禁用）。", "warning");
        return;
      }
      const [sub, target] = args.trim().split(/\s+/).filter(Boolean);

      if (sub === "clean") {
        ctx.ui.notify(board.clean(), "info");
        return;
      }
      if (sub === "kill" && target) {
        const job = board.find(target);
        if (!job) {
          ctx.ui.notify(`找不到后台命令 ${target}`, "error");
          return;
        }
        if (ctx.hasUI) {
          const ok = await ctx.ui.confirm(
            "结束后台命令",
            `结束 #${job.id} ${job.label}（pid ${job.pid}）及其子进程？`,
          );
          if (!ok) return;
        }
        ctx.ui.notify(await board.kill(target), "info");
        return;
      }
      ctx.ui.notify(await board.describe(target), "info");
    },
  });
}
