/**
 * bg-jobs 单元 / 集成测试
 *
 * 运行：node --test tests/*.test.ts
 * （Node 24 原生支持类型剥离，不需要构建）
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  BgJobsBoard,
  collectTree,
  DEFAULT_CONFIG,
  formatDuration,
  isRunnableState,
  isSameLiveProcess,
  parseCwds,
  parseElapsed,
  parseExitMarker,
  parseListeningPorts,
  parsePidLine,
  parsePs,
  parseProcStates,
  parseStdioLogs,
  pickAdoptable,
  PID_MARKER,
  planBackgroundLaunch,
  shortLabel,
  stripAnsi,
  tailLines,
  type BgJobsUi,
} from "../features/bg-jobs.ts";

function run(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/bin/zsh", ["-c", command], (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

test("planBackgroundLaunch：只接管以单个 & 结尾的命令", () => {
  const log = "/tmp/a.log";
  const plan = planBackgroundLaunch("pnpm dev --port 5273 &", { logPath: log });
  assert.ok(plan);
  assert.match(plan.rewritten, /pnpm dev --port 5273/);
  assert.ok(plan.rewritten.includes(`>>'${log}'`));
  assert.ok(plan.rewritten.includes(PID_MARKER));

  assert.equal(planBackgroundLaunch("pnpm dev", { logPath: log }), null);
  assert.equal(planBackgroundLaunch("pnpm dev && echo ok", { logPath: log }), null);
  assert.equal(planBackgroundLaunch("pnpm dev & echo ok", { logPath: log }), null);
  assert.equal(planBackgroundLaunch(`${plan.rewritten} &`, { logPath: log }), null);
});

test("parsePidLine / parseExitMarker 提取 PID 与退出码", () => {
  assert.equal(parsePidLine(`noise\n${PID_MARKER}4321\n`), 4321);
  assert.equal(parsePidLine("noise only"), null);
  assert.equal(parseExitMarker("__PI_BG_EXIT__:0"), 0);
  assert.equal(parseExitMarker("__PI_BG_EXIT__:143"), 143);
  assert.equal(parseExitMarker("nothing"), null);
});

test("parseElapsed 解析 ps 的 etime", () => {
  assert.equal(parseElapsed("08"), 8_000);
  assert.equal(parseElapsed("02:03"), 123_000);
  assert.equal(parseElapsed("01:02:03"), 3_723_000);
  assert.equal(parseElapsed("2-03:04:05"), 2 * 86_400_000 + 3 * 3_600_000 + 4 * 60_000 + 5_000);
});

test("parsePs 忽略表头与异常行", () => {
  const rows = parsePs(
    ["  101     1 Ss 12:34 node /a/vite.js", "  102   101 S     08 sleep 99", "garbage"].join("\n"),
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].pid, 101);
  assert.equal(rows[0].ppid, 1);
  assert.equal(rows[0].command, "node /a/vite.js");
  assert.equal(rows[1].elapsedMs, 8_000);
});

test("parseListeningPorts / parseCwds 解析 lsof -F 输出", () => {
  const ports = parseListeningPorts(["p37817", "n127.0.0.1:5273", "p999", "n*:8080"].join("\n"));
  assert.deepEqual(ports.get(37817), [5273]);
  assert.deepEqual(ports.get(999), [8080]);

  const cwds = parseCwds(["p1", "fcwd", "n/Users/ymj/a", "p2", "fcwd", "n/Users/ymj/b"].join("\n"));
  assert.equal(cwds.get(1), "/Users/ymj/a");
  assert.equal(cwds.get(2), "/Users/ymj/b");
});

test("shortLabel 生成短 tab 名", () => {
  assert.equal(shortLabel("cd /x/xxk-bi-h5 && pnpm dev --host 127.0.0.1 --port 5273"), "pnpm dev");
  assert.equal(shortLabel("(pnpm dev >/tmp/h5.log 2>&1 &)"), "pnpm dev");
  assert.equal(shortLabel("/Users/ymj/x/node_modules/.bin/vite --host"), "vite");
  assert.equal(shortLabel("nohup uvicorn app:app --reload &"), "uvicorn app:app");
  assert.equal(shortLabel("node /x/node_modules/vite/bin/vite.js --host 0.0.0.0"), "vite");
  assert.equal(shortLabel("sleep 45 &"), "sleep 45");
  assert.equal(shortLabel("node /m/vite.js --host 127.0.0.1:5273"), "vite");
});

test("stripAnsi / tailLines", () => {
  assert.equal(stripAnsi("\u001b[32mready\u001b[39m"), "ready");
  assert.deepEqual(tailLines("a\nb\nc\n\n", 2), ["b", "c"]);
});

test("formatDuration", () => {
  assert.equal(formatDuration(8_000), "8s");
  assert.equal(formatDuration(192_000), "3m12s");
  assert.equal(formatDuration(3_900_000), "1h05m");
});

test("BgJobsBoard：受管任务从启动到结束（真实进程）", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "pi-bg-jobs-"));
  const widgets = new Map<string, string[] | undefined>();
  const statuses = new Map<string, string | undefined>();
  const ui: BgJobsUi = {
    setStatus: (key, text) => statuses.set(key, text),
    setWidget: (key, lines) => widgets.set(key, lines),
    notify: () => undefined,
  };
  const board = new BgJobsBoard(
    { ...DEFAULT_CONFIG, scanMs: 60_000, tailLines: 5 },
    ui,
    process.cwd(),
    "test-session",
    stateDir,
  );
  await board.start();

  try {
    const command = "echo started; sleep 60 &";
    const rewritten = board.interceptToolCall("call-1", command);
    assert.ok(rewritten, "应以 & 结尾的命令应被接管");

    const output = await run(rewritten);
    const job = board.completeToolCall("call-1", output);
    assert.ok(job, "应能从输出中解析 PID");
    assert.equal(job.status, "running");

    await board.refresh();
    const tabKey = job.widgetKey!;
    assert.match(tabKey, /^● /);
    const panel = widgets.get(tabKey);
    assert.ok(panel && panel.length >= 2, "面板至少两行，才能被 pi-web 展开");
    assert.ok(panel.some((line) => line.includes("started")), "应读到命令输出");
    assert.match(statuses.get("command:/jobs") ?? "", /1 个后台命令/);

    const tree = await collectTree(job.pid);
    assert.ok(tree.includes(job.pid));

    const killMessage = await board.kill(job.id);
    assert.match(killMessage, /已结束/);
    assert.equal(board.find(job.id)?.status ?? "exited", "exited");
    assert.equal(board.running().length, 0);
  } finally {
    board.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("pickAdoptable：只收养会话目录下的 dev 进程，且子进程交给父进程", () => {
  const rows = parsePs(
    [
      `  200     1 SN  3:00 node /proj/h5/node_modules/vite/bin/vite.js --host 0.0.0.0`,
      `  201   200 SN  2:59 node /proj/h5/node_modules/.bin/esbuild --service=0.21`,
      `  202     1 SN  1:00 pnpm dev --port 9999`,
      `  203  ${process.pid} SN    10 node /proj/h5/dev-server.mjs`,
      `  204     1 SN  5:00 node /usr/local/bin/chrome-devtools-mcp@latest`,
      `  205     1 SN  7:00 python3 -m uvicorn app:app --reload`,
    ].join("\n"),
  );

  const ports = new Map<number, number[]>([
    [200, [5273]],
    [202, [9999]],
  ]);
  const cwds = new Map<number, string>([
    [200, "/Users/ymj/proj/h5"],
    [201, "/Users/ymj/proj/h5"],
    [202, "/Users/ymj/other"],
    [203, "/Users/ymj/proj/h5"],
    [204, "/Users/ymj"],
    [205, "/Users/ymj/proj/api"],
  ]);

  const picked = pickAdoptable(rows, {
    selfPid: process.pid,
    cwd: "/Users/ymj/proj",
    ports,
    cwds,
    knownPids: new Set<number>(),
  });
  assert.deepEqual(
    picked.map((item) => item.pid).sort(),
    [200, 205],
  );
  assert.equal(picked.find((item) => item.pid === 200)?.port, 5273);

  // 子进程的监听端口提升给父进程
  const chain = parsePs(
    [
      "  300     1 SN  9:00 pnpm dev --host 127.0.0.1 --port 5273",
      "  301   300 SN  8:58 node /proj/h5/node_modules/vite/bin/vite.js",
    ].join("\n"),
  );
  const chainPicked = pickAdoptable(chain, {
    selfPid: process.pid,
    cwd: "/Users/ymj/proj",
    ports: new Map([[301, [5273]]]),
    cwds: new Map([
      [300, "/Users/ymj/proj/h5"],
      [301, "/Users/ymj/proj/h5"],
    ]),
    knownPids: new Set<number>(),
  });
  assert.deepEqual(
    chainPicked.map((item) => `${item.pid}:${item.port ?? "-"}`),
    ["300:5273"],
  );

  // 第一轮（还没有 cwd 结果）只按特征粗筛；已知 pid 不重复出现
  const rough = pickAdoptable(rows, {
    selfPid: process.pid,
    cwd: "/Users/ymj/proj",
    ports: new Map(),
    cwds: new Map(),
    knownPids: new Set<number>([205]),
    filterByCwd: false,
  });
  assert.deepEqual(
    rough.map((item) => item.pid).sort(),
    [200, 202],
  );
});

test("BgJobsBoard：已退出任务会换 tab 并带退出码", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "pi-bg-exit-"));
  const widgets = new Map<string, string[] | undefined>();
  const ui: BgJobsUi = {
    setStatus: () => undefined,
    setWidget: (key, lines) => widgets.set(key, lines),
    notify: () => undefined,
  };
  const board = new BgJobsBoard(
    { ...DEFAULT_CONFIG, scanMs: 60_000 },
    ui,
    process.cwd(),
    "exit-session",
    stateDir,
  );
  await board.start();
  try {
    const rewritten = board.interceptToolCall("call-exit", "sh -c 'exit 7' &");
    assert.ok(rewritten);
    const output = await run(rewritten);
    const job = board.completeToolCall("call-exit", output);
    assert.ok(job);
    // 等子命令退出并写出 __PI_BG_EXIT__ 标记
    await new Promise((resolve) => setTimeout(resolve, 600));
    await board.refresh();
    const current = board.find(job.id);
    assert.equal(current?.status, "exited");
    assert.equal(current?.exitCode, 7);
    assert.match(current?.widgetKey ?? "", /^✗ /);
  } finally {
    board.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("parseStdioLogs：只认真实文件，排除 /dev/null / pipe / 已删除", () => {
  const text = [
    "p38610",
    "f1",
    "n/private/tmp/bi-dev.log",
    "f2",
    "n/private/tmp/bi-dev.log",
    "p999",
    "f1",
    "n/dev/null",
    "f2",
    "npipe:[12345]",
    "p888",
    "f1",
    "n/tmp/gone.log (deleted)",
  ].join("\n");
  const logs = parseStdioLogs(text);
  assert.deepEqual(logs.get(38610), ["/private/tmp/bi-dev.log"]);
  assert.equal(logs.has(999), false);
  assert.equal(logs.has(888), false);
});

test("收养任务：能读到外部命令重定向的日志文件", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "pi-bg-adopt-log-"));
  const logPath = path.join(stateDir, "external.log");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(logPath, "  VITE v6 ready\n  Local: http://localhost:5199/\n");

  const widgets = new Map<string, string[] | undefined>();
  const ui: BgJobsUi = {
    setStatus: () => undefined,
    setWidget: (key, lines) => widgets.set(key, lines),
    notify: () => undefined,
  };
  const board = new BgJobsBoard(
    { ...DEFAULT_CONFIG, adoptScan: false, tailLines: 5 },
    ui,
    process.cwd(),
    "adopt-log",
    stateDir,
  );
  await board.start();
  try {
    const job = board.register({
      id: "a1",
      pid: process.pid, // 存活，refresh 会去探测；这里 lsof 查到的是本测试的 fd，不依赖结果
      label: "vite mock",
      command: "vite --mode mock --port 5199",
      cwd: process.cwd(),
      startedAt: Date.now() - 60_000,
      logPath,
      source: "adopted",
    });
    await board.refresh();
    const lines = widgets.get(job.widgetKey!);
    assert.ok(lines);
    assert.ok(lines.some((line) => line.includes("VITE v6 ready")), "面板应显示日志内容");
    assert.ok(lines.some((line) => line.includes("外部启动 · 日志")), "应标注日志来自外部进程");
    assert.ok(lines.some((line) => line.includes("5199")), "应显示端口");
  } finally {
    board.stop();
    // 收养任务的日志不能被 board 删掉
    const { access } = await import("node:fs/promises");
    await access(logPath);
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("dedupeAdopted：父子进程只保留最外层", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "pi-bg-dedupe-"));
  const ui: BgJobsUi = { setStatus: () => undefined, setWidget: () => undefined, notify: () => undefined };
  const board = new BgJobsBoard(DEFAULT_CONFIG, ui, process.cwd(), "dedupe", stateDir);
  await board.start();
  try {
    const parent = board.register({
      id: "p1", pid: 1001, label: "pnpm dev", command: "pnpm dev", cwd: process.cwd(),
      startedAt: Date.now(), source: "adopted",
    });
    board.register({
      id: "p2", pid: 1002, label: "vite", command: "vite", cwd: process.cwd(),
      startedAt: Date.now(), source: "adopted",
    });
    board.dedupeAdopted([
      { pid: 1001, ppid: 1, stat: "SN", elapsedMs: 0, command: "pnpm dev" },
      { pid: 1002, ppid: 1001, stat: "SN", elapsedMs: 0, command: "vite" },
    ]);
    assert.equal(board.all().length, 1);
    assert.equal(board.all()[0].id, parent.id);
  } finally {
    board.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("shortLabel：pnpm dev:mock / node 路径形式正常", () => {
  assert.equal(shortLabel("pnpm dev:mock --port 5199"), "pnpm dev:mock");
  assert.equal(
    shortLabel("node /Users/ymj/.nvm/versions/node/v24.22.3/bin/pnpm dev:mock --port 5199"),
    "pnpm dev:mock",
  );
});

test("isRunnableState / parseProcStates：zombie 与 stopped 不算存活", () => {
  assert.equal(isRunnableState("Ss"), true);
  assert.equal(isRunnableState("R"), true);
  assert.equal(isRunnableState("SN"), true);
  assert.equal(isRunnableState("Z"), false);
  assert.equal(isRunnableState("Z+"), false);
  assert.equal(isRunnableState("T"), false);

  const states = parseProcStates(
    ["  101 Ss 12:34", "  102 Z     08", "  103 T     02:00", "  104 SN 1-02:03:04"].join("\n"),
  );
  assert.equal(states.get(101)?.stat, "Ss");
  assert.equal(isRunnableState(states.get(102)!.stat), false);
  assert.equal(states.get(104)?.elapsedMs, 86_400_000 + 2 * 3_600_000 + 3 * 60_000 + 4_000);
});

test("isSameLiveProcess：zombie、pid 复用、进程已停一律判为不同进程", () => {
  const now = 1_800_000_000_000;
  const job = { pid: 1234, startedAt: now - 120_000 }; // 已跑 2 分钟
  assert.equal(isSameLiveProcess(job, { stat: "SN", elapsedMs: 120_000 }, now), true);
  assert.equal(isSameLiveProcess(job, { stat: "SN", elapsedMs: 119_000 }, now), true); // 1s 误差
  assert.equal(isSameLiveProcess(job, { stat: "Z", elapsedMs: 120_000 }, now), false); // zombie
  assert.equal(isSameLiveProcess(job, { stat: "T", elapsedMs: 120_000 }, now), false); // stopped
  assert.equal(isSameLiveProcess(job, { stat: "SN", elapsedMs: 5_000 }, now), false); // pid 复用
  assert.equal(isSameLiveProcess(job, undefined, now), false); // 进程不存在
});

test("BgJobsBoard：停止与 pid 复用的任务在 refresh 时立即清理", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "pi-bg-stale-"));
  const { writeFile } = await import("node:fs/promises");
  const widgets = new Map<string, string[] | undefined>();
  const ui: BgJobsUi = {
    setStatus: () => undefined,
    setWidget: (key, lines) => widgets.set(key, lines),
    notify: () => undefined,
  };
  const board = new BgJobsBoard(
    { ...DEFAULT_CONFIG, adoptScan: false },
    ui,
    process.cwd(),
    "stale",
    stateDir,
  );
  await board.start();
  try {
    // 三条历史残留：一条 zombie、一条 pid 被新进程复用、一条真的还在跑（用当前 pid）
    const stopped = board.register({
      id: "s1", pid: 91_001, label: "vite stopped", command: "vite", cwd: process.cwd(),
      startedAt: Date.now() - 120_000, source: "adopted",
    });
    const reused = board.register({
      id: "s2", pid: 91_002, label: "pnpm reused", command: "pnpm dev", cwd: process.cwd(),
      startedAt: Date.now() - 3_600_000, source: "adopted",
    });
    assert.equal(board.running().length, 2);

    // 伪造 ps 输出：91001=Z、91002=刚启动 3s（复用），都不该算活着
    const now = Date.now();
    assert.equal(isSameLiveProcess(stopped, { stat: "Z", elapsedMs: 120_000 }, now), false);
    assert.equal(isSameLiveProcess(reused, { stat: "SN", elapsedMs: 3_000 }, now), false);
    board.stop();
    await new Promise((resolve) => setTimeout(resolve, 100)); // 等 stop() 里的异步 persist 完成

    // 落盘一条「已过期退出」的历史任务，再恢复时应被直接丢弃
    await writeFile(
      path.join(stateDir, "stale.json"),
      JSON.stringify({
        sessionId: "stale",
        cwd: process.cwd(),
        jobs: [
          {
            id: "old1", pid: 91_003, label: "old vite", command: "vite", cwd: process.cwd(),
            startedAt: now - 3_600_000, source: "adopted", status: "exited",
            exitedAt: now - 60_000, exitCode: 0,
          },
        ],
      }),
    );
    const board2 = new BgJobsBoard(
      { ...DEFAULT_CONFIG, adoptScan: false },
      ui,
      process.cwd(),
      "stale", // 与上面 board 同一个 stateFile
      stateDir,
    );
    await board2.start();
    try {
      assert.equal(board2.all().length, 0, "已过期退出的历史任务不应恢复");
    } finally {
      board2.stop();
      await rm(stateDir, { recursive: true, force: true });
    }
  } finally {
    void widgets;
  }
});
