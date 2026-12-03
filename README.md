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

工作机制：

| 阶段 | 行为 |
| --- | --- |
| `message_end` | assistant 消息里的 thinking 块若不是中文，用配置模型翻译后写回消息 |
| `context` | 发给模型前把译文换回原文，避免污染上下文、破坏 `thinkingSignature` |
| 落盘 | 译文↔原文映射写入 `~/.pi/agent/thinking-zh-cache.jsonl`，旧会话重开仍可还原 |

命令：

- `/thinking-zh` 或 `/thinking-zh status`：查看开关、模型、缓存条数
- `/thinking-zh on|off`：开关自动翻译
- `/thinking-zh model <provider>/<modelId> [思考等级]`：切换翻译模型（例：`/thinking-zh model huawei-252/workbuddy/hy4flash-free high`）
- `/thinking-zh thinking <等级>`：只改翻译请求的思考等级（`off` / `low` / `medium` / `high` / `xhigh` / `max`，模型不支持则自动忽略）
- `/thinking-zh models`：列出 `models.json` 里配置的 provider/model
- `/thinking-zh test`：用当前模型试译一句，返回耗时与结果
- `/thinking-zh prompt <内容>`：追加翻译要求（默认提示词已要求保留 Markdown、代码与路径）
- `/thinking-zh restore on|off`：是否在发给模型前换回原文（默认 on）
- `/thinking-zh clear-cache`：清空译文映射缓存

配置文件：`~/.pi/agent/thinking-zh.json`

```json
{
  "enabled": true,
  "model": { "provider": "huawei-252", "modelId": "workbuddy/hy4flash-free" },
  "thinkingLevel": "high",
  "extraPrompt": "",
  "timeoutMs": 45000,
  "maxChars": 12000,
  "restoreForModel": true
}
```

行为边界：

- 已是中文的思考块直接跳过（按 CJK 字符占比判断）。
- 单块超过 `maxChars` 或翻译超时/报错 → 保留原文，不影响本轮回答。
- 翻译在消息结束时同步执行，每条带思考的消息会增加 2–8 秒（取决于模型和思考等级；hy4flash-free + high 实测约 4–6 秒）。
- 思考等级只对声明了 `reasoning` 的模型生效：`hy4flash-free` 只支持 `high`，`gemini-3.5-flash-lite` 不支持思考。
- 翻译模型本身不产生思考内容，只做文本转换。

### 2. `/usage-report` —— Token 用量看板

- 扫描 `~/.pi/agent/sessions/**/*.jsonl`，聚合所有会话的 assistant 用量
- 拉起后台服务 `http://127.0.0.1:30142/`（detached，空闲 10 分钟退出；`PI_USAGE_REPORT_PORT` 可覆盖）
- 页面包含按模型堆叠柱状图 / 折线图、模型汇总表、20 周热力图、请求明细（搜索 / 排序 / 分页 / 导出 CSV）

## 历史说明

旧版本依赖 `F:\code\pi-web` 的定制前端来渲染「中文 / 原文」切换，那套只在 Windows 开发机上存在。
macOS 版本改为扩展内翻译，`scripts/sync-to-global.mjs`（指向 `F:\code\pi-web`）已无用途，保留仅供参考。

## 修改后如何生效

扩展在会话创建时加载：改动 `features/*.ts` 后，**新建会话**即生效；已开着的旧会话需点「设置 → 插件 → 重新加载会话」或重启 pi-web。
