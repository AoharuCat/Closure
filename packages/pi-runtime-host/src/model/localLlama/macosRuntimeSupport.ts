import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeUnicodePath } from '@closure/shared-contracts';
import {
  LocalLlamaError,
  type LocalLlamaCatalog,
} from '@closure/shell-core/model/localLlama/catalog';

export interface MacosLlamaBackendConfig {
  readonly backend: 'metal' | 'cpu';
  readonly gpuLayers: number;
  readonly executableName: 'llama-server';
  readonly requiredDylibGlobs: readonly string[];
  readonly metalResources: readonly string[];
}

export interface MacosOfficialLlamaArtifactSpec {
  readonly tag: string;
  readonly buildId: string;
  readonly assetName: string;
  readonly url: string;
  readonly target: {
    readonly platform: 'darwin';
    readonly arch: 'arm64' | 'x64';
    readonly backend: 'metal' | 'cpu';
  };
  readonly executableName: 'llama-server';
  readonly gpuLayers: number;
  /**
   * Honest provenance marker: `false` until a macOS release archive SHA-256 has
   * been empirically measured and pinned. Online downloads MUST Fail-Closed when `false`.
   */
  readonly checksumCalibrated: boolean;
  readonly expectedSha256: string | null;
  readonly expectedBytes: number | null;
}

export interface MacosLlamaSpawnEnvDeps {
  readonly existsSync?: (p: string) => boolean;
  readonly readdirSync?: (p: string) => readonly string[];
  readonly tmpdir?: () => string;
  readonly processEnv?: NodeJS.ProcessEnv;
}

export interface MacosLlamaRuntimeFilesDeps {
  readonly platform?: NodeJS.Platform;
  readonly existsSync?: (p: string) => boolean;
  readonly lstatSync?: (p: string) => Pick<Stats, 'isFile' | 'isSymbolicLink' | 'isDirectory'>;
  readonly accessSync?: (p: string, mode?: number) => void;
  readonly realpathSync?: (p: string) => string;
}

export interface MacosDylibSymlinkDeps {
  readonly platform?: NodeJS.Platform;
  readonly lstatSync?: (p: string) => Pick<Stats, 'isFile' | 'isSymbolicLink' | 'isDirectory'>;
  readonly readlinkSync?: (p: string) => string;
  readonly realpathSync?: (p: string) => string;
}

const MACOS_SYSTEM_ROOT_SYMLINKS: ReadonlySet<string> = new Set(['/tmp', '/var', '/etc']);
const MACOS_RUNTIME_DECLARED_ASSET_RE = /\.(?:dylib|metallib|metal)$/i;
const MACOS_DYLIB_RE = /\.dylib$/i;
const MACOS_METAL_FILE_RE = /\.(?:metallib|metal)$/i;

/**
 * Pure backend configuration selector for macOS `llama-server`:
 * - Apple Silicon (`arm64`): Metal backend with `-ngl 99` + Metal shader resources.
 * - Intel (`x64`): CPU backend with `-ngl 0`.
 */
export function resolveMacosLlamaBackendConfig(arch: string): MacosLlamaBackendConfig {
  if (arch === 'arm64') {
    return Object.freeze({
      backend: 'metal',
      gpuLayers: 99,
      executableName: 'llama-server',
      requiredDylibGlobs: Object.freeze([
        'libllama*.dylib',
        'libggml*.dylib',
        'libggml-metal*.dylib',
      ]),
      metalResources: Object.freeze(['default.metallib', 'ggml-metal.metal']),
    });
  }
  if (arch === 'x64') {
    return Object.freeze({
      backend: 'cpu',
      gpuLayers: 0,
      executableName: 'llama-server',
      requiredDylibGlobs: Object.freeze(['libllama*.dylib', 'libggml*.dylib']),
      metalResources: Object.freeze([]),
    });
  }
  throw new LocalLlamaError('unsupported-target');
}

function hasMetalResourcesInDir(
  runtimeRoot: string,
  existsFn: (p: string) => boolean,
  readdirFn: (p: string) => readonly string[],
): boolean {
  if (
    existsFn(path.join(runtimeRoot, 'default.metallib')) ||
    existsFn(path.join(runtimeRoot, 'ggml-metal.metal'))
  ) {
    return true;
  }
  try {
    return readdirFn(runtimeRoot).some((entry) => MACOS_METAL_FILE_RE.test(entry));
  } catch {
    return false;
  }
}

/**
 * Builds the `llama-server` spawn environment on macOS without mutating `baseEnv`:
 * - Always supplies `TMPDIR` (required by Apple Metal's `MTLCompilerService`).
 * - Supplies `GGML_METAL_PATH_RESOURCES` when `.metallib` / `.metal` shaders exist in `runtimeRoot`.
 * - Supplies `DYLD_FALLBACK_LIBRARY_PATH` pointing to `runtimeRoot` for colocated `.dylib` libraries.
 */
export function buildMacosLlamaSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeRoot: string,
  platform: NodeJS.Platform = process.platform,
  deps?: MacosLlamaSpawnEnvDeps,
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (platform !== 'darwin') {
    return nextEnv;
  }

  const hostEnv = deps?.processEnv ?? process.env;
  const tmpdirFn = deps?.tmpdir ?? os.tmpdir;
  const existsFn = deps?.existsSync ?? existsSync;
  const readdirFn = deps?.readdirSync ?? ((dir: string) => readdirSync(dir));

  const tmpdir = nextEnv.TMPDIR?.trim() || hostEnv.TMPDIR?.trim() || tmpdirFn();
  if (tmpdir) {
    nextEnv.TMPDIR = tmpdir;
  }

  if (runtimeRoot && runtimeRoot.trim()) {
    const existingDyld = nextEnv.DYLD_FALLBACK_LIBRARY_PATH?.trim();
    nextEnv.DYLD_FALLBACK_LIBRARY_PATH = existingDyld
      ? `${runtimeRoot}:${existingDyld}`
      : runtimeRoot;

    if (hasMetalResourcesInDir(runtimeRoot, existsFn, readdirFn)) {
      nextEnv.GGML_METAL_PATH_RESOURCES = runtimeRoot;
    }
  }

  return nextEnv;
}

/**
 * Resolves the concrete macOS runtime root supporting both flat `runtime/` and
 * arch-scoped `runtime/darwin-${arch}/` layouts.
 */
export function resolveMacosLlamaRuntimeRoot(
  runtimeRoot: string,
  arch: string,
  executableRelPath: string,
  existsFn: (p: string) => boolean = existsSync,
): string {
  const flatExe = path.join(runtimeRoot, executableRelPath);
  if (existsFn(flatExe)) {
    return runtimeRoot;
  }
  const archSubdir = path.join(runtimeRoot, `darwin-${arch}`);
  if (existsFn(path.join(archSubdir, executableRelPath))) {
    return archSubdir;
  }
  return runtimeRoot;
}

/**
 * Checks whether a macOS `llama.cpp` runtime directory contains a usable executable
 * (regular file with POSIX `X_OK`) and every declared `.dylib` / `.metallib` / `.metal`
 * runtime asset from `catalog.runtimeFiles` (supporting `runtime/` and `runtime/darwin-${arch}/`).
 */
export function hasUsableMacosLlamaRuntimeFiles(
  runtimeRoot: string,
  catalog: Pick<LocalLlamaCatalog, 'executable' | 'runtimeFiles' | 'target'>,
  deps?: MacosLlamaRuntimeFilesDeps,
): boolean {
  const platform = deps?.platform ?? process.platform;
  const existsFn = deps?.existsSync ?? existsSync;
  const lstatFn = deps?.lstatSync ?? ((p: string) => lstatSync(p));
  const accessFn = deps?.accessSync ?? ((p: string, mode?: number) => accessSync(p, mode));

  const effectiveRoot = resolveMacosLlamaRuntimeRoot(
    runtimeRoot,
    catalog.target.arch,
    catalog.executable,
    existsFn,
  );
  const exePath = path.join(effectiveRoot, catalog.executable);

  try {
    const exeStat = lstatFn(exePath);
    if (!exeStat.isFile() || exeStat.isSymbolicLink()) {
      return false;
    }
    if (platform !== 'win32') {
      accessFn(exePath, fsConstants.X_OK);
    }
  } catch {
    return false;
  }

  for (const row of catalog.runtimeFiles) {
    if (!MACOS_RUNTIME_DECLARED_ASSET_RE.test(row.path)) continue;
    const assetPath = path.join(effectiveRoot, row.path);
    if (!existsFn(assetPath)) {
      return false;
    }
    try {
      const st = lstatFn(assetPath);
      if (st.isDirectory()) return false;
      if (!st.isFile() && !(st.isSymbolicLink() && MACOS_DYLIB_RE.test(row.path))) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

/**
 * Allows ONLY macOS's three canonical root-level system symlink ancestors
 * (`/tmp`, `/var`, `/etc`) during `resources.ts` `witness()` ancestor walks.
 * Never relaxes any symlink inside `runtimeRoot` or user directories.
 */
export function isAllowedMacosSystemSymlinkAncestor(
  curPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin') return false;
  if (!curPath) return false;
  const normalized = normalizeUnicodePath(curPath).replace(/\\/g, '/').replace(/\/+$/, '');
  return MACOS_SYSTEM_ROOT_SYMLINKS.has(normalized);
}

/**
 * Validates whether a symlink entry inside `runtimeRoot` is a safe macOS versioned
 * sibling `.dylib` symlink (e.g. `libllama.0.dylib -> libllama.dylib`):
 * - Must be on `darwin` and end with `.dylib`.
 * - Resolved real target must stay strictly inside `runtimeRoot` AND in the exact same directory.
 * - Resolved real target must be a regular `.dylib` file (never a directory or escape).
 */
export function isAllowedRuntimeDylibVersionSymlink(
  runtimeRoot: string,
  entryRelativePath: string,
  deps?: MacosDylibSymlinkDeps,
): boolean {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  if (!MACOS_DYLIB_RE.test(entryRelativePath)) return false;

  const lstatFn = deps?.lstatSync ?? ((p: string) => lstatSync(p));
  const readlinkFn = deps?.readlinkSync ?? ((p: string) => readlinkSync(p));
  const realpathFn = deps?.realpathSync ?? ((p: string) => realpathSync.native(p));

  const fullEntryPath = path.join(runtimeRoot, entryRelativePath);
  try {
    const linkStat = lstatFn(fullEntryPath);
    if (!linkStat.isSymbolicLink()) return false;

    const rawTarget = readlinkFn(fullEntryPath);
    if (
      !rawTarget ||
      path.isAbsolute(rawTarget) ||
      rawTarget.includes('/') ||
      rawTarget.includes('\\')
    ) {
      return false;
    }
    if (!MACOS_DYLIB_RE.test(rawTarget)) return false;

    const realRoot = realpathFn(runtimeRoot);
    const realEntryDir = realpathFn(path.dirname(fullEntryPath));
    const realTarget = realpathFn(fullEntryPath);

    if (path.dirname(realTarget) !== realEntryDir) return false;
    const relToRoot = path.relative(realRoot, realTarget);
    if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
      return false;
    }

    const targetStat = lstatFn(realTarget);
    return targetStat.isFile() && !targetStat.isSymbolicLink() && !targetStat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Honest official macOS `llama.cpp` release metadata.
 * NEVER fabricates an unmeasured SHA-256: marks `checksumCalibrated: false` so online
 * downloads Fail-Closed with an explicit diagnostic until calibrated or locally provisioned.
 */
export function resolveMacosOfficialLlamaArtifactSpec(
  arch: string,
): MacosOfficialLlamaArtifactSpec {
  const backendCfg = resolveMacosLlamaBackendConfig(arch);
  const typedArch: 'arm64' | 'x64' = arch === 'arm64' ? 'arm64' : 'x64';
  const tag = 'b12676';
  const assetName = `llama-${tag}-bin-macos-${typedArch}.zip`;
  return Object.freeze({
    tag,
    buildId: `ggml-org/llama.cpp@${tag}`,
    assetName,
    url: `https://github.com/ggml-org/llama.cpp/releases/download/${tag}/${assetName}`,
    target: Object.freeze({
      platform: 'darwin' as const,
      arch: typedArch,
      backend: backendCfg.backend,
    }),
    executableName: backendCfg.executableName,
    gpuLayers: backendCfg.gpuLayers,
    checksumCalibrated: false,
    expectedSha256: null,
    expectedBytes: null,
  });
}
