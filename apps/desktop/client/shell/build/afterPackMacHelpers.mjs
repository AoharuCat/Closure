import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';

const PLATFORM_ARCH_DIR_RE = /^(?:win32|darwin|linux)-.+/;
const FOREIGN_MAC_BINARY_EXT_RE = /\.(?:dll|exe|so)$/i;
// WebAssembly v1 binary preamble: "\0asm" + version 1 (LE).
// quickjs-wasi ships WASI dynamic-linking side modules (`dylink.0`) with a `.so`
// filename under `extensions/<ext>/<name>.so`; they are platform-independent WASM,
// not Linux ELF shared libraries.
const WASM_V1_MAGIC_HEADER = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const QUICKJS_WASI_EXTENSION_REL_RE =
  /^node_modules\/(?:(?:\.pnpm\/(?:quickjs-wasi|@earendil-works\+pi-codemode)@[^/]+\/node_modules\/)?(?:@earendil-works\/pi-codemode\/node_modules\/)?)?quickjs-wasi\/extensions\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*\.so$/;
const NON_EXEC_BASENAMES = new Set([
  'license',
  'notice',
  'readme',
  'authors',
  'copying',
  'changelog',
  'makefile',
]);

function removeEntry(targetPath) {
  try {
    rmSync(targetPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function resolveNodeModulesRoot(unpackedRoot) {
  if (typeof unpackedRoot !== 'string' || !unpackedRoot || !existsSync(unpackedRoot)) return null;
  const nested = path.join(unpackedRoot, 'node_modules');
  if (existsSync(nested)) return nested;
  if (path.basename(unpackedRoot) === 'node_modules') return unpackedRoot;
  return null;
}

function collectScopedPackageDirs(nodeModulesRoot, scope, pkgName) {
  const dirs = [];
  const direct = path.join(nodeModulesRoot, scope, pkgName);
  if (existsSync(direct)) dirs.push(direct);

  const pnpmDir = path.join(nodeModulesRoot, '.pnpm');
  if (existsSync(pnpmDir)) {
    const prefix = `${scope}+${pkgName}@`;
    for (const entry of readdirSync(pnpmDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const candidate = path.join(pnpmDir, entry.name, 'node_modules', scope, pkgName);
      if (existsSync(candidate)) dirs.push(candidate);
    }
  }
  return dirs;
}

/**
 * On macOS builds (`arm64`, `x64`, or `universal`), remove any `better-sqlite3/build/Release/*.node`
 * binary produced by runner-native `pnpm rebuild` so an arm64 host build can never poison a
 * cross-built mac-x64 bundle. Only deletes when matching `prebuilds/darwin-*.node` exist.
 */
export function pruneBetterSqlite3BuildRelease(unpackedRoot, platformName) {
  if (platformName !== 'darwin') return 0;
  const nodeModulesRoot = resolveNodeModulesRoot(unpackedRoot);
  if (!nodeModulesRoot) return 0;

  const betterSqliteDir = path.join(nodeModulesRoot, 'better-sqlite3');
  const prebuildsDir = path.join(betterSqliteDir, 'prebuilds');
  const releaseDir = path.join(betterSqliteDir, 'build', 'Release');
  if (!existsSync(prebuildsDir) || !existsSync(releaseDir)) return 0;

  const hasDarwinPrebuild = readdirSync(prebuildsDir).some((entry) =>
    /^darwin-.+\.node$/.test(entry),
  );
  if (!hasDarwinPrebuild) return 0;

  let removed = 0;
  for (const entry of readdirSync(releaseDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.node')) continue;
    if (removeEntry(path.join(releaseDir, entry.name))) {
      removed += 1;
    }
  }

  try {
    if (existsSync(releaseDir) && readdirSync(releaseDir).length === 0) {
      removeEntry(releaseDir);
    }
    const buildDir = path.join(betterSqliteDir, 'build');
    if (existsSync(buildDir) && readdirSync(buildDir).length === 0) {
      removeEntry(buildDir);
    }
  } catch {
    // ignore best-effort empty directory cleanup
  }

  return removed;
}

/**
 * Prune foreign platform/arch directories inside `@photostructure/sqlite-vec/dist/*`.
 * - darwin + arm64/x64: keep only `darwin-${archName}` (with `vec0.dylib`)
 * - darwin + universal: keep `darwin-arm64` and `darwin-x64`, strip `win32-*` / `linux-*`
 * - win32: keep only `win32-${archName}` (`vec0.dll`)
 * - linux: keep `linux-${archName}` and `linux-${archName}-musl` (`vec0.so`)
 */
export function pruneSqliteVecBinaries(unpackedRoot, platformName, archName) {
  if (!platformName || !archName) return 0;
  const nodeModulesRoot = resolveNodeModulesRoot(unpackedRoot);
  if (!nodeModulesRoot) return 0;

  const keep = new Set();
  if (platformName === 'darwin' && archName === 'universal') {
    keep.add('darwin-arm64');
    keep.add('darwin-x64');
  } else {
    keep.add(`${platformName}-${archName}`);
    if (platformName === 'linux') {
      keep.add(`linux-${archName}-musl`);
    }
  }

  let removed = 0;
  const pkgDirs = collectScopedPackageDirs(nodeModulesRoot, '@photostructure', 'sqlite-vec');
  for (const pkgDir of pkgDirs) {
    const distDir = path.join(pkgDir, 'dist');
    if (!existsSync(distDir)) continue;
    for (const entry of readdirSync(distDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!PLATFORM_ARCH_DIR_RE.test(entry.name)) continue;
      if (!keep.has(entry.name)) {
        if (removeEntry(path.join(distDir, entry.name))) {
          removed += 1;
        }
      }
    }
  }

  return removed;
}

function isMatchingNativePlatformSuffix(suffix, platformName, archName) {
  if (!platformName) return true;
  if (!suffix.startsWith(`${platformName}-`)) return false;
  if (!archName || archName === 'universal') return true;
  const targetPrefix = `${platformName}-${archName}`;
  return suffix === targetPrefix || suffix.startsWith(`${targetPrefix}-`);
}

function pruneScopedPrefixDirs(scopeDir, prefix, platformName, archName) {
  if (!existsSync(scopeDir)) return 0;
  let removed = 0;
  for (const entry of readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const suffix = entry.name.slice(prefix.length);
    if (!isMatchingNativePlatformSuffix(suffix, platformName, archName)) {
      if (removeEntry(path.join(scopeDir, entry.name))) removed += 1;
    }
  }
  return removed;
}

/**
 * Prune foreign platform/arch optional native packages under `@node-rs/jieba-*`,
 * `@napi-rs/canvas-*`, and `@closure/native-core-*`, plus nested pnpm optionalDependencies,
 * stray `npm/*` dirs, and foreign `.node` binaries inside `@closure/native-core/`.
 */
export function pruneNodeRsForeignPlatforms(unpackedRoot, platformName, archName) {
  if (!platformName) return 0;
  const nodeModulesRoot = resolveNodeModulesRoot(unpackedRoot);
  if (!nodeModulesRoot) return 0;

  let removed = 0;
  const scopes = [
    { scope: '@node-rs', prefix: 'jieba-' },
    { scope: '@napi-rs', prefix: 'canvas-' },
    { scope: '@closure', prefix: 'native-core-' },
  ];
  for (const { scope, prefix } of scopes) {
    removed += pruneScopedPrefixDirs(
      path.join(nodeModulesRoot, scope),
      prefix,
      platformName,
      archName,
    );
  }

  for (const pkgDir of collectScopedPackageDirs(nodeModulesRoot, '@closure', 'native-core')) {
    for (const entry of readdirSync(pkgDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const match = /^closure-native-core\.(.+)\.node$/.exec(entry.name);
      if (match && !isMatchingNativePlatformSuffix(match[1], platformName, archName)) {
        if (removeEntry(path.join(pkgDir, entry.name))) removed += 1;
      }
    }
    removed += pruneScopedPrefixDirs(
      path.join(pkgDir, 'node_modules', '@closure'),
      'native-core-',
      platformName,
      archName,
    );
    removed += pruneScopedPrefixDirs(path.join(pkgDir, 'npm'), '', platformName, archName);
  }

  return removed;
}

function readCatalogTarget(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch {
    // treat corrupt/unreadable manifest as mismatched
  }
  return null;
}

/**
 * Strip foreign-platform directories (`win32-*`, `linux-*`, etc.) from `agy-bridge/native`
 * and `local-llama` even during `universal` macOS builds (where single-arch pruning is skipped).
 */
export function pruneForeignPlatformResourcesForUniversal(resourcesDir, platformName) {
  if (!resourcesDir || !platformName || !existsSync(resourcesDir)) return 0;
  let removed = 0;
  const keepPrefix = `${platformName}-`;

  const agyNativeDir = path.join(resourcesDir, 'agy-bridge', 'native');
  if (existsSync(agyNativeDir)) {
    for (const entry of readdirSync(agyNativeDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (PLATFORM_ARCH_DIR_RE.test(entry.name) && !entry.name.startsWith(keepPrefix)) {
        if (removeEntry(path.join(agyNativeDir, entry.name))) removed += 1;
      }
    }
  }

  const localLlamaDir = path.join(resourcesDir, 'local-llama');
  if (existsSync(localLlamaDir)) {
    const runtimeDir = path.join(localLlamaDir, 'runtime');
    const manifestPaths = [
      path.join(localLlamaDir, 'catalog.json'),
      path.join(localLlamaDir, 'manifest.json'),
    ];

    const isPlatformMatch = (filePath) => {
      const parsed = readCatalogTarget(filePath);
      return parsed?.target?.platform === platformName;
    };

    if (existsSync(runtimeDir)) {
      let hadPlatformSubdir = false;
      for (const entry of readdirSync(runtimeDir, { withFileTypes: true })) {
        if (entry.isDirectory() && PLATFORM_ARCH_DIR_RE.test(entry.name)) {
          hadPlatformSubdir = true;
          if (!entry.name.startsWith(keepPrefix)) {
            if (removeEntry(path.join(runtimeDir, entry.name))) removed += 1;
          }
        }
      }

      if (!hadPlatformSubdir) {
        const activeManifest = manifestPaths.find((p) => existsSync(p)) ?? null;
        const runtimePlatformMatches = activeManifest
          ? isPlatformMatch(activeManifest)
          : platformName === 'win32';
        if (!runtimePlatformMatches && removeEntry(runtimeDir)) {
          removed += 1;
        }
      }
    }

    for (const manifestPath of manifestPaths) {
      if (existsSync(manifestPath) && !isPlatformMatch(manifestPath)) {
        if (removeEntry(manifestPath)) removed += 1;
      }
    }

    try {
      if (existsSync(runtimeDir) && readdirSync(runtimeDir).length === 0) {
        if (removeEntry(runtimeDir)) removed += 1;
      }
      if (existsSync(localLlamaDir) && readdirSync(localLlamaDir).length === 0) {
        if (removeEntry(localLlamaDir)) removed += 1;
      }
    } catch {
      // ignore best-effort cleanup errors
    }
  }

  return removed;
}

function shouldEnsureExecMode(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.dylib')) return true;
  const ext = path.extname(lower);
  if (ext !== '') return false;
  return !NON_EXEC_BASENAMES.has(lower);
}

function chmodMacRuntimeTree(rootDir, chmodFn) {
  let count = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && shouldEnsureExecMode(entry.name)) {
        chmodFn(fullPath, 0o755);
        count += 1;
      }
    }
  }
  return count;
}

/**
 * On macOS builds:
 * - Flatten `local-llama/runtime/darwin-${archName}` up into `local-llama/runtime/`
 * - Set `0o755` permissions on executables (`llama-server`, etc.) and `.dylib` files on POSIX hosts
 * - Clean mismatched or dangling `catalog.json` / `manifest.json` (preserving R15 fallback contract)
 */
export function ensureMacLlamaPermissionsAndLayout(
  resourcesDir,
  platformName,
  archName,
  options = {},
) {
  const result = { flattened: false, chmodCount: 0, cleanedManifests: 0 };
  if (platformName !== 'darwin' || !resourcesDir) return result;

  const localLlamaDir = path.join(resourcesDir, 'local-llama');
  if (!existsSync(localLlamaDir)) return result;

  const runtimeDir = path.join(localLlamaDir, 'runtime');
  if (archName && archName !== 'universal' && existsSync(runtimeDir)) {
    const archSubdir = path.join(runtimeDir, `darwin-${archName}`);
    if (existsSync(archSubdir)) {
      let isDir;
      try {
        isDir = lstatSync(archSubdir).isDirectory();
      } catch {
        isDir = false;
      }
      if (isDir) {
        for (const entry of readdirSync(archSubdir)) {
          const src = path.join(archSubdir, entry);
          const dst = path.join(runtimeDir, entry);
          if (existsSync(dst)) {
            removeEntry(dst);
          }
          renameSync(src, dst);
        }
        removeEntry(archSubdir);
        result.flattened = true;
      }
    }
  }

  const hostPlatform = options.hostPlatform ?? process.platform;
  const chmodFn = options.chmod ?? chmodSync;
  if (hostPlatform !== 'win32' && existsSync(runtimeDir)) {
    result.chmodCount = chmodMacRuntimeTree(runtimeDir, chmodFn);
  }

  const manifestPaths = [
    path.join(localLlamaDir, 'catalog.json'),
    path.join(localLlamaDir, 'manifest.json'),
  ];
  for (const manifestPath of manifestPaths) {
    if (!existsSync(manifestPath)) continue;
    const parsed = readCatalogTarget(manifestPath);
    const platformOk = parsed?.target?.platform === 'darwin';
    const archOk = !archName || archName === 'universal' || parsed?.target?.arch === archName;
    const executableName =
      typeof parsed?.executable === 'string' && parsed.executable.length > 0
        ? parsed.executable
        : null;
    const executableExists = executableName
      ? existsSync(path.join(runtimeDir, executableName)) ||
        (archName === 'universal' &&
          (existsSync(path.join(runtimeDir, 'darwin-arm64', executableName)) ||
            existsSync(path.join(runtimeDir, 'darwin-x64', executableName))))
      : existsSync(runtimeDir);

    if (!platformOk || !archOk || !executableExists) {
      if (removeEntry(manifestPath)) {
        result.cleanedManifests += 1;
      }
    }
  }

  try {
    if (existsSync(runtimeDir) && readdirSync(runtimeDir).length === 0) {
      removeEntry(runtimeDir);
    }
    if (existsSync(localLlamaDir) && readdirSync(localLlamaDir).length === 0) {
      removeEntry(localLlamaDir);
    }
  } catch {
    // ignore best-effort empty cleanup
  }

  return result;
}

/**
 * Check whether `filePath` starts with the exact 8-byte WebAssembly v1 binary header
 * (`00 61 73 6d 01 00 00 00`). Fails closed (`false`) on short, ELF, PE, Mach-O, or
 * unreadable files.
 */
export function hasWasmV1MagicHeader(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const header = Buffer.allocUnsafe(WASM_V1_MAGIC_HEADER.length);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    return bytesRead === header.length && header.equals(WASM_V1_MAGIC_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Return `true` ONLY when `relPosixPath` is a `quickjs-wasi/extensions/<ext>/<name>.so`
 * file inside `app.asar.unpacked` AND its on-disk bytes begin with the WebAssembly v1
 * magic header (`\0asm\x01\0\0\0`). Any ELF/PE/Mach-O/truncated file — even at the
 * same path — fails closed (`false`).
 */
export function isAllowedQuickJsWasiExtensionSo(filePath, relPosixPath) {
  if (typeof relPosixPath !== 'string' || !QUICKJS_WASI_EXTENSION_REL_RE.test(relPosixPath)) {
    return false;
  }
  return hasWasmV1MagicHeader(filePath);
}

/**
 * Assert that no foreign Windows/Linux native binaries (`.dll`, `.exe`, `.so`) remain
 * inside `app.asar.unpacked` when packaging for macOS (`darwin`).
 * Platform-independent WebAssembly v1 WASI side modules shipped by `quickjs-wasi/extensions/`
 * are permitted ONLY when both the exact subpath and the 8-byte WASM v1 header verify.
 */
export function assertNoForeignBinariesInMacApp(unpackedRoot, platformName) {
  if (platformName !== 'darwin') return [];
  if (typeof unpackedRoot !== 'string' || !unpackedRoot || !existsSync(unpackedRoot)) return [];

  const offenders = [];
  const stack = [unpackedRoot];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && FOREIGN_MAC_BINARY_EXT_RE.test(entry.name)) {
        const rel = path.relative(unpackedRoot, fullPath).replace(/\\/g, '/');
        if (isAllowedQuickJsWasiExtensionSo(fullPath, rel)) {
          continue;
        }
        offenders.push(rel);
      }
    }
  }

  if (offenders.length > 0) {
    offenders.sort();
    throw new Error(
      `[afterPackSlim] Foreign non-macOS native binaries remained in app.asar.unpacked (${offenders.length}):\n` +
        offenders.map((rel) => `  - ${rel}`).join('\n'),
    );
  }

  return offenders;
}
