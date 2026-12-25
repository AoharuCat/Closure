import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { MineruLocalSettings } from '@closure/shared-contracts';
import {
  isMacosSystemRootSymlinkAlias,
  normalizeScopePathForCompare,
  type CaseSensitivityProbeDeps,
} from '@closure/shell-core/platform/macosPath';
import {
  MINERU_SUPPORTED_LOCAL_VERSIONS,
  type MineruSupportedLocalVersion,
} from './mineruProtocol';
import { getLogger } from '@closure/shell-core/logger';

type MineruInventoryEntry = 'manifest-entry' | 'directory' | 'file';
// Only preparation supplies this synchronous observer; provisioning stays unchanged.
type MineruInventoryProgress = (
  kind: MineruInventoryEntry,
  relativePath: string,
  completedBeforeEntry: number,
  total: number,
) => void;

export interface MineruPrivateResourceManifest {
  version: 1;
  parserVersion: MineruSupportedLocalVersion;
  licenseId: 'LicenseRef-MinerU-Open-Source-License';
  licenseRelativePath: string;
  pythonVersion: string;
  privateRoot: string;
  pythonRelativePath: string;
  workerRelativePath: string;
  modelRevision: string;
  resources: readonly { relativePath: string; sha256: string; bytes: number }[];
  /** Actual completed load calibration; a GPU name is not capability evidence. */
  calibratedTiers: readonly MineruLocalSettings['tier'][];
  calibrationId: string;
}
export type MineruBeforeIndex = <T>(work: () => Promise<T>) => Promise<T>;
export interface MineruPrivateRuntimeOwner {
  manifest: MineruPrivateResourceManifest;
  assertCurrent(): void;
  /** Existing application resource/process owner supplies, admits and joins the private worker.
   * MUST set MINERU_TELEMETRY_DISABLED=1 and enforce offline, preprovisioned
   * model/resource policy before worker startup. This callback's existence is
   * not evidence that those controls ran; Root verifies the actual process.
   * No global executable discovery, pip, model download or unmanaged service is allowed. */
  /** Native terminal/fetch/artifact barrier followed by exact physical release. */
  beforeIndex?: MineruBeforeIndex;
  withEndpoint<T>(
    options: { signal?: AbortSignal; tier: MineruLocalSettings['tier'] },
    work: (endpoint: string, beforeIndex?: MineruBeforeIndex) => Promise<T>,
  ): Promise<T>;
}
let installed: MineruPrivateRuntimeOwner | undefined;
let configuration = 0;
const identity = (s: BigIntStats) =>
  [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(':');
const samePath = (
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
  caseSensitivityDeps?: CaseSensitivityProbeDeps,
) =>
  normalizeScopePathForCompare(a, platform, caseSensitivityDeps) ===
  normalizeScopePathForCompare(b, platform, caseSensitivityDeps);
export interface MineruLinkFreeDeps {
  readonly platform?: NodeJS.Platform;
  readonly realpathFn?: (p: string) => Promise<string>;
  readonly lstatFn?: typeof lstat;
  readonly caseSensitivityDeps?: CaseSensitivityProbeDeps;
}
export async function isMineruPathLinkFree(
  file: string,
  deps: MineruLinkFreeDeps = {},
): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  const pathMod = platform !== 'win32' && file.startsWith('/') ? path.posix : path;
  const realpathFn = deps.realpathFn ?? ((p: string) => realpath(p));
  const lstatFn = deps.lstatFn ?? lstat;
  const resolved = pathMod.resolve(file),
    canonical = await realpathFn(resolved);
  if (samePath(canonical, resolved, platform, deps.caseSensitivityDeps)) return true;
  if (isMacosSystemRootSymlinkAlias(resolved, canonical, platform)) return true;
  if (platform !== 'win32') return false;
  const rootPrefix = pathMod.parse(resolved).root;
  let cursor = resolved;
  while (cursor.length > rootPrefix.length) {
    const st = await lstatFn(cursor);
    if (st.isSymbolicLink()) return false;
    const parent = pathMod.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const [a, b] = await Promise.all([
    lstatFn(resolved, { bigint: true }),
    lstatFn(canonical, { bigint: true }),
  ]);
  return !a.isSymbolicLink() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino;
}
async function isLinkFree(file: string): Promise<boolean> {
  return isMineruPathLinkFree(file);
}
function relativeParts(value: string): string[] {
  if (!value || path.isAbsolute(value) || /[\0:]/.test(value))
    throw new Error('mineru-runtime-manifest-invalid');
  const parts = value.split(/[\\/]/);
  if (parts.some((part) => !part || part === '.' || part === '..'))
    throw new Error('mineru-runtime-manifest-invalid');
  return parts;
}
async function ordinary(
  file: string,
  kind: 'file' | 'directory',
  bytes?: number,
): Promise<BigIntStats> {
  const s = await lstat(file, { bigint: true });
  if (
    s.isSymbolicLink() ||
    (kind === 'file' ? !s.isFile() || s.nlink !== 1n : !s.isDirectory()) ||
    (bytes !== undefined && s.size !== BigInt(bytes)) ||
    !(await isLinkFree(file))
  )
    throw new Error('mineru-runtime-resource-unverified');
  const after = await lstat(file, { bigint: true });
  if (identity(s) !== identity(after)) throw new Error('mineru-runtime-resource-unverified');
  return after;
}
/** Shared closed-tree metadata boundary. No synchronous filesystem loop runs on
 * Main. The returned reader is a snapshot operation, never a cached proof. */
export async function createMineruResourceInventory(
  m: Pick<
    MineruPrivateResourceManifest,
    | 'privateRoot'
    | 'resources'
    | 'pythonRelativePath'
    | 'workerRelativePath'
    | 'licenseRelativePath'
  >,
  signal?: AbortSignal,
  onEntry?: MineruInventoryProgress,
): Promise<(signal?: AbortSignal) => Promise<string>> {
  if (!path.isAbsolute(m.privateRoot)) throw new Error('mineru-runtime-manifest-invalid');
  const tree = new Map<string, Map<string, 'file' | 'directory'>>([['', new Map()]]);
  const siblingNames = new Map<string, Map<string, string>>([['', new Map()]]),
    names = new Map<string, string>();
  for (let i = 0; i < m.resources.length; i++) {
    signal?.throwIfAborted();
    const file = m.resources[i],
      parts = relativeParts(file.relativePath),
      name = parts.join('/'),
      key = name.toLowerCase();
    onEntry?.('manifest-entry', name, i, m.resources.length);
    if (names.has(key)) throw new Error('mineru-duplicate-resource');
    names.set(key, file.relativePath);
    if (
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      !/^([a-f0-9]{64})$/.test(file.sha256)
    )
      throw new Error('mineru-runtime-manifest-invalid');
    let parent = '';
    parts.forEach((part, index) => {
      const children = tree.get(parent)!,
        siblings = siblingNames.get(parent)!,
        folded = part.toLowerCase();
      const existing = siblings.get(folded),
        kind = index === parts.length - 1 ? 'file' : 'directory';
      if (
        (existing !== undefined && existing !== part) ||
        (children.has(part) && children.get(part) !== kind)
      )
        throw new Error('mineru-conflicting-resource');
      siblings.set(folded, part);
      children.set(part, kind);
      if (kind === 'directory') {
        parent = parent ? parent + '/' + part : part;
        if (!tree.has(parent)) {
          tree.set(parent, new Map());
          siblingNames.set(parent, new Map());
        }
      }
    });
    if (i % 256 === 255) await yieldToEventLoop();
  }
  for (const name of [m.pythonRelativePath, m.workerRelativePath, m.licenseRelativePath]) {
    if (names.get(relativeParts(name).join('/').toLowerCase()) !== name)
      throw new Error('mineru-required-resource-unlisted');
  }
  signal?.throwIfAborted();
  return async (observationSignal?: AbortSignal) => {
    const state: string[] = [];
    let completedDirectories = 0,
      completedFiles = 0;
    for (const [name, children] of tree) {
      observationSignal?.throwIfAborted();
      onEntry?.('directory', name, completedDirectories, tree.size);
      const dir = path.join(m.privateRoot, name),
        before = await ordinary(dir, 'directory');
      const actual = await readdir(dir, { withFileTypes: true }),
        actualNames = new Set(actual.map((entry) => entry.name));
      if ([...children.keys()].some((expected) => !actualNames.has(expected)))
        throw Object.assign(new Error('mineru-listed-resource-missing'), { code: 'ENOENT' });
      if (
        actual.length !== children.size ||
        actual.some(
          (entry) =>
            !children.has(entry.name) ||
            entry.isSymbolicLink() ||
            (children.get(entry.name) === 'directory' ? !entry.isDirectory() : !entry.isFile()),
        )
      )
        throw new Error('mineru-resource-inventory-differs');
      if (identity(before) !== identity(await lstat(dir, { bigint: true })))
        throw new Error('mineru-runtime-resource-unverified');
      state.push(name + ':' + identity(before));
      completedDirectories++;
    }
    for (const file of m.resources) {
      observationSignal?.throwIfAborted();
      const full = path.join(m.privateRoot, ...relativeParts(file.relativePath));
      onEntry?.('file', file.relativePath, completedFiles, m.resources.length);
      state.push(file.relativePath + ':' + identity(await ordinary(full, 'file', file.bytes)));
      completedFiles++;
    }
    observationSignal?.throwIfAborted();
    return JSON.stringify(state);
  };
}
async function resourceDigest(file: string, bytes: number, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const pathname = await ordinary(file, 'file', bytes),
    fd = await open(file, 'r');
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || identity(pathname) !== identity(before))
      throw new Error('mineru-runtime-resource-unverified');
    const hash = createHash('sha256'),
      chunk = Buffer.allocUnsafe(1024 * 1024);
    let count = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await fd.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      count += bytesRead;
      if (count > bytes) throw new Error('mineru-runtime-resource-unverified');
      hash.update(chunk.subarray(0, bytesRead));
    }
    const after = await fd.stat({ bigint: true }),
      current = await ordinary(file, 'file', bytes);
    if (
      count !== bytes ||
      identity(before) !== identity(after) ||
      identity(after) !== identity(current)
    )
      throw new Error('mineru-runtime-resource-unverified');
    signal?.throwIfAborted();
    return hash.digest('hex');
  } finally {
    await fd.close();
  }
}
export type MineruRuntimeResourceRegistration = (() => void) & {
  validateResources(signal?: AbortSignal): Promise<void>;
};
/** Verification precedes publication. Cancellation/close joins the real read
 * flight; it cannot publish a late owner over a newer configuration. */
export async function configureDocumentParserRuntime(
  owner: MineruPrivateRuntimeOwner,
  signal?: AbortSignal,
): Promise<MineruRuntimeResourceRegistration> {
  const startedAt = process.hrtime.bigint();
  let phase = 'manifest',
    phaseStartedAt = startedAt,
    observing = true,
    progressRecords = 0;
  let modelRevision: string | undefined,
    calibrationId: string | undefined,
    resourceCount = 0;
  let entryKind: MineruInventoryEntry | undefined,
    relativePath: string | undefined,
    completedBeforeEntry = 0,
    entryTotal = 0;
  const log = (state: 'begin' | 'end' | 'progress' | 'caught' | 'aborted', err?: unknown) => {
    const now = process.hrtime.bigint();
    const record = {
      phase,
      state,
      elapsedMs: Number(now - startedAt) / 1_000_000,
      phaseElapsedMs: Number(now - phaseStartedAt) / 1_000_000,
      modelRevision,
      calibrationId,
      resourceCount,
      entryKind,
      relativePath,
      completedBeforeEntry,
      entryTotal,
      progressRecords,
      aborted: signal?.aborted ?? false,
    };
    if (state === 'caught' || state === 'aborted')
      getLogger().warn({ ...record, err }, 'mineru-resource-preparation');
    else getLogger().info(record, 'mineru-resource-preparation');
  };
  const begin = (next: string) => {
    phase = next;
    phaseStartedAt = process.hrtime.bigint();
    entryKind = undefined;
    relativePath = undefined;
    completedBeforeEntry = 0;
    entryTotal = 0;
    log('begin');
  };
  const onEntry: MineruInventoryProgress = (kind, name, completed, total) => {
    if (!observing) return;
    entryKind = kind;
    relativePath = name;
    completedBeforeEntry = completed;
    entryTotal = total;
    // Twelve records per loop, with a hard cap across all six preparation loops.
    if (progressRecords < 72 && completed % Math.max(1, Math.ceil(total / 12)) === 0) {
      progressRecords++;
      log('progress');
    }
  };
  // The provider's existing quit/seal signal observes the last entered await.
  const aborted = () => {
    if (observing) log('aborted', signal?.reason);
  };
  signal?.addEventListener('abort', aborted, { once: true });
  try {
    const source = owner.manifest,
      sourceBytes = JSON.stringify(source);
    const m: MineruPrivateResourceManifest = {
      ...source,
      calibratedTiers: [...source.calibratedTiers],
      resources: source.resources.map((file) => ({ ...file })),
    };
    modelRevision = m.modelRevision;
    calibrationId = m.calibrationId;
    resourceCount = m.resources.length;
    log('begin');
    if (
      m.version !== 1 ||
      !(MINERU_SUPPORTED_LOCAL_VERSIONS as readonly string[]).includes(m.parserVersion) ||
      m.licenseId !== 'LicenseRef-MinerU-Open-Source-License' ||
      !/^3\.(11|12|13|14)\.\d+$/.test(m.pythonVersion) ||
      !path.isAbsolute(m.privateRoot) ||
      !m.modelRevision ||
      !m.calibrationId ||
      !m.resources.length
    )
      throw new Error('mineru-runtime-manifest-invalid');
    if (!m.resources.some((x) => x.relativePath === m.licenseRelativePath))
      throw new Error('mineru-license-notice-unverified');
    if (!m.resources.some((x) => x.relativePath === m.pythonRelativePath))
      throw new Error('mineru-private-python-unverified');
    if (
      !m.resources.some((x) => x.relativePath === m.workerRelativePath) ||
      !/^mineru-api(?:\.exe)?$/i.test(path.basename(m.workerRelativePath))
    )
      throw new Error('mineru-private-worker-unverified');
    signal?.throwIfAborted();
    owner.assertCurrent();
    const attempt = ++configuration;
    log('end');
    begin('inventory');
    const snapshot = await createMineruResourceInventory(m, signal, onEntry);
    log('end');
    begin('initial-snapshot');
    const initial = await snapshot(signal);
    log('end');
    begin('resource-verification-hash');
    let verifiedFiles = 0;
    for (const file of m.resources) {
      onEntry('file', file.relativePath, verifiedFiles, m.resources.length);
      if (
        (await resourceDigest(
          path.join(m.privateRoot, ...relativeParts(file.relativePath)),
          file.bytes,
          signal,
        )) !== file.sha256
      )
        throw new Error('mineru-runtime-resource-unverified');
      verifiedFiles++;
    }
    log('end');
    begin('final-snapshot');
    if ((await snapshot(signal)) !== initial) throw new Error('mineru-runtime-resource-unverified');
    log('end');
    begin('publish');
    signal?.throwIfAborted();
    owner.assertCurrent();
    if (attempt !== configuration) throw new Error('mineru-runtime-configuration-replaced');
    if (JSON.stringify(owner.manifest) !== sourceBytes)
      throw new Error('mineru-runtime-manifest-changed');
    installed = owner;
    let attached = true;
    log('end');
    const assertRegistered = () => {
      if (!attached || installed !== owner)
        throw new Error('mineru-runtime-registration-not-current');
      owner.assertCurrent();
    };
    return Object.assign(
      () => {
        attached = false;
        if (installed === owner) installed = undefined;
      },
      {
        async validateResources(validationSignal?: AbortSignal) {
          assertRegistered();
          validationSignal?.throwIfAborted();
          if ((await snapshot(validationSignal)) !== initial)
            throw new Error('mineru-runtime-resource-unverified');
          validationSignal?.throwIfAborted();
          assertRegistered();
        },
      },
    );
  } catch (error) {
    log('caught', error);
    throw error;
  } finally {
    observing = false;
    signal?.removeEventListener('abort', aborted);
  }
}
export function documentParserLocalCapability(tier: MineruLocalSettings['tier']): {
  available: boolean;
  reason?: string;
  recommendOnline: boolean;
} {
  if (!installed)
    return { available: false, reason: 'local-runtime-not-installed', recommendOnline: true };
  installed.assertCurrent();
  return installed.manifest.calibratedTiers.includes(tier)
    ? { available: true, recommendOnline: false }
    : { available: false, reason: 'selected-tier-not-calibrated', recommendOnline: true };
}
export function captureDocumentParserRuntime(
  tier: MineruLocalSettings['tier'],
): MineruPrivateRuntimeOwner {
  const capability = documentParserLocalCapability(tier);
  if (!capability.available || !installed)
    throw new Error(capability.reason ?? 'local-runtime-unavailable');
  return installed;
}
