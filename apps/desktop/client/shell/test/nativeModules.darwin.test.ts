import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@photostructure/sqlite-vec', () => ({
  getLoadablePath: vi.fn(() => {
    throw new Error('force packaged darwin fallback in unit test');
  }),
}));
import { resetSqliteVecState, resolveSqliteVecExtensionPath } from '../main/db/sqliteVecLoader';
import { isolatedMediaEnvironment, terminateTree } from '../main/research/media/mediaProcess';
import {
  ocrPdfPagesWithWindowsNative,
  runWindowsNativeOcr,
  runWindowsNativeOcrBuffer,
} from '../main/research/windowsNativeOcr';
import {
  admitEmbeddingRuntime,
  embeddingRuntimeCatalog,
} from '../main/model/localEmbedding/owner/admission';
import { RerankerResources } from '../main/model/rerankerResources';
import { createLocalResources } from '../main/runtime/localResources';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const origPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
const origArchDescriptor = Object.getOwnPropertyDescriptor(process, 'arch');
const origResourcesPathDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

function mockPlatformAndArch(
  platform: NodeJS.Platform,
  arch: string,
  resourcesPath?: string,
): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  if (resourcesPath !== undefined) {
    Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
  }
}

function restoreProcessProps(): void {
  if (origPlatformDescriptor) Object.defineProperty(process, 'platform', origPlatformDescriptor);
  if (origArchDescriptor) Object.defineProperty(process, 'arch', origArchDescriptor);
  if (origResourcesPathDescriptor) {
    Object.defineProperty(process, 'resourcesPath', origResourcesPathDescriptor);
  } else {
    delete (process as unknown as Record<string, unknown>).resourcesPath;
  }
}

afterEach(() => {
  restoreProcessProps();
  resetSqliteVecState();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('macOS native modules, media process isolation, and graceful degradation', () => {
  it('sqliteVecLoader resolves packaged darwin-arm64/vec0.dylib and darwin-x64/vec0.dylib', () => {
    const fakeResources = makeTempDir('closure-sqlitevec-darwin-');
    const arm64Dylib = path.join(
      fakeResources,
      'app.asar.unpacked',
      'node_modules',
      '@photostructure',
      'sqlite-vec',
      'dist',
      'darwin-arm64',
      'vec0.dylib',
    );
    mkdirSync(path.dirname(arm64Dylib), { recursive: true });
    writeFileSync(arm64Dylib, 'fake-mach-o-dylib');

    mockPlatformAndArch('darwin', 'arm64', fakeResources);
    const resolvedArm64 = resolveSqliteVecExtensionPath();
    expect(resolvedArm64).not.toBeNull();
    expect(resolvedArm64!.endsWith('vec0.dylib')).toBe(true);
    expect(resolvedArm64!.replace(/\\/g, '/')).toContain('darwin-arm64/vec0.dylib');
    expect(existsSync(resolvedArm64!)).toBe(true);

    const x64Dylib = path.join(
      fakeResources,
      'app.asar.unpacked',
      'node_modules',
      '@photostructure',
      'sqlite-vec',
      'dist',
      'darwin-x64',
      'vec0.dylib',
    );
    mkdirSync(path.dirname(x64Dylib), { recursive: true });
    writeFileSync(x64Dylib, 'fake-mach-o-x64-dylib');

    mockPlatformAndArch('darwin', 'x64', fakeResources);
    const resolvedX64 = resolveSqliteVecExtensionPath();
    expect(resolvedX64).not.toBeNull();
    expect(resolvedX64!.replace(/\\/g, '/')).toContain('darwin-x64/vec0.dylib');
    expect(existsSync(resolvedX64!)).toBe(true);
  });

  it('mediaProcess isolates TMPDIR alongside TEMP/TMP and terminates POSIX groups with SIGTERM -> SIGKILL', async () => {
    const mediaRoot = makeTempDir('closure-media-env-');
    const env = isolatedMediaEnvironment(mediaRoot);
    expect(env.TMPDIR).toBe(path.join(mediaRoot, 'tmpdir'));
    expect(env.TEMP).toBe(path.join(mediaRoot, 'temp'));
    expect(env.TMP).toBe(path.join(mediaRoot, 'tmp'));
    expect(existsSync(env.TMPDIR!)).toBe(true);

    const signals: Array<{ pid: number; sig: NodeJS.Signals | number }> = [];
    let alive = true;
    await terminateTree(7777, {
      platform: 'darwin',
      graceMs: 20,
      forceKillWaitMs: 10,
      sleepFn: async () => {},
      killFn: (pid, sig) => {
        signals.push({ pid, sig });
        if (sig === 0) {
          if (!alive) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return true;
        }
        if (sig === 'SIGKILL') alive = false;
        return true;
      },
    });

    expect(signals[0]).toEqual({ pid: -7777, sig: 'SIGTERM' });
    expect(signals.some((s) => s.pid === -7777 && s.sig === 'SIGKILL')).toBe(true);
  });

  it('windowsNativeOcr degrades cleanly to null on darwin without spawning powershell', async () => {
    const execSpy = vi.fn();
    expect(
      await runWindowsNativeOcr('/tmp/page.png', {
        platform: 'darwin',
        fileExists: () => true,
        execFileFn: execSpy,
      }),
    ).toBeNull();
    expect(
      await runWindowsNativeOcrBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47]), '.png', {
        platform: 'darwin',
        execFileFn: execSpy,
      }),
    ).toBeNull();
    expect(
      await ocrPdfPagesWithWindowsNative(Buffer.from('%PDF-1.4\n'), {
        platform: 'darwin',
        execFileFn: execSpy,
      }),
    ).toBeNull();
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('embeddingRuntimeCatalog, admitEmbeddingRuntime, and RerankerResources degrade cleanly on darwin without crashing', async () => {
    const workRoot = makeTempDir('closure-rerank-darwin-');
    mockPlatformAndArch('darwin', 'arm64');

    const catalog = embeddingRuntimeCatalog('darwin', 'arm64');
    // Either undefined or missingArtifacts non-empty until macOS ORT bundle is calibrated
    if (catalog) {
      expect(catalog.files.length === 0 || catalog.missingArtifacts.length > 0).toBe(true);
    }

    await expect(admitEmbeddingRuntime(workRoot)).rejects.toThrow(
      /not admitted for darwin\/arm64/i,
    );

    const localResources = createLocalResources();
    const reranker = new RerankerResources({
      core: {
        sharedLocalResources: localResources,
        acquireLocalRerankBackend: vi.fn(),
        inspectLocalRerankRuntime: vi.fn(),
      },
      packageRoot: path.join(workRoot, 'pkg'),
      writableRoot: path.join(workRoot, 'writable'),
      offline: true,
    });

    const snapshot = reranker.snapshot;
    expect(snapshot.runtimeAvailable).toBe(false);
    expect(snapshot.runtimeReason).toMatch(/darwin\/arm64/i);
    await reranker.close();
  });
});
