import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EMBEDDING_RUNTIME_ENTRY,
  ORT_COMPONENT_ENTRY,
  RUNTIME_CATALOG_SCHEMA_VERSION,
  RUNTIME_TARGET_KEYS,
  assembleTargetFiles,
  formatRuntimeTargetKey,
  getCommonRuntimeFiles,
  getEmbeddingRuntimeCatalog,
  getEmbeddingRuntimeFiles,
  getOrtComponentCatalog,
  getOrtComponentFiles,
  parseRuntimeCatalogAssetV2,
  type RawRuntimeCatalogAssetV2,
  type RuntimeCatalogFile,
  type RuntimeTargetKey,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/runtimeCatalog';
import {
  getBundledEmbeddingRuntimeRoot,
  getManagedUserDataEmbeddingRuntimeRoot,
  resolveEmbeddingRuntimeRoot,
  resolveSharpRuntimeCandidatesSync,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/runtimeRootResolver';
import {
  admitEmbeddingRuntime,
  admitEmbeddingRuntimeFromRoots,
  admitOrtComponent,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/admission';
import {
  createEmbeddingWorkerService,
  parseWorkerConfiguration,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import {
  createElectronEmbeddingTransport,
  type UtilityLauncher,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/transports';
import {
  detectImageFormatFromMagic,
  encodeRawPixelsToPng,
  resetOptionalSharpCacheForTest,
  transcodeImageToFormat,
  tryLoadOptionalSharp,
} from '@closure/media-research/imageStudio/visualPixelCodec';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_JSON_PATH = path.resolve(
  HERE,
  '../main/model/localEmbedding/owner/runtimeCatalog.json',
);

const NATIVE_RE = /(?:\.node|\.dll|\.so(?:\.\d+)*|\.dylib)$/i;
const tempDirs = new Set<string>();

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

afterEach(async () => {
  resetOptionalSharpCacheForTest();
  for (const dir of [...tempDirs]) {
    await rm(dir, { recursive: true, force: true });
    tempDirs.delete(dir);
  }
});

function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function fileEntry(relativePath: string, content: string): RuntimeCatalogFile {
  return Object.freeze({
    path: relativePath,
    size: Buffer.byteLength(content),
    sha256: sha256Of(content),
  });
}

async function writeRuntimeTree(root: string, files: ReadonlyMap<string, string>): Promise<void> {
  for (const [rel, content] of files) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
}

function buildCalibratedExternalCatalogFixture(): {
  raw: RawRuntimeCatalogAssetV2;
  targetFiles: Record<'linux-x64' | 'linux-arm64' | 'darwin-arm64', Map<string, string>>;
  ortFiles: Record<'linux-x64' | 'darwin-arm64', Map<string, string>>;
} {
  const commonContent = new Map<string, string>([
    [
      EMBEDDING_RUNTIME_ENTRY,
      'export const env = { version: "4.3.2", backends: { onnx: { versions: { node: "1.31.1" } } } };\n',
    ],
    [
      ORT_COMPONENT_ENTRY,
      'export const env = { versions: { node: "1.31.1", common: "1.31.1" } };\n',
    ],
    [
      'node_modules/sharp/package.json',
      JSON.stringify({ name: 'sharp', version: '0.35.4', main: 'index.cjs' }),
    ],
    ['node_modules/sharp/index.cjs', 'module.exports = function sharpStub() {};\n'],
  ]);
  const commonEntries = [...commonContent.entries()].map(([p, c]) => fileEntry(p, c));

  const makeTargetDelta = (platform: 'linux' | 'darwin', arch: 'x64' | 'arm64') => {
    const libName = platform === 'darwin' ? 'libonnxruntime.1.31.1.dylib' : 'libonnxruntime.so.1';
    const delta = new Map<string, string>([
      [
        `node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/onnxruntime_binding.node`,
        `ort-binding-${platform}-${arch}`,
      ],
      [
        `node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/${libName}`,
        `ort-lib-${platform}-${arch}`,
      ],
      [
        `node_modules/@img/sharp-${platform}-${arch}/lib/sharp-${platform}-${arch}-0.35.4.node`,
        `sharp-native-${platform}-${arch}`,
      ],
    ]);
    return delta;
  };

  const linuxX64Delta = makeTargetDelta('linux', 'x64');
  const linuxArm64Delta = makeTargetDelta('linux', 'arm64');
  const darwinArm64Delta = makeTargetDelta('darwin', 'arm64');

  const linuxX64Ort = new Map<string, string>([
    [ORT_COMPONENT_ENTRY, commonContent.get(ORT_COMPONENT_ENTRY)!],
    [
      'node_modules/onnxruntime-node/bin/napi-v6/linux/x64/onnxruntime_binding.node',
      linuxX64Delta.get(
        'node_modules/onnxruntime-node/bin/napi-v6/linux/x64/onnxruntime_binding.node',
      )!,
    ],
    [
      'node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so.1',
      linuxX64Delta.get('node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so.1')!,
    ],
  ]);
  const darwinArm64Ort = new Map<string, string>([
    [ORT_COMPONENT_ENTRY, commonContent.get(ORT_COMPONENT_ENTRY)!],
    [
      'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node',
      darwinArm64Delta.get(
        'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node',
      )!,
    ],
    [
      'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/libonnxruntime.1.31.1.dylib',
      darwinArm64Delta.get(
        'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/libonnxruntime.1.31.1.dylib',
      )!,
    ],
  ]);

  const uncalibrated = (name: string) => ({
    ortComponentFiles: [],
    nativeDeltaFiles: [],
    missingArtifacts: [{ name, version: '1.31.1' }],
    checksumCalibrated: false,
  });

  const raw: RawRuntimeCatalogAssetV2 = {
    schemaVersion: 2,
    versions: { transformers: '4.3.2', ort: '1.31.1', sharp: '0.35.4' },
    ortComponentEntry: ORT_COMPONENT_ENTRY,
    embeddingRuntimeEntry: EMBEDDING_RUNTIME_ENTRY,
    commonFiles: commonEntries,
    targets: {
      'win32-x64': uncalibrated('win32-x64 test uncalibrated'),
      'win32-arm64': uncalibrated('win32-arm64 test uncalibrated'),
      'darwin-x64': uncalibrated('darwin-x64 test uncalibrated'),
      'darwin-arm64': {
        ortComponentFiles: [...darwinArm64Ort.entries()].map(([p, c]) => fileEntry(p, c)),
        nativeDeltaFiles: [...darwinArm64Delta.entries()].map(([p, c]) => fileEntry(p, c)),
        missingArtifacts: [],
        checksumCalibrated: true,
        archiveUrl: 'https://downloads.example.test/local-embedding-darwin-arm64.tar.gz',
        archiveSha256: 'b'.repeat(64),
      },
      'linux-x64': {
        ortComponentFiles: [...linuxX64Ort.entries()].map(([p, c]) => fileEntry(p, c)),
        nativeDeltaFiles: [...linuxX64Delta.entries()].map(([p, c]) => fileEntry(p, c)),
        missingArtifacts: [],
        checksumCalibrated: true,
        archiveUrl: 'https://downloads.example.test/local-embedding-linux-x64.tar.gz',
        archiveSha256: 'a'.repeat(64),
      },
      'linux-arm64': {
        ortComponentFiles: [],
        nativeDeltaFiles: [...linuxArm64Delta.entries()].map(([p, c]) => fileEntry(p, c)),
        missingArtifacts: [],
        checksumCalibrated: true,
        archiveUrl: 'https://downloads.example.test/local-embedding-linux-arm64.tar.gz',
        archiveSha256: 'c'.repeat(64),
      },
    },
  };

  return {
    raw,
    targetFiles: {
      'linux-x64': new Map([...commonContent, ...linuxX64Delta]),
      'linux-arm64': new Map([...commonContent, ...linuxArm64Delta]),
      'darwin-arm64': new Map([...commonContent, ...darwinArm64Delta]),
    },
    ortFiles: {
      'linux-x64': linuxX64Ort,
      'darwin-arm64': darwinArm64Ort,
    },
  };
}

describe('runtimeCatalog.json v2 schema & lazy target assembly', () => {
  it('stores schemaVersion 2 with lossless win32-x64 2,972-file closure and honest uncalibrated foreign targets', () => {
    const raw = JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8')) as RawRuntimeCatalogAssetV2;
    expect(raw.schemaVersion).toBe(RUNTIME_CATALOG_SCHEMA_VERSION);
    expect(raw.commonFiles).toHaveLength(2960);
    expect(getCommonRuntimeFiles()).toHaveLength(2960);

    expect(Object.keys(raw.targets).sort()).toEqual([...RUNTIME_TARGET_KEYS].sort());
    expect(raw.targets['win32-x64'].checksumCalibrated).toBe(true);
    expect(raw.targets['win32-x64'].nativeDeltaFiles).toHaveLength(12);
    expect(raw.targets['win32-x64'].ortComponentFiles).toHaveLength(233);
    expect(raw.targets['win32-x64'].missingArtifacts).toEqual([]);

    const winCatalog = getEmbeddingRuntimeCatalog('win32', 'x64')!;
    expect(winCatalog.checksumCalibrated).toBe(true);
    expect(winCatalog.files).toHaveLength(2972);
    expect(winCatalog.files).toBe(getEmbeddingRuntimeFiles());
    expect(getOrtComponentFiles('win32', 'x64')).toHaveLength(233);
    expect(getOrtComponentCatalog('win32', 'x64')?.checksumCalibrated).toBe(true);

    const winNative = winCatalog.files.filter((file) => NATIVE_RE.test(file.path));
    expect(winNative).toHaveLength(7);
    expect(createHash('sha256').update(JSON.stringify(winNative)).digest('hex')).toBe(
      '52f055e43b4c3ee72f63c90d24becd93d14788c0fb94e77b7af1808a2471bbb9',
    );

    const uncalibratedKeys: RuntimeTargetKey[] = [
      'win32-arm64',
      'darwin-x64',
      'darwin-arm64',
      'linux-x64',
      'linux-arm64',
    ];
    for (const key of uncalibratedKeys) {
      const target = raw.targets[key];
      expect(target.checksumCalibrated).toBe(false);
      expect(target.nativeDeltaFiles).toEqual([]);
      expect(target.ortComponentFiles).toEqual([]);
      expect(target.missingArtifacts.length).toBeGreaterThan(0);

      const [platform, arch] = key.split('-');
      const embCatalog = getEmbeddingRuntimeCatalog(platform, arch)!;
      expect(embCatalog.checksumCalibrated).toBe(false);
      expect(embCatalog.files).toEqual([]);
      expect(getOrtComponentCatalog(platform, arch)?.checksumCalibrated).toBe(false);
      expect(getOrtComponentFiles(platform, arch)).toEqual([]);
    }
    expect(formatRuntimeTargetKey('freebsd', 'x64')).toBeNull();
  });

  it('fails closed in admitEmbeddingRuntime and admitOrtComponent for uncalibrated linux/darwin targets', async () => {
    const emptyDir = await makeTempDir('closure-v2-uncalibrated-');
    for (const [platform, arch] of [
      ['linux', 'x64'],
      ['linux', 'arm64'],
      ['darwin', 'arm64'],
    ] as const) {
      await expect(
        admitEmbeddingRuntime(emptyDir, undefined, { platform, arch }),
      ).rejects.toMatchObject({
        code: 'unavailable',
        message: expect.stringContaining(`${platform}/${arch}`),
      });
      await expect(
        admitOrtComponent(emptyDir, undefined, { platform, arch }),
      ).rejects.toMatchObject({
        code: 'unavailable',
        message: expect.stringContaining('component'),
      });
    }
  });

  it('dynamically assembles and admits externally calibrated linux-x64, linux-arm64, and darwin-arm64 targets', async () => {
    const fixture = buildCalibratedExternalCatalogFixture();
    const parsed = parseRuntimeCatalogAssetV2(fixture.raw, 'external-calibrated-v2.json');

    const linuxCatalog = parsed.getEmbeddingCatalog('linux-x64');
    expect(linuxCatalog.checksumCalibrated).toBe(true);
    expect(linuxCatalog.files).toHaveLength(fixture.targetFiles['linux-x64'].size);
    expect(linuxCatalog.archiveUrl).toBe(
      'https://downloads.example.test/local-embedding-linux-x64.tar.gz',
    );
    expect(linuxCatalog.archiveSha256).toBe('a'.repeat(64));

    const linuxDir = await makeTempDir('closure-v2-linux-x64-');
    await writeRuntimeTree(linuxDir, fixture.targetFiles['linux-x64']);
    const linuxAdmission = await admitEmbeddingRuntime(linuxDir, undefined, {
      platform: 'linux',
      arch: 'x64',
      catalog: linuxCatalog,
    });
    expect(linuxAdmission.build).toMatchObject({
      platform: 'linux',
      arch: 'x64',
      provider: 'cpu',
      ort: '1.31.1',
      transformers: '4.3.2',
    });

    // Reject cross-target mismatch even when catalog is calibrated
    await expect(
      admitEmbeddingRuntime(linuxDir, undefined, {
        platform: 'darwin',
        arch: 'arm64',
        catalog: linuxCatalog,
      }),
    ).rejects.toMatchObject({ code: 'unavailable' });

    // Unlock ORT component admission on calibrated darwin-arm64 and linux-x64
    const darwinOrtDir = await makeTempDir('closure-v2-darwin-ort-');
    await writeRuntimeTree(darwinOrtDir, fixture.ortFiles['darwin-arm64']);
    const darwinOrtAdmission = await admitOrtComponent(darwinOrtDir, undefined, {
      platform: 'darwin',
      arch: 'arm64',
      catalog: parsed.getOrtComponentCatalog('darwin-arm64'),
    });
    expect(darwinOrtAdmission).toMatchObject({
      platform: 'darwin',
      arch: 'arm64',
      ort: '1.31.1',
      directory: path.resolve(darwinOrtDir),
    });
  });

  it('rejects duplicate paths in assembleTargetFiles and refuses malformed calibrated targets without native payload', () => {
    const dup = fileEntry('node_modules/a/index.js', 'console.log(1);');
    expect(() => assembleTargetFiles([dup], [dup])).toThrow(/Conflicting target delta/i);

    const fixture = buildCalibratedExternalCatalogFixture();
    const broken: RawRuntimeCatalogAssetV2 = {
      ...fixture.raw,
      targets: {
        ...fixture.raw.targets,
        'linux-x64': {
          ortComponentFiles: [],
          nativeDeltaFiles: [fileEntry('node_modules/pure-js/index.js', 'export default 1;')],
          missingArtifacts: [],
          checksumCalibrated: true,
        },
      },
    };
    expect(() => parseRuntimeCatalogAssetV2(broken, 'broken.json')).toThrow(
      /no verified native payload/i,
    );
  });
});

describe('bundled-or-userData dual-root resolver & worker wiring', () => {
  it('prefers bundledRoot when valid, and falls back to userData/<platform>-<arch> on missing or platform-mismatched bundledRoot', async () => {
    const fixture = buildCalibratedExternalCatalogFixture();
    const parsed = parseRuntimeCatalogAssetV2(fixture.raw, 'dual-root-v2.json');
    const linuxCatalog = parsed.getEmbeddingCatalog('linux-x64');

    const sandbox = await makeTempDir('closure-dual-root-');
    const bundledRoot = getBundledEmbeddingRuntimeRoot(path.join(sandbox, 'resources'));
    const userDataRoot = path.join(sandbox, 'userData');
    const managedLinuxDir = getManagedUserDataEmbeddingRuntimeRoot(userDataRoot, 'linux', 'x64');
    await writeRuntimeTree(managedLinuxDir, fixture.targetFiles['linux-x64']);

    // 1. Missing bundledRoot -> falls back to userData/local-embedding/runtime/linux-x64
    const fromMissingBundled = await resolveEmbeddingRuntimeRoot({
      bundledRoot,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
      catalog: linuxCatalog,
    });
    expect(fromMissingBundled?.source).toBe('userData');
    expect(fromMissingBundled?.directory).toBe(managedLinuxDir);
    expect(fromMissingBundled?.diagnostics[0]).toMatchObject({
      source: 'bundled',
      status: 'missing',
    });

    // 2. Platform-mismatched bundledRoot (contains darwin-arm64 binaries) -> falls back to userData linux-x64
    await writeRuntimeTree(bundledRoot, fixture.targetFiles['darwin-arm64']);
    const fromMismatchBundled = await resolveEmbeddingRuntimeRoot({
      bundledRoot,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
      catalog: linuxCatalog,
    });
    expect(fromMismatchBundled?.source).toBe('userData');
    expect(fromMismatchBundled?.directory).toBe(managedLinuxDir);
    expect(fromMismatchBundled?.diagnostics[0]).toMatchObject({
      source: 'bundled',
      status: 'target-mismatch',
    });

    // 3. Valid bundledRoot matching linux-x64 -> wins over userData
    await rm(bundledRoot, { recursive: true, force: true });
    await writeRuntimeTree(bundledRoot, fixture.targetFiles['linux-x64']);
    const fromMatchingBundled = await resolveEmbeddingRuntimeRoot({
      bundledRoot,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
      catalog: linuxCatalog,
    });
    expect(fromMatchingBundled?.source).toBe('bundled');
    expect(fromMatchingBundled?.directory).toBe(bundledRoot);

    // 4. Symlink-rejected bundledRoot -> skips bundled and selects link-free userData
    const fromSymlinkBundled = await resolveEmbeddingRuntimeRoot({
      bundledRoot,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
      catalog: linuxCatalog,
      isLinkFreeDirectory: async (dir) => path.resolve(dir) !== path.resolve(bundledRoot),
    });
    expect(fromSymlinkBundled?.source).toBe('userData');
    expect(fromSymlinkBundled?.diagnostics[0]).toMatchObject({
      source: 'bundled',
      status: 'symlink-rejected',
    });
  });

  it('enforces full per-file SHA-256 admission through admitEmbeddingRuntimeFromRoots', async () => {
    const fixture = buildCalibratedExternalCatalogFixture();
    const parsed = parseRuntimeCatalogAssetV2(fixture.raw, 'admit-dual-root.json');
    const linuxCatalog = parsed.getEmbeddingCatalog('linux-x64');

    const sandbox = await makeTempDir('closure-admit-dual-');
    const bundledRoot = path.join(sandbox, 'missing-bundled');
    const userDataRoot = path.join(sandbox, 'userData');
    const managedLinuxDir = getManagedUserDataEmbeddingRuntimeRoot(userDataRoot, 'linux', 'x64');
    await writeRuntimeTree(managedLinuxDir, fixture.targetFiles['linux-x64']);

    const admitted = await admitEmbeddingRuntimeFromRoots({
      bundledRoot,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
      catalog: linuxCatalog,
    });
    expect(admitted.root.source).toBe('userData');
    expect(admitted.admission.directory).toBe(managedLinuxDir);

    // Tamper with a file inside userData -> SHA-256 admission fails closed
    await writeFile(path.join(managedLinuxDir, EMBEDDING_RUNTIME_ENTRY), 'tampered-bytes', 'utf8');
    await expect(
      admitEmbeddingRuntimeFromRoots({
        bundledRoot,
        userDataRoot,
        platform: 'linux',
        arch: 'x64',
        catalog: linuxCatalog,
      }),
    ).rejects.toMatchObject({ code: 'artifact-invalid' });
  });

  it('validates extended WorkerConfiguration keys strictly and forwards runtimeRootSource through transport', () => {
    const valid = parseWorkerConfiguration(
      JSON.stringify({
        kind: 'embedding',
        runtimeDirectory: path.resolve('runtime'),
        modelDirectory: path.resolve('model'),
        runtimeRootSource: 'userData',
      }),
    );
    expect(valid.runtimeRootSource).toBe('userData');

    const validWithUserData = parseWorkerConfiguration(
      JSON.stringify({
        kind: 'ort-component',
        runtimeDirectory: path.resolve('runtime'),
        modelDirectory: path.resolve('model'),
        userDataRoot: path.resolve('userData'),
      }),
    );
    expect(validWithUserData.userDataRoot).toBe(path.resolve('userData'));

    expect(() =>
      parseWorkerConfiguration(
        JSON.stringify({
          kind: 'embedding',
          runtimeDirectory: path.resolve('runtime'),
          modelDirectory: path.resolve('model'),
          runtimeRootSource: 'untrusted',
        }),
      ),
    ).toThrow(/trusted shell resource injection/i);

    expect(() =>
      parseWorkerConfiguration(
        JSON.stringify({
          kind: 'embedding',
          runtimeDirectory: path.resolve('runtime'),
          modelDirectory: path.resolve('model'),
          userDataRoot: 'relative-path',
        }),
      ),
    ).toThrow(/trusted shell resource injection/i);

    expect(() =>
      parseWorkerConfiguration(
        JSON.stringify({
          kind: 'embedding',
          runtimeDirectory: path.resolve('runtime'),
          modelDirectory: path.resolve('model'),
          unexpected: true,
        }),
      ),
    ).toThrow(/trusted shell resource injection/i);

    let capturedArg = '';
    const fakeChild = Object.assign(new EventEmitter(), {
      postMessage() {},
      kill() {
        return true;
      },
    });
    const utility = {
      fork(_entry: string, args: string[]) {
        capturedArg = args[0] ?? '';
        return fakeChild;
      },
    } as unknown as UtilityLauncher;
    createElectronEmbeddingTransport(utility, {
      workerEntry: path.resolve('worker.cjs'),
      runtimeDirectory: path.resolve('managed-runtime'),
      modelDirectory: path.resolve('model'),
      userDataRoot: path.resolve('userData'),
      runtimeRootSource: 'userData',
    });
    expect(parseWorkerConfiguration(capturedArg)).toEqual({
      kind: 'embedding',
      runtimeDirectory: path.resolve('managed-runtime'),
      modelDirectory: path.resolve('model'),
      runtimeRootSource: 'userData',
    });

    // Smoke-check worker service instantiation with dual-root config shape
    const svc = createEmbeddingWorkerService(valid);
    expect(typeof svc.initialize).toBe('function');
  });
});

describe('visualPixelCodec tryLoadOptionalSharp dual-root resolution & WebP fallback preservation', () => {
  it('resolves bundled -> userData/<platform>-<arch> -> dev node_modules in strict order and skips mismatched bundled arch', async () => {
    const sandbox = await makeTempDir('closure-sharp-dual-');
    const resourcesPath = path.join(sandbox, 'resources');
    const userDataRoot = path.join(sandbox, 'userData');

    const bundledRuntime = getBundledEmbeddingRuntimeRoot(resourcesPath);
    const userDataRuntime = getManagedUserDataEmbeddingRuntimeRoot(userDataRoot, 'linux', 'x64');

    // Create userData linux-x64 sharp WITHOUT top-level runtime/package.json (matches closed catalog layout)
    await writeRuntimeTree(
      userDataRuntime,
      new Map([
        [
          'node_modules/sharp/package.json',
          JSON.stringify({ name: 'sharp', version: '0.35.4', main: 'index.cjs' }),
        ],
        ['node_modules/sharp/index.cjs', 'module.exports = function userDataSharp() {};\n'],
        [
          'node_modules/@img/sharp-linux-x64/package.json',
          JSON.stringify({ name: '@img/sharp-linux-x64' }),
        ],
      ]),
    );

    // 1. Bundled missing -> resolves userData linux-x64 sharp
    const userDataCandidates = resolveSharpRuntimeCandidatesSync({
      resourcesPath,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
    });
    expect(userDataCandidates).toHaveLength(1);
    expect(userDataCandidates[0]).toMatchObject({
      source: 'userData',
      runtimeDir: userDataRuntime,
      sharpDir: path.join(userDataRuntime, 'node_modules', 'sharp'),
    });

    const loadedDirs: string[] = [];
    const fakeUserDataSharp = vi.fn();
    const loadedFromUserData = tryLoadOptionalSharp({
      resourcesPath,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
      requireSharpFromCandidate: (_pkg, sharpDir) => {
        loadedDirs.push(sharpDir);
        return fakeUserDataSharp as unknown as ReturnType<typeof tryLoadOptionalSharp> & Function;
      },
      requireDevSharp: () => {
        throw new Error('dev sharp should not be called when userData sharp succeeds');
      },
    });
    expect(loadedFromUserData).toBe(fakeUserDataSharp);
    expect(loadedDirs).toEqual([path.join(userDataRuntime, 'node_modules', 'sharp')]);

    // 2. Bundled exists with mismatched win32-x64 sharp on linux-x64 -> skips bundled, uses userData
    await writeRuntimeTree(
      bundledRuntime,
      new Map([
        [
          'node_modules/sharp/package.json',
          JSON.stringify({ name: 'sharp', version: '0.35.4', main: 'index.cjs' }),
        ],
        [
          'node_modules/@img/sharp-win32-x64/package.json',
          JSON.stringify({ name: '@img/sharp-win32-x64' }),
        ],
      ]),
    );
    const mismatchCandidates = resolveSharpRuntimeCandidatesSync({
      resourcesPath,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
    });
    expect(mismatchCandidates.map((c) => c.source)).toEqual(['userData']);

    // 3. Bundled matches linux-x64 -> bundled comes first before userData
    await rm(path.join(bundledRuntime, 'node_modules', '@img', 'sharp-win32-x64'), {
      recursive: true,
      force: true,
    });
    await writeRuntimeTree(
      bundledRuntime,
      new Map([
        [
          'node_modules/@img/sharp-linux-x64/package.json',
          JSON.stringify({ name: '@img/sharp-linux-x64' }),
        ],
      ]),
    );
    const bothCandidates = resolveSharpRuntimeCandidatesSync({
      resourcesPath,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
    });
    expect(bothCandidates.map((c) => c.source)).toEqual(['bundled', 'userData']);

    // 4. Bundled load throws -> falls through to userData -> falls through to dev node_modules -> falls through to null
    const devSharp = vi.fn();
    const attempts: string[] = [];
    const fallbackToDev = tryLoadOptionalSharp({
      resourcesPath,
      userDataRoot,
      platform: 'linux',
      arch: 'x64',
      requireSharpFromCandidate: (_pkg, sharpDir) => {
        attempts.push(sharpDir);
        throw new Error('simulated native load failure');
      },
      requireDevSharp: () =>
        devSharp as unknown as ReturnType<typeof tryLoadOptionalSharp> & Function,
    });
    expect(fallbackToDev).toBe(devSharp);
    expect(attempts).toEqual([
      path.join(bundledRuntime, 'node_modules', 'sharp'),
      path.join(userDataRuntime, 'node_modules', 'sharp'),
    ]);

    const noneAvailable = tryLoadOptionalSharp({
      resourcesPath: path.join(sandbox, 'absent-res'),
      userDataRoot: path.join(sandbox, 'absent-ud'),
      platform: 'linux',
      arch: 'x64',
      requireDevSharp: () => {
        throw new Error('no dev sharp');
      },
    });
    expect(noneAvailable).toBeNull();
  });

  it('preserves offscreen Canvas WebP transcode fallback when sharp is unavailable', async () => {
    const validPng = encodeRawPixelsToPng(
      Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]),
      2,
      2,
      2,
    );
    const validWebp = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([12, 0, 0, 0]),
      Buffer.from('WEBP', 'ascii'),
      Buffer.from('VP8 ', 'ascii'),
      Buffer.from([4, 0, 0, 0, 0x01, 0x02, 0x03, 0x04]),
    ]);
    const webpFallback = vi.fn(async () => ({ bytes: validWebp, width: 2, height: 2 }));
    const res = await transcodeImageToFormat(validPng, 'webp', {
      sharpImpl: null,
      webpTranscodeFallback: webpFallback,
    });
    expect(webpFallback).toHaveBeenCalledOnce();
    expect(detectImageFormatFromMagic(res.bytes)).toBe('webp');
  });
});
