// Shell 测试普通路由 = Electron lane 启动器（2026-10-20 依赖现代化）。
//
// 为什么：better-sqlite3 13 起 Node/Electron 同一 N-API prebuild 制品——历史上
// 「plain-Node vitest 加载不动 Electron-ABI binding → 真 db/Electron-pin 套件整族
// skip」的隐式门没了，Electron-pin 家族（process.versions.electron === '44.9.0' /
// modules === '149' 等 41 文件，约 245 用例）在 plain 父进程下不再自动 skip 而是
// 直接红。这些断言是既定的 Electron 身份/效果守卫（不许跳族、不许放宽期望值），
// 而 spec 测试纪律本就要求 native/db 家族「Electron 真跑一轮」——plain 全绿+skip
// 恰是被点名的掩盖形态。故本包普通 `test` 路由改为经本启动器以 sanctioned
// Electron 包入口（node_modules/electron index.js getElectronPath，惰性自装备/
// 镜像语义保留）spawn `ELECTRON_RUN_AS_NODE=1 electron vitest run`；plain-Node
// 定向复跑保留为 `test:node`（纯 mock 族/单文件排查用，非全量绿门——Electron-pin
// 家族在 plain 父进程按设计红）。
//
// 资源边界：本机全量 Electron lane 实测 ~40 workers 并发耗尽 commit charge
// （主/worker isolate heap 上限均 4192MB，非 heap 限制）——任务内既定
// maxWorkers=2 边界固化为默认（SHELL_TEST_MAX_WORKERS 可覆盖，供定向诊断）。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shellRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const requireFromShell = createRequire(path.join(shellRoot, 'package.json'));

// sanctioned 惰性解析：require('electron') 命中包 index.js getElectronPath()——
// dist 缺失时按其自身 install.js 下载（ELECTRON_OVERRIDE_DIST_PATH/镜像照旧生效）。
const electronExe = requireFromShell('electron');
const defaultAppAsar =
  process.platform === 'darwin'
    ? path.resolve(path.dirname(electronExe), '../Resources/default_app.asar')
    : path.join(path.dirname(electronExe), 'resources', 'default_app.asar');
if (!existsSync(defaultAppAsar)) {
  console.error(
    `[test-electron] incomplete Electron distribution: missing ${defaultAppAsar} (reinstall Electron before running shell tests)`,
  );
  process.exit(1);
}
const vitestCli = path.join(
  path.dirname(requireFromShell.resolve('vitest/package.json')),
  'vitest.mjs',
);

const rawArgs = process.argv.slice(2);
const strippedLeading = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
const isHeavyFlag =
  strippedLeading.includes('--heavy') || process.env.CLOSURE_TEST_LANE === 'heavy';
const forwardedArgs = strippedLeading.filter((arg) => arg !== '--heavy');
const rawShard = process.env.SHELL_TEST_SHARD?.trim() || '';
if (rawShard && !/^\d+\/\d+$/.test(rawShard)) {
  console.error(
    `[test-electron] invalid SHELL_TEST_SHARD="${rawShard}" (expected "<index>/<total>")`,
  );
  process.exit(1);
}
const hasExplicitShardArg = forwardedArgs.some(
  (arg) => arg === '--shard' || arg.startsWith('--shard='),
);
const shardArgs = rawShard && !hasExplicitShardArg ? [`--shard=${rawShard}`] : [];

const maxWorkers = isHeavyFlag
  ? process.env.SHELL_TEST_MAX_WORKERS?.trim() || '1'
  : process.env.SHELL_TEST_MAX_WORKERS?.trim() || '2';

// Isolate user-home / appdata so shell tests never read or write the developer's real
// `~/.closure` (which on dev hosts contains DPAPI/safeStorage keys that fail closed under
// ELECTRON_RUN_AS_NODE=1 and causes Windows PowerShell `process.env.HOME === undefined` drift).
// Keep LOCALAPPDATA / TEMP / TMP intact so Playwright browsers and os.tmpdir() remain unaffected.
const shouldIsolateHome =
  process.env.CLOSURE_TEST_KEEP_REAL_HOME !== '1' &&
  !process.env.CLOSURE_PRIVATE_PROFILE &&
  !process.env.ORISON_PRIVATE_PROFILE;
let isolatedHomeDir = null;
const childEnv = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  ...(isHeavyFlag ? { CLOSURE_TEST_LANE: 'heavy', VITEST_MAX_WORKERS: maxWorkers } : {}),
};
if (shouldIsolateHome) {
  const canonicalTmpDir = realpathSync(tmpdir());
  isolatedHomeDir = mkdtempSync(path.join(canonicalTmpDir, 'closure-shell-test-home-'));
  const isolatedAppData = path.join(isolatedHomeDir, 'appdata');
  mkdirSync(isolatedAppData, { recursive: true });
  childEnv.HOME = isolatedHomeDir;
  childEnv.USERPROFILE = isolatedHomeDir;
  childEnv.APPDATA = isolatedAppData;
  // Clear inherited XDG_* overrides (e.g. from scripts/run-tests.mjs for Turbo) so Linux
  // tests resolve XDG paths under os.homedir() (isolatedHomeDir by default, or each test's
  // mocked os.homedir() such as worldStateScale/retrievalScale) instead of colliding on one
  // shared SQLite DB across concurrent Vitest worker threads.
  delete childEnv.XDG_CONFIG_HOME;
  delete childEnv.XDG_DATA_HOME;
  delete childEnv.XDG_STATE_HOME;
  delete childEnv.XDG_CACHE_HOME;
}
const cleanupIsolatedHome = () => {
  if (!isolatedHomeDir) return;
  const dir = isolatedHomeDir;
  isolatedHomeDir = null;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on Windows where delayed handles may linger briefly.
  }
};

const child = spawn(
  electronExe,
  [vitestCli, 'run', `--maxWorkers=${maxWorkers}`, ...shardArgs, ...forwardedArgs],
  {
    cwd: shellRoot,
    stdio: 'inherit',
    env: childEnv,
  },
);
const forward = (signal) => child.kill(signal);
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));
child.on('error', (error) => {
  cleanupIsolatedHome();
  console.error(`[test-electron] failed to launch ${electronExe}:`, error);
  process.exit(1);
});
child.on('close', (code, signal) => {
  cleanupIsolatedHome();
  // 透传子退出码——本启动器自身不得吞改测试结果（wrapper exit0 不算证据）。
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
