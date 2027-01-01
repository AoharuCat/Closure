#!/usr/bin/env node
// 普通测试路由入口（2026-10-20 依赖现代化）：六键合成 profile 先行绑定。
//
// 为什么：d2 原生夹具曾实证从机器级 home/config 解析模型配置（native-test-isolation
// finding 2026-10-20：configIpc 经 os.homedir()/.closure/model 等读机器目录）——各套件
// 自己的 seam（_setModelConfigDirForTest / TEST_HOME mock / mkdtemp 夹具根）覆盖各自
// 路径，但未重定向的 os.homedir()/APPDATA/TEMP 消费点在真实用户目录解析。本入口在
// 任何生产 import / 子进程启动之前，把 HOME/USERPROFILE/APPDATA/LOCALAPPDATA/
// TEMP/TMP 六键统一绑到本次运行独有的合成 profile（镜像生产 claudeEnvironment 的
// 六键形状）；套件内既有 per-suite 唯一根/seam 原样保留（在合成 tmp 下依然唯一）。
// 经 turbo globalPassThroughEnv 显式放行（安装版 schema：available to tasks、不入
// cache key——合成路径逐次不同，不得污染缓存哈希）。无任何任务私有固定路径。
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'));
const turboCli = path.join(
  path.dirname(requireFromRoot.resolve('turbo/package.json')),
  'bin',
  'turbo',
);

// 合成 profile：真实系统 tmp 下 mkdtemp（先取 canonical tmpdir/homedir 再覆写 TEMP/HOME，避免自嵌套、macOS /var->/private/var 符号链拒绝、Windows 8.3 短路径及超长 POSIX UDS 路径）。
const realTmpdir =
  typeof realpathSync.native === 'function'
    ? realpathSync.native(os.tmpdir())
    : realpathSync(os.tmpdir());
const realHome = os.homedir();
const profile = mkdtempSync(path.join(realTmpdir, 'cl-t-'));
const synthetic = {
  HOME: path.join(profile, 'home'),
  USERPROFILE: path.join(profile, 'home'),
  APPDATA: path.join(profile, 'appdata'),
  LOCALAPPDATA: path.join(profile, 'localappdata'),
  TEMP: path.join(profile, 't'),
  TMP: path.join(profile, 't'),
  TMPDIR: path.join(profile, 't'),
  XDG_CONFIG_HOME: path.join(profile, 'xdg', 'config'),
  XDG_DATA_HOME: path.join(profile, 'xdg', 'data'),
  XDG_CACHE_HOME: path.join(profile, 'xdg', 'cache'),
  XDG_STATE_HOME: path.join(profile, 'xdg', 'state'),
};
for (const directory of Object.values(synthetic)) mkdirSync(directory, { recursive: true });
// turbo 的全局 config 目录按 HOME / XDG_CONFIG_HOME 推导（Windows: <home>/AppData/Roaming/turborepo；
// POSIX: $XDG_CONFIG_HOME/turbo 或 <home>/.config/turbo），缺失时直接报「Global config path not found」
// 而不自建——合成 profile 里预置全部形态（含 Windows Electron KnownFolder 依赖的 AppData/Local）。
for (const directory of [
  path.join(synthetic.HOME, 'AppData', 'Roaming', 'turborepo'),
  path.join(synthetic.HOME, 'AppData', 'Local'),
  path.join(synthetic.HOME, '.config', 'turbo'),
  path.join(synthetic.XDG_CONFIG_HOME, 'turbo'),
]) {
  mkdirSync(directory, { recursive: true });
}
console.log(`[run-tests] synthetic profile: ${profile}`);

const childEnv = {
  ...process.env,
  ...synthetic,
  // 保留真实 Rust/Cargo 工具链根目录，避免 HOME/USERPROFILE 重定向导致 rustup 找不到默认 toolchain。
  RUSTUP_HOME: process.env.RUSTUP_HOME?.trim() || path.join(realHome, '.rustup'),
  CARGO_HOME: process.env.CARGO_HOME?.trim() || path.join(realHome, '.cargo'),
};
const forward = (signal) => {
  for (const child of running) child.kill(signal);
};
const running = new Set();
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));

function stage(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [turboCli, ...args], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: childEnv,
    });
    running.add(child);
    child.on('error', (error) => {
      console.error(`[run-tests] turbo stage failed:`, error);
      running.delete(child);
      resolve(1);
    });
    child.on('close', (code) => {
      running.delete(child);
      resolve(code ?? 1);
    });
  });
}

// 透传（定向复跑/过滤器：pnpm test -- --filter=… -- <文件>）。pnpm 会把首个 `--`
// 原样带入 argv——先提取 `--heavy` 再仅剥掉紧随其后的单个外壳分隔符 `--`，保留后续
// 透传给 turbo/vitest 的 `-- <taskArgs>`。`--heavy` 切至重型测试通道（仅跑 desktop-shell/desktop-agent）。
const rawArgs = process.argv.slice(2);
const isHeavy = rawArgs.includes('--heavy') || process.env.CLOSURE_TEST_LANE === 'heavy';
const withoutHeavy = rawArgs.filter((arg) => arg !== '--heavy');
const extraArgs = withoutHeavy[0] === '--' ? withoutHeavy.slice(1) : withoutHeavy;
if (isHeavy) {
  childEnv.CLOSURE_TEST_LANE = 'heavy';
}
const passthroughSep = extraArgs.indexOf('--');
const turboFlagArgs = passthroughSep === -1 ? extraArgs : extraArgs.slice(0, passthroughSep);
const hasFilter = turboFlagArgs.some((arg) => arg === '--filter' || arg.startsWith('--filter='));
const hasConcurrency = turboFlagArgs.some(
  (arg) => arg === '--concurrency' || arg.startsWith('--concurrency='),
);
const turboArgs = isHeavy
  ? [
      'run',
      'test:heavy',
      ...(hasConcurrency ? [] : ['--concurrency=1']),
      ...(hasFilter ? [] : ['--filter=@closure/desktop-shell', '--filter=@closure/desktop-agent']),
      ...extraArgs,
    ]
  : ['run', 'test', ...(hasConcurrency ? [] : ['--concurrency=2']), ...extraArgs];
const exitCode = await stage(turboArgs);

// owned cleanup：尽力清扫合成 profile（不吞改测试退出码；残留如实报告）。
let cleaned = true;
try {
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
} catch (error) {
  cleaned = false;
  console.error(`[run-tests] synthetic profile cleanup failed:`, error);
}
if (cleaned) console.log(`[run-tests] synthetic profile cleaned: ${profile}`);
else console.error(`[run-tests] synthetic profile LEFT BEHIND (owned, safe to delete): ${profile}`);
process.exit(exitCode);
