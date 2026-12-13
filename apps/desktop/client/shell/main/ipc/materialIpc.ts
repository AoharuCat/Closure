import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  observeLocalMaterialSource,
  type LocalMaterialFileObservation,
} from '../runtime/piDurable/globalMaterialLocalOutcome';
import { withMaterialResourceAdmission } from '../db/materialIndexer';
/** 材料库管理面 IPC（11 invoke 通道 + material:changed 广播），含权威双轨、跨项目隔离与安全导入/删除。 */
import type { IpcMainInvokeEvent } from 'electron';
import { registerGuardedIpc } from '../security/guardedIpc';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  isShowcaseSandboxReadonlyError,
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
} from './showcaseExecutionPolicy';
import { canManageAuthorDualTrackProject } from './dualTrackShellHelpers';
import type { CapturedGlobalMaterialAuthorization } from '../runtime/piDurable/globalMaterialOwner';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { findDiskNameViolation } from '@closure/shared-contracts/fs/naming';
import type {
  GlobalMaterialLibraryStatus,
  GlobalMaterialLibraryInitializationResult,
  Material,
  MaterialChangedEvent,
  MaterialDeleteResult,
  MaterialDetail,
  MaterialImportedItem,
  MaterialImportRejectedItem,
  MaterialReingestResult,
  MaterialSummary,
  MaterialsImportOnlineResult,
  MaterialsImportResult,
  MaterialProvenancePatchInput,
  MaterialProvenancePatchResult,
  MaterialUpdateNameResult,
  OnlineSourceHit,
  MaterialOnlineCategory,
} from '@closure/shared-contracts';
import {
  MATERIAL_DESCRIPTION_MAX_CHARS,
  MATERIAL_NAME_MAX_CHARS,
  MATERIAL_ONLINE_CATEGORIES,
  derivedTranscriptMappingSchema,
  detectConservativeRatingScope,
  materialProvenanceSchema,
  transcriptRevisionSchema,
} from '@closure/shared-contracts';
import {
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
  consumeTransientFileGrant,
  consumeTransientFileGrantForPath,
  isDangerousExecutableExtension,
  isInternalProjectMetadataPath,
} from './pathGuard';
import {
  hasValidBufferMagicForExtension,
  isBinaryExecutableMagic,
  isSensitiveImportSource as isBaseSensitiveImportSource,
  type ImportFileBufferEntry,
} from './projectFileIpc';
import { cancelCraftDistillNativeOperation } from './toolHandlers/craftDistillPipeline';
import { getScopePrefs } from '../imageStudio/communityDictionaryDownloader';
import { snapshotToLocalHistory } from '../fs/localHistory';
import { getLogger } from '../logger';
import { getDb } from '../db';
import { getProject, getProjectById, listProjects } from '../db/projectRepository';
import {
  MATERIAL_ALLOWED_EXTENSIONS,
  MATERIAL_IMPORT_MAX_BATCH,
  MATERIAL_MAX_FILE_BYTES,
  materialIdFor,
  materialSourcePath,
} from './toolHandlers/materialIngest';
import {
  ONLINE_SOURCE_DIR,
  ONLINE_STEM_HASH_WIDTHS,
  categoryToProvenanceDefaults,
  fetchOnlinePageAsMarkdown,
  onlineFileNameFor,
  onlineStemForUrl,
  onlineTruncationNote,
  searchOnlineSourcesCore,
} from './toolHandlers/onlineMaterial';
import {
  captureGlobalMaterialAuthorizationForMainFrame,
  captureMaterialDeleteProof,
  deleteMaterialRows,
  derivedRelPathForMaterial,
  getGlobalMaterialsRoot,
  getMaterialRow,
  listMaterialRows,
  pendingDeletionSourcePathsForLane,
  qualifyMaterialSideUnlink,
  registerMaterial,
  prepareMaterialAuthorGeneration,
  relInMaterialsOfSourcePath,
  setMaterialDeletePending,
  type MaterialLane,
  type ResolvedLane,
} from '../db/materialIndexer';
import {
  deleteDeconProductsByMaterial,
  failDeconJobsByMaterialForCleanup,
  listDeconJobsByMaterial,
} from '../db/closure-decon';
import { cancelInflightDeconPipeline } from '../decon/deconInflight';
import { cancelDeconNativeOperation } from '../decon/deconNativeOperation';
import { sendMaterialChanged } from './materialNotify';
import {
  LOCAL_VIDEO_FORMATS,
  LOCAL_VIDEO_MAX_FILE_BYTES,
} from '@closure/shared-contracts/contracts/media-evidence';
import { cancelMaterialMediaOperations } from '../research/media/localMediaRuntime';

function allowedMaterialImportExtension(ext: string, scope: 'project' | 'global'): boolean {
  return (
    (MATERIAL_ALLOWED_EXTENSIONS as readonly string[]).includes(ext) ||
    (scope === 'project' && (LOCAL_VIDEO_FORMATS as readonly string[]).includes(ext.slice(1)))
  );
}

function materialSourceByteLimit(
  file: string,
  scope: 'project' | 'global',
  videoMaxBytes = LOCAL_VIDEO_MAX_FILE_BYTES,
): number {
  return scope === 'project' &&
    (LOCAL_VIDEO_FORMATS as readonly string[]).includes(path.extname(file).slice(1).toLowerCase())
    ? Math.min(videoMaxBytes, LOCAL_VIDEO_MAX_FILE_BYTES)
    : MATERIAL_MAX_FILE_BYTES;
}

// ── 入参宽容归一（mirror parseDocumentHandlers coerceInboxInput——renderer 传错形态是
//    预期输入而非攻击面；严校验在各 handler 内按字段判）──

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 在途拆解管线取消握手（CR-1）：材料的 running job 逐个经注册表置取消旗标（幂等——无在途 no-op）。 */
function cancelInflightDeconPipelinesForMaterial(materialId: string): void {
  try {
    for (const job of listDeconJobsByMaterial(materialId)) {
      if (job.status !== 'running') continue;
      cancelInflightDeconPipeline(job.jobId);
    }
  } catch (err) {
    getLogger().warn(
      { err: errMsg(err), materialId },
      'materials:delete decon inflight cancel failed - continuing (cost writeback sentinel is the backstop)',
    );
  }
}

function coerceScopeInput(raw: unknown): { scope?: 'project' | 'global'; projectId?: string } {
  if (raw === null || typeof raw !== 'object') return {};
  const { scope, projectId } = raw as { scope?: unknown; projectId?: unknown };
  return {
    scope: scope === 'project' || scope === 'global' ? scope : undefined,
    projectId: typeof projectId === 'string' && projectId.trim() ? projectId.trim() : undefined,
  };
}

function coerceMaterialIdInput(raw: unknown): { materialId?: string } {
  if (raw === null || typeof raw !== 'object') return {};
  const { materialId } = raw as { materialId?: unknown };
  return {
    materialId: typeof materialId === 'string' && materialId.trim() ? materialId.trim() : undefined,
  };
}

/** `materials:import-online` 入参归一（url/scope/category 三必填收窄；projectId/ratingScope 可选）。 */
function coerceOnlineImportInput(raw: unknown): {
  url: string;
  scope: 'project' | 'global';
  category: MaterialOnlineCategory;
  projectId?: string;
  ratingScope?: 'general' | 'adult_only';
} | null {
  if (raw === null || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  const url = typeof source.url === 'string' && source.url.trim() ? source.url.trim() : null;
  if (url === null) return null;
  const scope = source.scope === 'project' || source.scope === 'global' ? source.scope : null;
  if (scope === null) return null;
  const category = (MATERIAL_ONLINE_CATEGORIES as readonly string[]).includes(
    source.category as string,
  )
    ? (source.category as MaterialOnlineCategory)
    : null;
  if (category === null) return null;
  const projectId =
    typeof source.projectId === 'string' && source.projectId.trim()
      ? source.projectId.trim()
      : undefined;
  const ratingScope =
    source.ratingScope === 'general' || source.ratingScope === 'adult_only'
      ? source.ratingScope
      : undefined;
  return {
    url,
    scope,
    category,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(ratingScope !== undefined ? { ratingScope } : {}),
  };
}

// Single validation contract shared by handlers and pre-admission intake.
function prepareDeleteMaterialInput(rawInput: unknown) {
  const result = (():
    | { ok: false; error: 'invalid-input'; message: string }
    | { ok: true; materialId: string } => {
    const { materialId } = coerceMaterialIdInput(rawInput);
    if (materialId === undefined) {
      return { ok: false, error: 'invalid-input', message: '需要 materialId' };
    }
    return { ok: true, materialId };
  })();
  return result.ok ? { ok: true as const, value: result } : { ok: false as const, result };
}

function prepareImportMaterialsInput(rawInput: unknown) {
  const result = (():
    | { ok: false; error: 'invalid-input'; message: string }
    | {
        ok: true;
        input: {
          scope: 'global' | 'project';
          projectId?: string;
          absolutePaths: string[];
          buffers: ImportFileBufferEntry[];
          ratingScope?: 'general' | 'adult_only';
        };
      } => {
    const rec =
      rawInput !== null && typeof rawInput === 'object'
        ? (rawInput as Record<string, unknown>)
        : null;
    const coerced = coerceScopeInput(rawInput);
    const rawPaths = rec?.absolutePaths;
    const rawBuffers = rec?.buffers;
    const rawRating = rec?.ratingScope;
    if (rawRating !== undefined && rawRating !== 'general' && rawRating !== 'adult_only') {
      return { ok: false, error: 'invalid-input', message: 'ratingScope 须为 general|adult_only' };
    }
    const absolutePaths = Array.isArray(rawPaths)
      ? rawPaths.filter((p): p is string => typeof p === 'string')
      : [];
    const buffers = Array.isArray(rawBuffers)
      ? rawBuffers.filter(
          (b): b is ImportFileBufferEntry =>
            b !== null &&
            typeof b === 'object' &&
            typeof (b as ImportFileBufferEntry).name === 'string',
        )
      : [];
    if (coerced.scope === undefined || (absolutePaths.length === 0 && buffers.length === 0)) {
      return {
        ok: false,
        error: 'invalid-input',
        message: '需要 scope 与非空 absolutePaths 或 buffers',
      };
    }
    return {
      ok: true,
      input: {
        scope: coerced.scope,
        ...(coerced.projectId !== undefined ? { projectId: coerced.projectId } : {}),
        absolutePaths,
        buffers,
        ...(rawRating !== undefined ? { ratingScope: rawRating } : {}),
      },
    };
  })();
  return result.ok ? { ok: true as const, value: result } : { ok: false as const, result };
}

function prepareImportOnlineMaterialInput(rawInput: unknown) {
  const result = (():
    | { ok: false; error: 'invalid-input'; message: string }
    | { ok: true; input: NonNullable<ReturnType<typeof coerceOnlineImportInput>> } => {
    const rawRating =
      rawInput !== null && typeof rawInput === 'object'
        ? (rawInput as Record<string, unknown>).ratingScope
        : undefined;
    if (rawRating !== undefined && rawRating !== 'general' && rawRating !== 'adult_only') {
      return { ok: false, error: 'invalid-input', message: 'ratingScope 须为 general|adult_only' };
    }
    const input = coerceOnlineImportInput(rawInput);
    if (input === null) {
      return {
        ok: false,
        error: 'invalid-input',
        message: '需要 url、scope（project|global）与 category（四档类别）',
      };
    }
    if (input.scope === 'project' && input.projectId === undefined) {
      return { ok: false, error: 'invalid-input', message: '项目车道需要 projectId' };
    }
    return { ok: true, input };
  })();
  return result.ok ? { ok: true as const, value: result } : { ok: false as const, result };
}

function prepareUpdateNameInput(rawInput: unknown) {
  const result = (():
    | { ok: false; error: 'invalid-input'; message: string }
    | { ok: true; materialId: string; name: string } => {
    const coerced = coerceMaterialIdInput(rawInput);
    const rawName = (rawInput as { name?: unknown } | null)?.name;
    if (coerced.materialId === undefined || typeof rawName !== 'string') {
      return { ok: false, error: 'invalid-input', message: '需要 materialId 与 name 字符串' };
    }
    const materialId = coerced.materialId;
    const name = rawName.trim();
    if (name.length === 0) {
      return { ok: false, error: 'invalid-input', message: '标题不能为空' };
    }
    if (name.length > MATERIAL_NAME_MAX_CHARS) {
      return {
        ok: false,
        error: 'invalid-input',
        message: `标题长度超上限（>${MATERIAL_NAME_MAX_CHARS} 字）`,
      };
    }
    return { ok: true, materialId, name };
  })();
  return result.ok ? { ok: true as const, value: result } : { ok: false as const, result };
}

function prepareUpdateProvenanceInput(rawInput: unknown) {
  const result = (():
    | Extract<MaterialProvenancePatchResult, { ok: false }>
    | { ok: true; materialId: string; material: Material; provenance: Material['provenance'] } => {
    const coerced = coerceMaterialIdInput(rawInput);
    const rawPatch = (rawInput as { patch?: unknown } | null)?.patch;
    if (coerced.materialId === undefined || rawPatch === null || typeof rawPatch !== 'object') {
      return { ok: false, error: 'invalid-input', message: '需要 materialId 与 patch 对象' };
    }
    const materialId = coerced.materialId;

    // patch 归一（区分「缺省不动」与「null 清空」——in 判定是关键）。
    const source = rawPatch as Record<string, unknown>;
    const patch: MaterialProvenancePatchInput['patch'] = {};
    if ('medium' in source) {
      if (typeof source.medium !== 'string' || source.medium.trim().length === 0) {
        return { ok: false, error: 'invalid-patch', message: 'medium 须为非空字符串' };
      }
      patch.medium = source.medium.trim();
    }
    if ('tier' in source) {
      const tier = source.tier;
      if (
        tier !== 'original' &&
        tier !== 'community' &&
        tier !== 'criticism' &&
        tier !== 'unspecified'
      ) {
        return {
          ok: false,
          error: 'invalid-patch',
          message: 'tier 须为 original|community|criticism|unspecified',
        };
      }
      patch.tier = tier;
    }
    for (const field of ['author', 'lang', 'originDate', 'description'] as const) {
      if (!(field in source)) continue;
      const value = source[field];
      let normalized: string | null;
      if (value === null || value === '') {
        normalized = null; // 显式清空（空串归一 null——表单空输入语义）。
      } else if (typeof value === 'string') {
        normalized = value.trim() || null;
      } else {
        return { ok: false, error: 'invalid-patch', message: `${field} 须为字符串或 null` };
      }
      // 简介长度上限（单源常量校验，超限拒绝）
      if (
        field === 'description' &&
        normalized !== null &&
        normalized.length > MATERIAL_DESCRIPTION_MAX_CHARS
      ) {
        return {
          ok: false,
          error: 'invalid-input',
          message: `简介长度超上限（>${MATERIAL_DESCRIPTION_MAX_CHARS} 字）`,
        };
      }
      patch[field] = normalized;
    }

    const material = getMaterialRow(materialId);
    if (material === null) return { ok: false, error: 'not-found' };
    const nextProvenance = { ...material.provenance, ...patch };
    // schema 守形（medium 词表开放性/字段类型——IPC 边界校验后再落库）。
    const parsed = materialProvenanceSchema.safeParse(nextProvenance);
    if (!parsed.success) {
      return {
        ok: false,
        error: 'invalid-patch',
        message: parsed.error.issues.map((i) => i.message).join('; '),
      };
    }
    return { ok: true, materialId, material, provenance: parsed.data };
  })();
  return result.ok ? { ok: true as const, value: result } : { ok: false as const, result };
}

// ── 车道解析（登记行/入参两入口共用）──

interface ResolvedLaneRoot {
  lane: MaterialLane;
  /** materials 根绝对路径（拷贝/删除/派生路径解析基）。 */
  materialsRoot: string;
  /** project 车道项目根（history 快照基）；global 车道 = materials 根自身（快照落根下 .orison/history）。 */
  historyRoot: string;
  projectId: string | null;
}

/** 解析项目车道 projectDir 并做 assertSafePath；未注册或越界返回 null。 */
function resolveProjectLane(
  projectId: string,
  opts?: { writable?: boolean; operation?: 'write' | 'billing'; event?: IpcMainInvokeEvent },
): ResolvedLaneRoot | null {
  const record = getProjectById(projectId);
  const projectDir = record?.path;
  if (opts?.writable) {
    if (opts.operation === 'billing') {
      assertNotShowcaseSandboxBilling({ projectId, projectPath: projectDir, event: opts.event });
    } else {
      assertNotShowcaseSandboxWrite({ projectId, projectPath: projectDir, event: opts.event });
    }
  }
  if (typeof projectDir !== 'string' || projectDir.length === 0) return null;
  try {
    if (opts?.writable) {
      assertWritableSafePath(projectDir);
    } else {
      assertSafePath(projectDir);
    }
  } catch (err) {
    if (isShowcaseSandboxReadonlyError(err)) throw err;
    return null;
  }
  return {
    lane: { scope: 'project', projectDir },
    materialsRoot: path.join(projectDir, 'materials'),
    historyRoot: projectDir,
    projectId,
  };
}

/** 全局车道（~/.orison/materials/——机器级，无项目根；history 快照落根下 .orison/history）。 */
function resolveGlobalLane(): ResolvedLaneRoot {
  return {
    lane: { scope: 'global' },
    materialsRoot: getGlobalMaterialsRoot(),
    historyRoot: getGlobalMaterialsRoot(),
    projectId: null,
  };
}

function materialSourceHash(file: string, maxBytes: number): string {
  const fd = openSync(file, 'r');
  try {
    if (fstatSync(fd).size > maxBytes) throw new Error('pi operation: material-source-too-large');
    const hash = createHash('sha256'),
      buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const length = readSync(fd, buffer, 0, buffer.length, null);
      if (!length) break;
      total += length;
      if (total > maxBytes) throw new Error('pi operation: material-source-too-large');
      hash.update(buffer.subarray(0, length));
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

const activeMaterialAuthorActions = new Map<string, Set<(reason: string) => Promise<void>>>();

/** Snapshot the validated action and configured roles before any fetch/parse/queue await. */
function prepareMaterialAuthorIntake(
  resolved: ResolvedLaneRoot,
  inputPaths: readonly string[],
  sourceKey = '',
  globalCapture?: CapturedGlobalMaterialAuthorization,
  videoMaxBytes = LOCAL_VIDEO_MAX_FILE_BYTES,
  isBlockedSource: (resolvedPath: string) => boolean = isBaseSensitiveImportSource,
) {
  const sourceBudget = (file: string) =>
    materialSourceByteLimit(file, resolved.lane.scope, videoMaxBytes);
  const inputReads = materialInputReads(sourceBudget, isBlockedSource);
  const inputs = new Map<string, string>();
  const seenInputs = new Set<string>();
  for (const file of inputPaths) {
    if (seenInputs.has(file)) continue;
    seenInputs.add(file); // First capture is final for this action, even on failure.
    try {
      if (!path.isAbsolute(file) || isBlockedSource(file) || isBlockedSource(realpathSync(file)))
        continue;
      if (!allowedMaterialImportExtension(path.extname(file).toLowerCase(), resolved.lane.scope))
        continue;
      const info = statSync(file);
      if (!info.isFile() || info.size > sourceBudget(file)) continue;
      inputs.set(file, inputReads.hash(realpathSync.native(file), sourceBudget(file)));
    } catch {
      /* The existing per-item import gate reports inaccessible/rejected files. */
    }
  }
  const revisions: Record<string, string> = {};
  for (const [file, hash] of inputs)
    revisions[`input:${createHash('sha256').update(file).digest('hex')}`] = hash;
  if (sourceKey) revisions['author-source'] = sourceKey;
  const copied = new Map<string, string | LocalMaterialFileObservation>();
  let inputValidationFailure: { error: unknown } | undefined;
  let generate: ReturnType<typeof prepareMaterialAuthorGeneration>;
  try {
    generate = prepareMaterialAuthorGeneration(
      resolved.lane,
      `material:${createHash('sha256')
        .update(JSON.stringify([sourceKey, [...inputs]]))
        .digest('hex')}`,
      revisions,
      (ownedCopy?: string) => {
        if (inputValidationFailure) throw inputValidationFailure.error;
        try {
          validateMaterialInputBatch(inputs, inputReads.observe, isBlockedSource);
          for (const [file, hash] of copied) {
            // Only the active global copy is checked by registration against its
            // captured revision. All originals and other copied members stay here.
            if (file === ownedCopy) continue;
            assertWithinProject(resolved.materialsRoot, file);
            if (
              typeof hash === 'string'
                ? materialSourceHash(file, sourceBudget(file)) !== hash
                : JSON.stringify(
                    observeLocalMaterialSource(
                      resolved.materialsRoot,
                      path.relative(resolved.materialsRoot, file).split(path.sep).join('/'),
                    ),
                  ) !== JSON.stringify(hash)
            )
              throw new Error('pi operation: material-source-stale');
          }
        } catch (error) {
          // A caught parser error cannot revive an action whose source-current
          // guard already refused. This retains refusal only, never byte truth.
          inputValidationFailure = { error };
          throw error;
        }
      },
      globalCapture,
    );
  } catch (error) {
    try {
      inputReads.close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'material-author-preparation-and-close-failed', {
        cause: cleanup,
      });
    }
    throw error;
  }
  const releases: Array<() => void> = [];
  const generationFor = (rel: string) => {
    const file = path.join(resolved.materialsRoot, rel);
    assertWithinProject(resolved.materialsRoot, file);
    const cancel = (reason: string) => generate.cancel(reason);
    const actions = activeMaterialAuthorActions.get(file) ?? new Set();
    actions.add(cancel);
    activeMaterialAuthorActions.set(file, actions);
    releases.push(() => {
      actions.delete(cancel);
      if (actions.size === 0) activeMaterialAuthorActions.delete(file);
    });
    let sourceError: unknown;
    try {
      const observation =
        resolved.lane.scope === 'global'
          ? observeLocalMaterialSource(resolved.materialsRoot, rel)
          : undefined;
      if (observation?.kind === 'file' && observation.sizeBytes > sourceBudget(file)) {
        copied.set(file, observation); // Stat-only refusal guard, never a consumed hash or model revision.
      } else {
        const hash = materialSourceHash(file, sourceBudget(file));
        copied.set(file, hash);
        revisions[`material:${rel}`] = hash;
      }
    } catch (error) {
      sourceError = error;
    }
    const boundGenerate = (input: Parameters<typeof generate>[0]) => {
      if (sourceError !== undefined) throw sourceError;
      return generate({ ...input, requestKey: `${rel}:${input.requestKey ?? 'generate'}` });
    };
    const copyWitness = copied.get(file);
    const indexedCopy = resolved.lane.scope === 'global' && typeof copyWitness === 'string';
    return Object.assign(boundGenerate, {
      assertCurrent: generate.assertCurrent,
      assertSourceCurrent: () => generate.assertSourceCurrent(indexedCopy ? file : undefined),
      expectedSourceByteHash: indexedCopy ? `sha256:${copyWitness}` : undefined,
    });
  };
  // A later-readable file cannot acquire authority that initial capture lacked.
  generationFor.hasQualifiedInput = (file: string) => inputs.has(file);
  generationFor.capture = globalCapture;
  generationFor.release = () => {
    try {
      inputReads.close();
    } finally {
      for (const release of releases) release();
    }
  };
  generationFor.complete = (rel: string) => {
    copied.delete(path.join(resolved.materialsRoot, rel));
  };
  return generationFor;
}

// ── MaterialSummary 投影（materials:list 裁剪——剥 chapters/chunkSpans 大数组）──

function toSummary(m: Material): MaterialSummary {
  return {
    materialId: m.materialId,
    scope: m.scope,
    projectId: m.projectId,
    kind: m.kind,
    name: m.name,
    format: m.format,
    medium: m.provenance.medium,
    tier: m.provenance.tier,
    author: m.provenance.author,
    lang: m.provenance.lang,
    originDate: m.provenance.originDate,
    sourcePath: m.provenance.sourcePath,
    status: m.status,
    charCount: m.quality.charCount,
    chapterCount: m.chapters.length,
    chapterMethod: m.quality.chapterDetection.method,
    chapterConfidence: m.quality.chapterDetection.confidence,
    scanned: m.quality.scanned,
    nonUtf8: m.quality.nonUtf8,
    parseNotes: m.quality.parseNotes,
    ingestedAt: m.provenance.ingestedAt,
  };
}

// ── 单源导入源安全门（复用 projectFileIpc.isSensitiveImportSource + 拦截所有其他已登记项目目录）──

function isInsideOtherRegisteredProject(
  resolvedPath: string,
  allowedProjectId: string | null,
): boolean {
  const targetNorm = normalizeMaterialProjectPath(resolvedPath);
  let projects: ReturnType<typeof listProjects>;
  try {
    projects = listProjects();
  } catch {
    return false;
  }
  for (const p of projects) {
    if (!p.path) continue;
    if (allowedProjectId !== null && p.projectId === allowedProjectId) continue;
    const candidates = [p.path];
    try {
      candidates.push(realpathSync.native(p.path));
    } catch {
      /* ignore */
    }
    for (const dir of candidates) {
      const projNorm = normalizeMaterialProjectPath(dir);
      if (targetNorm === projNorm || targetNorm.startsWith(`${projNorm}/`)) return true;
    }
  }
  return false;
}

function createBlockedMaterialImportSourceGuard(
  allowedProjectId: string | null,
  allowedProjectDir?: string,
): (resolved: string) => boolean {
  return (resolved: string) =>
    isBaseSensitiveImportSource(resolved) ||
    isInsideOtherRegisteredProject(resolved, allowedProjectId) ||
    (allowedProjectDir !== undefined && isInternalProjectMetadataPath(resolved, allowedProjectDir));
}

function toMaterialImportBuffer(raw: unknown): Buffer | null {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  return null;
}

/** Observations live only in the current synchronous validation pass. */
interface MaterialInputObservation {
  readonly hash: string;
  qualifyName(): MaterialInputObservation;
  assertCurrent(): void;
}
function validateMaterialInputBatch(
  inputs: ReadonlyMap<string, string>,
  observeCurrent: (file: string) => MaterialInputObservation,
  isBlockedSource: (resolved: string) => boolean = isBaseSensitiveImportSource,
): void {
  const sensitive = isBlockedSource;
  const entries = (parent: string) => {
    try {
      return new Map(
        readdirSync(parent, { withFileTypes: true }).map((entry) => [
          entry.name,
          entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'link' : 'other',
        ]),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EACCES' && code !== 'EPERM') throw error;
      return undefined;
    }
  };
  const kindAt = (file: string) => {
    const info = lstatSync(file);
    return info.isFile() ? 'file' : info.isSymbolicLink() ? 'link' : 'other';
  };
  // An exact spelling has its own entry. A missing exact spelling is resolved
  // by the actual filesystem, preserving supported aliases without case folding.
  const kindOf = (kinds: ReturnType<typeof entries>, name: string, file: string) =>
    kinds?.get(name) ?? kindAt(file);
  const directoryIdentity = (parent: string) => {
    const info = lstatSync(parent, { bigint: true });
    if (!info.isDirectory() || info.ino <= 0n || info.birthtimeNs <= 0n)
      throw new Error('pi operation: material-input-stale');
    return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  };
  type SourceObservation = { current: MaterialInputObservation };
  const parents = new Map<
    string,
    {
      real: string;
      identity: string;
      kinds: ReturnType<typeof entries>;
      used: {
        name: string;
        file: string;
        kind: string;
        realSource: string;
        hash: string;
        source: SourceObservation;
      }[];
    }
  >();
  const observations = new Map<string, SourceObservation>();
  for (const [file, hash] of inputs) {
    const parent = path.dirname(file);
    let observed = parents.get(parent);
    if (!observed) {
      const real = realpathSync.native(parent),
        identity = directoryIdentity(real),
        kinds = entries(real);
      observed = { real, kinds, identity, used: [] };
      parents.set(parent, observed);
    }
    const name = path.basename(file),
      kind = kindOf(observed.kinds, name, file);
    if (kind !== 'file' && kind !== 'link') throw new Error('pi operation: material-input-stale');
    const realSource = kind === 'link' ? realpathSync.native(file) : path.join(observed.real, name);
    if (sensitive(realSource)) throw new Error('pi operation: material-input-stale');
    // Distinct input names can share one canonical source and retained handle.
    // Read it freshly once in THIS pass, while retaining every input's own seals.
    let source = observations.get(realSource);
    if (!source) {
      source = { current: observeCurrent(realSource) };
      observations.set(realSource, source);
    }
    observed.used.push({ name, file, kind, realSource, hash, source });
  }
  // Qualify each physical source once before comparing digests and sealing descriptors.
  for (const source of observations.values()) source.current = source.current.qualifyName();
  for (const observed of parents.values())
    for (const used of observed.used) {
      if (used.source.current.hash !== used.hash)
        throw new Error('pi operation: material-input-stale');
    }
  for (const [parent, observed] of parents) {
    if (
      realpathSync.native(parent) !== observed.real ||
      directoryIdentity(observed.real) !== observed.identity
    )
      throw new Error('pi operation: material-input-stale');
    const current = entries(observed.real);
    for (const used of observed.used) {
      const kind = kindOf(current, used.name, used.file);
      if (
        kind !== used.kind ||
        (kind === 'link' && realpathSync.native(used.file) !== used.realSource)
      )
        throw new Error('pi operation: material-input-stale');
    }
  }
  // Actual retained objects: identity, size, mtime, ctime and link count, after
  // ALL reads/name checks. This is a finite OS observation, not atomic isolation.
  for (const source of observations.values()) source.current.assertCurrent();
}

/** Retain safe handles, never successful observations. Initial capture seals
 * immediately; batch observations are sealed only within that synchronous pass. */
function materialInputReads(
  fallbackMaxBytes: (file: string) => number,
  isBlockedSource: (resolved: string) => boolean = isBaseSensitiveImportSource,
) {
  type Identity = Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>;
  const sameFile = (a: Identity, b: Identity) =>
    a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
  const sameRevision = (a: BigIntStats, b: BigIntStats) =>
    sameFile(a, b) &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.nlink === b.nlink;
  const handles = new Map<string, { fd: number; identity: Identity }>();
  const byteLimits = new Map<string, number>();
  const buffer = Buffer.allocUnsafe(64 * 1024);
  function observe(file: string, canReopen = true): MaterialInputObservation {
    let held = handles.get(file);
    const retained = held !== undefined;
    const current = held ? fstatSync(held.fd, { bigint: true }) : lstatSync(file, { bigint: true });
    const limit = byteLimits.get(file) ?? fallbackMaxBytes(file);
    if (
      !current.isFile() ||
      current.ino <= 0n ||
      current.birthtimeNs <= 0n ||
      current.size > BigInt(limit) ||
      (held && !sameFile(held.identity, current))
    )
      throw new Error('pi operation: material-input-stale');
    if (!held) {
      if (isBlockedSource(realpathSync.native(file)))
        throw new Error('pi operation: material-input-stale');
      const named = lstatSync(file, { bigint: true });
      if (!named.isFile() || !sameRevision(current, named))
        throw new Error('pi operation: material-input-stale');
      const fd = openSync(file, 'r');
      try {
        const actual = fstatSync(fd, { bigint: true });
        if (!actual.isFile() || !sameRevision(actual, current))
          throw new Error('pi operation: material-input-stale');
        held = {
          fd,
          identity: { dev: actual.dev, ino: actual.ino, birthtimeNs: actual.birthtimeNs },
        };
        handles.set(file, held);
      } catch (error) {
        closeSync(fd);
        throw error;
      }
    }
    const opened = held,
      hash = createHash('sha256');
    let position = 0;
    while (position < Number(current.size)) {
      const length = readSync(
        opened.fd,
        buffer,
        0,
        Math.min(buffer.length, Number(current.size) - position),
        position,
      );
      if (!length) throw new Error('pi operation: material-input-stale');
      hash.update(buffer.subarray(0, length));
      position += length;
    }
    const digest = hash.digest('hex');
    const assertCurrent = () => {
      const actual = fstatSync(opened.fd, { bigint: true });
      if (!actual.isFile() || !sameRevision(current, actual))
        throw new Error('pi operation: material-input-stale');
    };
    const observation: MaterialInputObservation = {
      hash: digest,
      assertCurrent,
      qualifyName() {
        const named = lstatSync(file, { bigint: true });
        if (named.isFile() && sameFile(opened.identity, named)) {
          if (!sameRevision(current, named)) throw new Error('pi operation: material-input-stale');
          return observation;
        }
        // Name mismatch must not bless a change to the captured object during this pass.
        assertCurrent();
        if (!retained || !canReopen || !named.isFile())
          throw new Error('pi operation: material-input-stale');
        // A replacement predating this pass may be fully qualified once. Its
        // bytes and identity are never inferred from the previously read file.
        closeSync(opened.fd);
        handles.delete(file);
        return observe(file, false).qualifyName();
      },
    };
    return observation;
  }
  return {
    observe(file: string) {
      return observe(file);
    },
    hash(file: string, maxBytes: number): string {
      byteLimits.set(file, Math.min(byteLimits.get(file) ?? maxBytes, maxBytes));
      const actual = observe(file).qualifyName();
      actual.assertCurrent();
      return actual.hash;
    },
    close(): void {
      const errors: unknown[] = [];
      for (const { fd } of handles.values()) {
        try {
          closeSync(fd);
        } catch (error) {
          errors.push(error);
        }
      }
      handles.clear();
      byteLimits.clear();
      if (errors.length) throw new AggregateError(errors, 'material-input-read-close-failed');
    },
  };
}

/** uniquePath + 挂起路径避让（Windows 大小写折叠比较保留集）。 */
function uniquePathAvoidingPending(
  dir: string,
  name: string,
  reserved: ReadonlySet<string>,
): string {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  const reservedFolded = new Set([...reserved].map((p) => p.toLowerCase()));
  let candidateName = name;
  let i = 1;
  while (
    reservedFolded.has(candidateName.toLowerCase()) ||
    existsSync(path.join(dir, candidateName))
  ) {
    candidateName = `${stem}-${i}${ext}`;
    i += 1;
    if (i > 10_000) return uniquePath(dir, name);
  }
  return path.join(dir, candidateName);
}

function uniquePath(dir: string, name: string): string {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = path.join(dir, name);
  let i = 1;
  while (existsSync(candidate)) {
    candidate = path.join(dir, `${stem}-${i}${ext}`);
    i += 1;
  }
  return candidate;
}

const LOCAL_HISTORY_TEXT_EXT_RE = /\.(md|txt|text|ya?ml)$/i;
const HISTORY_KEEP_PER_FILE = 20;

/** 二进制原件删除快照（原字节拷贝进 `<root>/.orison/history/<rel>/<stamp>.<ext>`，best-effort）。 */
function snapshotBinaryToLocalHistory(historyRoot: string, abs: string): void {
  try {
    const resolved = path.resolve(abs);
    const rel = path.relative(path.resolve(historyRoot), resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const stat = statSync(resolved);
    if (!stat.isFile() || stat.size > materialSourceByteLimit(abs, 'project')) return;
    const orisonDir = path.join(historyRoot, WORKSPACE_DIRECTORY_NAME);
    const ignorePath = path.join(orisonDir, '.gitignore');
    if (!existsSync(ignorePath)) atomicWriteFileSync(ignorePath, '*\n', 'utf-8');
    const destDir = path.join(orisonDir, 'history', rel);
    mkdirSync(destDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    copyFileSync(resolved, path.join(destDir, `${stamp}${path.extname(resolved)}`));
    const all = readdirSync(destDir).sort();
    for (const name of all.slice(0, Math.max(0, all.length - HISTORY_KEEP_PER_FILE))) {
      try {
        rmSync(path.join(destDir, name), { force: true });
      } catch {
        /* best effort */
      }
    }
  } catch {
    /* best effort */
  }
}

/** 同 stem 异扩展冲突判定（派生 .md 镜像同路径互覆写，宁拒勿覆）。 */
function stemConflictsInLane(
  materialsRoot: string,
  stemLower: string,
  ext: string,
  batchStems: ReadonlyMap<string, string>,
): boolean {
  const prior = batchStems.get(stemLower);
  if (prior !== undefined && prior !== ext) return true;
  for (const other of MATERIAL_ALLOWED_EXTENSIONS) {
    if (other !== ext && existsSync(path.join(materialsRoot, `${stemLower}${other}`))) return true;
  }
  return false;
}

// ── IPC 工厂（deps 注入，零网络可测——mirror createInboxAttachmentIpc）──

const MAX_TRANSCRIPT_ARTIFACT_BYTES = 16 * 1024 * 1024;

function readSafeMaterialArtifactJson(
  materialsRoot: string,
  relArtifact: string,
): { found: boolean; data: unknown } {
  const trimmed = relArtifact.trim().replace(/\\/g, '/');
  if (
    !trimmed ||
    /^(?:[a-zA-Z]:|\/)/.test(trimmed) ||
    trimmed.split('/').some((p) => p === '..' || p === '.' || p === '')
  ) {
    return { found: true, data: null };
  }
  const abs = path.resolve(materialsRoot, trimmed);
  try {
    assertWithinProject(materialsRoot, abs);
    const st = lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_TRANSCRIPT_ARTIFACT_BYTES)
      return { found: true, data: null };
    const realRoot = realpathSync(materialsRoot);
    const realAbs = realpathSync(abs);
    assertWithinProject(realRoot, realAbs);
    return { found: true, data: JSON.parse(readFileSync(realAbs, 'utf8')) };
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { found: false, data: null }
      : { found: true, data: null };
  }
}

function readTranscriptMappingDataForMaterial(
  materialsRoot: string,
  material: Material,
): Record<string, unknown> | null | undefined {
  const te = material.quality?.transcriptEvidence;
  if (!te?.mappingArtifact) return undefined;
  const mappingRes = readSafeMaterialArtifactJson(materialsRoot, te.mappingArtifact);
  if (!mappingRes.found || mappingRes.data === null) return null;
  const parsedMapping = derivedTranscriptMappingSchema.safeParse(mappingRes.data);
  if (
    !parsedMapping.success ||
    parsedMapping.data.transcriptRevisionId !== te.transcriptRevisionId ||
    parsedMapping.data.derivedHash !== te.derivedHash
  ) {
    return null;
  }
  if (!te.rawArtifact) return null;
  const rawRes = readSafeMaterialArtifactJson(materialsRoot, te.rawArtifact);
  if (!rawRes.found || rawRes.data === null) return null;
  const parsedRaw = transcriptRevisionSchema.safeParse(rawRes.data);
  if (
    !parsedRaw.success ||
    parsedRaw.data.revisionId !== te.transcriptRevisionId ||
    parsedRaw.data.sourceByteHash !== te.sourceByteHash ||
    parsedRaw.data.transcriptHash !== te.transcriptHash
  ) {
    return null;
  }
  return {
    ...parsedMapping.data,
    calibrated: parsedRaw.data.calibrated,
    cueIds: parsedRaw.data.cues.map((c) => c.cueId),
  };
}

export type MaterialDetailWithTranscriptMapping = MaterialDetail & {
  transcriptMappingData?: Record<string, unknown> | null;
};

export interface MaterialIpcHandlers {
  getGlobalMaterialLibraryStatus(): Promise<GlobalMaterialLibraryStatus>;
  initializeGlobalMaterialLibrary(raw: unknown): Promise<GlobalMaterialLibraryInitializationResult>;
  listMaterials(rawInput: unknown): Promise<MaterialSummary[]>;
  getMaterial(rawInput: unknown): Promise<MaterialDetailWithTranscriptMapping | null>;
  deleteMaterial(rawInput: unknown): Promise<MaterialDeleteResult>;
  reingestMaterial(rawInput: unknown): Promise<MaterialReingestResult>;
  importMaterials(rawInput: unknown): Promise<MaterialsImportResult>;
  updateProvenance(rawInput: unknown): Promise<MaterialProvenancePatchResult>;
  updateName(rawInput: unknown): Promise<MaterialUpdateNameResult>;
  /** E10.4 W2：在线拉取导入（拉取/落盘/登记 + 失败分类六档，design §1.1）。 */
  importOnlineMaterial(rawInput: unknown): Promise<MaterialsImportOnlineResult>;
  /** E10.4 W2：关键词发现（web+wiki 并发合并去重，零 LLM，design §1.2）。 */
  searchOnlineSources(rawInput: unknown): Promise<OnlineSourceHit[]>;
}

export interface MaterialIpcDeps {
  media?: Pick<
    import('../db/materialIndexer').MaterialIndexerDeps,
    'mediaExecutables' | 'mediaLimits' | 'mediaSignal'
  >;
  readonly getGlobalLibraryStatus?: (event: IpcMainInvokeEvent) => GlobalMaterialLibraryStatus;
  readonly initializeLegacyGlobalLibrary?: (
    event: IpcMainInvokeEvent,
    snapshotKey: string,
  ) => Promise<void>;
  event?: IpcMainInvokeEvent;
  /** Synchronously captures this author before returning its pending native open. */
  initializeGlobalOwner?: (event: IpcMainInvokeEvent) => Promise<() => void>;
  /** Main-only parser consumer; global production uses the existing local kernel with no model or endpoint grant. */
  parse?: import('../db/materialIndexer').MaterialIndexerDeps['parse'];
  /** 广播面（默认 sendMaterialChanged；测试 spy 注入）。 */
  notify?: (event: MaterialChangedEvent) => void;
}

async function initializeLegacyLibrary(
  deps: MaterialIpcDeps,
  raw: unknown,
): Promise<GlobalMaterialLibraryInitializationResult> {
  const input = raw as { snapshotKey?: unknown } | null;
  if (
    typeof input?.snapshotKey !== 'string' ||
    !input.snapshotKey ||
    deps.event === undefined ||
    deps.initializeLegacyGlobalLibrary === undefined
  ) {
    return {
      ok: false as const,
      error: 'not-initializable' as const,
      message: 'global-material-legacy-not-initializable',
    };
  }
  try {
    await deps.initializeLegacyGlobalLibrary(deps.event, input.snapshotKey);
    return { ok: true as const };
  } catch (error) {
    const message = errMsg(error);
    const code = message.includes('global-material-legacy-stale-preview')
      ? ('stale-preview' as const)
      : message.startsWith('global-material-legacy-')
        ? ('not-initializable' as const)
        : ('initialization-failed' as const);
    return { ok: false as const, error: code, message };
  }
}

function normalizeMaterialProjectPath(rawPath: string): string {
  const folded = foldPathForDenyOrKey(path.resolve(rawPath.trim()));
  return /^[a-z]:/i.test(folded) ? folded.toLowerCase() : folded;
}

function resolveMaterialProjectByPath(
  projectPath: string,
): { projectId: string; path: string } | null {
  const trimmed = projectPath.trim();
  if (!trimmed) return null;
  const resolved = path.resolve(trimmed);
  try {
    const direct = [getProject(trimmed), getProject(resolved)].find((p) => p && !p.deletedAt);
    if (direct) return { projectId: direct.projectId, path: direct.path ?? resolved };
    const targetKey = normalizeMaterialProjectPath(resolved);
    const matched = listProjects().find(
      (p) => !p.deletedAt && p.path && normalizeMaterialProjectPath(p.path) === targetKey,
    );
    return matched ? { projectId: matched.projectId, path: matched.path ?? resolved } : null;
  } catch {
    return null;
  }
}

function readGlobalMaterialAllowAdult(): boolean {
  try {
    return getScopePrefs().includeLocalAdultRail === true;
  } catch {
    return false;
  }
}

export interface AuthoritativeMaterialReadContext {
  ok: boolean;
  allowedProjectId: string | null;
  activeProjectDir: string | null;
  allowAdult: boolean;
}

export function isMaterialAdultRestricted(material: Material): boolean {
  return (
    detectConservativeRatingScope({
      explicitScope: material.ratingScope,
      name: material.name,
      filePath: material.provenance.sourcePath,
      title: material.provenance.description ?? undefined,
    }) === 'adult_only'
  );
}

export function isMaterialAuthorizedForContext(
  material: Material,
  ctx: AuthoritativeMaterialReadContext,
): boolean {
  if (!ctx.ok) return false;
  if (material.scope === 'project') {
    if (!material.projectId || ctx.allowedProjectId !== material.projectId) return false;
    const ownerProject = getProjectById(material.projectId);
    if (!ownerProject || ownerProject.deletedAt) return false;
  }
  if (!ctx.allowAdult && isMaterialAdultRestricted(material)) return false;
  return true;
}

export function resolveAuthoritativeMaterialReadContext(
  event: IpcMainInvokeEvent | undefined,
  rawInput: unknown,
): AuthoritativeMaterialReadContext {
  const deny = (
    allowedProjectId: string | null = null,
    activeProjectDir: string | null = null,
  ) => ({ ok: false, allowedProjectId, activeProjectDir, allowAdult: false });
  const rec =
    rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const explicitScope = typeof rec.scope === 'string' ? rec.scope.trim() : undefined;
  const explicitProjectId =
    typeof rec.projectId === 'string' && rec.projectId.trim() ? rec.projectId.trim() : undefined;
  const explicitProjectDir =
    typeof rec.projectPath === 'string' && rec.projectPath.trim()
      ? rec.projectPath.trim()
      : typeof rec.projectDir === 'string' && rec.projectDir.trim()
        ? rec.projectDir.trim()
        : undefined;
  const watchedDir = resolveSenderWatchedProjectDirSafe(event);
  if (watchedDir) {
    const activeDir = path.resolve(watchedDir);
    const watchedProj = resolveMaterialProjectByPath(activeDir);
    const isShowcase =
      resolveExecutionPolicy({ event, projectDir: activeDir }).mode === 'showcase-readonly';
    const watchedProjectId = watchedProj?.projectId ?? (isShowcase ? '00000' : null);
    if (explicitProjectDir) {
      try {
        assertSafePath(path.resolve(explicitProjectDir));
      } catch {
        return deny(watchedProjectId, activeDir);
      }
    }
    if (explicitProjectId || explicitProjectDir) {
      try {
        assertSenderBoundToProject(event, {
          ...(explicitProjectId ? { projectId: explicitProjectId } : {}),
          ...(explicitProjectDir ? { projectDir: explicitProjectDir } : {}),
          channel: 'materials',
        });
      } catch {
        return deny(watchedProjectId, activeDir);
      }
    }
    return {
      ok: true,
      allowedProjectId: watchedProjectId,
      activeProjectDir: activeDir,
      allowAdult:
        !isShowcase &&
        canManageAuthorDualTrackProject(
          activeDir,
          resolveProjectEffectiveRatingTrack(activeDir).allowAdult,
        ),
    };
  }
  if (
    event !== undefined &&
    (explicitScope === 'project' || explicitProjectDir || explicitProjectId)
  )
    return deny();
  if (explicitProjectDir || explicitProjectId) {
    let resolvedExplicit: string | null = null;
    let projByPath: { projectId: string; path: string } | null = null;
    if (explicitProjectDir) {
      resolvedExplicit = path.resolve(explicitProjectDir);
      try {
        assertSafePath(resolvedExplicit);
      } catch {
        return deny();
      }
      projByPath = resolveMaterialProjectByPath(resolvedExplicit);
    }
    let projById: ReturnType<typeof getProjectById>;
    if (explicitProjectId) {
      projById = getProjectById(explicitProjectId);
      if (!projById || projById.deletedAt) return deny();
      if (
        resolvedExplicit &&
        ((projByPath && projByPath.projectId !== explicitProjectId) ||
          (projById.path &&
            normalizeMaterialProjectPath(projById.path) !==
              normalizeMaterialProjectPath(resolvedExplicit)))
      )
        return deny();
    }
    const allowedProjectId = explicitProjectId ?? projByPath?.projectId ?? null;
    const activeDir = projById?.path ? path.resolve(projById.path) : resolvedExplicit;
    if (!activeDir) return deny();
    const isShowcase =
      resolveExecutionPolicy({
        event,
        projectId: allowedProjectId ?? undefined,
        projectDir: activeDir,
      }).mode === 'showcase-readonly';
    const track = resolveProjectEffectiveRatingTrack(activeDir);
    const allowAdult = !isShowcase && canManageAuthorDualTrackProject(activeDir, track.allowAdult);
    return { ok: true, allowedProjectId, activeProjectDir: activeDir, allowAdult };
  }
  const decision = resolveProjectEffectiveRatingTrack(undefined, {
    globalExplicitAllowAdult: readGlobalMaterialAllowAdult(),
  });
  const allowAdult =
    decision.allowAdult && (rec.allowAdult === undefined || rec.allowAdult === true);
  return { ok: true, allowedProjectId: null, activeProjectDir: null, allowAdult };
}

function markMaterialAndCraftChunksAdultOnly(materialId: string): void {
  const db = getDb();
  const chunkPrefix = `mat:${materialId}.ch%`;
  db.transaction(() => {
    db.prepare("UPDATE closure_material SET rating_scope='adult_only' WHERE material_id=?").run(
      materialId,
    );
    db.prepare(
      "UPDATE closure_craft_entry SET rating_scope='adult_only' WHERE source_kind='material_chunk' AND craft_id LIKE ?",
    ).run(chunkPrefix);
  })();
}

export function createMaterialIpcHandlers(deps: MaterialIpcDeps = {}): MaterialIpcHandlers {
  const notify = deps.notify ?? sendMaterialChanged;
  const captureGlobal = (resolved: ResolvedLaneRoot) => {
    if (resolved.lane.scope !== 'global') return undefined;
    if (deps.event === undefined) throw new Error('global-material-main-frame-required');
    return captureGlobalMaterialAuthorizationForMainFrame(deps.event);
  };

  const handlers: MaterialIpcHandlers = {
    async getGlobalMaterialLibraryStatus() {
      if (deps.event === undefined || deps.getGlobalLibraryStatus === undefined)
        return {
          state: 'recovery-required' as const,
          message: 'global-material-status-unavailable',
        };
      return deps.getGlobalLibraryStatus(deps.event);
    },
    initializeGlobalMaterialLibrary: (raw) => initializeLegacyLibrary(deps, raw),
    /** `materials:list`——scope 车道登记行枚举 → 摘要投影（叠加主进程权威双轨与项目归属过滤）。 */
    async listMaterials(rawInput: unknown): Promise<MaterialSummary[]> {
      const input = coerceScopeInput(rawInput);
      if (input.scope === undefined) throw new Error('materials:list 需要 scope（project|global）');
      if (input.scope === 'project' && input.projectId === undefined)
        throw new Error('materials:list 项目车道需要 projectId');
      const ctx = resolveAuthoritativeMaterialReadContext(deps.event, rawInput);
      if (!ctx.ok) return [];
      if (input.scope === 'project') {
        if (!ctx.allowedProjectId || ctx.allowedProjectId !== input.projectId) return [];
        return listMaterialRows('project', input.projectId!)
          .filter((m) => ctx.allowAdult || !isMaterialAdultRestricted(m))
          .map(toSummary);
      }
      return listMaterialRows('global')
        .filter((m) => ctx.allowAdult || !isMaterialAdultRestricted(m))
        .map(toSummary);
    },

    /** `materials:get`——全行 + 派生/原件绝对路径 + 字幕映射数据（叠加跨项目与权威双轨拦截）。 */
    async getMaterial(rawInput: unknown): Promise<MaterialDetailWithTranscriptMapping | null> {
      const { materialId } = coerceMaterialIdInput(rawInput);
      if (materialId === undefined) throw new Error('materials:get 需要 materialId');
      const material = getMaterialRow(materialId);
      if (material === null) return null;
      const ctx = resolveAuthoritativeMaterialReadContext(deps.event, rawInput);
      if (!isMaterialAuthorizedForContext(material, ctx)) return null;
      const hasMapping = Boolean(material.quality?.transcriptEvidence?.mappingArtifact);
      const resolved =
        material.scope === 'global'
          ? resolveGlobalLane()
          : material.projectId !== null
            ? resolveProjectLane(material.projectId)
            : null;
      if (resolved === null) {
        return {
          material,
          derivedAbsPath: null,
          sourceAbsPath: null,
          ...(hasMapping ? { transcriptMappingData: null } : {}),
        };
      }
      const rel = relInMaterialsOfSourcePath(material);
      const derivedRel = derivedRelPathForMaterial(material);
      const transcriptMappingData = readTranscriptMappingDataForMaterial(
        resolved.materialsRoot,
        material,
      );
      return {
        material,
        derivedAbsPath: derivedRel === null ? null : path.join(resolved.materialsRoot, derivedRel),
        sourceAbsPath: rel === null ? null : path.join(resolved.materialsRoot, rel),
        ...(transcriptMappingData !== undefined ? { transcriptMappingData } : {}),
      };
    },

    /** `materials:delete`——D8 四清（原件 + 派生 .md + 登记行 + 双车道 chunk 行），前置权威跨项目/双轨校验。 */
    async deleteMaterial(rawInput: unknown): Promise<MaterialDeleteResult> {
      const prepared = prepareDeleteMaterialInput(rawInput);
      if (!prepared.ok) return prepared.result;
      const { materialId } = prepared.value;
      const material = getMaterialRow(materialId);
      if (material === null) return { ok: false, error: 'not-found' };
      assertNotShowcaseSandboxWrite({ projectId: material.projectId, event: deps.event });
      if (
        !isMaterialAuthorizedForContext(
          material,
          resolveAuthoritativeMaterialReadContext(deps.event, rawInput),
        )
      ) {
        return { ok: false, error: 'not-found' };
      }
      const resolved =
        material.scope === 'global'
          ? resolveGlobalLane()
          : material.projectId !== null
            ? resolveProjectLane(material.projectId, {
                writable: true,
                operation: 'write',
                event: deps.event,
              })
            : null;

      const deleteCapture = resolved ? captureGlobal(resolved) : undefined;
      let removedSourceFile = false;
      let removedDerivedFile = false;
      // S7 挂起判定位：文件本应删除（路径可解析且存在）但 unlink 失败时置位（见下方挂起分支）。
      let sourceUnlinkFailed = false;
      let derivedUnlinkFailed = false;
      try {
        if (material.projectId)
          await cancelMaterialMediaOperations(material.projectId, material.materialId);
        if (resolved !== null) {
          const rel = relInMaterialsOfSourcePath(material);
          if (rel !== null) {
            for (const cancel of activeMaterialAuthorActions.get(
              path.join(resolved.materialsRoot, rel),
            ) ?? [])
              await cancel('material-delete');
          }
        }
        for (const job of listDeconJobsByMaterial(materialId))
          await cancelDeconNativeOperation(job, 'material-delete', deleteCapture);
        await cancelCraftDistillNativeOperation(materialId, deleteCapture);
      } catch (error) {
        return { ok: false, error: 'operation-failed', message: errMsg(error) };
      }
      deleteCapture?.assertCurrent();
      const deleteProof = captureMaterialDeleteProof(materialId);
      if (resolved && (material.quality.mediaEvidence || material.quality.transcriptEvidence)) {
        try {
          const evidence = path.join(
            resolved.materialsRoot,
            '.derived',
            '.media',
            material.materialId,
          );
          assertWithinProject(resolved.materialsRoot, evidence);
          if (existsSync(evidence)) {
            if (lstatSync(evidence).isSymbolicLink())
              throw new Error('media-evidence-directory-link');
            const archived = path.join(
              resolved.historyRoot,
              WORKSPACE_DIRECTORY_NAME,
              'history',
              'material-media',
              material.materialId + '-' + randomUUID(),
            );
            assertWithinProject(resolved.historyRoot, archived);
            deleteCapture?.assertCurrent();
            mkdirSync(path.dirname(archived), { recursive: true });
            assertWithinProject(resolved.materialsRoot, evidence);
            assertWithinProject(resolved.historyRoot, archived);
            deleteCapture?.assertCurrent();
            renameSync(evidence, archived);
          }
        } catch (error) {
          return { ok: false, error: 'operation-failed', message: errMsg(error) };
        }
      }
      if (resolved !== null) {
        const rel = relInMaterialsOfSourcePath(material);
        const derivedRel = derivedRelPathForMaterial(material);
        const sourceAbs = rel === null ? null : path.join(resolved.materialsRoot, rel);
        const derivedAbs =
          derivedRel === null ? null : path.join(resolved.materialsRoot, derivedRel);
        for (const target of [sourceAbs, derivedAbs]) {
          if (target !== null && existsSync(target)) {
            snapshotToLocalHistory(resolved.historyRoot, target);
            if (!LOCAL_HISTORY_TEXT_EXT_RE.test(target))
              snapshotBinaryToLocalHistory(resolved.historyRoot, target);
          }
        }
        const deletionLane: ResolvedLane = {
          scope: resolved.lane.scope,
          materialsRoot: resolved.materialsRoot,
          projectId: resolved.projectId,
        };
        const unlinkSide = (
          side: 'source' | 'derived',
        ): { landed: boolean; sparedReason?: string } => {
          if (rel === null) return { landed: true };
          const decision = qualifyMaterialSideUnlink(
            material,
            deletionLane,
            rel,
            side,
            deleteProof,
          );
          if (decision.absent) return { landed: true };
          if (!decision.unlink) return { landed: false, sparedReason: decision.reason };
          try {
            rmSync(decision.abs, { force: true });
            return { landed: true };
          } catch (err) {
            return { landed: false, sparedReason: `unlink failed: ${errMsg(err)}` };
          }
        };
        if (rel !== null) {
          const sourceOutcome = unlinkSide('source');
          if (sourceOutcome.landed) removedSourceFile = true;
          else {
            sourceUnlinkFailed = true;
            getLogger().warn(
              { materialId, sourceRel: rel, reason: sourceOutcome.sparedReason },
              'materials:delete source side spared (unqualified/replaced) - delete-pending',
            );
          }
          const derivedOutcome = unlinkSide('derived');
          if (derivedOutcome.landed) removedDerivedFile = true;
          else {
            derivedUnlinkFailed = true;
            getLogger().warn(
              {
                materialId,
                derivedRel: derivedRelPathForMaterial(material),
                reason: derivedOutcome.sparedReason,
              },
              'materials:delete derived side spared (unqualified/replaced) - delete-pending',
            );
          }
        }
      }
      if (resolved === null && relInMaterialsOfSourcePath(material) !== null) {
        try {
          setMaterialDeletePending(materialId, deleteProof);
          getLogger().warn(
            { materialId, scope: material.scope, projectId: material.projectId },
            'materials:delete lane unresolvable - row set delete-pending (compensation on re-registration)',
          );
          return { ok: true, removedSourceFile: false, removedDerivedFile: false };
        } catch (err) {
          getLogger().warn(
            { err: errMsg(err), materialId },
            'materials:delete delete-pending set failed (lane unresolvable) - failing honestly',
          );
          return {
            ok: false,
            error: 'operation-failed',
            message: `删除挂起失败（车道不可解析），行保留待重试：${errMsg(err)}`,
          };
        }
      }
      if (sourceUnlinkFailed || derivedUnlinkFailed) {
        try {
          setMaterialDeletePending(materialId, deleteProof);
          getLogger().warn(
            { materialId, sourceUnlinkFailed, derivedUnlinkFailed },
            'materials:delete unlink failed - row set delete-pending (compensation entries will retry)',
          );
          return { ok: true, removedSourceFile, removedDerivedFile };
        } catch (err) {
          getLogger().warn(
            { err: errMsg(err), materialId },
            'materials:delete delete-pending set failed - failing honestly (rows kept, no clear, no broadcast)',
          );
          return {
            ok: false,
            error: 'operation-failed',
            message: `删除挂起失败，行保留待重试：${errMsg(err)}`,
          };
        }
      }
      try {
        deleteMaterialRows(materialId);
      } catch (err) {
        getLogger().warn({ err: errMsg(err), materialId }, 'materials:delete rows cleanup failed');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
      cancelInflightDeconPipelinesForMaterial(materialId);
      try {
        deleteDeconProductsByMaterial(materialId);
      } catch (err) {
        getLogger().warn(
          { err: errMsg(err), materialId },
          'materials:delete decon products cleanup failed - compensating',
        );
        try {
          const flipped = failDeconJobsByMaterialForCleanup(
            materialId,
            '材料删除级联清理失败（残留拆书产物）——请逐个删除本拆解会话以完成清理',
            new Date().toISOString(),
          );
          if (flipped > 0)
            getLogger().warn(
              { materialId, flipped },
              'materials:delete decon cleanup compensation flipped jobs to failed',
            );
        } catch (compErr) {
          getLogger().warn(
            { err: errMsg(compErr), materialId },
            'materials:delete decon cleanup compensation failed (orphans remain - see decon:list)',
          );
        }
      }
      notify({
        scope: material.scope,
        projectId: material.projectId,
        materialId,
        reason: 'deleted',
      });
      return { ok: true, removedSourceFile, removedDerivedFile };
    },

    /** `materials:reingest`——registerMaterial 重摄取，前置权威跨项目/双轨校验。 */
    async reingestMaterial(rawInput: unknown): Promise<MaterialReingestResult> {
      const prepared = prepareDeleteMaterialInput(rawInput);
      if (!prepared.ok) return prepared.result;
      const { materialId } = prepared.value;
      const material = getMaterialRow(materialId);
      if (material === null) return { ok: false, error: 'not-found' };
      assertNotShowcaseSandboxBilling({ projectId: material.projectId, event: deps.event });
      if (
        !isMaterialAuthorizedForContext(
          material,
          resolveAuthoritativeMaterialReadContext(deps.event, rawInput),
        )
      ) {
        return { ok: false, error: 'not-found' };
      }
      const rel = relInMaterialsOfSourcePath(material);
      if (rel === null) {
        return {
          ok: false,
          error: 'operation-failed',
          message: `登记行 source_path 形态异常：${material.provenance.sourcePath}`,
        };
      }
      const resolved =
        material.scope === 'global'
          ? resolveGlobalLane()
          : material.projectId !== null
            ? resolveProjectLane(material.projectId, {
                writable: true,
                operation: 'billing',
                event: deps.event,
              })
            : null;
      if (resolved === null) {
        return {
          ok: false,
          error: 'unregistered',
          message: '项目车道材料的项目未在注册库（重开项目后自愈）',
        };
      }
      let result;
      let generationFor: ReturnType<typeof prepareMaterialAuthorIntake> | undefined;
      try {
        const reingestBlocked = (p: string) => {
          if (resolved.lane.scope === 'global') {
            const normRoot = normalizeMaterialProjectPath(resolved.materialsRoot);
            if (normalizeMaterialProjectPath(p).startsWith(`${normRoot}/`)) return false;
          }
          return isBaseSensitiveImportSource(p);
        };
        generationFor = prepareMaterialAuthorIntake(
          resolved,
          [path.join(resolved.materialsRoot, rel)],
          '',
          captureGlobal(resolved),
          deps.media?.mediaLimits?.maxBytes,
          reingestBlocked,
        );
        const generateText = generationFor(rel);
        result = await registerMaterial(resolved.lane, rel, {
          ...deps.media,
          generateText,
          assertSourceCurrent: generateText.assertSourceCurrent,
          expectedSourceByteHash: generateText.expectedSourceByteHash,
          globalCapture: generationFor.capture,
          parse: deps.parse,
        });
        generationFor.complete(rel);
      } catch (err) {
        getLogger().warn({ err: errMsg(err), materialId }, 'materials:reingest register threw');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      } finally {
        generationFor?.release();
      }
      if (result.outcome === 'unregistered') {
        return { ok: false, error: 'unregistered' };
      }
      if (result.outcome === 'rejected') {
        if (result.materialId)
          notify({
            scope: material.scope,
            projectId: material.projectId,
            materialId: result.materialId,
            reason: 'reingested',
          });
        return {
          ok: false,
          error: 'operation-failed',
          message: `摄取失败：${result.reason ?? 'unknown'}`,
        };
      }
      // 删除挂起行若原件仍占用则拒绝复活；补偿完成后转 orphaned 按删除语义广播。
      if (result.outcome === 'delete-pending') {
        return {
          ok: false,
          error: 'operation-failed',
          message: '材料处于删除挂起（原件仍被占用）——删除补偿完成后可重新导入',
        };
      }
      notify({
        scope: material.scope,
        projectId: material.projectId,
        materialId,
        // orphaned = 原件不在（外部已删）→ 登记行已清——按删除语义广播。
        reason: result.outcome === 'orphaned' ? 'deleted' : 'reingested',
      });
      return { ok: true, outcome: result.outcome, materialId };
    },

    /** `materials:import`——主进程 TransientFileGrant 授权路径 + 拖拽 buffers 安全导入 + 单源敏感源/跨书隔离 + 权威项目与双轨校验。 */
    async importMaterials(rawInput: unknown): Promise<MaterialsImportResult> {
      const prepared = prepareImportMaterialsInput(rawInput);
      if (!prepared.ok) return prepared.result;
      const { input } = prepared.value;
      assertNotShowcaseSandboxBilling({
        projectId: input.scope === 'project' ? input.projectId : undefined,
        event: deps.event,
      });
      const resolved =
        input.scope === 'global'
          ? resolveGlobalLane()
          : input.projectId !== undefined
            ? resolveProjectLane(input.projectId, {
                writable: true,
                operation: 'billing',
                event: deps.event,
              })
            : null;
      if (resolved === null) {
        return {
          ok: false,
          error: 'unregistered',
          message: '项目车道需要有效 projectId（注册库可解析）',
        };
      }
      const ctx = resolveAuthoritativeMaterialReadContext(deps.event, rawInput);
      if (
        !ctx.ok ||
        (input.scope === 'project' &&
          (!input.projectId || ctx.allowedProjectId !== input.projectId))
      ) {
        return {
          ok: false,
          error: 'operation-failed',
          message: 'material-import-project-mismatch',
        };
      }
      if (input.ratingScope === 'adult_only' && !ctx.allowAdult) {
        return { ok: false, error: 'operation-failed', message: 'adult-rail-restricted' };
      }

      const imported: MaterialImportedItem[] = [];
      const rejected: MaterialImportRejectedItem[] = [];
      const failed: Array<{ name: string; relPath: string; reason: string }> = [];
      const batchStems = new Map<string, string>();
      const pathBatch = input.absolutePaths.slice(0, MATERIAL_IMPORT_MAX_BATCH);
      for (const src of input.absolutePaths.slice(MATERIAL_IMPORT_MAX_BATCH)) {
        rejected.push({ name: path.basename(src) || src, kind: 'batch-overflow' });
      }
      const remainingBudget = Math.max(0, MATERIAL_IMPORT_MAX_BATCH - pathBatch.length);
      const bufferBatch = input.buffers.slice(0, remainingBudget);
      for (const entry of input.buffers.slice(remainingBudget)) {
        rejected.push({ name: path.basename(entry.name) || entry.name, kind: 'batch-overflow' });
      }

      const isBlockedSource = createBlockedMaterialImportSourceGuard(
        resolved.projectId,
        resolved.lane.scope === 'project' ? resolved.lane.projectDir : undefined,
      );
      const senderId = deps.event?.sender?.id;
      const authorizedPaths: string[] = [];
      for (const rawSrc of pathBatch) {
        if (rawSrc.startsWith('grant_')) {
          let grantedPath: string | null = null;
          for (const purpose of ['material-import', 'import-file'] as const) {
            try {
              grantedPath = consumeTransientFileGrant(rawSrc, { senderId, purpose });
              break;
            } catch {
              /* next */
            }
          }
          if (grantedPath === null) {
            rejected.push({ name: path.basename(rawSrc) || rawSrc, kind: 'sensitive' });
            continue;
          }
          authorizedPaths.push(grantedPath);
          continue;
        }
        const name = path.basename(rawSrc) || rawSrc;
        if (
          !path.isAbsolute(rawSrc) ||
          rawSrc.includes('\0') ||
          name.startsWith('.') ||
          name === 'node_modules'
        ) {
          rejected.push({ name, kind: 'unsupported-format' });
          continue;
        }
        const hasGrant =
          consumeTransientFileGrantForPath(rawSrc, { senderId, purpose: 'material-import' }) ||
          consumeTransientFileGrantForPath(rawSrc, { senderId, purpose: 'import-file' });
        if (!hasGrant) {
          rejected.push({ name, kind: 'sensitive' });
          continue;
        }
        authorizedPaths.push(rawSrc);
      }

      const generationFor = prepareMaterialAuthorIntake(
        resolved,
        authorizedPaths,
        '',
        captureGlobal(resolved),
        deps.media?.mediaLimits?.maxBytes,
        isBlockedSource,
      );
      const finishImportRegistration = async (name: string, dest: string) => {
        const destName = path.basename(dest);
        const destExt = path.extname(destName).toLowerCase();
        batchStems.set(
          (destExt ? destName.slice(0, -destExt.length) : destName).toLowerCase(),
          destExt,
        );
        const relPath = path.relative(resolved.materialsRoot, dest).split(path.sep).join('/');
        let registerOutcome;
        try {
          const generateText = generationFor(relPath);
          registerOutcome = await registerMaterial(resolved.lane, relPath, {
            ...deps.media,
            generateText,
            assertSourceCurrent: generateText.assertSourceCurrent,
            expectedSourceByteHash: generateText.expectedSourceByteHash,
            globalCapture: generationFor.capture,
            parse: deps.parse,
          });
          generationFor.complete(relPath);
        } catch (err) {
          getLogger().warn({ err: errMsg(err), relPath }, 'materials:import register threw');
          failed.push({ name, relPath, reason: `登记失败：${errMsg(err)}` });
          return;
        }
        if (registerOutcome.outcome === 'rejected') {
          if (registerOutcome.materialId)
            notify({
              scope: input.scope,
              projectId: resolved.projectId,
              materialId: registerOutcome.materialId,
              reason: 'imported',
            });
          failed.push({
            name,
            relPath,
            reason: `摄取失败：${registerOutcome.reason ?? 'unknown'}`,
          });
          return;
        }
        if (registerOutcome.outcome === 'unregistered') {
          failed.push({ name, relPath, reason: '项目未注册（重开项目后 watcher 自愈登记）' });
          return;
        }
        if (registerOutcome.outcome === 'delete-pending') {
          failed.push({
            name,
            relPath,
            reason: '材料处于删除挂起（原件仍被占用）——删除补偿完成后可重新导入',
          });
          return;
        }
        if (input.ratingScope === 'adult_only' && registerOutcome.materialId) {
          try {
            markMaterialAndCraftChunksAdultOnly(registerOutcome.materialId);
          } catch (err) {
            getLogger().warn(
              { err: errMsg(err), materialId: registerOutcome.materialId },
              'materials:import adult rating_scope sync failed',
            );
            failed.push({ name, relPath, reason: `分级落库失败：${errMsg(err)}` });
            return;
          }
        }
        imported.push({
          name,
          relPath,
          materialId: registerOutcome.materialId ?? null,
          outcome: registerOutcome.outcome === 'orphaned' ? 'orphaned' : registerOutcome.outcome,
        });
        notify({
          scope: input.scope,
          projectId: resolved.projectId,
          materialId: registerOutcome.materialId,
          reason: 'imported',
        });
      };

      try {
        try {
          if (!existsSync(resolved.materialsRoot))
            mkdirSync(resolved.materialsRoot, { recursive: true });
        } catch (err) {
          return {
            ok: false,
            error: 'operation-failed',
            message: `materials 目录创建失败：${errMsg(err)}`,
          };
        }
        const reservedPendingPaths = pendingDeletionSourcePathsForLane(
          resolved.lane.scope,
          resolved.lane.scope === 'project' ? (input.projectId ?? null) : null,
        );

        for (const src of authorizedPaths) {
          const name = path.basename(src);
          if (!path.isAbsolute(src) || name.startsWith('.') || name === 'node_modules') {
            rejected.push({ name: name || src, kind: 'unsupported-format' });
            continue;
          }
          if (isBlockedSource(src)) {
            rejected.push({ name, kind: 'sensitive' });
            continue;
          }
          let size: number;
          try {
            const stats = statSync(src);
            if (!stats.isFile()) {
              rejected.push({ name, kind: 'unsupported-format' });
              continue;
            }
            size = stats.size;
          } catch {
            rejected.push({ name, kind: 'missing' });
            continue;
          }
          let realSrc: string;
          try {
            realSrc = realpathSync(src);
          } catch {
            rejected.push({ name, kind: 'missing' });
            continue;
          }
          if (isBlockedSource(realSrc)) {
            rejected.push({ name, kind: 'sensitive' });
            continue;
          }
          const ext = path.extname(name).toLowerCase();
          if (
            isDangerousExecutableExtension(name) ||
            !allowedMaterialImportExtension(ext, resolved.lane.scope)
          ) {
            rejected.push({ name, kind: 'unsupported-format' });
            continue;
          }
          if (
            size >
            materialSourceByteLimit(src, resolved.lane.scope, deps.media?.mediaLimits?.maxBytes)
          ) {
            rejected.push({ name, kind: 'too-large' });
            continue;
          }
          if (!generationFor.hasQualifiedInput(src)) {
            failed.push({ name, relPath: '', reason: '原件初始物理/字节资格未通过（请重新导入）' });
            continue;
          }
          const stemLower = (ext ? name.slice(0, -ext.length) : name).toLowerCase();
          if (stemConflictsInLane(resolved.materialsRoot, stemLower, ext, batchStems)) {
            rejected.push({ name, kind: 'stem-conflict' });
            continue;
          }
          const dest = uniquePathAvoidingPending(
            resolved.materialsRoot,
            name,
            reservedPendingPaths,
          );
          try {
            copyFileSync(src, dest);
          } catch (err) {
            getLogger().warn({ err: errMsg(err), src }, 'materials:import copy failed');
            failed.push({ name, relPath: '', reason: `拷入失败：${errMsg(err)}` });
            continue;
          }
          await finishImportRegistration(name, dest);
        }

        for (const entry of bufferBatch) {
          const trimmed = entry.name.trim();
          const name = path.basename(trimmed) || entry.name;
          if (
            !trimmed ||
            trimmed.includes('\0') ||
            trimmed.includes('/') ||
            trimmed.includes('\\') ||
            trimmed === '.' ||
            trimmed === '..' ||
            trimmed.startsWith('.') ||
            trimmed === 'node_modules' ||
            findDiskNameViolation(trimmed)
          ) {
            rejected.push({ name, kind: 'unsupported-format' });
            continue;
          }
          const ext = path.extname(trimmed).toLowerCase();
          if (
            isDangerousExecutableExtension(trimmed) ||
            !allowedMaterialImportExtension(ext, resolved.lane.scope)
          ) {
            rejected.push({ name: trimmed, kind: 'unsupported-format' });
            continue;
          }
          const buf = toMaterialImportBuffer(entry.bytes);
          const declaredSize =
            typeof entry.declaredSize === 'number' && Number.isFinite(entry.declaredSize)
              ? entry.declaredSize
              : 0;
          const effectiveSize = Math.max(buf?.byteLength ?? 0, declaredSize);
          if (
            effectiveSize >
            materialSourceByteLimit(trimmed, resolved.lane.scope, deps.media?.mediaLimits?.maxBytes)
          ) {
            rejected.push({ name: trimmed, kind: 'too-large' });
            continue;
          }
          if (!buf || isBinaryExecutableMagic(buf) || !hasValidBufferMagicForExtension(ext, buf)) {
            rejected.push({ name: trimmed, kind: 'unsupported-format' });
            continue;
          }
          const stemLower = (ext ? trimmed.slice(0, -ext.length) : trimmed).toLowerCase();
          if (stemConflictsInLane(resolved.materialsRoot, stemLower, ext, batchStems)) {
            rejected.push({ name: trimmed, kind: 'stem-conflict' });
            continue;
          }
          const dest = uniquePathAvoidingPending(
            resolved.materialsRoot,
            trimmed,
            reservedPendingPaths,
          );
          try {
            assertWithinProject(resolved.materialsRoot, dest);
            atomicWriteFileSync(dest, buf);
          } catch (err) {
            getLogger().warn(
              { err: errMsg(err), name: trimmed },
              'materials:import buffer write failed',
            );
            failed.push({ name: trimmed, relPath: '', reason: `写入失败：${errMsg(err)}` });
            continue;
          }
          await finishImportRegistration(trimmed, dest);
        }
      } finally {
        generationFor.release();
      }
      return { ok: true, imported, rejected, failed };
    },

    /** `materials:update-provenance`——六字段 partial patch，前置权威跨项目/双轨校验。 */
    async updateProvenance(rawInput: unknown): Promise<MaterialProvenancePatchResult> {
      const prepared = prepareUpdateProvenanceInput(rawInput);
      if (!prepared.ok) return prepared.result;
      const { materialId, material, provenance } = prepared.value;
      assertNotShowcaseSandboxWrite({
        projectId: material.projectId,
        projectPath: material.projectId ? getProjectById(material.projectId)?.path : undefined,
        event: deps.event,
      });
      const ctx = resolveAuthoritativeMaterialReadContext(deps.event, rawInput);
      if (!isMaterialAuthorizedForContext(material, ctx)) return { ok: false, error: 'not-found' };
      if (
        !ctx.allowAdult &&
        detectConservativeRatingScope({
          name: material.name,
          filePath: material.provenance.sourcePath,
          title: provenance.description ?? undefined,
        }) === 'adult_only'
      ) {
        return { ok: false, error: 'operation-failed', message: 'adult-rail-restricted' };
      }
      try {
        getDb()
          .prepare(
            `UPDATE closure_material
               SET provenance_json=?, updated_at=datetime('now')
             WHERE material_id=?`,
          )
          .run(JSON.stringify(provenance), materialId);
      } catch (err) {
        getLogger().warn(
          { err: errMsg(err), materialId },
          'materials:update-provenance UPDATE failed',
        );
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
      notify({
        scope: material.scope,
        projectId: material.projectId,
        materialId,
        reason: 'provenance-updated',
      });
      const refreshed = getMaterialRow(materialId);
      if (refreshed === null) {
        return { ok: false, error: 'operation-failed', message: '回读登记行失败（并发删除？）' };
      }
      return { ok: true, material: refreshed };
    },

    /** `materials:update-name`——材料显示名编辑，前置权威跨项目/双轨校验。 */
    async updateName(rawInput: unknown): Promise<MaterialUpdateNameResult> {
      const prepared = prepareUpdateNameInput(rawInput);
      if (!prepared.ok) return prepared.result;
      const { materialId, name } = prepared.value;
      const material = getMaterialRow(materialId);
      if (material === null) return { ok: false, error: 'not-found' };
      assertNotShowcaseSandboxWrite({
        projectId: material.projectId,
        projectPath: material.projectId ? getProjectById(material.projectId)?.path : undefined,
        event: deps.event,
      });
      const ctx = resolveAuthoritativeMaterialReadContext(deps.event, rawInput);
      if (!isMaterialAuthorizedForContext(material, ctx)) return { ok: false, error: 'not-found' };
      if (
        !ctx.allowAdult &&
        detectConservativeRatingScope({
          name,
          filePath: material.provenance.sourcePath,
          title: material.provenance.description ?? undefined,
        }) === 'adult_only'
      ) {
        return { ok: false, error: 'operation-failed', message: 'adult-rail-restricted' };
      }
      try {
        getDb()
          .prepare(
            `UPDATE closure_material
               SET name=?, updated_at=datetime('now')
             WHERE material_id=?`,
          )
          .run(name, materialId);
      } catch (err) {
        getLogger().warn({ err: errMsg(err), materialId }, 'materials:update-name UPDATE failed');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
      notify({
        scope: material.scope,
        projectId: material.projectId,
        materialId,
        reason: 'name-updated',
      });
      const refreshed = getMaterialRow(materialId);
      if (refreshed === null) {
        return { ok: false, error: 'operation-failed', message: '回读登记行失败（并发删除？）' };
      }
      return { ok: true, material: refreshed };
    },

    /** `materials:import-online`——在线拉取导入（SSRF 守卫 + stem 冲突 + registerMaterial）。 */
    async importOnlineMaterial(rawInput: unknown): Promise<MaterialsImportOnlineResult> {
      const prepared = prepareImportOnlineMaterialInput(rawInput);
      if (!prepared.ok) return prepared.result;
      const { input } = prepared.value;
      assertNotShowcaseSandboxBilling({
        projectId: input.scope === 'project' ? input.projectId : undefined,
        event: deps.event,
      });
      const resolved =
        input.scope === 'global'
          ? resolveGlobalLane()
          : input.projectId !== undefined
            ? resolveProjectLane(input.projectId, {
                writable: true,
                operation: 'billing',
                event: deps.event,
              })
            : null;
      if (resolved === null) {
        return {
          ok: false,
          error: 'unregistered',
          message: '项目车道需要有效 projectId（注册库可解析）',
        };
      }
      const ctx = resolveAuthoritativeMaterialReadContext(deps.event, rawInput);
      if (
        !ctx.ok ||
        (input.scope === 'project' &&
          (!input.projectId || ctx.allowedProjectId !== input.projectId))
      ) {
        return { ok: false, error: 'ingest-failed', message: 'material-import-project-mismatch' };
      }
      if (input.ratingScope === 'adult_only' && !ctx.allowAdult) {
        return { ok: false, error: 'ingest-failed', message: 'adult-rail-restricted' };
      }
      const onlineDir = path.join(resolved.materialsRoot, ONLINE_SOURCE_DIR);
      if (
        stemConflictsInLane(onlineDir, onlineStemForUrl(input.url).toLowerCase(), '.md', new Map())
      ) {
        return {
          ok: false,
          error: 'stem-conflict',
          message: `同名异扩展材料已存在（${ONLINE_SOURCE_DIR}/${onlineStemForUrl(input.url)}.*）——派生 .md 路径冲突`,
        };
      }
      const generationFor = prepareMaterialAuthorIntake(
        resolved,
        [],
        input.url,
        captureGlobal(resolved),
      );
      const extraction = await fetchOnlinePageAsMarkdown(input.url);
      if (!extraction.ok)
        return { ok: false, error: extraction.error, message: extraction.message };
      const sameSource = (rowUrl: string | null): boolean =>
        rowUrl === input.url || (extraction.finalUrl !== '' && rowUrl === extraction.finalUrl);
      let fileName: string | null = null;
      for (const width of ONLINE_STEM_HASH_WIDTHS) {
        const candidate = onlineFileNameFor(input.url, width);
        if (!existsSync(path.join(onlineDir, candidate))) {
          fileName = candidate;
          break;
        }
        const row = getMaterialRow(
          materialIdFor(
            input.scope,
            materialSourcePath(input.scope, `${ONLINE_SOURCE_DIR}/${candidate}`),
            resolved.projectId ?? '',
          ),
        );
        if (row !== null && sameSource(row.provenance.url)) {
          fileName = candidate;
          break;
        }
      }
      const chosenStem = fileName !== null ? path.basename(fileName, '.md') : null;
      if (fileName === null || chosenStem === null) {
        return {
          ok: false,
          error: 'stem-conflict',
          message: `在线材料路径占位冲突（sha 宽度阶梯用尽）——请检查 ${ONLINE_SOURCE_DIR}/ 内同源文件`,
        };
      }
      if (stemConflictsInLane(onlineDir, chosenStem.toLowerCase(), '.md', new Map())) {
        return {
          ok: false,
          error: 'stem-conflict',
          message: `同名异扩展材料已存在（${ONLINE_SOURCE_DIR}/${chosenStem}.*）——派生 .md 路径冲突`,
        };
      }
      const relPath = `${ONLINE_SOURCE_DIR}/${fileName}`;
      try {
        mkdirSync(onlineDir, { recursive: true });
        atomicWriteFileSync(path.join(onlineDir, fileName), extraction.content, 'utf-8');
      } catch (err) {
        return { ok: false, error: 'ingest-failed', message: `在线材料落盘失败：${errMsg(err)}` };
      }
      const mapped = categoryToProvenanceDefaults(input.category);
      const extractionNotes = [
        ...(extraction.truncated
          ? [onlineTruncationNote(extraction.originalChars, extraction.retainedChars)]
          : []),
        ...(extraction.retrievalNotes ?? []),
      ];
      let registerResult;
      try {
        const generateText = generationFor(relPath);
        registerResult = await registerMaterial(resolved.lane, relPath, {
          generateText,
          assertSourceCurrent: generateText.assertSourceCurrent,
          expectedSourceByteHash: generateText.expectedSourceByteHash,
          globalCapture: generationFor.capture,
          parse: deps.parse,
          provenanceOverrides: {
            medium: mapped.medium,
            tier: mapped.tier,
            via: 'web-fetch',
            url: extraction.finalUrl,
            ...(extraction.author !== null ? { author: extraction.author } : {}),
            ...(extraction.originDate !== null ? { originDate: extraction.originDate } : {}),
          },
          ...(extractionNotes.length ? { extraParseNotes: extractionNotes } : {}),
          nameOverride: extraction.title,
        });
        generationFor.complete(relPath);
      } catch (err) {
        getLogger().warn(
          { err: errMsg(err), url: input.url },
          'materials:import-online register threw',
        );
        return {
          ok: false,
          error: 'ingest-failed',
          message: `登记失败：${errMsg(err)}（文件已保留，watcher/backfill 稍后自愈登记）`,
        };
      } finally {
        generationFor.release();
      }
      if (registerResult.outcome === 'unregistered')
        return {
          ok: false,
          error: 'unregistered',
          message: '项目未注册（重开项目后 watcher 自愈登记）',
        };
      if (registerResult.outcome === 'rejected') {
        return {
          ok: false,
          error: 'ingest-failed',
          message: `摄取失败：${registerResult.reason ?? 'unknown'}（文件已保留，watcher/backfill 稍后自愈登记）`,
        };
      }
      if (registerResult.outcome === 'delete-pending') {
        return {
          ok: false,
          error: 'ingest-failed',
          message: '材料处于删除挂起（原件仍被占用）——删除补偿完成后可重新导入',
        };
      }
      const materialId = registerResult.materialId;
      if (materialId === undefined)
        return { ok: false, error: 'ingest-failed', message: '登记回执缺 materialId' };
      if (input.ratingScope === 'adult_only') {
        try {
          markMaterialAndCraftChunksAdultOnly(materialId);
        } catch (err) {
          getLogger().warn(
            { err: errMsg(err), materialId },
            'materials:import-online adult rating_scope sync failed',
          );
          return { ok: false, error: 'ingest-failed', message: `分级落库失败：${errMsg(err)}` };
        }
      }
      notify({
        scope: input.scope,
        projectId: resolved.projectId,
        materialId,
        reason: registerResult.outcome === 'reused' ? 'reused' : 'imported',
      });
      return {
        ok: true,
        materialId,
        outcome: registerResult.outcome,
        name: extraction.title,
        sourcePath: materialSourcePath(input.scope, relPath),
        truncated: extraction.truncated,
      };
    },

    /** `materials:search-online`——并发合并 web_search + wiki_search（零 LLM），坏参直接 throw。 */
    async searchOnlineSources(rawInput: unknown): Promise<OnlineSourceHit[]> {
      assertNotShowcaseSandboxBilling({ event: deps.event });
      const source = rawInput as { query?: unknown; limit?: unknown } | null;
      const query = typeof source?.query === 'string' ? source.query.trim() : '';
      if (!query) throw new Error('materials:search-online 需要 query（关键词）');
      const limit =
        typeof source?.limit === 'number' && Number.isFinite(source.limit)
          ? source.limit
          : undefined;
      return searchOnlineSourcesCore({ query, ...(limit !== undefined ? { limit } : {}) });
    },
  };
  function admit<T>(
    raw: unknown,
    byId: boolean,
    prepared: { ok: true } | { ok: false; result: T },
    run: () => Promise<T>,
  ): Promise<T> {
    if (!prepared.ok) return Promise.resolve(prepared.result);
    let lane: MaterialLane | undefined;
    if (byId) {
      const { materialId } = coerceMaterialIdInput(raw);
      const material = materialId ? getMaterialRow(materialId) : null;
      if (material) {
        if (material.scope === 'global') lane = { scope: 'global' };
        else {
          const projectPath = material.projectId
            ? getProjectById(material.projectId)?.path
            : undefined;
          assertNotShowcaseSandboxWrite({
            projectId: material.projectId,
            projectPath,
            event: deps.event,
          });
          if (!projectPath) return Promise.reject(new Error('material-project-unregistered'));
          lane = { scope: 'project', projectDir: projectPath };
        }
      }
    } else {
      const input = coerceScopeInput(raw);
      if (input.scope === 'global') lane = { scope: 'global' };
      else if (input.scope === 'project' && input.projectId) {
        const projectPath = getProjectById(input.projectId)?.path;
        assertNotShowcaseSandboxWrite({
          projectId: input.projectId,
          projectPath,
          event: deps.event,
        });
        // Import handlers return their typed unregistered/invalid-input response
        // before any effect. No valid project lane means no admission to grant.
        if (!projectPath) return run();
        lane = { scope: 'project', projectDir: projectPath };
      }
    }
    let capture: CapturedGlobalMaterialAuthorization | undefined;
    if (lane?.scope === 'global') {
      if (deps.event === undefined)
        return Promise.reject(new Error('global-material-main-frame-required'));
      if (deps.initializeGlobalOwner !== undefined) {
        const event = deps.event;
        const initialized = deps.initializeGlobalOwner(event);
        const globalLane = lane;
        return initialized.then((assertInitializedCurrent) => {
          assertInitializedCurrent();
          capture = captureGlobalMaterialAuthorizationForMainFrame(event);
          capture.assertCurrent();
          return withMaterialResourceAdmission(globalLane, run, capture);
        });
      }
      capture = captureGlobalMaterialAuthorizationForMainFrame(deps.event);
      capture.assertCurrent();
    }
    return lane ? withMaterialResourceAdmission(lane, run, capture) : run();
  }
  return {
    ...handlers,
    deleteMaterial: (raw) =>
      admit(raw, true, prepareDeleteMaterialInput(raw), () => handlers.deleteMaterial(raw)),
    reingestMaterial: (raw) =>
      admit(raw, true, prepareDeleteMaterialInput(raw), () => handlers.reingestMaterial(raw)),
    importMaterials: (raw) =>
      admit(raw, false, prepareImportMaterialsInput(raw), () => handlers.importMaterials(raw)),
    importOnlineMaterial: (raw) =>
      admit(raw, false, prepareImportOnlineMaterialInput(raw), () =>
        handlers.importOnlineMaterial(raw),
      ),
    updateProvenance: (raw) =>
      admit(raw, true, prepareUpdateProvenanceInput(raw), () => handlers.updateProvenance(raw)),
    updateName: (raw) =>
      admit(raw, true, prepareUpdateNameInput(raw), () => handlers.updateName(raw)),
  };
}

function extractMaterialIdSandboxTarget(raw: unknown) {
  const { materialId } = coerceMaterialIdInput(raw);
  if (!materialId) return undefined;
  try {
    const row = getMaterialRow(materialId);
    if (row?.scope === 'project' && row.projectId) {
      return { projectId: row.projectId, projectPath: getProjectById(row.projectId)?.path };
    }
  } catch {
    // Ignore DB errors in partial mocks.
  }
  return undefined;
}

function extractMaterialScopeSandboxTarget(raw: unknown) {
  const input = coerceScopeInput(raw);
  if (input.scope === 'project' && input.projectId) {
    let projectPath: string | undefined;
    try {
      projectPath = getProjectById(input.projectId)?.path;
    } catch {
      // Ignore DB errors in partial mocks.
    }
    return { projectId: input.projectId, projectPath };
  }
  return undefined;
}

/** 注册材料库十一通道（经 registerGuardedIpc 强制主帧门禁 + 00000 示范书防写/防计费总闸）。 */
export function registerMaterialIpc(
  deps: Pick<
    MaterialIpcDeps,
    'initializeGlobalOwner' | 'getGlobalLibraryStatus' | 'initializeLegacyGlobalLibrary'
  > = {},
): void {
  const handlers = (event: IpcMainInvokeEvent) => createMaterialIpcHandlers({ ...deps, event });
  registerGuardedIpc('materials:global-library-status', {
    frame: 'main',
    syncPrecheck: true,
    handler: (event) => handlers(event).getGlobalMaterialLibraryStatus(),
  });
  registerGuardedIpc('materials:initialize-global-library', {
    frame: 'main',
    syncPrecheck: true,
    handler: (event, input: unknown) => handlers(event).initializeGlobalMaterialLibrary(input),
  });
  registerGuardedIpc('materials:list', {
    frame: 'main',
    syncPrecheck: true,
    handler: (event, input: unknown) => handlers(event).listMaterials(input),
  });
  registerGuardedIpc('materials:get', {
    frame: 'main',
    syncPrecheck: true,
    handler: (event, input: unknown) => handlers(event).getMaterial(input),
  });
  registerGuardedIpc('materials:delete', {
    frame: 'main',
    syncPrecheck: true,
    extractSandboxTarget: extractMaterialIdSandboxTarget,
    handler: (event, input: unknown) => handlers(event).deleteMaterial(input),
  });
  registerGuardedIpc('materials:reingest', {
    frame: 'main',
    syncPrecheck: true,
    sandboxPolicy: 'deny-showcase-billing',
    extractSandboxTarget: extractMaterialIdSandboxTarget,
    handler: (event, input: unknown) => handlers(event).reingestMaterial(input),
  });
  registerGuardedIpc('materials:import', {
    frame: 'main',
    syncPrecheck: true,
    sandboxPolicy: 'deny-showcase-billing',
    extractSandboxTarget: extractMaterialScopeSandboxTarget,
    handler: (event, input: unknown) => handlers(event).importMaterials(input),
  });
  registerGuardedIpc('materials:update-provenance', {
    frame: 'main',
    syncPrecheck: true,
    extractSandboxTarget: extractMaterialIdSandboxTarget,
    handler: (event, input: unknown) => handlers(event).updateProvenance(input),
  });
  registerGuardedIpc('materials:update-name', {
    frame: 'main',
    syncPrecheck: true,
    extractSandboxTarget: extractMaterialIdSandboxTarget,
    handler: (event, input: unknown) => handlers(event).updateName(input),
  });
  registerGuardedIpc('materials:import-online', {
    frame: 'main',
    syncPrecheck: true,
    extractSandboxTarget: extractMaterialScopeSandboxTarget,
    handler: (event, input: unknown) => handlers(event).importOnlineMaterial(input),
  });
  registerGuardedIpc('materials:search-online', {
    frame: 'main',
    syncPrecheck: true,
    handler: (event, input: unknown) => handlers(event).searchOnlineSources(input),
  });
}
