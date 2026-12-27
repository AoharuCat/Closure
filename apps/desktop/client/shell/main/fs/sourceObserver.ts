import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
/**
 * Unified source observation & reconciliation service (SourceLifecycleReadPort / SourceObserverPort).
 * Pure live reads (content+manifest hash, lock-free) + intake persistence via reportSourceObservation
 * & reconcileProjectSources; strict project identity gate; derived basis replay qualification.
 */
import { setImmediate as yieldToCaller } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { scanAndHashDirectoryAsync } from '@closure/native-core';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import {
  creativeFieldKeys,
  type DerivedQualification,
  type GlobalLaneSourceManifest,
  type GlobalOriginalVectorInput,
  type SourceLifecycleReadPort,
  type SourceObservation,
  type SourceObservationChannel,
  type SourceObservationResult,
  type SourceObserverPort,
  type SourceQualification,
  type SourceRecoveryAsset,
  type SourceRecoveryInventory,
  type SourceRef,
  type SourceRefIdentity,
  type SourceValidationResult,
  type WorkSourceManifest,
  type WorkOriginalVectorInput,
  sourceObservationSchema,
  canonicalSourceRefJson,
  sameSourceIdentity,
  sameSourceRevision,
  // barrel 别名：裸 `sourceRefSchema` 在 barrel 是 project.ts 的故事实体 ref；本域 schema 经
  // sourceLifecycleRefSchema 别名导出（shared-contracts index.ts:120）。
  sourceLifecycleRefSchema,
  globalOriginalVectorInputSchema,
  workOriginalVectorInputSchema,
  foldPathForDenyOrKey,
  isMacosSystemJunkName,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import {
  captureGlobalMaterialOwnerReadWitness,
  currentGlobalMaterialOwnerBinding,
  assertGlobalMaterialOwnerBinding,
  materialDerivedContentHash,
} from '../db/globalMaterialOwnerRef';
import {
  getProject,
  getProjectById,
  listProjects,
} from '@closure/storage-engine/db/projectRepository';
import { listAssets } from '@closure/storage-engine/db/assetRepository';
import { getCraftCard } from '@closure/storage-engine/db/craftCardRead';
import { getCraftKbBundledDir, getCraftKbUserDir } from '@closure/storage-engine/db/craftKbPaths';
import { deriveCraftId, parseCraftMd } from '@closure/storage-engine/db/craftMd';
import { deriveSettingId, parseSettingMd } from '@closure/storage-engine/db/settingMd';
import {
  DERIVED_BASIS_REPLAY_DEPTH_CAP,
  REPLAY_BASIS_JSON_MAX_CHARS,
  REPLAY_TOTAL_REF_CAP,
  SOURCE_BASIS_MAX_REFS,
  readChapterSummaryGeneration,
} from '@closure/storage-engine/db/worldStateBasisConstants';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';
import { observeNativeChapterCreativeSource } from '@closure/shell-core/core/creativeFieldBaseline';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readNativeChapterProjectDocumentWithSha } from '@closure/storage-engine/fs/nativeProjectDocument';
import { readWorldSourceProjection } from '../db/worldStateRepository';
import { observeResearchSourceRevision } from '@closure/storage-engine/fs/researchSourceBridge';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { reconcileSdkNwmObservation } from '@closure/storage-engine/graphRag/generationRepository';
import {
  CANON_DIR_NAME,
  CANON_SHARD_NAMES,
  resolveCanonShardPath,
  type CanonShardName,
} from '@closure/storage-engine/sync/projectCanonShards';
import { readCachedRawProjectYamlWithSha } from '../sync';
import { registerProjectDocumentCacheInvalidator } from '@closure/storage-engine/sync/projectDocumentCache';

const CHAPTERS_DIR = 'chapters';
/** 章文件观察字节窗（mirror nativeChapterSourceReceipt SOURCE_FILE_BYTE_LIMIT）。 */
const CHAPTER_FILE_BYTE_LIMIT = 16 * 1024 * 1024;
/** 活探测观察的渠道（冻结枚举里的对账语义；不改枚举）。 */
const LIVE_PROBE_CHANNEL: SourceObservationChannel = 'reopen-reconcile';
// 派生 basis 递归回放深度帽与回放总量帽自 gate-v5 起单源于 worldStateRepository（与
// SOURCE_BASIS_MAX_REFS/REPLAY_BASIS_JSON_MAX_CHARS 同处）——生产侧发布前传递成本走查
// （worldStateMaterialize）必须与消费侧同值同账面，双处字面量会漂移成假一致。

export class SourceObserverError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'SourceObserverError';
  }
}

interface ProjectWorkIdentity {
  readonly namespace: 'project';
  readonly workId: string;
  readonly registryId: string;
}

/**
 * task2 S6：按 projectPath 解析工作身份（registry 配对 + meta.id 存在性，不做 expected 校验）——
 * durable 缺口选择等「只需要身份、不需要 expected 配对」的 caller 用。失败 → ok:false（caller
 * 按不可资格/降级语义处理，不猜测身份）。
 */
export function resolveProjectWorkIdentity(
  projectPath: string,
  passCache?: ObserveSourceLivePassCache,
):
  | { ok: true; identity: ProjectWorkIdentity }
  | { ok: false; errorKind: 'work-unregistered' | 'identity-mismatch' | 'read-failed' } {
  const resolved = resolveProjectSource(projectPath, undefined, passCache);
  return resolved.ok
    ? { ok: true, identity: resolved.identity }
    : { ok: false, errorKind: resolved.errorKind };
}

type ResolveResult =
  | {
      ok: true;
      identity: ProjectWorkIdentity;
      doc: Record<string, unknown>;
      documentSha256: string;
    }
  | {
      ok: false;
      errorKind: 'work-unregistered' | 'identity-mismatch' | 'read-failed';
      message: string;
    };

type ObserverFileIdentity = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs'>;
type ObserverShardStats = Partial<Record<CanonShardName, ObserverFileIdentity>>;
interface VerifiedObserverProjectStat {
  readonly dirStat: BigIntStats;
  readonly fileStat: BigIntStats;
  readonly canonDirStat: BigIntStats | null;
  readonly shardStats: ObserverShardStats;
}
interface ObserverRawYamlCacheEntry {
  readonly verified: VerifiedObserverProjectStat;
  readonly sha256: string;
  readonly doc: Record<string, unknown>;
}

const OBSERVER_RAW_YAML_CACHE_MAX = 16;
const OBSERVER_RACY_WRITE_GUARD_MS = 100;
const observerRawYamlCache = new Map<string, ObserverRawYamlCacheEntry>();
const observerRawYamlCacheKey = (p: string): string => foldPathForDenyOrKey(path.resolve(p));
export const invalidateObserverProjectCache = (projectPath?: string): void => {
  if (!projectPath) {
    observerRawYamlCache.clear();
    return;
  }
  const dir =
    path.basename(projectPath).toLowerCase() === 'project.yaml'
      ? path.dirname(projectPath)
      : projectPath;
  observerRawYamlCache.delete(observerRawYamlCacheKey(dir));
};
registerProjectDocumentCacheInvalidator(invalidateObserverProjectCache);
const sameObserverFileStat = (a: ObserverFileIdentity, b: ObserverFileIdentity): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;
const sameVerifiedObserverStat = (
  a: VerifiedObserverProjectStat,
  b: VerifiedObserverProjectStat,
): boolean =>
  a.dirStat.dev === b.dirStat.dev &&
  a.dirStat.ino === b.dirStat.ino &&
  sameObserverFileStat(a.fileStat, b.fileStat) &&
  a.canonDirStat?.dev === b.canonDirStat?.dev &&
  a.canonDirStat?.ino === b.canonDirStat?.ino &&
  CANON_SHARD_NAMES.every((n) =>
    a.shardStats[n] && b.shardStats[n]
      ? sameObserverFileStat(a.shardStats[n]!, b.shardStats[n]!)
      : a.shardStats[n] === b.shardStats[n],
  );
const isVerifiedObserverStatRacy = (
  v: VerifiedObserverProjectStat,
  nowMs = Date.now(),
): boolean => {
  const isHot = (s: ObserverFileIdentity) =>
    nowMs - Number(s.mtimeNs / 1_000_000n) <= OBSERVER_RACY_WRITE_GUARD_MS;
  return (
    isHot(v.fileStat) ||
    CANON_SHARD_NAMES.some((n) => Boolean(v.shardStats[n] && isHot(v.shardStats[n]!)))
  );
};
function deepFreezeRecord<T>(root: T): T {
  if (root === null || typeof root !== 'object') return root;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== 'object' || Object.isFrozen(cur)) continue;
    Object.freeze(cur);
    for (const child of Array.isArray(cur) ? cur : Object.values(cur as Record<string, unknown>))
      if (child !== null && typeof child === 'object' && !Object.isFrozen(child)) stack.push(child);
  }
  return root;
}

function verifyProjectYamlStatForCache(projectPath: string): VerifiedObserverProjectStat | null {
  const filePath = path.join(projectPath, 'project.yaml');
  try {
    assertWithinProject(projectPath, filePath);
    const dirStat = lstatSync(projectPath, { bigint: true });
    const fileStat = lstatSync(filePath, { bigint: true });
    if (
      dirStat.isSymbolicLink() ||
      !dirStat.isDirectory() ||
      dirStat.ino === 0n ||
      fileStat.isSymbolicLink() ||
      !fileStat.isFile() ||
      fileStat.nlink !== 1n ||
      fileStat.ino === 0n
    ) {
      return null;
    }
    const canonDir = path.join(projectPath, CANON_DIR_NAME);
    let canonDirStat: BigIntStats | null = null;
    const shardStats: ObserverShardStats = {};
    try {
      assertWithinProject(projectPath, canonDir);
      // sync-fs-allow: sync-observer-stat-cache
      const cd = lstatSync(canonDir, { bigint: true });
      if (cd.isSymbolicLink() || !cd.isDirectory() || cd.ino === 0n) return null;
      canonDirStat = cd;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return null;
    }
    if (canonDirStat !== null) {
      for (const shardName of CANON_SHARD_NAMES) {
        const shardPath = resolveCanonShardPath(projectPath, shardName);
        assertWithinProject(projectPath, shardPath);
        try {
          // sync-fs-allow: sync-observer-stat-cache
          const st = lstatSync(shardPath, { bigint: true });
          if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n || st.ino === 0n) return null;
          shardStats[shardName] = st;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return null;
        }
      }
    }
    return { dirStat, fileStat, canonDirStat, shardStats };
  } catch {
    return null;
  }
}

function readObserverCachedProjectYaml(
  projectPath: string,
  verified: VerifiedObserverProjectStat,
): { doc: Record<string, unknown>; sha256: string } | null {
  const key = observerRawYamlCacheKey(projectPath);
  const cached = observerRawYamlCache.get(key);
  if (!cached) return null;
  if (
    cached.verified.dirStat.ino === 0n ||
    cached.verified.fileStat.ino === 0n ||
    !sameVerifiedObserverStat(verified, cached.verified) ||
    isVerifiedObserverStatRacy(verified)
  ) {
    observerRawYamlCache.delete(key);
    return null;
  }
  observerRawYamlCache.delete(key);
  observerRawYamlCache.set(key, cached);
  return { doc: cached.doc, sha256: cached.sha256 };
}

function writeObserverCachedProjectYaml(
  projectPath: string,
  doc: Record<string, unknown>,
  sha256: string,
  pre: VerifiedObserverProjectStat | null,
  fp: { dev: string; ino: string; size: string; mtimeNs: string; ctimeNs: string } | null,
): void {
  if (!fp || !pre) return;
  try {
    const fpId: ObserverFileIdentity = {
      dev: BigInt(fp.dev),
      ino: BigInt(fp.ino),
      size: BigInt(fp.size),
      mtimeNs: BigInt(fp.mtimeNs),
      ctimeNs: BigInt(fp.ctimeNs),
    };
    if (fpId.ino === 0n) return;
    const post = verifyProjectYamlStatForCache(projectPath);
    if (!post || !sameVerifiedObserverStat(post, pre) || isVerifiedObserverStatRacy(post)) return;
    const { fileStat, shardStats } = post;
    let compositeSize = fileStat.size;
    let hasShards = false;
    for (const n of CANON_SHARD_NAMES) {
      const shard = shardStats[n];
      if (!shard) continue;
      hasShards = true;
      compositeSize += shard.size;
    }
    const statMatches = !hasShards
      ? sameObserverFileStat(fileStat, fpId)
      : fileStat.dev === fpId.dev && fileStat.ino === fpId.ino && compositeSize === fpId.size;
    if (!statMatches) return;
    const key = observerRawYamlCacheKey(projectPath);
    observerRawYamlCache.delete(key);
    const oldest =
      observerRawYamlCache.size >= OBSERVER_RAW_YAML_CACHE_MAX
        ? observerRawYamlCache.keys().next().value
        : undefined;
    if (oldest !== undefined) observerRawYamlCache.delete(oldest);
    observerRawYamlCache.set(key, {
      verified: post,
      sha256,
      doc: deepFreezeRecord(structuredClone(doc)),
    });
  } catch {
    // Best-effort cache population; never affect correctness.
  }
}

export interface ObserveSourceLivePassCache {
  readonly resolvedProject: Map<string, ResolveResult>;
  readonly dirStats: Map<string, BigIntStats | null>;
  readonly chaptersDirContained: Map<string, boolean>;
}

export const createObserveSourceLivePassCache = (): ObserveSourceLivePassCache => ({
  resolvedProject: new Map(),
  dirStats: new Map(),
  chaptersDirContained: new Map(),
});

export function readObserverProjectAssetCards(
  projectPath: string,
  passCache?: ObserveSourceLivePassCache,
): unknown {
  let resolved = passCache?.resolvedProject.get(projectPath);
  if (resolved === undefined) {
    resolved = resolveProjectSource(projectPath);
    passCache?.resolvedProject.set(projectPath, resolved);
  }
  return resolved.ok ? resolved.doc.asset_cards : undefined;
}

function getCachedDirStat(
  dirPath: string,
  passCache?: ObserveSourceLivePassCache,
): BigIntStats | null {
  if (passCache?.dirStats.has(dirPath)) return passCache.dirStats.get(dirPath)!;
  let stat: BigIntStats | null = null;
  try {
    const st = lstatSync(dirPath, { bigint: true });
    if (!st.isSymbolicLink() && st.isDirectory()) stat = st;
  } catch {
    stat = null;
  }
  passCache?.dirStats.set(dirPath, stat);
  return stat;
}

/** 按 projectPath 解析 registration + project.yaml，验证与 caller 身份的配对（F1 身份闸）。 */
function resolveProjectSource(
  projectPath: string,
  expected?: SourceRefIdentity['work'],
  passCache?: ObserveSourceLivePassCache,
): ResolveResult {
  let base: ResolveResult | undefined;
  if (passCache) {
    base = passCache.resolvedProject.get(projectPath);
    if (base === undefined) {
      base = resolveProjectSource(projectPath);
      passCache.resolvedProject.set(projectPath, base);
    }
    if (!base.ok) return base;
    if (expected !== undefined) {
      if (expected.namespace !== 'project') {
        return {
          ok: false,
          errorKind: 'identity-mismatch',
          message: 'project source observed under non-project identity',
        };
      }
      if (expected.registryId !== base.identity.registryId) {
        return {
          ok: false,
          errorKind: 'identity-mismatch',
          message: `registryId mismatch: expected ${expected.registryId}, registered ${base.identity.registryId}`,
        };
      }
      if (expected.workId !== base.identity.workId) {
        return {
          ok: false,
          errorKind: 'identity-mismatch',
          message: `workId mismatch: expected ${expected.workId}, disk ${base.identity.workId}`,
        };
      }
    }
    return base;
  }
  const registration = getProject(path.resolve(projectPath));
  if (registration === undefined) {
    return {
      ok: false,
      errorKind: 'work-unregistered',
      message: `project not registered: ${projectPath}`,
    };
  }
  let doc: Record<string, unknown>;
  let documentSha256: string;
  // Require strict non-symlink/single-link project.yaml verification before consulting ANY cache.
  const verifiedStat = verifyProjectYamlStatForCache(projectPath);
  const cachedRaw = verifiedStat
    ? (readCachedRawProjectYamlWithSha(projectPath) ??
      readObserverCachedProjectYaml(projectPath, verifiedStat))
    : null;
  if (cachedRaw) {
    doc = cachedRaw.doc as Record<string, unknown>;
    documentSha256 = cachedRaw.sha256;
  } else {
    try {
      const read = readNativeChapterProjectDocumentWithSha(projectPath);
      doc = read.doc;
      documentSha256 = read.sha256;
      writeObserverCachedProjectYaml(
        projectPath,
        doc,
        documentSha256,
        verifiedStat,
        read.source.fingerprint,
      );
    } catch {
      return {
        ok: false,
        errorKind: 'read-failed',
        message: `project.yaml unreadable: ${projectPath}`,
      };
    }
  }
  const meta = doc.meta as { id?: unknown } | undefined;
  const workId = typeof meta?.id === 'string' && meta.id.length > 0 ? meta.id : '';
  if (workId === '') {
    return {
      ok: false,
      errorKind: 'identity-mismatch',
      message: 'project.yaml meta.id absent (unverifiable work identity)',
    };
  }
  if (expected !== undefined) {
    if (expected.namespace !== 'project') {
      return {
        ok: false,
        errorKind: 'identity-mismatch',
        message: 'project source observed under non-project identity',
      };
    }
    if (expected.registryId !== registration.projectId) {
      return {
        ok: false,
        errorKind: 'identity-mismatch',
        message: `registryId mismatch: expected ${expected.registryId}, registered ${registration.projectId}`,
      };
    }
    if (expected.workId !== workId) {
      return {
        ok: false,
        errorKind: 'identity-mismatch',
        message: `workId mismatch: expected ${expected.workId}, disk ${workId}`,
      };
    }
  }
  return {
    ok: true,
    identity: { namespace: 'project', workId, registryId: registration.projectId },
    doc,
    documentSha256,
  };
}

interface ChapterBytesStatCacheEntry {
  readonly projDev: bigint;
  readonly projIno: bigint;
  readonly dirDev: bigint;
  readonly dirIno: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly sha256: string;
}
const chapterBytesStatCache = new Map<string, ChapterBytesStatCacheEntry>();
const CHAPTER_BYTES_STAT_CACHE_MAX = 512;

function checkChaptersDirContained(
  projectPath: string,
  chaptersDir: string,
  passCache?: ObserveSourceLivePassCache,
): boolean {
  if (passCache && passCache.chaptersDirContained.has(chaptersDir)) {
    return passCache.chaptersDirContained.get(chaptersDir)!;
  }
  let ok = false;
  try {
    assertWithinProject(projectPath, chaptersDir);
    ok = true;
  } catch {
    ok = false;
  }
  passCache?.chaptersDirContained.set(chaptersDir, ok);
  return ok;
}

/** 有界原始字节读（16MB 窗；ENOENT → missing；其它 IO 错 → failed）。 */
function readChapterBytes(
  projectPath: string,
  chapterId: string,
  signal?: AbortSignal,
  passCache?: ObserveSourceLivePassCache,
): { kind: 'ok'; sha256: string } | { kind: 'missing' } | { kind: 'failed'; message: string } {
  signal?.throwIfAborted();
  const chaptersDir = path.join(projectPath, CHAPTERS_DIR);
  const target = path.join(chaptersDir, `${chapterId}.md`);
  const safeSimpleChapterId =
    chapterId.length > 0 &&
    chapterId !== '.' &&
    chapterId !== '..' &&
    !chapterId.includes('/') &&
    !chapterId.includes('\\') &&
    !chapterId.includes('..') &&
    !chapterId.includes('\0') &&
    !(process.platform === 'win32' && chapterId.includes(':'));
  const resolvedProj = path.resolve(projectPath);
  const resolvedTarget = path.resolve(target);
  const cacheKey = `${foldPathForDenyOrKey(resolvedProj)}\0${foldPathForDenyOrKey(resolvedTarget)}`;
  let projStatBefore: BigIntStats | undefined;
  let dirStatBefore: BigIntStats | undefined;
  let statBefore: BigIntStats | undefined;
  // Consult `chapterBytesStatCache` only during explicit batch retrieval passes (`passCache !== undefined`).
  // Direct single-source live probes (`observeSourceLive`/`qualifySource`/`sourceUpdateCatalog`) always
  // perform a real FD open + readSync so unreadable (`EACCES`) states and mid-read AbortSignal cancellation
  // are never masked by an `lstatSync` cache hit.
  if (safeSimpleChapterId && passCache !== undefined) {
    const hit = chapterBytesStatCache.get(cacheKey);
    if (hit !== undefined) {
      if (hit.projIno === 0n || hit.dirIno === 0n || hit.ino === 0n) {
        chapterBytesStatCache.delete(cacheKey);
      } else if (checkChaptersDirContained(projectPath, chaptersDir, passCache)) {
        try {
          const ps = getCachedDirStat(projectPath, passCache);
          const ds = getCachedDirStat(chaptersDir, passCache);
          const st = lstatSync(target, { bigint: true });
          if (
            ps !== null &&
            ds !== null &&
            ps.ino !== 0n &&
            ds.ino !== 0n &&
            !st.isSymbolicLink() &&
            st.isFile() &&
            st.nlink === 1n &&
            st.ino !== 0n &&
            hit.projDev === ps.dev &&
            hit.projIno === ps.ino &&
            hit.dirDev === ds.dev &&
            hit.dirIno === ds.ino &&
            sameObserverFileStat(st, hit) &&
            Date.now() - Number(st.mtimeNs / 1_000_000n) > OBSERVER_RACY_WRITE_GUARD_MS
          ) {
            chapterBytesStatCache.delete(cacheKey);
            chapterBytesStatCache.set(cacheKey, hit);
            return { kind: 'ok', sha256: hit.sha256 };
          }
          chapterBytesStatCache.delete(cacheKey);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            chapterBytesStatCache.delete(cacheKey);
          }
        }
      }
    }
  }
  // Full per-file containment check runs on every cache miss or non-simple/unverified path.
  try {
    assertWithinProject(projectPath, target);
  } catch (error) {
    return { kind: 'failed', message: `chapter path rejected: ${String(error)}` };
  }
  if (safeSimpleChapterId) {
    try {
      const ps = lstatSync(projectPath, { bigint: true });
      const ds = lstatSync(chaptersDir, { bigint: true });
      const st = lstatSync(target, { bigint: true });
      if (
        !ps.isSymbolicLink() &&
        ps.isDirectory() &&
        ps.ino !== 0n &&
        !ds.isSymbolicLink() &&
        ds.isDirectory() &&
        ds.ino !== 0n &&
        !st.isSymbolicLink() &&
        st.isFile() &&
        st.nlink === 1n &&
        st.ino !== 0n
      ) {
        projStatBefore = ps;
        dirStatBefore = ds;
        statBefore = st;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        chapterBytesStatCache.delete(cacheKey);
        return { kind: 'missing' };
      }
    }
  }
  let fd: number;
  try {
    fd = openSync(target, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      chapterBytesStatCache.delete(cacheKey);
      return { kind: 'missing' };
    }
    return { kind: 'failed', message: `chapter unreadable (${code ?? 'unknown'}): ${target}` };
  }
  try {
    const fdBefore = fstatSync(fd, { bigint: true });
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= CHAPTER_FILE_BYTE_LIMIT) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, CHAPTER_FILE_BYTE_LIMIT + 1 - total));
      signal?.throwIfAborted();
      const count = readSync(fd, buffer, 0, buffer.length, null);
      signal?.throwIfAborted();
      if (count === 0) break;
      chunks.push(buffer.subarray(0, count));
      total += count;
    }
    if (total > CHAPTER_FILE_BYTE_LIMIT) {
      return { kind: 'failed', message: `chapter byte window exhausted (>16MB): ${target}` };
    }
    const fdAfter = fstatSync(fd, { bigint: true });
    const sha256 = createHash('sha256').update(Buffer.concat(chunks, total)).digest('hex');
    if (
      projStatBefore !== undefined &&
      dirStatBefore !== undefined &&
      statBefore !== undefined &&
      fdBefore.isFile() &&
      fdAfter.isFile() &&
      fdAfter.ino !== 0n &&
      BigInt(total) === fdAfter.size &&
      sameObserverFileStat(fdBefore, fdAfter) &&
      sameObserverFileStat(statBefore, fdAfter) &&
      Date.now() - Number(fdAfter.mtimeNs / 1_000_000n) > OBSERVER_RACY_WRITE_GUARD_MS
    ) {
      try {
        const psAfter = lstatSync(projectPath, { bigint: true });
        const dsAfter = lstatSync(chaptersDir, { bigint: true });
        const stAfter = lstatSync(target, { bigint: true });
        if (
          !psAfter.isSymbolicLink() &&
          psAfter.isDirectory() &&
          psAfter.dev === projStatBefore.dev &&
          psAfter.ino === projStatBefore.ino &&
          !dsAfter.isSymbolicLink() &&
          dsAfter.isDirectory() &&
          dsAfter.dev === dirStatBefore.dev &&
          dsAfter.ino === dirStatBefore.ino &&
          !stAfter.isSymbolicLink() &&
          stAfter.isFile() &&
          stAfter.nlink === 1n &&
          sameObserverFileStat(stAfter, fdAfter)
        ) {
          chapterBytesStatCache.delete(cacheKey);
          if (chapterBytesStatCache.size >= CHAPTER_BYTES_STAT_CACHE_MAX) {
            const oldest = chapterBytesStatCache.keys().next().value;
            if (oldest !== undefined) chapterBytesStatCache.delete(oldest);
          }
          chapterBytesStatCache.set(cacheKey, {
            projDev: psAfter.dev,
            projIno: psAfter.ino,
            dirDev: dsAfter.dev,
            dirIno: dsAfter.ino,
            dev: fdAfter.dev,
            ino: fdAfter.ino,
            size: fdAfter.size,
            mtimeNs: fdAfter.mtimeNs,
            ctimeNs: fdAfter.ctimeNs,
            sha256,
          });
        }
      } catch {
        // Best-effort post-read cache population; never affect read result.
      }
    }
    return { kind: 'ok', sha256 };
  } catch (error) {
    signal?.throwIfAborted();
    return { kind: 'failed', message: `chapter read failed: ${String(error)}` };
  } finally {
    closeSync(fd);
  }
}

function liveObservation(
  ref: SourceRef,
  observedAtMs: number,
  fastValidated = false,
): SourceObservation {
  if (
    fastValidated &&
    ref.sourceId.length > 0 &&
    typeof ref.revision === 'string' &&
    ref.revision.length > 0 &&
    Number.isInteger(observedAtMs) &&
    observedAtMs >= 0
  ) {
    return {
      ref,
      channel: LIVE_PROBE_CHANNEL,
      present: true,
      observedAtMs,
    };
  }
  return sourceObservationSchema.parse({
    ref,
    channel: LIVE_PROBE_CHANNEL,
    present: true,
    observedAtMs,
  });
}

function observationFailure(
  errorKind: 'work-unregistered' | 'identity-mismatch' | 'read-failed',
  message: string,
): SourceObservationResult {
  return { ok: false, errorKind, message };
}

/** craft 卡修订 = closure_craft_entry.content_hash（索引器维护的内容指纹，material 同款）。 */
function craftRevisionOf(row: {
  content_hash: string | null;
}): { ok: true; revision: string } | { ok: false; message: string } {
  if (row.content_hash === null || row.content_hash.length === 0) {
    return { ok: false, message: 'craft entry row lacks content_hash (index not qualified)' };
  }
  return { ok: true, revision: row.content_hash };
}

/**
 * 活读单一来源的当前事实（纯读，不落库）。project 车道先过身份闸；域分发按冻结的
 * 域↔时钟族配对表构造 revision。
 */
export function observeSourceLive(
  projectPath: string,
  identity: SourceRefIdentity,
  signal?: AbortSignal,
  passCache?: ObserveSourceLivePassCache,
): SourceObservationResult {
  signal?.throwIfAborted();
  const now = Date.now();
  if (identity.work.namespace === 'global') {
    if (identity.domain !== 'material' && identity.domain !== 'craft') {
      return observationFailure(
        'identity-mismatch',
        `global namespace only allows material/craft domains (got ${identity.domain})`,
      );
    }
    if (identity.domain === 'material') {
      const row = getDb()
        .prepare(
          'SELECT scope, project_id, source_path, content_hash FROM closure_material WHERE material_id = ?',
        )
        .get(identity.sourceId) as
        | { scope: string; project_id: string | null; source_path: string; content_hash: string }
        | undefined;
      if (row === undefined)
        return {
          ok: false,
          errorKind: 'source-not-found',
          message: `global material not registered: ${identity.sourceId}`,
        };
      if (row.scope !== 'global')
        return observationFailure(
          'identity-mismatch',
          `material ${identity.sourceId} is not in the global lane`,
        );
      const derivedHash = materialDerivedContentHash('global', row.source_path, null);
      let ownerBinding: ReturnType<typeof currentGlobalMaterialOwnerBinding>;
      try {
        ownerBinding = currentGlobalMaterialOwnerBinding();
      } catch (error) {
        return observationFailure(
          'read-failed',
          error instanceof Error ? error.message : String(error),
        );
      }
      return {
        ok: true,
        observation: liveObservation(
          {
            work: identity.work,
            domain: 'material',
            sourceId: identity.sourceId,
            clock: 'material-content-hash',
            revision: row.content_hash,
            ...(ownerBinding === undefined ? {} : { globalMaterialOwner: ownerBinding }),
            ...(derivedHash !== undefined ? { contentHash: derivedHash } : {}),
            locator: { kind: 'material', key: identity.sourceId },
          },
          now,
        ),
      };
    }
    const card = getDb()
      .prepare('SELECT content_hash FROM closure_craft_entry WHERE craft_id = ?')
      .get(identity.sourceId) as { content_hash: string | null } | undefined;
    if (card === undefined)
      return {
        ok: false,
        errorKind: 'source-not-found',
        message: `craft card not found: ${identity.sourceId}`,
      };
    const revision = craftRevisionOf(card);
    if (!revision.ok)
      return observationFailure(
        'read-failed',
        `${revision.message} (craft_id=${identity.sourceId})`,
      );
    return {
      ok: true,
      observation: liveObservation(
        {
          work: identity.work,
          domain: 'craft',
          sourceId: identity.sourceId,
          clock: 'craft-content-hash',
          revision: revision.revision,
          locator: { kind: 'craft', key: identity.sourceId },
        },
        now,
      ),
    };
  }

  if (identity.domain === 'craft') {
    return observationFailure(
      'identity-mismatch',
      'craft domain has no project lane (global craft lane only)',
    );
  }
  const resolved = resolveProjectSource(projectPath, identity.work, passCache);
  if (!resolved.ok) return observationFailure(resolved.errorKind, resolved.message);
  const { identity: work, doc, documentSha256 } = resolved;
  const fastObs = passCache !== undefined;

  switch (identity.domain) {
    case 'chapter-file': {
      const read = readChapterBytes(projectPath, identity.sourceId, signal, passCache);
      if (read.kind === 'missing')
        return {
          ok: false,
          errorKind: 'source-not-found',
          message: `chapter file missing: ${CHAPTERS_DIR}/${identity.sourceId}.md`,
        };
      if (read.kind === 'failed') return observationFailure('read-failed', read.message);
      return {
        ok: true,
        observation: liveObservation(
          {
            work,
            domain: 'chapter-file',
            sourceId: identity.sourceId,
            clock: 'chapter-file-sha',
            revision: read.sha256,
            locator: { kind: 'chapter-file', key: `${CHAPTERS_DIR}/${identity.sourceId}.md` },
          },
          now,
          fastObs,
        ),
      };
    }
    case 'project-document': {
      if (identity.sourceId !== 'project.yaml') {
        return observationFailure(
          'identity-mismatch',
          `project-document sourceId must be 'project.yaml' (got ${identity.sourceId})`,
        );
      }
      const meta = doc.meta as { version?: unknown } | undefined;
      const version =
        typeof meta?.version === 'number' && Number.isFinite(meta.version) && meta.version >= 0
          ? meta.version
          : 0;
      // 内容证明（root finding 2026-10-21）：meta.version 是人写计数器，外改可保其不动——
      // 版本时钟语义原样保留（counter 原义不变），另发域内容指纹（project.yaml 原始字节
      // SHA-256）作独立 contentHash proof。sameSourceRevision 侧强制：同 version 不同内容
      // → 非 current；历史 version-only 引用不再能伪装内容未变。
      // 指纹取自 resolveProjectSource 的单读变体（doc 与指纹同源同刻，无二次读 TOCTOU 窗口）。
      return {
        ok: true,
        observation: liveObservation(
          {
            work,
            domain: 'project-document',
            sourceId: 'project.yaml',
            clock: 'project-document-version',
            revision: String(version),
            contentHash: documentSha256,
            locator: { kind: 'project-document', key: 'project.yaml' },
          },
          now,
          fastObs,
        ),
      };
    }
    case 'creative-field': {
      let observed: { fieldVersion: number; valueSha256: string };
      try {
        observed = observeNativeChapterCreativeSource(doc, identity.sourceId);
      } catch {
        return observationFailure(
          'identity-mismatch',
          `unsupported creative field: ${identity.sourceId}`,
        );
      }
      return {
        ok: true,
        observation: liveObservation(
          {
            work,
            domain: 'creative-field',
            sourceId: identity.sourceId,
            clock: 'creative-field-version',
            revision: `${observed.fieldVersion}:${observed.valueSha256}`,
            locator: { kind: 'creative-field', key: identity.sourceId },
          },
          now,
        ),
      };
    }
    case 'world-projection': {
      if (identity.sourceId !== work.registryId) {
        return observationFailure(
          'identity-mismatch',
          `world-projection sourceId must equal registryId (got ${identity.sourceId})`,
        );
      }
      try {
        const valueSha256 = canonicalJsonHash(
          JSON.parse(JSON.stringify(readWorldSourceProjection(work.registryId))),
        );
        return {
          ok: true,
          observation: liveObservation(
            {
              work,
              domain: 'world-projection',
              sourceId: work.registryId,
              clock: 'world-projection-sha',
              revision: valueSha256,
              locator: { kind: 'world-projection', key: work.registryId },
            },
            now,
          ),
        };
      } catch (error) {
        return observationFailure('read-failed', `world projection unreadable: ${String(error)}`);
      }
    }
    case 'material': {
      const row = getDb()
        .prepare(
          'SELECT scope, project_id, source_path, content_hash FROM closure_material WHERE material_id = ?',
        )
        .get(identity.sourceId) as
        | { scope: string; project_id: string | null; source_path: string; content_hash: string }
        | undefined;
      if (row === undefined)
        return {
          ok: false,
          errorKind: 'source-not-found',
          message: `material not registered: ${identity.sourceId}`,
        };
      if (row.scope !== 'project' || row.project_id !== work.registryId) {
        return observationFailure(
          'identity-mismatch',
          `material ${identity.sourceId} not in this project's lane (scope=${row.scope}, project_id=${row.project_id ?? 'null'})`,
        );
      }
      const derivedHash = materialDerivedContentHash('project', row.source_path, row.project_id);
      return {
        ok: true,
        observation: liveObservation(
          {
            work,
            domain: 'material',
            sourceId: identity.sourceId,
            clock: 'material-content-hash',
            revision: row.content_hash,
            ...(derivedHash !== undefined ? { contentHash: derivedHash } : {}),
            locator: { kind: 'material', key: identity.sourceId },
          },
          now,
        ),
      };
    }
    case 'research-source': {
      // task2 S5（2026-10-21）：真实适配器接线——research 版本账（closure_research_domain_
      // version_refs）detached 只读活读，activity 域内最新 r<counter>-<sha8>。sourceId 编码
      // `${activityId}/${sourceKey}`（修订按 activity 分区，per-run counter 跨 activity 不可比）。
      // CR-32 防线：bridge 已 typed 化全部失败路径，此处再兜一层 try/catch——observeSourceLive
      // 的冻结契约是「typed observation, never throws」，适配器自身的意外异常（如 close 竞态）
      // 也不得击穿。
      let observed: ReturnType<typeof observeResearchSourceRevision>;
      try {
        observed = observeResearchSourceRevision(projectPath, identity.sourceId);
      } catch (error) {
        return {
          ok: false,
          errorKind: 'read-failed',
          message: `research-source observation adapter threw unexpectedly: ${String(error)}`,
        };
      }
      if (!observed.ok)
        return { ok: false, errorKind: observed.errorKind, message: observed.message };
      return {
        ok: true,
        observation: liveObservation(
          {
            work,
            domain: 'research-source',
            sourceId: identity.sourceId,
            clock: 'research-source-rsha',
            revision: observed.revision,
          },
          now,
        ),
      };
    }
    case 'world-generation': {
      const row = getDb()
        .prepare(
          "SELECT generation FROM closure_world_generation WHERE project_id = ? AND episode_id = ? AND status = 'published' ORDER BY generation DESC LIMIT 1",
        )
        .get(work.registryId, identity.sourceId) as { generation: number } | undefined;
      if (row === undefined) {
        const attempts = getDb()
          .prepare(
            'SELECT COUNT(*) AS n FROM closure_world_generation WHERE project_id = ? AND episode_id = ?',
          )
          .get(work.registryId, identity.sourceId) as { n: number } | undefined;
        return {
          ok: false,
          errorKind: 'source-not-found',
          message:
            attempts !== undefined && attempts.n > 0
              ? `no published world generation for episode (${attempts.n} unpublished attempt row(s) kept as history): ${identity.sourceId}`
              : `no world generation recorded for episode: ${identity.sourceId}`,
        };
      }
      return {
        ok: true,
        observation: liveObservation(
          {
            work,
            domain: 'world-generation',
            sourceId: identity.sourceId,
            clock: 'source-generation',
            revision: `${row.generation}:published`,
            locator: { kind: 'world-generation', key: `${identity.sourceId}#${row.generation}` },
          },
          now,
          fastObs,
        ),
      };
    }
    case 'chapter-summary': {
      const row = readChapterSummaryGeneration(work.registryId, identity.sourceId);
      if (row === undefined) {
        return {
          ok: false,
          errorKind: 'source-not-found',
          message: `no chapter summary materialized for episode: ${identity.sourceId}`,
        };
      }
      if (row.generation === null || row.basisJson === null) {
        return {
          ok: true,
          observation: liveObservation(
            {
              work,
              domain: 'chapter-summary',
              sourceId: identity.sourceId,
              clock: 'source-generation',
              revision: 'legacy:unproved',
            },
            now,
            fastObs,
          ),
        };
      }
      // contentHash = 代 + summary + basis 全指纹（ABA 防线：同代不同内容可判非 current——
      // mirror project-document 内容证明哲学）。公式单源（task2 S5 review CR-36）：本 case 与
      // qualifyDerived productRef 构造共用 chapterSummaryContentHashFingerprint——两处各写
      // 会漂移，漂移 = 假 current/假 stale。
      const contentHash = chapterSummaryContentHashFingerprint(
        row.generation,
        row.summaryJson,
        row.basisJson,
      );
      return {
        ok: true,
        observation: liveObservation(
          {
            work,
            domain: 'chapter-summary',
            sourceId: identity.sourceId,
            clock: 'source-generation',
            revision: `${row.generation}:materialized`,
            contentHash,
          },
          now,
          fastObs,
        ),
      };
    }
    default:
      return observationFailure(
        'identity-mismatch',
        `unsupported source domain: ${String(identity.domain)}`,
      );
  }
}

/**
 * task2 S5（2026-10-21 review CR-36）：chapter-summary contentHash 单源公式（代 + summary + basis
 * 全指纹）。observeSourceLive 活读与 qualifyDerived productRef 构造共用——两处各写公式会漂移
 * （漂移 = 系统性假 stale 或更糟的假等值），无类型/测试耦合时静默分叉。
 */
function chapterSummaryContentHashFingerprint(
  generation: number,
  summaryJson: string,
  basisJson: string,
): string {
  return createHash('sha256').update(`${generation}\n${summaryJson}\n${basisJson}`).digest('hex');
}

// ── intake（持久化）──

interface ObservationRow {
  readonly observation_id: string;
  readonly namespace: 'project' | 'global';
  readonly work_id: string | null;
  readonly registry_id: string | null;
  readonly domain: string;
  readonly source_id: string;
  readonly channel: string;
  readonly present: 0 | 1;
  readonly clock_family: string;
  readonly revision: string;
  readonly content_hash: string | null;
  readonly locator_kind: string | null;
  readonly locator_key: string | null;
  readonly note: string | null;
  readonly observed_at_ms: number;
}

function rowToObservation(row: ObservationRow): SourceObservation {
  return sourceObservationSchema.parse({
    ref: {
      work:
        row.namespace === 'project'
          ? { namespace: 'project', workId: row.work_id ?? '', registryId: row.registry_id ?? '' }
          : { namespace: 'global' },
      domain: row.domain,
      sourceId: row.source_id,
      clock: row.clock_family,
      revision: row.revision,
      ...(row.content_hash !== null ? { contentHash: row.content_hash } : {}),
      ...(row.locator_kind !== null && row.locator_key !== null
        ? { locator: { kind: row.locator_kind, key: row.locator_key } }
        : {}),
    },
    channel: row.channel,
    present: row.present === 1,
    observedAtMs: row.observed_at_ms,
    ...(row.note !== null ? { note: row.note } : {}),
  });
}

/**
 * 持久化一条来源观察（显式渠道 intake）。schema 层防御（delete 渠道 present:false、revision
 * 成对等形状约束由 sourceObservationSchema 强制）；project 车道再验 registration 配对——
 * 未注册/错配项目不落观察（防按路径猜归属的假事实入库）。
 */
export function reportSourceObservation(observation: SourceObservation): void {
  const parsed = sourceObservationSchema.parse(observation);
  const work = parsed.ref.work;
  if (work.namespace === 'project') {
    const registration = getProjectById(work.registryId);
    if (registration === undefined) {
      throw new SourceObserverError('source-observation/work-unregistered');
    }
    const resolved = resolveProjectSource(registration.path ?? '', work);
    if (!resolved.ok) {
      throw new SourceObserverError(`source-observation/identity-mismatch: ${resolved.message}`);
    }
  }
  const recordedAt = Date.now();
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO closure_source_observation
         (observation_id, namespace, work_id, registry_id, domain, source_id, channel, present,
          clock_family, revision, content_hash, locator_kind, locator_key, note, observed_at_ms, recorded_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      `obs-${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      work.namespace,
      work.namespace === 'project' ? work.workId : null,
      work.namespace === 'project' ? work.registryId : null,
      parsed.ref.domain,
      parsed.ref.sourceId,
      parsed.channel,
      parsed.present ? 1 : 0,
      parsed.ref.clock!,
      parsed.ref.revision!,
      parsed.ref.contentHash ?? null,
      parsed.ref.locator?.kind ?? null,
      parsed.ref.locator?.key ?? null,
      parsed.note ?? null,
      parsed.observedAtMs,
      recordedAt,
    );
    reconcileSdkNwmObservation(db, parsed, recordedAt);
  })();
}

/** 同身份最新一条持久观察（删除观察也算「最新」——缺席是显式事实）。project 车道含 work_id 配对（CR-10-17-source-lifecycle-integrity-9）：重建 project.yaml（新 meta.id、同 registryId）是新工作身份，不得继承前世观察史。 */
export function latestSourceObservation(
  identity: SourceRefIdentity,
): SourceObservation | undefined {
  const registryKey = identity.work.namespace === 'project' ? identity.work.registryId : '';
  const workKey = identity.work.namespace === 'project' ? identity.work.workId : '';
  const row = getDb()
    .prepare(
      `SELECT * FROM closure_source_observation
        WHERE namespace = ? AND COALESCE(registry_id, '') = ? AND domain = ? AND source_id = ?
          AND COALESCE(work_id, '') = ?
        ORDER BY observed_at_ms DESC, rowid DESC LIMIT 1`,
    )
    .get(identity.work.namespace, registryKey, identity.domain, identity.sourceId, workKey) as
    | ObservationRow
    | undefined;
  return row === undefined ? undefined : rowToObservation(row);
}

// ── 资格（纯比较 + 活读）──

function unavailableFromError(
  kind: 'work-unregistered' | 'identity-mismatch' | 'read-failed' | 'source-not-found',
  message: string,
  expected: SourceRef,
  checkedAtMs: number,
): SourceQualification {
  if (kind === 'source-not-found') {
    return {
      status: 'unavailable',
      reason: 'source-deleted',
      detail: message,
      expected,
      checkedAtMs,
    };
  }
  return {
    status: 'unavailable',
    reason: 'observation-failed',
    detail: `${kind}: ${message}`,
    expected,
    checkedAtMs,
  };
}

export interface QualifiedSourceDriftEntry {
  readonly expected: SourceRef;
  readonly observed?: SourceRef;
  readonly detail?: string;
}
export type QualifiedSourceReadCheckResult =
  | {
      readonly stale: false;
      readonly reason?: undefined;
      readonly rebindHint?: undefined;
      readonly staleSources: readonly QualifiedSourceDriftEntry[];
    }
  | {
      readonly stale: true;
      readonly reason: 'source-changed';
      readonly rebindHint: string;
      readonly staleSources: readonly QualifiedSourceDriftEntry[];
    };
const SOURCE_CHANGED_REBIND_HINT =
  'read-context-unavailable:source-changed — project source changed after qualification; call ask_author(readContextChoices) to rebind reading scope before retrying read tools.';
type QualifiedSourceWitnessResult =
  { readonly stale: false } | { readonly stale: true; readonly entry: QualifiedSourceDriftEntry };
/** Typed error carrying structured `source-changed` rebind guidance while preserving message compatibility. */
export class SourceChangedError extends Error {
  readonly stale = true as const;
  readonly reason = 'source-changed' as const;
  constructor(
    readonly rebindHint: string,
    readonly staleSources: readonly QualifiedSourceDriftEntry[],
  ) {
    super('recall-qualified-source-changed');
    this.name = 'SourceChangedError';
  }
}
// Main-only continuity of actual successful qualification; serialized/caller-made records cannot substitute a current owner.
const qualifiedSourceReads = new WeakMap<SourceQualification, () => QualifiedSourceWitnessResult>();
export function checkQualifiedSourceReadsCurrent(
  reads: readonly SourceQualification[],
): QualifiedSourceReadCheckResult {
  if (!Array.isArray(reads) || reads.length > REPLAY_TOTAL_REF_CAP)
    throw new Error('recall-source-qualifications-required');
  const staleSources: QualifiedSourceDriftEntry[] = [];
  for (const read of reads) {
    const checkCurrent = qualifiedSourceReads.get(read);
    if (read.status !== 'current' || checkCurrent === undefined)
      throw new Error('recall-source-qualification-unqualified');
    const outcome = checkCurrent();
    if (outcome.stale) staleSources.push(outcome.entry);
  }
  if (staleSources.length > 0) {
    console.warn(
      '[sourceObserver] qualified source changed after qualification; returning stale status with rebindHint',
      {
        reason: 'source-changed',
        staleCount: staleSources.length,
        sources: staleSources.map((s) => `${s.expected.domain}:${s.expected.sourceId}`),
      },
    );
    return {
      stale: true,
      reason: 'source-changed',
      rebindHint: SOURCE_CHANGED_REBIND_HINT,
      staleSources,
    };
  }
  return { stale: false, staleSources: [] };
}
export function assertQualifiedSourceReadsCurrent(reads: readonly SourceQualification[]): void {
  const check = checkQualifiedSourceReadsCurrent(reads);
  if (check.stale) throw new SourceChangedError(check.rebindHint, check.staleSources);
}

export async function qualifySource(input: {
  projectPath: string;
  ref: SourceRef;
  signal?: AbortSignal;
}): Promise<SourceQualification> {
  input.signal?.throwIfAborted();
  if (input.signal) await yieldToCaller(undefined, { signal: input.signal });
  const checkedAtMs = Date.now();
  let ownerWitness: ReturnType<typeof captureGlobalMaterialOwnerReadWitness> | undefined;
  if (input.ref.work.namespace === 'global' && input.ref.domain === 'material') {
    try {
      ownerWitness = captureGlobalMaterialOwnerReadWitness(input.ref.globalMaterialOwner);
    } catch (error) {
      return {
        status: 'unverified',
        reason: 'no-qualified-observation',
        expected: input.ref,
        checkedAtMs,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const identity: SourceRefIdentity = {
    work: input.ref.work,
    domain: input.ref.domain,
    sourceId: input.ref.sourceId,
  };
  const live = observeSourceLive(input.projectPath, identity, input.signal);
  input.signal?.throwIfAborted();
  if (input.signal) await yieldToCaller(undefined, { signal: input.signal });
  if (input.ref.work.namespace === 'global' && input.ref.domain === 'material') {
    try {
      ownerWitness?.assertCurrent();
    } catch (error) {
      return {
        status: 'unverified',
        reason: 'no-qualified-observation',
        expected: input.ref,
        checkedAtMs,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  if (input.ref.clock === undefined || input.ref.revision === undefined) {
    // 无版本绑定指针：资格层判 unverified（契约冻结语义），活读成功时附 observed 供定位。
    if (!live.ok) return unavailableFromError(live.errorKind, live.message, input.ref, checkedAtMs);
    return {
      status: 'unverified',
      reason: 'no-qualified-observation',
      expected: input.ref,
      observed: live.observation.ref,
      checkedAtMs,
    };
  }
  if (!live.ok) return unavailableFromError(live.errorKind, live.message, input.ref, checkedAtMs);
  if (
    sameSourceIdentity(input.ref, live.observation.ref) &&
    sameSourceRevision(input.ref, live.observation.ref)
  ) {
    const result: SourceQualification = Object.freeze({
      status: 'current',
      expected: input.ref,
      observed: live.observation.ref,
      checkedAtMs,
    });
    const ref = sourceLifecycleRefSchema.parse(input.ref),
      snapshot = JSON.stringify(result);
    qualifiedSourceReads.set(result, () => {
      if (JSON.stringify(result) !== snapshot)
        throw new Error('recall-source-qualification-changed');
      ownerWitness?.assertCurrent();
      const current = observeSourceLive(input.projectPath, ref);
      if (!current.ok || !sameSourceRevision(ref, current.observation.ref)) {
        return {
          stale: true,
          entry: {
            expected: ref,
            ...(current.ok
              ? { observed: current.observation.ref }
              : { detail: `${current.errorKind}: ${current.message}` }),
          },
        };
      }
      return { stale: false };
    });
    return result;
  }
  return {
    status: 'stale',
    reason: 'source-changed',
    expected: input.ref,
    observed: live.observation.ref,
    checkedAtMs,
  };
}

/**
 * 派生产物资格（F3/S4/S5）：world-generation 域按 closure_world_generation 生成账判定。
 *  - 无任何生成行 → unverified（从未提取的章，不是失败）；
 *  - 最新行 failed/rejected 且存在更早 published → stale 'generation-superseded'：membership 不动，
 *    该章当前派生事实仍是旧 published 代（expected=旧成功代 ref，observed=最新尝试行 ref，修订分叉）；
 *  - 最新行 published → 按 basis.sourceRefs 依赖闭包判 current/stale（依赖漂移 →
 *    'dependency-not-current'，依赖无版本绑定 → 'dependency-unverified'；同字节 stale 合法——
 *    产物代未变但闭包过时）。basis 缺席/不可读/无有效 sourceRefs（含畸形 ref）→ unverified
 *    'dependency-unverified'（root 2026-10-21 producer-proof：空/无证明闭包不再 vacuous current
 *    ——无证明生成代唯一出路是显式缺口恢复，不自动重放）。
 *
 * task2 S5（2026-10-21）：chapter-summary 域接入同一资格语义（closure_chapter_summary 生成账列
 * generation/basis_json——materializeChapterSummaryCore 发布时锚定 project-document + world-
 * projection 闭包）：
 *  - 无行 → unverified 'no-qualified-observation'（从未物化）；
 *  - 行存在但 generation/basis_json NULL（legacy 加列前存量行 / 物化时闭包不可证）→ unverified
 *    'dependency-unverified'（legacy 未证明 basis 可被显式选中恢复而不变 current——root 裁定）；
 *  - 有证明代 → replayBasisClosure 逐依赖活读复验（与 world-generation 同一回放器，同一理由词汇）。
 */
/**
 * gate-v3（review B4/B5，root 方向）：共享**总量**预算给一次请求一个连贯有限上界（不截断
 * 消费事实：超限 fail-visible 拒证；配合请求内 memo，长篇真实闭包在预算内照常全量回放可证，
 * 重复 ref 只活读一次）。gate-v5（root integration finding）：计费点**先于** schema 校验与
 * 去重——raw 候选（含畸形/重复）逐个计费，嵌套层 basis 的候选也吃同一请求预算；序列化
 * 字节同样请求内累计计费（charsBudget，先于 JSON.parse）。「4096 远超现实所以够用」不是
 * 证明——上界由计费语义保证，不靠规模假设。
 */

export async function qualifyDerived(input: {
  projectPath: string;
  signal?: AbortSignal;
  product: SourceRefIdentity;
  /**
   * task2（2026-10-22 channel fix，auditor1）：派生闭包递归回放深度（直连 caller 恒 0）。
   * basis 回放器遇 world-generation/chapter-summary 依赖时 +1 递归 qualifyDerived——正常链
   * chapter-summary → world-generation → 文件域两层自然终止，深度帽只拦环/损坏链（fail-visible）。
   */
  depth?: number;
  /**
   * gate-v3（review B4/B5）**请求内**去重/预算（@internal——直连 caller 不传；顶层请求自建，
   * 嵌套回放共享）：同一请求内重复 ref（如 260 个嵌套闭包各自携带的 project-document）只活读
   * 一次；共享总 ref 预算给「一次请求」一个连贯有限的总量上界（超限 fail-visible 拒证，不截断
   * 消费事实——长篇真实闭包在预算内照常全量回放可证）。无全局缓存/跨请求状态。
   */
  memo?: Map<string, SourceQualification>;
  refBudget?: { remaining: number };
  /**
   * gate-v5（root integration finding）：请求内**序列化工作**预算——每个 basis_json 的字符数
   * 在 JSON.parse 之前计入同一请求（嵌套层不各自重置）。per-basis 信封仍先判（单 basis 超
   * 4MiB 即先验拒）；本预算限**一次请求累计读入的 basis 字符总量**，防止多个嵌套 basis 各自
   * 顶满 per-basis 信封而无请求级总量上界。顶层请求自建，嵌套透传复用。
   */
  charsBudget?: { remaining: number };
}): Promise<DerivedQualification> {
  input.signal?.throwIfAborted();
  if (input.signal) await yieldToCaller(undefined, { signal: input.signal });
  // gate-v3 B4：顶层请求自建请求内 memo/预算（嵌套调用透传复用——O(refs) 而非 O(refs²)）。
  // gate-v5：charsBudget 同建（同一请求的 ref/字符两种工作量一个来源，防嵌套各自重置）。
  if (
    input.memo === undefined ||
    input.refBudget === undefined ||
    input.charsBudget === undefined
  ) {
    return qualifyDerived({
      ...input,
      memo: input.memo ?? new Map<string, SourceQualification>(),
      refBudget: input.refBudget ?? { remaining: REPLAY_TOTAL_REF_CAP },
      charsBudget: input.charsBudget ?? { remaining: REPLAY_BASIS_JSON_MAX_CHARS },
    });
  }
  const checkedAtMs = Date.now();
  const productIdentity: SourceRefIdentity = {
    work: input.product.work,
    domain: input.product.domain,
    sourceId: input.product.sourceId,
  };
  const derivedDomain =
    productIdentity.domain === 'world-generation' || productIdentity.domain === 'chapter-summary'
      ? productIdentity.domain
      : undefined;
  if (derivedDomain === undefined || productIdentity.work.namespace !== 'project') {
    return {
      product: productIdentity,
      status: 'unverified',
      reason: 'no-qualified-observation',
      detail: `derived qualification requires a project derived domain (world-generation|chapter-summary; got ${productIdentity.work.namespace}/${productIdentity.domain})`,
      checkedAtMs,
      dependencies: [],
    };
  }
  const resolved = resolveProjectSource(input.projectPath, productIdentity.work);
  if (!resolved.ok) {
    return {
      product: productIdentity,
      status: 'unavailable',
      reason: 'observation-failed',
      detail: `${resolved.errorKind}: ${resolved.message}`,
      checkedAtMs,
      dependencies: [],
    };
  }
  const work = resolved.identity;

  if (derivedDomain === 'chapter-summary') {
    // task2 S5：章摘要生成账（readChapterSummaryGeneration 纯读投影）。判据见函数头注释。
    const row = readChapterSummaryGeneration(work.registryId, productIdentity.sourceId);
    if (row === undefined) {
      return {
        product: productIdentity,
        status: 'unverified',
        reason: 'no-qualified-observation',
        detail: `no chapter summary materialized for episode (never materialized): ${productIdentity.sourceId}`,
        checkedAtMs,
        dependencies: [],
      };
    }
    const productRef: SourceRef =
      row.generation === null || row.basisJson === null
        ? {
            work,
            domain: 'chapter-summary',
            sourceId: productIdentity.sourceId,
            clock: 'source-generation',
            revision: 'legacy:unproved',
          }
        : {
            work,
            domain: 'chapter-summary',
            sourceId: productIdentity.sourceId,
            clock: 'source-generation',
            revision: `${row.generation}:materialized`,
            contentHash: chapterSummaryContentHashFingerprint(
              row.generation,
              row.summaryJson,
              row.basisJson,
            ),
          };
    if (row.generation === null || row.basisJson === null) {
      const cause =
        row.generation === null
          ? 'legacy pre-generation row (summary materialized before the generation store existed)'
          : 'basis closure unprovable at materialization time (identity gate or world projection unreadable)';
      return {
        product: productRef,
        status: 'unverified',
        reason: 'dependency-unverified',
        detail: `materialized summary row has no provable basis closure — ${cause}; explicit gap recovery only, no auto-replay`,
        expected: productRef,
        observed: productRef,
        checkedAtMs,
        dependencies: [],
      };
    }
    return replayBasisClosure({
      projectPath: input.projectPath,
      productRef,
      basisJson: row.basisJson,
      productDescription: `materialized summary generation ${row.generation}`,
      depth: input.depth,
      memo: input.memo,
      refBudget: input.refBudget,
      charsBudget: input.charsBudget,
      signal: input.signal,
    });
  }

  const row = getDb()
    .prepare(
      'SELECT generation, status, basis_json FROM closure_world_generation WHERE project_id = ? AND episode_id = ? ORDER BY generation DESC LIMIT 1',
    )
    .get(work.registryId, productIdentity.sourceId) as
    | { generation: number; status: string; basis_json: string | null }
    | undefined;
  if (row === undefined) {
    return {
      product: productIdentity,
      status: 'unverified',
      reason: 'no-qualified-observation',
      detail: `no world generation recorded for episode (never extracted): ${productIdentity.sourceId}`,
      checkedAtMs,
      dependencies: [],
    };
  }
  const latestRef: SourceRef = {
    work,
    domain: 'world-generation',
    sourceId: productIdentity.sourceId,
    clock: 'source-generation',
    revision: `${row.generation}:${row.status}`,
    locator: { kind: 'world-generation', key: `${productIdentity.sourceId}#${row.generation}` },
  };
  if (row.status !== 'published') {
    const prior = getDb()
      .prepare(
        "SELECT generation FROM closure_world_generation WHERE project_id = ? AND episode_id = ? AND status = 'published' ORDER BY generation DESC LIMIT 1",
      )
      .get(work.registryId, productIdentity.sourceId) as { generation: number } | undefined;
    if (prior === undefined) {
      return {
        product: productIdentity,
        status: 'unverified',
        reason: 'no-qualified-observation',
        detail: `latest attempt ${row.generation} is ${row.status} and no published generation exists for episode ${productIdentity.sourceId}`,
        checkedAtMs,
        dependencies: [],
      };
    }
    return {
      product: latestRef,
      status: 'stale',
      reason: 'generation-superseded',
      detail: `latest attempt ${row.generation} is ${row.status}; current derived fact remains published generation ${prior.generation} (auditable but stale, membership unchanged)`,
      expected: {
        work,
        domain: 'world-generation',
        sourceId: productIdentity.sourceId,
        clock: 'source-generation',
        revision: `${prior.generation}:published`,
        locator: {
          kind: 'world-generation',
          key: `${productIdentity.sourceId}#${prior.generation}`,
        },
      },
      observed: latestRef,
      checkedAtMs,
      dependencies: [],
    };
  }
  // 最新行 published：product ref = 该成功代；依赖闭包回放（basis.sourceRefs 发布前已锁内校验，
  // 此处逐项活读复验——这正是「任务卡 hash 未变不代表事实源未变」的运行时检查点）。回放器与
  // chapter-summary 域共享（replayBasisClosure）。
  return replayBasisClosure({
    projectPath: input.projectPath,
    productRef: latestRef,
    basisJson: row.basis_json,
    productDescription: `published generation ${row.generation}`,
    depth: input.depth,
    memo: input.memo,
    refBudget: input.refBudget,
    charsBudget: input.charsBudget,
    signal: input.signal,
  });
}

/**
 * basis 依赖闭包回放器（task2 S5 抽出，world-generation 与 chapter-summary 共用；语义冻结自
 * 原 world-generation 内联块——peer 归属注释随体迁移）。
 *
 * 判定（root 2026-10-21 producer-proof 裁定，逐条保留）：
 *  - basis 缺席/不可读/无 sourceRefs 数组 → unverified 'dependency-unverified'：无证明闭包不冒充
 *    current（显式缺口恢复是唯一出路，不自动重放）。
 *  - 闭包 > 256 refs（legacy/损坏行）→ 拒绝回放不截断（fail-visible，不猜测）。
 *  - 依赖按 canonicalSourceRefJson 去重；存储行是历史 JSON，逐条经 sourceRefSchema 复验——畸形
 *    ref 不静默踢出闭包（踢出会让产物在不完整闭包上判 current），按依赖不可验证处理。
 *  - 任一依赖非 current → stale（unverified → 'dependency-unverified'，其余 → 'dependency-
 *    not-current'）；全 current → current。
 */
async function replayBasisClosure(input: {
  projectPath: string;
  signal?: AbortSignal;
  productRef: SourceRef;
  basisJson: string | null;
  productDescription: string;
  /** 派生回放深度（task2 2026-10-22 channel fix，auditor1——见 qualifyDerived.depth 注释）。 */
  depth?: number;
  /** gate-v3 B4 请求内 memo/共享预算（qualifyDerived 顶层自建，嵌套透传）。 */
  memo?: Map<string, SourceQualification>;
  refBudget?: { remaining: number };
  /** gate-v5 请求内序列化工作预算（qualifyDerived 顶层自建，嵌套透传——见 qualifyDerived 注释）。 */
  charsBudget?: { remaining: number };
}): Promise<DerivedQualification> {
  input.signal?.throwIfAborted();
  if (input.signal) await yieldToCaller(undefined, { signal: input.signal });
  const checkedAtMs = Date.now();
  const { productRef } = input;
  let basisRefs: SourceRef[] = [];
  let basisNote = '';
  if (typeof input.basisJson === 'string' && input.basisJson.length > 0) {
    // gate-v4 §2：序列化界在 JSON.parse **之前**——巨型畸形 basis_json 不进解析（无界 CPU/内存
    // 消耗点；拒绝不消耗任何回放预算）。信封与生产侧共享（worldStateRepository 单源定义）。
    if (input.basisJson.length > REPLAY_BASIS_JSON_MAX_CHARS) {
      return {
        product: productRef,
        status: 'unverified',
        reason: 'dependency-unverified',
        detail: `basis_json is ${input.basisJson.length} chars, exceeding the serialized basis envelope ${REPLAY_BASIS_JSON_MAX_CHARS} (fail-visible refusal before parse — producer must not publish bases beyond the supported envelope)`,
        expected: productRef,
        observed: productRef,
        checkedAtMs,
        dependencies: [],
      };
    }
    // gate-v5（root integration finding）：per-basis 信封之上还有**请求级累计**序列化工作预算——
    // 每个嵌套 basis 的字符数在 JSON.parse 之前计入同一请求（charsBudget 嵌套透传，不各自
    // 重置）。没有它，N 个嵌套 basis 各自顶满 per-basis 信封仍是无界解析工作。fail-visible
    // 拒证（本 basis 不进解析器），不截断任何已证依赖。
    if (input.charsBudget !== undefined) {
      if (input.charsBudget.remaining < input.basisJson.length) {
        return {
          product: productRef,
          status: 'unverified',
          reason: 'dependency-unverified',
          detail: `cumulative nested basis_json work would reach ${input.basisJson.length} chars with only ${input.charsBudget.remaining} left in the shared per-request serialized basis work envelope ${REPLAY_BASIS_JSON_MAX_CHARS} (fail-visible refusal before parse — nested bases are charged against the same request budget, not reset per level)`,
          expected: productRef,
          observed: productRef,
          checkedAtMs,
          dependencies: [],
        };
      }
      input.charsBudget.remaining -= input.basisJson.length;
    }
    try {
      const parsed = JSON.parse(input.basisJson) as { sourceRefs?: unknown };
      if (Array.isArray(parsed.sourceRefs)) {
        // gate-v4 §2：per-basis 候选总数界在逐项校验循环**之前**——海量候选不逐项进 schema
        // 解析（信封与生产侧共享：生产侧超界即不发布）。gate-v5：per-basis 之内，raw 候选
        //（含畸形/重复）在循环顶逐个计入**共享** refBudget（见下方计费点）——多个嵌套 basis
        // 各自顶满 per-basis 界不再是无界工作。
        if (parsed.sourceRefs.length > SOURCE_BASIS_MAX_REFS) {
          return {
            product: productRef,
            status: 'unverified',
            reason: 'dependency-unverified',
            detail: `basis carries ${parsed.sourceRefs.length} refs, exceeding the per-basis envelope ${SOURCE_BASIS_MAX_REFS} (fail-visible refusal before per-candidate validation — no unbounded parsing of malformed/duplicate candidates)`,
            expected: productRef,
            observed: productRef,
            checkedAtMs,
            dependencies: [],
          };
        }
        basisRefs = parsed.sourceRefs as SourceRef[];
      } else {
        basisNote = ' (basis_json carries no sourceRefs array)';
      }
    } catch {
      basisNote = ' (basis_json unreadable)';
    }
  } else {
    basisNote = ' (basis_json absent)';
  }
  if (basisRefs.length === 0) {
    return {
      product: productRef,
      status: 'unverified',
      reason: 'dependency-unverified',
      detail: `${input.productDescription} has no provable basis closure${basisNote} — unproved generation, not vacuously current (explicit gap recovery only, no auto-replay)`,
      expected: productRef,
      observed: productRef,
      checkedAtMs,
      dependencies: [],
    };
  }
  // gate-v3（review A2，root 方向）：chapter-summary 的 legacy 弱闭包（只携带 project-document/
  // world-projection、无任何 chapter-file/world-generation 证据 ref）对「章文件编辑」不可见——
  // 该形状永远 vacuous current。如实 unverified（不伪造 current、不自动付费重提取；恢复 = 该
  // episode 产生 world generation 后重物化锚定完整闭包，producer 新增的 generation refs 只上
  // 新行、不升级已存弱行——旧行由本判定收口）。world-generation 域不受影响（其 basis 语义自证）。
  if (productRef.domain === 'chapter-summary') {
    const carriesChapterEvidence = basisRefs.some((candidate) => {
      const domain = (candidate as { domain?: unknown }).domain;
      return domain === 'chapter-file' || domain === 'world-generation';
    });
    if (!carriesChapterEvidence) {
      return {
        product: productRef,
        status: 'unverified',
        reason: 'dependency-unverified',
        detail: `${input.productDescription} carries a legacy weak basis closure (only project-document/world-projection refs; no chapter-file/world-generation evidence) — cannot certify the summary against chapter edits; explicit recovery is re-materialization after world generations exist (no auto paid repair, no fabricated current)`,
        expected: productRef,
        observed: productRef,
        checkedAtMs,
        dependencies: [],
      };
    }
  }
  const dependencies: Array<{ ref: SourceRef; qualification: SourceQualification }> = [];
  let failing:
    | { reason: 'dependency-not-current' | 'dependency-unverified'; detail: string }
    | undefined;
  const REPLAY_REF_PAGE = 128;
  const replayDepth = input.depth ?? 0;
  const seen = new Set<string>();
  let malformedBasisRefs = 0;
  for (let pageStart = 0; pageStart < basisRefs.length; pageStart += REPLAY_REF_PAGE) {
    input.signal?.throwIfAborted();
    if (input.signal) await yieldToCaller(undefined, { signal: input.signal });
    // 页内串行（单页 = 有界工作量；跨页顺序推进不丢弃任何依赖）。
    for (const candidate of basisRefs.slice(pageStart, pageStart + REPLAY_REF_PAGE)) {
      input.signal?.throwIfAborted();
      // gate-v5（root integration finding）：计费点在 schema 校验**与**去重之前——raw 候选逐个
      // 计入共享 refBudget。旧序（校验→去重→计费）下畸形/重复候选做满 schema 解析工作却不花
      // 预算：N 个嵌套 basis 各带 4096 个畸形/重复候选 = 无界解析工作 + 零预算消耗。计费只管
      // 记账；去重仍省**活读**（memo/seen），不省计费——IO/复用策略不变，账面先于一切解析。
      if (input.refBudget !== undefined) {
        if (input.refBudget.remaining <= 0) {
          return {
            product: productRef,
            status: 'unverified',
            reason: 'dependency-unverified',
            detail: `basis replay exceeded the shared per-request total ref cap ${REPLAY_TOTAL_REF_CAP} (fail-visible refusal, not truncation) — closure not provable within one request budget; re-qualify after the basis shrinks or raise via producer contract change`,
            expected: productRef,
            observed: productRef,
            checkedAtMs,
            dependencies,
          };
        }
        input.refBudget.remaining -= 1;
      }
      const parsedRef = sourceLifecycleRefSchema.safeParse(candidate);
      if (!parsedRef.success) {
        malformedBasisRefs += 1;
        continue;
      }
      const ref = parsedRef.data;
      const dedupeKey = canonicalSourceRefJson(ref);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const memoQualification = input.memo?.get(dedupeKey);
      if (memoQualification !== undefined) {
        dependencies.push({ ref, qualification: memoQualification });
        if (failing === undefined && memoQualification.status !== 'current') {
          failing = {
            reason:
              memoQualification.status === 'unverified'
                ? 'dependency-unverified'
                : 'dependency-not-current',
            detail: `dependency ${ref.domain}/${ref.sourceId} is ${memoQualification.status}${memoQualification.reason !== undefined ? ` (${memoQualification.reason})` : ''}${memoQualification.detail !== undefined ? `: ${memoQualification.detail}` : ''}`,
          };
        }
        continue;
      }
      if (ref.domain === 'world-generation' || ref.domain === 'chapter-summary') {
        if (replayDepth + 1 > DERIVED_BASIS_REPLAY_DEPTH_CAP) {
          const depthQualification: SourceQualification = {
            status: 'unverified',
            reason: 'dependency-unverified',
            detail: `derived basis replay depth exceeded cap ${DERIVED_BASIS_REPLAY_DEPTH_CAP} (cyclic or corrupted basis chain)`,
            expected: ref,
            checkedAtMs: Date.now(),
          };
          dependencies.push({ ref, qualification: depthQualification });
          if (failing === undefined) {
            failing = {
              reason: 'dependency-unverified',
              detail: `dependency ${ref.domain}/${ref.sourceId} requires basis replay beyond depth cap ${DERIVED_BASIS_REPLAY_DEPTH_CAP} — cyclic/corrupted chain refused`,
            };
          }
          continue;
        }
        const derivedQual = await qualifyDerived({
          projectPath: input.projectPath,
          product: { work: ref.work, domain: ref.domain, sourceId: ref.sourceId },
          depth: replayDepth + 1,
          // gate-v4 §2：同一请求的 memo/预算透传进**每一层**递归——旧调用漏传会在每层递归各自新开
          // 4096 预算/新 memo（一次请求的总量无上界 + 共享 ref 跨层重复活读，B4 共享预算的目的
          // 落空）。gate-v5：charsBudget 同透传（序列化工作同账面）。嵌套层的 basis 数组界
          // （SOURCE_BASIS_MAX_REFS）仍逐层独立生效。
          memo: input.memo,
          refBudget: input.refBudget,
          charsBudget: input.charsBudget,
          signal: input.signal,
        });
        input.signal?.throwIfAborted();
        const generationMovedOn =
          derivedQual.status === 'current' && !sameSourceRevision(ref, derivedQual.product);
        const qualification: SourceQualification = {
          status: generationMovedOn ? 'stale' : derivedQual.status,
          ...(generationMovedOn
            ? {
                reason: 'source-changed',
                detail: `closure anchors ${ref.clock}:${ref.revision}, current derived fact is ${derivedQual.product.revision} (basis replay of dependency superseded)`,
              }
            : derivedQual.reason !== undefined || derivedQual.detail !== undefined
              ? {
                  ...(derivedQual.reason !== undefined ? { reason: derivedQual.reason } : {}),
                  ...(derivedQual.detail !== undefined ? { detail: derivedQual.detail } : {}),
                }
              : {}),
          expected: ref,
          observed: derivedQual.product,
          checkedAtMs: derivedQual.checkedAtMs,
        };
        input.memo?.set(dedupeKey, qualification);
        dependencies.push({ ref, qualification });
        if (failing === undefined && qualification.status !== 'current') {
          failing = {
            reason:
              qualification.status === 'unverified'
                ? 'dependency-unverified'
                : 'dependency-not-current',
            detail: `dependency ${ref.domain}/${ref.sourceId} is ${qualification.status}${qualification.reason !== undefined ? ` (${qualification.reason})` : ''}${qualification.detail !== undefined ? `: ${qualification.detail}` : ''}`,
          };
        }
        continue;
      }
      const qualification = await qualifySource({
        projectPath: input.projectPath,
        ref,
        signal: input.signal,
      });
      input.signal?.throwIfAborted();
      input.memo?.set(dedupeKey, qualification);
      dependencies.push({ ref, qualification });
      if (failing === undefined && qualification.status !== 'current') {
        failing = {
          reason:
            qualification.status === 'unverified'
              ? 'dependency-unverified'
              : 'dependency-not-current',
          detail: `dependency ${ref.domain}/${ref.sourceId} is ${qualification.status}${qualification.reason !== undefined ? ` (${qualification.reason})` : ''}${qualification.detail !== undefined ? `: ${qualification.detail}` : ''}`,
        };
      }
    }
  }
  input.signal?.throwIfAborted();
  if (malformedBasisRefs > 0 && failing === undefined) {
    failing = {
      reason: 'dependency-unverified',
      detail: `${malformedBasisRefs} basis ref(s) malformed (failed sourceRefSchema) - closure incomplete, product not verifiable as current`,
    };
  }
  if (failing !== undefined) {
    return {
      product: productRef,
      status: 'stale',
      reason: failing.reason,
      detail: `${failing.detail}${basisNote}`,
      expected: productRef,
      observed: productRef,
      checkedAtMs,
      dependencies,
    };
  }
  return {
    product: productRef,
    status: 'current',
    detail: `${input.productDescription}; all ${dependencies.length} basis dependencies re-verified current${basisNote}`,
    expected: productRef,
    observed: productRef,
    checkedAtMs,
    dependencies,
  };
}

function validateOne(projectPath: string, ref: SourceRef): SourceValidationResult {
  if (ref.work.namespace === 'global' && ref.domain === 'material')
    assertGlobalMaterialOwnerBinding(ref.globalMaterialOwner);
  if (ref.clock === undefined || ref.revision === undefined) {
    throw new SourceObserverError('source-validation/expected-revision-required');
  }
  const identity: SourceRefIdentity = {
    work: ref.work,
    domain: ref.domain,
    sourceId: ref.sourceId,
  };
  const live = observeSourceLive(projectPath, identity);
  if (!live.ok) {
    if (live.errorKind === 'source-not-found') {
      return { ok: false, drift: 'source-missing', expected: ref, message: live.message };
    }
    if (live.errorKind === 'read-failed') {
      // 基础设施读失败 ≠ drift（不诬称修订变/源缺失/身份错）——整批 fail-closed 抛出。
      // 抛文点名来源（CR-10-17-source-lifecycle-integrity-10 归因面）：16MB 窗等永久读失败源
      // 需可定位；逐项 read-failed 语义受冻结 drift 词汇约束，属合同决策（见 prd Review Findings）。
      throw new SourceObserverError(
        `source-validation/read-failed (${ref.work.namespace}/${ref.domain}/${ref.sourceId}): ${live.message}`,
      );
    }
    return {
      ok: false,
      drift: 'identity-mismatch',
      expected: ref,
      message: `${live.errorKind}: ${live.message}`,
    };
  }
  if (
    sameSourceIdentity(ref, live.observation.ref) &&
    sameSourceRevision(ref, live.observation.ref)
  ) {
    return { ok: true, observed: live.observation };
  }
  // 内容证明差异（同 clock:revision 不同 contentHash，或历史 version-only 引用对 content-proven
  // 观察）也落 revision-changed——冻结 drift 词汇无专用枚举，message 显式标注内容证明面。
  const proofNote =
    ref.contentHash !== undefined || live.observation.ref.contentHash !== undefined
      ? ` (content-proof expected ${ref.contentHash ?? '<none>'}, observed ${live.observation.ref.contentHash ?? '<none>'})`
      : '';
  return {
    ok: false,
    drift: 'revision-changed',
    expected: ref,
    observed: live.observation.ref,
    message: `expected ${ref.clock}:${ref.revision}, observed ${live.observation.ref.clock}:${live.observation.ref.revision}${proofNote}`,
  };
}

/** 发布/导出前在项目写锁内逐项复核期望基线（fail-closed；read-failed 整批抛）。 */
export async function validateExpectedSources(input: {
  projectPath: string;
  expected: SourceRef[];
}): Promise<SourceValidationResult[]> {
  const validateAll = () => input.expected.map((ref) => validateOne(input.projectPath, ref));
  return isProjectLockHeld(input.projectPath)
    ? validateAll()
    : await withProjectLock(input.projectPath, validateAll);
}

// ── 重开对账（全量走查；观察记 channel 'reopen-reconcile'）──

export interface SourceReconcileSummary {
  readonly projectPath: string;
  readonly registryId: string;
  readonly observed: {
    projectDocument: number;
    creativeFields: number;
    chapters: number;
    materials: number;
    worldProjection: number;
  };
  readonly failures: readonly string[];
}

function recordIfOk(result: SourceObservationResult, channel: SourceObservationChannel): boolean {
  if (!result.ok) return false;
  reportSourceObservation({ ...result.observation, channel });
  return true;
}

/**
 * 对账观察渠道（封闭参数，root 裁决 2026-10-21 git-restore provenance seam）：
 * - `reopen-reconcile`（默认）＝重开/显式对账兜底——既有语义/时钟不变；
 * - `git-restore` ＝消费方在手工 Git 恢复**成功或可能已部分落地**后（既有项目锁内、先经既有
 *   cancelGeneration 发行者失效 native 会话权）调用的同一走查，把真实摄取来源
 *   （保留观察/删除语义与内容时钟）落进观察账。Git 恢复不是独立恢复协调器（合同 §
 *   SOURCE_OBSERVATION_CHANNELS 注）。captureWorkSourceManifest 不得当删除清单用
 * （已移除源不在清单内）。
 */
export type ProjectSourceReconcileChannel = 'reopen-reconcile' | 'git-restore';

/**
 * 重开/显式对账：活读项目全部当前来源并记录观察。watcher 自写抑制面覆盖不到的变更
 * （外改竞态、YAML 外改、恢复、导入）由此收敛——「重开收敛到最新源版本」的兜底面。
 */
export function reconcileProjectSources(
  projectPath: string,
  options?: { channel?: ProjectSourceReconcileChannel },
): SourceReconcileSummary | { error: string; message: string } {
  const channel: ProjectSourceReconcileChannel = options?.channel ?? 'reopen-reconcile';
  const resolved = resolveProjectSource(projectPath);
  if (!resolved.ok) return { error: resolved.errorKind, message: resolved.message };
  const { identity: work, doc } = resolved;
  const failures: string[] = [];
  const projectDocument = observeSourceLive(projectPath, {
    work,
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!recordIfOk(projectDocument, channel)) {
    if (projectDocument.ok === false)
      failures.push(`project-document: ${projectDocument.errorKind}`);
  }
  let creativeFields = 0;
  for (const field of creativeFieldKeys) {
    const result = observeSourceLive(projectPath, {
      work,
      domain: 'creative-field',
      sourceId: field,
    });
    if (recordIfOk(result, channel)) creativeFields += 1;
    else if (result.ok === false) failures.push(`creative-field:${field}: ${result.errorKind}`);
  }
  let chapters = 0;
  const chaptersDir = path.join(projectPath, CHAPTERS_DIR);
  let chapterFiles: string[] = [];
  let chapterDirectoryReadable = true;
  try {
    chapterFiles = readdirSync(chaptersDir).filter(
      (name) => !isMacosSystemJunkName(name) && name.endsWith('.md'),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      chapterDirectoryReadable = false;
      failures.push(`chapters-dir: ${code ?? 'unknown'}`);
    }
  }
  for (const file of chapterFiles) {
    const stem = file.slice(0, -3);
    if (stem === '') {
      failures.push('chapter:empty-stem (file named ".md")');
      continue;
    }
    const result = observeSourceLive(projectPath, { work, domain: 'chapter-file', sourceId: stem });
    if (recordIfOk(result, channel)) chapters += 1;
    else if (result.ok === false) failures.push(`chapter:${stem}: ${result.errorKind}`);
  }
  // Restore or offline edits followed by ordinary reopen can remove previously
  // observed chapters. The inventory is only a candidate list: absence is
  // recorded solely after a real live read returns source-not-found, anchored
  // to this exact work/registry's existing revision.
  // task2（2026-10-22 channel fix，auditor4）：缺席章走查不再只限 git-restore 渠道——普通
  // 重开（reopen-reconcile）同样如实记录「先前观察过的章文件现已不在」（离线删除/重命名在
  // watcher 观察面之外，重开对账是合同承诺的兜底面）。note 按渠道如实标注来源。
  {
    const seen = new Set(chapterFiles.map((file) => file.slice(0, -3)));
    const prior = getDb()
      .prepare(
        `SELECT DISTINCT source_id FROM closure_source_observation
       WHERE namespace = 'project' AND work_id = ? AND registry_id = ? AND domain = 'chapter-file'`,
      )
      .all(work.workId, work.registryId) as Array<{ source_id: string }>;
    for (const { source_id: sourceId } of prior) {
      if (seen.has(sourceId)) continue;
      // Some Windows opens report ENOENT below a non-directory/unreadable ancestor.
      // A failed directory read cannot certify a missing source, even with an old anchor.
      if (!chapterDirectoryReadable) {
        failures.push(`chapter:${sourceId}: read-failed`);
        continue;
      }
      const identity = { work, domain: 'chapter-file' as const, sourceId };
      const result = observeSourceLive(projectPath, identity);
      if (result.ok) {
        reportSourceObservation({ ...result.observation, channel });
        chapters += 1;
      } else if (result.errorKind === 'source-not-found') {
        const anchor = latestSourceObservation(identity);
        if (anchor === undefined) {
          failures.push(`chapter:${sourceId}: missing-observation-anchor`);
          continue;
        }
        reportSourceObservation({
          ref: anchor.ref,
          channel,
          present: false,
          observedAtMs: Date.now(),
          note:
            channel === 'git-restore'
              ? 'git-restore: previously observed chapter file absent'
              : 'reopen-reconcile: previously observed chapter file absent',
        });
        chapters += 1;
      } else failures.push(`chapter:${sourceId}: ${result.errorKind}`);
    }
  }
  let materials = 0;
  const materialRows = getDb()
    .prepare("SELECT material_id FROM closure_material WHERE scope = 'project' AND project_id = ?")
    .all(work.registryId) as Array<{ material_id: string }>;
  for (const row of materialRows) {
    const result = observeSourceLive(projectPath, {
      work,
      domain: 'material',
      sourceId: row.material_id,
    });
    if (recordIfOk(result, channel)) materials += 1;
    else if (result.ok === false) failures.push(`material:${row.material_id}: ${result.errorKind}`);
  }
  const worldProjection = observeSourceLive(projectPath, {
    work,
    domain: 'world-projection',
    sourceId: work.registryId,
  });
  if (!recordIfOk(worldProjection, channel)) {
    if (worldProjection.ok === false)
      failures.push(`world-projection: ${worldProjection.errorKind}`);
  }
  void doc;
  return {
    projectPath: path.resolve(projectPath),
    registryId: work.registryId,
    observed: {
      projectDocument: projectDocument.ok ? 1 : 0,
      creativeFields,
      chapters,
      materials,
      worldProjection: worldProjection.ok ? 1 : 0,
    },
    failures,
  };
}

/**
 * 异步分批让步对账（Stage 2B 后台对账专用）：
 * - 每 10 项通过 setImmediate 让步主事件循环，支持 AbortSignal 即时中断；
 * - 全量观察收集完毕后在单次 SQLite db.transaction() 内批量写入并触发 SDK NWM 对账，
 *   消除逐章 100+ 次独立事务 fsync 与重复 YAML 解析阻塞。
 */
export async function reconcileProjectSourcesAsync(
  projectPath: string,
  options?: { channel?: ProjectSourceReconcileChannel; signal?: AbortSignal },
): Promise<SourceReconcileSummary | { error: string; message: string }> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const channel: ProjectSourceReconcileChannel = options?.channel ?? 'reopen-reconcile';
  const resolved = resolveProjectSource(projectPath);
  if (!resolved.ok) return { error: resolved.errorKind, message: resolved.message };
  const { identity: work } = resolved;
  const failures: string[] = [];
  const pendingObservations: SourceObservation[] = [];

  const stageIfOk = (result: SourceObservationResult): boolean => {
    if (!result.ok) return false;
    pendingObservations.push(sourceObservationSchema.parse({ ...result.observation, channel }));
    return true;
  };

  const projectDocument = observeSourceLive(
    projectPath,
    { work, domain: 'project-document', sourceId: 'project.yaml' },
    signal,
  );
  if (!stageIfOk(projectDocument) && projectDocument.ok === false) {
    failures.push(`project-document: ${projectDocument.errorKind}`);
  }

  let creativeFields = 0;
  for (const field of creativeFieldKeys) {
    signal?.throwIfAborted();
    const result = observeSourceLive(
      projectPath,
      { work, domain: 'creative-field', sourceId: field },
      signal,
    );
    if (stageIfOk(result)) creativeFields += 1;
    else if (result.ok === false) failures.push(`creative-field:${field}: ${result.errorKind}`);
  }

  await yieldToCaller(undefined, signal ? { signal } : undefined);

  let chapters = 0;
  const chaptersDir = path.join(projectPath, CHAPTERS_DIR);
  let chapterFiles: string[] = [];
  let chapterDirectoryReadable = true;
  try {
    const stat = await fsPromises.stat(chaptersDir);
    if (stat.isDirectory()) {
      const scanned = await scanAndHashDirectoryAsync(
        {
          rootDir: chaptersDir,
          extensions: ['.md'],
          computeSha256: true,
        },
        signal,
      );
      chapterFiles = scanned
        .map((entry) => entry.relPath)
        .filter((rel) => !rel.includes('/') && !isMacosSystemJunkName(rel));
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      chapterDirectoryReadable = false;
      failures.push(`chapters-dir: ${code ?? 'unknown'}`);
    }
  }

  let itemsSinceYield = 0;
  const maybeYield = async () => {
    itemsSinceYield += 1;
    if (itemsSinceYield >= 10) {
      itemsSinceYield = 0;
      await yieldToCaller(undefined, signal ? { signal } : undefined);
    } else {
      signal?.throwIfAborted();
    }
  };

  for (const file of chapterFiles) {
    await maybeYield();
    const stem = file.slice(0, -3);
    if (stem === '') {
      failures.push('chapter:empty-stem (file named ".md")');
      continue;
    }
    const result = observeSourceLive(
      projectPath,
      { work, domain: 'chapter-file', sourceId: stem },
      signal,
    );
    if (stageIfOk(result)) chapters += 1;
    else if (result.ok === false) failures.push(`chapter:${stem}: ${result.errorKind}`);
  }

  {
    const seen = new Set(chapterFiles.map((file) => file.slice(0, -3)));
    const prior = getDb()
      .prepare(
        `SELECT DISTINCT source_id FROM closure_source_observation
       WHERE namespace = 'project' AND work_id = ? AND registry_id = ? AND domain = 'chapter-file'`,
      )
      .all(work.workId, work.registryId) as Array<{ source_id: string }>;
    for (const { source_id: sourceId } of prior) {
      if (seen.has(sourceId)) continue;
      await maybeYield();
      if (!chapterDirectoryReadable) {
        failures.push(`chapter:${sourceId}: read-failed`);
        continue;
      }
      const identity = { work, domain: 'chapter-file' as const, sourceId };
      const result = observeSourceLive(projectPath, identity, signal);
      if (result.ok) {
        pendingObservations.push(sourceObservationSchema.parse({ ...result.observation, channel }));
        chapters += 1;
      } else if (result.errorKind === 'source-not-found') {
        const anchor = latestSourceObservation(identity);
        if (anchor === undefined) {
          failures.push(`chapter:${sourceId}: missing-observation-anchor`);
          continue;
        }
        pendingObservations.push(
          sourceObservationSchema.parse({
            ref: anchor.ref,
            channel,
            present: false,
            observedAtMs: Date.now(),
            note:
              channel === 'git-restore'
                ? 'git-restore: previously observed chapter file absent'
                : 'reopen-reconcile: previously observed chapter file absent',
          }),
        );
        chapters += 1;
      } else {
        failures.push(`chapter:${sourceId}: ${result.errorKind}`);
      }
    }
  }

  let materials = 0;
  const materialRows = getDb()
    .prepare("SELECT material_id FROM closure_material WHERE scope = 'project' AND project_id = ?")
    .all(work.registryId) as Array<{ material_id: string }>;
  for (const row of materialRows) {
    await maybeYield();
    const result = observeSourceLive(
      projectPath,
      { work, domain: 'material', sourceId: row.material_id },
      signal,
    );
    if (stageIfOk(result)) materials += 1;
    else if (result.ok === false) failures.push(`material:${row.material_id}: ${result.errorKind}`);
  }

  signal?.throwIfAborted();
  const worldProjection = observeSourceLive(
    projectPath,
    { work, domain: 'world-projection', sourceId: work.registryId },
    signal,
  );
  if (!stageIfOk(worldProjection) && worldProjection.ok === false) {
    failures.push(`world-projection: ${worldProjection.errorKind}`);
  }

  await yieldToCaller(undefined, signal ? { signal } : undefined);
  signal?.throwIfAborted();

  if (pendingObservations.length > 0) {
    const registration = getProjectById(work.registryId);
    if (registration === undefined) {
      return { error: 'work-unregistered', message: `project not registered: ${projectPath}` };
    }
    const commitIdentity = resolveProjectSource(registration.path ?? projectPath, work);
    if (!commitIdentity.ok) {
      return { error: commitIdentity.errorKind, message: commitIdentity.message };
    }
    const db = getDb();
    const recordedAt = Date.now();
    const insertStmt = db.prepare(
      `INSERT INTO closure_source_observation
         (observation_id, namespace, work_id, registry_id, domain, source_id, channel, present,
          clock_family, revision, content_hash, locator_kind, locator_key, note, observed_at_ms, recorded_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    db.transaction(() => {
      for (const parsed of pendingObservations) {
        const refWork = parsed.ref.work;
        insertStmt.run(
          `obs-${randomUUID().replace(/-/g, '').slice(0, 20)}`,
          refWork.namespace,
          refWork.namespace === 'project' ? refWork.workId : null,
          refWork.namespace === 'project' ? refWork.registryId : null,
          parsed.ref.domain,
          parsed.ref.sourceId,
          parsed.channel,
          parsed.present ? 1 : 0,
          parsed.ref.clock!,
          parsed.ref.revision!,
          parsed.ref.contentHash ?? null,
          parsed.ref.locator?.kind ?? null,
          parsed.ref.locator?.key ?? null,
          parsed.note ?? null,
          parsed.observedAtMs,
          recordedAt,
        );
        reconcileSdkNwmObservation(db, parsed, recordedAt);
      }
    })();
  }

  return {
    projectPath: path.resolve(projectPath),
    registryId: work.registryId,
    observed: {
      projectDocument: projectDocument.ok ? 1 : 0,
      creativeFields,
      chapters,
      materials,
      worldProjection: worldProjection.ok ? 1 : 0,
    },
    failures,
  };
}

// ── 写面 intake 适配器（供 owned 写面调用；best-effort，永不阻断写路径主流程）──

/** projectWatcher 外改钩子：chapters/*.md 与 project.yaml 的外部变更 → external-change 观察。 */
export function reportExternalChangeObservation(projectDir: string, relPath: string): void {
  try {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (normalized === 'project.yaml') {
      recordIfOk(observeProjectDocumentLive(projectDir), 'external-change');
      return;
    }
    if (normalized.startsWith(`${CHAPTERS_DIR}/`) && normalized.endsWith('.md')) {
      const stem = normalized.slice(CHAPTERS_DIR.length + 1, -3);
      if (stem === '' || stem.includes('/')) return;
      const live = observeChapterFileResolved(projectDir, stem);
      if (live.ok) {
        recordIfOk(live, 'external-change');
        return;
      }
      if (live.errorKind === 'source-not-found') {
        const resolved = resolveProjectSource(projectDir);
        if (resolved.ok) {
          const last = latestSourceObservation({
            work: resolved.identity,
            domain: 'chapter-file',
            sourceId: stem,
          });
          if (last !== undefined) {
            reportSourceObservation({
              ref: last.ref,
              channel: 'delete',
              present: false,
              observedAtMs: Date.now(),
              note: 'external-change: chapter file absent',
            });
            return;
          }
        }
        getLogger().warn(
          { projectDir, stem },
          'source observer: externally deleted chapter has no prior observation - no anchored delete fact recorded',
        );
        return;
      }
      getLogger().warn(
        { projectDir, stem, errorKind: live.errorKind, message: live.message },
        'source observer external-change live read failed',
      );
    }
  } catch (error) {
    getLogger().warn(
      { projectDir, relPath, err: error },
      'source observer external-change intake failed',
    );
  }
}

function observeProjectDocumentLive(projectDir: string): SourceObservationResult {
  const resolved = resolveProjectSource(projectDir);
  if (!resolved.ok) return observationFailure(resolved.errorKind, resolved.message);
  return observeSourceLive(projectDir, {
    work: resolved.identity,
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
}

function observeChapterFileResolved(projectDir: string, stem: string): SourceObservationResult {
  const resolved = resolveProjectSource(projectDir);
  if (!resolved.ok) return observationFailure(resolved.errorKind, resolved.message);
  return observeSourceLive(projectDir, {
    work: resolved.identity,
    domain: 'chapter-file',
    sourceId: stem,
  });
}

/** managed-save intake（projectMetaIpc 结构化保存后调用）。 */
export function reportProjectDocumentSaved(projectDir: string): void {
  try {
    recordIfOk(observeProjectDocumentLive(projectDir), 'managed-save');
  } catch (error) {
    getLogger().warn({ projectDir, err: error }, 'source observer managed-save intake failed');
  }
}

/** tool-write intake（chapter_write 等工具写面落盘后调用；调用方已持项目锁）。 */
export function reportChapterFileWritten(projectDir: string, chapterId: string): void {
  try {
    recordIfOk(observeChapterFileResolved(projectDir, chapterId), 'tool-write');
  } catch (error) {
    getLogger().warn(
      { projectDir, chapterId, err: error },
      'source observer tool-write intake failed',
    );
  }
}

/**
 * 发布时依赖闭包观察（S5）：活读给定章文件 + project.yaml 的**当前** revision refs，供发布面把
 * 「发布时真实依赖」并入生成 basis（qualifyDerived 前向跟踪——之后这些来源变更 → 生成代 stale，
 * 不再只按所属章判可读）。与 agent 自报 refs 的分工：agent refs = 提取输入锚（gate-2 漂移拒绝用），
 * 本函数 refs = 发布时依赖锚（后续资格判定用）——两钟不混：这里观察的就是当下事实，不做漂移比对。
 *
 * 纯读不落库；身份不可解析（未注册/文档不可读/缺 meta.id）→ 返回空数组（诚实缺锚，不伪造
 * 依赖闭包——空闭包的生成代在 qualifyDerived 侧按 missing-lineage 处理）。单源 ref 构造 =
 * observeSourceLive（域↔时钟族配对表唯一实现）。
 */
export function observeDependencyRefs(
  projectPath: string,
  options: { chapterIds?: readonly string[]; projectDocument?: boolean },
): SourceRef[] {
  const wantChapters = options.chapterIds ?? [];
  if (wantChapters.length === 0 && options.projectDocument !== true) return [];
  try {
    const resolved = resolveProjectSource(projectPath);
    if (!resolved.ok) return [];
    const refs: SourceRef[] = [];
    for (const chapterId of wantChapters) {
      const observation = observeSourceLive(projectPath, {
        work: resolved.identity,
        domain: 'chapter-file',
        sourceId: chapterId,
      });
      if (observation.ok) refs.push(observation.observation.ref);
    }
    if (options.projectDocument === true) {
      const observation = observeSourceLive(projectPath, {
        work: resolved.identity,
        domain: 'project-document',
        sourceId: 'project.yaml',
      });
      if (observation.ok) refs.push(observation.observation.ref);
    }
    return refs;
  } catch (error) {
    getLogger().warn(
      { projectPath, err: error },
      'source observer dependency-ref observation failed',
    );
    return [];
  }
}

// ── S8/S9：恢复清单投影 + 固定来源清单（ACS7/ACS8；只读投影，不新增备份/执行权威）──

/** COUNT 聚合单源（缺行容错 → 0；错误传播由 getDb 承担）。 */
function countRows(sql: string, ...params: unknown[]): number {
  const row = getDb()
    .prepare(sql)
    .get(...params) as { n: number } | undefined;
  return row?.n ?? 0;
}

/** 一致备份场景注记（每份清单必带——F8：无跨文件/SQLite/Git 原子事务）。 */
const RECOVERY_CONSISTENT_BACKUP_NOTE =
  '跨文件/SQLite/Git 无原子事务：一致恢复快照须同时含项目文件、projects.db（含 WAL checkpoint）与 .closure/（含 runtime/pi-durable.sqlite）；恢复后重开经 reconcileProjectSources 对账 + 派生资格重判，未知外部效果先对账再重放（不自动重生成）。';

/**
 * S8/ACS7：单项目恢复清单（只读投影）。逐资产类登记在场事实 + 恢复途径 + 边界注记——
 * 「分别记录能恢复范围」的机械面；`present` = 非零计数/文件存在，不是「备份已做」断言。
 * rebuildable-derived 按 pathway 拆多资产条目（一类一行恢复入口，消费方不猜分组）。
 * 身份闸同 reconcileProjectSources：未注册/身份不配对 → 类型化错误，不按路径猜归属。
 */
export function buildSourceRecoveryInventory(
  projectPath: string,
): SourceRecoveryInventory | { error: string; message: string } {
  const resolved = resolveProjectSource(projectPath);
  if (!resolved.ok) return { error: resolved.errorKind, message: resolved.message };
  const { identity: work } = resolved;
  const registryId = work.registryId;

  let chapterFiles: string[] = [];
  try {
    chapterFiles = readdirSync(path.join(projectPath, CHAPTERS_DIR)).filter(
      (name) => !isMacosSystemJunkName(name) && name.endsWith('.md'),
    );
  } catch {
    // chapters/ 缺失（空项目）= 计数 0，不是清单失败。
  }

  const materialRegistryRows = countRows(
    "SELECT COUNT(*) AS n FROM closure_material WHERE scope = 'project' AND project_id = ?",
    registryId,
  );
  const deletePendingRows = countRows(
    "SELECT COUNT(*) AS n FROM closure_material WHERE scope = 'project' AND project_id = ? AND status = 'delete-pending'",
    registryId,
  );
  const amendmentPatches = countRows(
    "SELECT COUNT(*) AS n FROM closure_world_patch WHERE project_id = ? AND source = 'amendment'",
    registryId,
  );
  const piDurableSqlite = existsSync(
    path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
  )
    ? 1
    : 0;
  const orisonDir = existsSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME)) ? 1 : 0;
  const worldSlices = countRows(
    'SELECT COUNT(*) AS n FROM closure_world_slice WHERE project_id = ?',
    registryId,
  );
  const worldGenerationsPublished = countRows(
    "SELECT COUNT(*) AS n FROM closure_world_generation WHERE project_id = ? AND status = 'published'",
    registryId,
  );
  const worldGenerationsFailed = countRows(
    "SELECT COUNT(*) AS n FROM closure_world_generation WHERE project_id = ? AND status IN ('failed','rejected')",
    registryId,
  );
  const chapterSummaries = countRows(
    'SELECT COUNT(*) AS n FROM closure_chapter_summary WHERE project_id = ?',
    registryId,
  );
  const materialChunks = countRows(
    "SELECT COUNT(*) AS n FROM closure_entry WHERE project_id = ? AND source_kind = 'material'",
    registryId,
  );
  const chapterChunks = countRows(
    "SELECT COUNT(*) AS n FROM closure_entry WHERE project_id = ? AND source_kind = 'chapter'",
    registryId,
  );
  const mentions = countRows(
    'SELECT COUNT(*) AS n FROM closure_mention WHERE project_id = ?',
    registryId,
  );
  const observations = countRows(
    "SELECT COUNT(*) AS n FROM closure_source_observation WHERE namespace = 'project' AND registry_id = ?",
    registryId,
  );

  const assets: SourceRecoveryAsset[] = [
    {
      assetClass: 'project-files-git',
      present: true,
      counts: { chapters: chapterFiles.length },
      rebuildPathway: 'not-rebuildable',
      note: '项目文件 + 项目内 Git 历史是权威本体（chapters/、project.yaml、materials/ 原件）；恢复后经 reconcileProjectSources 对账重判派生资格。',
    },
    {
      assetClass: 'manual-curation',
      present: materialRegistryRows + deletePendingRows + amendmentPatches > 0,
      counts: { materialRegistryRows, deletePendingRows, amendmentPatches },
      rebuildPathway: 'not-rebuildable',
      note: '机器 DB 人工策展行（材料登记/删除挂起/amendment 补丁）——重扫文件会铸新身份/丢人工内容，必须随一致 projects.db 快照迁移。',
    },
    {
      assetClass: 'native-runtime',
      present:
        piDurableSqlite === 1 ||
        existsSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'runs.sqlite')),
      counts: { piDurableSqlite },
      rebuildPathway: 'not-rebuildable',
      note: '.closure/runtime/pi-durable.sqlite durable 运行账（intent/receipt/lease/预算/outbox）——不能从正文重建；快照须与 projects.db 一致捕获。',
    },
    {
      assetClass: 'drafts-sessions',
      present: orisonDir === 1,
      counts: { orisonDir },
      rebuildPathway: 'not-rebuildable',
      note: '.orison/ 会话/草稿/artifacts 原始历史区——权威历史，不可派生重建。',
    },
    {
      assetClass: 'rebuildable-derived',
      present:
        worldSlices + worldGenerationsPublished + worldGenerationsFailed + chapterSummaries > 0,
      counts: { worldSlices, worldGenerationsPublished, worldGenerationsFailed, chapterSummaries },
      rebuildPathway: 'world-backfill',
      note: 'closure_world_slice/patch(derived)/closure_world_generation/closure_chapter_summary 可由正文经缺口重提（planWorldBackfillGaps→backfillWorldStateGaps + 摘要重建）再生成。',
    },
    {
      assetClass: 'rebuildable-derived',
      present: materialChunks > 0,
      counts: { materialChunks },
      rebuildPathway: 'material-reindex',
      note: "closure_entry source_kind='material' 行可由登记材料重索引（reindexMaterial 面）重建。",
    },
    {
      assetClass: 'rebuildable-derived',
      present: chapterChunks > 0,
      counts: { chapterChunks },
      rebuildPathway: 'chapter-chunk-reindex',
      note: "closure_entry source_kind='chapter' 行可由章正文重建。",
    },
    {
      assetClass: 'rebuildable-derived',
      present: mentions > 0,
      counts: { mentions },
      rebuildPathway: 'mention-rebuild',
      note: 'closure_mention 账行可由正文重收（upsertEpisodeMentions 面）重建。',
    },
    {
      assetClass: 'rebuildable-derived',
      present: observations > 0,
      counts: { observations },
      rebuildPathway: 'observation-reconcile',
      note: 'closure_source_observation 观察账可由重开对账（reconcileProjectSources）全量重建。',
    },
  ];

  const scenarioNotes = [RECOVERY_CONSISTENT_BACKUP_NOTE];
  const machineRowsTotal =
    materialRegistryRows +
    worldSlices +
    worldGenerationsPublished +
    worldGenerationsFailed +
    chapterSummaries +
    materialChunks +
    chapterChunks +
    mentions +
    observations;
  if (machineRowsTotal === 0 && chapterFiles.length > 0) {
    scenarioNotes.push(
      '仅文件迁机形态：项目已注册且有章正文，但机器 DB 无本项目登记/派生行——人工策展元数据不随文件迁移；复制为新作品需新身份 + 引用重映射（F1），恢复清单按人工数据缺失如实呈现。',
    );
  }
  if (deletePendingRows > 0) {
    scenarioNotes.push(
      `存在 ${deletePendingRows} 条 delete-pending 材料行：重开 start sweep 补偿删除（S7）；迁移快照勿把挂起行当完成态。`,
    );
  }

  return {
    inspectedAtMs: Date.now(),
    work,
    projectPath: path.resolve(projectPath),
    assets,
    scenarioNotes,
  };
}

/** Strict original-file inventory. Canonical writer parsers determine identity below;
 * unlike the best-effort indexing scanners, an unreadable/aliased input fails capture.
 * Only an absent optional root is empty. This observation is not an atomic snapshot. */
function* originalMarkdownInputs(
  root: string,
  options?: { excludeTopLevelDirNames?: ReadonlySet<string> },
): Generator<{ relativePath: string; bytes: Buffer }> {
  const absolute = path.resolve(root);
  const reject = (reason: string): never => {
    throw new SourceObserverError(`original-input/${reason}: ${absolute}`);
  };
  const assertAncestors = () => {
    const filesystemRoot = path.parse(absolute).root;
    let current = filesystemRoot;
    for (const part of path
      .relative(filesystemRoot, path.dirname(absolute))
      .split(path.sep)
      .filter(Boolean)) {
      current = path.join(current, part);
      let stat;
      try {
        stat = lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      if (stat.isSymbolicLink()) reject('unsupported-ancestor-alias');
      if (!stat.isDirectory()) reject('ancestor-not-directory');
      if (path.relative(current, realpathSync(current)) !== '') reject('aliased-ancestor');
    }
  };
  assertAncestors();
  try {
    lstatSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      assertAncestors();
      return;
    }
    throw error;
  }
  // Do not follow a root alias (including an aliased ancestor) into another library.
  const canonical = realpathSync(absolute);
  if (path.relative(absolute, canonical) !== '') reject('aliased-root');
  const within = (target: string) => {
    const rel = path.relative(canonical, realpathSync(target));
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`))
      reject('escaped-path');
  };
  const sameFileVersion = (a: BigIntStats, b: BigIntStats) =>
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs;
  function* visit(
    target: string,
    depth: number,
  ): Generator<{ relativePath: string; bytes: Buffer }> {
    const inspected = lstatSync(target, { bigint: true });
    if (inspected.isSymbolicLink()) reject('unsupported-alias');
    within(target);
    if (inspected.isDirectory()) {
      for (const name of readdirSync(target).sort()) {
        if (
          isMacosSystemJunkName(name) ||
          (depth === 0 && options?.excludeTopLevelDirNames?.has(name))
        )
          continue;
        yield* visit(path.join(target, name), depth + 1);
      }
      return;
    }
    if (!inspected.isFile()) reject('unsupported-file');
    if (!target.toLowerCase().endsWith('.md')) return;
    const fd = openSync(target, 'r');
    let bytes: Buffer;
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== inspected.dev || opened.ino !== inspected.ino)
        reject('file-replaced');
      if (!sameFileVersion(inspected, opened)) reject('file-changed-during-read');
      within(target);
      bytes = readFileSync(fd);
      const afterFd = fstatSync(fd, { bigint: true });
      const after = lstatSync(target, { bigint: true });
      if (after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino)
        reject('file-replaced');
      if (!sameFileVersion(opened, afterFd) || !sameFileVersion(opened, after))
        reject('file-changed-during-read');
      within(target);
    } finally {
      closeSync(fd);
    }
    // Close before yielding. The caller parses/hashes this file before traversal
    // reads another; complete library buffers are never accumulated here.
    yield { relativePath: path.relative(absolute, target).split(path.sep).join('/'), bytes };
  }
  if (!lstatSync(absolute).isDirectory()) reject('root-not-directory');
  yield* visit(absolute, 0);
}

function captureWorkOriginalInputs(
  projectPath: string,
  registryId: string,
): WorkOriginalVectorInput[] {
  const inputs: WorkOriginalVectorInput[] = [];
  const settingIds = new Set<string>();
  for (const file of originalMarkdownInputs(path.join(projectPath, 'settings'))) {
    const { frontmatter } = parseSettingMd(file.bytes.toString('utf8'));
    const settingId = deriveSettingId(path.posix.basename(file.relativePath), frontmatter);
    if (!settingId || settingIds.has(settingId)) {
      console.warn(
        settingId
          ? '[sourceObserver] skipping duplicate setting card filename/id during project scan'
          : '[sourceObserver] skipping setting markdown with empty settingId during project scan',
        {
          projectPath,
          ...(settingId ? { settingId } : {}),
          relativePath: `settings/${file.relativePath}`,
        },
      );
      continue;
    }
    settingIds.add(settingId);
    inputs.push(
      workOriginalVectorInputSchema.parse({
        kind: 'setting-markdown',
        settingId,
        relativePath: `settings/${file.relativePath}`,
        sha256: createHash('sha256').update(file.bytes).digest('hex'),
      }),
    );
  }
  for (const asset of listAssets(registryId).sort((a, b) => a.assetId.localeCompare(b.assetId))) {
    // Fixed key order, original manual metadata/file association only. Pixels and
    // generated vector/model columns are not textual inputs or substitutes for backup.
    const original = {
      assetId: asset.assetId,
      projectId: asset.projectId,
      assetType: asset.assetType,
      assetName: asset.assetName,
      assetGroup: asset.assetGroup,
      assetStatus: asset.assetStatus,
      relativePath: asset.relativePath,
      sourceTaskId: asset.sourceTaskId ?? null,
      summary: asset.summary ?? null,
    };
    inputs.push(
      workOriginalVectorInputSchema.parse({
        kind: 'asset-metadata',
        assetId: asset.assetId,
        version: asset.version,
        fingerprint: createHash('sha256').update(JSON.stringify(original)).digest('hex'),
      }),
    );
  }
  return inputs;
}

const BUNDLED_CRAFT_KB_LOCALES_EXCLUDE: ReadonlySet<string> = new Set(['locales']);

function captureGlobalOriginalInputs(): GlobalOriginalVectorInput[] {
  const inputs: GlobalOriginalVectorInput[] = [];
  // The writer's best-effort resolver returns null for a dangling/inaccessible
  // candidate too. Strict capture must inspect that same canonical candidate so
  // an existing unavailable alias cannot masquerade as an absent optional root.
  const bundled =
    getCraftKbBundledDir() ??
    (process.resourcesPath ? path.join(process.resourcesPath, 'craft-kb') : null);
  const roots = [
    ...(bundled === null ? [] : [{ sourceKind: 'bundled' as const, root: bundled }]),
    { sourceKind: 'user' as const, root: getCraftKbUserDir() },
  ];
  for (const { sourceKind, root } of roots) {
    const craftIds = new Set<string>();
    const excludeTopLevelDirNames =
      sourceKind === 'bundled' ? BUNDLED_CRAFT_KB_LOCALES_EXCLUDE : undefined;
    for (const file of originalMarkdownInputs(root, { excludeTopLevelDirNames })) {
      const { frontmatter } = parseCraftMd(file.bytes.toString('utf8'));
      const craftId = deriveCraftId(path.posix.basename(file.relativePath), frontmatter);
      if (!craftId || craftIds.has(craftId))
        throw new SourceObserverError('original-input/ambiguous-craft-id');
      craftIds.add(craftId);
      // Both originals survive a user-over-bundled override; sourceKind/path disambiguate.
      inputs.push(
        globalOriginalVectorInputSchema.parse({
          kind: 'craft-document',
          craftId,
          sourceKind,
          relativePath: file.relativePath,
          sha256: createHash('sha256').update(file.bytes).digest('hex'),
        }),
      );
    }
  }
  const cards = getDb()
    .prepare('SELECT card_id FROM closure_craft_card ORDER BY card_id')
    .all() as Array<{ card_id: string }>;
  for (const row of cards) {
    const card = getCraftCard(row.card_id);
    if (card === null)
      throw new SourceObserverError(`original-input/craft-card-unreadable: ${row.card_id}`);
    // Canonical repository/schema record includes teachings/provenance/review state,
    // never derived embedding metadata. Enumeration does not promote retrieval status.
    inputs.push(
      globalOriginalVectorInputSchema.parse({
        kind: 'craft-card',
        cardId: card.cardId,
        status: card.status,
        fingerprint: createHash('sha256').update(JSON.stringify(card)).digest('hex'),
      }),
    );
  }
  return inputs;
}

/**
 * S9/ACS8：单作品固定来源清单（导出快照 + 向量任务全来源枚举的消费面）。锁感知：
 * 持锁复用（写面 caller），未持锁则 withProjectLock 内构建（导出前固定快照与保存边界同锁序）。
 *
 * **fail-closed**：任一来源活读失败（章读失败/材料行消失/字段不支持）→ 整清单类型化失败，
 * 不静默缺章——「失败不输出旧文冒充最新」的清单面语义。成功后清单不因拍了就永远真：
 * 消费方经 validateExpectedSources(清单 refs) 复核真伪（capturedAtMs 只冻结捕获时点）。
 */
export async function captureWorkSourceManifest(
  projectPath: string,
): Promise<WorkSourceManifest | { error: string; message: string }> {
  const build = (): WorkSourceManifest | { error: string; message: string } => {
    const resolved = resolveProjectSource(projectPath);
    if (!resolved.ok) return { error: resolved.errorKind, message: resolved.message };
    const { identity: work } = resolved;

    const requireRef = (
      identity: SourceRefIdentity,
    ): SourceRef | { error: string; message: string } => {
      const observed = observeSourceLive(projectPath, identity);
      if (!observed.ok) return { error: observed.errorKind, message: observed.message };
      return observed.observation.ref;
    };

    const projectDocument = requireRef({
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    if ('error' in projectDocument) return projectDocument;

    let chapterFiles: string[];
    try {
      chapterFiles = readdirSync(path.join(projectPath, CHAPTERS_DIR)).filter(
        (name) => !isMacosSystemJunkName(name) && name.endsWith('.md'),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT')
        return { error: 'read-failed', message: `chapters dir unreadable: ${code ?? 'unknown'}` };
      chapterFiles = [];
    }
    const chapters: SourceRef[] = [];
    for (const file of chapterFiles) {
      // CR-10-17-source-lifecycle-integrity-11：空 stem（`.md` 文件名）非合法 sourceId——
      // fail-closed 类型化失败点名，不静默缺章（清单面语义）。
      const stem = file.slice(0, -3);
      if (stem === '') {
        return {
          error: 'read-failed',
          message: `chapter file with empty stem (named ".md") is not a valid sourceId: ${path.join(projectPath, CHAPTERS_DIR, file)}`,
        };
      }
      const ref = requireRef({ work, domain: 'chapter-file', sourceId: stem });
      if ('error' in ref) return ref;
      chapters.push(ref);
    }

    const creativeFields: SourceRef[] = [];
    for (const field of creativeFieldKeys) {
      const ref = requireRef({ work, domain: 'creative-field', sourceId: field });
      if ('error' in ref) return ref;
      creativeFields.push(ref);
    }

    const materials: SourceRef[] = [];
    const materialRows = getDb()
      .prepare(
        "SELECT material_id FROM closure_material WHERE scope = 'project' AND project_id = ?",
      )
      .all(work.registryId) as Array<{ material_id: string }>;
    for (const row of materialRows) {
      const ref = requireRef({ work, domain: 'material', sourceId: row.material_id });
      if ('error' in ref) return ref;
      materials.push(ref);
    }

    const chapterSummaries: SourceRef[] = [];
    const summaryRows = getDb()
      .prepare(
        'SELECT episode_id FROM closure_chapter_summary WHERE project_id = ? ORDER BY episode_id',
      )
      .all(work.registryId) as Array<{ episode_id: string }>;
    for (const row of summaryRows) {
      const ref = requireRef({ work, domain: 'chapter-summary', sourceId: row.episode_id });
      if ('error' in ref) return ref;
      // A legacy placeholder is readable/unverified, never unchanged-content proof
      // for a new manifest or its restore consumer. Preserve its existing clocks.
      if (ref.contentHash === undefined)
        return {
          error: 'read-failed',
          message: `chapter-summary content proof unavailable: ${row.episode_id}`,
        };
      chapterSummaries.push(ref);
    }

    const worldGenerations: SourceRef[] = (
      getDb()
        .prepare(
          "SELECT episode_id, MAX(generation) AS generation FROM closure_world_generation WHERE project_id = ? AND status = 'published' GROUP BY episode_id ORDER BY episode_id",
        )
        .all(work.registryId) as Array<{ episode_id: string; generation: number }>
    ).map(
      (row): SourceRef => ({
        work,
        domain: 'world-generation',
        sourceId: row.episode_id,
        clock: 'source-generation',
        revision: `${row.generation}:published`,
        locator: { kind: 'world-generation', key: `${row.episode_id}#${row.generation}` },
      }),
    );

    let originalVectorInputs: WorkOriginalVectorInput[];
    try {
      originalVectorInputs = captureWorkOriginalInputs(projectPath, work.registryId);
    } catch (error) {
      return {
        error: 'read-failed',
        message: `original vector inputs unreadable: ${String(error)}`,
      };
    }
    return {
      capturedAtMs: Date.now(),
      work,
      projectPath: path.resolve(projectPath),
      projectDocument,
      chapters,
      creativeFields,
      materials,
      worldGenerations,
      chapterSummaries,
      originalVectorInputs,
    };
  };
  return isProjectLockHeld(projectPath) ? build() : await withProjectLock(projectPath, build);
}

/**
 * S9/ACS8：全局车道来源清单（全局材料 + craft）。craft 行缺 content_hash（未蒸馏/legacy）→
 * 无版本绑定 bare ref 如实列入（无 clock/revision 对）——消费方按缺时钟族处理，不伪造修订。
 * 直接行构造而非 observeSourceLive：活读对缺哈希 craft 是类型化 read-failed（观察面诚实挂起），
 * 枚举面语义不同——列存在性即入清单，版本绑定有则带。
 */
export function captureGlobalLaneSourceManifest(): GlobalLaneSourceManifest {
  const db = getDb();
  const ownerBinding = currentGlobalMaterialOwnerBinding();
  const materials = (
    db
      .prepare(
        'SELECT material_id, content_hash FROM closure_material WHERE scope = ? ORDER BY material_id',
      )
      .all('global') as Array<{ material_id: string; content_hash: string }>
  ).map(
    (row): SourceRef => ({
      work: { namespace: 'global' },
      domain: 'material',
      sourceId: row.material_id,
      clock: 'material-content-hash',
      revision: row.content_hash,
      ...(ownerBinding === undefined ? {} : { globalMaterialOwner: ownerBinding }),
      locator: { kind: 'material', key: row.material_id },
    }),
  );
  const crafts = (
    db
      .prepare('SELECT craft_id, content_hash FROM closure_craft_entry ORDER BY craft_id')
      .all() as Array<{ craft_id: string; content_hash: string | null }>
  ).map((row): SourceRef => {
    if (row.content_hash === null || row.content_hash === '') {
      return { work: { namespace: 'global' }, domain: 'craft', sourceId: row.craft_id };
    }
    return {
      work: { namespace: 'global' },
      domain: 'craft',
      sourceId: row.craft_id,
      clock: 'craft-content-hash',
      revision: row.content_hash,
      locator: { kind: 'craft', key: row.craft_id },
    };
  });
  let originalVectorInputs: GlobalOriginalVectorInput[];
  try {
    originalVectorInputs = captureGlobalOriginalInputs();
  } catch (error) {
    throw new SourceObserverError(`original-input/read-failed: ${String(error)}`);
  }
  return { capturedAtMs: Date.now(), materials, crafts, originalVectorInputs };
}

/** INTERNAL observational composition of the existing producers, not an IPC,
 * registry authority, native permission or cross-file/DB atomic snapshot. */
export async function captureRegisteredSourceInputHandoff(): Promise<{
  capturedAtMs: number;
  status: 'captured' | 'partial';
  works: Array<
    { registryId: string; projectPath: string | null } & (
      | { status: 'captured'; manifest: WorkSourceManifest }
      | { status: 'unavailable'; error: string; message: string }
    )
  >;
  global:
    | { status: 'captured'; manifest: GlobalLaneSourceManifest }
    | { status: 'unavailable'; error: string; message: string };
}> {
  const works: Awaited<ReturnType<typeof captureRegisteredSourceInputHandoff>>['works'] = [];
  const registrations = listProjects();
  const registrationCurrent = (registration: (typeof registrations)[number]): boolean => {
    if (!registration.path) return false;
    const current = getProjectById(registration.projectId);
    const atPath = getProject(path.resolve(registration.path));
    return (
      current !== undefined &&
      current.deletedAt === undefined &&
      atPath?.deletedAt === undefined &&
      atPath?.projectId === registration.projectId &&
      current.localFingerprint === registration.localFingerprint &&
      path.resolve(current.path ?? current.localFingerprint) === path.resolve(registration.path)
    );
  };
  // Resolve all identities before any source enumeration/await. A copy with bad
  // original files still participates in work-ID ambiguity; no new registry authority.
  const identities = registrations.map((registration) => {
    if (!registration.path) return { ok: false as const, errorKind: 'read-failed' as const };
    if (!registrationCurrent(registration))
      return { ok: false as const, errorKind: 'identity-mismatch' as const };
    const resolved = resolveProjectWorkIdentity(registration.path);
    return resolved.ok && resolved.identity.registryId !== registration.projectId
      ? { ok: false as const, errorKind: 'identity-mismatch' as const }
      : resolved;
  });
  const workIds = new Map<string, number>();
  for (const resolved of identities)
    if (resolved.ok) {
      workIds.set(resolved.identity.workId, (workIds.get(resolved.identity.workId) ?? 0) + 1);
    }
  for (let index = 0; index < registrations.length; index += 1) {
    const registration = registrations[index],
      admitted = identities[index];
    const scope = { registryId: registration.projectId, projectPath: registration.path ?? null };
    if (!admitted.ok || !registration.path) {
      works.push({
        ...scope,
        status: 'unavailable',
        error: admitted.ok ? 'read-failed' : admitted.errorKind,
        message: 'registered work identity unavailable at enumeration',
      });
      continue;
    }
    if ((workIds.get(admitted.identity.workId) ?? 0) > 1) {
      works.push({
        ...scope,
        status: 'unavailable',
        error: 'identity-mismatch',
        message: `ambiguous copied workId: ${admitted.identity.workId}`,
      });
      continue;
    }
    try {
      const manifest = await captureWorkSourceManifest(registration.path);
      const current = resolveProjectWorkIdentity(registration.path);
      if (
        !registrationCurrent(registration) ||
        (current.ok &&
          (current.identity.registryId !== registration.projectId ||
            current.identity.workId !== admitted.identity.workId)) ||
        (!('error' in manifest) &&
          (manifest.work.namespace !== 'project' ||
            manifest.work.registryId !== registration.projectId ||
            manifest.work.workId !== admitted.identity.workId ||
            path.resolve(manifest.projectPath) !== path.resolve(registration.path)))
      ) {
        works.push({
          ...scope,
          status: 'unavailable',
          error: 'identity-mismatch',
          message: 'registration scope or work identity changed during capture',
        });
        continue;
      }
      if (!current.ok) {
        works.push({
          ...scope,
          status: 'unavailable',
          error: current.errorKind,
          message: 'work identity unavailable after capture',
        });
        continue;
      }
      works.push(
        'error' in manifest
          ? { ...scope, status: 'unavailable', ...manifest }
          : { ...scope, status: 'captured', manifest },
      );
    } catch (error) {
      works.push({ ...scope, status: 'unavailable', error: 'read-failed', message: String(error) });
    }
  }
  let global: Awaited<ReturnType<typeof captureRegisteredSourceInputHandoff>>['global'];
  try {
    global = { status: 'captured', manifest: captureGlobalLaneSourceManifest() };
  } catch (error) {
    global = { status: 'unavailable', error: 'read-failed', message: String(error) };
  }
  return {
    capturedAtMs: Date.now(),
    status:
      works.some((item) => item.status === 'unavailable') || global.status === 'unavailable'
        ? 'partial'
        : 'captured',
    works,
    global,
  };
}

// ── port 装配（task3/root 经注入 seam 消费；不新增执行权威）──

export const sourceLifecycleReadPort: SourceLifecycleReadPort = {
  observeSource: (input) => Promise.resolve(observeSourceLive(input.projectPath, input.identity)),
  validateExpectedSources,
  qualifySource,
  qualifyDerived,
};

export const sourceObserverPort: SourceObserverPort = {
  reportSourceObservation: (observation) => {
    reportSourceObservation(observation);
    return Promise.resolve();
  },
};
