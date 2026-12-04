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
│   └── usage-report-server.ts       # 独立后台 HTTP 服务（127.0.0.1:30142）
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

## 历史说明

旧版本依赖 `F:\code\pi-web` 的定制前端来渲染「中文 / 原文」切换，那套只在 Windows 开发机上存在。
macOS 版本改为扩展内翻译，`scripts/sync-to-global.mjs`（指向 `F:\code\pi-web`）已无用途，保留仅供参考。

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
