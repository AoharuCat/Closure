#!/usr/bin/env node
// ── MR-6 R6 Leaf F §F3：MaterialQueryPanel 真数据转录的可复现生成（normal checkout/CI 接线）──
//
// 目标：UI 消费者（materialQueryPanelIntegration.test.tsx）从 repo 根解析
// `.trellis/.runtime/mr3-m6-r6-followup-20261006/leaf-f/materialQueryTranscript.json`；
// 本脚本在 UI 收集前以纯 Node vitest lane 运行 shell 侧生产者测试
// （test/materialConsumer/r6FollowupPacketPins.test.ts），确定性地再生该转录。
//
// 运行形态：better-sqlite3 13 为 N-API prebuild，plain Node 即可加载（2026-10-20
// 依赖现代化后成立；本文件头部旧「ABI136 Electron runner 独占」注释随之过时）。
// 合成 HOME/USERPROFILE/APPDATA/LOCALAPPDATA/TEMP/TMP seams 在子进程 import 生产
// 模块之前注入——生产 decryption/security 语义不变，仅机器目录重定位；seam 目录
// 每次运行重建，作为可审计的隔离面（见输出 homeSeam 字段）。
//
// 接线：root package.json `test` = `turbo run transcript:material --filter
// @orison/desktop-shell && turbo run test`；shell 包 script `transcript:material`
// = 本脚本；turbo.json 任务 `transcript:material` cache:false（转录落在包外
// .trellis/.runtime，必须每次新鲜生成，不进 turbo 缓存）。
//
// 退出码：0 = 转录新鲜生成且 JSON 可解析；非 0 = vitest 失败或转录校验失败。
// 绝不删除/复用旧转录证据（f1/f2/f3 同目录证据文件由生产者测试自管）。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHELL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findRepoRoot(from) {
  let dir = from;
  for (;;) {
    if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`repo root (pnpm-workspace.yaml) not found upward from ${from}`);
    }
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot(SHELL_DIR);
const TRANSCRIPT = path.join(
  REPO_ROOT,
  '.trellis',
  '.runtime',
  'mr3-m6-r6-followup-20261006',
  'leaf-f',
  'materialQueryTranscript.json',
);
const VITEST_CLI = path.join(SHELL_DIR, 'node_modules', 'vitest', 'vitest.mjs');
const HOME_SEAM = path.join(REPO_ROOT, '.tmp-transcript-home');

if (!existsSync(VITEST_CLI)) {
  console.error(`vitest CLI missing at ${VITEST_CLI} — run pnpm install first`);
  process.exit(1);
}

const startedAtMs = Date.now();
rmSync(HOME_SEAM, { recursive: true, force: true });
const xdgConfigHome = path.join(HOME_SEAM, 'xdg', 'config');
const xdgDataHome = path.join(HOME_SEAM, 'xdg', 'data');
const xdgCacheHome = path.join(HOME_SEAM, 'xdg', 'cache');
const xdgStateHome = path.join(HOME_SEAM, 'xdg', 'state');
const tmpDir = path.join(HOME_SEAM, 'tmp');
mkdirSync(path.join(HOME_SEAM, 'AppData', 'Roaming'), { recursive: true });
mkdirSync(path.join(HOME_SEAM, 'AppData', 'Local'), { recursive: true });
mkdirSync(tmpDir, { recursive: true });
mkdirSync(xdgConfigHome, { recursive: true });
mkdirSync(xdgDataHome, { recursive: true });
mkdirSync(xdgCacheHome, { recursive: true });
mkdirSync(xdgStateHome, { recursive: true });

const env = {
  ...process.env,
  HOME: HOME_SEAM,
  USERPROFILE: HOME_SEAM,
  APPDATA: path.join(HOME_SEAM, 'AppData', 'Roaming'),
  LOCALAPPDATA: path.join(HOME_SEAM, 'AppData', 'Local'),
  TEMP: tmpDir,
  TMP: tmpDir,
  TMPDIR: tmpDir,
  XDG_CONFIG_HOME: xdgConfigHome,
  XDG_DATA_HOME: xdgDataHome,
  XDG_CACHE_HOME: xdgCacheHome,
  XDG_STATE_HOME: xdgStateHome,
  NODE_OPTIONS: '--max-old-space-size=4096',
};

const child = spawnSync(
  process.execPath,
  [VITEST_CLI, 'run', 'test/materialConsumer/r6FollowupPacketPins.test.ts'],
  { cwd: SHELL_DIR, env, stdio: 'inherit' },
);

const vitestExit = child.status;
let failure;
if (vitestExit !== 0) {
  failure = `vitest-exit-${vitestExit}`;
} else if (!existsSync(TRANSCRIPT)) {
  failure = 'transcript-missing';
} else {
  const stat = statSync(TRANSCRIPT);
  if (stat.mtimeMs < startedAtMs) failure = 'transcript-stale';
  else if (stat.size === 0) failure = 'transcript-empty';
  else {
    try {
      JSON.parse(readFileSync(TRANSCRIPT, 'utf8'));
    } catch {
      failure = 'transcript-not-json';
    }
  }
}

const summary = {
  ok: failure === undefined,
  failure,
  transcript: TRANSCRIPT,
  bytes: existsSync(TRANSCRIPT) ? statSync(TRANSCRIPT).size : 0,
  vitestExit,
  homeSeam: HOME_SEAM,
  elapsedMs: Date.now() - startedAtMs,
};
console.log(`[generate-material-transcript] ${JSON.stringify(summary)}`);
process.exit(summary.ok ? 0 : 1);
