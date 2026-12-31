import { app } from 'electron';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  isMacosSystemRootSymlinkAlias,
  normalizeScopePathForCompare,
} from '@closure/shell-core/platform/macosPath';
import type { MineruLeaseProviderOptions } from '../research/mineruLeaseProvider';
import { MINERU_SUPPORTED_LOCAL_VERSIONS } from '@closure/media-research/research/mineruProtocol';
import { createMineruResourceInventory } from '@closure/media-research/research/documentParserRuntime';
import {
  describeMineruPosixPlatformSupport,
  type MineruPosixPlatformSupport,
} from '../runtime/mineruOwnedPosixProcess';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import { resolveRuntimeResourcesRoot } from '@closure/pi-runtime-host/model/devRuntimeResourcesRoot';
export { describeMineruPosixPlatformSupport, type MineruPosixPlatformSupport };

// From the released Task9 ordinary helper source, not the provisioned tree or
// its manifest. Packaging copies main/runtime/mineruOwnedJob.py without edits.
const HELPER_SHA256 = '58f03cc954b23fb225c0055bbc903a44a44c5f99b1c98ea1c0ce581d6802caef';
const HELPER_BYTES = 8537;
const relative = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !path.isAbsolute(value) &&
      value
        .split('/')
        .every((part) => !!part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part)),
  );
const catalogSchema = z
  .object({
    version: z.literal(1),
    parserVersion: z.enum(MINERU_SUPPORTED_LOCAL_VERSIONS),
    licenseId: z.literal('LicenseRef-MinerU-Open-Source-License'),
    licenseRelativePath: relative,
    pythonVersion: z.string().regex(/^3\.(11|12|13|14)\.\d+$/),
    pythonRelativePath: relative,
    workerRelativePath: relative.refine((value) => /^mineru-api\.exe$/i.test(path.basename(value))),
    modelRevision: z.string().min(1),
    resources: z
      .array(
        z
          .object({
            relativePath: relative,
            bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .min(1),
    calibratedTiers: z.array(z.enum(['flash', 'basic', 'standard', 'advanced'])).min(1),
    calibrationId: z.string().min(1),
    target: z.object({ platform: z.literal('win32'), arch: z.literal('x64') }).strict(),
    port: z.number().int().min(1).max(65535),
    models: z
      .object({
        relativePath: relative,
        smallBackend: z.enum(['onnx', 'torch']),
        onnxDevice: z.literal('cpu').optional(),
        vlmEngine: z.enum(['llama-cpp', 'vllm', 'lmdeploy', 'mlx']),
      })
      .strict(),
    runtimeSearchRelativePaths: z.array(relative),
  })
  .strict();
/** Provisioning-owner format, shipped as application content. No example/default
 * catalog is installed: tiers/port/stack must come from an actual calibrated release. */
export type MineruProductionCatalog = z.infer<typeof catalogSchema>;
export type MineruProductionUnavailable =
  | 'unsupported-target'
  | 'manifest-missing'
  | 'manifest-invalid'
  | 'calibration-missing'
  | 'runtime-missing'
  | 'runtime-invalid'
  | 'helper-unbundled'
  | 'helper-invalid'
  | 'writable-root-unavailable';
export type MineruProductionResourceOptions = Omit<
  MineruLeaseProviderOptions,
  'resources' | 'assertCurrent' | 'quiesceForIndex'
>;
export type ProductionMineruSupplyResult =
  | {
      /** Inputs only. Full payload digest admission and capability publication belong
       * to the actual factory/configure invoked by Main's retained installation. */
      supplied: true;
      options: MineruProductionResourceOptions;
      assertCurrent(): void;
    }
  | {
      supplied: false;
      reason: MineruProductionUnavailable;
      cause?: unknown;
      platformUnsupported?: true;
      checksumCalibrated?: false;
      guidance?: string;
    };
class ProvisioningFailure extends Error {
  constructor(
    readonly reason: MineruProductionUnavailable,
    cause?: unknown,
  ) {
    super(reason, { cause });
  }
}
const samePath = (a: string, b: string) =>
  normalizeScopePathForCompare(path.resolve(a), process.platform) ===
  normalizeScopePathForCompare(path.resolve(b), process.platform);
function isLinkFreeSync(file: string): boolean {
  const resolved = path.resolve(file);
  const canonical = realpathSync.native(resolved);
  if (samePath(canonical, resolved)) return true;
  if (isMacosSystemRootSymlinkAlias(resolved, canonical, process.platform)) return true;
  if (process.platform !== 'win32') return false;
  const rootPrefix = path.parse(resolved).root;
  let cursor = resolved;
  while (cursor.length > rootPrefix.length) {
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) return false;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const a = lstatSync(resolved, { bigint: true });
  const b = lstatSync(canonical, { bigint: true });
  return !a.isSymbolicLink() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino;
}
const identity = (file: string) => {
  const s = lstatSync(file, { bigint: true });
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(':');
};
function directory(file: string): void {
  const s = lstatSync(file);
  if (!s.isDirectory() || s.isSymbolicLink() || !isLinkFreeSync(file))
    throw new Error('mineru-directory-not-ordinary');
}
function ordinaryFile(file: string, bytes?: number): void {
  const s = lstatSync(file);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    s.nlink !== 1 ||
    (bytes !== undefined && s.size !== bytes) ||
    !isLinkFreeSync(file)
  )
    throw new Error('mineru-file-not-ordinary');
}
function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}
async function trustedCatalog(
  file: string,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; witness: string }> {
  signal?.throwIfAborted();
  // Packaging keeps this application-owned catalog unpacked. Virtual ASAR
  // metadata is not a physical file identity witness.
  ordinaryFile(file);
  const s = await lstat(file, { bigint: true });
  signal?.throwIfAborted();
  if (!s.isFile() || s.isSymbolicLink() || s.size > 4n * 1024n * 1024n)
    throw new Error('mineru-catalog-file-invalid');
  const witness = [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(':');
  const bytes = await readFile(file, { signal });
  signal?.throwIfAborted();
  if (witness !== identity(file) || BigInt(bytes.length) !== s.size)
    throw new Error('mineru-catalog-changed');
  return { bytes, witness };
}
export function resolveUserInstalledMineruRoot(userRoot: string): string {
  return path.join(userRoot, 'local-embedding', 'mineru', 'installed', 'current');
}

function resolveUserInstalledPayloadRoot(installedRoot: string): string {
  const payloadDir = path.join(installedRoot, 'payload');
  try {
    if (lstatSync(payloadDir).isDirectory()) return payloadDir;
  } catch {
    /* fall back to flat installedRoot if no payload subdir */
  }
  return installedRoot;
}

/** Main-callable resource data supplier (dual-root: bundled resources first, then user-installed). */
export async function supplyProductionMineruRuntimeResources(
  signal?: AbortSignal,
): Promise<ProductionMineruSupplyResult> {
  signal?.throwIfAborted();
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    if (process.platform === 'darwin') {
      const support = describeMineruPosixPlatformSupport(process.platform, process.arch);
      return {
        supplied: false,
        reason: 'unsupported-target',
        platformUnsupported: true,
        checksumCalibrated: false,
        guidance: support.guidance,
      };
    }
    return { supplied: false, reason: 'unsupported-target' };
  }
  let rootPhase: MineruProductionUnavailable = 'manifest-invalid';
  let appRoot: string;
  let resourcesRoot: string;
  let userRoot: string;
  const resolveResourcesRoot = () => resolveRuntimeResourcesRoot();
  try {
    appRoot = app.getAppPath();
    if (!path.isAbsolute(appRoot)) throw new Error('mineru-main-root-not-absolute');
    rootPhase = 'runtime-invalid';
    resourcesRoot = resolveResourcesRoot();
    if (!path.isAbsolute(resourcesRoot)) throw new Error('mineru-main-root-not-absolute');
    rootPhase = 'writable-root-unavailable';
    userRoot = app.getPath('userData');
    if (!path.isAbsolute(userRoot)) throw new Error('mineru-main-root-not-absolute');
  } catch (error) {
    return { supplied: false, reason: rootPhase, cause: error };
  }
  const catalogRoot = isPackagedRuntime(app) ? `${appRoot}.unpacked` : appRoot;
  const userInstalledRoot = resolveUserInstalledMineruRoot(userRoot);
  const candidates: Array<{ catalogBaseRoot: string; catalogFile: string; payloadRoot: string }> = [
    {
      catalogBaseRoot: catalogRoot,
      catalogFile: path.join(catalogRoot, 'resources', 'mineru-manifest.json'),
      payloadRoot: path.join(resourcesRoot, 'local-embedding', 'mineru'),
    },
    {
      catalogBaseRoot: userInstalledRoot,
      catalogFile: path.join(userInstalledRoot, 'mineru-manifest.json'),
      payloadRoot: resolveUserInstalledPayloadRoot(userInstalledRoot),
    },
  ];
  let primaryFailure: ProductionMineruSupplyResult | undefined;
  for (let i = 0; i < candidates.length; i += 1) {
    const res = await supplyFromCandidate({
      ...candidates[i]!,
      appRoot,
      resourcesRoot,
      resolveResourcesRoot,
      userRoot,
      signal,
    });
    if (res.supplied) return res;
    if (i === 0) {
      primaryFailure = res;
      if (
        res.reason !== 'manifest-missing' &&
        res.reason !== 'runtime-missing' &&
        res.reason !== 'calibration-missing'
      ) {
        return res;
      }
    } else if (res.reason !== 'manifest-missing' && res.reason !== 'runtime-missing') {
      return res;
    }
  }
  return primaryFailure ?? { supplied: false, reason: 'manifest-missing' };
}

async function supplyFromCandidate(input: {
  catalogBaseRoot: string;
  catalogFile: string;
  payloadRoot: string;
  appRoot: string;
  resourcesRoot: string;
  resolveResourcesRoot: () => string;
  userRoot: string;
  signal?: AbortSignal;
}): Promise<ProductionMineruSupplyResult> {
  const {
    catalogBaseRoot,
    catalogFile,
    payloadRoot,
    appRoot,
    resourcesRoot,
    resolveResourcesRoot,
    userRoot,
    signal,
  } = input;
  let phase: MineruProductionUnavailable = 'manifest-invalid';
  try {
    const helper = path.join(resourcesRoot, 'mineruOwnedJob.py');
    const stateRoot = path.join(userRoot, 'local-embedding', 'mineru', 'state');
    phase = 'manifest-invalid';
    assertWithinProject(catalogBaseRoot, catalogFile);
    let catalog: { bytes: Buffer; witness: string };
    try {
      catalog = await trustedCatalog(catalogFile, signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw new ProvisioningFailure(
        missing(error) ? 'manifest-missing' : 'manifest-invalid',
        error,
      );
    }
    const { bytes, witness: catalogWitness } = catalog;
    const json: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      json &&
      typeof json === 'object' &&
      'target' in json &&
      json.target &&
      typeof json.target === 'object' &&
      'platform' in json.target &&
      'arch' in json.target &&
      (json.target.platform !== process.platform || json.target.arch !== process.arch)
    )
      throw new ProvisioningFailure('unsupported-target');
    if (
      json &&
      typeof json === 'object' &&
      ('calibrationId' in json || 'calibratedTiers' in json)
    ) {
      const id = 'calibrationId' in json ? json.calibrationId : undefined,
        tiers = 'calibratedTiers' in json ? json.calibratedTiers : undefined;
      if (typeof id !== 'string' || !id.trim() || !Array.isArray(tiers) || !tiers.length)
        throw new ProvisioningFailure('calibration-missing');
    } else throw new ProvisioningFailure('calibration-missing');
    const parsed = catalogSchema.parse(json);
    if (new Set(parsed.calibratedTiers).size !== parsed.calibratedTiers.length)
      throw new Error('mineru-duplicate-calibration-tier');
    phase = 'runtime-invalid';
    const { target: _target, port, models, runtimeSearchRelativePaths, ...data } = parsed;
    for (const directory of [models.relativePath, ...runtimeSearchRelativePaths]) {
      if (!data.resources.some((row) => row.relativePath.startsWith(directory + '/')))
        throw new Error('mineru-provisioned-model-or-tool-directory-unlisted');
    }
    const manifest = { ...data, privateRoot: payloadRoot };
    const snapshot = await createMineruResourceInventory(manifest, signal);
    let initial: string;
    try {
      initial = await snapshot(signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw new ProvisioningFailure(missing(error) ? 'runtime-missing' : 'runtime-invalid', error);
    }
    phase = 'helper-invalid';
    let helperIdentity: string;
    try {
      assertWithinProject(resourcesRoot, helper);
      ordinaryFile(helper, HELPER_BYTES);
      helperIdentity = identity(helper);
      if (
        createHash('sha256')
          .update(await readFile(helper, { signal }))
          .digest('hex') !== HELPER_SHA256
      )
        throw new Error('mineru-helper-digest-differs');
      if (identity(helper) !== helperIdentity) throw new Error('mineru-helper-changed');
    } catch (error) {
      signal?.throwIfAborted();
      throw new ProvisioningFailure(missing(error) ? 'helper-unbundled' : 'helper-invalid', error);
    }
    phase = 'writable-root-unavailable';
    directory(userRoot);
    const nested = (parent: string, child: string) => {
      const rel = path.relative(parent, child);
      return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
    };
    if (
      [appRoot, resourcesRoot, payloadRoot].some(
        (root) => nested(root, stateRoot) || nested(stateRoot, root),
      )
    )
      throw new Error('mineru-state-overlaps-application-resources');
    for (const leaf of [
      'local-embedding',
      'local-embedding/mineru',
      'local-embedding/mineru/state',
    ]) {
      signal?.throwIfAborted();
      const dir = path.join(userRoot, leaf);
      assertWithinProject(userRoot, dir);
      try {
        directory(dir);
      } catch (error) {
        if (!missing(error)) throw error;
        await mkdir(dir);
        directory(dir);
      }
    }
    signal?.throwIfAborted();
    const probe = await mkdtemp(path.join(stateRoot, '.write-probe-'));
    await rmdir(probe);
    signal?.throwIfAborted();
    const stateIdentity = lstatSync(stateRoot, { bigint: true });
    const rootIdentity = () => {
      const s = lstatSync(payloadRoot, { bigint: true });
      if (!s.isDirectory() || s.isSymbolicLink()) throw new Error('mineru-directory-not-ordinary');
      return [s.dev, s.ino].join(':');
    };
    const payloadIdentity = rootIdentity();
    // The complete deep witness belongs to async preparation/lease start. Hot
    // owner qualification has a fixed number of small identity probes only.
    const assertResourceIdentity = () => {
      ordinaryFile(catalogFile);
      const catalogStat = lstatSync(catalogFile);
      if (
        !catalogStat.isFile() ||
        catalogStat.isSymbolicLink() ||
        catalogStat.size > 4 * 1024 * 1024
      )
        throw new Error('mineru-catalog-file-invalid');
      if (identity(catalogFile) !== catalogWitness || rootIdentity() !== payloadIdentity)
        throw new Error('mineru-provisioning-revoked');
      ordinaryFile(helper, HELPER_BYTES);
      directory(stateRoot);
      const state = lstatSync(stateRoot, { bigint: true });
      if (state.dev !== stateIdentity.dev || state.ino !== stateIdentity.ino)
        throw new Error('mineru-private-state-root-replaced');
      if (identity(helper) !== helperIdentity) throw new Error('mineru-provisioning-revoked');
    };
    const assertCurrent = () => {
      if (
        app.getAppPath() !== appRoot ||
        resolveResourcesRoot() !== resourcesRoot ||
        app.getPath('userData') !== userRoot
      ) {
        throw new Error('mineru-resource-roots-changed');
      }
      assertResourceIdentity();
    };
    phase = 'runtime-invalid';
    if ((await snapshot(signal)) !== initial) throw new Error('mineru-provisioning-revoked');
    signal?.throwIfAborted();
    phase = 'manifest-invalid';
    if (app.getAppPath() !== appRoot) throw new Error('mineru-resource-roots-changed');
    phase = 'runtime-invalid';
    if (resolveResourcesRoot() !== resourcesRoot) throw new Error('mineru-resource-roots-changed');
    phase = 'writable-root-unavailable';
    if (app.getPath('userData') !== userRoot) throw new Error('mineru-resource-roots-changed');
    phase = 'runtime-invalid';
    assertResourceIdentity();
    const options: MineruProductionResourceOptions = Object.freeze({
      manifest: Object.freeze({
        ...manifest,
        resources: Object.freeze(manifest.resources.map((row) => Object.freeze(row))),
        calibratedTiers: Object.freeze(manifest.calibratedTiers),
      }),
      port,
      writableRoot: stateRoot,
      ownedJobHelper: helper,
      models: Object.freeze(models),
      runtimeSearchRelativePaths: Object.freeze(runtimeSearchRelativePaths),
      // Bundled CPU first use includes both complete metadata bookends before
      // the worker/health startup; retain each validation within this budget.
      ...(models.smallBackend === 'onnx' && models.onnxDevice === 'cpu'
        ? { startupTimeoutMs: 180_000 }
        : {}),
    });
    return Object.freeze({ supplied: true, assertCurrent, options });
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    return {
      supplied: false,
      reason: error instanceof ProvisioningFailure ? error.reason : phase,
      cause: error,
    };
  }
}
