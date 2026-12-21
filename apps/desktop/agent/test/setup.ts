// worker 拆卸崩溃病根兜底——DB 句柄显式 close + 按需懒终结器排干：
// 仅当本测试文件真实实例化过 better-sqlite3 或加载了其原生 binding 时，才动态 import
// persistence 调 closeAllDbs() 并懒启用 + 执行 2× V8 GC（压掉 nodejs/node#65195）。
// 未触碰 SQLite 的套件跳过 persistence import、vm.runInNewContext 与 2× 全堆 GC。
//
// 动态 import 放 afterAll 内（非顶层静态 import）：setupFiles 先于测试文件的
// vi.mock 注册执行，避免把 persistence 及其依赖提前钉进模块缓存。
// 运行时启 gc：--expose-gc 对 worker_threads execArgv 非法，改 v8.setFlagsFromString + vm。
import { afterAll } from 'vitest';
import Module, { createRequire } from 'node:module';
import v8 from 'node:v8';
import vm from 'node:vm';

const TRACKER_INSTALLED_SYM = Symbol.for('closure.agent.vitest.sqliteTrackerInstalled');
const SQLITE_OPEN_COUNT_SYM = Symbol.for('closure.agent.vitest.sqliteOpenCount');
const CACHED_GC_SYM = Symbol.for('closure.agent.vitest.cachedGc');

// Anchor tracker state on the shared host `Module` object instead of `globalThis`,
// because `vmThreads` isolates `globalThis` per test file while sharing `Module._load`
// across files in the same worker thread (avoiding stacked `_load` proxies).
type TrackerHost = typeof Module & {
  [TRACKER_INSTALLED_SYM]?: boolean;
  [SQLITE_OPEN_COUNT_SYM]?: number;
  [CACHED_GC_SYM]?: (() => void) | null;
};

const g = Module as TrackerHost;
const requireFromSetup = createRequire(import.meta.url);

function getSqliteOpenCount(): number {
  return g[SQLITE_OPEN_COUNT_SYM] ?? 0;
}

function bumpSqliteOpenCount(): void {
  g[SQLITE_OPEN_COUNT_SYM] = getSqliteOpenCount() + 1;
}

function wrapBetterSqlite3(exported: unknown): unknown {
  if (typeof exported !== 'function') return exported;
  const fn = exported as ((...args: unknown[]) => unknown) & { __closureTracked?: boolean };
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
    if (resolved) (globalThis as { gc?: () => void }).gc = resolved;
    return resolved;
  } catch {
    g[CACHED_GC_SYM] = null;
    return null;
  }
}

installSqliteTrackerOnce();

const openCountAtFileStart = getSqliteOpenCount();
const hadNativeCacheAtFileStart = hasBetterSqliteNativeInCache();

afterAll(async () => {
  const sqliteTouched =
    getSqliteOpenCount() > openCountAtFileStart ||
    (!hadNativeCacheAtFileStart && hasBetterSqliteNativeInCache());
  if (!sqliteTouched) return;

  const startedAt = performance.now();
  const { closeAllDbs } = await import('../src/agent/persistence');
  const importedAt = performance.now();
  closeAllDbs();
  const gc = getLazyGc();
  if (typeof gc === 'function') {
    gc();
    gc();
  }
  const elapsedMs = Math.round(performance.now() - startedAt);
  if (elapsedMs > 2_000)
    console.warn('owned fixture teardown', {
      pid: process.pid,
      importMs: Math.round(importedAt - startedAt),
      cleanupMs: Math.round(performance.now() - importedAt),
      elapsedMs,
    });
}, 30_000);
