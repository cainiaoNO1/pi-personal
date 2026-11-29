# pi-personal（包名 `pi-thinking-zh`）

自用 Pi 扩展合集，源码位于 `F:\code\pi-personal`，通过 `~/.pi/agent/settings.json` 的 `packages: ["F:\\code\\pi-personal"]` 加载。

## 目录结构

```
F:\code\pi-personal
├── extension.ts                     # 入口：装配各功能
├── features/
│   ├── thinking-zh.ts               # /thinking-zh  思考译中配置管理
│   ├── usage-report.ts              # /usage-report 用量看板生成 + 服务拉起
│   └── usage-report-server.ts       # 独立后台 HTTP 服务（127.0.0.1:30142）
└── scripts/
    └── sync-to-global.mjs           # （可选）把 F:\code\pi-web 定制构建同步到全局
```

## 功能与斜杠命令

### 1. `/usage-report` —— Token 用量看板（纯插件，不依赖定制 pi-web）

- 实时扫描 `~/.pi/agent/sessions/**/*.jsonl`，聚合所有会话的 assistant 消息用量
- 拉起独立后台服务 `http://127.0.0.1:30142/`（detached 子进程，不随单个会话关闭而退出；空闲 10 分钟自动退出；端口可通过 `PI_USAGE_REPORT_PORT` 覆盖）
- 自动用系统默认浏览器打开，并在通知里给出链接；页面点「刷新」即重新扫描
- 看板内容：默认「今天」（0–24 点固定 24 桶）、按模型拆分的堆叠柱状图 ⇄ 平滑折线图 + 悬停浮层、按模型汇总表（点击行过滤明细）、20 周热力图、请求明细（搜索 / 排序 / 分页 / 导出 CSV）

### 2. `/thinking-zh` —— 思考译中配置

- `/thinking-zh` 或 `/thinking-zh status`：查看当前配置
- `/thinking-zh on|off`：开启 / 关闭自动翻译
- `/thinking-zh model <provider>/<modelId>`：切换翻译模型
- `/thinking-zh prompt <内容>`：设置默认附加提示词
- 配置文件：`~/.pi/agent/thinking-zh.json`

> 注：思考卡片上的「中文 / 原文」渲染依赖 `F:\code\pi-web` 的定制前端；当前全局 `@agegr/pi-web` 已还原为官方原版（备份在 `.next.orig`），如需再次启用定制前端可执行 `node F:\code\pi-personal\scripts\sync-to-global.mjs`。
