# pi-thinking-zh

为 Pi Web 提供思维链（`thinking`）自动翻译为简体中文、单条思考卡片「中文 / 原文」切换按钮，以及在「设置 → 插件」中可视化配置模型、附加提示词和自动翻译开关的能力。

## 源码位置

- 扩展包源码：`F:\code\pi-personal`（包名保持 `pi-thinking-zh` 不变）
- 定制版 Pi Web 源码：`F:\code\pi-web`（基于 `@agegr/pi-web` v0.20.0）
- 配置文件：`~/.pi/agent/thinking-zh.json`
- 译文缓存：`~/.pi/agent/thinking-zh-cache.json`

## 构建与部署到全局 `pi-web`

```bash
cd F:\code\pi-web
npm run build
node F:\code\pi-personal\scripts\sync-to-global.mjs
```

然后重启 `pi-web` 即可生效。

## 斜杠命令

- `/thinking-zh`：查看当前配置
- `/thinking-zh on|off`：开启/关闭自动翻译
- `/thinking-zh model <provider>/<modelId>`：切换翻译模型
- `/thinking-zh prompt <内容>`：设置每次翻译默认附加的提示词
