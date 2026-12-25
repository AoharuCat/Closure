import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import afterPackSlim from '../build/afterPackSlim.mjs';
import {
  assertNoForeignBinariesInMacApp,
  ensureMacLlamaPermissionsAndLayout,
  hasWasmV1MagicHeader,
  isAllowedQuickJsWasiExtensionSo,
  pruneBetterSqlite3BuildRelease,
  pruneForeignPlatformResourcesForUniversal,
  pruneNodeRsForeignPlatforms,
  pruneSqliteVecBinaries,
} from '../build/afterPackMacHelpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const shellRoot = path.resolve(here, '..');
const repoRoot = path.resolve(here, '../../../../..');
const verifyScriptPath = path.join(repoRoot, 'scripts', 'verify-mac-app-bundle.mjs');
const prepareScriptPath = path.join(repoRoot, 'scripts', 'prepare-local-runtimes.mjs');

const tempDirs: string[] = [];
const asarProcess: { noAsar?: boolean } = process;

function withNoAsar<T>(fn: () => T): T {
  const prev = asarProcess.noAsar;
  asarProcess.noAsar = true;
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete asarProcess.noAsar;
    } else {
      asarProcess.noAsar = prev;
    }
  }
}

/** Minimal valid ASAR archive header (`{"files":{}}`) for realistic fixture testing. */
function buildMinimalValidAsarBuffer(): Buffer {
  const json = Buffer.from('{"files":{}}', 'utf8'); // 12 bytes (already 4-byte aligned)
  const buf = Buffer.alloc(16 + json.length);
  buf.writeUInt32LE(4, 0); // outer pickle payload size
  buf.writeUInt32LE(8 + json.length, 4); // inner pickle total size (20)
  buf.writeUInt32LE(4 + json.length, 8); // inner pickle payload size (16)
  buf.writeUInt32LE(json.length, 12); // JSON header byte length (12)
  json.copy(buf, 16);
  return buf;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixtureFile(
  rootDir: string,
  relPath: string,
  data: string | Buffer = 'fixture',
): string {
  return withNoAsar(() => {
    const full = path.join(rootDir, ...relPath.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, data);
    return full;
  });
}

function createFakeMacAppOut(label: string) {
  const appOutDir = makeTempDir(`closure-mac-${label}-`);
  const appBundle = path.join(appOutDir, 'Closure.app');
  const contentsDir = path.join(appBundle, 'Contents');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const unpackedRoot = path.join(resourcesDir, 'app.asar.unpacked');

  writeFixtureFile(contentsDir, 'Info.plist', '<?xml version="1.0"?><plist><dict></dict></plist>');
  writeFixtureFile(contentsDir, 'LICENSES.chromium.html', '<div class="product">Chromium</div>');
  writeFixtureFile(
    contentsDir,
    'Frameworks/Electron Framework.framework/Electron Framework',
    'macho-framework',
  );
  writeFixtureFile(resourcesDir, 'app.asar', buildMinimalValidAsarBuffer());
  writeFixtureFile(
    resourcesDir,
    'visual-kb/visual-dictionary.sqlite',
    Buffer.from('SQLite format 3\0'),
  );

  // Populate cross-platform native modules inside app.asar.unpacked/node_modules
  const nm = path.join(unpackedRoot, 'node_modules');
  for (const [pkg, file, sig] of [
    ['better-sqlite3/prebuilds', 'darwin-arm64.node', 'macho-arm64'],
    ['better-sqlite3/prebuilds', 'darwin-x64.node', 'macho-x64'],
    ['better-sqlite3/prebuilds', 'win32-x64.node', 'pe-x64'],
    ['better-sqlite3/prebuilds', 'linux-x64.node', 'elf-x64'],
    ['@closure/native-core-darwin-arm64', 'closure-native-core.darwin-arm64.node', 'macho-arm64'],
    ['@closure/native-core-darwin-x64', 'closure-native-core.darwin-x64.node', 'macho-x64'],
    ['@closure/native-core-win32-x64-msvc', 'closure-native-core.win32-x64-msvc.node', 'pe-x64'],
    ['@closure/native-core-linux-x64-gnu', 'closure-native-core.linux-x64-gnu.node', 'elf-x64'],
  ] as const)
    writeFixtureFile(nm, `${pkg}/${file}`, sig);
  for (const [rel, sig] of [
    ['@photostructure/sqlite-vec/dist/darwin-arm64/vec0.dylib', 'macho-arm64-dylib'],
    ['@photostructure/sqlite-vec/dist/darwin-x64/vec0.dylib', 'macho-x64-dylib'],
    ['@photostructure/sqlite-vec/dist/win32-x64/vec0.dll', 'pe-x64-dll'],
    ['@photostructure/sqlite-vec/dist/win32-arm64/vec0.dll', 'pe-arm64-dll'],
    ['@photostructure/sqlite-vec/dist/linux-x64/vec0.so', 'elf-x64-so'],
    ['@photostructure/sqlite-vec/dist/linux-x64-musl/vec0.so', 'elf-x64-musl-so'],
    ['onnxruntime-node/bin/napi-v3/darwin/arm64/onnxruntime_binding.node', 'macho-arm64'],
    ['onnxruntime-node/bin/napi-v3/darwin/arm64/libonnxruntime.1.31.1.dylib', 'macho-arm64-dylib'],
    ['onnxruntime-node/bin/napi-v3/darwin/x64/onnxruntime_binding.node', 'macho-x64'],
    ['onnxruntime-node/bin/napi-v3/darwin/x64/libonnxruntime.1.31.1.dylib', 'macho-x64-dylib'],
    ['onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll', 'pe-x64-dll'],
    ['onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime.so', 'elf-x64-so'],
    ['@node-rs/jieba/index.js', 'module.exports = {};'],
    ['@node-rs/jieba-darwin-arm64/jieba.darwin-arm64.node', 'macho-arm64'],
    ['@node-rs/jieba-darwin-x64/jieba.darwin-x64.node', 'macho-x64'],
    ['@node-rs/jieba-win32-x64-msvc/jieba.win32-x64-msvc.node', 'pe-x64'],
    ['better-sqlite3/build/Release/better_sqlite3.node', 'macho-host-rebuilt'],
  ] as const)
    writeFixtureFile(nm, rel, sig);
  writeFixtureFile(nm, '@node-rs/jieba-linux-x64-gnu/jieba.linux-x64-gnu.node', 'elf-x64');

  writeFixtureFile(nm, '@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node', 'macho-arm64');
  writeFixtureFile(nm, '@napi-rs/canvas-darwin-arm64/icudtl.dat', 'icu-dup');
  writeFixtureFile(nm, '@napi-rs/canvas-darwin-x64/skia.darwin-x64.node', 'macho-x64');
  writeFixtureFile(nm, '@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node', 'pe-x64');

  return { appOutDir, appBundle, contentsDir, resourcesDir, unpackedRoot, nm };
}

afterEach(() => {
  withNoAsar(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('afterPackSlim & afterPackMacHelpers (mocked darwin arm64/x64/universal)', () => {
  it('prunes darwin-arm64 cleanly: keeps arm64 vec0.dylib/onnx .dylib/jieba/prebuild, strips build/Release & foreign binaries, preserves Contents/Frameworks', async () => {
    const fx = createFakeMacAppOut('arm64');

    await afterPackSlim({
      appOutDir: fx.appOutDir,
      electronPlatformName: 'darwin',
      arch: 3, // arm64
      packager: { appInfo: { productFilename: 'Closure' } },
    });

    // better-sqlite3: keeps darwin-arm64.node, strips build/Release/better_sqlite3.node & other prebuilds
    expect(existsSync(path.join(fx.nm, 'better-sqlite3/prebuilds/darwin-arm64.node'))).toBe(true);
    expect(existsSync(path.join(fx.nm, 'better-sqlite3/prebuilds/darwin-x64.node'))).toBe(false);
    expect(existsSync(path.join(fx.nm, 'better-sqlite3/prebuilds/win32-x64.node'))).toBe(false);
    expect(existsSync(path.join(fx.nm, 'better-sqlite3/build/Release/better_sqlite3.node'))).toBe(
      false,
    );

    // sqlite-vec: keeps darwin-arm64/vec0.dylib only
    expect(
      existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/darwin-arm64/vec0.dylib')),
    ).toBe(true);
    expect(existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/darwin-x64'))).toBe(false);
    expect(existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/win32-x64'))).toBe(false);
    expect(existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/linux-x64'))).toBe(false);

    // onnxruntime-node: keeps darwin/arm64 .node + .dylib
    expect(
      existsSync(
        path.join(fx.nm, 'onnxruntime-node/bin/napi-v3/darwin/arm64/libonnxruntime.1.31.1.dylib'),
      ),
    ).toBe(true);
    expect(existsSync(path.join(fx.nm, 'onnxruntime-node/bin/napi-v3/darwin/x64'))).toBe(false);
    expect(existsSync(path.join(fx.nm, 'onnxruntime-node/bin/napi-v3/win32'))).toBe(false);
    expect(existsSync(path.join(fx.nm, 'onnxruntime-node/bin/napi-v3/linux'))).toBe(false);

    // @node-rs/jieba + @napi-rs/canvas
    expect(existsSync(path.join(fx.nm, '@node-rs/jieba/index.js'))).toBe(true);
    expect(
      existsSync(path.join(fx.nm, '@node-rs/jieba-darwin-arm64/jieba.darwin-arm64.node')),
    ).toBe(true);
    expect(existsSync(path.join(fx.nm, '@node-rs/jieba-darwin-x64'))).toBe(false);
    expect(existsSync(path.join(fx.nm, '@node-rs/jieba-win32-x64-msvc'))).toBe(false);
    expect(
      existsSync(path.join(fx.nm, '@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node')),
    ).toBe(true);
    expect(existsSync(path.join(fx.nm, '@napi-rs/canvas-darwin-arm64/icudtl.dat'))).toBe(false);
    expect(existsSync(path.join(fx.nm, '@napi-rs/canvas-darwin-x64'))).toBe(false);

    // Contents/Frameworks untouched
    expect(
      existsSync(
        path.join(fx.contentsDir, 'Frameworks/Electron Framework.framework/Electron Framework'),
      ),
    ).toBe(true);
  });

  it('prunes darwin-x64 cleanly and eliminates arm64 build/Release poisoning', async () => {
    const fx = createFakeMacAppOut('x64');

    await afterPackSlim({
      appOutDir: fx.appOutDir,
      electronPlatformName: 'darwin',
      arch: 1, // x64
      packager: { appInfo: { productFilename: 'Closure' } },
    });

    expect(existsSync(path.join(fx.nm, 'better-sqlite3/prebuilds/darwin-x64.node'))).toBe(true);
    expect(existsSync(path.join(fx.nm, 'better-sqlite3/prebuilds/darwin-arm64.node'))).toBe(false);
    expect(existsSync(path.join(fx.nm, 'better-sqlite3/build/Release/better_sqlite3.node'))).toBe(
      false,
    );
    expect(
      existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/darwin-x64/vec0.dylib')),
    ).toBe(true);
    expect(existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/darwin-arm64'))).toBe(
      false,
    );
    expect(
      existsSync(
        path.join(fx.nm, 'onnxruntime-node/bin/napi-v3/darwin/x64/libonnxruntime.1.31.1.dylib'),
      ),
    ).toBe(true);
    expect(existsSync(path.join(fx.nm, 'onnxruntime-node/bin/napi-v3/darwin/arm64'))).toBe(false);
    expect(existsSync(path.join(fx.nm, '@node-rs/jieba-darwin-x64/jieba.darwin-x64.node'))).toBe(
      true,
    );
    expect(existsSync(path.join(fx.nm, '@node-rs/jieba-darwin-arm64'))).toBe(false);
  });

  it('prunes darwin-universal: retains both darwin-arm64 & darwin-x64 while stripping win32/linux native binaries and foreign resources', async () => {
    const fx = createFakeMacAppOut('universal');
    const foreignWinBridge = writeFixtureFile(
      fx.resourcesDir,
      'agy-bridge/native/win32-x64/closure-agy-launch.exe',
      'MZ',
    );
    const foreignLinuxBridge = writeFixtureFile(
      fx.resourcesDir,
      'agy-bridge/native/linux-x64/closure-agy-launch',
      'ELF',
    );
    const macArmBridge = writeFixtureFile(
      fx.resourcesDir,
      'agy-bridge/native/darwin-arm64/closure-agy-launch',
      'MACHO',
    );
    const macX64Bridge = writeFixtureFile(
      fx.resourcesDir,
      'agy-bridge/native/darwin-x64/closure-agy-launch',
      'MACHO',
    );
    const foreignLlama = writeFixtureFile(
      fx.resourcesDir,
      'local-llama/runtime/win32-x64/llama-server.exe',
      'MZ',
    );
    const foreignCatalog = writeFixtureFile(
      fx.resourcesDir,
      'local-llama/catalog.json',
      JSON.stringify({ target: { platform: 'win32', arch: 'x64', backend: 'cpu' } }),
    );

    await afterPackSlim({
      appOutDir: fx.appOutDir,
      electronPlatformName: 'darwin',
      arch: 4, // universal
      packager: { appInfo: { productFilename: 'Closure' } },
    });

    expect(existsSync(path.join(fx.nm, 'better-sqlite3/prebuilds/darwin-arm64.node'))).toBe(true);
    expect(existsSync(path.join(fx.nm, 'better-sqlite3/prebuilds/darwin-x64.node'))).toBe(true);
    expect(existsSync(path.join(fx.nm, 'better-sqlite3/prebuilds/win32-x64.node'))).toBe(false);
    expect(existsSync(path.join(fx.nm, 'better-sqlite3/build/Release/better_sqlite3.node'))).toBe(
      false,
    );

    expect(
      existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/darwin-arm64/vec0.dylib')),
    ).toBe(true);
    expect(
      existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/darwin-x64/vec0.dylib')),
    ).toBe(true);
    expect(existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/win32-x64'))).toBe(false);
    expect(existsSync(path.join(fx.nm, '@photostructure/sqlite-vec/dist/linux-x64'))).toBe(false);

    expect(
      existsSync(path.join(fx.nm, '@node-rs/jieba-darwin-arm64/jieba.darwin-arm64.node')),
    ).toBe(true);
    expect(existsSync(path.join(fx.nm, '@node-rs/jieba-darwin-x64/jieba.darwin-x64.node'))).toBe(
      true,
    );
    expect(existsSync(path.join(fx.nm, '@node-rs/jieba-win32-x64-msvc'))).toBe(false);

    expect(existsSync(foreignWinBridge)).toBe(false);
    expect(existsSync(foreignLinuxBridge)).toBe(false);
    expect(existsSync(macArmBridge)).toBe(true);
    expect(existsSync(macX64Bridge)).toBe(true);
    expect(existsSync(foreignLlama)).toBe(false);
    expect(existsSync(foreignCatalog)).toBe(false);
  });

  it('preserves better-sqlite3/build/Release/*.node when no darwin prebuilds exist', () => {
    const unpackedRoot = makeTempDir('closure-bs-custom-');
    const customRelease = writeFixtureFile(
      unpackedRoot,
      'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
      'custom-build',
    );
    const removed = pruneBetterSqlite3BuildRelease(unpackedRoot, 'darwin');
    expect(removed).toBe(0);
    expect(existsSync(customRelease)).toBe(true);
  });

  it('flattens local-llama/runtime/darwin-arm64, preserves Metal .metallib/.dylib, chmods executables on POSIX, and cleans mismatched catalog', () => {
    const resDir = makeTempDir('closure-mac-llama-');
    writeFixtureFile(
      resDir,
      'local-llama/catalog.json',
      JSON.stringify({
        target: { platform: 'darwin', arch: 'arm64', backend: 'metal' },
        executable: 'llama-server',
      }),
    );
    writeFixtureFile(resDir, 'local-llama/runtime/darwin-arm64/llama-server', 'macho-exe');
    writeFixtureFile(resDir, 'local-llama/runtime/darwin-arm64/libggml-metal.dylib', 'macho-dylib');
    writeFixtureFile(
      resDir,
      'local-llama/runtime/darwin-arm64/ggml-metal.metallib',
      'metallib-bytes',
    );
    writeFixtureFile(resDir, 'local-llama/runtime/darwin-arm64/LICENSE', 'MIT');

    const chmodCalls: Array<{ file: string; mode: number }> = [];
    const chmodSpy = vi.fn((file: string, mode: number) => {
      chmodCalls.push({ file: path.basename(file), mode });
    });

    const outcome = ensureMacLlamaPermissionsAndLayout(resDir, 'darwin', 'arm64', {
      hostPlatform: 'darwin',
      chmod: chmodSpy,
    });

    expect(outcome.flattened).toBe(true);
    expect(outcome.cleanedManifests).toBe(0);
    expect(existsSync(path.join(resDir, 'local-llama/runtime/llama-server'))).toBe(true);
    expect(existsSync(path.join(resDir, 'local-llama/runtime/libggml-metal.dylib'))).toBe(true);
    expect(existsSync(path.join(resDir, 'local-llama/runtime/ggml-metal.metallib'))).toBe(true);
    expect(existsSync(path.join(resDir, 'local-llama/runtime/darwin-arm64'))).toBe(false);
    expect(existsSync(path.join(resDir, 'local-llama/catalog.json'))).toBe(true);
    expect(chmodCalls).toEqual(
      expect.arrayContaining([
        { file: 'llama-server', mode: 0o755 },
        { file: 'libggml-metal.dylib', mode: 0o755 },
      ]),
    );
    expect(chmodCalls.some((c) => c.file === 'LICENSE' || c.file === 'ggml-metal.metallib')).toBe(
      false,
    );

    // Mismatched catalog.json (points to x64 on arm64) is cleaned up cleanly (R15 contract)
    const mismatchRes = makeTempDir('closure-mac-llama-mismatch-');
    writeFixtureFile(
      mismatchRes,
      'local-llama/catalog.json',
      JSON.stringify({
        target: { platform: 'darwin', arch: 'x64', backend: 'cpu' },
        executable: 'llama-server',
      }),
    );
    const mismatchOutcome = ensureMacLlamaPermissionsAndLayout(mismatchRes, 'darwin', 'arm64');
    expect(mismatchOutcome.cleanedManifests).toBe(1);
    expect(existsSync(path.join(mismatchRes, 'local-llama/catalog.json'))).toBe(false);
  });

  it('prunes sqlite-vec and @node-rs cleanly for win32 and linux targets as well', () => {
    const winUnpacked = makeTempDir('closure-win-vec-');
    writeFixtureFile(
      winUnpacked,
      'node_modules/@photostructure/sqlite-vec/dist/win32-x64/vec0.dll',
      'dll',
    );
    writeFixtureFile(
      winUnpacked,
      'node_modules/@photostructure/sqlite-vec/dist/darwin-arm64/vec0.dylib',
      'dylib',
    );
    writeFixtureFile(winUnpacked, 'node_modules/@node-rs/jieba-win32-x64-msvc/jieba.node', 'pe');
    writeFixtureFile(winUnpacked, 'node_modules/@node-rs/jieba-darwin-arm64/jieba.node', 'macho');
    const ncWin = 'node_modules/@closure/native-core';
    for (const [rel, sig] of [
      [`${ncWin}-win32-x64-msvc/closure-native-core.win32-x64-msvc.node`, 'pe'],
      [`${ncWin}-darwin-arm64/closure-native-core.darwin-arm64.node`, 'macho'],
      [`${ncWin}/closure-native-core.win32-x64-msvc.node`, 'pe'],
      [`${ncWin}/closure-native-core.darwin-arm64.node`, 'macho'],
    ] as const)
      writeFixtureFile(winUnpacked, rel, sig);

    pruneSqliteVecBinaries(winUnpacked, 'win32', 'x64');
    pruneNodeRsForeignPlatforms(winUnpacked, 'win32', 'x64');
    expect(
      existsSync(
        path.join(winUnpacked, 'node_modules/@photostructure/sqlite-vec/dist/win32-x64/vec0.dll'),
      ),
    ).toBe(true);
    for (const [rel, expected] of [
      ['node_modules/@photostructure/sqlite-vec/dist/darwin-arm64', false],
      ['node_modules/@node-rs/jieba-win32-x64-msvc/jieba.node', true],
      ['node_modules/@node-rs/jieba-darwin-arm64', false],
      [`${ncWin}-win32-x64-msvc/closure-native-core.win32-x64-msvc.node`, true],
      [`${ncWin}-darwin-arm64`, false],
      [`${ncWin}/closure-native-core.win32-x64-msvc.node`, true],
      [`${ncWin}/closure-native-core.darwin-arm64.node`, false],
    ] as const)
      expect(existsSync(path.join(winUnpacked, rel))).toBe(expected);

    const linuxUnpacked = makeTempDir('closure-linux-vec-');
    writeFixtureFile(
      linuxUnpacked,
      'node_modules/@photostructure/sqlite-vec/dist/linux-x64/vec0.so',
      'so',
    );
    writeFixtureFile(
      linuxUnpacked,
      'node_modules/@photostructure/sqlite-vec/dist/linux-x64-musl/vec0.so',
      'so',
    );
    writeFixtureFile(
      linuxUnpacked,
      'node_modules/@photostructure/sqlite-vec/dist/darwin-arm64/vec0.dylib',
      'dylib',
    );
    pruneSqliteVecBinaries(linuxUnpacked, 'linux', 'x64');
    expect(
      existsSync(
        path.join(linuxUnpacked, 'node_modules/@photostructure/sqlite-vec/dist/linux-x64/vec0.so'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          linuxUnpacked,
          'node_modules/@photostructure/sqlite-vec/dist/linux-x64-musl/vec0.so',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(linuxUnpacked, 'node_modules/@photostructure/sqlite-vec/dist/darwin-arm64'),
      ),
    ).toBe(false);

    // Direct helper check for universal foreign resource pruning
    const uniRes = makeTempDir('closure-uni-res-');
    writeFixtureFile(uniRes, 'agy-bridge/native/win32-x64/helper.exe', 'MZ');
    writeFixtureFile(uniRes, 'agy-bridge/native/darwin-arm64/helper', 'MACHO');
    pruneForeignPlatformResourcesForUniversal(uniRes, 'darwin');
    expect(existsSync(path.join(uniRes, 'agy-bridge/native/win32-x64'))).toBe(false);
    expect(existsSync(path.join(uniRes, 'agy-bridge/native/darwin-arm64/helper'))).toBe(true);
  });

  it('assertNoForeignBinariesInMacApp throws clearly with relative paths when .dll/.exe/.so remain', async () => {
    const fx = createFakeMacAppOut('leaked-foreign');
    writeFixtureFile(fx.unpackedRoot, 'node_modules/rogue-pkg/bin/helper.dll', 'MZ');
    writeFixtureFile(fx.unpackedRoot, 'node_modules/rogue-pkg/bin/tool.exe', 'MZ');
    writeFixtureFile(fx.unpackedRoot, 'node_modules/rogue-pkg/bin/libfoo.so', 'ELF');

    expect(() => assertNoForeignBinariesInMacApp(fx.unpackedRoot, 'darwin')).toThrow(
      /node_modules\/rogue-pkg\/bin\/helper\.dll[\s\S]*libfoo\.so[\s\S]*tool\.exe/,
    );

    await expect(
      afterPackSlim({
        appOutDir: fx.appOutDir,
        electronPlatformName: 'darwin',
        arch: 'arm64',
        packager: { appInfo: { productFilename: 'Closure' } },
      }),
    ).rejects.toThrow(/Foreign non-macOS native binaries remained/);
  });

  it('verify-mac-app-bundle.mjs passes on clean arm64/x64/universal bundles and fails on missing assets or leaked binaries', async () => {
    const verifyMod = (await import(pathToFileURL(verifyScriptPath).href)) as {
      verifyMacAppBundle: (opts: { appDir: string; arch: string }) => {
        ok: boolean;
        passed: string[];
        errors: string[];
      };
    };

    for (const [archName, archId] of [
      ['arm64', 3],
      ['x64', 1],
      ['universal', 4],
    ] as const) {
      const fx = createFakeMacAppOut(`verify-${archName}`);
      await afterPackSlim({
        appOutDir: fx.appOutDir,
        electronPlatformName: 'darwin',
        arch: archId,
        packager: { appInfo: { productFilename: 'Closure' } },
      });

      const res = verifyMod.verifyMacAppBundle({ appDir: fx.appOutDir, arch: archName });
      expect(res.errors).toEqual([]);
      expect(res.ok).toBe(true);

      // CLI invocation also exits 0 on Windows against fake .app bundle
      const stdout = execFileSync(
        process.execPath,
        [verifyScriptPath, '--app-dir', fx.appOutDir, '--arch', archName],
        { encoding: 'utf8' },
      );
      expect(stdout).toContain('All checks passed');
    }

    // Negative test: leaked build/Release/better_sqlite3.node & rogue .dll fail verification
    const badFx = createFakeMacAppOut('verify-bad');
    await afterPackSlim({
      appOutDir: badFx.appOutDir,
      electronPlatformName: 'darwin',
      arch: 'arm64',
      packager: { appInfo: { productFilename: 'Closure' } },
    });
    writeFixtureFile(badFx.nm, 'better-sqlite3/build/Release/better_sqlite3.node', 'poison');
    writeFixtureFile(badFx.unpackedRoot, 'node_modules/bad/win.dll', 'MZ');

    const badRes = verifyMod.verifyMacAppBundle({ appDir: badFx.appBundle, arch: 'arm64' });
    expect(badRes.ok).toBe(false);
    expect(badRes.errors.some((e) => e.includes('build/Release'))).toBe(true);
    expect(badRes.errors.some((e) => e.includes('win.dll'))).toBe(true);
  });

  it('allows real quickjs-wasi WebAssembly v1 .so extension modules while failing closed on spoofed ELF/PE/truncated/out-of-path binaries', async () => {
    const verifyMod = (await import(pathToFileURL(verifyScriptPath).href)) as {
      verifyMacAppBundle: (opts: { appDir: string; arch: string }) => {
        ok: boolean;
        passed: string[];
        errors: string[];
      };
    };

    const wasmMagic = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const elfMagic = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
    const peMagic = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

    // 1. Copy the real installed quickjs-wasi/extensions/*/*.so files and verify both
    //    afterPackSlim and verify-mac-app-bundle.mjs accept and preserve them intact.
    const realQuickJsExtDir = path.join(shellRoot, 'node_modules', 'quickjs-wasi', 'extensions');
    const expectedExtensions = [
      'crypto/crypto.so',
      'encoding/encoding.so',
      'headers/headers.so',
      'structured-clone/structured-clone.so',
      'url/url.so',
    ];
    const fx = createFakeMacAppOut('quickjs-wasi-real');
    for (const rel of expectedExtensions) {
      const src = path.join(realQuickJsExtDir, ...rel.split('/'));
      expect(existsSync(src), `Missing installed quickjs-wasi extension: ${rel}`).toBe(true);
      expect(hasWasmV1MagicHeader(src), `Expected WASM v1 magic on ${rel}`).toBe(true);
      writeFixtureFile(fx.nm, `quickjs-wasi/extensions/${rel}`, readFileSync(src));
    }
    // Also verify pnpm virtual-store layout under .pnpm/quickjs-wasi@* and nested
    // @earendil-works/pi-codemode/node_modules/quickjs-wasi/extensions/*/*.so
    writeFixtureFile(
      fx.nm,
      '.pnpm/quickjs-wasi@3.7.1/node_modules/quickjs-wasi/extensions/url/url.so',
      wasmMagic,
    );
    for (const rel of expectedExtensions) {
      const src = path.join(realQuickJsExtDir, ...rel.split('/'));
      writeFixtureFile(
        fx.nm,
        `@earendil-works/pi-codemode/node_modules/quickjs-wasi/extensions/${rel}`,
        readFileSync(src),
      );
    }

    await afterPackSlim({
      appOutDir: fx.appOutDir,
      electronPlatformName: 'darwin',
      arch: 'arm64',
      packager: { appInfo: { productFilename: 'Closure' } },
    });

    for (const rel of expectedExtensions) {
      expect(existsSync(path.join(fx.nm, 'quickjs-wasi/extensions', ...rel.split('/')))).toBe(true);
    }

    const cleanVerify = verifyMod.verifyMacAppBundle({ appDir: fx.appBundle, arch: 'arm64' });
    expect(cleanVerify.errors).toEqual([]);
    expect(cleanVerify.ok).toBe(true);

    // 2. Negative security test: spoofed Linux ELF .so placed at quickjs-wasi/extensions/url/url.so
    //    MUST fail closed in BOTH assertNoForeignBinariesInMacApp / afterPackSlim AND verifyMacAppBundle.
    const spoofElfFx = createFakeMacAppOut('spoof-elf-quickjs');
    const spoofElfPath = writeFixtureFile(
      spoofElfFx.nm,
      'quickjs-wasi/extensions/url/url.so',
      elfMagic,
    );
    const spoofNestedElfPath = writeFixtureFile(
      spoofElfFx.nm,
      '@earendil-works/pi-codemode/node_modules/quickjs-wasi/extensions/crypto/crypto.so',
      elfMagic,
    );
    expect(hasWasmV1MagicHeader(spoofElfPath)).toBe(false);
    expect(hasWasmV1MagicHeader(spoofNestedElfPath)).toBe(false);
    expect(
      isAllowedQuickJsWasiExtensionSo(
        spoofElfPath,
        'node_modules/quickjs-wasi/extensions/url/url.so',
      ),
    ).toBe(false);
    expect(
      isAllowedQuickJsWasiExtensionSo(
        spoofNestedElfPath,
        'node_modules/@earendil-works/pi-codemode/node_modules/quickjs-wasi/extensions/crypto/crypto.so',
      ),
    ).toBe(false);

    await expect(
      afterPackSlim({
        appOutDir: spoofElfFx.appOutDir,
        electronPlatformName: 'darwin',
        arch: 'arm64',
        packager: { appInfo: { productFilename: 'Closure' } },
      }),
    ).rejects.toThrow(/node_modules\/quickjs-wasi\/extensions\/url\/url\.so/);

    const spoofElfVerify = verifyMod.verifyMacAppBundle({
      appDir: spoofElfFx.appBundle,
      arch: 'arm64',
    });
    expect(spoofElfVerify.ok).toBe(false);
    expect(
      spoofElfVerify.errors.some((e) =>
        e.includes('app.asar.unpacked/node_modules/quickjs-wasi/extensions/url/url.so'),
      ),
    ).toBe(true);

    // 3. Negative security tests: truncated WASM header, PE .dll/.exe inside quickjs-wasi/extensions/,
    //    and valid WASM .so placed outside quickjs-wasi/extensions/ or under agy-bridge/ MUST fail closed.
    const spoofMiscDir = makeTempDir('closure-spoof-misc-');
    const truncatedSo = writeFixtureFile(
      spoofMiscDir,
      'node_modules/quickjs-wasi/extensions/encoding/encoding.so',
      Buffer.from([0x00, 0x61, 0x73, 0x6d]), // truncated 4-byte magic (missing v1 bytes)
    );
    const peDllInExt = writeFixtureFile(
      spoofMiscDir,
      'node_modules/quickjs-wasi/extensions/url/fake.dll',
      peMagic,
    );
    const peExeInExt = writeFixtureFile(
      spoofMiscDir,
      'node_modules/quickjs-wasi/extensions/url/fake.exe',
      peMagic,
    );
    const wasmOutsideExt = writeFixtureFile(
      spoofMiscDir,
      'node_modules/rogue-pkg/extensions/url/url.so',
      wasmMagic,
    );
    const wasmRogueNested = writeFixtureFile(
      spoofMiscDir,
      'node_modules/rogue-pkg/node_modules/quickjs-wasi/extensions/url/url.so',
      wasmMagic,
    );
    const wasmTopQuickJs = writeFixtureFile(
      spoofMiscDir,
      'node_modules/quickjs-wasi/top.so',
      wasmMagic,
    );
    const wasmDeepQuickJs = writeFixtureFile(
      spoofMiscDir,
      'node_modules/quickjs-wasi/extensions/url/nested/extra.so',
      wasmMagic,
    );

    expect(
      isAllowedQuickJsWasiExtensionSo(
        truncatedSo,
        'node_modules/quickjs-wasi/extensions/encoding/encoding.so',
      ),
    ).toBe(false);
    expect(
      isAllowedQuickJsWasiExtensionSo(
        peDllInExt,
        'node_modules/quickjs-wasi/extensions/url/fake.dll',
      ),
    ).toBe(false);
    expect(
      isAllowedQuickJsWasiExtensionSo(
        peExeInExt,
        'node_modules/quickjs-wasi/extensions/url/fake.exe',
      ),
    ).toBe(false);
    expect(
      isAllowedQuickJsWasiExtensionSo(
        wasmOutsideExt,
        'node_modules/rogue-pkg/extensions/url/url.so',
      ),
    ).toBe(false);
    expect(
      isAllowedQuickJsWasiExtensionSo(
        wasmRogueNested,
        'node_modules/rogue-pkg/node_modules/quickjs-wasi/extensions/url/url.so',
      ),
    ).toBe(false);
    expect(
      isAllowedQuickJsWasiExtensionSo(wasmTopQuickJs, 'node_modules/quickjs-wasi/top.so'),
    ).toBe(false);
    expect(
      isAllowedQuickJsWasiExtensionSo(
        wasmDeepQuickJs,
        'node_modules/quickjs-wasi/extensions/url/nested/extra.so',
      ),
    ).toBe(false);

    expect(() => assertNoForeignBinariesInMacApp(spoofMiscDir, 'darwin')).toThrow(
      /encoding\.so[\s\S]*fake\.dll[\s\S]*fake\.exe[\s\S]*extra\.so[\s\S]*top\.so[\s\S]*rogue-pkg\/extensions\/url\/url\.so/,
    );

    // Even valid WASM bytes placed under resources/agy-bridge/ MUST fail verifyMacAppBundle
    writeFixtureFile(
      fx.resourcesDir,
      'agy-bridge/node_modules/quickjs-wasi/extensions/url/url.so',
      wasmMagic,
    );
    const agySpoofVerify = verifyMod.verifyMacAppBundle({ appDir: fx.appBundle, arch: 'arm64' });
    expect(agySpoofVerify.ok).toBe(false);
    expect(
      agySpoofVerify.errors.some((e) =>
        e.includes('agy-bridge/node_modules/quickjs-wasi/extensions/url/url.so'),
      ),
    ).toBe(true);
  });

  it('prepare-local-runtimes.mjs supports Unix exec bit logic, --platform/--arch parsing, refuses uncalibrated darwin remote without fabricating hashes, and stages pre-staged darwin-arm64', async () => {
    const prepMod = (await import(pathToFileURL(prepareScriptPath).href)) as {
      shouldApplyZipUnixExecMode: (creatorOs: number, externalAttr: number) => boolean;
      parseCli: (argv: string[]) => {
        platform: string;
        arch: string;
        source: string;
        action: string;
      };
      LLAMA_DECISION_SOURCE_REVISION: string;
    };

    // Unix exec bit detection (strips setuid/setgid while keeping exec detection)
    expect(prepMod.shouldApplyZipUnixExecMode(3, (0o100755 << 16) >>> 0)).toBe(true);
    expect(prepMod.shouldApplyZipUnixExecMode(3, (0o104755 << 16) >>> 0)).toBe(true);
    expect(prepMod.shouldApplyZipUnixExecMode(3, (0o100644 << 16) >>> 0)).toBe(false);
    expect(prepMod.shouldApplyZipUnixExecMode(0, (0o100755 << 16) >>> 0)).toBe(false);

    // CLI parsing for --platform, --arch, --source-root
    const parsed = prepMod.parseCli([
      '--dry-run',
      '--platform',
      'darwin',
      '--arch',
      'arm64',
      '--source-root',
      tmpdir(),
    ]);
    expect(parsed.platform).toBe('darwin');
    expect(parsed.arch).toBe('arm64');
    expect(parsed.action).toBe('dry-run');

    // Uncalibrated darwin remote refuses cleanly and points to --source-root
    const emptySource = makeTempDir('prep-mac-empty-');
    let stderr = '';
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [
          prepareScriptPath,
          '--dry-run',
          '--platform',
          'darwin',
          '--arch',
          'arm64',
          '--source-root',
          emptySource,
          '--skip-embedding',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      exitCode = e.status ?? 1;
      stderr = e.stderr ?? '';
    }
    expect(exitCode).toBe(2);
    expect(stderr).toContain('--source-root');
    expect(stderr).toContain('SHA-256');

    // Pre-staged darwin-arm64 local-llama stages into dest/local-llama/runtime/darwin-arm64
    const srcRoot = makeTempDir('prep-mac-src-');
    const dstRoot = makeTempDir('prep-mac-dst-');
    const cacheRoot = makeTempDir('prep-mac-cache-');
    const macLlamaBase = path.join(srcRoot, 'local-llama', 'darwin-arm64');
    const binBytes = Buffer.from('macho-arm64-llama-server');
    const metalBytes = Buffer.from('metallib-shader-bytes');
    const licBytes = Buffer.from('MIT License\n');
    writeFixtureFile(macLlamaBase, 'runtime/llama-server', binBytes);
    writeFixtureFile(macLlamaBase, 'runtime/ggml-metal.metallib', metalBytes);
    writeFixtureFile(macLlamaBase, 'runtime/LICENSE', licBytes);

    const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
    const placeholderSha = '0'.repeat(64);
    const catalog = {
      version: 1,
      serverRevision: prepMod.LLAMA_DECISION_SOURCE_REVISION,
      buildId: 'ggml-org/llama.cpp@b12676-mac-local',
      target: { platform: 'darwin', arch: 'arm64', backend: 'metal' },
      executable: 'llama-server',
      runtimeFiles: [
        { path: 'LICENSE', bytes: licBytes.length, sha256: sha(licBytes) },
        { path: 'ggml-metal.metallib', bytes: metalBytes.length, sha256: sha(metalBytes) },
        { path: 'llama-server', bytes: binBytes.length, sha256: sha(binBytes) },
      ],
      runtimeLicense: 'LICENSE',
      model: {
        id: 'H2O-Lightning-4B-Q4_K_M',
        revision: 'main',
        gguf: 'h2o-lightning-4b-q4_k_m.gguf',
        license: 'LICENSE',
        files: [
          { path: 'h2o-lightning-4b-q4_k_m.gguf', bytes: 64, sha256: placeholderSha },
          { path: 'LICENSE', bytes: 1, sha256: placeholderSha },
        ],
        questionTypes: ['noul', 'choice', 'score'],
        maxChoices: 255,
        noBatching: true,
      },
      port: 38451,
      contextSize: 4096,
      threads: 4,
      gpuLayers: 99,
    };
    writeFixtureFile(macLlamaBase, 'catalog.json', JSON.stringify(catalog, null, 2));

    const stageOut = execFileSync(
      process.execPath,
      [
        prepareScriptPath,
        '--stage',
        '--platform',
        'darwin',
        '--arch',
        'arm64',
        '--source-root',
        srcRoot,
        '--dest',
        dstRoot,
        '--cache-dir',
        cacheRoot,
        '--skip-embedding',
      ],
      { encoding: 'utf8' },
    );
    expect(stageOut).toContain('ggml-org/llama.cpp@b12676-mac-local');
    expect(existsSync(path.join(dstRoot, 'local-llama', 'catalog.json'))).toBe(true);
    expect(
      existsSync(path.join(dstRoot, 'local-llama', 'runtime', 'darwin-arm64', 'llama-server')),
    ).toBe(true);
    expect(
      existsSync(
        path.join(dstRoot, 'local-llama', 'runtime', 'darwin-arm64', 'ggml-metal.metallib'),
      ),
    ).toBe(true);
    expect(
      readFileSync(path.join(dstRoot, 'local-llama', 'runtime', 'darwin-arm64', 'llama-server')),
    ).toEqual(binBytes);
  });

  it('P2-2: prepare-local-runtimes.mjs handles creatorOs=19 (Darwin ditto) exec/symlink bits, sibling .dylib version symlinks, and explicit pre-staged diagnostics', async () => {
    const prepMod = (await import(pathToFileURL(prepareScriptPath).href)) as {
      shouldApplyZipUnixExecMode: (creatorOs: number, externalAttr: number) => boolean;
      extractVerifiedZipSafe: (
        zipPath: string,
        extractDir: string,
      ) => { entryCount: number; totalUncompressed: number };
      inspectMacDylibVersionSymlink: (
        runtimeRoot: string,
        entryRelativePath: string,
        deps?: {
          lstatSync: (p: string) => {
            isSymbolicLink: () => boolean;
            isFile: () => boolean;
            isDirectory: () => boolean;
            size: number;
          };
          readlinkSync: (p: string) => string;
          realpathSync: (p: string) => string;
        },
      ) => { allowed: boolean; rawTarget?: string; realTarget?: string };
      collectHashedRuntimeFiles: (
        rootDir: string,
        prefix?: string,
        options?: { platform?: string },
      ) => Array<{ path: string; bytes: number; sha256: string }>;
      findPreStagedLocalLlama: (
        sourceRoot: string,
        platform: string,
        arch: string,
        diagnosticsOut?: string[],
      ) => { catalog: unknown; fileCount: number } | null;
      LLAMA_DECISION_SOURCE_REVISION: string;
    };

    // 1. creatorOs === 19 (Apple ditto / Darwin) exec bit detection
    expect(prepMod.shouldApplyZipUnixExecMode(19, (0o100755 << 16) >>> 0)).toBe(true);
    expect(prepMod.shouldApplyZipUnixExecMode(19, (0o104755 << 16) >>> 0)).toBe(true);
    expect(prepMod.shouldApplyZipUnixExecMode(19, (0o100644 << 16) >>> 0)).toBe(false);

    // 2. Build a minimal single-entry ZIP with creatorOs=19 + symlink mode (0o120755) and verify fail-closed block
    const buildSingleEntryZip = (
      name: string,
      versionMadeBy: number,
      externalAttr: number,
    ): Buffer => {
      const nameBuf = Buffer.from(name, 'utf8');
      const data = Buffer.from('target');
      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4);
      localHeader.writeUInt32LE(data.length, 18);
      localHeader.writeUInt32LE(data.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);

      const cdHeader = Buffer.alloc(46);
      cdHeader.writeUInt32LE(0x02014b50, 0);
      cdHeader.writeUInt16LE(versionMadeBy, 4);
      cdHeader.writeUInt16LE(20, 6);
      cdHeader.writeUInt32LE(data.length, 20);
      cdHeader.writeUInt32LE(data.length, 24);
      cdHeader.writeUInt16LE(nameBuf.length, 28);
      cdHeader.writeUInt32LE(externalAttr >>> 0, 38);
      cdHeader.writeUInt32LE(0, 42);

      const cdBuf = Buffer.concat([cdHeader, nameBuf]);
      const localBuf = Buffer.concat([localHeader, nameBuf, data]);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(localBuf.length, 16);
      return Buffer.concat([localBuf, cdBuf, eocd]);
    };

    const zipDir = makeTempDir('prep-darwin-zip-');
    const darwinSymlinkZip = path.join(zipDir, 'ditto-symlink.zip');
    writeFileSync(
      darwinSymlinkZip,
      buildSingleEntryZip('bin/evil-link', (19 << 8) | 20, (0o120755 << 16) >>> 0),
    );
    expect(() =>
      prepMod.extractVerifiedZipSafe(darwinSymlinkZip, path.join(zipDir, 'out')),
    ).toThrow(/安全阻断.*符号链接/);

    // 3. Deterministic sibling `.dylib` version symlink validation (valid sibling vs escape/dir/non-dylib)
    const runtimeRoot = path.resolve('/fake/runtime');
    const linkFile = path.join(runtimeRoot, 'libllama.0.dylib');
    const targetFile = path.join(runtimeRoot, 'libllama.dylib');
    const makeStat = (kind: 'symlink' | 'file' | 'dir', size = 128) => ({
      isSymbolicLink: () => kind === 'symlink',
      isFile: () => kind === 'file',
      isDirectory: () => kind === 'dir',
      size,
    });

    const validRes = prepMod.inspectMacDylibVersionSymlink(runtimeRoot, 'libllama.0.dylib', {
      lstatSync: (p) =>
        path.resolve(p) === linkFile ? makeStat('symlink') : makeStat('file', 512),
      readlinkSync: () => 'libllama.dylib',
      realpathSync: (p) => (path.resolve(p) === linkFile ? targetFile : path.resolve(p)),
    });
    expect(validRes.allowed).toBe(true);
    expect(validRes.rawTarget).toBe('libllama.dylib');

    // Rejects parent traversal, directory target, and non-.dylib links
    expect(
      prepMod.inspectMacDylibVersionSymlink(runtimeRoot, 'libllama.0.dylib', {
        lstatSync: (p) =>
          path.resolve(p) === linkFile ? makeStat('symlink') : makeStat('file', 512),
        readlinkSync: () => '../escape.dylib',
        realpathSync: () => path.resolve('/fake/escape.dylib'),
      }).allowed,
    ).toBe(false);
    expect(
      prepMod.inspectMacDylibVersionSymlink(runtimeRoot, 'libllama.0.dylib', {
        lstatSync: (p) => (path.resolve(p) === linkFile ? makeStat('symlink') : makeStat('dir', 0)),
        readlinkSync: () => 'libllama.dylib',
        realpathSync: (p) => (path.resolve(p) === linkFile ? targetFile : path.resolve(p)),
      }).allowed,
    ).toBe(false);
    expect(
      prepMod.inspectMacDylibVersionSymlink(runtimeRoot, 'llama-server', {
        lstatSync: () => makeStat('symlink'),
        readlinkSync: () => 'libllama.dylib',
        realpathSync: () => targetFile,
      }).allowed,
    ).toBe(false);

    // 4. Real filesystem sibling `.dylib` symlink test (runs whenever host permits file symlinks)
    const realSymSrc = makeTempDir('prep-mac-dylib-sym-');
    const macBase = path.join(realSymSrc, 'local-llama', 'darwin-arm64');
    const binBytes = Buffer.from('macho-arm64-llama-server');
    const dylibBytes = Buffer.from('macho-arm64-libllama-dylib');
    const licBytes = Buffer.from('MIT License\n');
    writeFixtureFile(macBase, 'runtime/llama-server', binBytes);
    writeFixtureFile(macBase, 'runtime/libllama.dylib', dylibBytes);
    writeFixtureFile(macBase, 'runtime/LICENSE', licBytes);

    let realSymlinkSupported: boolean;
    try {
      symlinkSync('libllama.dylib', path.join(macBase, 'runtime', 'libllama.0.dylib'), 'file');
      realSymlinkSupported = true;
    } catch {
      realSymlinkSupported = false;
    }
    if (realSymlinkSupported) {
      const hashedMac = prepMod.collectHashedRuntimeFiles(path.join(macBase, 'runtime'), '', {
        platform: 'darwin',
      });
      expect(hashedMac.map((f) => f.path)).toEqual([
        'LICENSE',
        'libllama.0.dylib',
        'libllama.dylib',
        'llama-server',
      ]);
      // Non-darwin target still strictly rejects symlinks
      expect(() =>
        prepMod.collectHashedRuntimeFiles(path.join(macBase, 'runtime'), '', { platform: 'win32' }),
      ).toThrow(/不允许符号链接/);

      const placeholderSha = '0'.repeat(64);
      writeFixtureFile(
        macBase,
        'catalog.json',
        JSON.stringify({
          version: 1,
          serverRevision: prepMod.LLAMA_DECISION_SOURCE_REVISION,
          buildId: 'ggml-org/llama.cpp@b12676-mac-symlink',
          target: { platform: 'darwin', arch: 'arm64', backend: 'metal' },
          executable: 'llama-server',
          runtimeFiles: hashedMac,
          runtimeLicense: 'LICENSE',
          model: {
            id: 'H2O-Lightning-4B-Q4_K_M',
            revision: 'main',
            gguf: 'h2o-lightning-4b-q4_k_m.gguf',
            license: 'LICENSE',
            files: [
              { path: 'h2o-lightning-4b-q4_k_m.gguf', bytes: 64, sha256: placeholderSha },
              { path: 'LICENSE', bytes: 1, sha256: placeholderSha },
            ],
            questionTypes: ['noul', 'choice', 'score'],
            maxChoices: 255,
            noBatching: true,
          },
          port: 38451,
          contextSize: 4096,
          threads: 4,
          gpuLayers: 99,
        }),
      );
      const found = prepMod.findPreStagedLocalLlama(realSymSrc, 'darwin', 'arm64');
      expect(found).not.toBeNull();
      expect(found?.fileCount).toBe(4);
    }

    // 5. findPreStagedLocalLlama reports diagnostics explicitly instead of silently swallowing invalid pre-staged catalogs
    const brokenSrc = makeTempDir('prep-mac-broken-');
    writeFixtureFile(brokenSrc, 'local-llama/darwin-arm64/catalog.json', '{ invalid-json');
    writeFixtureFile(brokenSrc, 'local-llama/darwin-arm64/runtime/llama-server', 'macho');
    const diagnostics: string[] = [];
    const brokenResult = prepMod.findPreStagedLocalLlama(brokenSrc, 'darwin', 'arm64', diagnostics);
    expect(brokenResult).toBeNull();
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics[0]).toContain('darwin-arm64');

    let cliStderr = '';
    try {
      execFileSync(
        process.execPath,
        [
          prepareScriptPath,
          '--dry-run',
          '--platform',
          'darwin',
          '--arch',
          'arm64',
          '--source-root',
          brokenSrc,
          '--skip-embedding',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      cliStderr = (err as { stderr?: string }).stderr ?? '';
    }
    expect(cliStderr).toContain('本地预置 local-llama 校验未通过');
  });

  it('R2 P2-1: handles CMake multi-hop .dylib version symlink chains across --stage, --stage --force, and --unstage without deletion-order ENOENT', async () => {
    const prepMod = (await import(pathToFileURL(prepareScriptPath).href)) as {
      inspectMacDylibVersionSymlink: (
        runtimeRoot: string,
        entryRelativePath: string,
        deps?: {
          lstatSync: (p: string) => {
            isSymbolicLink: () => boolean;
            isFile: () => boolean;
            isDirectory: () => boolean;
            size: number;
          };
          readlinkSync: (p: string) => string;
          realpathSync: (p: string) => string;
        },
      ) => { allowed: boolean; rawTarget?: string; realTarget?: string };
      collectHashedRuntimeFiles: (
        rootDir: string,
        prefix?: string,
        options?: { platform?: string },
      ) => Array<{ path: string; bytes: number; sha256: string }>;
      LLAMA_DECISION_SOURCE_REVISION: string;
    };

    // Multi-hop symlink validation via deterministic deps (libllama.dylib -> libllama.0.dylib -> libllama.0.0.12676.dylib)
    const fakeRoot = path.resolve('/fake/cmake-runtime');
    const canonicalDylib = path.join(fakeRoot, 'libllama.0.0.12676.dylib');
    const midLink = path.join(fakeRoot, 'libllama.0.dylib');
    const outerLink = path.join(fakeRoot, 'libllama.dylib');
    const mkStat = (kind: 'symlink' | 'file', size = 256) => ({
      isSymbolicLink: () => kind === 'symlink',
      isFile: () => kind === 'file',
      isDirectory: () => false,
      size,
    });
    const multiHopRes = prepMod.inspectMacDylibVersionSymlink(fakeRoot, 'libllama.dylib', {
      lstatSync: (p) =>
        path.resolve(p) === canonicalDylib ? mkStat('file', 256) : mkStat('symlink', 0),
      readlinkSync: (p) =>
        path.resolve(p) === outerLink ? 'libllama.0.dylib' : 'libllama.0.0.12676.dylib',
      realpathSync: (p) =>
        path.resolve(p) === outerLink || path.resolve(p) === midLink
          ? canonicalDylib
          : path.resolve(p),
    });
    expect(multiHopRes.allowed).toBe(true);
    expect(multiHopRes.realTarget).toBe(canonicalDylib);

    // End-to-end real-filesystem CMake multi-hop chain: --stage -> --stage --force -> --unstage
    const srcRoot = makeTempDir('prep-cmake-src-');
    const dstRoot = makeTempDir('prep-cmake-dst-');
    const cacheRoot = makeTempDir('prep-cmake-cache-');
    const receiptPath = path.join(makeTempDir('prep-cmake-receipt-'), 'receipt.json');
    const macBase = path.join(srcRoot, 'local-llama', 'darwin-arm64');
    const runtimeDir = path.join(macBase, 'runtime');
    writeFixtureFile(macBase, 'runtime/llama-server', Buffer.from('macho-arm64-llama-server'));
    writeFixtureFile(
      macBase,
      'runtime/libllama.0.0.12676.dylib',
      Buffer.from('macho-arm64-libllama-0.0.12676'),
    );
    writeFixtureFile(macBase, 'runtime/LICENSE', Buffer.from('MIT License\n'));

    let symlinksSupported: boolean;
    try {
      symlinkSync('libllama.0.0.12676.dylib', path.join(runtimeDir, 'libllama.0.dylib'), 'file');
      symlinkSync('libllama.0.dylib', path.join(runtimeDir, 'libllama.dylib'), 'file');
      symlinksSupported = true;
    } catch {
      symlinksSupported = false;
    }

    if (symlinksSupported) {
      const hashedFiles = prepMod.collectHashedRuntimeFiles(runtimeDir, '', { platform: 'darwin' });
      expect(hashedFiles.map((f) => f.path)).toEqual([
        'LICENSE',
        'libllama.0.0.12676.dylib',
        'libllama.0.dylib',
        'libllama.dylib',
        'llama-server',
      ]);

      const placeholderSha = '0'.repeat(64);
      writeFixtureFile(
        macBase,
        'catalog.json',
        JSON.stringify({
          version: 1,
          serverRevision: prepMod.LLAMA_DECISION_SOURCE_REVISION,
          buildId: 'ggml-org/llama.cpp@b12676-mac-cmake',
          target: { platform: 'darwin', arch: 'arm64', backend: 'metal' },
          executable: 'llama-server',
          runtimeFiles: hashedFiles,
          runtimeLicense: 'LICENSE',
          model: {
            id: 'H2O-Lightning-4B-Q4_K_M',
            revision: 'main',
            gguf: 'h2o-lightning-4b-q4_k_m.gguf',
            license: 'LICENSE',
            files: [
              { path: 'h2o-lightning-4b-q4_k_m.gguf', bytes: 64, sha256: placeholderSha },
              { path: 'LICENSE', bytes: 1, sha256: placeholderSha },
            ],
            questionTypes: ['noul', 'choice', 'score'],
            maxChoices: 255,
            noBatching: true,
          },
          port: 38451,
          contextSize: 4096,
          threads: 4,
          gpuLayers: 99,
        }),
      );

      const commonArgs = [
        '--platform',
        'darwin',
        '--arch',
        'arm64',
        '--source-root',
        srcRoot,
        '--dest',
        dstRoot,
        '--cache-dir',
        cacheRoot,
        '--receipt',
        receiptPath,
        '--skip-embedding',
      ];

      // 1. Initial --stage
      execFileSync(process.execPath, [prepareScriptPath, '--stage', ...commonArgs], {
        encoding: 'utf8',
      });
      const stagedRuntime = path.join(dstRoot, 'local-llama', 'runtime', 'darwin-arm64');
      expect(existsSync(path.join(stagedRuntime, 'libllama.0.0.12676.dylib'))).toBe(true);
      expect(existsSync(path.join(stagedRuntime, 'libllama.0.dylib'))).toBe(true);
      expect(existsSync(path.join(stagedRuntime, 'libllama.dylib'))).toBe(true);

      // 2. Re-stage with --force (invokes removeTreeSafely on existing multi-hop CMake symlink chain)
      execFileSync(process.execPath, [prepareScriptPath, '--stage', '--force', ...commonArgs], {
        encoding: 'utf8',
      });
      expect(existsSync(path.join(stagedRuntime, 'libllama.dylib'))).toBe(true);

      // 3. --unstage cleans the entire staged tree with exit code 0 and zero leftovers
      const unstageOut = execFileSync(
        process.execPath,
        [prepareScriptPath, '--unstage', ...commonArgs],
        { encoding: 'utf8' },
      );
      expect(unstageOut).toContain('local-llama');
      expect(existsSync(path.join(dstRoot, 'local-llama'))).toBe(false);

      // 4. Unexpected non-.dylib symlink still aborts Phase 1 BEFORE deleting sibling files
      const badDst = makeTempDir('prep-cmake-bad-');
      const badRuntime = path.join(badDst, 'local-llama', 'runtime', 'darwin-arm64');
      const siblingFile = writeFixtureFile(badRuntime, '000-keep.txt', 'must-remain-intact');
      symlinkSync('000-keep.txt', path.join(badRuntime, 'zzz-evil.txt'), 'file');
      let unstageErr = '';
      let unstageCode = 0;
      try {
        execFileSync(
          process.execPath,
          [
            prepareScriptPath,
            '--unstage',
            '--dest',
            badDst,
            '--cache-dir',
            cacheRoot,
            '--skip-embedding',
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } catch (err) {
        const e = err as { status?: number; stderr?: string };
        unstageCode = e.status ?? 1;
        unstageErr = e.stderr ?? '';
      }
      expect(unstageCode).toBe(1);
      expect(unstageErr).toContain('安全阻断');
      expect(existsSync(siblingFile)).toBe(true);
    }
  });
});
