import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const SOURCE_ROOT = "F:\\code\\pi-web";
const SOURCE_NEXT = join(SOURCE_ROOT, ".next");

function resolveGlobalPiWebDir() {
  const npmRoot = execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  }).trim();
  return join(npmRoot, "@agegr", "pi-web");
}

function main() {
  if (!existsSync(SOURCE_NEXT)) {
    console.error(`未找到构建产物：${SOURCE_NEXT}，请先在 ${SOURCE_ROOT} 执行 npm run build`);
    process.exit(1);
  }

  const targetDir = resolveGlobalPiWebDir();
  if (!existsSync(targetDir)) {
    console.error(`未找到全局 @agegr/pi-web 目录：${targetDir}`);
    process.exit(1);
  }

  const targetNext = join(targetDir, ".next");
  const backupNext = join(targetDir, ".next.orig");
  const stagingNext = join(targetDir, ".next.staging");

  rmSync(stagingNext, { recursive: true, force: true });
  mkdirSync(stagingNext, { recursive: true });
  cpSync(SOURCE_NEXT, stagingNext, {
    recursive: true,
    filter: (src) => !src.includes("\\.next\\cache") && !src.includes("/.next/cache") && !src.endsWith(".map"),
  });

  if (existsSync(targetNext) && !existsSync(backupNext)) {
    renameSync(targetNext, backupNext);
  } else {
    rmSync(targetNext, { recursive: true, force: true });
  }

  renameSync(stagingNext, targetNext);
  console.log(`已同步自定义构建到：${targetNext}`);
  console.log(`原版备份位于：${backupNext}`);
}

main();
