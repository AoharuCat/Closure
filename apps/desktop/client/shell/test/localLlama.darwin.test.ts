import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMacosLlamaSpawnEnv,
  hasUsableMacosLlamaRuntimeFiles,
  isAllowedMacosSystemSymlinkAncestor,
  isAllowedRuntimeDylibVersionSymlink,
  resolveMacosLlamaBackendConfig,
  resolveMacosOfficialLlamaArtifactSpec,
} from '@closure/pi-runtime-host/model/localLlama/macosRuntimeSupport';
import { resolveOfficialLlamaRuntimeArtifact } from '@closure/pi-runtime-host/model/localLlama/llamaRuntimeDownloader';
import { LocalLlamaError } from '@closure/shell-core/model/localLlama/catalog';
import {
  sameNormalizedExecutablePath,
  terminateProcessByPid,
} from '@closure/shell-core/platform/adapter/sharedProcess';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('macOS localLlama Metal/CPU runtime support & POSIX process cleanup', () => {
  it('selects Metal (-ngl 99) for darwin/arm64 and CPU (-ngl 0) for darwin/x64', () => {
    const arm = resolveMacosLlamaBackendConfig('arm64');
    expect(arm.backend).toBe('metal');
    expect(arm.gpuLayers).toBe(99);
    expect(arm.executableName).toBe('llama-server');
    expect(arm.requiredDylibGlobs).toContain('libggml-metal*.dylib');
    expect(arm.metalResources).toContain('default.metallib');

    const intel = resolveMacosLlamaBackendConfig('x64');
    expect(intel.backend).toBe('cpu');
    expect(intel.gpuLayers).toBe(0);
    expect(intel.executableName).toBe('llama-server');
    expect(intel.metalResources).toEqual([]);

    expect(() => resolveMacosLlamaBackendConfig('ia32')).toThrow(LocalLlamaError);
  });

  it('exposes honest uncalibrated macOS artifact spec and Fails Closed on online download without fabricating SHA-256', () => {
    const armSpec = resolveMacosOfficialLlamaArtifactSpec('arm64');
    expect(armSpec.target).toEqual({ platform: 'darwin', arch: 'arm64', backend: 'metal' });
    expect(armSpec.checksumCalibrated).toBe(false);
    expect(armSpec.expectedSha256).toBeNull();
    expect(armSpec.gpuLayers).toBe(99);

    const x64Spec = resolveMacosOfficialLlamaArtifactSpec('x64');
    expect(x64Spec.target).toEqual({ platform: 'darwin', arch: 'x64', backend: 'cpu' });
    expect(x64Spec.checksumCalibrated).toBe(false);
    expect(x64Spec.expectedSha256).toBeNull();
    expect(x64Spec.gpuLayers).toBe(0);

    expect(() => resolveOfficialLlamaRuntimeArtifact('darwin', 'arm64')).toThrow(
      /macos-runtime-checksum-uncalibrated/,
    );
    expect(() => resolveOfficialLlamaRuntimeArtifact('darwin', 'x64')).toThrow(
      /macos-runtime-checksum-uncalibrated/,
    );
  });

  it('hasUsableMacosLlamaRuntimeFiles checks executable X_OK, .dylib, and .metallib across flat and darwin-<arch> layouts', () => {
    const catalog = {
      executable: 'llama-server',
      target: { platform: 'darwin' as const, arch: 'arm64' as const, backend: 'metal' as const },
      runtimeFiles: [
        { path: 'llama-server', bytes: 100, sha256: 'a'.repeat(64) },
        { path: 'libllama.dylib', bytes: 100, sha256: 'b'.repeat(64) },
        { path: 'default.metallib', bytes: 100, sha256: 'c'.repeat(64) },
      ],
    };

    const flatRoot = makeTempDir('closure-llama-flat-');
    writeFileSync(path.join(flatRoot, 'llama-server'), 'bin');
    writeFileSync(path.join(flatRoot, 'libllama.dylib'), 'dylib');
    writeFileSync(path.join(flatRoot, 'default.metallib'), 'metal');

    const accessOk = vi.fn();
    expect(
      hasUsableMacosLlamaRuntimeFiles(flatRoot, catalog, {
        platform: 'darwin',
        accessSync: accessOk,
      }),
    ).toBe(true);
    expect(accessOk).toHaveBeenCalledTimes(1);

    // Missing X_OK -> false
    expect(
      hasUsableMacosLlamaRuntimeFiles(flatRoot, catalog, {
        platform: 'darwin',
        accessSync: () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
      }),
    ).toBe(false);

    // Missing .metallib -> false
    rmSync(path.join(flatRoot, 'default.metallib'));
    expect(
      hasUsableMacosLlamaRuntimeFiles(flatRoot, catalog, {
        platform: 'darwin',
        accessSync: accessOk,
      }),
    ).toBe(false);

    // Nested runtime/darwin-arm64/ layout -> true
    const archBase = makeTempDir('closure-llama-arch-');
    const nestedDir = path.join(archBase, 'darwin-arm64');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(path.join(nestedDir, 'llama-server'), 'bin');
    writeFileSync(path.join(nestedDir, 'libllama.dylib'), 'dylib');
    writeFileSync(path.join(nestedDir, 'default.metallib'), 'metal');
    expect(
      hasUsableMacosLlamaRuntimeFiles(archBase, catalog, {
        platform: 'darwin',
        accessSync: accessOk,
      }),
    ).toBe(true);
  });

  it('buildMacosLlamaSpawnEnv injects TMPDIR, DYLD_FALLBACK_LIBRARY_PATH, and GGML_METAL_PATH_RESOURCES on darwin only', () => {
    const runtimeRoot = makeTempDir('closure-llama-env-');
    writeFileSync(path.join(runtimeRoot, 'default.metallib'), 'metal');

    const baseEnv: NodeJS.ProcessEnv = { LLAMA_API_KEY: 'secret-key' };
    const darwinEnv = buildMacosLlamaSpawnEnv(baseEnv, runtimeRoot, 'darwin', {
      processEnv: {},
      tmpdir: () => '/var/folders/mock/tmp',
    });

    expect(darwinEnv.LLAMA_API_KEY).toBe('secret-key');
    expect(darwinEnv.TMPDIR).toBe('/var/folders/mock/tmp');
    expect(darwinEnv.DYLD_FALLBACK_LIBRARY_PATH).toBe(runtimeRoot);
    expect(darwinEnv.GGML_METAL_PATH_RESOURCES).toBe(runtimeRoot);
    // Does not mutate input object
    expect(baseEnv.TMPDIR).toBeUndefined();

    // Without .metallib / .metal -> GGML_METAL_PATH_RESOURCES omitted
    rmSync(path.join(runtimeRoot, 'default.metallib'));
    const cpuEnv = buildMacosLlamaSpawnEnv(baseEnv, runtimeRoot, 'darwin', {
      processEnv: { TMPDIR: '/private/tmp/existing' },
    });
    expect(cpuEnv.TMPDIR).toBe('/private/tmp/existing');
    expect(cpuEnv.DYLD_FALLBACK_LIBRARY_PATH).toBe(runtimeRoot);
    expect(cpuEnv.GGML_METAL_PATH_RESOURCES).toBeUndefined();

    // Non-darwin leaves env untouched
    const winEnv = buildMacosLlamaSpawnEnv(baseEnv, runtimeRoot, 'win32');
    expect(winEnv).toEqual(baseEnv);
  });

  it('allows macOS /var & /tmp system symlink ancestors and sibling .dylib version symlinks while rejecting malicious symlinks', () => {
    expect(isAllowedMacosSystemSymlinkAncestor('/var', 'darwin')).toBe(true);
    expect(isAllowedMacosSystemSymlinkAncestor('/tmp', 'darwin')).toBe(true);
    expect(isAllowedMacosSystemSymlinkAncestor('/etc', 'darwin')).toBe(true);
    expect(isAllowedMacosSystemSymlinkAncestor('/tmp/subdir', 'darwin')).toBe(false);
    expect(isAllowedMacosSystemSymlinkAncestor('/Users/alice/runtime', 'darwin')).toBe(false);
    expect(isAllowedMacosSystemSymlinkAncestor('/var', 'linux')).toBe(false);

    const rtRoot = '/Applications/Closure.app/Contents/Resources/local-llama/runtime';
    // Allowed sibling versioned .dylib symlink
    expect(
      isAllowedRuntimeDylibVersionSymlink(rtRoot, 'libllama.0.dylib', {
        platform: 'darwin',
        lstatSync: (p) => {
          const norm = p.replace(/\\/g, '/');
          if (norm.endsWith('/libllama.0.dylib')) {
            return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
          }
          return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false };
        },
        readlinkSync: () => 'libllama.dylib',
        realpathSync: (p) => {
          const norm = p.replace(/\\/g, '/');
          if (norm.endsWith('/libllama.0.dylib')) return `${rtRoot}/libllama.dylib`;
          return norm;
        },
      }),
    ).toBe(true);

    // Reject escaping symlink pointing outside runtimeRoot
    expect(
      isAllowedRuntimeDylibVersionSymlink(rtRoot, 'libevil.dylib', {
        platform: 'darwin',
        lstatSync: () => ({
          isSymbolicLink: () => true,
          isFile: () => false,
          isDirectory: () => false,
        }),
        readlinkSync: () => '../outside/libevil.dylib',
        realpathSync: () => '/tmp/libevil.dylib',
      }),
    ).toBe(false);

    // Reject symlink targeting a directory
    expect(
      isAllowedRuntimeDylibVersionSymlink(rtRoot, 'dir.dylib', {
        platform: 'darwin',
        lstatSync: (p) => {
          const norm = p.replace(/\\/g, '/');
          if (norm.endsWith('/dir.dylib')) {
            return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
          }
          return { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true };
        },
        readlinkSync: () => 'sub.dylib',
        realpathSync: (p) => {
          const norm = p.replace(/\\/g, '/');
          if (norm.endsWith('/dir.dylib')) return `${rtRoot}/sub.dylib`;
          return norm;
        },
      }),
    ).toBe(false);

    // Reject non-dylib symlink
    expect(
      isAllowedRuntimeDylibVersionSymlink(rtRoot, 'llama-server', {
        platform: 'darwin',
        lstatSync: () => ({
          isSymbolicLink: () => true,
          isFile: () => false,
          isDirectory: () => false,
        }),
        readlinkSync: () => 'other-bin',
        realpathSync: () => `${rtRoot}/other-bin`,
      }),
    ).toBe(false);
  });

  it('terminateProcessByPid uses POSIX group kill (SIGTERM -> SIGKILL with EPERM fallback) and sameNormalizedExecutablePath folds APFS case + NFC on darwin', async () => {
    const calls: Array<{ pid: number; sig: NodeJS.Signals | number | undefined }> = [];
    let alive = true;

    await terminateProcessByPid(4242, {
      platform: 'darwin',
      graceMs: 20,
      sleepFn: async () => {},
      killFn: (pid, sig) => {
        calls.push({ pid, sig });
        if (sig === 0) {
          if (!alive) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return;
        }
        if (sig === 'SIGKILL') {
          alive = false;
        }
      },
    });

    // Should target process group -4242 with SIGTERM first, then escalate to -4242 SIGKILL
    expect(calls[0]).toEqual({ pid: -4242, sig: 'SIGTERM' });
    expect(calls.some((c) => c.pid === -4242 && c.sig === 'SIGKILL')).toBe(true);

    // EPERM on -pid falls back to single pid
    const fallbackCalls: Array<{ pid: number; sig: NodeJS.Signals | number | undefined }> = [];
    await terminateProcessByPid(5151, {
      platform: 'darwin',
      graceMs: 0,
      sleepFn: async () => {},
      killFn: (pid, sig) => {
        fallbackCalls.push({ pid, sig });
        if (pid < 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        if (sig === 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      },
    });
    expect(fallbackCalls[0]).toEqual({ pid: -5151, sig: 'SIGTERM' });
    expect(fallbackCalls[1]).toEqual({ pid: 5151, sig: 'SIGTERM' });

    // sameNormalizedExecutablePath on darwin folds APFS case & NFC/NFD
    const nfc = '/Applications/Closure/Café/llama-server';
    const nfd = '/applications/closure/cafe\u0301/LLAMA-SERVER';
    expect(sameNormalizedExecutablePath(nfc, nfd, 'darwin')).toBe(true);
    expect(sameNormalizedExecutablePath('/usr/bin/Llama', '/usr/bin/llama', 'linux')).toBe(false);
  });
});
