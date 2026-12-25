import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { resolveHostPathsPort } from '@closure/shell-core/core/hostPathsPort';
import type { LocalResources } from '@closure/shell-core/core/localResources';
import {
  LocalLlamaError,
  localLlamaCatalogSchema,
} from '@closure/shell-core/model/localLlama/catalog';
import { LOCAL_LLAMA_CATALOG_FILENAME } from './llamaRuntimeDownloader';
import {
  hasUsableMacosLlamaRuntimeFiles,
  resolveMacosLlamaRuntimeRoot,
} from './macosRuntimeSupport';
import { admitLocalLlamaResources } from './resources';
import { LocalLlamaOwner } from './owner';
import { resolveLocalLlamaLeasePath } from './runtimeLease';
import { resolveRuntimeResourcesRoot } from '../devRuntimeResourcesRoot';

const LEGACY_LOCAL_LLAMA_MANIFEST_FILENAME = 'manifest.json' as const;

export type ProductionLocalLlama =
  { supplied: true; owner: LocalLlamaOwner } | { supplied: false; reason: string };

export interface ResolvedProductionLocalLlamaPaths {
  readonly baseDir: string;
  readonly manifestPath: string;
  readonly runtimeRoot: string;
  readonly modelRoot: string;
  readonly source: 'bundled' | 'user' | 'missing';
}

function findCatalogManifestInDir(dir: string): string | null {
  const canonical = path.join(dir, LOCAL_LLAMA_CATALOG_FILENAME);
  if (existsSync(canonical)) return canonical;
  const legacy = path.join(dir, LEGACY_LOCAL_LLAMA_MANIFEST_FILENAME);
  if (existsSync(legacy)) return legacy;
  return null;
}

function resolveRuntimeRootForBase(baseDir: string, manifestPath: string): string {
  const defaultRuntimeRoot = path.join(baseDir, 'runtime');
  if (process.platform !== 'darwin') return defaultRuntimeRoot;
  try {
    const parsed = localLlamaCatalogSchema.safeParse(
      JSON.parse(readFileSync(manifestPath, 'utf8')),
    );
    if (parsed.success) {
      return resolveMacosLlamaRuntimeRoot(
        defaultRuntimeRoot,
        parsed.data.target.arch,
        parsed.data.executable,
      );
    }
  } catch {
    // Fall back to default runtime root; admission will surface exact error.
  }
  return defaultRuntimeRoot;
}

/**
 * Prefer a bundled `<resourceRoot>/local-llama` catalog when shipped with the
 * installer, otherwise fall back to the writable `<userRoot>/local-llama`
 * directory populated by on-demand runtime download. Model weights always live
 * under `<userRoot>/local-llama/models`.
 */
export function resolveProductionLocalLlamaPaths(
  resourceRoot: string,
  userRoot: string,
): ResolvedProductionLocalLlamaPaths {
  const bundledBase = path.join(resourceRoot, 'local-llama');
  const userBase = path.join(userRoot, 'local-llama');
  const modelRoot = path.join(userBase, 'models');

  const bundledManifest = findCatalogManifestInDir(bundledBase);
  if (bundledManifest && hasUsableRuntimeAtBase(bundledBase)) {
    return {
      baseDir: bundledBase,
      manifestPath: bundledManifest,
      runtimeRoot: resolveRuntimeRootForBase(bundledBase, bundledManifest),
      modelRoot,
      source: 'bundled',
    };
  }

  const userManifest = findCatalogManifestInDir(userBase);
  if (userManifest && hasUsableRuntimeAtBase(userBase)) {
    return {
      baseDir: userBase,
      manifestPath: userManifest,
      runtimeRoot: resolveRuntimeRootForBase(userBase, userManifest),
      modelRoot,
      source: 'user',
    };
  }

  return {
    baseDir: userBase,
    manifestPath: path.join(userBase, LOCAL_LLAMA_CATALOG_FILENAME),
    runtimeRoot: path.join(userBase, 'runtime'),
    modelRoot,
    source: 'missing',
  };
}

function isExecutableElfFile(exePath: string): boolean {
  try {
    accessSync(exePath, fsConstants.X_OK);
  } catch {
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync(exePath, 'r');
    const header = Buffer.alloc(4);
    const bytesRead = readSync(fd, header, 0, 4, 0);
    return (
      bytesRead === 4 &&
      header[0] === 0x7f &&
      header[1] === 0x45 &&
      header[2] === 0x4c &&
      header[3] === 0x46
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function hasUsableRuntimeAtBase(baseDir: string): boolean {
  const manifestPath = findCatalogManifestInDir(baseDir);
  if (!manifestPath) return false;
  try {
    const stat = lstatSync(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
      return false;
    }
    const parsed = localLlamaCatalogSchema.safeParse(
      JSON.parse(readFileSync(manifestPath, 'utf8')),
    );
    if (!parsed.success) return false;
    if (
      parsed.data.target.platform !== process.platform ||
      parsed.data.target.arch !== process.arch
    ) {
      return false;
    }
    const runtimeRoot = path.join(baseDir, 'runtime');
    if (process.platform === 'darwin') {
      return hasUsableMacosLlamaRuntimeFiles(runtimeRoot, parsed.data);
    }
    const exePath = path.join(runtimeRoot, parsed.data.executable);
    const exeStat = lstatSync(exePath);
    if (!exeStat.isFile() || exeStat.isSymbolicLink()) return false;
    if (process.platform === 'linux' && !isExecutableElfFile(exePath)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Lightweight, zero-network, zero-spawn filesystem check for whether a bundled
 * or user-downloaded `llama-server` runtime catalog + executable is present.
 * Full SHA-256 verification of all runtime bytes remains strictly enforced by
 * `admitLocalLlamaResources` prior to process spawn.
 */
export function probeInstalledLocalLlamaRuntime(explicitBaseDir?: string): boolean {
  const candidates: string[] = [];
  try {
    const hostPaths = resolveHostPathsPort();
    const appRoot = hostPaths.getAppPath();
    const userRoot = hostPaths.getUserDataDir();
    const resourceRoot = resolveRuntimeResourcesRoot(appRoot);
    if (resourceRoot) candidates.push(path.join(resourceRoot, 'local-llama'));
    if (userRoot) candidates.push(path.join(userRoot, 'local-llama'));
  } catch {
    // Host paths may be unavailable in isolated unit tests.
  }
  if (explicitBaseDir && explicitBaseDir.trim()) {
    candidates.push(path.resolve(explicitBaseDir));
  }
  const seen = new Set<string>();
  for (const dir of candidates) {
    const key = foldPathForDenyOrKey(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    if (hasUsableRuntimeAtBase(dir)) return true;
  }
  return false;
}

/** Main passes embeddingSettings.sharedLocalResources; this creates no pool,
 * downloads no assets, and starts no process until owner.open() is called. */
export async function createProductionLocalLlama(
  resources: LocalResources,
  signal?: AbortSignal,
): Promise<ProductionLocalLlama> {
  const hostPaths = resolveHostPathsPort();
  const appRoot = hostPaths.getAppPath(),
    userRoot = hostPaths.getUserDataDir();
  const resourceRoot = resolveRuntimeResourcesRoot(appRoot);
  const resolved = resolveProductionLocalLlamaPaths(resourceRoot, userRoot);
  const assertCurrent = () => {
    const current = resolveHostPathsPort();
    if (
      current.getAppPath() !== appRoot ||
      current.getUserDataDir() !== userRoot ||
      resolveRuntimeResourcesRoot(current.getAppPath()) !== resourceRoot
    )
      throw new LocalLlamaError('production-roots-changed');
  };
  try {
    const release = await resources.runPhysical(
      {
        requestId: `local-llama:admit:${randomUUID()}`,
        resource: 'load',
        priority: 'foreground',
        signal,
      },
      (owned) =>
        admitLocalLlamaResources(
          {
            manifestPath: resolved.manifestPath,
            runtimeRoot: resolved.runtimeRoot,
            modelRoot: resolved.modelRoot,
          },
          owned,
          { allowImportedModel: true },
        ),
    );
    assertCurrent();
    signal?.throwIfAborted();
    const leaseFilePath = resolveLocalLlamaLeasePath(path.join(userRoot, 'local-llama'));
    return {
      supplied: true,
      owner: new LocalLlamaOwner({
        resources,
        release,
        assertCurrent,
        leaseFilePath,
        enableWindowsJobObject: process.platform === 'win32',
      }),
    };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      supplied: false,
      reason: error instanceof LocalLlamaError ? error.code : 'resource-admission-failed',
    };
  }
}
