import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeAllDbs,
  openManagedSqliteDatabase,
  shrinkAllManagedSqliteMemory,
} from '@closure/storage-engine/db';
import {
  DEFAULT_LOCAL_MODEL_IDLE_UNLOAD_MS,
  MEMORY_SLIMMING_DISABLED_CHROMIUM_FEATURES,
  MEMORY_SLIMMING_ENABLED_CHROMIUM_FEATURES,
  SQLITE_READONLY_CACHE_SIZE_KIB,
  SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES,
  SQLITE_WRITABLE_CACHE_SIZE_KIB,
  applyMemorySlimmingChromiumSwitches,
  createIdleUnloadController,
  registerMainMemoryTrimHook,
  resolveIdleUnloadMs,
  runRegisteredMainMemoryTrims,
  startMainMemoryTrimMaintenance,
  stopMainMemoryTrimMaintenance,
} from '@closure/pi-runtime-host/runtime/memorySlimming';
import {
  wrapEmbeddingProviderWithIdleActivity,
  wrapRerankBackendWithIdleActivity,
} from '@closure/pi-runtime-host/model/localEmbedding/idleResidencyTracker';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { EmbeddingSettings } from '../main/model/embeddingSettings';
import { RerankerResources } from '../main/model/rerankerResources';
import type { LocalRerankSession } from '@closure/shell-core/model/localReranker/types';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  stopMainMemoryTrimMaintenance();
  closeAllDbs();
  while (tempDirs.length > 0) {
    rmBestEffort(tempDirs.pop()!);
  }
});

describe('Wave 3C: Memory Slimming & Dev Branding Guardrails', () => {
  it('resolves idle unload durations cleanly from explicit options and env vars', () => {
    const k = 'CLOSURE_LOCAL_MODEL_IDLE_UNLOAD_MS';
    const d = DEFAULT_LOCAL_MODEL_IDLE_UNLOAD_MS;
    expect(resolveIdleUnloadMs(undefined, k, d, {})).toBe(300_000);
    expect(resolveIdleUnloadMs(undefined, k, d, { [k]: '45000' })).toBe(45_000);
    expect(resolveIdleUnloadMs(undefined, k, d, { [k]: 'off' })).toBe(0);
    expect(resolveIdleUnloadMs(0, k, d, {})).toBe(0);
    expect(resolveIdleUnloadMs(120, k, d, {})).toBe(120);
  });

  it('keeps local models resident during active calls, unloads once idle, and cancels timer on dispose', async () => {
    let loaded = true;
    let clock = 1000;
    let unloadCount = 0;
    const ctrl = createIdleUnloadController({
      label: 'test-local-model',
      idleMs: 50,
      now: () => clock,
      isLoaded: () => loaded,
      onUnload: async () => {
        unloadCount += 1;
        loaded = false;
      },
    });
    const release = ctrl.beginActive();
    clock += 200;
    expect(await ctrl.triggerIfIdleNow()).toBe(false);
    expect(loaded).toBe(true);
    release();
    expect(ctrl.getStats()).toMatchObject({ activeCount: 0, timerArmed: true });
    expect(await ctrl.triggerIfIdleNow()).toBe(false);
    clock += 60;
    expect(await ctrl.triggerIfIdleNow()).toBe(true);
    expect(loaded).toBe(false);
    expect(unloadCount).toBe(1);
    loaded = true;
    ctrl.touch();
    ctrl.dispose();
    expect(ctrl.getStats()).toMatchObject({ disposed: true, timerArmed: false });
    clock += 500;
    expect(await ctrl.triggerIfIdleNow()).toBe(false);
    expect(unloadCount).toBe(1);
  });

  it('tracks active embedding & rerank calls via residency wrappers to block mid-flight idle unload', async () => {
    const embedGate = deferred<unknown>();
    const scoreGate = deferred<number[]>();
    let clock = 0;
    let unloaded = false;
    const ctrl = createIdleUnloadController({
      label: 'shared-onnx',
      idleMs: 25,
      now: () => clock,
      isLoaded: () => !unloaded,
      onUnload: async () => {
        unloaded = true;
      },
    });
    const provider = wrapEmbeddingProviderWithIdleActivity(
      { descriptor: {} as never, embed: (() => embedGate.promise) as never },
      ctrl,
    );
    const rerank = wrapRerankBackendWithIdleActivity(
      {
        load: async () => ({
          fingerprint: 'fp',
          tokenizer: { count: async () => 1, countPair: async () => 2 },
          score: () => scoreGate.promise,
          dispose: async () => {},
        }),
      },
      ctrl,
    );
    const embedPending = provider.embed({} as never, []);
    clock += 100;
    expect(await ctrl.triggerIfIdleNow()).toBe(false);
    embedGate.resolve({ vectors: [] });
    await embedPending;
    const session = await rerank.load(new AbortController().signal);
    const scorePending = session.score('q', ['doc'], new AbortController().signal);
    clock += 100;
    expect(await ctrl.triggerIfIdleNow()).toBe(false);
    scoreGate.resolve([0.9]);
    expect(await scorePending).toEqual([0.9]);
    clock += 50;
    expect(await ctrl.triggerIfIdleNow()).toBe(true);
    expect(unloaded).toBe(true);
    ctrl.dispose();
  });

  it('enforces bounded SQLite memory pragmas, shrinks open DBs, and merges Chromium VideoCaptureService switches', () => {
    const dir = makeTempDir('closure-sqlite-mem-');
    const dbPath = path.join(dir, 'bounded.sqlite');
    const rw = openManagedSqliteDatabase(dbPath, { journalMode: 'WAL' });
    expect(Number(rw.pragma('cache_size', { simple: true }))).toBe(-SQLITE_WRITABLE_CACHE_SIZE_KIB);
    expect(Number(rw.pragma('mmap_size', { simple: true }))).toBe(0);
    expect(Number(rw.pragma('journal_size_limit', { simple: true }))).toBe(
      SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES,
    );
    const ro = openManagedSqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
    expect(Number(ro.pragma('cache_size', { simple: true }))).toBe(-SQLITE_READONLY_CACHE_SIZE_KIB);
    expect(shrinkAllManagedSqliteMemory()).toBeGreaterThanOrEqual(2);
    const customTrim = vi.fn();
    const unregister = registerMainMemoryTrimHook('test-trim', customTrim);
    expect(runRegisteredMainMemoryTrims().failed).toBe(0);
    expect(customTrim).toHaveBeenCalledTimes(1);
    unregister();
    startMainMemoryTrimMaintenance(60_000)();
    const switches = new Map<string, string>([['disable-features', 'CalculateNativeWinOcclusion']]);
    const applied = applyMemorySlimmingChromiumSwitches({
      getSwitchValue: (name) => switches.get(name) ?? '',
      appendSwitch: (name, value) => {
        switches.set(name, value ?? '');
      },
    });
    expect(applied.disabledFeatures).toContain('CalculateNativeWinOcclusion');
    for (const f of MEMORY_SLIMMING_DISABLED_CHROMIUM_FEATURES)
      expect(applied.disabledFeatures).toContain(f);
    for (const f of MEMORY_SLIMMING_ENABLED_CHROMIUM_FEATURES)
      expect(applied.enabledFeatures).toContain(f);
  });

  it('stages a branded dev Closure.exe without mutating electron.exe, hits warm cache, and rejects same-dir outDir', async () => {
    const repoRoot = path.resolve(__dirname, '../../../../..');
    const scriptPath = path.join(repoRoot, 'scripts', 'prepare-dev-electron-brand.mjs');
    const srcElectron = path.join(
      repoRoot,
      'apps/desktop/client/shell/node_modules/electron/dist/electron.exe',
    );
    if (process.platform !== 'win32' || !existsSync(srcElectron)) return;
    const beforeHash = createHash('sha256').update(readFileSync(srcElectron)).digest('hex');
    const beforeMtime = statSync(srcElectron).mtimeMs;
    const outDir = makeTempDir('closure-dev-brand-');
    const mod = (await import(pathToFileURL(scriptPath).href)) as {
      prepareDevElectronBrand: (opts: Record<string, unknown>) => {
        ok: boolean;
        skipped: boolean;
        reason: string;
        executablePath: string;
      };
    };
    const t0 = Date.now();
    const first = mod.prepareDevElectronBrand({ repoRoot, outDir });
    const firstMs = Date.now() - t0;
    expect(first.ok && !first.skipped && first.reason === 'patched').toBe(true);
    expect(path.basename(first.executablePath)).toBe('Closure.exe');
    expect(createHash('sha256').update(readFileSync(srcElectron)).digest('hex')).toBe(beforeHash);
    expect(statSync(srcElectron).mtimeMs).toBe(beforeMtime);
    const t1 = Date.now();
    const second = mod.prepareDevElectronBrand({ repoRoot, outDir });
    expect(second.skipped && second.reason === 'fingerprint-match').toBe(true);
    expect(Date.now() - t1).toBeLessThan(Math.max(1000, firstMs));
    const infoJson = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `(Get-Item -LiteralPath '${first.executablePath.replace(/'/g, "''")}').VersionInfo | Select-Object FileDescription,ProductName,OriginalFilename | ConvertTo-Json -Compress`,
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
    expect(JSON.parse(infoJson)).toEqual({
      FileDescription: 'Closure',
      ProductName: 'Closure',
      OriginalFilename: 'Closure.exe',
    });
    expect(() =>
      mod.prepareDevElectronBrand({
        repoRoot,
        electronDistDir: path.dirname(srcElectron),
        outDir: path.dirname(srcElectron),
      }),
    ).toThrow(/outDir must not equal electronDistDir/);
    const srcDefaultAppAsar = path.join(path.dirname(srcElectron), 'resources', 'default_app.asar');
    const hadDefaultAppAsar = existsSync(srcDefaultAppAsar);
    rmBestEffort(outDir);
    if (hadDefaultAppAsar) {
      expect(existsSync(srcDefaultAppAsar)).toBe(true);
    }
  });

  it('replaces same-size ZIP-epoch v8_context_snapshot.bin and prunes stale files when upgrading Electron dist', async () => {
    const repoRoot = path.resolve(__dirname, '../../../../..');
    const scriptPath = path.join(repoRoot, 'scripts', 'prepare-dev-electron-brand.mjs');
    const srcElectron = path.join(
      repoRoot,
      'apps/desktop/client/shell/node_modules/electron/dist/electron.exe',
    );
    if (process.platform !== 'win32' || !existsSync(srcElectron)) return;
    const mod = (await import(pathToFileURL(scriptPath).href)) as {
      DEV_BRAND_SCHEMA_VERSION: number;
      prepareDevElectronBrand: (opts: Record<string, unknown>) => {
        ok: boolean;
        skipped: boolean;
        reason: string;
        fingerprintPath: string;
      };
    };
    expect(mod.DEV_BRAND_SCHEMA_VERSION).toBe(2);
    const zipEpoch = new Date('1980-01-01T00:00:00Z');
    const makeDist = (version: string, snapFill: number, extraFile?: string) => {
      const dist = makeTempDir(`closure-electron-${version}-`);
      const exePath = path.join(dist, 'electron.exe');
      copyFileSync(srcElectron, exePath);
      utimesSync(exePath, zipEpoch, zipEpoch);
      writeFileSync(path.join(dist, 'version'), `${version}\n`, 'utf8');
      const snapPath = path.join(dist, 'v8_context_snapshot.bin');
      writeFileSync(snapPath, Buffer.alloc(1024, snapFill));
      utimesSync(snapPath, zipEpoch, zipEpoch);
      mkdirSync(path.join(dist, 'locales'), { recursive: true });
      writeFileSync(path.join(dist, 'locales', 'en-US.pak'), `locale-${version}`, 'utf8');
      if (extraFile) writeFileSync(path.join(dist, extraFile), 'stale', 'utf8');
      return dist;
    };
    const v1Dir = makeDist('45.8.0', 0x41, 'stale-v1-only.pak');
    const v2Dir = makeDist('45.8.2', 0x42);
    const outDir = makeTempDir('closure-dev-brand-upgrade-');

    const first = mod.prepareDevElectronBrand({ repoRoot, electronDistDir: v1Dir, outDir });
    expect(first.ok && !first.skipped && first.reason === 'patched').toBe(true);
    expect(readFileSync(path.join(outDir, 'v8_context_snapshot.bin'))).toEqual(
      Buffer.alloc(1024, 0x41),
    );
    expect(existsSync(path.join(outDir, 'stale-v1-only.pak'))).toBe(true);
    expect(JSON.parse(readFileSync(first.fingerprintPath, 'utf8'))).toMatchObject({
      schemaVersion: 2,
      electronVersion: '45.8.0',
      sourceElectronRealPath: realpathSync(path.join(v1Dir, 'electron.exe')),
    });

    const second = mod.prepareDevElectronBrand({ repoRoot, electronDistDir: v2Dir, outDir });
    expect(second.ok && !second.skipped && second.reason === 'patched').toBe(true);
    expect(readFileSync(path.join(outDir, 'v8_context_snapshot.bin'))).toEqual(
      Buffer.alloc(1024, 0x42),
    );
    expect(readFileSync(path.join(outDir, 'locales', 'en-US.pak'), 'utf8')).toBe('locale-45.8.2');
    expect(existsSync(path.join(outDir, 'stale-v1-only.pak'))).toBe(false);
    expect(JSON.parse(readFileSync(second.fingerprintPath, 'utf8'))).toMatchObject({
      schemaVersion: 2,
      electronVersion: '45.8.2',
      sourceElectronRealPath: realpathSync(path.join(v2Dir, 'electron.exe')),
    });
  });

  it('[3C-1] serializes acquireLocalRerankBackend against closeRerankRuntime and tracks loaded reranker calls across unloadForIdle', async () => {
    const dir = makeTempDir('closure-rerank-race-');
    const resources = createLocalResources();
    // 1. EmbeddingSettings: acquireLocalRerankBackend waits for in-flight rerankClosing cleanly.
    const settings = new EmbeddingSettings({
      packageRoot: path.join(dir, 'pkg'),
      writableRoot: path.join(dir, 'writable'),
      runtimeDirectory: path.join(dir, 'rt'),
      workerEntry: path.join(dir, 'w.cjs'),
      vectorDirectory: path.join(dir, 'vec'),
      resources,
      utility: { fork: vi.fn() as never },
      readConfig: () => ({ keys: [], embeddingBackend: 'remote' }) as never,
      retireVector: async () => {},
      prepareVector: () => ({ kind: 'initial-provider', owner: {} as never }),
      publishedVectorOwner: () => undefined,
      idleUnloadMs: 0,
    });
    const closeGate = deferred();
    const retireGate = deferred();
    let settled = false;
    const closingOwner = {
      residency: {
        broker: {
          get settled() {
            return settled;
          },
          evidence: { state: 'stopping', accepting: false },
        },
      },
      shutdown: async () => {
        await closeGate.promise;
        settled = true;
      },
      retireFailed: async () => {
        settled = true;
      },
    };
    const internal = settings as unknown as {
      local: unknown;
      retiring: Promise<void> | undefined;
      rerankRuntime: unknown;
      closeRerankRuntime: () => Promise<void>;
    };
    const trackPending = (p: Promise<unknown>) => {
      let done = false;
      const mark = () => {
        done = true;
      };
      void p.then(mark, mark);
      return () => done;
    };
    // 1a. Waits for shared-carrier idle teardown (`this.retiring`) instead of throwing unavailable.
    internal.local = {
      residency: {
        broker: { settled: false, evidence: { state: 'stopping', accepting: false } },
        runtime: { state: 'retiring' },
      },
    };
    internal.retiring = retireGate.promise.then(() => {
      internal.local = undefined;
      internal.retiring = undefined;
    });
    const afterRetireP = settings.acquireLocalRerankBackend();
    const afterRetireDone = trackPending(afterRetireP);
    await sleep(15);
    expect(afterRetireDone()).toBe(false);
    retireGate.resolve();
    await expect(afterRetireP).rejects.not.toThrow(/Embedding carrier is opening or retiring/);
    // 1b. Waits for in-flight rerankClosing cleanly.
    internal.rerankRuntime = closingOwner;
    const closePromise = internal.closeRerankRuntime();
    const acquirePromise = settings.acquireLocalRerankBackend();
    const acquireDone = trackPending(acquirePromise);
    await sleep(15);
    expect(acquireDone()).toBe(false);
    closeGate.resolve();
    await closePromise;
    await expect(acquirePromise).rejects.not.toThrow(/Shared runtime carrier changed/);
    expect(internal.rerankRuntime).not.toBe(closingOwner);
    settings.stopAdmission();

    // 2. RerankerResources: loaded getCallableProvider tracks activeCalls & ensureLoadedForCall awaits releasing without bricking.
    const disposeGate = deferred();
    const scoreGate = deferred();
    let loadCount = 0;
    const makeSession = (id: number): LocalRerankSession => ({
      fingerprint: `fp-${id}`,
      tokenizer: { count: async () => 1, countPair: async () => 2 },
      score: async (_q, docs) => {
        await scoreGate.promise;
        return docs.map(() => 0.8);
      },
      dispose: async () => {
        if (id === 1) await disposeGate.promise;
      },
    });
    const svc = new RerankerResources({
      core: {
        sharedLocalResources: resources,
        inspectLocalRerankRuntime: async () => ({ available: true as const }),
        acquireLocalRerankBackend: async () => ({
          backend: { load: async () => makeSession(++loadCount) },
          resources,
          isCurrent: () => true,
          invalidated: new Promise<void>(() => {}),
          retire: async () => {},
        }),
      },
      packageRoot: path.join(dir, 'rpkg'),
      writableRoot: path.join(dir, 'rw'),
      offline: true,
    });
    const artifacts = (svc as unknown as { artifacts: Record<string, unknown> }).artifacts;
    vi.spyOn(artifacts, 'snapshot', 'get').mockReturnValue({
      phase: 'downloaded',
      totalBytes: 1,
      totalFiles: 1,
      verifiedFiles: 1,
      receivedBytes: 1,
      operationId: null,
      speedBytesPerSec: null,
    });
    artifacts.getVerifiedDirectory = vi.fn(async () => dir);
    expect((await svc.command({ action: 'load' })).ok).toBe(true);
    const callable = svc.getCallableProvider()!;
    const scoreP = callable.score(
      {
        projectId: 'p1',
        requestId: 'r1',
        logicalQueryId: 'q1',
        priority: 'foreground',
        selectionRevision: callable.selectionRevision,
      },
      'q',
      ['d'],
    );
    await sleep(10);
    expect(svc.isIdleUnloadBlocked()).toBe(true);
    scoreGate.resolve();
    expect(await scoreP).toEqual([0.8]);
    const unloadP = svc.unloadForIdle();
    await sleep(10);
    const reloadP = svc.ensureLoadedForCall();
    disposeGate.resolve();
    expect(await reloadP).toBeDefined();
    await unloadP;
    expect(loadCount).toBe(2);
    expect(svc.snapshot.state).toBe('loaded');
    expect(svc.snapshot.error).toBeUndefined();
    expect(svc.getCallableProvider()).toBeDefined();
    await svc.close();
  });
});
