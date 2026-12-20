import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  assertNoForeignBinariesInMacApp,
  ensureMacLlamaPermissionsAndLayout,
  pruneBetterSqlite3BuildRelease,
  pruneForeignPlatformResourcesForUniversal,
  pruneNodeRsForeignPlatforms,
  pruneSqliteVecBinaries,
} from './afterPackMacHelpers.mjs';
import { assertNativeBinariesMatchTargetArch } from './binaryArchInspect.mjs';

const ARCH_BY_ID = {
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal',
};

function resolveArch(arch) {
  if (typeof arch === 'string') return arch;
  return ARCH_BY_ID[arch] ?? null;
}

function resolveResourcesDir(context) {
  const appOutDir = context?.appOutDir;
  if (typeof appOutDir !== 'string' || !appOutDir) return null;
  if (context?.electronPlatformName === 'darwin') {
    const productFilename = context?.packager?.appInfo?.productFilename ?? 'Closure';
    const macResources = path.join(appOutDir, `${productFilename}.app`, 'Contents', 'Resources');
    if (existsSync(macResources)) return macResources;
  }
  const standardResources = path.join(appOutDir, 'resources');
  return existsSync(standardResources) ? standardResources : null;
}

function removeEntry(targetPath) {
  try {
    rmSync(targetPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function pruneOnnxRuntimeNode(unpackedNodeModules, platform, arch) {
  const ortBinDir = path.join(unpackedNodeModules, 'onnxruntime-node', 'bin');
  if (!existsSync(ortBinDir)) return 0;
  let removed = 0;
  for (const napiEntry of readdirSync(ortBinDir, { withFileTypes: true })) {
    if (!napiEntry.isDirectory()) continue;
    const napiDir = path.join(ortBinDir, napiEntry.name);
    for (const platEntry of readdirSync(napiDir, { withFileTypes: true })) {
      if (!platEntry.isDirectory()) continue;
      const platDir = path.join(napiDir, platEntry.name);
      if (platEntry.name !== platform) {
        if (removeEntry(platDir)) removed += 1;
        continue;
      }
      if (!arch || arch === 'universal') continue;
      for (const archEntry of readdirSync(platDir, { withFileTypes: true })) {
        if (!archEntry.isDirectory()) continue;
        if (archEntry.name !== arch) {
          if (removeEntry(path.join(platDir, archEntry.name))) removed += 1;
        }
      }
    }
  }
  return removed;
}

function pruneBetterSqlite3Prebuilds(unpackedNodeModules, platform, arch) {
  const prebuildsDir = path.join(unpackedNodeModules, 'better-sqlite3', 'prebuilds');
  if (!existsSync(prebuildsDir) || !platform || !arch) return 0;
  const keep = new Set();
  if (arch === 'universal' && platform === 'darwin') {
    keep.add('darwin-x64.node');
    keep.add('darwin-arm64.node');
  } else {
    keep.add(`${platform}-${arch}.node`);
    if (platform === 'linux') keep.add(`linuxmusl-${arch}.node`);
  }
  let removed = 0;
  for (const entry of readdirSync(prebuildsDir)) {
    if (!entry.endsWith('.node')) continue;
    if (!keep.has(entry)) {
      if (removeEntry(path.join(prebuildsDir, entry))) removed += 1;
    }
  }
  return removed;
}

function pruneNodeRsAllForeignPlatforms(unpackedNodeModules, platform, arch) {
  const nodeRsDir = path.join(unpackedNodeModules, '@node-rs');
  if (!existsSync(nodeRsDir) || !platform) return 0;
  let removed = 0;
  for (const entry of readdirSync(nodeRsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = /-(win32|darwin|linux|android|freebsd|openbsd|sunos)-(.+)$/.exec(entry.name);
    if (!match) continue;
    const [, pkgPlatform, archRest] = match;
    const dirPath = path.join(nodeRsDir, entry.name);
    if (pkgPlatform !== platform) {
      if (removeEntry(dirPath)) removed += 1;
      continue;
    }
    if (arch && arch !== 'universal') {
      const matchesArch =
        archRest === arch ||
        archRest.startsWith(`${arch}-`) ||
        (arch === 'armv7l' && (archRest === 'arm' || archRest.startsWith('arm-')));
      if (!matchesArch) {
        if (removeEntry(dirPath)) removed += 1;
      }
    }
  }
  return removed;
}

function pruneImgSharpForeignPlatforms(nodeModulesDir, platform, arch) {
  const imgScopeDir = path.join(nodeModulesDir, '@img');
  if (!existsSync(imgScopeDir) || !platform) return 0;
  let removed = 0;
  for (const entry of readdirSync(imgScopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = /^(?:sharp-libvips|sharp)-(win32|darwin|linuxmusl|linux)-(.+)$/.exec(entry.name);
    if (!match) continue;
    const [, pkgPlatform, archRest] = match;
    const dirPath = path.join(imgScopeDir, entry.name);
    const platformMatches =
      pkgPlatform === platform || (platform === 'linux' && pkgPlatform === 'linuxmusl');
    if (!platformMatches) {
      if (removeEntry(dirPath)) removed += 1;
      continue;
    }
    if (arch && arch !== 'universal') {
      const matchesArch =
        archRest === arch ||
        archRest.startsWith(`${arch}-`) ||
        (arch === 'armv7l' && (archRest === 'arm' || archRest.startsWith('arm-')));
      if (!matchesArch) {
        if (removeEntry(dirPath)) removed += 1;
      }
    }
  }
  return removed;
}

function pruneCanvasRedundantIcuAndForeignPlatforms(unpackedNodeModules, platform, arch) {
  const napiRsDir = path.join(unpackedNodeModules, '@napi-rs');
  if (!existsSync(napiRsDir)) return 0;
  let removed = 0;
  for (const entry of readdirSync(napiRsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('canvas-')) continue;
    const dirPath = path.join(napiRsDir, entry.name);
    const suffix = entry.name.slice('canvas-'.length);
    if (platform && !suffix.startsWith(`${platform}-`)) {
      if (removeEntry(dirPath)) removed += 1;
      continue;
    }
    const expectedPrefix = `${platform}-${arch}`;
    if (
      arch &&
      arch !== 'universal' &&
      suffix !== expectedPrefix &&
      !suffix.startsWith(`${expectedPrefix}-`)
    ) {
      if (removeEntry(dirPath)) removed += 1;
      continue;
    }
    // Electron already bundles Chromium's icudtl.dat at the application root.
    const redundantIcu = path.join(dirPath, 'icudtl.dat');
    if (existsSync(redundantIcu) && removeEntry(redundantIcu)) {
      removed += 1;
    }
  }
  return removed;
}

function pruneDuplicateElectronChromiumLicense(appOutDir, resourcesDir, platform) {
  const duplicatePath = path.join(resourcesDir, 'LICENSES', 'electron', 'LICENSES.chromium.html');
  if (!existsSync(duplicatePath)) return false;
  // Only delete resources/LICENSES/electron/LICENSES.chromium.html when a canonical copy exists
  // at a location reachable by creditsIpc.ts INSIDE the packaged application bundle.
  // On macOS (darwin), `appOutDir` sits outside `*.app` (not copied to /Applications), so check
  // only `Contents/LICENSES.chromium.html` and `Contents/Resources/LICENSES.chromium.html`.
  const canonicalCandidates =
    platform === 'darwin'
      ? [
          path.join(path.dirname(resourcesDir), 'LICENSES.chromium.html'),
          path.join(resourcesDir, 'LICENSES.chromium.html'),
        ]
      : [
          path.join(appOutDir, 'LICENSES.chromium.html'),
          path.join(path.dirname(resourcesDir), 'LICENSES.chromium.html'),
          path.join(resourcesDir, 'LICENSES.chromium.html'),
        ];
  const hasCanonical = canonicalCandidates.some((candidate) => {
    try {
      return existsSync(candidate) && statSync(candidate).isFile() && statSync(candidate).size > 0;
    } catch {
      return false;
    }
  });
  if (!hasCanonical) return false;
  return removeEntry(duplicatePath);
}

function pruneRetiredLanceArtifacts(resourcesDir) {
  let removed = 0;
  const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked');
  const lanceScopeDir = path.join(unpackedDir, 'node_modules', '@lancedb');
  if (existsSync(lanceScopeDir) && removeEntry(lanceScopeDir)) removed += 1;

  const unpackedDistMain = path.join(unpackedDir, 'dist', 'main');
  if (existsSync(unpackedDistMain)) {
    for (const entry of readdirSync(unpackedDistMain)) {
      if (/^lancedb\..+\.node$/.test(entry) && removeEntry(path.join(unpackedDistMain, entry))) {
        removed += 1;
      }
    }
  }
  return removed;
}

function pruneMismatchedArchResources(resourcesDir, platform, arch) {
  if (!platform || !arch || arch === 'universal') return 0;
  let removed = 0;
  const expectedDirName = `${platform}-${arch}`;

  // 1. Strip foreign platform/arch native helpers under resources/agy-bridge/native on all platforms
  //    (e.g. win32-x64 on win32-arm64 or darwin-x64/win32-x64 on darwin-arm64).
  const agyNativeDir = path.join(resourcesDir, 'agy-bridge', 'native');
  if (existsSync(agyNativeDir)) {
    for (const entry of readdirSync(agyNativeDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (/^(?:win32|darwin|linux)-.+/.test(entry.name) && entry.name !== expectedDirName) {
        if (removeEntry(path.join(agyNativeDir, entry.name))) removed += 1;
      }
    }
  }

  // 2. Strip foreign-platform/arch binaries and mismatched catalog.json / legacy manifest.json from
  //    resources/local-llama so cross-arch builds never ship unusable binaries or a shadowing catalog.
  const localLlamaDir = path.join(resourcesDir, 'local-llama');
  if (existsSync(localLlamaDir)) {
    const localLlamaRuntimeDir = path.join(localLlamaDir, 'runtime');
    const catalogPath = path.join(localLlamaDir, 'catalog.json');
    const legacyManifestPath = path.join(localLlamaDir, 'manifest.json');
    const manifestPaths = [catalogPath, legacyManifestPath];
    const isCatalogTargetMatch = (filePath) => {
      try {
        const catalog = JSON.parse(readFileSync(filePath, 'utf8'));
        return catalog?.target?.platform === platform && catalog?.target?.arch === arch;
      } catch {
        return false;
      }
    };

    if (existsSync(localLlamaRuntimeDir)) {
      let hadArchSubdir = false;
      for (const entry of readdirSync(localLlamaRuntimeDir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^(?:win32|darwin|linux)-.+/.test(entry.name)) {
          hadArchSubdir = true;
          if (entry.name !== expectedDirName) {
            if (removeEntry(path.join(localLlamaRuntimeDir, entry.name))) removed += 1;
          }
        }
      }

      if (!hadArchSubdir) {
        const activeManifestPath = manifestPaths.find((p) => existsSync(p)) ?? null;
        const runtimeTargetMatches = activeManifestPath
          ? isCatalogTargetMatch(activeManifestPath)
          : platform === 'win32' && arch === 'x64';
        if (!runtimeTargetMatches && removeEntry(localLlamaRuntimeDir)) {
          removed += 1;
        }
      }
    }

    for (const manifestPath of manifestPaths) {
      if (existsSync(manifestPath) && !isCatalogTargetMatch(manifestPath)) {
        if (removeEntry(manifestPath)) removed += 1;
      }
    }

    try {
      if (existsSync(localLlamaRuntimeDir) && readdirSync(localLlamaRuntimeDir).length === 0) {
        if (removeEntry(localLlamaRuntimeDir)) removed += 1;
      }
      if (existsSync(localLlamaDir) && readdirSync(localLlamaDir).length === 0) {
        if (removeEntry(localLlamaDir)) removed += 1;
      }
    } catch {
      // ignore cleanup stat/readdir errors
    }
  }

  return removed;
}

export function assertPackagedVisualDictionary(resourcesDir) {
  const dbPath = path.join(resourcesDir, 'visual-kb', 'visual-dictionary.sqlite');
  if (!existsSync(dbPath)) {
    throw new Error(
      `[afterPackSlim] Missing required packaged resource: ${dbPath}. ` +
        'Run `node scripts/build-visual-dictionary.mjs --offline-only` before packaging.',
    );
  }
  const stat = statSync(dbPath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(
      `[afterPackSlim] Packaged visual dictionary is empty or invalid: ${dbPath} (size=${stat.size}).`,
    );
  }
}

/**
 * Platform- and architecture-aware electron-builder `afterPack` hook.
 * Safely strips cross-platform/cross-arch native binaries, duplicate icudtl.dat,
 * retired @lancedb leftovers, duplicate Chromium license copies, and fails fast
 * if the packaged visual-kb dictionary is missing or empty.
 */
export default async function afterPackSlim(context) {
  const platform =
    typeof context?.electronPlatformName === 'string' ? context.electronPlatformName : null;
  const arch = resolveArch(context?.arch);
  const resourcesDir = resolveResourcesDir(context);
  if (!resourcesDir) return;

  const unpackedRoot = path.join(resourcesDir, 'app.asar.unpacked');
  const unpackedNodeModules = path.join(unpackedRoot, 'node_modules');
  if (existsSync(unpackedNodeModules)) {
    if (platform) {
      pruneOnnxRuntimeNode(unpackedNodeModules, platform, arch);
      pruneBetterSqlite3Prebuilds(unpackedNodeModules, platform, arch);
      pruneBetterSqlite3BuildRelease(unpackedRoot, platform);
      pruneSqliteVecBinaries(unpackedRoot, platform, arch);
      pruneNodeRsForeignPlatforms(unpackedRoot, platform, arch);
      pruneNodeRsAllForeignPlatforms(unpackedNodeModules, platform, arch);
      pruneImgSharpForeignPlatforms(unpackedNodeModules, platform, arch);
    }
    pruneCanvasRedundantIcuAndForeignPlatforms(unpackedNodeModules, platform, arch);
  }

  // Also strip foreign platform/arch binaries from staged extraResources local-embedding runtime.
  const localEmbeddingNodeModules = path.join(
    resourcesDir,
    'local-embedding',
    'runtime',
    'node_modules',
  );
  if (platform && existsSync(localEmbeddingNodeModules)) {
    pruneOnnxRuntimeNode(localEmbeddingNodeModules, platform, arch);
    pruneImgSharpForeignPlatforms(localEmbeddingNodeModules, platform, arch);
  }

  if (arch === 'universal') {
    pruneForeignPlatformResourcesForUniversal(resourcesDir, platform);
  } else {
    pruneMismatchedArchResources(resourcesDir, platform, arch);
  }
  ensureMacLlamaPermissionsAndLayout(resourcesDir, platform, arch);
  pruneRetiredLanceArtifacts(resourcesDir);
  if (typeof context?.appOutDir === 'string') {
    pruneDuplicateElectronChromiumLicense(context.appOutDir, resourcesDir, platform);
  }
  assertNoForeignBinariesInMacApp(unpackedRoot, platform);
  assertNativeBinariesMatchTargetArch({ unpackedRoot, resourcesDir, platform, arch });
  assertPackagedVisualDictionary(resourcesDir);
}
