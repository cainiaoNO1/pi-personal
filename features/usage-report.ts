import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// 内置 agent 目录解析，不依赖 @earendil-works/pi-coding-agent，便于独立 Node 子进程直接运行
function getAgentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR?.trim();
  if (env) return env.startsWith("~") ? join(homedir(), env.slice(1)) : env;
  return join(homedir(), ".pi", "agent");
}

// /usage-report：扫描 agent 目录下所有会话 jsonl，提取每条 assistant 消息的 usage，
// 渲染为自包含 HTML 看板，通过本地 HTTP 服务 + 默认浏览器打开。
// 每次请求实时重新扫描（会话总量在几十 MB 量级，1~2 秒内完成）。

export interface UsageRequest {
  ts: number | null;
  provider: string | null;
  model: string | null;
  thinkingLevel: string | null;
  stopReason: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  prompt: number;
  cost: number;
  durationMs: number | null;
  tps: number | null;
  sessionId: string;
  cwd: string | null;
}

export interface UsageModelRow {
  provider: string;
  model: string;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  cost: number;
  avgDurationMs: number | null;
  avgTps: number | null;
  errors: number;
}

export interface UsageReport {
  generatedAt: string;
  sessionCount: number;
  fileCount: number;
  requests: UsageRequest[];
  models: UsageModelRow[];
}

async function listSessionFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listSessionFiles(p)));
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

interface ParsedSession {
  sessionId: string;
  cwd: string | null;
  requests: Omit<UsageRequest, "sessionId" | "cwd">[];
}

function parseSession(content: string, filePath: string): ParsedSession {
  let sessionId: string | null = null;
  let cwd: string | null = null;
  const requests: ParsedSession["requests"] = [];

  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let entry: {
      type?: string;
      id?: string;
      cwd?: string;
      timestamp?: string | number;
      message?: {
        role?: string;
        provider?: string;
        model?: string;
        thinkingLevel?: string;
        stopReason?: string;
        timestamp?: number;
        durationMs?: number;
        usage?: {
          input?: number;
          output?: number;
          cacheRead?: number;
          cacheWrite?: number;
          reasoning?: number;
          totalTokens?: number;
          cost?: { total?: number };
        };
      };
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "session") {
      sessionId ??= entry.id ?? null;
      cwd ??= entry.cwd ?? null;
      continue;
    }
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (!m || m.role !== "assistant" || !m.usage) continue;

    const u = m.usage;
    const input = u.input ?? 0;
    const output = u.output ?? 0;
    const cacheRead = u.cacheRead ?? 0;
    const cacheWrite = u.cacheWrite ?? 0;
    const reasoning = u.reasoning ?? 0;
    const total = u.totalTokens ?? input + output + cacheRead + cacheWrite;
    const durationMs = m.durationMs ?? null;

    requests.push({
      ts: m.timestamp ?? (typeof entry.timestamp === "number" ? entry.timestamp : entry.timestamp ? Date.parse(entry.timestamp) : null) ?? null,
      provider: m.provider ?? null,
      model: m.model ?? null,
      thinkingLevel: m.thinkingLevel ?? null,
      stopReason: m.stopReason ?? null,
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      total,
      prompt: input + cacheRead + cacheWrite,
      cost: u.cost?.total ?? 0,
      durationMs,
      // 估算 TPS：输出 token（含推理） / 生成耗时
      tps: durationMs && durationMs > 0 ? (output + reasoning) / (durationMs / 1000) : null,
    });
  }

  if (!sessionId) {
    const mm = basename(filePath).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
    sessionId = mm?.[1] ?? basename(filePath, ".jsonl");
  }
  return { sessionId: sessionId ?? basename(filePath, ".jsonl"), cwd, requests };
}

function isAbnormal(stopReason: string | null): boolean {
  return !!stopReason && stopReason !== "stop" && stopReason !== "toolUse";
}

function aggregate(sessions: ParsedSession[]): { requests: UsageRequest[]; models: UsageModelRow[] } {
  const requests: UsageRequest[] = [];
  for (const s of sessions) {
    for (const r of s.requests) requests.push({ ...r, sessionId: s.sessionId, cwd: s.cwd });
  }
  requests.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));

  const models = new Map<string, UsageModelRow & { msSum: number; msN: number; tpsSum: number; tpsN: number }>();
  for (const r of requests) {
    const key = `${r.provider ?? "?"}/${r.model ?? "?"}`;
    let row = models.get(key);
    if (!row) {
      row = {
        provider: r.provider ?? "?", model: r.model ?? "?", requests: 0, input: 0, output: 0,
        cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0, avgDurationMs: null, avgTps: null,
        errors: 0, msSum: 0, msN: 0, tpsSum: 0, tpsN: 0,
      };
      models.set(key, row);
    }
    row.requests++;
    row.input += r.input; row.output += r.output; row.cacheRead += r.cacheRead; row.cacheWrite += r.cacheWrite;
    row.reasoning += r.reasoning; row.total += r.total; row.cost += r.cost;
    if (r.durationMs != null) { row.msSum += r.durationMs; row.msN++; }
    if (r.tps != null) { row.tpsSum += r.tps; row.tpsN++; }
    if (isAbnormal(r.stopReason)) row.errors++;
  }
  const rows = [...models.values()].map(({ msSum, msN, tpsSum, tpsN, ...rest }) => ({
    ...rest,
    avgDurationMs: msN ? msSum / msN : null,
    avgTps: tpsN ? tpsSum / tpsN : null,
  })).sort((a, b) => b.total - a.total);

  return { requests, models: rows };
}

export async function buildUsageReport(agentDir = getAgentDir()): Promise<UsageReport> {
  const files = await listSessionFiles(join(agentDir, "sessions"));
  const sessions: ParsedSession[] = [];
  for (const f of files) {
    try {
      const parsed = parseSession(await readFile(f, "utf8"), f);
      if (parsed.requests.length) sessions.push(parsed);
    } catch {
      // 单个文件损坏不影响整体
    }
  }
  const { requests, models } = aggregate(sessions);
  return {
    generatedAt: new Date().toISOString(),
    sessionCount: sessions.length,
    fileCount: files.length,
    requests,
    models,
  };
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));

export function renderUsageReportHtml(report: UsageReport): string {
  const data = JSON.stringify({ requests: report.requests }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>pi 用量</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1f2329;--muted:#6b7280;--line:#e5e7eb;--accent:#4f6ef7}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
header{display:flex;align-items:center;gap:12px;padding:10px 16px;background:var(--card);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:10;flex-wrap:wrap}
header h1{margin:0;font-size:15px}
header .meta{color:var(--muted);font-size:11px}
header .spacer{flex:1}
.ranges{display:flex;gap:4px}
.ranges button{border:1px solid var(--line);background:var(--card);padding:3px 9px;border-radius:6px;cursor:pointer;font-size:12px}
.ranges button.on{background:var(--accent);color:#fff;border-color:var(--accent)}
main{padding:12px 16px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-bottom:12px}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px}
.kpi .l{color:var(--muted);font-size:11px}
.kpi .v{font-size:20px;font-weight:600;margin-top:2px}
.kpi .s{color:var(--muted);font-size:11px;margin-top:2px}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:12px}
.card h2{margin:0 0 8px;font-size:13px}
.card h2 .hint{color:var(--muted);font-weight:400;font-size:11px;margin-left:6px}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{padding:4px 6px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
th:first-child,td:first-child{text-align:left}
th{color:var(--muted);font-weight:500;cursor:pointer;user-select:none;position:sticky;top:0;background:var(--card)}
th:hover{color:var(--fg)}
th.sel::after{content:" ▼";font-size:9px}
th.sel.asc::after{content:" ▲"}
tbody tr:hover{background:#f3f4f6}
tbody tr[data-model]{cursor:pointer}
.num{font-variant-numeric:tabular-nums}
// 表格里的占比小条（注意：不要与 SVG 柱子的类名 .seg-bar 混用）
.bar{display:inline-block;height:9px;background:var(--accent);border-radius:2px;vertical-align:middle;margin-left:5px}
.scroll{max-height:60vh;overflow:auto}
.filters{display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap;align-items:center;font-size:12px}
.filters input,.filters select{padding:4px 7px;border:1px solid var(--line);border-radius:6px;font-size:12px;background:var(--card)}
.filters input[type=text]{min-width:180px}
.filters button{padding:4px 9px;border:1px solid var(--line);background:var(--card);border-radius:6px;cursor:pointer;font-size:12px}
.pager{display:flex;gap:6px;align-items:center;justify-content:flex-end;margin-top:8px;color:var(--muted);font-size:11px}
.pager button{border:1px solid var(--line);background:var(--card);padding:2px 8px;border-radius:6px;cursor:pointer}
.pager button:disabled{opacity:.4;cursor:default}
.tag{display:inline-block;padding:0 5px;border-radius:4px;font-size:10px;background:#eef2ff;color:#3730a3}
.tag.err{background:#fee2e2;color:#991b1b}
.chart{position:relative;height:260px}
.chart>svg{display:block}
.chart .grid{stroke:#e5e7eb;stroke-width:1;stroke-dasharray:3 3}
.chart .ylab{fill:#6b7280;font-size:10px}
.chart .xlab{fill:#6b7280;font-size:10px}
.chart .seg-bar{cursor:pointer;transition:opacity .1s}
.chart .seg-bar:hover{opacity:.8}
.chart .hit{fill:transparent;cursor:crosshair}
.chart .guide{stroke:#9ca3af;stroke-width:1;stroke-dasharray:2 2;pointer-events:none}
.chart .line{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round;pointer-events:none}
.chart .area{opacity:.18;pointer-events:none}
.chart .empty{fill:#6b7280;font-size:12px}
.tip{position:absolute;pointer-events:none;background:#fff;border:1px solid var(--line);border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.12);padding:8px 10px;font-size:11px;min-width:150px;z-index:20;display:none}
.tip.show{display:block}
.tip .t{font-weight:600;margin-bottom:4px}
.tip .r{display:flex;align-items:center;gap:6px;justify-content:space-between}
.tip .r i{display:inline-block;width:8px;height:8px;border-radius:2px}
.tip .r span:last-child{font-variant-numeric:tabular-nums}
.tip .sum{border-top:1px solid var(--line);margin-top:4px;padding-top:4px;display:flex;justify-content:space-between}
.chart-modes{display:flex;gap:2px;margin-left:auto}
.chart-modes button{border:1px solid var(--line);background:var(--card);width:26px;height:22px;border-radius:5px;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0;color:var(--muted)}
.chart-modes button.on{background:var(--accent);color:#fff;border-color:var(--accent)}
.card h2{display:flex;align-items:center;gap:6px}
.legend{display:flex;gap:12px;font-size:11px;color:var(--muted);margin-bottom:4px}
.legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:4px;vertical-align:-1px}
.heat{display:grid;grid-auto-flow:column;grid-template-rows:repeat(7,12px);gap:3px}
.heat div{width:12px;height:12px;border-radius:2px;background:#e5e7eb}
.mono{font-family:ui-monospace,Consolas,monospace;font-size:11px}
.two{display:grid;grid-template-columns:1.4fr 1fr;gap:12px}
@media (max-width:900px){.two{grid-template-columns:1fr}}
</style>
</head>
<body>
<header>
  <h1>pi 用量</h1>
  <span class="meta">${esc(report.sessionCount)} 个会话 · ${esc(new Date(report.generatedAt).toLocaleString("zh-CN", { hour12: false }))} 生成 · <a href="#" id="reload">刷新</a></span>
  <span class="spacer"></span>
  <div class="ranges" id="ranges">
    <button data-d="1" class="on">今天</button><button data-d="7">7 天</button><button data-d="30">30 天</button><button data-d="0">全部</button>
  </div>
</header>
<main>
  <section class="kpis" id="kpis"></section>
  <section class="card"><h2>用量趋势<span class="hint">≤1 天按小时 / >1 天按天，按模型拆分</span><div class="chart-modes" id="chartModes"><button type="button" data-m="bar" class="on" title="堆叠柱状图"><svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="12" width="4" height="9"/><rect x="10" y="5" width="4" height="16"/><rect x="17" y="9" width="4" height="12"/></svg></button><button type="button" data-m="line" title="折线图"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 17 9 10 15 14 21 6"/></svg></button></div></h2><div class="legend" id="legend"></div><div class="chart" id="chart"><div class="tip" id="tip"></div></div></section>
  <section class="two">
    <section class="card"><h2>按模型汇总<span class="hint">点击行过滤明细</span></h2><div class="scroll"><table id="tmodels"></table></div></section>
    <section class="card"><h2>按日热力图<span class="hint">最近 20 周</span></h2><div class="heat" id="heat"></div></section>
  </section>
  <section class="card">
    <h2>请求明细<span class="hint" id="detailCount"></span></h2>
    <div class="filters">
      <input type="text" id="q" placeholder="搜索模型 / 会话 / 项目 …">
      <select id="modelSel"></select>
      <label><input type="checkbox" id="onlyErr"> 只看异常</label>
      <button id="csv">导出 CSV</button>
    </div>
    <div class="scroll"><table id="tdetail"></table></div>
    <div class="pager"><span id="pageInfo"></span><button id="prev">上一页</button><button id="next">下一页</button></div>
  </section>
</main>
<script id="data" type="application/json">${data}</script>
<script>
const REQ = JSON.parse(document.getElementById('data').textContent).requests;
const PAGE = 100;
const COLORS = { cacheRead:'#c7d2fe', cacheWrite:'#a5b4fc', input:'#4f6ef7', output:'#22c55e' };
const NAMES = { cacheRead:'缓存读', input:'输入', cacheWrite:'缓存写', output:'输出' };
const fmt = n => (n ?? 0).toLocaleString('zh-CN');
const fmtK = n => { n = n ?? 0; if (n >= 1e9) return (n/1e9).toFixed(2)+'B'; if (n >= 1e6) return (n/1e6).toFixed(2)+'M'; if (n >= 1e3) return (n/1e3).toFixed(1)+'K'; return String(n) };
const fmtS = ms => ms == null ? '—' : (ms/1000).toFixed(1)+'s';
const fmtC = c => c ? '$'+c.toFixed(4) : '—';
const dt = ts => ts ? new Date(ts) : null;
const dayKey = ts => { const d = dt(ts); return d ? d.toISOString().slice(0,10) : null };
const hourKey = ts => { const d = dt(ts); return d ? d.toISOString().slice(0,13) : null };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const abnormal = r => r.stopReason && r.stopReason !== 'stop' && r.stopReason !== 'toolUse';

let days = 1, sortKey = 'ts', sortAsc = false, page = 0, chartMode = 'bar';
// 「今天」= 本地自然日 0:00–24:00；其他范围 = 最近 N 天（滚动）
const rangeStart = () => {
  if (!days) return 0;
  if (days === 1) { const d = new Date(); d.setHours(0,0,0,0); return d.getTime(); }
  return Date.now() - days*86400000;
};
const rangeEnd = () => {
  if (days === 1) { const d = new Date(); d.setHours(24,0,0,0); return d.getTime(); }
  return Infinity;
};
const inRange = r => { const t = r.ts ?? 0; return t >= rangeStart() && t < rangeEnd(); };
const $ = id => document.getElementById(id);

function renderKpis() {
  const rs = REQ.filter(inRange);
  const sum = k => rs.reduce((a,r)=>a+(r[k]??0),0);
  const input=sum('input'), output=sum('output'), cr=sum('cacheRead'), cw=sum('cacheWrite'), total=sum('total');
  const prompt = input + cr + cw;
  const hit = prompt ? cr/prompt*100 : 0;
  const tps = rs.filter(r=>r.tps).map(r=>r.tps); const avgTps = tps.length ? tps.reduce((a,b)=>a+b,0)/tps.length : null;
  const errs = rs.filter(abnormal).length;
  const durMs = rs.filter(r=>r.durationMs).reduce((a,r)=>a+r.durationMs,0);
  const uniq = new Set(rs.map(r=>r.sessionId)).size;
  $('kpis').innerHTML = [
    ['Token', fmtK(total), \`输入 \${fmtK(input)} · 输出 \${fmtK(output)} · 缓存读 \${fmtK(cr)}\`],
    ['请求', fmt(rs.length), \`\${errs} 次异常 · \${uniq} 个会话 · 生成 \${(durMs/60000).toFixed(1)} 分钟\`],
    ['缓存命中率', hit.toFixed(1)+'%', hit>=80?'良好':hit>=50?'一般':'偏低'],
    ['费用', fmtC(sum('cost')), '会话记录 cost 字段；免费模型为 0'],
    ['平均 TPS', avgTps ? avgTps.toFixed(0) : '—', '输出 token（含推理）/ 生成耗时'],
  ].map(([l,v,s])=>\`<div class="kpi"><div class="l">\${l}</div><div class="v">\${v}</div><div class="s">\${s}</div></div>\`).join('');
}

// 本地时区的「YYYY-MM-DD」/「YYYY-MM-DDTHH」键（避免 toISOString 的 UTC 偏移）
const pad2 = n => String(n).padStart(2,'0');
const localDayKey = ts => { const d = dt(ts); return d ? d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate()) : null };
const localHourKey = ts => { const d = dt(ts); return d ? localDayKey(ts)+'T'+pad2(d.getHours()) : null };
// 「今天」范围固定输出 0–24 点共 24 个桶；否则在有数据的区间内补齐
function chartKeys(rs, hourly) {
  const seen = new Set();
  for (const r of rs) { const k = hourly ? localHourKey(r.ts) : localDayKey(r.ts); if (k) seen.add(k); }
  if (!seen.size) return [];
  const keys = [...seen].sort();
  if (hourly && days === 1) { const d = keys[0].slice(0,10); return Array.from({length:24}, (_,h) => d+'T'+pad2(h)); }
  const out = []; let cur = new Date(hourly ? keys[0]+':00:00' : keys[0]+'T00:00:00');
  const end = new Date(hourly ? keys[keys.length-1]+':00:00' : keys[keys.length-1]+'T00:00:00');
  const step = hourly ? 3600000 : 86400000;
  while (cur <= end) { out.push(hourly ? cur.getFullYear()+'-'+pad2(cur.getMonth()+1)+'-'+pad2(cur.getDate())+'T'+pad2(cur.getHours()) : cur.getFullYear()+'-'+pad2(cur.getMonth()+1)+'-'+pad2(cur.getDate())); cur = new Date(cur.getTime()+step); }
  return out;
}
const modelKey = r => (r.provider||'?')+'/'+(r.model||'?');
const modelProvider = mk => String(mk||'').split('/')[0].toLowerCase();
const GROUP_PALETTES = {
  cpa:    ['#1d4ed8','#3b82f6','#60a5fa','#93c5fd','#38bdf8','#0284c7'], // 深蓝 → 蓝 → 淡蓝 → 浅蓝
  huawei: ['#15803d','#22c55e','#4ade80','#86efac','#10b981','#34d399'], // 深绿 → 绿 → 浅绿
};
const FALLBACK_PALETTES = [
  ['#b45309','#f59e0b','#fbbf24','#fcd34d'], // 琥珀橙系
  ['#6d28d9','#8b5cf6','#a78bfa','#c4b5fd'], // 紫色系
  ['#be185d','#ec4899','#f472b6','#f9a8d4'], // 玫红系
  ['#0e7490','#06b6d4','#22d3ee','#67e8f9'], // 青色系
];
function paletteForProvider(p, extraProviders) {
  if (p.includes('cpa')) return GROUP_PALETTES.cpa;
  if (p.includes('huawei')) return GROUP_PALETTES.huawei;
  let idx = extraProviders.indexOf(p);
  if (idx < 0) { extraProviders.push(p); idx = extraProviders.length - 1; }
  return FALLBACK_PALETTES[idx % FALLBACK_PALETTES.length];
}
function buildModelColorMap(models) {
  const byProv = new Map(); const extra = [];
  for (const mk of models) {
    const p = modelProvider(mk);
    if (!byProv.has(p)) byProv.set(p, []);
    byProv.get(p).push(mk);
  }
  const map = new Map();
  for (const [p, list] of byProv.entries()) {
    const pal = paletteForProvider(p, extra);
    list.forEach((mk, idx) => map.set(mk, pal[idx % pal.length]));
  }
  return map;
}
function modelColor(key, models) {
  const map = buildModelColorMap(models);
  return map.get(key) || '#4f6ef7';
}
function smoothPath(pts) {
  // Catmull-Rom → 三次贝塞尔，用于平滑折线
  if (pts.length < 2) return pts.length ? \`M\${pts[0][0]},\${pts[0][1]}\` : '';
  let d = \`M\${pts[0][0]},\${pts[0][1]}\`;
  for (let i = 0; i < pts.length-1; i++) {
    const p0 = pts[Math.max(0,i-1)], p1 = pts[i], p2 = pts[i+1], p3 = pts[Math.min(pts.length-1,i+2)];
    const c1 = [p1[0]+(p2[0]-p0[0])/6, p1[1]+(p2[1]-p0[1])/6];
    const c2 = [p2[0]-(p3[0]-p1[0])/6, p2[1]-(p3[1]-p1[1])/6];
    d += \` C\${c1[0]},\${c1[1]} \${c2[0]},\${c2[1]} \${p2[0]},\${p2[1]}\`;
  }
  return d;
}

function renderChart() {
  const rs = REQ.filter(inRange);
  const hourly = days <= 1;
  const keys = chartKeys(rs, hourly);
  const el = $('chart'); const tip = $('tip');
  // 每个桶按模型拆分
  const buckets = new Map(); const modelSet = new Set();
  for (const r of rs) {
    const k = hourly ? localHourKey(r.ts) : localDayKey(r.ts); if (!k) continue;
    const mk = modelKey(r); modelSet.add(mk);
    let b = buckets.get(k); if (!b) { b = { byModel:{}, reqs:0, total:0, output:0, input:0, cacheRead:0 }; buckets.set(k,b); }
    b.byModel[mk] = (b.byModel[mk]||0) + (r.total||0);
    b.reqs++; b.total += r.total||0; b.output += r.output||0; b.input += r.input||0; b.cacheRead += r.cacheRead||0;
  }
  // 先按 provider 组总用量降序，同组内按模型用量降序，使同色系在图例与堆叠柱中紧挨着（深→浅）
  const provTotal = p => { let s = 0; for (const mk of modelSet) if (modelProvider(mk) === p) s += bucketsTotal(buckets, mk); return s; };
  const models = [...modelSet].sort((a,b) => {
    const pa = modelProvider(a), pb = modelProvider(b);
    if (pa !== pb) return provTotal(pb) - provTotal(pa);
    return bucketsTotal(buckets,b) - bucketsTotal(buckets,a);
  });
  function bucketsTotal(map, mk) { let s = 0; for (const b of map.values()) s += b.byModel[mk]||0; return s; }
  const totals = keys.map(k => buckets.get(k)?.total || 0);
  const max = Math.max(1, ...totals);
  const niceMax = (() => { const p = Math.pow(10, Math.floor(Math.log10(max))); const m = max/p; const n = m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10; return n*p; })();

  if (!keys.length) {
    el.innerHTML = '<svg></svg><div class="tip" id="tip"></div><div class="empty" style="color:#6b7280;text-align:center;padding:60px 0">当前范围无数据</div>';
    $('legend').innerHTML = '';
    return;
  }
  // 不用 viewBox / preserveAspectRatio：直接用容器像素坐标，1 单位 = 1 像素，避免任何拉伸错位
  const rect = el.getBoundingClientRect();
  const W = Math.max(200, Math.round(rect.width || el.clientWidth || 800)), H = Math.max(120, Math.round(rect.height || el.clientHeight || 260));
  const padL = 44, padR = 12, padT = 10, padB = 24;
  const iw = W - padL - padR, ih = H - padT - padB;
  const y = v => padT + ih - (v/niceMax)*ih;
  const x = i => padL + (keys.length === 1 ? iw/2 : (i/(keys.length-1))*iw);
  const xLabel = k => hourly ? (days===1 ? k.slice(11)+':00' : k.slice(5,10)+' '+k.slice(11)+':00') : k.slice(5);
  const tipTitle = k => hourly ? k.replace('T',' ') + ':00–' + pad2((+k.slice(11)+1)%24) + ':00' : k;

  // 网格 + Y 轴刻度
  let g = '';
  for (let i = 0; i <= 4; i++) { const v = niceMax*i/4; g += \`<line class="grid" x1="\${padL}" x2="\${W-padR}" y1="\${y(v)}" y2="\${y(v)}"/><text class="ylab" x="\${padL-6}" y="\${y(v)+3}" text-anchor="end">\${fmtK(Math.round(v))}</text>\`; }
  // X 轴标签（最多 12 个，均匀抽样；今天固定每 2 小时）
  const every = hourly && days === 1 ? 2 : Math.max(1, Math.ceil(keys.length/12));
  keys.forEach((k,i) => { if (i % every === 0) g += \`<text class="xlab" x="\${x(i)}" y="\${H-6}" text-anchor="middle">\${xLabel(k)}</text>\`; });

  if (chartMode === 'bar') {
    const bw = Math.max(2, Math.min(40, (iw/keys.length)*0.62));
    keys.forEach((k,i) => {
      const b = buckets.get(k); const cx = x(i);
      if (!b) return;
      let acc = 0;
      for (const mk of models) {
        const v = b.byModel[mk]||0; if (!v) continue;
        const y0 = y(acc), y1 = y(acc+v); acc += v;
        g += \`<rect class="seg-bar" x="\${cx-bw/2}" y="\${y1}" width="\${bw}" height="\${Math.max(y0-y1,0.5)}" fill="\${modelColor(mk,models)}" data-k="\${k}"/>\`;
      }
    });
  } else {
    for (const mk of models) {
      const pts = keys.map((k,i) => [x(i), y(buckets.get(k)?.byModel[mk]||0)]);
      const col = modelColor(mk, models);
      const d = smoothPath(pts);
      const base = y(0);
      g += \`<path class="area" d="\${d} L\${pts[pts.length-1][0]},\${base} L\${pts[0][0]},\${base} Z" fill="\${col}"/><path class="line" d="\${d}" stroke="\${col}"/>\`;
    }
  }
  // 交互层：全高透明列 + 引导线
   keys.forEach((k,i) => { g += \`<rect class="hit" data-i="\${i}" x="\${x(i)-iw/keys.length/2}" y="\${padT}" width="\${iw/keys.length}" height="\${ih}"/>\`; });
  g += \`<line class="guide" id="guide" x1="0" x2="0" y1="\${padT}" y2="\${padT+ih}" style="display:none"/>\`;
  el.innerHTML = \`<svg width="\${W}" height="\${H}" style="overflow:visible;display:block">\${g}</svg><div class="tip" id="tip"></div>\`;

  const tipEl = $('tip'), guide = $('guide');
  const show = (i, evt) => {
    const k = keys[i]; const b = buckets.get(k);
    const rows = models.map(mk => [mk, b?.byModel[mk]||0]).filter(([,v]) => v);
    tipEl.innerHTML = \`<div class="t">\${esc(tipTitle(k))}</div>\` + rows.map(([mk,v]) => \`<div class="r"><span><i style="background:\${modelColor(mk,models)}"></i>\${esc(mk)}</span><span>\${fmt(v)}</span></div>\`).join('')
      + (b ? \`<div class="sum"><span>合计</span><span>\${fmt(b.total)} · \${b.reqs} 请求</span></div><div class="r" style="color:#6b7280"><span>输入 / 缓存读 / 输出</span><span>\${fmtK(b.input)} / \${fmtK(b.cacheRead)} / \${fmtK(b.output)}</span></div>\` : '<div class="r" style="color:#6b7280"><span>无请求</span></div>');
    tipEl.classList.add('show');
    const px = x(i);
    guide.style.display = ''; guide.setAttribute('x1', px); guide.setAttribute('x2', px);
    // 浮层定位：跟随列，靠近右边缘时翻到左侧
    const tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
    let left = px + 14; if (left + tw > W - 8) left = px - tw - 14;
    let top = evt ? (evt.clientY - el.getBoundingClientRect().top - th/2) : 20;
    top = Math.max(4, Math.min(el.clientHeight - th - 4, top));
    tipEl.style.left = left + 'px'; tipEl.style.top = top + 'px';
  };
  const hide = () => { tipEl.classList.remove('show'); guide.style.display = 'none'; };
  el.querySelectorAll('.hit').forEach(r => {
    r.addEventListener('mousemove', e => show(+r.dataset.i, e));
    r.addEventListener('mouseleave', hide);
  });
  el.onresize = hide;

  $('legend').innerHTML = models.map(mk => \`<span><i style="background:\${modelColor(mk,models)}"></i>\${esc(mk)}</span>\`).join('') || '';
}

function renderHeat() {
  const daily = new Map();
  for (const r of REQ) { const k = localDayKey(r.ts); if (k) daily.set(k, (daily.get(k)||0) + (r.total||0)); }
  const max = Math.max(1, ...daily.values());
  const today = new Date(); today.setUTCHours(0,0,0,0);
  const start = new Date(today); start.setUTCDate(start.getUTCDate() - 7*20 - today.getUTCDay());
  const cells = [];
  for (let i = 0; i < 7*20; i++) {
    const d = new Date(start.getTime() + i*86400000);
    if (d > today) { cells.push('<div></div>'); continue; }
    const k = d.toISOString().slice(0,10); const v = daily.get(k) || 0;
    const lv = v ? Math.min(4, 1 + Math.floor(v/max*3)) : 0;
    cells.push(\`<div style="background:\${['','#c7d2fe','#818cf8','#4f46e5','#312e81'][lv]||'#e5e7eb'}" title="\${k} · \${fmtK(v)} token"></div>\`);
  }
  $('heat').innerHTML = cells.join('');
}

function renderModels() {
  const rs = REQ.filter(inRange);
  const agg = new Map();
  for (const r of rs) {
    const key = (r.provider||'?')+'/'+(r.model||'?');
    let a = agg.get(key); if (!a) { a = {key,requests:0,input:0,output:0,cacheRead:0,cacheWrite:0,reasoning:0,total:0,cost:0,ms:0,msN:0,tps:0,tpsN:0,errs:0}; agg.set(key,a); }
    a.requests++; for (const f of ['input','output','cacheRead','cacheWrite','reasoning','total','cost']) a[f] += r[f]||0;
    if (r.durationMs) { a.ms += r.durationMs; a.msN++; }
    if (r.tps) { a.tps += r.tps; a.tpsN++; }
    if (abnormal(r)) a.errs++;
  }
  const rows = [...agg.values()].sort((a,b)=>b.total-a.total);
  const colorModels = (() => {
    const pTot = new Map();
    for (const r of rows) { const p = modelProvider(r.key); pTot.set(p, (pTot.get(p)||0) + r.total); }
    return [...rows].sort((a,b) => {
      const pa = modelProvider(a.key), pb = modelProvider(b.key);
      if (pa !== pb) return (pTot.get(pb)||0) - (pTot.get(pa)||0);
      return b.total - a.total;
    }).map(r => r.key);
  })();
  const maxT = Math.max(1, ...rows.map(r=>r.total));
  const totalAll = rows.reduce((a,r)=>a+r.total,0);
  const head = ['模型','请求','Total','占比','输入','输出','缓存读','缓存写','推理','命中率','平均耗时','平均TPS','费用','异常'];
  $('tmodels').innerHTML = \`<thead><tr>\${head.map(h=>\`<th>\${h}</th>\`).join('')}</tr></thead><tbody>\` +
    (rows.map(a => {
      const prompt = a.input + a.cacheRead + a.cacheWrite; const hit = prompt ? a.cacheRead/prompt*100 : 0;
      const col = modelColor(a.key, colorModels);
      return \`<tr data-model="\${esc(a.key)}"><td><i style="display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px;vertical-align:-1px;background:\${col}"></i>\${esc(a.key)}</td><td class="num">\${fmt(a.requests)}</td><td class="num">\${fmtK(a.total)}<span class="bar" style="width:\${a.total/maxT*70}px;background:\${col}"></span></td><td class="num">\${(a.total/totalAll*100).toFixed(1)}%</td><td class="num">\${fmtK(a.input)}</td><td class="num">\${fmtK(a.output)}</td><td class="num">\${fmtK(a.cacheRead)}</td><td class="num">\${fmtK(a.cacheWrite)}</td><td class="num">\${fmtK(a.reasoning)}</td><td class="num">\${hit.toFixed(0)}%</td><td class="num">\${a.msN?fmtS(a.ms/a.msN):'—'}</td><td class="num">\${a.tpsN?(a.tps/a.tpsN).toFixed(0):'—'}</td><td class="num">\${fmtC(a.cost)}</td><td class="num">\${a.errs?\`<span class="tag err">\${a.errs}</span>\`:'—'}</td></tr>\`;
    }).join('') || '<tr><td colspan=14 style="color:#6b7280">无数据</td></tr>') + '</tbody>';
  $('tmodels').querySelectorAll('tbody tr[data-model]').forEach(tr => tr.addEventListener('click', () => { $('modelSel').value = tr.dataset.model; page = 0; renderDetail(); }));
  const sel = $('modelSel'); const cur = sel.value;
  sel.innerHTML = '<option value="">全部模型</option>' + rows.map(a => \`<option value="\${esc(a.key)}">\${esc(a.key)}</option>\`).join('');
  if (cur && [...sel.options].some(o=>o.value===cur)) sel.value = cur;
}

function renderDetail() {
  const q = $('q').value.trim().toLowerCase();
  const mv = $('modelSel').value;
  const oe = $('onlyErr').checked;
  let rs = REQ.filter(inRange).filter(r => {
    if (mv && (r.provider||'?')+'/'+(r.model||'?') !== mv) return false;
    if (oe && !abnormal(r)) return false;
    if (q) { const hay = ((r.model||'')+' '+(r.provider||'')+' '+(r.sessionId||'')+' '+(r.cwd||'')).toLowerCase(); if (!hay.includes(q)) return false; }
    return true;
  });
  const dir = sortAsc ? 1 : -1;
  rs.sort((a,b) => { const x = a[sortKey] ?? '', y = b[sortKey] ?? ''; return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * dir; });
  const pages = Math.max(1, Math.ceil(rs.length/PAGE)); if (page >= pages) page = pages-1;
  const slice = rs.slice(page*PAGE, page*PAGE+PAGE);
  const cols = [['ts','时间'],['model','模型'],['thinkingLevel','思考'],['input','输入'],['output','输出'],['cacheRead','缓存读'],['cacheWrite','缓存写'],['reasoning','推理'],['total','Total'],['durationMs','耗时'],['tps','TPS'],['cost','费用'],['stopReason','结果'],['cwd','项目'],['sessionId','会话']];
  const head = cols.map(([k,l]) => \`<th data-k="\${k}" class="\${k===sortKey?'sel '+(sortAsc?'asc':''):''}">\${l}</th>\`).join('');
  const body = slice.map(r => {
    const err = abnormal(r); const t = dt(r.ts);
    const proj = r.cwd ? r.cwd.replace(/\\\\/g,'/').split('/').slice(-2).join('/') : '—';
    return \`<tr><td class="num">\${t ? t.toLocaleString('zh-CN',{hour12:false}) : '—'}</td><td>\${esc(r.model||'—')}</td><td>\${esc(r.thinkingLevel||'—')}</td><td class="num">\${fmt(r.input)}</td><td class="num">\${fmt(r.output)}</td><td class="num">\${fmt(r.cacheRead)}</td><td class="num">\${fmt(r.cacheWrite)}</td><td class="num">\${fmt(r.reasoning)}</td><td class="num"><b>\${fmt(r.total)}</b></td><td class="num">\${fmtS(r.durationMs)}</td><td class="num">\${r.tps?r.tps.toFixed(0):'—'}</td><td class="num">\${fmtC(r.cost)}</td><td>\${err?\`<span class="tag err">\${esc(r.stopReason)}</span>\`:esc(r.stopReason||'—')}</td><td class="mono" title="\${esc(r.cwd||'')}">\${esc(proj)}</td><td class="mono" title="\${esc(r.sessionId||'')}">\${esc((r.sessionId||'').slice(0,8))}</td></tr>\`;
  }).join('');
  $('tdetail').innerHTML = \`<thead><tr>\${head}</tr></thead><tbody>\${body||'<tr><td colspan=15 style="color:#6b7280">无匹配记录</td></tr>'}</tbody>\`;
  $('detailCount').textContent = \`共 \${fmt(rs.length)} 条 · 当前范围\`;
  $('pageInfo').textContent = \`第 \${page+1}/\${pages} 页\`;
  $('prev').disabled = page === 0; $('next').disabled = page >= pages-1;
  $('tdetail').querySelectorAll('th').forEach(th => th.addEventListener('click', () => { const k = th.dataset.k; if (k===sortKey) sortAsc = !sortAsc; else { sortKey = k; sortAsc = (k==='ts'); } renderDetail(); }));
}

function renderAll() { renderKpis(); renderChart(); renderHeat(); renderModels(); renderDetail(); }

$('ranges').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; days = +b.dataset.d; document.querySelectorAll('#ranges button').forEach(x=>x.classList.toggle('on', x===b)); page = 0; renderAll(); });
$('chartModes').addEventListener('click', e => { const b = e.target.closest('button'); if (!b || b.dataset.m === chartMode) return; chartMode = b.dataset.m; document.querySelectorAll('#chartModes button').forEach(x=>x.classList.toggle('on', x===b)); renderChart(); });
window.addEventListener('resize', () => { clearTimeout(window.__rcT); window.__rcT = setTimeout(renderChart, 120); });
$('q').addEventListener('input', () => { page = 0; renderDetail(); });
$('modelSel').addEventListener('change', () => { page = 0; renderDetail(); });
$('onlyErr').addEventListener('change', () => { page = 0; renderDetail(); });
$('prev').addEventListener('click', () => { if (page>0) { page--; renderDetail(); } });
$('next').addEventListener('click', () => { page++; renderDetail(); });
$('reload').addEventListener('click', e => { e.preventDefault(); location.reload(); });
$('csv').addEventListener('click', () => {
  const cols = ['ts','provider','model','thinkingLevel','input','output','cacheRead','cacheWrite','reasoning','total','durationMs','tps','cost','stopReason','cwd','sessionId'];
  const lines = [cols.join(',')].concat(REQ.filter(inRange).map(r => cols.map(k => { const v = r[k]; const s = k==='ts' && v ? new Date(v).toISOString() : String(v ?? ''); return /[",\\n]/.test(s) ? '"'+s.replace(/"/g,'""')+'"' : s; }).join(',')));
  const blob = new Blob(['\\ufeff'+lines.join('\\n')], {type:'text/csv;charset=utf-8'});
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'pi-usage-'+new Date().toISOString().slice(0,10)+'.csv'; a.click();
});
renderAll();
// 首次布局完成后重绘一次图表（容器尺寸可能尚未稳定）
if (globalThis.requestAnimationFrame) requestAnimationFrame(() => requestAnimationFrame(renderChart));
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// 本地 HTTP 服务 + 打开浏览器
// ---------------------------------------------------------------------------

import { spawn } from "node:child_process";

const DEFAULT_PORT = 30142;

async function isAlive(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 确保本地看板服务在运行（独立 detached 子进程，固定端口 30142，不随单个 pi 会话退出而关闭）。
 * 空闲 10 分钟后服务进程自动退出。
 */
export async function ensureUsageReportServer(port = Number(process.env.PI_USAGE_REPORT_PORT || DEFAULT_PORT)): Promise<{ url: string; fresh: boolean }> {
  const url = `http://127.0.0.1:${port}/`;
  if (await isAlive(url)) return { url, fresh: false };

  const serverScript = join(dirname(fileURLToPath(import.meta.url)), "usage-report-server.ts");
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", serverScript], {
    stdio: "ignore",
    detached: true,
    windowsHide: true,
    env: { ...process.env, PI_USAGE_REPORT_PORT: String(port) },
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await isAlive(url)) return { url, fresh: true };
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`看板服务在 ${url} 启动超时（5s）`);
}

/** 用系统默认浏览器打开 URL */
export function openInBrowser(url: string): void {
  const platform = process.platform;
  const cmd = platform === "win32" ? "cmd" : platform === "darwin" ? "open" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true }).unref();
  } catch {
    // 打开失败时调用方会把链接显示在 notify 里
  }
}
