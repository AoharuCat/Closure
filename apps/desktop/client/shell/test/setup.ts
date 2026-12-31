// worker 拆卸崩溃病根兜底——DB 句柄显式 close + 按需懒终结器排干（08-29 vitest 4 迁移专项 S1 +
// 2026-11-22 方案 A 提速）：
// 仅当本测试文件真实实例化过 better-sqlite3（经 main/db、piDurable、durableRunStore、
// graphRag、observability、@closure/desktop-agent 或直连 new Database）或触发首文件 ABI 探针时，
// 才关闭 main/db 单例句柄并按需懒启用 + 执行 2× V8 GC，把 better-sqlite3 ObjectWrap 的析构确定性
// 挪到 env 活着时执行（压掉 nodejs/node#65195 `RemoveEnvironmentCleanupHook (env) != nullptr`）。
// 未触碰真实 SQLite 的纯单测/mock 集成套件跳过原生探针、跳过 vm.runInNewContext 与 2× 全堆 GC。
//
// 容错（部分文件 vi.mock 掉整个 db/index 不导 closeDb 的形态）：mock 模块无真句柄可关——
// typeof 守卫 + try/catch 静默跳过，不为兜底钩子本身制造 suite 级红。
//
// 运行时启 gc：--expose-gc 对 worker_threads 的 execArgv 非法（node 直接
// ERR_WORKER_INVALID_EXEC_ARGV），改用 v8.setFlagsFromString + vm 新上下文取回并缓存于
// worker 线程（node 官方 trick，threads/forks 两池通用）。失败则静默 no-op。
import { afterAll, afterEach, beforeAll } from 'vitest';
import Module, { createRequire } from 'node:module';
import v8 from 'node:v8';
import vm from 'node:vm';
import { _resetBreakerForTest } from '@closure/shell-core/ipc/circuitBreaker';

const TRACKER_INSTALLED_SYM = Symbol.for('closure.vitest.sqliteTrackerInstalled');
const SQLITE_OPEN_COUNT_SYM = Symbol.for('closure.vitest.sqliteOpenCount');
const CACHED_GC_SYM = Symbol.for('closure.vitest.cachedGc');

type TrackerGlobal = typeof globalThis & {
  [TRACKER_INSTALLED_SYM]?: boolean;
  [SQLITE_OPEN_COUNT_SYM]?: number;
  [CACHED_GC_SYM]?: (() => void) | null;
  __closureCloseDbForTest?: () => void;
};

const g = globalThis as TrackerGlobal;
const requireFromSetup = createRequire(import.meta.url);

function getSqliteOpenCount(): number {
  return g[SQLITE_OPEN_COUNT_SYM] ?? 0;
}

function bumpSqliteOpenCount(): void {
  g[SQLITE_OPEN_COUNT_SYM] = getSqliteOpenCount() + 1;
}

function wrapBetterSqlite3(exported: unknown): unknown {
  if (typeof exported !== 'function') return exported;
  const fn = exported as ((...args: unknown[]) => unknown) & {
    __closureTracked?: boolean;
  };
  if (fn.__closureTracked) return fn;
  return new Proxy(fn, {
    construct(target, args, newTarget) {
      bumpSqliteOpenCount();
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      bumpSqliteOpenCount();
      return Reflect.apply(target, thisArg, args);
    },
    get(target, prop, receiver) {
      if (prop === '__closureTracked') return true;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/');
}

function isBetterSqlite3Request(request: string): boolean {
  const normalized = normalizePath(request);
  return (
    normalized === 'better-sqlite3' ||
    normalized.endsWith('/better-sqlite3') ||
    normalized.endsWith('/better-sqlite3/lib/index.js')
  );
}

function isBetterSqlite3IndexParent(parent: unknown): boolean {
  if (!parent || typeof parent !== 'object') return false;
  const filename = (parent as { filename?: unknown }).filename;
  return (
    typeof filename === 'string' && normalizePath(filename).endsWith('/better-sqlite3/lib/index.js')
  );
}

function installSqliteTrackerOnce(): void {
  if (g[TRACKER_INSTALLED_SYM]) return;
  g[TRACKER_INSTALLED_SYM] = true;
  const mod = Module as unknown as {
    _load?: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  if (typeof mod._load !== 'function') return;
  const origLoad = mod._load;
  mod._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
    const loaded = origLoad.call(this, request, parent, isMain);
    if (typeof request !== 'string') return loaded;
    if (
      request === './database' &&
      typeof loaded === 'function' &&
      isBetterSqlite3IndexParent(parent)
    ) {
      const createDatabase = loaded as (this: unknown, ...args: unknown[]) => unknown;
      return function wrappedCreateDatabase(this: unknown, ...args: unknown[]): unknown {
        return wrapBetterSqlite3(createDatabase.apply(this, args));
      };
    }
    if (isBetterSqlite3Request(request)) {
      return wrapBetterSqlite3(loaded);
    }
    return loaded;
  };
}

const BETTER_SQLITE3_PREBUILD_RE = /\/better-sqlite3\/prebuilds\/[^/]+\.node$/;

function hasBetterSqliteNativeInCache(): boolean {
  const cache = requireFromSetup.cache;
  if (!cache) return false;
  for (const key of Object.keys(cache)) {
    const normalized = normalizePath(key);
    if (normalized.endsWith('better_sqlite3.node') || BETTER_SQLITE3_PREBUILD_RE.test(normalized)) {
      return true;
    }
  }
  return false;
}

function getLazyGc(): (() => void) | null {
  if (g[CACHED_GC_SYM] !== undefined) return g[CACHED_GC_SYM];
  try {
    v8.setFlagsFromString('--expose_gc');
    const gcFn = vm.runInNewContext('gc') as (() => void) | undefined;
    const resolved = typeof gcFn === 'function' ? gcFn : null;
    g[CACHED_GC_SYM] = resolved;
    if (resolved) (globalThis as unknown as { gc?: () => void }).gc = resolved;
    return resolved;
  } catch {
    // 运行时启 gc 失败（V8 版本面变化等）——兜底降级为无 gc
    g[CACHED_GC_SYM] = null;
    return null;
  }
}

installSqliteTrackerOnce();

const openCountAtFileStart = getSqliteOpenCount();
const hadNativeCacheAtFileStart = hasBetterSqliteNativeInCache();
let probeTouchedSqlite = false;

// CR-18（c3-2 CR 批）：熔断进程内态全局兜底复位——fallback loop 族测试故意打 eligible
// 失败（429/503/timeout），不复位会在套件 <60s 窗内跨用例累计到阈值中途 open，制造
// 顺序依赖红。circuitBreaker.ts 是零依赖纯模块，静态 import 不踩 setup 注释里的
// electron/db mock 缓存坑；各测试文件自己的 per-case reset 保留（双保险），新增制造
// eligible 失败的测试文件无需再自行接线。
afterEach(() => {
  _resetBreakerForTest();
});

// better-sqlite3 加载探针（dogfood R2 #101②）：仅在 worker 1 首文件执行一次，避免其余
// 数百份无 DB 测试文件重复加载原生 binding 与创建 :memory: 连接；失败时保持原样
// process.stderr.write 横幅（绕开 vitest silent:'passed-only' 拦截，只 warn 不 fail）。
const workerId = process.env.VITEST_WORKER_ID;
const isFirstWorker = workerId === undefined || workerId === '1';
if (isFirstWorker && !process.env.ORISON_SQLITE3_ABI_PROBE_CHECKED) {
  process.env.ORISON_SQLITE3_ABI_PROBE_CHECKED = '1';
  try {
    const Database = requireFromSetup('better-sqlite3') as new (
      filename: string,
    ) => { close: () => void };
    new Database(':memory:').close();
    probeTouchedSqlite = true;
  } catch (err) {
    if (!process.env.ORISON_SQLITE3_ABI_PROBE_WARNED) {
      process.env.ORISON_SQLITE3_ABI_PROBE_WARNED = '1';
      process.stderr.write(
        '\n⚠ better-sqlite3 在当前运行时加载失败——shell 的真 db 测试套件将整族 skip。\n' +
          `  错误：${err instanceof Error ? err.message : err}\n` +
          '  better-sqlite3 13 为 N-API prebuild（Node/Electron 同一制品，无需 ABI 重建）；\n' +
          '  加载失败通常是安装损坏或平台不在 prebuild 覆盖内——重装：pnpm install --force。\n',
      );
    }
  }
}

let cleanupDomainPorts: (() => void) | undefined;

beforeAll(async () => {
  const { registerShellDomainPortsForTest } = await import('./helpers/registerShellDomainPorts');
  cleanupDomainPorts = await registerShellDomainPortsForTest();
});

afterAll(() => {
  try {
    cleanupDomainPorts?.();
  } catch {
    // Cleanup is best-effort for partial-mock suites.
  } finally {
    cleanupDomainPorts = undefined;
  }

  try {
    g.__closureCloseDbForTest?.();
  } catch {
    // mock 形态解析失败——无真句柄，无物可关
  } finally {
    delete g.__closureCloseDbForTest;
  }

  const sqliteTouched =
    probeTouchedSqlite ||
    getSqliteOpenCount() > openCountAtFileStart ||
    (!hadNativeCacheAtFileStart && hasBetterSqliteNativeInCache());

  if (sqliteTouched) {
    const gc = getLazyGc();
    if (typeof gc === 'function') {
      gc();
      gc();
    }
  }
}, 30_000);
