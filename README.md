# pi-personal（包名 `pi-thinking-zh`）

自用 Pi 扩展合集，源码通过 `~/.pi/agent/settings.json` 的 `packages` 加载：

```json
"packages": ["/Users/ymj/.pi/pi-packages/pi-personal"]
```

## 目录结构

```
~/.pi/pi-packages/pi-personal
├── extension.ts                     # 入口：装配各功能
├── features/
│   ├── thinking-zh.ts               # 思考链自动译中（/thinking-zh）
│   ├── usage-report.ts              # /usage-report 用量看板生成 + 服务拉起
│   ├── usage-report-server.ts       # 独立后台 HTTP 服务（127.0.0.1:30142）
│   └── bg-jobs.ts                   # 后台命令看板（/jobs）
├── tests/
│   └── bg-jobs.test.ts              # node --test（Node 24 原生跑 TS）
└── scripts/
    └── sync-to-global.mjs           # （Windows 遗留）同步定制 pi-web 构建，macOS 用不到
```

## 功能与斜杠命令

### 1. `/thinking-zh` —— 思考链自动译中

**不依赖任何定制前端**：翻译在扩展里完成，写回消息本体，所以 Pi Web、TUI、落盘会话看到的都是中文。

两种翻译后端（`translator` 字段）：

| 后端 | 说明 | 实测延迟 |
| --- | --- | --- |
| `bilibili`（默认） | B站 Index-Translate 免费公网 API，兼容 OpenAI 规范，无需 API Key | 短句 0.5–1.5s；2600 字分块约 6s |
| `pi` | 用 `models.json` 里配置的任意 provider 模型 | 取决于模型，hy4flash-free + high 约 4–6s |

工作机制：

| 阶段 | 行为 |
| --- | --- |
| `message_end` | assistant 消息里的 thinking 块若不是中文，用配置模型翻译后写回消息 |
| `context` | 发给模型前把译文换回原文，避免污染上下文、破坏 `thinkingSignature` |
| 落盘 | 译文↔原文映射写入 `~/.pi/agent/thinking-zh-cache.jsonl`，旧会话重开仍可还原 |

命令：

- `/thinking-zh` 或 `/thinking-zh status`：查看开关、翻译器、缓存条数
- `/thinking-zh on|off`：开关自动翻译
- `/thinking-zh bilibili <2b|9b|35b>`：切换 Index-Translate 模型（默认 35b；2b 最快、9b 均衡）
- `/thinking-zh translator bilibili|pi`：切换翻译后端
- `/thinking-zh model <provider>/<modelId> [思考等级]`：切到 pi 模型并指定思考等级（例：`/thinking-zh model huawei-252/workbuddy/hy4flash-free high`）
- `/thinking-zh thinking <等级>`：只改 pi 模式的思考等级（`off` / `low` / `medium` / `high` / `xhigh` / `max`，模型不支持则忽略）
- `/thinking-zh models`：列出 `models.json` 里配置的 provider/model
- `/thinking-zh test`：用当前翻译器试译一句，返回耗时与结果
- `/thinking-zh prompt <内容>`：追加翻译要求（会作为【注意】约束传给两个后端）
- `/thinking-zh restore on|off`：是否在发给模型前换回原文（默认 on）
- `/thinking-zh clear-cache`：清空译文映射缓存

配置文件：`~/.pi/agent/thinking-zh.json`

```json
{
  "enabled": true,
  "translator": "bilibili",
  "bilibili": {
    "baseUrl": "https://index-translate.bilibili.com/v1",
    "model": "Index-Translate-35B-A3B",
    "targetLang": "zh"
  },
  "model": { "provider": "huawei-252", "modelId": "workbuddy/hy4flash-free" },
  "thinkingLevel": "high",
  "extraPrompt": "",
  "timeoutMs": 45000,
  "maxChars": 12000,
  "restoreForModel": true
}
```

`model` / `thinkingLevel` 只在 `translator: "pi"` 时生效。

行为边界：

- 已是中文的思考块直接跳过（按 CJK 字符占比判断）。
- 单块超过 `maxChars`、翻译超时或报错 → 保留原文，不影响本轮回答。
- bilibili 后端必须分块：单次输入超过约 2000 字符会触发网关 30s 超时，插件按 900 字符切块、3 并发，任何一块失败就整块保留原文。
- bilibili 是免费公网服务，可能限流或变更；失败时自动保持原文，不会阻塞回答。
- 翻译在消息结束时同步执行，每条带思考的消息会增加 1–8 秒。
- `extraPrompt` 会作为约束传给翻译器；若写了「浓缩」「不要逐句直译」这类规则，译文会压缩而不是直译。

### 2. `/usage-report` —— Token 用量看板

- 扫描 `~/.pi/agent/sessions/**/*.jsonl`，聚合所有会话的 assistant 用量
- 拉起后台服务 `http://127.0.0.1:30142/`（detached，空闲 10 分钟退出；`PI_USAGE_REPORT_PORT` 可覆盖）
- 页面包含按模型堆叠柱状图 / 折线图、模型汇总表、20 周热力图、请求明细（搜索 / 排序 / 分页 / 导出 CSV）

### 3. `/jobs` —— 后台命令看板

解决「起过 `pnpm dev &`，过一会儿就不知道它还在不在、日志在哪」的问题。

**pi-web 底部每个未结束的后台命令是一个可点击 tab**（pi 的 widget，key 就是 tab 文案），
点开显示命令、PID、端口、日志路径和最近 18 行输出；全部结束后 tab 消失。
底部状态条同时有一个 `▶ N 个后台命令` 按钮，点一下等于执行 `/jobs`。

| 来源 | 能拿到什么 | 说明 |
| --- | --- | --- |
| 受管（tracked） | PID、退出码、完整输出 | bash 工具里以 `&` 结尾的命令会被自动改写：输出重定向到 `~/.pi/agent/bg-jobs/<sessionId>/<id>.log` 并回显 PID |
| 收养（adopted） | PID、监听端口、cwd、存活时长、**日志**（当进程有重定向到文件时） | 每 6s 扫描 `ps` + `lsof`，收养 cwd 在本会话目录下的 dev 类进程（pnpm/npm/yarn/bun dev、vite、next、uvicorn、spring-boot:run…）；再用 `lsof -d 1,2` 探测 stdout/stderr 指向的日志文件，读到什么就显示什么 |

命令：

- `/jobs`：列出所有已登记任务（运行中 + 刚退出）
- `/jobs 1`：看 1 号任务的最近输出
- `/jobs kill 1`：结束该任务及其整棵子进程树（会弹确认）
- `/jobs clean`：清掉已退出任务和它们的日志文件

配置：`~/.pi/agent/bg-jobs.json`（不存在时用默认值）

```json
{
  "enabled": true,
  "tickMs": 1500,
  "scanMs": 6000,
  "tailLines": 18,
  "adoptScan": true
}
```

行为边界：

- 已退出任务在 tab 上停留约 4s（`✓`/`✗`/`◦` + 退出码）后自动移除，实测 kill 后 2s 变 `◦`、4s 内 tab 消失。**受管任务的日志会被删除；收养任务读的是用户自己的日志文件，永远不会删。**
- pnpm → vite → esbuild 这类父子链只显示最外层一个 tab（新扫描和已登记任务都会去重）。
- 收养进程若没有把输出重定向到文件（stdout 接 /dev/null 或 pipe），面板只能显示「找不到输出文件」，这类输出无从回溯。
- 收养只认「cwd 落在会话目录内」的进程，拿不到 cwd 就不收养，避免误杀别人的进程；
  子进程交给父进程代表（`pnpm dev → vite → esbuild` 只显示一条，端口从子进程提上来）。
- 存活检测每 1.5s 用 `ps -o pid,stat,etime -p ...` 校验一次：**zombie（`<defunct>`）、stopped、pid 复用一律判为已退出**（旧的 `kill(pid,0)` 会把 zombie 和复用 pid 误判为还在跑，导致 tab 永不消失）。
- pi-web 的 widget 状态靠 `/api/agent/<id>` 同步，**tab 内容延迟最多 15s** 刷新，不是实时 tail。
- 受管改写只处理「以单个 `&` 结尾」的命令；`(pnpm dev >/tmp/x.log 2>&1 &)` 这类带括号/重定向的写法走收养，
  所以看得到端口但没有输出。
- Windows 下不做进程扫描，只统计受管任务。
- 状态条按钮用的是 pi-web 的 `command:<斜杠命令>` 约定：`setStatus` 的 key 写成 `command:/jobs`，
  pi-web 会把它渲染成可点击的按钮；TUI 里只是普通状态文本。

## 历史说明

旧版本依赖 `F:\code\pi-web` 的定制前端来渲染「中文 / 原文」切换，那套只在 Windows 开发机上存在。
macOS 版本改为扩展内翻译，`scripts/sync-to-global.mjs`（指向 `F:\code\pi-web`）已无用途，保留仅供参考。

## 测试

```bash
cd ~/.pi/pi-packages/pi-personal
node --test tests/*.test.ts      # 需要 Node >= 22.18（原生类型剥离）
```

## 修改后如何生效

扩展在会话创建时加载：改动 `features/*.ts` 后，**新建会话**即生效；已开着的旧会话需点「设置 → 插件 → 重新加载会话」或重启 pi-web。

## 排障日志

翻译失败不再静默：所有决策和失败原因写入 `~/.pi/agent/thinking-zh.log`（超过 512KB 自动清空）。

```bash
tail -20 ~/.pi/agent/thinking-zh.log
```

常见行：

- `session_start v1.3.1 translator=bilibili model=...` —— 说明该会话已加载新代码
- `skip message_end: N thinking block(s), none eligible (...)` —— 都已中文或超长，按设计跳过
- `ok bilibili: 1200 chars, 2 chunks, 3100ms` —— 翻译成功
- `fail bilibili: 5955 chars, 7 chunks, 28000ms, chunk 3 (...): timeout` —— 分块超时，整块保留原文
- `fail pi: ...` —— 使用 pi 模型后端时的失败原因

**没有 `session_start` 行 = 该会话还在用旧代码**（扩展在会话启动时加载，运行中的会话不会热更新），重新加载会话即可。
