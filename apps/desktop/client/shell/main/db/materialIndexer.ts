import {
  bindGlobalMaterialDerivedIndexModelOwner,
  captureVectorSource,
  prepareWriterVectors,
  hasCurrentVectorProjection,
  qualifyWriterEntries,
  vectorIntegrationAvailable,
  documentParseRowOwned,
  VECTOR_POLICIES,
} from './vectorIntegration';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import {
  assertLocalFailureSource,
  isKnownLocalFailureReason,
  localFailureProjection,
  observeLocalMaterialSource,
  type NativeGlobalMaterialLocalFailure,
} from '../runtime/piDurable/globalMaterialLocalOutcome';
import {
  materialMaintenanceKey,
  materialMaintenanceRowKey,
  materialMaintenanceMatches,
  materialProjectionMatches,
} from '../runtime/piDurable/globalMaterialPublication';
import { nativeSourceHash } from '../runtime/piDurable/nativeOperationTool';
import {
  publicationRowIsAfter,
  readGlobalMaterialPublication,
} from '../runtime/piDurable/globalMaterialPublication';
import { AsyncLocalStorage } from 'node:async_hooks';
import { projectWriteKey } from './projectWriteKey';
import type { NativeRestoreWriteOwner } from '../runtime/piDurable/nativeRestoreAuthorWrite';
import type {
  GlobalMaterialDerivedIndexInput,
  GlobalMaterialDerivedIndexAction,
  GlobalMaterialOwnerRuntime,
  CapturedGlobalMaterialAuthorization,
  GlobalMaterialSourceReceipt,
  GlobalMaterialPublicationFact,
} from '../runtime/piDurable/globalMaterialOwner';
import type { DocumentParseIndexRead } from './documentParseIndexConsumer';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { parseLocalMaterialToMarkdown } from '../ipc/toolHandlers/parseDocumentHandlers';
import { resolveClosureDataDir } from '../bootstrap/closureUserDirs';
import type { ResolvedModel } from '@closure/shared-contracts';
import {
  nativeGlobalMaterialBindingSchema,
  MATERIAL_CHUNK_STRATEGIES,
  MATERIAL_FORMATS,
  MATERIAL_STATUSES,
  chapterChunkSchema,
  detectConservativeRatingScope,
  materialProvenanceSchema,
  materialQualitySchema,
  materialSchema,
  foldPathForDenyOrKey,
  isMacosSystemJunkName,
} from '@closure/shared-contracts';
import {
  buildChunkIndexText,
  parseChapterMarkers,
  splitChapters,
} from '@closure/shared-contracts/server';
import type {
  PiNativeGlobalMaterialPublication,
  RatingScope,
  SourceRef,
  PiNativeGlobalMaterialParserOriginal,
  ChapterChunk,
  Material,
  MaterialChapterSpan,
  MaterialChunkSpan,
  MaterialFormat,
  MaterialStatus,
  SplitChapterSpan,
} from '@closure/shared-contracts';

import { vectorWriterDb as getDb } from './vectorIntegration';

import {
  buildChapterHeadings,
  chapterShortLabel,
  type ChapterHeadingInfo,
} from './chapterHeadings';

import { getProject, getProjectById } from './projectRepository';
import { deleteDeconProductsByMaterial, failDeconJobsByMaterialForCleanup } from './closure-decon';
import { markCraftTeachingsStaleByMaterial } from './closureCraftCardRepository';
import { getCraftDistillLedger, upsertCraftDistillLedger } from './closureCraftDistillRepository';

import {
  MATERIAL_ALLOWED_EXTENSIONS,
  MATERIAL_MAX_FILE_BYTES,
  derivedRelPathFor,
  ingestMaterial,
  createMaterialNativeOperation,
  isSubtitleFormat,
  mapParagraphRanges,
  materialIdFor,
  materialSourcePath,
  normalizeMaterialRelPath,
  rebuildChaptersFromMarkers,
  type MaterialIngestDeps,
  type MaterialIngestScope,
} from '../ipc/toolHandlers/materialIngest';
import {
  assertGlobalMaterialOwnerBinding,
  captureGlobalMaterialOwnerReadWitness,
  currentGlobalMaterialOwnerBinding,
  getGlobalMaterialOwner,
  getGlobalMaterialsRoot,
  materialDerivedContentHash,
  setGlobalMaterialOwner,
} from './globalMaterialOwnerRef';

export {
  assertGlobalMaterialOwnerBinding,
  captureGlobalMaterialOwnerReadWitness,
  currentGlobalMaterialOwnerBinding,
  getGlobalMaterialsRoot,
  materialDerivedContentHash,
};

import { getLogger } from '../logger';
import {
  DEFAULT_MEDIA_LIMITS,
  LOCAL_VIDEO_FORMATS,
  type MediaLimits,
} from '@closure/shared-contracts/contracts/media-evidence';
import { LocalMediaRuntime } from '../research/media/localMediaRuntime';
import { defaultMediaExecutables } from '../research/media/mediaDependencies';
import type { MediaExecutables } from '../research/media/mediaProcess';
import type { IpcMainInvokeEvent } from 'electron';

// ── Story 10.1 Wave C：材料登记层 + 双车道 chunk 索引器（design §3.1/§3.2/§3.4）──
//
// 索引器家族 pattern 全套（mirror chapterChunkIndexer 宪法形态）：
// - hash-skip：组料 hash 含**章标题集**（F-14——只改派生 .md 章标记标题也触发重索引）+
//   chunk texts；hash 只在整材料向量落齐时写（pending_embed = content_hash NULL，重试粒度
//   = 材料级 all-or-nothing）。
// - crash-consistency（G3 同款）：embed 批量调用（网络）跑在事务**外**；单 WAL 事务内
//   DELETE 旧行（双车道 chunk 行 + vec 行）+ INSERT 新行 + closure_material 回填
//   （🔑 F-02：chunk_spans_json 回填与 chunk 行写入同一事务，掉电不产「有 chunk 行无
//   span」的断链态）。embed 失败 → FTS-only（pending_embed）——下次 reindex 重试补嵌。
// - 章结构真相源 = 派生 .md 章标记（design「closure-* 派生纪律」）：reindexMaterial 重新
//   parseChapterMarkers + rebuildChaptersFromMarkers 取权威章界（AC4 校对闭环——人工改标记/
//   移边界/改标题在重索引路径生效，不依赖登记行缓存），chapters_json / chapterDetection /
//   status 随重索引同步刷新（F-18 两处同值纪律：method 唯一源在 quality.chapterDetection）。
// - 策略 seam（D6 预留③）：MATERIAL_CHUNK_STRATEGIES[kind] 取策略——取不到 = 该 kind 未实施
//   （V1 仅 prose），诚实跳过**不硬编码 prose**（event_stream 等未来值 schema 不拒、索引不跑）。
// - 零章材料 = 全文单伪章照索引（F-09——章界挂起但检索照常，10.2 原料层兜底不断线）。
// - orphan 清理：materials/ 无原件 → 删登记 + 双车道 chunk 行（deleteMaterialRows 单事务）。
// - per-scope 串行队列（enqueueLaneWork——200 件批量 watcher 风暴防线，mirror rebuild
//   in-flight 链 B1 形态：chained promise .then(run,run)，禁 .finally〔unhandled rejection〕；
//   ⚠️ 队列内的 run* 直接调内部 runner，公共入口再 enqueue 会自等死锁）。
// - DI seam（resolveModel/embedBatch/parse/now 注入——测试零网络）。
//
// 双车道 INSERT 取值表（design §3.2〔F-15〕，materialIndexer.test.ts 钉死）：
// - 项目车道 closure_entry：entry_type='material' / source_kind='material' /
//   chapter_id=`${materialId}.ch${i}` / chapter_index=i（材料内章号）/ 章源七列照填（全局
//   span 基面 = 派生 .md 文本）/ visibility='known' / status=NULL（材料无卡状态）/
//   index_text=buildChunkIndexText(chunk.text)（无梗概退化不编造）；entry_id =
//   `${projectId}:${chapter_id}#c${n}`（projectId 前缀防跨项目 PK 碰撞，mirror setting_md）；
//   vec 行 vector_id=entry_id / vector_kind='chunk' / status='' sentinel（vec0 TEXT 拒 NULL）。
// - 全局车道 closure_craft_entry：source_kind='material_chunk' / craft_type='material' /
//   craft_id=`mat:${materialId}.ch${i}#c${n}`（`mat:` 前缀 = 命中渲染器识别材料行的锚）/
//   tags=NULL / source=材料名 / name 追 `·c${n}` 段号；craft_vec 行 vector_id=craft_id /
//   vector_kind='chunk'。searchCraft/query_craft 管线零改动天然含它（无 source_kind 过滤）
//   ——span 经 craft_id 解码回查 closure_material.chunk_spans_json（F-02 全局车道 span
//   唯一落点）。
//
// 范式判据（ADR-3）：分块（chunkChapter 纯函数经策略 seam）+ 标记重建 + 哈希 + 落表 = 全纯
// 代码机械；零语义判断（章界语义判断在 Wave B 两段式分章 + LLM 兜底，本层只消费其存档）。
//
// BMad CR 2026-09-02 修复批（本文件相关）：
// - CR-006：章标记全删 → 回自动分章（design §2.3）——零标记且 regex 重跑 high/medium 可复现
//   章界时刷新登记（消「登记行旧 span（标记基面）vs 伪章 chunk 行（裸文本基面）」分歧）；
//   skip 判定加登记收敛 belt（chapters 漂移不 hash-skip）。
// - CR-007：FTS-only 稳态（无模型 / prevailing mismatch）下既有 pending 行文本面一致 → 跳过
//   重写（消每次启动全量 DELETE+INSERT 空转）；pending_embed 保留，模型恢复照常补嵌。
// - CR-008：listMaterialRows('project') 无 projectId → throw（防跨项目全量静默泄漏）。
// - CR-014：walkMaterialSources 跟随 symlink/junction 常规文件链接（statSync）；坏链 warn 跳过。
// - CR-018：backfill 循环 per-item try/catch（单材料失败不中断车道）。
// - CR-019：resolveLaneForMaterial 空 path 项目记录（''）镜像 null 守卫（防 cwd/materials
//   误 orphan 删活材料）。
// - CR-030：durable 结构化失败（parse-failed/scanned/empty/too-large 且原件仍在）→ status=
//   'failed' 登记行落库；backfill 见 failed 行跳过不重解析（显式 reingest 才重试）。
// - CR-033：MaterialSummaryRow 摘要投影（SQL 不取 chapters_json/chunk_spans_json 大数组）
//   ——listMaterialRowsForLane（watcher/backfill 枚举面）用之；详情面 getMaterialRow 全列。
//
// expected_downstream_consumers:
// - Wave C materialWatcher（materials/ 双车道 watcher → registerMaterial / reindex 路由）。
// - Wave D materialIpc（materials:reingest → registerMaterial；materials:delete 四清 →
//   deleteMaterialRows〔只清 db 不动文件——文件四清归 Wave D delete IPC，D8，本函数即其
//   db 清理复用点〕）+ materials:list → listMaterialRows / getMaterialRow。
// - 10.2 经验文档管线：query_craft 命中 + craft_id 解码回查 chunk_spans（锚定四元组取数面）。
// - 10.3 小说拆解：章可寻址经 chapters_json（章号→span）+ read_file 读派生 .md。

/** 项目车道 chunk 行的 source_kind（与 chapter/setting_md 等同表共存，共享检索面）。 */
export const MATERIAL_SOURCE_KIND = 'material';

/** 全局车道 chunk 行的 source_kind（closure_craft_entry——craft orphan 清扫收窄谓词锚）。 */
export const MATERIAL_CHUNK_SOURCE_KIND = 'material_chunk';

/** Preserve the author capture while parsing and registration wait in the existing lane. */
export type MaterialAuthorGeneration = NonNullable<MaterialIngestDeps['generateText']> & {
  cancel(reason?: string): Promise<void>;
  assertCurrent(): void;
  assertSourceCurrent(ownedCopy?: string): void;
};

export function prepareMaterialAuthorGeneration(
  lane: MaterialLane,
  invocationKey: string,
  sourceRevisions: Record<string, string>,
  validateSource: (ownedCopy?: string) => void,
  globalCapture?: CapturedGlobalMaterialAuthorization,
): MaterialAuthorGeneration {
  if (lane.scope === 'global') {
    const owner = getGlobalMaterialOwner();
    if (globalCapture === undefined || owner === undefined)
      throw new Error('global-material-author-intake-required');
    let cancelled = false;
    // Registration already brackets its source callback with the captured
    // native authority. Keep cancellation and the complete fresh source check
    // here, without recursively repeating the same capture qualification.
    const assertSourceCurrent = (ownedCopy?: string) => {
      if (cancelled) throw new Error('global-material-action-cancelled');
      validateSource(ownedCopy);
    };
    const assertCurrent = () => {
      globalCapture.assertCurrent();
      assertSourceCurrent();
    };
    const generate: NonNullable<MaterialIngestDeps['generateText']> = () => {
      assertCurrent();
      const suffix = owner.globalLLMSuffix(globalCapture);
      throw new Error(suffix.reason);
    };
    return Object.assign(generate, {
      cancel: async () => {
        cancelled = true;
      },
      assertCurrent,
      assertSourceCurrent,
    });
  }
  const projectPath = path.resolve(lane.projectDir);
  const operation = createMaterialNativeOperation({
    projectPath,
    source: 'material-generate',
    invocationKey,
    allowCreate: true,
    sourceRevisions,
    validateSource,
  });
  const generate = (input: Parameters<NonNullable<MaterialIngestDeps['generateText']>>[0]) => {
    if (operation === undefined)
      throw new Error('pi operation: material-operation-core-unavailable');
    return operation.generateText({
      ...input,
      requestKey: `${input.subjectKey ?? 'global'}:${input.requestKey ?? 'generate'}`,
    });
  };
  return Object.assign(generate, {
    cancel: async (reason?: string) => {
      if (operation !== undefined) await operation.cancel(reason);
    },
    assertCurrent: () => {
      validateSource();
      operation?.assertCurrent();
    },
    assertSourceCurrent: () => {
      validateSource();
      operation?.assertCurrent();
    },
  });
}

/** embed 批量尺寸（design §3.2：32 chunks/调用——事务外 best-effort）。 */
export const MATERIAL_EMBED_BATCH_SIZE = 32;

/** 材料车道描述（watcher / backfill / Wave D IPC 的公共入参形态）。 */
export type MaterialLane = { scope: 'project'; projectDir: string } | { scope: 'global' };

export interface ResolvedLane {
  scope: 'project' | 'global';
  materialsRoot: string;
  /** registry 5 位 projectId（project 车道；global 车道 null）。 */
  projectId: string | null;
}

/**
 * 解析车道物理参数。project 车道 materialsRoot = `<project>/materials`、projectId 经注册库
 * （mirror 2.7 as-built：registry 5 位 id，非 meta.id UUID）；未注册 → null（调用方跳过
// ——chapterChunk backfill 同语义：watcher 在项目注册后的事件里自愈）。
 */
export function resolveMaterialLane(lane: MaterialLane): ResolvedLane | null {
  if (lane.scope === 'global') {
    return { scope: 'global', materialsRoot: getGlobalMaterialsRoot(), projectId: null };
  }
  const projectDir = path.resolve(lane.projectDir);
  const projectId = getProject(projectDir)?.projectId ?? null;
  if (projectId === null) return null;
  return { scope: 'project', materialsRoot: path.join(projectDir, 'materials'), projectId };
}

/** 登记行为锚的车道解析（reindexMaterial 用：projectId 取自登记行，registry 反查项目路径）。 */
function resolveLaneForMaterial(material: Material): ResolvedLane | null {
  if (material.scope === 'global') {
    return { scope: 'global', materialsRoot: getGlobalMaterialsRoot(), projectId: null };
  }
  const projectId = material.projectId;
  if (projectId === null) return null;
  const projectPath = getProjectById(projectId)?.path;
  // CR-019：空串 path 镜像 undefined/null 守卫——path.resolve('') = cwd 会让 materialsRoot 落
  // 到 cwd/materials，reindex 的 orphan 判定随即误删活材料（坏登记行防御，mirror 模式 B）。
  if (projectPath === undefined || projectPath === null || projectPath === '') return null;
  return {
    scope: 'project',
    materialsRoot: path.join(path.resolve(projectPath), 'materials'),
    projectId,
  };
}

// ── 车道内相对路径 ↔ source_path（schema 约定：project 带 materials/ 前缀，global 恒等）──

/**
 * 登记行 source_path → materials 根内相对路径；形态不符（防御）→ null。
 * 入参结构性收窄（CR-033：摘要行 MaterialSummaryRow 也走本映射——scope + provenance 足矣）。
 * task2（2026-10-22 channel fix，auditor2）：进一步收窄到 provenance.sourcePath 单字段——
 * db 行观察侧（sourceObserver）只有原始列，无完整 Material 域对象；只读 sourcePath 的
 * 结构面如实声明（完整 Material caller 不变，结构兼容）。
 */
export function relInMaterialsOfSourcePath(
  material: Pick<Material, 'scope'> & { provenance: { sourcePath: string } },
): string | null {
  const rel =
    material.scope === 'project'
      ? material.provenance.sourcePath.startsWith('materials/')
        ? material.provenance.sourcePath.slice('materials/'.length)
        : null
      : material.provenance.sourcePath;
  if (rel === null) return null;
  return normalizeMaterialRelPath(rel);
}

/** 登记行 → 派生 .md 相对 materials 根路径（Wave B derivedRelPathFor 复用）；不可解析 → null。 */
export function derivedRelPathForMaterial(
  material: Pick<Material, 'scope'> & {
    kind?: Material['kind'];
    provenance: { sourcePath: string };
  },
): string | null {
  if (material.kind === 'media') return null;
  const rel = relInMaterialsOfSourcePath(material);
  return rel === null ? null : derivedRelPathFor(rel);
}

// materialDerivedContentHash is re-exported from ./globalMaterialOwnerRef.

// ── id 帮助函数（craft_id 解码回查的编码侧；测试与 Wave D 复用）──

/** 材料章寻址 id（closure_entry.chapter_id / craft_id 的章段）。 */
export function materialChapterRef(materialId: string, chapterIndex: number): string {
  return `${materialId}.ch${chapterIndex}`;
}

/** 项目车道 chunk 行 entry_id（= entry_vec vector_id）。 */
export function materialEntryId(
  projectId: string,
  materialId: string,
  chapterIndex: number,
  chunkIndex: number,
): string {
  return `${projectId}:${materialChapterRef(materialId, chapterIndex)}#c${chunkIndex}`;
}

/** 全局车道 chunk 行 craft_id（= craft_vec vector_id；`mat:` 前缀 = 命中渲染器识别材料行）。 */
export function materialChunkCraftId(
  materialId: string,
  chapterIndex: number,
  chunkIndex: number,
): string {
  return `mat:${materialChapterRef(materialId, chapterIndex)}#c${chunkIndex}`;
}

/**
 * craft_id 解码（F-02 回查缝解码侧，materialChunkCraftId 的逆）：`mat:<materialId>.ch<i>#c<n>`
 * → 组成三元组；非材料行（无 `mat:` 前缀）/ 形态不符 → null。供命中渲染器与测试复用。
 */
export function decodeMaterialChunkCraftId(
  craftId: string,
): { materialId: string; chapterIndex: number; chunkIndex: number } | null {
  const m = /^mat:(mat-[0-9a-f]{12})\.ch(\d+)#c(\d+)$/.exec(craftId);
  if (m === null) return null;
  return {
    materialId: m[1]!,
    chapterIndex: Number.parseInt(m[2]!, 10),
    chunkIndex: Number.parseInt(m[3]!, 10),
  };
}

/**
 * F-02 全局车道消费缝（design §3.2「命中渲染器按 craft_id 前缀 `mat:` 识别材料行,附 span
 * 脚注」）：craft_id 集 → `craftId → chunk span` 映射。每 materialId **一次** SELECT（整材料
 * chunk_spans 一次读出在内存对拍，非每命中全文读）；非材料行 / 登记行缺失 → 该行缺席
 * （best-effort 脚注——回查失败不阻命中渲染，调用方兜底）。
 */
export function lookupMaterialChunkSpans(
  craftIds: readonly string[],
): Map<string, MaterialChunkSpan> {
  const out = new Map<string, MaterialChunkSpan>();
  const seenMaterials = new Set<string>();
  for (const craftId of craftIds) {
    const decoded = decodeMaterialChunkCraftId(craftId);
    if (decoded === null || seenMaterials.has(decoded.materialId)) continue;
    seenMaterials.add(decoded.materialId);
    const material = getMaterialRow(decoded.materialId);
    if (material === null) continue;
    for (const span of material.chunkSpans) {
      out.set(materialChunkCraftId(decoded.materialId, span.chapterIndex, span.chunkIndex), span);
    }
  }
  return out;
}

// ── 登记层 repository（纯函数，mirror assetRepository 惯例；同步保持同步）──

const migratedMaterialRatingScopeDbs = new WeakSet<object>();

/**
 * Wave A1 · 根治 M-P0-06 路径 C：为 `closure_material` 幂等补齐物理 `rating_scope` 列与索引
 * （向后兼容旧库，不触碰 `db/index.ts`）。默认 `'general'`，导入/重索引按来源与内容标签保守判定。
 */
export function ensureClosureMaterialRatingScopeColumn(db = getDb()): void {
  if (migratedMaterialRatingScopeDbs.has(db)) return;
  try {
    const cols = db.prepare('PRAGMA table_info("closure_material")').all() as Array<{
      name: string;
    }>;
    if (!Array.isArray(cols) || cols.length === 0) return;
    if (!cols.some((c) => c.name === 'rating_scope')) {
      db.exec(
        "ALTER TABLE closure_material ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only'))",
      );
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_closure_material_rating_scope ON closure_material (scope, rating_scope)',
    );
    migratedMaterialRatingScopeDbs.add(db);
  } catch {
    // 兼容仅实现最小子集方法的单测 mock DB；不缓存，待真实 DB 接管后再补齐
  }
}

interface MaterialRow {
  material_id: string;
  scope: string;
  project_id: string | null;
  kind: string;
  name: string;
  source_path: string;
  format: string;
  provenance_json: string;
  quality_json: string;
  chapters_json: string;
  chunk_spans_json: string;
  content_hash: string;
  source_byte_hash: string | null;
  char_count: number;
  status: string;
  rating_scope?: string | null;
}

function rowToMaterial(r: MaterialRow): Material | null {
  // tolerant（mirror CR-E6）：坏 JSON/坏行跳过不崩调用方——登记层是 DERIVED 可重建面。
  try {
    const ratingScope: RatingScope | undefined =
      r.rating_scope === 'adult_only'
        ? 'adult_only'
        : r.rating_scope === 'general'
          ? 'general'
          : undefined;
    return materialSchema.parse({
      materialId: r.material_id,
      scope: r.scope,
      projectId: r.project_id,
      kind: r.kind,
      name: r.name,
      format: r.format,
      provenance: JSON.parse(r.provenance_json),
      quality: JSON.parse(r.quality_json),
      chapters: JSON.parse(r.chapters_json),
      chunkSpans: JSON.parse(r.chunk_spans_json),
      contentHash: r.content_hash,
      // S7：NULL = legacy 行（无字节指纹）——ABSENT 不冒充任何指纹值。
      ...(r.source_byte_hash !== null ? { sourceByteHash: r.source_byte_hash } : {}),
      ...(ratingScope !== undefined ? { ratingScope } : {}),
      status: r.status,
    });
  } catch {
    return null;
  }
}

const MATERIAL_COLS =
  'material_id, scope, project_id, kind, name, source_path, format, provenance_json, quality_json, chapters_json, chunk_spans_json, content_hash, source_byte_hash, char_count, status, rating_scope';

/** Decode the exact retained SQL registration preimage with the same projection as getMaterialRow. */
export function materialFromRowSnapshot(value: string): Material | null {
  let row: MaterialRow;
  try {
    row = JSON.parse(value) as MaterialRow;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return rowToMaterial(row);
}

export function getMaterialRow(materialId: string): Material | null {
  const db = getDb();
  ensureClosureMaterialRatingScopeColumn(db);
  const row = db
    .prepare(`SELECT ${MATERIAL_COLS} FROM closure_material WHERE material_id=?`)
    .get(materialId) as MaterialRow | undefined;
  return row === undefined ? null : rowToMaterial(row);
}

// ── 摘要投影（CR-033）──

/**
 * 登记行摘要投影（CR-033）：**不含 chapters / chunkSpans**——列表/枚举面（watcher derived
 * 路由 / backfill 孤儿清扫 / materials:list）消费不到两个大数组，SQL 层就不取不 parse
 * （两百份语料 × 每份数百 chunk span 的 JSON 解析是纯浪费）。详情面用 getMaterialRow 全列。
 */
export interface MaterialSummaryRow {
  materialId: string;
  scope: 'project' | 'global';
  projectId: string | null;
  kind: string;
  name: string;
  format: MaterialFormat;
  provenance: Material['provenance'];
  quality: Material['quality'];
  charCount: number;
  status: MaterialStatus;
  contentHash: string;
  /** 原始源字节指纹（S7）；undefined = legacy 行（mtime 单轴旧信任语义）。 */
  sourceByteHash?: string;
  /** Wave A1 · M-P0-06 路径 C：物理 `rating_scope` 分轨标签（旧库缺省回落 `'general'`）。 */
  ratingScope?: RatingScope;
}

const MATERIAL_SUMMARY_COLS =
  'material_id, scope, project_id, kind, name, format, provenance_json, quality_json, content_hash, source_byte_hash, char_count, status, rating_scope';

interface MaterialSummarySqlRow {
  material_id: string;
  scope: string;
  project_id: string | null;
  kind: string;
  name: string;
  format: string;
  provenance_json: string;
  quality_json: string;
  content_hash: string;
  source_byte_hash: string | null;
  char_count: number;
  status: string;
  rating_scope?: string | null;
}

function rowToSummaryRow(r: MaterialSummarySqlRow): MaterialSummaryRow | null {
  // tolerant（mirror rowToMaterial）：坏 JSON/坏行跳过不崩调用方——登记层是 DERIVED 可重建面。
  try {
    if (r.scope !== 'project' && r.scope !== 'global') return null;
    if (!MATERIAL_FORMATS.includes(r.format as MaterialFormat)) return null;
    if (!MATERIAL_STATUSES.includes(r.status as MaterialStatus)) return null;
    const ratingScope: RatingScope | undefined =
      r.rating_scope === 'adult_only'
        ? 'adult_only'
        : r.rating_scope === 'general'
          ? 'general'
          : undefined;
    return {
      materialId: r.material_id,
      scope: r.scope,
      projectId: r.project_id,
      kind: r.kind,
      name: r.name,
      format: r.format as MaterialFormat,
      provenance: materialProvenanceSchema.parse(JSON.parse(r.provenance_json)),
      quality: materialQualitySchema.parse(JSON.parse(r.quality_json)),
      charCount: r.char_count,
      status: r.status as MaterialStatus,
      contentHash: r.content_hash,
      ...(r.source_byte_hash !== null ? { sourceByteHash: r.source_byte_hash } : {}),
      ...(ratingScope !== undefined ? { ratingScope } : {}),
    };
  } catch {
    return null;
  }
}

/** project 车道枚举的 projectId 必备守卫（CR-008——防跨项目全量静默泄漏）。 */
function requireProjectIdForScope(projectId?: string): string {
  if (projectId === undefined || projectId === null) {
    // 镜像坏参模式 B（invariant 违反即抛）：'project' 车道无 projectId 的枚举会静默退化成
    // 跨项目全量（WHERE 只按 scope）——调用方拿到的脏结果无法在下游察觉。
    throw new Error(
      'listMaterialRows/listMaterialSummaries: project 车道必须携带 registry projectId（CR-008）',
    );
  }
  return projectId;
}

/**
 * 车道登记行全列枚举（详情/回查面）。⚠️ CR-008：project 车道无 projectId → throw。
 * 列表/枚举面请用 listMaterialSummaries（CR-033 摘要投影，不取大数组两列）。
 */
export function listMaterialRows(scope: 'project' | 'global', projectId?: string): Material[] {
  const db = getDb();
  ensureClosureMaterialRatingScopeColumn(db);
  const rows: MaterialRow[] =
    scope === 'project'
      ? (db
          .prepare(`SELECT ${MATERIAL_COLS} FROM closure_material WHERE scope=? AND project_id=?`)
          .all(scope, requireProjectIdForScope(projectId)) as MaterialRow[])
      : (db
          .prepare(`SELECT ${MATERIAL_COLS} FROM closure_material WHERE scope=?`)
          .all(scope) as MaterialRow[]);
  return rows.flatMap((r) => {
    const m = rowToMaterial(r);
    return m === null ? [] : [m];
  });
}

/**
 * 车道登记行摘要枚举（CR-033：SQL 不取 chapters_json / chunk_spans_json——materials:list /
 * watcher / backfill 等列表面专用）。project 车道无 projectId → throw（CR-008 同守卫）。
 */
export function listMaterialSummaries(
  scope: 'project' | 'global',
  projectId?: string,
): MaterialSummaryRow[] {
  const db = getDb();
  ensureClosureMaterialRatingScopeColumn(db);
  const rows: MaterialSummarySqlRow[] =
    scope === 'project'
      ? (db
          .prepare(
            `SELECT ${MATERIAL_SUMMARY_COLS} FROM closure_material WHERE scope=? AND project_id=?`,
          )
          .all(scope, requireProjectIdForScope(projectId)) as MaterialSummarySqlRow[])
      : (db
          .prepare(`SELECT ${MATERIAL_SUMMARY_COLS} FROM closure_material WHERE scope=?`)
          .all(scope) as MaterialSummarySqlRow[]);
  return rows.flatMap((r) => {
    const s = rowToSummaryRow(r);
    return s === null ? [] : [s];
  });
}

/**
 * 车道登记行摘要枚举（lane 形态便捷面——project 车道内部解析 registry projectId）。
 * CR-033：返回摘要投影（watcher derived 路由 / backfill 取数面——大数组零消费）。
 */
export function listMaterialRowsForLane(lane: MaterialLane): MaterialSummaryRow[] {
  const resolved = resolveMaterialLane(lane);
  if (resolved === null) return [];
  return resolved.scope === 'project'
    ? resolved.projectId !== null
      ? listMaterialSummaries('project', resolved.projectId)
      : []
    : listMaterialSummaries('global');
}

/**
 * F-05 防清 COALESCE：provenance 的 UI 可后补字段（medium/tier/author/lang/originDate/
 * description——摄取管线恒写缺省 'other'/'unspecified'/null，任何既有非空值都来自用户策展
 * 〔Wave D 单行表单 / E10.2a 简介多行 + 标题〕）在重摄取时保留不清（mirror
 * worldStateRepository subject COALESCE CR-E2 + attachmentMeta derivedOf 不盲覆 CR-017）。
 * E10.2a〔F-03〕description 入列——不加则重摄取静默清掉用户后补的简介，正是该函数当年要防
 * 的事。E10.4〔P2〕url 第七字段入列——在线通道 reingest/重导入不清溯源 URL（漏加则 watcher
 * 默认 provenance 重登记即清掉预填 url，正是该函数要防的事；本地文件材料两侧恒 null 无行为差）。
 * 管线事实字段（sourcePath/via/extractor/ingestedAt）恒取新值。
 */
function preserveCuratedProvenance(
  fresh: Material['provenance'],
  existing: Material | null,
): Material['provenance'] {
  if (existing === null) return fresh;
  const old = existing.provenance;
  return {
    ...fresh,
    medium: old.medium ?? fresh.medium,
    tier: old.tier ?? fresh.tier,
    author: old.author ?? fresh.author,
    lang: old.lang ?? fresh.lang,
    originDate: old.originDate ?? fresh.originDate,
    description: old.description ?? fresh.description,
    url: old.url ?? fresh.url,
  };
}

/**
 * 登记 upsert（materialSchema 全字段 JSON 列）。冲突键 = material_id（路径身份，F-19——
 * 同路径换内容 = 同 ID 重摄取幂等）；UNIQUE(scope, source_path) 是双保险。
 * ⚠️ chunk_spans_json **不在 UPDATE 集**——它是索引器事务的回填面（F-02），登记 upsert
 * 只在首插时写 []（Wave B 成功路径恒 []），重索引事务独占后续写。source_byte_hash 冲突时
 * COALESCE 保旧（S7）：调用方未重算字节指纹（REUSE/delete-pending spread 等）不抹既有值。
 * task2（2026-10-22 channel fix，auditor3）：`clearSourceByteHash` 显式清缝——failed 行重落
 * 而本次失败无消费指纹时（读取前失败：missing/unsupported/too-large/read-failed），旧指纹
 * 不得残留冒充「这些字节的失败已按指纹记账」（会让修复后的 backfill 误判 skip）。
 */
export function upsertMaterialRow(
  material: Material,
  opts: { clearSourceByteHash?: boolean } = {},
): void {
  assertMaterialMutationOpen(material);
  const db = getDb();
  ensureClosureMaterialRatingScopeColumn(db);
  const existing = getMaterialRow(material.materialId);
  const provenance = preserveCuratedProvenance(material.provenance, existing);
  // E10.2a 标题防清（mirror preserveCuratedProvenance 哲学）：materialId 是路径身份、同路径
  // stem 恒定，故既有行 name ≠ 摄取产物 name（stem）必是用户经 materials:update-name 策展的
  // 标题——重摄取保留不清。要改回 stem 走表单改名（update-name 收任意非空值）。
  const name = existing !== null ? existing.name : material.name;
  // 保守判定 rating_scope：只要输入或既有行（同内容/未显式覆写）或文件名/标题命中成人信号即落 'adult_only'
  const preservedAdultScope =
    existing?.ratingScope === 'adult_only' &&
    (material.ratingScope === undefined || existing.contentHash === material.contentHash)
      ? 'adult_only'
      : material.ratingScope;
  const ratingScope: RatingScope = detectConservativeRatingScope({
    explicitScope: preservedAdultScope,
    name,
    filePath: material.provenance.sourcePath,
    title: provenance.description ?? undefined,
  });
  db.transaction(() => {
    const sourceByteHash =
      opts.clearSourceByteHash === true
        ? material.sourceByteHash
        : (material.sourceByteHash ?? existing?.sourceByteHash);
    if (
      existing &&
      (existing.contentHash !== material.contentHash ||
        existing.sourceByteHash !== sourceByteHash ||
        material.status === 'delete-pending')
    )
      deleteDocumentParseRows(existing);
    db.prepare(
      `INSERT INTO closure_material
         (material_id, scope, project_id, kind, name, source_path, format,
          provenance_json, quality_json, chapters_json, chunk_spans_json,
          content_hash, source_byte_hash, char_count, status, rating_scope, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(material_id) DO UPDATE SET
         kind=excluded.kind,
         name=excluded.name,
         source_path=excluded.source_path,
         format=excluded.format,
         provenance_json=excluded.provenance_json,
         quality_json=excluded.quality_json,
         chapters_json=excluded.chapters_json,
         content_hash=excluded.content_hash,
         source_byte_hash=${
           opts.clearSourceByteHash === true
             ? 'excluded.source_byte_hash'
             : 'COALESCE(excluded.source_byte_hash, closure_material.source_byte_hash)'
         },
         char_count=excluded.char_count,
         status=excluded.status,
         rating_scope=excluded.rating_scope,
         updated_at=datetime('now')`,
    ).run(
      material.materialId,
      material.scope,
      material.projectId,
      material.kind,
      name,
      material.provenance.sourcePath,
      material.format,
      JSON.stringify(provenance),
      JSON.stringify(material.quality),
      JSON.stringify(material.chapters),
      JSON.stringify(material.chunkSpans), // 仅 INSERT 分支消费（见上方 ⚠️；冲突分支不读它）
      material.contentHash,
      material.sourceByteHash ?? null, // S7：调用方未带（REUSE/delete-pending spread 等）→ NULL → COALESCE 保旧值
      material.quality.charCount,
      material.status,
      ratingScope,
    );
  })();
}

/** Derived parser rows require the actual current owning namespace, not a sourceId-only SQL trigger. */
function deleteDocumentParseRows(material: Material): void {
  let namespace: Parameters<typeof documentParseRowOwned>[1];
  if (material.scope === 'project') {
    const registration = material.projectId ? getProjectById(material.projectId) : undefined;
    if (!registration?.path) return;
    const resolved = resolveProjectWorkIdentity(registration.path);
    if (!resolved.ok || resolved.identity.registryId !== material.projectId) return;
    namespace = {
      kind: 'project',
      projectPath: registration.path,
      workId: resolved.identity.workId,
      registryId: resolved.identity.registryId,
    };
  } else {
    const binding = currentGlobalMaterialOwnerBinding();
    if (!binding) return;
    captureGlobalMaterialOwnerReadWitness(binding).assertCurrent();
    namespace = binding.scope;
  }
  const db = getDb(),
    project = material.scope === 'project';
  const table = project ? 'closure_entry' : 'closure_craft_entry',
    column = project ? 'entry_id' : 'craft_id';
  const rows = (
    project
      ? db
          .prepare(`SELECT ${column} AS id,source_proof_json FROM ${table}
    WHERE source_kind='document_parse' AND project_id=?
    AND CASE WHEN json_valid(source_proof_json) THEN json_extract(source_proof_json,'$.documentParse.sourceId') END=?`)
          .all(material.projectId, material.materialId)
      : db
          .prepare(`SELECT ${column} AS id,source_proof_json FROM ${table} WHERE source_kind='document_parse'
    AND CASE WHEN json_valid(source_proof_json) THEN json_extract(source_proof_json,'$.documentParse.sourceId') END=?`)
          .all(material.materialId)
  ) as Array<{ id: string; source_proof_json: string | null }>;
  for (const row of rows)
    if (documentParseRowOwned(row.source_proof_json, namespace, material.materialId)) {
      db.prepare(`DELETE FROM ${table} WHERE ${column}=? AND source_kind='document_parse'`).run(
        row.id,
      );
    }
}

// ── 双车道 chunk 行删除（orphan / 重索引前清场共用；单事务）──

/** LIKE 前缀转义（mirror chapterChunkIndexer escapeVecPrefix——`_`/`%` 通配符纪律）。 */
function escapeLikePrefix(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Retire recorded material addresses, including vector-only remnants without an entry delete trigger. */
function retireMaterialPayloads(materialId: string, material: Material | null): void {
  getDb()
    .prepare(`UPDATE closure_vector_payload SET retired=1 WHERE policy=? AND owner_kind IN ('entry','craft')
    AND EXISTS (SELECT 1 FROM json_each(source_json,'$.refs') ref
      WHERE json_extract(ref.value,'$.domain')='material' AND json_extract(ref.value,'$.sourceId')=?)
    AND (? IS NULL OR json_extract(binding_json,'$.work.namespace')=?)
    AND (? IS NULL OR json_extract(binding_json,'$.work.registryId')=?)`)
    .run(
      VECTOR_POLICIES.materials,
      materialId,
      material?.scope ?? null,
      material?.scope ?? null,
      material?.scope === 'project' ? material.projectId : null,
      material?.scope === 'project' ? material.projectId : null,
    );
}

/**
 * 删一个材料的全部派生行：登记行 + 该车道 chunk 行（entry/craft entry 行删除触发器同步清
 * FTS）+ vec 行（前缀删——孤儿 vec 行一并清，防同 PK 重索引死循环，mirror E5）。**不动
 * 文件**（原件/派生 .md 四清归 Wave D materials:delete IPC，D8——本函数是它的 db 清理复用点）。
 *
 * E10.2b W3.4 尾部钩子（材料删除联动，F-07 触发③）：db 清理后 best-effort 把该材料的手艺卡
 * 讲法标 stale + 台账 status='material-deleted'（经单卡 repository——卡保留快照仍在，防孤儿
 * 卡失锚不知情）。钩子失败只 warn 绝不阻删除（mirror notifyRegistered 吞错纪律）。
 */
export function deleteMaterialRows(materialId: string): void {
  const db = getDb();
  const material = getMaterialRow(materialId);
  if (material) assertMaterialMutationOpen(material);
  else if ([...inflightLaneWork.values()].some((entry) => entry.restoreOwner))
    throw new Error('restore-material-owner-unresolved');
  if (material === null) {
    // 登记行已不在（或坏行）：projectId-agnostic 双车道兜底扫一遍 chunk 行（半删/登记行损坏
    // 形态；materialId 路径身份全局唯一——task2 S1/S2 起 project 车道哈希输入含 projectId，
    // 存量撞车行经 materialIdentityMigration 改名收敛——前缀删不依赖登记行反解 projectId）。
    db.transaction(() => {
      retireMaterialPayloads(materialId, null);
      db.prepare(
        "DELETE FROM closure_entry WHERE source_kind='material' AND chapter_id LIKE ? ESCAPE '\\'",
      ).run(`${escapeLikePrefix(materialId)}.ch%`);
      deleteChunkRows('global', materialId, null);
      db.prepare('DELETE FROM closure_material WHERE material_id=?').run(materialId);
    })();
  } else {
    db.transaction(() => {
      deleteDocumentParseRows(material);
      retireMaterialPayloads(materialId, material);
      deleteChunkRows(material.scope, materialId, material.projectId);
      db.prepare('DELETE FROM closure_material WHERE material_id=?').run(materialId);
    })();
  }
  notifyCraftDistillMaterialDeleted(materialId);
}

/** E10.2b W3.4：材料删除 → 手艺卡讲法 stale + 台账 material-deleted（best-effort 尾钩，NEVER throws）。 */
function notifyCraftDistillMaterialDeleted(materialId: string): void {
  try {
    markCraftTeachingsStaleByMaterial(materialId);
    const ledger = getCraftDistillLedger(materialId);
    if (ledger !== null) {
      upsertCraftDistillLedger({ ...ledger, status: 'material-deleted', phase: null });
    }
  } catch (err) {
    getLogger().warn(
      { err: errMsg(err), materialId },
      'material delete: craft card stale hook failed - continuing (cards keep quote snapshots)',
    );
  }
}

function deleteChunkRows(
  scope: 'project' | 'global',
  materialId: string,
  projectId: string | null,
): void {
  const db = getDb();
  if (scope === 'project' && projectId !== null) {
    db.prepare(
      "DELETE FROM closure_entry WHERE project_id=? AND source_kind='material' AND chapter_id LIKE ? ESCAPE '\\'",
    ).run(projectId, `${escapeLikePrefix(materialId)}.ch%`);
    return;
  }
  if (scope === 'project') {
    // 防御带（mirror 下方 null-material 兜底扫）：project 车道登记行但 projectId 缺失——
    // 坏行形态（正常管线 registerMaterial 恒经 registry 解析，不写此形态；坏行多来自手改
    // db）。projectId 无关前缀扫，不让 chunk 行在登记行删除后成为永久孤儿。

    db.prepare(
      "DELETE FROM closure_entry WHERE source_kind='material' AND chapter_id LIKE ? ESCAPE '\\'",
    ).run(`${escapeLikePrefix(materialId)}.ch%`);
    return;
  }
  if (scope === 'global') {
    db.prepare(
      "DELETE FROM closure_craft_entry WHERE source_kind='material_chunk' AND craft_id LIKE ? ESCAPE '\\'",
    ).run(`${escapeLikePrefix(`mat:${materialId}`)}.ch%`);
  }
}

// ── task2 source lifecycle（S7/ACS6，2026-10-21）：材料删除补偿（delete-pending 生命周期）──
//
// 复活向量（本块根治的缺陷）：materials:delete 的 unlink 因 Windows 文件占用（EBUSY/EPERM）
// 失败 → 旧实现 warn 后照样清登记行 → 原件仍在 → 下一次 watcher 事件 / backfill 扫描
// registerMaterial 重新登记——用户删了的材料静默复活（ACS6「不静默复活」；孤儿路径只清
// 「文件不在」的行，管不住「文件还在」的行）。修复：unlink 失败 → 登记行保留并置
// status='delete-pending'（持久删除意图），四个补偿入口重试 unlink：
//   ① runRegisterMaterial 顶部门（watcher / backfill / 显式导入的公共路径）
//   ② runReindexMaterial 顶部门（watcher .derived 路由）
//   ③ runBackfillMaterials 步骤 1（车道扫描路由）
//   ④ materialWatcher start() sweep（车道启动扫一遍）
// 完成判定（root 裁决 2026-10-21 + producer-proof 轮收紧）= 两侧各得落地证明：缺席
// （absence proof，缺席 ≠ 替换证据）或**受理边界证明后 unlink**——受理时捕获的
// delete_proof_json（两侧字节指纹 + 车道根 realpath；materialIpc 受理边界
// captureMaterialDeleteProof）与在场事实一致（车道根本身未重指、路径未 symlink/未出车道、
// 未被外来登记占用、在场字节 = 捕获指纹）→ clearPendingDeletionRows（deleteMaterialRows +
// 拆书产物清理，mirror ipc CR-2 补偿）。证明不了的在场字节（替换内容 / 捕获时缺席之后来者 /
// legacy 无证明挂起行 / 外来占用 / 车道根重指）**存活**，挂起行（tombstone）保留；补偿侧
// 永不改写证明。行存在期间 materialId（路径身份，UNIQUE 键）阻止
// 重登记——复活在结构上不可达。车道不可解析（project 已不在注册库）时行保持挂起**不**删除：
// 孤儿路径会把仍在磁盘上的文件当「新材料」登记回来；项目将来重注册时 ① 会再试完成。

/**
 * 原始源字节指纹（sha256:64hex）。读失败/文件消失 → undefined——ABSENT ≠ 任何指纹值。
 * 流式哈希（1MB 窗）：材料源可达数百 MB，整文件 readFileSync 会把全文驻留内存
 * （CR-10-17-source-lifecycle-integrity-24）；流式语义不变、内存有界。
 */
export function hashSourceFileBytes(absPath: string): string | undefined {
  try {
    const hash = createHash('sha256');
    const fd = openSync(absPath, 'r');
    try {
      const window = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const read = readSync(fd, window, 0, window.length, null);
        if (read === 0) break;
        hash.update(window.subarray(0, read));
      }
    } finally {
      closeSync(fd);
    }
    return `sha256:${hash.digest('hex')}`;
  } catch {
    return undefined;
  }
}

/**
 * 受理删除边界捕获的**接受文件证明**（closure_material.delete_proof_json 行形状，version 1）。
 * root 2026-10-21 producer-proof（Outcome 1）：挂起补偿的 unlink 资格不再以「结构性归属」或
 * 登记行 source_byte_hash 事后推断——以删除**受理时**捕获的两钟在场字节指纹 + 车道根 realpath
 * 为准。捕获时缺席（null）≠ 任何指纹值：之后该路径在场即替换字节，永受保护。
 */
export interface MaterialDeleteProof {
  readonly version: 1;
  readonly capturedAtMs: number;
  /** 捕获时车道 materialsRoot 的 realpath（补偿时重验——车道根自身 symlink/祖先重指即失效保护）。 */
  readonly materialsRootReal: string;
  /** 源原件字节指纹（sha256:64hex）；null = 捕获时缺席/不可读。 */
  readonly sourceSha256: string | null;
  /** 派生镜像字节指纹（同上——派生侧同样须证明，结构性归属不再豁免）。 */
  readonly derivedSha256: string | null;
}

/** delete_proof_json 解析（行是历史 JSON，不假设上游形状）；坏形状 → undefined（按无证明处理）。 */
function parseMaterialDeleteProof(json: string | null): MaterialDeleteProof | undefined {
  if (typeof json !== 'string' || json.length === 0) return undefined;
  try {
    const parsed = JSON.parse(json) as Partial<MaterialDeleteProof>;
    if (parsed.version !== 1) return undefined;
    if (typeof parsed.materialsRootReal !== 'string' || parsed.materialsRootReal.length === 0)
      return undefined;
    if (typeof parsed.capturedAtMs !== 'number' || !Number.isFinite(parsed.capturedAtMs))
      return undefined;
    if (parsed.sourceSha256 !== null && typeof parsed.sourceSha256 !== 'string') return undefined;
    if (parsed.derivedSha256 !== null && typeof parsed.derivedSha256 !== 'string') return undefined;
    return {
      version: 1,
      capturedAtMs: parsed.capturedAtMs,
      materialsRootReal: parsed.materialsRootReal,
      sourceSha256: parsed.sourceSha256 ?? null,
      derivedSha256: parsed.derivedSha256 ?? null,
    };
  } catch {
    return undefined;
  }
}

/** 挂起行的受理删除证明直读（不经 materialSchema——登记层 Zod 面不承载删除生命周期证据）。 */
function readMaterialDeleteProof(materialId: string): MaterialDeleteProof | undefined {
  const row = getDb()
    .prepare('SELECT delete_proof_json FROM closure_material WHERE material_id=?')
    .get(materialId) as { delete_proof_json: string | null } | undefined;
  return row === undefined ? undefined : parseMaterialDeleteProof(row.delete_proof_json);
}

/**
 * 在**受理删除边界**（unlink 尝试前，materialIpc deleteMaterial 调用）捕获接受文件证明：源/
 * 派生两侧在场字节指纹 + 车道根 realpath。纯捕获不落库——证明与挂起意图一并持久
 * （setMaterialDeletePending 第二参）；删除全程成功时随登记行一起消失。行不在/rel 形态坏/
 * 车道不可解析 → null（挂起行将无证明 = 诚实未决，不冒充已证明）。补偿侧只读不写——
 * 替换字节永不在事后被 bless（「缺席 ≠ 替换证据」的双向面）。
 */
export function captureMaterialDeleteProof(materialId: string): MaterialDeleteProof | null {
  const material = getMaterialRow(materialId);
  if (material === null) return null;
  const rel = relInMaterialsOfSourcePath(material);
  if (rel === null) return null;
  const lane = resolveLaneForMaterial(material);
  if (lane === null) return null;
  try {
    return {
      version: 1,
      capturedAtMs: Date.now(),
      materialsRootReal: realpathSync(lane.materialsRoot),
      sourceSha256: hashSourceFileBytes(path.join(lane.materialsRoot, rel)) ?? null,
      derivedSha256:
        material.kind === 'media'
          ? null
          : (hashSourceFileBytes(path.join(lane.materialsRoot, derivedRelPathFor(rel))) ?? null),
    };
  } catch {
    return null;
  }
}

/**
 * 登记行置 delete-pending + 受理删除证明（materialIpc deleteMaterial 的挂起分支）。
 * proof 缺席（legacy 边界/捕获失败）→ delete_proof_json 置 NULL——补偿按无证明诚实未决
 * （两侧存活）。行不在 → throw（调用方兜底回退全清）。证明经直接 UPDATE 落列
 * （upsertMaterialRow 的冲突 SET 面不承载本列；upsert 后重写使本调用成为证明的唯一落笔点）。
 */
export function setMaterialDeletePending(
  materialId: string,
  proof?: MaterialDeleteProof | null,
): void {
  const row = getMaterialRow(materialId);
  if (row) assertMaterialMutationOpen(row);
  if (row === null) {
    throw new Error(`setMaterialDeletePending: material row missing (${materialId})`);
  }
  // 单事务原子落「挂起状态 + 证明」（review Edge-5/Blind-16 2026-10-21：两语句裂开时崩溃会把
  // 已捕获证明静默降级成无证明行）；UPDATE changes=0（行被并发删）→ 抛错让调用方诚实失败，
  // 不静默假设挂起已置。
  const setPending = getDb().transaction(() => {
    upsertMaterialRow({ ...row, status: 'delete-pending' });
    const update = getDb()
      .prepare('UPDATE closure_material SET delete_proof_json = ? WHERE material_id = ?')
      .run(proof === null || proof === undefined ? null : JSON.stringify(proof), materialId);
    if (update.changes === 0) {
      throw new Error(`setMaterialDeletePending: row vanished during update (${materialId})`);
    }
  });
  setPending();
}

/**
 * 本车道 delete-pending 行占用的 **materials 根内相对路径** 集合（root 裁决 2026-10-21
 * import preflight）：挂起路径是删除意图的保留地——导入须在**字节拷入前**避让（拒绝或改选
 * 未占用唯一名），不得先拷入再靠登记门失败（那会在受保护的意图路径上制造本属删除面的新
 * 字节）。project 车道 source_path 带 `materials/` 前缀（schema 约定），此处剥前缀对齐
 * import 落盘 rel 口径（mirror relInMaterialsOfSourcePath）。
 */
export function pendingDeletionSourcePathsForLane(
  scope: 'project' | 'global',
  projectId: string | null,
): ReadonlySet<string> {
  const rows = getDb()
    .prepare(
      "SELECT source_path FROM closure_material WHERE status = 'delete-pending' AND scope = ? AND COALESCE(project_id, '') = COALESCE(?, '')",
    )
    .all(scope, projectId) as Array<{ source_path: string }>;
  const out = new Set<string>();
  for (const row of rows) {
    const rel =
      scope === 'project'
        ? row.source_path.startsWith('materials/')
          ? normalizeMaterialRelPath(row.source_path.slice('materials/'.length))
          : null
        : normalizeMaterialRelPath(row.source_path);
    if (rel !== null) out.add(rel);
  }
  return out;
}

/** 删除补偿重试结果（completed = 删除意图已完整落地，行已清）。 */
export interface PendingMaterialDeletionResult {
  completed: boolean;
  materialId: string;
  sourceRemoved: boolean;
  derivedRemoved: boolean;
}

/**
 * 删除补偿核心：对 delete-pending 行重试 unlink——**root 裁决 2026-10-21 + producer-proof 轮**：
 * 在场文件须先证明是被受理原件（该侧捕获指纹相等；捕获缺席 = 该侧本无文件，在场即替换）
 * 且路径未被 symlink/重指/外来登记占用，证明不了 → 字节存活、保持挂起（下次入口再试）；
 * 无证明行：车道根常规且两侧皆缺席 → 完成，在场侧存活。两侧各得落地证明（缺席或证明后
 * 删除）→ 清行 + 拆书产物（完成）。非 delete-pending 行（含行不在）→ null（幂等 no-op——
 * 入口可无条件调用）。source_path 形态坏 → 无可寻址文件可重试，按删除意图直接清。本模块
 * db 层不发 IPC 通知（materialNotify imports electron——分层；通知归调用方）。
 */
export function completePendingMaterialDeletion(
  materialId: string,
): PendingMaterialDeletionResult | null {
  const material = getMaterialRow(materialId);
  if (material === null || material.status !== 'delete-pending') return null;
  assertMaterialMutationOpen(material);
  const rel = relInMaterialsOfSourcePath(material);
  if (rel === null) {
    clearPendingDeletionRows(materialId);
    return { completed: true, materialId, sourceRemoved: true, derivedRemoved: true };
  }
  const lane = resolveLaneForMaterial(material);
  if (lane === null) {
    // 车道不可解析（project 未注册等）：保持挂起——孤儿式清行会让磁盘上的文件复活为新材料。
    getLogger().warn(
      { materialId, scope: material.scope, projectId: material.projectId },
      'material delete compensation: lane unresolvable - staying delete-pending',
    );
    return { completed: false, materialId, sourceRemoved: false, derivedRemoved: false };
  }
  // root 裁决（research/delete-compensation-root-adjudication-20261021.md）+ producer-proof 轮
  // （2026-10-21）收紧：删除意图授权移除的是**受理时的接受文件**，不是恰好落在同一路径上的
  // 更新字节。资格凭据 = 受理边界捕获的 delete_proof_json（captureMaterialDeleteProof）：
  //  - 无证明（legacy 挂起行/捕获失败）→ 在场侧存活（不可证即保护）；车道根常规且两侧皆
  //    缺席 → 意图已落地完成（缺席 ≠ 替换证据，CR-6 终裁；不按 source_byte_hash 或结构性
  //    归属事后推断在场字节）；
  //  - 车道根自身 symlink/非常规目录或 realpath ≠ 捕获时 materialsRootReal（根或祖先重指）
  //    → 两侧存活（**先查车道根本身**，不只查已重指 laneRootReal 之下的 fileReal）；
  //  - 在场文件指纹 ≠ 证明指纹（含「捕获时缺席但现在在场」）→ 替换字节，存活；
  //  - 缺席 → 意图已落地；指纹相等 → 现在落地 unlink。
  // 证明不了的在场字节存活，挂起行（tombstone）保留——行存在期间 materialId（路径身份，
  //  UNIQUE 键）阻止重登记，复活在结构上不可达。无第二删除协调器、无递归删除；补偿侧永不
  //  改写证明（不事后 bless 替换字节）。
  // 单侧资格 = 与初始移除（materialIpc deleteMaterial）**同一实现** qualifyMaterialSideUnlink
  // （root 2026-10-21 post-review：不维护两套分叉资格）。无证明（legacy 挂起行/受理时捕获
  // 失败）行同样过完整资格链——车道根常规 + 祖先链常规 + 合格 ENOENT 才算缺席（缺席 ≠ 替换
  // 证据，CR-6 终裁；`.derived` 被换成车道外 symlink 等重指形态下不存在「缺席」事实）；在场
  // 字节不可证 → spared（**在场未证字节永受保护**，不按 source_byte_hash 或结构性归属事后
  // 推断）。外来占用双侧查；补偿侧只读证明、永不改写（不事后 bless 替换字节）。两侧各得
  // 落地证明（合格缺席或证明后 unlink）→ 清行。证明 ≠ undefined 时车道根还须与捕获
  // materialsRootReal 一致（重指即整车道失效保护）。
  const proof = readMaterialDeleteProof(materialId);
  const sourceDecision = qualifyMaterialSideUnlink(material, lane, rel, 'source', proof);
  if (!sourceDecision.absent && !sourceDecision.unlink) {
    getLogger().warn(
      { materialId, rel, reason: sourceDecision.reason },
      'material delete compensation: source side spared - staying delete-pending',
    );
    return { completed: false, materialId, sourceRemoved: false, derivedRemoved: false };
  }
  const derivedDecision = qualifyMaterialSideUnlink(material, lane, rel, 'derived', proof);
  if (!derivedDecision.absent && !derivedDecision.unlink) {
    getLogger().warn(
      { materialId, derivedRel: derivedRelPathFor(rel), reason: derivedDecision.reason },
      'material delete compensation: derived side spared - staying delete-pending',
    );
    // 派生侧被保护/被占 → 挂起保留；已证明的原件侧仍落地意图（单侧进展，mirror 旧重试语义）。
    const sourceRemoved = sourceDecision.unlink ? removeForDeletion(sourceDecision.abs) : true;
    return { completed: false, materialId, sourceRemoved, derivedRemoved: false };
  }
  const sourceRemoved = sourceDecision.unlink ? removeForDeletion(sourceDecision.abs) : true;
  const derivedRemoved = derivedDecision.unlink ? removeForDeletion(derivedDecision.abs) : true;
  if (sourceRemoved && derivedRemoved) {
    clearPendingDeletionRows(materialId);
    return { completed: true, materialId, sourceRemoved, derivedRemoved };
  }
  return { completed: false, materialId, sourceRemoved, derivedRemoved };
}

/**
 * 车道根与受理删除证明的一致性（root 2026-10-21 producer-proof：先查**车道根本身**，不只查
 * 已重指 laneRootReal 之下的 fileReal）：materialsRoot 自身 symlink/非常规目录，或 realpath
 * （穿透祖先 symlink/reparse）≠ 捕获时 materialsRootReal → 根/祖先已重指，整车道失效保护。
 */
function laneRootMatchesProof(lane: ResolvedLane, proof: MaterialDeleteProof): boolean {
  try {
    const st = lstatSync(lane.materialsRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    // win32 大小写不敏感比较（review Edge-3 2026-10-21）：realpath 在驱动器号/目录大小写上
    // 可合法漂移——严格相等会在大小写不敏感文件系统上误判根重指 → 删除永久卡挂起。
    const rootReal = realpathSync(lane.materialsRoot);
    return foldPathForDenyOrKey(rootReal) === foldPathForDenyOrKey(proof.materialsRootReal);
  } catch {
    return false;
  }
}

/** 单侧删除资格判定结果。absent = **合格缺席证明**（祖先链常规 + 目标位 ENOENT——缺席 ≠
 * 替换证据）；unlink = 接受文件证明成立可删；其余 → spared（字节存活，挂起行保留）。 */
export interface MaterialSideUnlinkDecision {
  readonly unlink: boolean;
  readonly absent: boolean;
  readonly reason?: string;
  /** 该侧车道内绝对路径（判定与 unlink 执行间仍是路径窗口，见下方 Edge-4 边界声明）。 */
  readonly abs: string;
}

/** ENOENT 判定（合格缺席的唯一来源——existsSync=false 不够：悬挂 symlink/权限错同样 false）。 */
function isNoEntError(err: unknown): boolean {
  return err !== null && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT';
}

/**
 * 材料删除单侧资格判定——**初始移除（materialIpc deleteMaterial unlink 前）与补偿重试
 * （completePendingMaterialDeletion）共用同一实现**（root 2026-10-21 post-review：初始移除
 * 原先只比哈希，可删同字节外来占用文件、跟随重指目录、把悬挂 symlink/权限错误误报成缺席；
 * 不维护两套分叉资格）。资格链（全过才 unlink）：
 *  1. 车道根：有证明 → laneRootMatchesProof（根/祖先重指即失效）；无证明（legacy 挂起行）→
 *     根 lstat 常规目录（非常规 → 该路径上一切观测皆不可证，spared）；
 *  2. 祖先链：materialsRoot → 目标的每层目录组件 lstat 常规目录——`.derived` 本身被换成
 *     指向车道外空目录的 symlink 时（materialsRoot 常规也拦不住），其下的「不存在」观测的
 *     不是本车道 → spared（absence-unprovable）；中间目录 ENOENT → 其下目标不可能在本车道
 *     存在，走到目标位统一缺席判定；
 *  3. 缺席：仅合格 ENOENT 是缺席；目标位悬挂 symlink → lstat 命中 symlink → 非缺席 spared；
 *  4. 在场：非常规文件（symlink/reparse）→ spared；realpath 出车道（重指祖先）→ spared
 *     （win32 大小写不敏感比较，mirror Edge-3）；
 *  5. 外来占用：该侧相对路径（归一口径）被**其它**登记行占用 → spared——双侧查（源路径
 *     别名 `Materials\A.md` vs `materials/a.md` 同样可能被另一行占位）；
 *  6. 字节：该侧证明指纹 null 但在场 = 捕获后替换 → spared；在场指纹 ≠ 证明指纹 = 替换 →
 *     spared；不可读 → spared（证明不了在场文件身份，不猜）；相等 → unlink。无证明行在场
 *     字节不可证 → spared（在场未证字节永受保护）。
 *
 * 已知边界（Edge-4，如实声明不修）：Node 路径式「资格判定 → unlink」对不配合的外部进程
 * 不原子（TOCTOU 窗口）——检测到可检变化即保守失败；不声称 OS 级原子 unlink，不发明跨
 * 平台隔离/删除平台。
 */
export function qualifyMaterialSideUnlink(
  material: Material,
  lane: ResolvedLane,
  rel: string,
  side: 'source' | 'derived',
  proof: MaterialDeleteProof | null | undefined,
): MaterialSideUnlinkDecision {
  const sideRel = side === 'source' ? rel : derivedRelPathFor(rel);
  const abs = path.join(lane.materialsRoot, sideRel);
  if (material.kind === 'media' && side === 'derived') return { unlink: false, absent: true, abs };
  // 1. 车道根资格。
  if (proof !== null && proof !== undefined) {
    if (!laneRootMatchesProof(lane, proof)) {
      return {
        unlink: false,
        absent: false,
        abs,
        reason: 'lane root repointed/symlinked vs accepted-deletion capture',
      };
    }
  } else {
    let laneRootRegular: boolean;
    try {
      const rootStat = lstatSync(lane.materialsRoot);
      laneRootRegular = !rootStat.isSymbolicLink() && rootStat.isDirectory();
    } catch {
      laneRootRegular = false;
    }
    if (!laneRootRegular) {
      return {
        unlink: false,
        absent: false,
        abs,
        reason: 'lane root not a regular directory (no accepted-file proof to compare)',
      };
    }
  }
  // 2. 祖先链常规性（缺席判定**先**过此关——重指路径下的「不存在」不是本车道事实）。
  const segments = sideRel.split('/').filter((segment) => segment.length > 0);
  let prefix = lane.materialsRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    prefix = path.join(prefix, segments[i]);
    try {
      const ancestorStat = lstatSync(prefix);
      if (ancestorStat.isSymbolicLink() || !ancestorStat.isDirectory()) {
        return {
          unlink: false,
          absent: false,
          abs,
          reason: `ancestor not a regular directory: ${segments.slice(0, i + 1).join('/')} (repointed/symlinked)`,
        };
      }
    } catch (error) {
      if (isNoEntError(error)) break; // 中间目录不存在 → 目标不可能在本车道存在。
      return {
        unlink: false,
        absent: false,
        abs,
        reason: `ancestor check failed: ${errMsg(error)}`,
      };
    }
  }
  // 3+4. 目标位在场性与 realpath 车道包含。
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        unlink: false,
        absent: false,
        abs,
        reason: 'not a regular file (symlink/repointed)',
      };
    }
    const laneRootReal = realpathSync(lane.materialsRoot);
    const fileReal = realpathSync(abs);
    const fFold = foldPathForDenyOrKey(fileReal),
      rFold = foldPathForDenyOrKey(laneRootReal);
    const inside = fFold === rFold || fFold.startsWith(rFold.endsWith('/') ? rFold : `${rFold}/`);
    if (!inside) {
      return {
        unlink: false,
        absent: false,
        abs,
        reason: 'realpath outside materials lane (repointed ancestor)',
      };
    }
  } catch (error) {
    if (isNoEntError(error)) return { unlink: false, absent: true, abs };
    return {
      unlink: false,
      absent: false,
      abs,
      reason: `path integrity check failed: ${errMsg(error)}`,
    };
  }
  // 5. 外来占用（双侧——源路径别名同样可能被其它登记行占位）。
  if (lanePathClaimedByOther(material, sideRel)) {
    return {
      unlink: false,
      absent: false,
      abs,
      reason: 'path claimed by another registration (foreign file)',
    };
  }
  // 6. 接受文件字节证明。
  const expectedProofHash =
    side === 'source' ? (proof?.sourceSha256 ?? null) : (proof?.derivedSha256 ?? null);
  if (expectedProofHash === null) {
    return {
      unlink: false,
      absent: false,
      abs,
      reason:
        'present at pending path though absent at accepted-deletion capture (replacement bytes) - protected',
    };
  }
  const presentFingerprint = hashSourceFileBytes(abs);
  if (presentFingerprint === undefined) {
    return {
      unlink: false,
      absent: false,
      abs,
      reason: 'present bytes unreadable - accepted-file identity unprovable',
    };
  }
  if (presentFingerprint !== expectedProofHash) {
    return {
      unlink: false,
      absent: false,
      abs,
      reason: 'replacement bytes at pending path - protected',
    };
  }
  return { unlink: true, absent: false, abs };
}

/**
 * 车道内 source_path 的比较口径归一（root 2026-10-21 producer-proof 修复）：project 车道登记行
 * 存 `materials/` 前缀形态，派生 rel 是裸 `.derived/…`——原裸串比较使 project 车道外来登记
 * **永不命中**（真实外来文件删除风险，非 fail-safe）。归一 = 剥车道前缀 + posix normalize +
 * win32 大小写不敏感。normalizeMaterialRelPath 不适用（它按进件守卫拒 dot 段——`.derived`
 * 正是要比较的对象；本函数只做比较口径，不做进件许可）。
 */
function laneComparableRel(scope: 'project' | 'global', sourcePath: string): string | null {
  // 归一次序（review Edge-2/Blind-4 2026-10-21）：分隔符 → win32 小写 → 剥 `materials/` 前缀 →
  // posix normalize。前缀检测必须在分隔符/大小写归一**之后**——win32 下 `Materials\…`/反斜杠
  // 形态的 legacy/外来行否则逃过前缀剥离，外来占位检查 fail-open（正是本函数要堵的删除风险）。
  const caseFixed = foldPathForDenyOrKey(sourcePath);
  if (scope === 'project' && caseFixed === 'materials') return null;
  const stripped =
    scope === 'project' && caseFixed.startsWith('materials/')
      ? caseFixed.slice('materials/'.length)
      : caseFixed;
  const posix = path.posix.normalize(stripped);
  if (
    posix === '' ||
    posix === '.' ||
    posix === '..' ||
    posix.startsWith('../') ||
    posix.startsWith('/')
  ) {
    return null;
  }
  return posix;
}

/** 车道内相对路径（源或派生）是否已被**其它**材料登记行占用（同车道 source_path 唯一索引的
 * 比较口径；归一比较——raw UNIQUE 拦不住大小写/分隔符/前缀变体别名）。root 2026-10-21
 * post-review：外来占用检查从派生侧推广到**双侧**——源路径别名同样可能被另一行占位。 */
function lanePathClaimedByOther(material: Material, sideRel: string): boolean {
  const sideComparable = laneComparableRel(material.scope, sideRel);
  if (sideComparable === null) return false;
  const rows = getDb()
    .prepare(
      "SELECT source_path FROM closure_material WHERE scope = ? AND COALESCE(project_id, '') = COALESCE(?, '') AND material_id != ?",
    )
    .all(material.scope, material.projectId ?? null, material.materialId) as Array<{
    source_path: string;
  }>;
  for (const row of rows) {
    const comparable = laneComparableRel(material.scope, row.source_path);
    if (comparable !== null && comparable === sideComparable) return true;
  }
  return false;
}

/** 删除语义 unlink：缺席即已删；rmSync 失败（占用/权限）→ false 不抛（挂起语义）。 */
function removeForDeletion(abs: string): boolean {
  try {
    if (!existsSync(abs)) return true;
    rmSync(abs, { force: true });
    return !existsSync(abs);
  } catch (err) {
    getLogger().warn(
      { err: errMsg(err), abs },
      'material delete compensation: unlink retry failed - staying delete-pending',
    );
    return false;
  }
}

/** 删除完成的 db 清理：登记行 + 双车道 chunk 行（deleteMaterialRows）+ 拆书产物（mirror ipc CR-2 补偿）。 */
function clearPendingDeletionRows(materialId: string): void {
  deleteMaterialRows(materialId);
  try {
    deleteDeconProductsByMaterial(materialId);
  } catch (err) {
    getLogger().warn(
      { err: errMsg(err), materialId },
      'material delete compensation: decon products cleanup failed - compensating',
    );
    try {
      failDeconJobsByMaterialForCleanup(
        materialId,
        '材料删除补偿清理失败（残留拆书产物）——请逐个删除本拆解会话以完成清理',
        new Date().toISOString(),
      );
    } catch (compErr) {
      getLogger().warn(
        { err: errMsg(compErr), materialId },
        'material delete compensation: decon cleanup compensation failed (orphans remain - see decon:list)',
      );
    }
  }
}

// ── per-scope 串行队列（B1 形态：chained promise .then(run,run)；禁 .finally）──

interface MaterialLaneWork {
  tail?: Promise<unknown>;
  readonly pending: Set<Promise<unknown>>;
  restoreOwner?: NativeRestoreWriteOwner;
  globalMaintenance?: boolean;
}
const inflightLaneWork = new Map<string, MaterialLaneWork>();
const admittedMaterialWork = new AsyncLocalStorage<{
  key: string;
  entry: MaterialLaneWork;
  active: boolean;
}>();
let boundGlobalLaneKey = 'global:unbound';
let globalMaintenanceSealed = false;
function laneKeyOf(
  scope: 'project' | 'global',
  projectId: string | null,
  materialsRoot?: string,
): string {
  if (scope === 'global') return boundGlobalLaneKey;
  const projectPath = materialsRoot
    ? path.dirname(materialsRoot)
    : projectId
      ? getProjectById(projectId)?.path
      : undefined;
  if (!projectPath) throw new Error('material-project-unresolvable');
  return `project:${projectWriteKey(projectPath)}`;
}
function laneEntry(key: string): MaterialLaneWork {
  const entry = inflightLaneWork.get(key) ?? { pending: new Set<Promise<unknown>>() };
  inflightLaneWork.set(key, entry);
  return entry;
}
function assertLaneAdmission(key: string, entry: MaterialLaneWork): void {
  const admitted = admittedMaterialWork.getStore();
  const accepted = admitted?.active && admitted.key === key && admitted.entry === entry;
  if (entry.restoreOwner && !accepted) throw new Error('project-restore-in-progress');
  if (
    (entry.globalMaintenance || (key === boundGlobalLaneKey && globalMaintenanceSealed)) &&
    !accepted
  )
    throw new Error('global-material-maintenance-in-progress');
  if (key === boundGlobalLaneKey && !accepted) assertGlobalMaterialResourceAdmissionOpen();
}
function trackLaneWork<T>(key: string, entry: MaterialLaneWork, result: Promise<T>): Promise<T> {
  entry.pending.add(result);
  const clear = () => {
    entry.pending.delete(result);
    if (
      !entry.pending.size &&
      !entry.restoreOwner &&
      !entry.globalMaintenance &&
      inflightLaneWork.get(key) === entry
    )
      inflightLaneWork.delete(key);
  };
  void result.then(clear, clear);
  return result;
}
export async function withMaterialResourceAdmission<T>(
  lane: MaterialLane,
  work: () => Promise<T>,
  capture?: CapturedGlobalMaterialAuthorization,
): Promise<T> {
  const resolved = resolveMaterialLane(lane);
  if (!resolved) throw new Error('material-project-unregistered');
  const key = laneKeyOf(resolved.scope, resolved.projectId, resolved.materialsRoot),
    entry = laneEntry(key);
  assertLaneAdmission(key, entry);
  const token = { key, entry, active: true };
  const result = admittedMaterialWork.run(token, async () => {
    try {
      if (resolved.scope === 'global') {
        const owner = getGlobalMaterialOwner();
        if (!owner) throw new Error('global-material-owner-unavailable');
        return await owner.runParserIntake(capture, work);
      }
      return await work();
    } finally {
      token.active = false;
    }
  });
  return trackLaneWork(key, entry, result);
}
/** Bind exactly one application-owned incarnation; project close never enters this path. */
export function bindGlobalMaterialOwner(owner: GlobalMaterialOwnerRuntime): void {
  const current = getGlobalMaterialOwner();
  if (current !== undefined && current !== owner)
    throw new Error('global-material-owner-already-bound');
  if (current === owner) return;
  const scope = owner.binding.scope;
  if (inflightLaneWork.get(boundGlobalLaneKey)?.pending.size)
    throw new Error('global-material-unbound-work-pending');
  owner.captureReadWitness().assertCurrent();
  owner.attachResource({
    seal: sealGlobalMaterialResourcesForMaintenance,
    closed() {
      if (getGlobalMaterialOwner() !== owner) return;
      const entry = inflightLaneWork.get(boundGlobalLaneKey);
      setGlobalMaterialOwner(undefined);
      // Retain an unsettled lane key so rebinding still refuses physical work;
      // the closed runtime itself must never remain the bound application owner.
      if (entry?.pending.size) throw new Error('global-material-close-work-unsettled');
      inflightLaneWork.delete(boundGlobalLaneKey);
      boundGlobalLaneKey = 'global:unbound';
      // Remain sealed until a successfully opened owner binds the next incarnation.
    },
  });
  boundGlobalLaneKey = `global:${scope.storeId}:${scope.libraryId}:${scope.libraryGeneration}:${scope.rootBindingRevision}`;
  setGlobalMaterialOwner(owner);
  globalMaintenanceSealed = false;
}
export function assertGlobalMaterialResourceAdmissionOpen(): void {
  if (globalMaintenanceSealed) throw new Error('global-material-maintenance-in-progress');
  const owner = getGlobalMaterialOwner();
  if (owner === undefined) throw new Error('global-material-owner-unavailable');
  owner.captureReadWitness().assertCurrent();
}
/** Uses only the already bound native issuer and genuine Main policy/author capture. */
export async function admitGlobalMaterialDerivedIndex(
  input: GlobalMaterialDerivedIndexInput,
): Promise<GlobalMaterialDerivedIndexAction> {
  assertGlobalMaterialResourceAdmissionOpen();
  const owner = getGlobalMaterialOwner()!;
  const action = await owner.admitGlobalMaterialDerivedIndex(input);
  if (getGlobalMaterialOwner() !== owner) {
    await action.close();
    throw new Error('global-material-source-owner-changed');
  }
  return bindGlobalMaterialDerivedIndexModelOwner(action, input.modelOwner);
}
/** The vector adapter reads only the actual bound owner; this never opens or registers one. */
export const readGlobalDocumentParseIndex: DocumentParseIndexRead = async (locator) => {
  const owner = getGlobalMaterialOwner(),
    read = owner?.documentParseIndexRead;
  if (!owner || !read) throw new Error('mineru-index-owner-unavailable');
  const observation = await read(locator);
  if (getGlobalMaterialOwner() !== owner || owner.documentParseIndexRead !== read)
    throw new Error('mineru-index-owner-changed');
  observation.assertCurrent();
  return observation;
};
/** Cleanup lineage only: every historical namespace is qualified by this actual native core. */
export function captureGlobalMaterialIndexLineage(ref: SourceRef) {
  const witness = captureGlobalMaterialOwnerReadWitness(ref.globalMaterialOwner),
    owner = getGlobalMaterialOwner()!;
  const material = getMaterialRow(ref.sourceId);
  if (
    ref.work.namespace !== 'global' ||
    ref.domain !== 'material' ||
    !material ||
    material.scope !== 'global' ||
    material.projectId !== null
  )
    throw new Error('global-material-index-lineage-unqualified');
  const history = owner.readPublicationHistory(material.provenance.sourcePath),
    basis = nativeSourceHash(history);
  const namespaces = new Map([[nativeSourceHash(witness.binding.scope), witness.binding.scope]]);
  for (const fact of history)
    if (fact.kind === 'parser' && fact.completion && fact.original.publication) {
      const published = materialSchema.parse(fact.original.publication.after.material);
      if (published.materialId === ref.sourceId)
        namespaces.set(nativeSourceHash(fact.original.locator.scope), fact.original.locator.scope);
    }
  return {
    namespaces: [...namespaces.values()],
    assertCurrent() {
      witness.assertCurrent();
      if (nativeSourceHash(owner.readPublicationHistory(material.provenance.sourcePath)) !== basis)
        throw new Error('global-material-index-lineage-changed');
    },
  };
}
// assertGlobalMaterialOwnerBinding is re-exported from ./globalMaterialOwnerRef.
/** Synchronous seal plus existing accepted resource promises, not a second execution queue. */
export function sealGlobalMaterialResourcesForMaintenance(): import('../runtime/piDurable/nativeRestoreAuthorWrite').NativeRestoreResourceHold {
  globalMaintenanceSealed = true;
  const key = boundGlobalLaneKey,
    entry = laneEntry(key);
  entry.globalMaintenance = true;
  const assertSealed = () => {
    if (inflightLaneWork.get(key) !== entry || !entry.globalMaintenance)
      throw new Error('global-material-maintenance-owner-changed');
  };
  return {
    assertSealed,
    async drain() {
      assertSealed();
      // Accepted outer work may add nested work before it settles; join until the
      // actual set is empty. No polling or new dispatch is introduced.
      const errors: unknown[] = [];
      while (entry.pending.size) {
        const settled = await Promise.allSettled([...entry.pending]);
        for (const result of settled) if (result.status === 'rejected') errors.push(result.reason);
      }
      assertSealed();
      if (errors.length) throw new AggregateError(errors, 'global-material-resource-drain-failed');
    },
    release() {
      throw new Error('global-material-rebind-required');
    },
  };
}
export function captureGlobalMaterialAuthorizationForMainFrame(
  event: IpcMainInvokeEvent,
): CapturedGlobalMaterialAuthorization {
  const owner = getGlobalMaterialOwner();
  if (owner === undefined) throw new Error('global-material-owner-unavailable');
  return owner.captureAuthorizationForMainFrame(event);
}
/** Cold global cancellation is qualified by the bound global journal, never a project host.
 * Global model plans remain unreleased; unknown native effects must still block deletion.
 */
export async function assertGlobalMaterialColdCancellation(
  capture: CapturedGlobalMaterialAuthorization | undefined,
): Promise<void> {
  const owner = getGlobalMaterialOwner();
  if (owner === undefined) throw new Error('global-material-owner-unavailable');
  if (capture === undefined) throw new Error('global-material-main-frame-required');
  await owner.runParserIntake(capture, async () => {
    owner.globalLLMSuffix(capture); // Authenticates the capture; grants no model operation.
    const pending = owner.durableUnknownReceipts();
    if (pending.attempts || pending.occurrences || pending.unfinishedTasks || pending.parserJobs)
      throw new Error('global-material-reconciliation-required');
    capture.assertCurrent();
  });
  if (getGlobalMaterialOwner() !== owner) throw new Error('global-material-owner-changed');
  capture.assertCurrent();
}
export function admitGlobalMaterialParserSource(
  capture: CapturedGlobalMaterialAuthorization,
  input: Parameters<GlobalMaterialOwnerRuntime['captureParserOriginal']>[0],
  assertCurrent: () => void,
): Promise<
  GlobalMaterialSourceReceipt & { readonly original: PiNativeGlobalMaterialParserOriginal }
> {
  const owner = getGlobalMaterialOwner();
  if (owner === undefined) return Promise.reject(new Error('global-material-owner-unavailable'));
  const original = owner.captureParserOriginal(input);
  return owner
    .parserSourceAdmission(capture, original, assertCurrent)
    .then((receipt) => ({ ...receipt, original }));
}
function assertMaterialMutationOpen(material: Pick<Material, 'scope' | 'projectId'>): void {
  if (
    material.scope === 'project' &&
    (!material.projectId || !getProjectById(material.projectId)?.path)
  ) {
    if ([...inflightLaneWork.values()].some((entry) => entry.restoreOwner))
      throw new Error('restore-material-owner-unresolved');
    return;
  }
  const key = laneKeyOf(material.scope, material.projectId);
  const entry = inflightLaneWork.get(key);
  if (entry) assertLaneAdmission(key, entry);
  else if (material.scope === 'global') assertGlobalMaterialResourceAdmissionOpen();
}
function enqueueLaneWork<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const entry = laneEntry(key);
  assertLaneAdmission(key, entry);
  const token = { key, entry, active: true };
  const run = () =>
    admittedMaterialWork.run(token, async () => {
      try {
        return await fn();
      } finally {
        token.active = false;
      }
    });
  const chained = entry.tail ? entry.tail.then(run, run) : run();
  entry.tail = chained;
  return trackLaneWork(key, entry, chained);
}
export function sealMaterialResourcesForRestore(owner: NativeRestoreWriteOwner): void {
  const key = `project:${projectWriteKey(owner.projectPath)}`;
  const entry = laneEntry(key);
  if (entry.restoreOwner) throw new Error('project-restore-busy');
  entry.restoreOwner = owner;
  const accepted = [...entry.pending];
  const assertSealed = () => {
    if (inflightLaneWork.get(key) !== entry || entry.restoreOwner !== owner)
      throw new Error('restore-material-owner-changed');
  };
  owner.attach('materials', {
    assertSealed,
    async drain() {
      assertSealed();
      const results = await Promise.allSettled(accepted);
      const failures = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failures.length)
        throw new AggregateError(
          failures.map((result) => result.reason),
          'restore-material-drain-failed',
        );
      if (entry.pending.size) throw new Error('restore-material-work-unsettled');
      assertSealed();
    },
    release() {
      assertSealed();
      entry.restoreOwner = undefined;
      if (!entry.pending.size) inflightLaneWork.delete(key);
    },
  });
}

// ── DI seam（mirror ChapterReindexDeps / CraftReindexDeps）──

export interface MaterialIndexerDeps {
  /** Main-only executable/budget injection; never accepted from renderer/tool JSON. */
  mediaExecutables?: MediaExecutables;
  mediaLimits?: MediaLimits;
  mediaSignal?: AbortSignal;
  /** 解析 embed 模型；null → FTS-only（pending_embed）。缺省 resolveEmbeddingModel。 */
  resolveModel?: () => ResolvedModel | null;
  /** 批量 embed（32/调用聚合形态）；缺省 generateEmbeddings 包装（60s 超时，mirror CR-06 批量档）。 */
  embedBatch?: (model: ResolvedModel, texts: string[]) => Promise<number[][]>;
  /** 解析内核注入（registerMaterial → ingestMaterial 透传；测试 stub 零解析可测）。 */
  parse?: MaterialIngestDeps['parse'];
  /** Author-intent generation closure captured before this lane is queued. */
  generateText?: MaterialIngestDeps['generateText'];
  globalCapture?: CapturedGlobalMaterialAuthorization;
  assertSourceCurrent?: MaterialIngestDeps['assertSourceCurrent'];
  /** Main's captured copy revision, not consumed proof. Registration re-reads
   * this exact active copy at every source guard; IPC still checks ALL inputs. */
  expectedSourceByteHash?: string;
  /** 时钟注入（ingestedAt 可测）。 */
  now?: () => Date;
  /** 绕过 content-hash skip（模型/维度迁移的 rebuild 授权路径）。 */
  force?: boolean;
  /** 可选取消信号（Stage 2B 后台项目扫描或退出排水时中止）。 */
  signal?: AbortSignal;
  /**
   * E10.4 W2（P2 seam）：在线通道 provenance 预填——ingest 产物的 provenance 组装恒走缺省
   * （medium='other'/tier='unspecified'/url=null，materialIngest 不查调用方意图），登记 upsert
   * 前由本缝叠加（medium/tier/url/via/author/originDate）。与 preserveCuratedProvenance 的
   * 分工：本缝改「本轮摄取产物」，COALESCE 守「既有行非空值」——重摄取时旧值（用户经 UI 后补
   * 的策展值，或上次预填）优先于本缝预填，刻意（UI 后补 > 重导入预填）。
   */
  provenanceOverrides?: Partial<Material['provenance']>;
  /** E10.4 W2：附加 parseNotes（截断标注等摄取后事实——best-effort，后续重摄取按解析面重建会冲掉；持久面 = 文件尾注 + IPC 回报行）。 */
  extraParseNotes?: string[];
  /** E10.4 W2：显示名覆写（页面标题——stem 是 URL 派生缺省名，标题作展示名）；既有行名策展防清照常（upsertMaterialRow name 规则）。 */
  nameOverride?: string;
}

/** 缺省批量 embed：32 texts/批一次 generateEmbeddings 调用，结果按 input 序拼接。 */

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── 摄取登记（registerMaterial：ingestMaterial 真身钩子装配点，F-24）──

/**
 * CR-030 durable 摄取失败原因集：原件**结构性**坏（不换文件不会自愈——坏档/扫描件/空文本/
 * 超限），失败登记在案即 backfill 退避。transient（read-failed 瞬时 IO / missing / invalid-path）
 * 不落库——backfill 每次照常重试（瞬时错误自愈语义）。
 */
const DURABLE_INGEST_FAILURES: ReadonlySet<string> = new Set([
  'parse-failed',
  'scanned',
  'empty',
  'too-large',
]);

/** durable 失败均来自白名单扩展（walk/watcher 预滤）——防御性兜底 txt（实际不可达）。E10.2a += 字幕三扩展（〔F-13〕本表在 materialIndexer 非 materialIngest——白名单分派表归彼处并行扩展）。 */
const FAILED_FORMAT_BY_EXT: Readonly<Record<string, MaterialFormat>> = {
  '.txt': 'txt',
  '.md': 'md',
  '.markdown': 'md',
  '.docx': 'docx',
  '.pdf': 'pdf',
  '.epub': 'epub',
  '.srt': 'srt',
  '.ass': 'ass',
  '.vtt': 'vtt',
};

/**
 * durable 失败身份（gate-v4 §3，task2 2026-10-22 channel fix）：sha256(reason + 见证)——
 * **确定性、无时间成分**（不掺 ingestedAt/mtime，否则退避比对永不命中）。登记侧与 backfill
 * 重算侧共用本单源函数，两侧见证装配规则必须一致：
 * - `sourceSizeBytes`：失败时源文件 stat size（读不到 → null——两侧一致缺席才可能命中）；
 * - `limitBytes`：仅 too-large（唯一 pre-read durable 失败——stat 门拒收，未消费任何字节，
 *   恒无 sourceByteHash 字节证明）；其余 durable reason 限见证为 null。
 */
export function materialFailureBackoffIdentity(
  reason: string,
  sourceSizeBytes: number | undefined,
  limitBytes: number | undefined,
): string {
  return `sha256:${createHash('sha256')
    .update(
      JSON.stringify({
        reason,
        sourceSizeBytes: sourceSizeBytes ?? null,
        limitBytes: limitBytes ?? null,
      }),
      'utf-8',
    )
    .digest('hex')}`;
}

/** durable 失败原因的限见证（too-large → 摄取上限；其余 durable reason 无配置限参与）。 */
function failureLimitWitness(reason: string): number | undefined {
  return reason === 'too-large' ? MATERIAL_MAX_FILE_BYTES : undefined;
}

/**
 * failed 登记行装配（CR-030）：provenance/quality 尽量填（via 哨兵 'unparsed'——失败早于解析
 * provenance 装配，诚实标注而非编造）；reason + error 进 quality.parseNotes（UI 徽章 tooltip
 * 消费面）；contentHash = 失败指纹（sha256 形态满足 schema；路径+reason 派生，成功重摄取时被
 * 真内容 hash 覆盖）。chapters/chunkSpans 空、status='failed'（schema 已预留）。
 *
 * gate-v4 §3：quality.failureBackoff 落确定性退避声明（reason + 失败时 size/限见证 + 身份）。
 * 这是**退避主张不是消费证明**——字节消费证明仍只有 sourceByteHash（由 runRegisterMaterial
 * 按内核消费证据另行附带）；post-read durable 失败两者并存，pre-read（too-large）只有退避主张。
 */
function assembleFailedMaterial(
  scope: 'project' | 'global',
  projectId: string | null,
  rel: string,
  reason: string,
  error: string,
  now: () => Date,
  sourceSizeBytes?: number,
): Material {
  const ext = path.posix.extname(rel).toLowerCase();
  const format = FAILED_FORMAT_BY_EXT[ext] ?? 'txt';
  const sourcePath = materialSourcePath(scope, rel);
  const limitWitness = failureLimitWitness(reason);
  return {
    materialId: materialIdFor(scope, sourcePath, projectId ?? ''),
    scope,
    projectId,
    kind: 'prose',
    name: path.posix.basename(rel, path.posix.extname(rel)),
    format,
    provenance: {
      // CR-17：medium 默认镜像 assembleMaterial 的 per-format 面（字幕三格式 → 'video'）——
      // failed 行徽章与成功行同型呈现，不因失败降格 'other'（AC1 只测成功路径的原缺口）。
      medium: isSubtitleFormat(format) ? 'video' : 'other',
      tier: 'unspecified',
      sourcePath,
      via: 'unparsed',
      extractor: 'builtin-text',
      ingestedAt: now().toISOString(),
      author: null,
      lang: null,
      originDate: null,
      // E10.2a：schema description 输出类型必含（default(null) 只豁免输入）——摄取期恒 null，
      // 与 author 三字段同型（UI 后补 + preserveCuratedProvenance 防清）。
      description: null,
      // E10.4：url 同型（输出类型必含）——在线拉取通道经 provenanceOverrides 预填（W2），
      // 本地文件/失败行恒 null。
      url: null,
    },
    quality: {
      ok: false,
      scanned: reason === 'scanned',
      nonUtf8: false,
      parseNotes: [`摄取失败（${reason}）：${error}`],
      charCount: 0,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
      failureBackoff: {
        reason,
        ...(sourceSizeBytes !== undefined ? { sourceSizeBytes } : {}),
        ...(limitWitness !== undefined ? { limitBytes: limitWitness } : {}),
        identity: materialFailureBackoffIdentity(reason, sourceSizeBytes, limitWitness),
      },
    },
    chapters: [],
    chunkSpans: [],
    contentHash: `sha256:${createHash('sha256')
      .update(`failed\0${sourcePath}\0${reason}`, 'utf-8')
      .digest('hex')}`,
    status: 'failed',
  };
}

export type RegisterMaterialOutcome =
  | 'registered' // fresh / reingested / reingest-skipped-manual（登记行写入 + 索引触发——含 CR-001 派生人工编辑保留态，Material 已带人工内容落库）
  | 'reused' // 原件未变沿用存档章界（登记行幂等刷新 + 索引 hash-skip）
  | 'orphaned' // 原件已不存在 → 清登记 + chunk 行（watcher 删除事件的清扫路径）
  | 'unregistered' // project 车道项目未注册（无 registry projectId——entry 命名空间必需）
  | 'delete-pending' // S7：行处删除挂起且补偿未完成（原件仍被占用）——不登记不复活，行保持挂起
  | 'rejected'; // ingest 结构化失败（三档拒收/坏档/扫描件等——reason 透传，Wave D 拼装分类）

export interface RegisterMaterialResult {
  outcome: RegisterMaterialOutcome;
  materialId?: string;
  /** outcome='rejected' 时的 ingest 失败 reason（三档拒收分类由 Wave D 拼装）。 */
  reason?: string;
}

/**
 * 登记一份材料（watcher / 重摄取 / 批量导入的公共入口）：ingestMaterial（Wave B 管线——
 * 解析→质量诊断→两段式分章→派生 .md 落盘）→ 本模块写 closure_material 登记行 → 触发
 * reindexMaterial（双车道 chunk 索引 + chunk_spans 回填）。per-scope 串行队列内执行
 * （200 件批量防 watcher 风暴）。never-throws 由调用方兜（per-item warn 归 watcher flush）。
 */
export async function registerMaterial(
  lane: MaterialLane,
  sourceRelPath: string,
  deps: MaterialIndexerDeps = {},
): Promise<RegisterMaterialResult> {
  const resolvedLane = resolveMaterialLane(lane);
  if (resolvedLane === null) {
    return { outcome: 'unregistered' };
  }
  const scopeInput: MaterialIngestScope = {
    scope: resolvedLane.scope,
    materialsRoot: resolvedLane.materialsRoot,
    projectId: resolvedLane.projectId,
  };
  const run = () =>
    enqueueLaneWork(
      laneKeyOf(resolvedLane.scope, resolvedLane.projectId, resolvedLane.materialsRoot),
      () => runRegisterMaterial(scopeInput, sourceRelPath, resolvedLane, deps),
    );
  if (resolvedLane.scope !== 'global') return run();
  const owner = getGlobalMaterialOwner();
  if (owner === undefined) throw new Error('global-material-owner-unavailable');
  return owner.runParserIntake(deps.globalCapture, run);
}

/** Full registry row and one-descriptor derived witness, captured before parsing. */
function globalPublicationProjection(
  materialId: string,
  derivedFile: string,
  materialsRoot: string,
): PiNativeGlobalMaterialPublication['before'] {
  ensureClosureMaterialRatingScopeColumn(getDb());
  return readGlobalMaterialPublication(materialId, derivedFile, materialsRoot);
}
function publicationRow(json: string | null): Record<string, unknown> | undefined {
  if (json === null) return undefined;
  const row: unknown = JSON.parse(json);
  if (row === null || typeof row !== 'object' || Array.isArray(row))
    throw new Error('global-material-registry-projection-invalid');
  return row as Record<string, unknown>;
}
function samePublicationRow(left: string | null, right: string | null): boolean {
  const a = publicationRow(left),
    b = publicationRow(right);
  if (a === undefined || b === undefined) return a === b;
  // The additive columns are absent in pre-column native before images.
  // All other actual row fields remain exact, including timestamps/delete proof.
  const normalize = (row: Record<string, unknown>): Record<string, unknown> => ({
    ...row,
    native_publication_request_id: row.native_publication_request_id ?? null,
    rating_scope: row.rating_scope ?? 'general',
  });
  const x = normalize(a),
    y = normalize(b),
    keys = Object.keys(x).sort();
  return (
    JSON.stringify(keys) === JSON.stringify(Object.keys(y).sort()) &&
    keys.every((key) => x[key] === y[key])
  );
}
function rowMatchesParserOriginal(
  row: Record<string, unknown> | undefined,
  original: PiNativeGlobalMaterialParserOriginal,
): boolean {
  return (
    row !== undefined &&
    row.material_id ===
      materialIdFor('global', materialSourcePath('global', original.sourcePath), '') &&
    row.scope === 'global' &&
    row.project_id === null &&
    row.source_path === original.sourcePath &&
    row.content_hash === original.registeredMaterialRevision &&
    row.source_byte_hash === original.rawSourceWitness
  );
}
/** Only qualified native terminal facts distinguish completed history from
 * accepted-but-pending intent. Registry pointers and predecessor rows cannot. */
function publicationHeads(history: readonly GlobalMaterialPublicationFact[]): Set<string> {
  const request = (fact: GlobalMaterialPublicationFact) =>
    fact.kind === 'parser' ? fact.original.locator.requestId : fact.outcome.requestId;
  const before = (fact: GlobalMaterialPublicationFact) =>
    fact.kind === 'parser' ? fact.original.publication?.before : fact.outcome.before;
  const material = (fact: GlobalMaterialPublicationFact) =>
    fact.kind === 'parser' ? fact.original.publication?.after.material : fact.outcome.after;
  const heads = new Set(history.filter((fact) => fact.completion).map(request));
  const groups = new Map<
    string,
    { material: Material; members: { requestId: string; completion: bigint }[] }
  >();
  for (const fact of history) {
    const after = material(fact);
    if (!fact.completion || !fact.observed || !after) continue;
    const key = `${fact.kind}:${materialMaintenanceKey(after)}:${nativeSourceHash(fact.observed.derived)}`;
    let group = groups.get(key);
    if (!group) {
      group = { material: after, members: [] };
      groups.set(key, group);
    }
    group.members.push({ requestId: request(fact), completion: BigInt(fact.completion.entryId) });
  }
  // Admission IDs are the qualified journal's causal sequence, never an
  // election of the newest equivalent outcome. Consume only a UNIQUE remaining
  // predecessor; two independent equivalent terminal heads cannot be joined by
  // one later matching before-image (including an unfinished successor).
  const ordered = [...history].sort((a, b) => {
    const x = BigInt(a.admission.entryId),
      y = BigInt(b.admission.entryId);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  for (const next of ordered) {
    const priorImage = before(next);
    if (!priorImage) continue;
    const priorKey = materialMaintenanceRowKey(priorImage.registryRowJson);
    if (priorKey === undefined) continue;
    for (const kind of ['failure', 'parser'] as const) {
      // Preserve the previously admitted success-only ambiguity policy. A local
      // transition can supersede either kind, including unchanged-raw success.
      if (kind === 'parser' && next.kind === 'parser') continue;
      const group = groups.get(`${kind}:${priorKey}:${nativeSourceHash(priorImage.derived)}`);
      // The qualified terminal must precede the next admitted intent AND its
      // retained after image must match that intent's before image. No sort,
      // timestamp, UUID, registry pointer or newest-entry election is authority.
      if (group && materialMaintenanceMatches(group.material, priorImage.registryRowJson)) {
        const admitted = BigInt(next.admission.entryId);
        const predecessors = group.members.filter(
          (prior) => heads.has(prior.requestId) && prior.completion < admitted,
        );
        if (predecessors.length > 1)
          throw new Error('global-material-publication-history-ambiguous');
        if (predecessors[0]) heads.delete(predecessors[0].requestId);
      }
    }
  }
  return heads;
}
function globalPublicationState(
  owner: GlobalMaterialOwnerRuntime,
  sourcePath: string,
  current: PiNativeGlobalMaterialPublication['before'],
  currentRawWitness: string | undefined,
  history = owner.readPublicationHistory(sourcePath),
  heads = publicationHeads(history),
) {
  const parserFacts = history.filter((fact) => fact.kind === 'parser');
  const originals = parserFacts.map((fact) => fact.original);
  const completed = parserFacts
    .filter((fact) => fact.completion && heads.has(fact.original.locator.requestId))
    .map((fact) => fact.original);
  const allCompleted = parserFacts.filter((fact) => fact.completion).map((fact) => fact.original);
  const completedIds = new Set(allCompleted.map((original) => original.locator.requestId));
  const pending = originals.filter((original) => !completedIds.has(original.locator.requestId));
  if (pending.length > 1) throw new Error('global-material-source-original-ambiguous');
  // A current complete projection may index manually edited derived bytes, but
  // selecting a missing projection for recovery requires one exact intended image.
  const row = publicationRow(current.registryRowJson);
  const published = completed.some((original) => rowMatchesParserOriginal(row, original));
  // Apply the already-captured physical source witness before counting recovery
  // candidates. Pending intent remains unfiltered and must reconcile first.
  const recoverable = completed.filter(
    (original) =>
      currentRawWitness !== undefined &&
      original.rawSourceWitness === currentRawWitness &&
      publicationProgress(original, current, true) !== undefined,
  );
  return { published, pending: pending[0], recoverable };
}
function publicationProgress(
  original: PiNativeGlobalMaterialParserOriginal,
  current: PiNativeGlobalMaterialPublication['before'],
  qualifiedTerminal = false,
): { file: boolean; row: boolean } | undefined {
  const publication = original.publication;
  if (!publication) return undefined;
  const fileDone = current.derived.text === publication.after.derivedText;
  const beforeRow = samePublicationRow(current.registryRowJson, publication.before.registryRowJson);
  // A qualified terminal has already published its row; retain legitimate later
  // index/curation projections. A pending admission must match its full intended
  // intake output before it can acquire a native terminal fact.
  const rowDone = qualifiedTerminal
    ? rowMatchesParserOriginal(publicationRow(current.registryRowJson), original)
    : publicationRowIsAfter(original, current.registryRowJson);
  if (
    !fileDone &&
    current.derived.text !== null &&
    JSON.stringify(current.derived) !== JSON.stringify(publication.before.derived)
  )
    return undefined;
  if (!rowDone && current.registryRowJson !== null && !beforeRow) return undefined;
  return { file: fileDone, row: rowDone };
}
function localFailureState(
  owner: GlobalMaterialOwnerRuntime,
  sourcePath: string,
  current: PiNativeGlobalMaterialPublication['before'],
  history = owner.readPublicationHistory(sourcePath),
  heads = publicationHeads(history),
) {
  const failures = history.filter((fact) => fact.kind === 'failure');
  const pending = failures.filter((fact) => !fact.completion).map((fact) => fact.outcome);
  if (pending.length > 1) throw new Error('global-material-local-outcome-ambiguous');
  const completed = failures
    .filter((fact) => fact.completion && heads.has(fact.outcome.requestId))
    .map((fact) => fact.outcome);
  return {
    pending: pending[0],
    completed,
    published: completed.some((outcome) =>
      materialMaintenanceMatches(outcome.after, current.registryRowJson),
    ),
  };
}
function assertKnownFailureEffectsCurrent(owner: GlobalMaterialOwnerRuntime): void {
  owner.assertParserIntakeCurrent();
  if (getGlobalMaterialOwner() !== owner) throw new Error('global-material-parser-source-changed');
  const unknown = owner.durableUnknownReceipts();
  if (
    unknown.attempts ||
    unknown.occurrences ||
    unknown.unfinishedTasks ||
    unknown.parserUpstreamJobs
  )
    throw new Error('global-material-reconciliation-required');
}
async function publishLocalFailure(
  owner: GlobalMaterialOwnerRuntime,
  outcome: NativeGlobalMaterialLocalFailure,
  capture: CapturedGlobalMaterialAuthorization | undefined,
  assertSourceCurrent: () => void,
): Promise<RegisterMaterialResult> {
  const current = localFailureProjection(owner.resourceRoots.materialsRoot, outcome);
  assertSourceCurrent();
  assertLocalFailureSource(owner.resourceRoots.materialsRoot, outcome);
  assertKnownFailureEffectsCurrent(owner);
  const rowDone = materialProjectionMatches(outcome.after, current.registryRowJson);
  if (
    JSON.stringify(current.derived) !== JSON.stringify(outcome.before.derived) ||
    (!rowDone &&
      current.registryRowJson !== null &&
      current.registryRowJson !== outcome.before.registryRowJson)
  )
    throw new Error('global-material-local-outcome-projection-changed');
  await owner.writeLocalFailure(capture, outcome, 'intent', () => {
    assertSourceCurrent();
    assertKnownFailureEffectsCurrent(owner);
    if (
      JSON.stringify(localFailureProjection(owner.resourceRoots.materialsRoot, outcome)) !==
      JSON.stringify(current)
    )
      throw new Error('global-material-local-outcome-projection-changed');
  });
  getDb().transaction(() => {
    assertSourceCurrent();
    assertLocalFailureSource(owner.resourceRoots.materialsRoot, outcome);
    assertKnownFailureEffectsCurrent(owner);
    if (
      JSON.stringify(localFailureProjection(owner.resourceRoots.materialsRoot, outcome)) !==
      JSON.stringify(current)
    )
      throw new Error('global-material-local-outcome-projection-changed');
    if (!rowDone)
      upsertMaterialRow(
        outcome.after,
        outcome.consumedSourceByteHash === undefined ? { clearSourceByteHash: true } : {},
      );
  })();
  await owner.writeLocalFailure(capture, outcome, 'published', () => {
    assertSourceCurrent();
    assertKnownFailureEffectsCurrent(owner);
  });
  return { outcome: 'rejected', reason: outcome.reason, materialId: outcome.after.materialId };
}
function maintainGlobalMissing(
  owner: GlobalMaterialOwnerRuntime,
  sourcePath: string,
  materialId: string,
  derivedFile: string,
  root: string,
): RegisterMaterialResult {
  owner.assertParserIntakeCurrent();
  if (observeLocalMaterialSource(root, sourcePath).kind !== 'missing')
    throw new Error('global-material-parser-source-changed');
  const current = globalPublicationProjection(materialId, derivedFile, root),
    history = owner.readPublicationHistory(sourcePath),
    heads = publicationHeads(history);
  const state = globalPublicationState(owner, sourcePath, current, undefined, history, heads),
    local = localFailureState(owner, sourcePath, current, history, heads);
  const unknown = owner.durableUnknownReceipts();
  if (
    state.pending ||
    local.pending ||
    unknown.attempts ||
    unknown.occurrences ||
    unknown.unfinishedTasks ||
    unknown.parserJobs
  )
    throw new Error('global-material-reconciliation-required');
  if (current.registryRowJson !== null && !state.published && !local.published)
    throw new Error('global-material-orphan-projection-unqualified');
  if (current.registryRowJson === null && !heads.size)
    throw new Error('global-material-orphan-projection-unqualified');
  getDb().transaction(() => {
    owner.assertParserIntakeCurrent();
    assertKnownFailureEffectsCurrent(owner);
    if (
      observeLocalMaterialSource(root, sourcePath).kind !== 'missing' ||
      JSON.stringify(globalPublicationProjection(materialId, derivedFile, root)) !==
        JSON.stringify(current)
    )
      throw new Error('global-material-parser-source-changed');
    deleteMaterialRows(materialId);
  })();
  return { outcome: 'orphaned', materialId };
}
async function runRegisterMaterial(
  scopeInput: MaterialIngestScope,
  sourceRelPath: string,
  lane: ResolvedLane,
  deps: MaterialIndexerDeps,
): Promise<RegisterMaterialResult> {
  // S7 删除补偿门（公共路径①，先于 ingestMaterial）：行处 delete-pending = 持久删除意图——
  // 先试完成（重试 unlink）；完成 → 'orphaned'（调用方按删除语义通知/清行已毕）；未完成
  // （原件仍被占用）→ 'delete-pending'——**不进 ingest**（路径身份行在，重新登记会让用户删
  // 掉的材料复活）。rel 形态坏 → 交由下方 ingest 的 invalid-path 分支统一处理。
  {
    const gateRel = normalizeMaterialRelPath(sourceRelPath);
    if (gateRel !== null) {
      const gateId = materialIdFor(
        lane.scope,
        materialSourcePath(lane.scope, gateRel),
        lane.projectId ?? '',
      );
      const gateRow = getMaterialRow(gateId);
      if (gateRow !== null && gateRow.status === 'delete-pending') {
        const completion = completePendingMaterialDeletion(gateId);
        if (completion !== null && completion.completed) {
          return { outcome: 'orphaned', materialId: gateId };
        }
        return { outcome: 'delete-pending', materialId: gateId };
      }
    }
  }
  const globalOwner = lane.scope === 'global' ? getGlobalMaterialOwner() : undefined;
  const sourcePath = normalizeMaterialRelPath(sourceRelPath);
  if (
    sourcePath &&
    (LOCAL_VIDEO_FORMATS as readonly string[]).includes(
      path.extname(sourcePath).slice(1).toLowerCase(),
    )
  ) {
    // Videos have a distinct producer, no text parser, chapter split or embedding call.
    if (lane.scope !== 'project' || lane.projectId === null)
      return { outcome: 'rejected', reason: 'local-video-requires-project' };
    const materialId = materialIdFor(
      'project',
      materialSourcePath('project', sourcePath),
      lane.projectId,
    );
    if (!existsSync(path.join(lane.materialsRoot, sourcePath))) {
      deleteMaterialRows(materialId);
      return { outcome: 'orphaned', materialId };
    }
    const previous = getMaterialRow(materialId);
    const media = new LocalMediaRuntime({
      projectPath: path.dirname(lane.materialsRoot),
      projectId: lane.projectId,
      parentId: 'material-intake:' + materialId,
      executables: deps.mediaExecutables ?? defaultMediaExecutables(),
      assertCurrent: () => {
        deps.mediaSignal?.throwIfAborted();
        deps.assertSourceCurrent?.();
      },
      onRegistered: async (material) => {
        deps.assertSourceCurrent?.();
        upsertMaterialRow(material);
      },
    });
    try {
      const imported = await media.importLocalVideo(
        sourcePath,
        deps.mediaLimits ?? DEFAULT_MEDIA_LIMITS,
        { signal: deps.mediaSignal },
      );
      return {
        outcome:
          previous?.quality.mediaEvidence?.viewRevisionId ===
          imported.material.quality.mediaEvidence?.viewRevisionId
            ? 'reused'
            : 'registered',
        materialId,
      };
    } finally {
      await media.close();
    }
  }
  const sourceFile = sourcePath === null ? undefined : path.join(lane.materialsRoot, sourcePath);
  globalOwner?.assertParserIntakeCurrent();
  if (
    globalOwner &&
    sourcePath &&
    !(MATERIAL_ALLOWED_EXTENSIONS as readonly string[]).includes(
      path.extname(sourcePath).toLowerCase(),
    )
  )
    return { outcome: 'rejected', reason: 'unsupported-format' };
  if (globalOwner) {
    deps.globalCapture?.assertCurrent();
    deps.assertSourceCurrent?.();
  }
  const sourceObservation =
    globalOwner && sourcePath
      ? observeLocalMaterialSource(lane.materialsRoot, sourcePath)
      : undefined;
  // A stat-only pre-read refusal has no consumed hash and must not read a huge
  // source just to manufacture one. Within-limit preflight is not consumed proof.
  const rawBefore =
    globalOwner &&
    sourceFile &&
    sourceObservation?.kind === 'file' &&
    sourceObservation.sizeBytes <= MATERIAL_MAX_FILE_BYTES
      ? hashSourceFileBytes(sourceFile)
      : undefined;
  if (
    globalOwner &&
    deps.expectedSourceByteHash !== undefined &&
    deps.expectedSourceByteHash !== rawBefore
  )
    throw new Error('global-material-parser-source-changed');
  const globalId =
    globalOwner && sourcePath
      ? materialIdFor('global', materialSourcePath('global', sourcePath), '')
      : undefined;
  const derivedFile =
    sourcePath === null ? undefined : path.join(lane.materialsRoot, derivedRelPathFor(sourcePath));
  const publicationBefore =
    globalId && derivedFile
      ? globalPublicationProjection(globalId, derivedFile, lane.materialsRoot)
      : undefined;
  let retained: ReturnType<GlobalMaterialOwnerRuntime['findRetainedParserOriginal']>;
  if (globalOwner && sourcePath && sourceFile && rawBefore) {
    await globalOwner.reconcileCueArtifacts(sourcePath, () => {
      globalOwner.assertParserIntakeCurrent();
      deps.globalCapture?.assertCurrent();
      deps.assertSourceCurrent?.();
      if (getGlobalMaterialOwner() !== globalOwner || hashSourceFileBytes(sourceFile) !== rawBefore)
        throw new Error('global-material-parser-source-changed');
    });
  }
  if (lane.scope === 'global') {
    if (
      !globalOwner ||
      !sourcePath ||
      !sourceFile ||
      !sourceObservation ||
      !globalId ||
      !derivedFile
    )
      return { outcome: 'rejected', reason: 'global-material-source-witness-required' };
    if (sourceObservation.kind === 'missing')
      return maintainGlobalMissing(
        globalOwner,
        sourcePath,
        globalId,
        derivedFile,
        lane.materialsRoot,
      );
    deps.globalCapture?.assertCurrent();
    if (!publicationBefore) throw new Error('global-material-publication-evidence-required');
    const history = globalOwner.readPublicationHistory(sourcePath),
      heads = publicationHeads(history);
    const state = globalPublicationState(
      globalOwner,
      sourcePath,
      publicationBefore,
      rawBefore,
      history,
      heads,
    );
    const local = localFailureState(globalOwner, sourcePath, publicationBefore, history, heads);
    if (local.pending && state.pending) throw new Error('global-material-reconciliation-required');
    if (local.pending)
      return publishLocalFailure(globalOwner, local.pending, deps.globalCapture, () => {
        globalOwner.assertParserIntakeCurrent();
        deps.globalCapture?.assertCurrent();
        deps.assertSourceCurrent?.();
        if (getGlobalMaterialOwner() !== globalOwner)
          throw new Error('global-material-parser-source-changed');
      });
    if (!state.pending && !deps.globalCapture) {
      const recoverable = local.completed.filter((outcome) => {
        if (JSON.stringify(outcome.source) !== JSON.stringify(sourceObservation)) return false;
        return (
          JSON.stringify(publicationBefore.derived) === JSON.stringify(outcome.before.derived) &&
          (publicationBefore.registryRowJson === null ||
            materialProjectionMatches(outcome.after, publicationBefore.registryRowJson))
        );
      });
      if (recoverable.length > 1) throw new Error('global-material-local-outcome-ambiguous');
      if (recoverable[0] && !state.published)
        return publishLocalFailure(globalOwner, recoverable[0], undefined, () => {
          globalOwner.assertParserIntakeCurrent();
          if (getGlobalMaterialOwner() !== globalOwner)
            throw new Error('global-material-parser-source-changed');
        });
    }
    // Pending intent always reconciles first, even with a fresh current frame.
    // Completed explicit intake runs the existing parser/manual-preservation path
    // and creates its own current native original rather than electing old history.
    if (!state.pending && !deps.globalCapture && state.recoverable.length > 1)
      throw new Error('global-material-source-original-ambiguous');
    retained = state.pending ?? (deps.globalCapture ? undefined : state.recoverable[0]);
    // Historical source admission alone has no retained intended after-state.
    // Refuse it before parsing or any publication, even with a fresh capture.
    if (retained && !retained.publication)
      throw new Error('global-material-publication-evidence-required');
    if (
      retained &&
      (retained.rawSourceWitness !== rawBefore ||
        !publicationProgress(
          retained,
          publicationBefore,
          globalOwner.readParserPublicationCompletion(retained) !== undefined,
        ))
    )
      throw new Error('global-material-publication-projection-changed');
    if (!retained && !deps.globalCapture)
      return { outcome: 'rejected', reason: 'global-material-author-intake-required' };
    // Parser-only work has budget:null in the native original; no model suffix is implied.
  }
  const validateSourceCurrent = () => {
    deps.assertSourceCurrent?.();
    if (
      globalOwner &&
      sourceFile &&
      sourcePath &&
      (getGlobalMaterialOwner() !== globalOwner ||
        JSON.stringify(observeLocalMaterialSource(lane.materialsRoot, sourcePath)) !==
          JSON.stringify(sourceObservation) ||
        (rawBefore !== undefined && hashSourceFileBytes(sourceFile) !== rawBefore))
    )
      throw new Error('global-material-parser-source-changed');
  };
  const assertSourceCurrent = () => {
    deps.globalCapture?.assertCurrent();
    validateSourceCurrent();
    globalOwner?.assertParserIntakeCurrent();
  };
  if (globalOwner && retained?.publication && globalId && derivedFile && publicationBefore) {
    const publication = retained.publication;
    const assertRecoveryCurrent = () => {
      assertSourceCurrent();
      if (
        JSON.stringify(globalPublicationProjection(globalId, derivedFile, lane.materialsRoot)) !==
        JSON.stringify(publicationBefore)
      )
        throw new Error('global-material-publication-projection-changed');
    };
    const progress = publicationProgress(
      retained,
      publicationBefore,
      globalOwner.readParserPublicationCompletion(retained) !== undefined,
    );
    if (!progress) throw new Error('global-material-publication-projection-changed');
    await globalOwner.reconcileParserSource(retained, assertRecoveryCurrent);
    assertRecoveryCurrent();
    if (!progress.file) {
      assertSourceCurrent();
      mkdirSync(path.dirname(derivedFile), { recursive: true });
      assertRecoveryCurrent();
      atomicWriteFileSync(derivedFile, publication.after.derivedText, 'utf8');
    }
    getDb().transaction(() => {
      assertSourceCurrent();
      const current = globalPublicationProjection(globalId, derivedFile, lane.materialsRoot);
      if (
        current.registryRowJson !== publicationBefore.registryRowJson ||
        current.derived.text !== publication.after.derivedText
      )
        throw new Error('global-material-publication-projection-changed');
      assertSourceCurrent();
      if (!progress.row) upsertMaterialRow(publication.after.material);
    })();
    await globalOwner.completeParserPublication(
      retained,
      globalPublicationProjection(globalId, derivedFile, lane.materialsRoot),
      assertSourceCurrent,
    );
    await runReindexMaterial(globalId, lane, deps);
    return {
      outcome: progress.file && progress.row ? 'reused' : 'registered',
      materialId: globalId,
    };
  }
  let publicationOriginal = retained;
  let staged: { file: string; text: string } | undefined;
  const result = await ingestMaterial(scopeInput, sourceRelPath, {
    ...(globalOwner
      ? {
          parse: deps.parse ?? parseLocalMaterialToMarkdown,
          generateText:
            deps.generateText ??
            (async () => {
              throw new Error('global-llm-plan-unqualified');
            }),
        }
      : deps.parse
        ? { parse: deps.parse }
        : {}),
    ...(deps.generateText !== undefined ? { generateText: deps.generateText } : {}),
    assertSourceCurrent,
    // ingestMaterial qualifies immediately before this synchronous memory sink.
    // Real native/file/row writes each perform their own fresh complete guard.
    ...(globalOwner
      ? {
          stageDerivedWrite: (file: string, text: string) => {
            staged = { file, text };
          },
          persistTranscriptEvidence: async (write: { relativePath: string; content: string }) => {
            if (!sourcePath || !rawBefore)
              throw new Error('global-material-consumed-raw-witness-required');
            await globalOwner.publishCueArtifact(
              deps.globalCapture,
              { sourcePath, sourceByteHash: rawBefore, ...write },
              assertSourceCurrent,
            );
          },
        }
      : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    // CR-001 生产装配（组1 转达接线）：登记 content hash 查询闭包——「原件未变而派生被
    // 人工编辑」的跳过覆写判定生产激活（materialIngest 侧 never-throws 包壳 + 幂等语义
    // 注记见 materialIngest.ts 模块头）。缺行/抛错 → null → 退回既有自动路径（无回归）。
    getRegisteredContentHash: (materialId) => getMaterialRow(materialId)?.contentHash ?? null,
    // C2 防清 belt 生产装配（mirror 上缝接线形态）：markers=0 重摄取（CR-001 路径）时既有
    // 章界非空则保留——0 章中间行不落库（F1 假态/F12 cleared 窗口根因；materialIngest 不查
    // db——依赖边界）。零章/缺行由 ingest 侧缝读取包壳判空，belt 不触发。
    getRegisteredMaterial: (materialId) => getMaterialRow(materialId),
  });
  if (!result.ok) {
    if (globalOwner) {
      assertSourceCurrent();
      if (!isKnownLocalFailureReason(result.reason))
        return { outcome: 'rejected', reason: result.reason };
      if (
        !deps.globalCapture ||
        !sourcePath ||
        !publicationBefore ||
        sourceObservation?.kind !== 'file'
      )
        throw new Error('global-material-author-intake-required');
      const failed = assembleFailedMaterial(
        'global',
        null,
        sourcePath,
        result.reason,
        result.error,
        deps.now ?? (() => new Date()),
        sourceObservation.sizeBytes,
      );
      const existing = getMaterialRow(failed.materialId);
      const after = {
        ...failed,
        name: existing?.name ?? failed.name,
        provenance: preserveCuratedProvenance(failed.provenance, existing),
        ...(result.sourceByteHash === undefined ? {} : { sourceByteHash: result.sourceByteHash }),
      };
      const outcome = globalOwner.captureLocalFailure({
        sourcePath,
        reason: result.reason,
        source: sourceObservation,
        before: publicationBefore,
        after,
        ...(result.sourceByteHash === undefined
          ? {}
          : { consumedSourceByteHash: result.sourceByteHash }),
      });
      return publishLocalFailure(globalOwner, outcome, deps.globalCapture, assertSourceCurrent);
    }
    if (result.reason === 'missing') {
      // 原件不在（watcher 删除事件 / 外部删除）→ orphan 清扫（登记 + 双车道 chunk 行）。
      const rel = normalizeMaterialRelPath(sourceRelPath);
      if (rel === null) return { outcome: 'rejected', reason: 'invalid-path' };
      const materialId = materialIdFor(
        lane.scope,
        materialSourcePath(lane.scope, rel),
        lane.projectId ?? '',
      );
      deleteMaterialRows(materialId);
      return { outcome: 'orphaned', materialId };
    }
    // CR-030：durable 结构化失败且原件仍在 → failed 登记行落库（UI 可见 + backfill 退避——
    // 坏档不再每次启动重解析；显式 reingest / 删文件重拖才重试）。transient 不落库。
    // task2（2026-10-22 channel fix，auditor3）：failed 行只落**实际消费**的源字节指纹
    // （result.sourceByteHash——解析内核在读取 boundary 处捕获）。不再事后哈希当时盘上字节：
    // 替换竞态下 A 解析失败 + B 落盘 → 旧行为把 B 的指纹记在 A 的失败上，修复 B 的 backfill
    // 反被跳过。本次失败无消费指纹（读取前失败）→ 显式清缝抹旧指纹（upsertMaterialRow
    // clearSourceByteHash）——旧值残留会让「这些字节的失败」无法被重新发现。
    if (DURABLE_INGEST_FAILURES.has(result.reason)) {
      const rel = normalizeMaterialRelPath(sourceRelPath);
      if (rel !== null && existsSync(path.join(lane.materialsRoot, rel))) {
        const materialId = materialIdFor(
          lane.scope,
          materialSourcePath(lane.scope, rel),
          lane.projectId ?? '',
        );
        // gate-v4 §3：失败时 stat 见证（size）。读不到（竞态消失等）→ 无见证——诚实缺席，
        // 退避身份按 null 见证派生（backfill 侧重算同样读不到时比对仍一致）。
        let failedSizeBytes: number | undefined;
        try {
          failedSizeBytes = statSync(path.join(lane.materialsRoot, rel)).size;
        } catch {
          failedSizeBytes = undefined;
        }
        const failedRow = assembleFailedMaterial(
          lane.scope,
          lane.projectId,
          rel,
          result.reason,
          result.error,
          deps.now ?? (() => new Date()),
          failedSizeBytes,
        );
        upsertMaterialRow(
          result.sourceByteHash !== undefined
            ? { ...failedRow, sourceByteHash: result.sourceByteHash }
            : failedRow,
          result.sourceByteHash !== undefined ? {} : { clearSourceByteHash: true },
        );
        return { outcome: 'rejected', reason: result.reason, materialId };
      }
    }
    return { outcome: 'rejected', reason: result.reason };
  }
  // E10.4 W2（P2 seam）三面叠加（provenance 预填 / 显示名覆写 / 附加 notes）——都在 upsert
  // 之前改「本轮摄取产物」，preserveCuratedProvenance 的既有值优先语义不受影响。
  let material = result.material;
  if (!existsSync(path.join(scopeInput.materialsRoot, sourceRelPath))) {
    if (globalOwner) throw new Error('global-material-parser-source-changed');
    deleteMaterialRows(material.materialId);
    return { outcome: 'orphaned', materialId: material.materialId };
  }
  if (deps.provenanceOverrides !== undefined) {
    // CR-11：显式 undefined 值过滤——spread 语义下 explicit undefined 会覆写已解析值落成
    // undefined（Partial<> 形参面允许显式 undefined 键，条件展开调用面约定 absent ≠ 覆写）。
    const overrides = Object.fromEntries(
      Object.entries(deps.provenanceOverrides).filter(([, v]) => v !== undefined),
    );
    material = { ...material, provenance: { ...material.provenance, ...overrides } };
  }
  if (deps.nameOverride !== undefined && deps.nameOverride.length > 0) {
    material = { ...material, name: deps.nameOverride };
  }
  if (deps.extraParseNotes !== undefined && deps.extraParseNotes.length > 0) {
    material = {
      ...material,
      quality: {
        ...material.quality,
        parseNotes: [...material.quality.parseNotes, ...deps.extraParseNotes],
      },
    };
  }
  // Wave A1 · M-P0-06 路径 C：导入期保守判定物理 rating_scope（严禁硬编码 'general' 污染全局手艺库）
  {
    const existingForRating = getMaterialRow(material.materialId);
    const derivedTextForRating = staged?.text ?? readDerivedText(lane.materialsRoot, sourceRelPath);
    const preservedScope =
      existingForRating?.ratingScope === 'adult_only' &&
      (material.ratingScope === undefined || existingForRating.contentHash === material.contentHash)
        ? 'adult_only'
        : material.ratingScope;
    const conservativeRatingScope: RatingScope = detectConservativeRatingScope({
      explicitScope: preservedScope,
      name: existingForRating?.name ?? material.name,
      filePath: material.provenance.sourcePath,
      title:
        material.provenance.description ?? existingForRating?.provenance.description ?? undefined,
      text: derivedTextForRating,
    });
    material = { ...material, ratingScope: conservativeRatingScope };
  }
  // S7：成功登记的源字节指纹 = ingestMaterial wrapper 附带的**消费证据**（解析内核在唯一
  // 读取 boundary 处计算——materialIngest reportConsumed 缝，task2 2026-10-22 channel fix
  // blind4/auditor3）。不再事后重哈希盘上字节：替换竞态下提取物 A 挂指纹 B 的错配已不可能。
  // REUSE 等未带指纹的调用面（materialIpc 手工行等）→ COALESCE 冲突集保旧值不变。
  if (!globalOwner) assertSourceCurrent();
  if (globalOwner) {
    if (
      !sourcePath ||
      !sourceFile ||
      material.sourceByteHash === undefined ||
      material.sourceByteHash !== rawBefore
    )
      throw new Error('global-material-consumed-raw-witness-required');
    const derivedContentProof = staged
      ? `sha256:${createHash('sha256')
          .update(staged.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'), 'utf8')
          .digest('hex')}`
      : materialDerivedContentHash('global', material.provenance.sourcePath, null);
    if (derivedContentProof === undefined)
      throw new Error('global-material-derived-witness-required');
    const checkProjectionCurrent = () => {
      if (!derivedFile || !publicationBefore)
        throw new Error('global-material-publication-evidence-required');
      const current = globalPublicationProjection(
        material.materialId,
        derivedFile,
        lane.materialsRoot,
      );
      if (current.registryRowJson !== publicationBefore.registryRowJson)
        throw new Error('global-material-registry-projection-changed');
      if (JSON.stringify(current.derived) !== JSON.stringify(publicationBefore.derived))
        throw new Error('global-material-derived-source-changed');
    };
    const assertProjectionCurrent = () => {
      assertSourceCurrent();
      checkProjectionCurrent();
    };
    // The native owner already brackets this callback with the SAME captured
    // caller/physical owner. Pass data checks there; keep complete guards at
    // every parser/file/row boundary outside that native bracket.
    const validateProjectionCurrent = () => {
      validateSourceCurrent();
      checkProjectionCurrent();
    };
    if (retained) {
      if (
        retained.registeredMaterialRevision !== material.contentHash ||
        retained.derivedContentProof !== derivedContentProof
      )
        throw new Error('global-material-reconciliation-proof-mismatch');
      await globalOwner.reconcileParserSource(retained, assertProjectionCurrent);
    } else if (deps.globalCapture) {
      if (!publicationBefore || !derivedFile)
        throw new Error('global-material-publication-evidence-required');
      const existing = getMaterialRow(material.materialId);
      material = {
        ...material,
        name: existing?.name ?? material.name,
        provenance: preserveCuratedProvenance(material.provenance, existing),
        chunkSpans: existing?.chunkSpans ?? material.chunkSpans,
      };
      if (material.sourceByteHash === undefined)
        throw new Error('global-material-consumed-raw-witness-required');
      const derivedText = staged?.text ?? publicationBefore.derived.text;
      if (derivedText === null) throw new Error('global-material-derived-witness-required');
      const publication: PiNativeGlobalMaterialPublication = {
        version: 1,
        before: publicationBefore,
        after: { derivedText, material },
      };
      const receipt = await admitGlobalMaterialParserSource(
        deps.globalCapture,
        {
          sourcePath,
          registeredMaterialRevision: material.contentHash,
          derivedContentProof,
          rawSourceWitness: material.sourceByteHash,
          publication,
        },
        validateProjectionCurrent,
      );
      publicationOriginal = receipt.original;
    } else throw new Error('global-material-author-intake-required');
    assertProjectionCurrent();
    if (staged) {
      assertSourceCurrent();
      mkdirSync(path.dirname(staged.file), { recursive: true });
      assertSourceCurrent();
      atomicWriteFileSync(staged.file, staged.text, 'utf8');
    }
  }
  if (globalOwner) {
    if (!derivedFile || !publicationBefore || !publicationOriginal)
      throw new Error('global-material-publication-evidence-required');
    getDb().transaction(() => {
      // Projection observation is read-only; the full source check remains
      // immediately before upsert, after these filesystem/registry reads.
      deps.globalCapture?.assertCurrent();
      globalOwner.assertParserIntakeCurrent();
      const current = globalPublicationProjection(
        material.materialId,
        derivedFile,
        lane.materialsRoot,
      );
      if (
        current.registryRowJson !== publicationBefore.registryRowJson ||
        current.derived.text !== (staged?.text ?? publicationBefore.derived.text)
      )
        throw new Error('global-material-publication-projection-changed');
      assertSourceCurrent();
      upsertMaterialRow(material);
    })();
    await globalOwner.completeParserPublication(
      publicationOriginal,
      globalPublicationProjection(material.materialId, derivedFile, lane.materialsRoot),
      validateSourceCurrent,
    );
  } else upsertMaterialRow(material);
  await runReindexMaterial(material.materialId, lane, deps);
  return {
    outcome: result.outcome === 'reused' ? 'reused' : 'registered',
    materialId: material.materialId,
  };
}

// ── 重索引（reindexMaterial：章结构从派生 .md 标记重建 + 双车道 chunk 写入）──

export type ReindexMaterialOutcome =
  | 'written'
  | 'hash-skip'
  | 'orphan' // 原件不在 → 清行
  | 'unregistered' // 登记行不存在
  | 'unresolvable' // project 车道项目已不在注册库 / source_path 形态坏 → 跳过不动（warn）
  | 'missing-derived' // 派生 .md 缺失 → 跳过（下轮 register/backfill 重建派生后自愈）
  | 'no-strategy' // kind 无分块策略（V1 仅 prose）→ 诚实跳过不硬编码（D6 seam）
  | 'delete-pending'; // S7：行处删除挂起（补偿未完成不重建 chunk；完成 → 'orphan'）

export interface ReindexMaterialResult {
  outcome: ReindexMaterialOutcome;
  chunkCount: number;
}

/** 供索引循环消费的章单元（零章材料折叠为全文伪章，F-09）。 */
interface ChapterUnit {
  index: number;
  title: string | null;
  charStart: number;
  charEnd: number;
  paraStart: number;
  paraEnd: number;
  method: MaterialChapterSpan['method'];
  confidence: MaterialChapterSpan['confidence'];
  /** true = 零章伪章（展示名用「全文」，F-09 诚实标注）。 */
  pseudo: boolean;
}

/**
 * 全局 span 索引行。数组位序 = 唯一寻址键（chunks/indexTexts/vectors 按位 zip，mirror B5）；
 * `chunkNo` = 章内 chunk 序（该章 chunk 列表的枚举位——entry_id/craft_id 的 `#c${n}` 段与
 * chunk_spans.chunkIndex 同源，不消费分块器 chunk.index 字段防错位）。
 */
interface IndexedChunk {
  unit: ChapterUnit;
  chunk: ChapterChunk;
  chunkNo: number;
  /** 全局（派生文本基面）chunk span——章偏移平移后的 char/para。 */
  charStart: number;
  charEnd: number;
  paraStart: number;
  paraEnd: number;
}

/** 读派生 .md（BOM strip + CRLF→LF 归一——mirror readChapterSource 惯例）。 */
function readDerivedText(materialsRoot: string, relInMaterials: string): string | undefined {
  try {
    const raw = readFileSync(path.join(materialsRoot, derivedRelPathFor(relInMaterials)), 'utf-8');
    const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return stripped.replace(/\r\n?/g, '\n');
  } catch {
    return undefined;
  }
}

/** 段落块计数（零章伪章的 paraEnd——空行分块计数，与 splitParagraphBlocks 同基面）。 */
function countParagraphBlocks(text: string): number {
  let count = 0;
  let inRun = false;
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      inRun = false;
    } else if (!inRun) {
      count += 1;
      inRun = true;
    }
  }
  return count;
}

/**
 * chunk 行展示名（章级基础名）：常规章 = 章标真值短标签（chapterHeadings 单源——C5/F19：
 * `第${index+1}章` 序号算术在简介伪章/漏检章形态下整体错位，展示一律真实章标行原词/语义回落
 * 标签，零序号算术）；零章伪章 `${材料名}·全文`（F-09 诚实标注）。全局车道在 INSERT 处追
 * `·c${n}` 段号消歧（design §3.2 取值表——项目车道不缀）。展示名**不进**组料 hash（hash =
 * 章标题集 + chunk texts，见步骤 6）——改展示名不 stale 既有 chunk，旧行按内容变更节律换新。
 */
function chunkDisplayName(
  materialName: string,
  headings: ReadonlyMap<number, ChapterHeadingInfo>,
  c: IndexedChunk,
): string {
  return `${materialName}·${c.unit.pseudo ? '全文' : chapterShortLabel(headings.get(c.unit.index), c.unit.index)}`;
}

/**
 * 重索引一份材料（watcher .derived 路由 / registerMaterial 内部触发 / 手动重建的公共入口）。
 * 幂等 + hash-skip（组料 = 章标题集 + chunk texts，F-14——只改标记标题也重索引）；per-scope
 * 串行队列内执行。
 */
export async function reindexMaterial(
  materialId: string,
  deps: MaterialIndexerDeps = {},
): Promise<ReindexMaterialResult> {
  const material = getMaterialRow(materialId);
  if (material === null) return { outcome: 'unregistered', chunkCount: 0 };
  const lane = resolveLaneForMaterial(material);
  if (lane === null) {
    getLogger().warn(
      { materialId, scope: material.scope, projectId: material.projectId },
      'material reindex: lane unresolvable (project unregistered / malformed row?) - skipping',
    );
    return { outcome: 'unresolvable', chunkCount: 0 };
  }
  return enqueueLaneWork(laneKeyOf(lane.scope, lane.projectId, lane.materialsRoot), () =>
    runReindexMaterial(materialId, lane, deps),
  );
}

async function runReindexMaterial(
  materialId: string,
  lane: ResolvedLane,
  deps: MaterialIndexerDeps,
): Promise<ReindexMaterialResult> {
  const db = getDb();
  ensureClosureMaterialRatingScopeColumn(db);
  const material = getMaterialRow(materialId);
  if (material === null) return { outcome: 'unregistered', chunkCount: 0 };

  // S7 删除补偿门（公共路径②，先于 orphan 判定）：delete-pending 行不为「仍在的原件」重建
  // chunk（那正是复活面的一半）。先试完成；完成 → 'orphan'（行已清，语义同孤儿）；未完成 →
  // 'delete-pending' 保持挂起。
  if (material.status === 'delete-pending') {
    const completion = completePendingMaterialDeletion(materialId);
    if (completion !== null && completion.completed) {
      return { outcome: 'orphan', chunkCount: 0 };
    }
    return { outcome: 'delete-pending', chunkCount: 0 };
  }

  const relInMaterials = relInMaterialsOfSourcePath(material);
  if (relInMaterials === null) {
    getLogger().warn(
      { materialId, sourcePath: material.provenance.sourcePath },
      'material reindex: malformed source_path - skipping',
    );
    return { outcome: 'unresolvable', chunkCount: 0 };
  }

  // 1. 原件 orphan 判定（materials/ 无原件 → 删登记 + 双车道 chunk 行）。
  if (lane.scope === 'global') {
    const owner = getGlobalMaterialOwner();
    if (!owner) throw new Error('global-material-owner-unavailable');
    if (observeLocalMaterialSource(lane.materialsRoot, relInMaterials).kind === 'missing') {
      maintainGlobalMissing(
        owner,
        relInMaterials,
        materialId,
        path.join(lane.materialsRoot, derivedRelPathFor(relInMaterials)),
        lane.materialsRoot,
      );
      return { outcome: 'orphan', chunkCount: 0 };
    }
  }
  if (lane.scope !== 'global' && !existsSync(path.join(lane.materialsRoot, relInMaterials))) {
    deleteMaterialRows(materialId);
    return { outcome: 'orphan', chunkCount: 0 };
  }

  // 2. 策略 seam（D6 预留③）：kind 无策略 = 未实施，诚实跳过（不硬编码 prose）——语义上
  //    先于派生文件检查（kind 不支持时无论文件在否都不跑分块）。
  const strategy = MATERIAL_CHUNK_STRATEGIES[material.kind];
  if (strategy === undefined) {
    getLogger().warn(
      { materialId, kind: material.kind },
      'material reindex: no chunk strategy for kind (V1 only prose) - skipping honestly',
    );
    return { outcome: 'no-strategy', chunkCount: 0 };
  }

  // 3. 派生 .md 读取 + 章结构重建（真相源 = 章标记，AC4 校对闭环）。
  const derived = readDerivedText(lane.materialsRoot, relInMaterials);
  if (derived === undefined) {
    getLogger().warn(
      { materialId },
      'material reindex: derived .md missing - skip (register/backfill will regenerate)',
    );
    return { outcome: 'missing-derived', chunkCount: 0 };
  }
  const markers = parseChapterMarkers(derived);
  const rebuilt = markers.length > 0 ? rebuildChaptersFromMarkers(derived, markers) : null;

  // 4. 章单元装配（两源）：
  //    a) 标记重建（行位置权威）——markers > 0。
  //    b) 🔑 CR-006：零标记 → **回自动分章**（design §2.3「注释全删→回自动分章」）——regex
  //       重跑 high/medium 可复现章界时以自动结果刷新登记（章 span 基面 = 当前裸文本），消
  //       「登记行旧 span（标记基面）vs 伪章 chunk 行（裸文本基面）」的永久分歧；regex 仍
  //       low（挂起态裸文本——F-09）→ 保持登记存档不刷新（不产 ready 假象；LLM 兜底只在
  //       摄取管线，重摄取自动路径自愈）。
  //    c) 零章（挂起）→ 全文单伪章（F-09——索引照常，章界与检索解耦）。
  //       伪章仅存在于索引路径，不落 chapters_json。
  let autoResplit: {
    chapters: SplitChapterSpan[];
    confidence: 'high' | 'medium';
    matchedFormats: string[];
  } | null = null;
  let autoParas: ReturnType<typeof mapParagraphRanges> | null = null;
  if (rebuilt === null) {
    const split = splitChapters(derived);
    const splitConfidence = split.confidence;
    if (splitConfidence !== 'low' && split.chapters.length > 0) {
      autoResplit = {
        chapters: split.chapters,
        confidence: splitConfidence,
        matchedFormats: split.matchedFormats,
      };
      autoParas = mapParagraphRanges(
        derived,
        split.chapters.map((c) => ({ charStart: c.charStart, charEnd: c.charEnd })),
      );
    }
  }
  const refreshRegistration = rebuilt !== null || autoResplit !== null;
  const units: ChapterUnit[] = [];
  if (rebuilt !== null) {
    rebuilt.chapters.forEach((c, i) => {
      units.push({
        index: i,
        title: c.title,
        charStart: c.charStart,
        charEnd: c.charEnd,
        paraStart: c.paraStart,
        paraEnd: c.paraEnd,
        method: c.method,
        confidence: c.confidence,
        pseudo: false,
      });
    });
  } else if (autoResplit !== null && autoParas !== null) {
    autoResplit.chapters.forEach((c, i) => {
      units.push({
        index: i,
        title: c.title,
        charStart: c.charStart,
        charEnd: c.charEnd,
        paraStart: autoParas![i]!.paraStart,
        paraEnd: autoParas![i]!.paraEnd,
        method: 'regex',
        confidence: autoResplit!.confidence,
        pseudo: false,
      });
    });
  }
  const docMethod =
    rebuilt?.docMethod ??
    (autoResplit !== null ? 'regex' : material.quality.chapterDetection.method);
  const docConfidence =
    rebuilt?.docConfidence ??
    (autoResplit !== null ? autoResplit.confidence : material.quality.chapterDetection.confidence);
  if (units.length === 0) {
    units.push({
      index: 0,
      title: null,
      charStart: 0,
      charEnd: derived.length,
      paraStart: 0,
      paraEnd: countParagraphBlocks(derived),
      method: 'none',
      confidence: 'low',
      pseudo: true,
    });
  }

  // 4b. C5：chunk 展示名 = 章标真值映射（buildChapterHeadings——章正文首行命中分章正则库/
  //      含章题即章标行；零序号算术）。伪章分支在 chunkDisplayName 内短路，不入映射消费。
  const headings = buildChapterHeadings(derived, units);

  // 5. 逐章分块 + 全局 span 平移 + schema 校验（fail-loud，mirror B5：分块器自产恒过是契约，
  //    静默丢弃会让 indexTexts/vectors 按位 zip 错位）。
  const indexed: IndexedChunk[] = [];
  for (const unit of units) {
    const chapterText = derived.slice(unit.charStart, unit.charEnd);
    const rawChunks = strategy(chapterText);
    rawChunks.forEach((raw, n) => {
      const parsed = chapterChunkSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(
          `material reindex: chunker produced a schema-invalid chunk (material=${materialId}, chapter=${unit.index}, position=${n}): ${parsed.error.issues
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join('; ')}`,
        );
      }
      indexed.push({
        unit,
        chunk: parsed.data,
        chunkNo: n,
        // 章切片局部偏移 → 派生全文基面平移（章界落段边界，局部段号是全局段号的平移——
        // Wave A 裁决：chunkChapter 段落基面与 splitParagraphBlocks 跨层对齐）。
        charStart: unit.charStart + parsed.data.charStart,
        charEnd: unit.charStart + parsed.data.charEnd,
        paraStart: unit.paraStart + parsed.data.paraStart,
        paraEnd: unit.paraStart + parsed.data.paraEnd,
      });
    });
  }

  // 6. 组料 hash（F-14：**章标题集入 hash**——只改 marker 标题也重索引）+ 登记刷新面预装配
  //    （skip 判定要用——见下）。
  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        titles: units.map((u) => u.title),
        chunks: indexed.map((c) => c.chunk.text),
      }),
    )
    .digest('hex');
  const existingHash = readMaterialIndexHash(lane, materialId);

  const refreshedChapters: MaterialChapterSpan[] = refreshRegistration
    ? units.map((u) => ({
        index: u.index,
        title: u.title,
        charStart: u.charStart,
        charEnd: u.charEnd,
        paraStart: u.paraStart,
        paraEnd: u.paraEnd,
        confidence: u.confidence,
        method: u.method,
      }))
    : material.chapters;
  const refreshedQuality: Material['quality'] = refreshRegistration
    ? {
        ...material.quality,
        chapterDetection: {
          ...material.quality.chapterDetection,
          method: docMethod,
          confidence: docConfidence,
          // CR-006 自动重分章路径持有 matchedFormats（标记重建路径不随标记存档，维持原值）。
          ...(autoResplit !== null ? { matchedFormats: autoResplit.matchedFormats } : {}),
        },
      }
    : material.quality;
  const refreshedStatus: Material['status'] = refreshRegistration
    ? docMethod === 'llm-fallback' && refreshedChapters.length === 0
      ? 'low-confidence'
      : 'ready'
    : material.status;
  const resolvedRatingScope: RatingScope = detectConservativeRatingScope({
    explicitScope: material.ratingScope,
    name: material.name,
    filePath: material.provenance.sourcePath,
    title: material.provenance.description ?? undefined,
    text: derived,
  });
  // 🔑 CR-006 登记收敛 belt：chapters/status/分章判定/rating_scope 任一漂移即不 skip——「删光标记 → 自动
  // 重分章」的章 span 基面切换即便 chunk texts 同文本（hash 相同）也必须落库刷新，否则登记
  // 行旧 span 永不收敛（原实现正是被同文本 hash-skip 吞掉刷新）。
  const registrationConverged =
    JSON.stringify(refreshedChapters) === JSON.stringify(material.chapters) &&
    refreshedStatus === material.status &&
    refreshedQuality.chapterDetection.method === material.quality.chapterDetection.method &&
    refreshedQuality.chapterDetection.confidence === material.quality.chapterDetection.confidence &&
    resolvedRatingScope === (material.ratingScope ?? 'general');
  // hash 只在整材料向量落齐时写 → pending（NULL）不 skip（模型恢复补嵌重试语义保留）。
  const existingEntryIds = indexed.map((c) =>
    lane.scope === 'project'
      ? materialEntryId(lane.projectId!, materialId, c.unit.index, c.chunkNo)
      : materialChunkCraftId(materialId, c.unit.index, c.chunkNo),
  );
  const vectorLane = lane.scope === 'project' ? 'entry' : 'craft';
  let currentVectors = !deps.force && existingHash === hash && registrationConverged;
  for (const id of existingEntryIds) {
    if (!currentVectors) break;
    currentVectors = await hasCurrentVectorProjection(vectorLane, id, VECTOR_POLICIES.materials);
  }
  if (
    currentVectors &&
    (await qualifyWriterEntries(vectorLane, existingEntryIds)).length === existingEntryIds.length
  ) {
    return { outcome: 'hash-skip', chunkCount: indexed.length };
  }

  // 7. embed 模型解析 + prevailing mismatch 门（先于 embed 决出——CR-007 的稳态 FTS-only 判定
  //    依赖 model/mismatch 结论）。
  const indexTexts = indexed.map((c) => buildChunkIndexText(c.chunk.text));
  const baselineMaterial = JSON.stringify(material);
  const originalCurrent = () => {
    if (
      JSON.stringify(getMaterialRow(materialId)) !== baselineMaterial ||
      readDerivedText(lane.materialsRoot, relInMaterials) !== derived ||
      readMaterialIndexHash(lane, materialId) !== existingHash
    )
      throw new Error('material-vector/source-or-publication-changed');
  };
  const globalWitness =
    lane.scope === 'global'
      ? captureGlobalMaterialOwnerReadWitness(currentGlobalMaterialOwnerBinding())
      : undefined;
  const assertOriginal = () => {
    globalWitness?.assertCurrent();
    originalCurrent();
  };
  const prepared = await prepareWriterVectors(
    await captureVectorSource(lane.projectId, [{ domain: 'material', sourceId: materialId }]),
    VECTOR_POLICIES.materials,
    hash,
    indexed.map((c, i) => ({
      entryId:
        lane.scope === 'project'
          ? materialEntryId(lane.projectId!, materialId, c.unit.index, c.chunkNo)
          : materialChunkCraftId(materialId, c.unit.index, c.chunkNo),
      vectorId:
        lane.scope === 'project'
          ? materialEntryId(lane.projectId!, materialId, c.unit.index, c.chunkNo)
          : materialChunkCraftId(materialId, c.unit.index, c.chunkNo),
      kind: 'chunk',
      title: '',
      text: indexTexts[i]!,
      occurrence: `${c.unit.index}:${c.chunkNo}`,
      provenance: {
        materialId,
        chapterIndex: c.unit.index,
        charStart: c.charStart,
        charEnd: c.charEnd,
        paraStart: c.paraStart,
        paraEnd: c.paraEnd,
      },
    })),
  );
  try {
    const vectors = prepared.vectors;
    const modelId = prepared.modelId;
    // Preserve the original stable FTS-only shortcut, without calling NULL hash rows vector-ready.
    if (
      !deps.force &&
      !vectorIntegrationAvailable() &&
      existingHash === null &&
      registrationConverged &&
      ftsChunkTextsEqual(lane, materialId, indexed) &&
      (await qualifyWriterEntries(vectorLane, existingEntryIds)).length === existingEntryIds.length
    ) {
      prepared.assertCurrent();
      assertOriginal();
      return { outcome: 'hash-skip', chunkCount: indexed.length };
    }
    // 8. 单 WAL 事务：DELETE 旧 chunk 行（entry/craft + vec）+ INSERT 新行 + closure_material
    //    回填（chapters_json / chunk_spans_json / quality.chapterDetection / status——F-02 同事务；
    //    刷新面在步骤 6 预装配）。
    const chunkSpans = indexed.map((c) => ({
      chapterIndex: c.unit.index,
      chunkIndex: c.chunkNo,
      charStart: c.charStart,
      charEnd: c.charEnd,
      paraStart: c.paraStart,
      paraEnd: c.paraEnd,
    }));

    db.transaction(() => {
      prepared.assertCurrent();
      assertOriginal();
      if (!vectors && existingHash === hash && registrationConverged) {
        // Chunk text equality does not imply unchanged names or locations. Refresh
        // the original writer's lexical projection before publishing its current proof.
        if (lane.scope === 'project' && lane.projectId !== null) {
          const refresh =
            db.prepare(`UPDATE closure_entry SET name=?,body_text=?,chapter_id=?,chapter_index=?,
            char_start=?,char_end=?,para_start=?,para_end=?,index_text=?
            WHERE project_id=? AND entry_id=? AND source_kind=?`);
          for (const [i, c] of indexed.entries())
            refresh.run(
              chunkDisplayName(material.name, headings, c),
              c.chunk.text,
              materialChapterRef(materialId, c.unit.index),
              c.unit.index,
              c.charStart,
              c.charEnd,
              c.paraStart,
              c.paraEnd,
              indexTexts[i]!,
              lane.projectId,
              materialEntryId(lane.projectId, materialId, c.unit.index, c.chunkNo),
              MATERIAL_SOURCE_KIND,
            );
        } else {
          const refresh = db.prepare(
            'UPDATE closure_craft_entry SET name=?,body_text=?,source=?,rating_scope=? WHERE craft_id=? AND source_kind=?',
          );
          for (const c of indexed)
            refresh.run(
              `${chunkDisplayName(material.name, headings, c)}·c${c.chunkNo}`,
              c.chunk.text,
              material.name,
              resolvedRatingScope,
              materialChunkCraftId(materialId, c.unit.index, c.chunkNo),
              MATERIAL_CHUNK_SOURCE_KIND,
            );
        }
        prepared.publish(hash);
        return;
      }

      deleteChunkRows(lane.scope, materialId, lane.projectId);
      if (lane.scope === 'project' && lane.projectId !== null) {
        const projectId = lane.projectId;
        // 列序：entry_id, project_id, entry_type, source_kind, name, body_text, visibility, status,
        // summary_text, content_hash, model, dim, chapter_id, chapter_index, char_start, char_end,
        // para_start, para_end, index_text（= 19 绑定 + updated_at——显式列清单点数，S10 纪律）。
        const insertEntry = db.prepare(
          `INSERT INTO closure_entry
             (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, status,
              summary_text, content_hash, model, dim,
              chapter_id, chapter_index, char_start, char_end, para_start, para_end, index_text, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`,
        );
        // 列序：vector_id, project_id, entry_id, entry_type, source_kind, vector_kind, status,
        // visibility, embedding（= 9 绑定）。status '' sentinel（vec0 TEXT 拒 NULL，S1 探针）。
        for (const [i, c] of indexed.entries()) {
          const entryId = materialEntryId(projectId, materialId, c.unit.index, c.chunkNo);
          insertEntry.run(
            entryId,
            projectId,
            'material', // entry_type = 'material'（来源即类型惯例，F-15）
            MATERIAL_SOURCE_KIND,
            chunkDisplayName(material.name, headings, c),
            c.chunk.text,
            'known',
            null, // 材料无卡状态（mirror 章行 NULL；vec0 侧 '' sentinel）
            null, // 材料无简述层
            vectors ? hash : null, // pending_embed：向量未落不写 hash
            modelId,
            vectors && vectors[i] ? vectors[i]!.length : null,
            materialChapterRef(materialId, c.unit.index),
            c.unit.index,
            c.charStart,
            c.charEnd,
            c.paraStart,
            c.paraEnd,
            indexTexts[i]!,
          );
        }
      } else {
        // 列序：craft_id, craft_type, source_kind, name, body_text, tags, source, rating_scope,
        // summary_text, summary_source, summary_hash, content_hash, model, dim（= 14 绑定 + updated_at）。
        const insertCraft = db.prepare(
          `INSERT INTO closure_craft_entry
             (craft_id, craft_type, source_kind, name, body_text, tags, source, rating_scope,
              summary_text, summary_source, summary_hash, content_hash, model, dim, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`,
        );
        for (const [i, c] of indexed.entries()) {
          const craftId = materialChunkCraftId(materialId, c.unit.index, c.chunkNo);
          insertCraft.run(
            craftId,
            'material', // craft_type = 'material'（design §3.2 取值表）
            MATERIAL_CHUNK_SOURCE_KIND,
            `${chunkDisplayName(material.name, headings, c)}·c${c.chunkNo}`, // 全局车道 name 追段号消歧
            c.chunk.text,
            null,
            material.name, // source = 材料名
            resolvedRatingScope, // Wave A1 · M-P0-06 路径 C：严禁硬编码 'general' 污染全龄书 query_craft
            null,
            null,
            null,
            vectors ? hash : null,
            modelId,
            vectors && vectors[i] ? vectors[i]!.length : null,
          );
        }
      }
      prepared.publish(hash);
      db.prepare(
        `UPDATE closure_material
           SET chapters_json=?, chunk_spans_json=?, quality_json=?, status=?, rating_scope=?, updated_at=datetime('now')
         WHERE material_id=?`,
      ).run(
        JSON.stringify(refreshedChapters),
        JSON.stringify(chunkSpans),
        JSON.stringify(refreshedQuality),
        refreshedStatus,
        resolvedRatingScope,
        materialId,
      );
    })();
    return { outcome: 'written', chunkCount: indexed.length };
  } finally {
    prepared.dispose();
  }
}

/** 既有索引 hash 探测（skip 判定；无行 / pending → undefined / null）。 */
function readMaterialIndexHash(lane: ResolvedLane, materialId: string): string | null | undefined {
  const db = getDb();
  if (lane.scope === 'project' && lane.projectId !== null) {
    const row = db
      .prepare(
        "SELECT content_hash FROM closure_entry WHERE project_id=? AND source_kind='material' AND chapter_id LIKE ? ESCAPE '\\' LIMIT 1",
      )
      .get(lane.projectId, `${escapeLikePrefix(materialId)}.ch%`) as
      | { content_hash: string | null }
      | undefined;
    return row?.content_hash;
  }
  const row = db
    .prepare(
      "SELECT content_hash FROM closure_craft_entry WHERE source_kind='material_chunk' AND craft_id LIKE ? ESCAPE '\\' LIMIT 1",
    )
    .get(`${escapeLikePrefix(`mat:${materialId}`)}.ch%`) as
    | { content_hash: string | null }
    | undefined;
  return row?.content_hash;
}

/**
 * CR-007 文本面比对：既有 FTS chunk 行的 body_text 序列与本次分块序列**逐位相等**（无行 →
 * false，首索引必须写）。位序 = 章序 × 章内 chunk 序——从 entry_id / craft_id 后缀解析排序
 * （⚠️ 不能 ORDER BY id 字典序：`#c10` < `#c2` 会错位）。pending 行（content_hash NULL 无
 * hash-skip 凭据）靠本比对在 FTS-only 稳态下免重写。
 */
function ftsChunkTextsEqual(
  lane: ResolvedLane,
  materialId: string,
  indexed: readonly IndexedChunk[],
): boolean {
  const db = getDb();
  let rows: Array<{ id: string; body_text: string }>;
  if (lane.scope === 'project' && lane.projectId !== null) {
    rows = db
      .prepare(
        "SELECT entry_id AS id, body_text FROM closure_entry WHERE project_id=? AND source_kind='material' AND chapter_id LIKE ? ESCAPE '\\'",
      )
      .all(lane.projectId, `${escapeLikePrefix(materialId)}.ch%`) as Array<{
      id: string;
      body_text: string;
    }>;
  } else {
    rows = db
      .prepare(
        "SELECT craft_id AS id, body_text FROM closure_craft_entry WHERE source_kind='material_chunk' AND craft_id LIKE ? ESCAPE '\\'",
      )
      .all(`${escapeLikePrefix(`mat:${materialId}`)}.ch%`) as Array<{
      id: string;
      body_text: string;
    }>;
  }
  if (rows.length !== indexed.length) return false;
  const keyOf = (id: string): [number, number] => {
    const m = /\.ch(\d+)#c(\d+)$/.exec(id);
    return m === null ? [-1, -1] : [Number.parseInt(m[1]!, 10), Number.parseInt(m[2]!, 10)];
  };
  const sorted = [...rows].sort((a, b) => {
    const [ac, an] = keyOf(a.id);
    const [bc, bn] = keyOf(b.id);
    return ac !== bc ? ac - bc : an - bn;
  });
  return sorted.every((r, i) => r.body_text === indexed[i]!.chunk.text);
}

// ── backfill（启动扫描 / 开项目场景——幂等，mtime 快路零解析跳过）──

export interface MaterialBackfillReport {
  registered: number;
  /** mtime 快路跳过 ingest 的份数（登记在 + 派生新鲜 → 零解析，仅重索引 hash-skip 级成本）。 */
  skipped: number;
  orphaned: number;
}

/**
 * 递归枚举 materials 根候选原件（白名单扩展；dot 段整支剪枝——.derived/ 等非进件面）。
 * CR-014：跟随 symlink/junction **常规文件链接**（readdir Dirent 不跟链——isFile() 对 symlink
 * 恒 false，链入的材料会被静默跳过）；statSync 跟链后非常规文件（目录链等）跳过——目录链递归
 * 会绕开 dot 段剪枝 + 环风险，有意不跟；坏链（stat 抛）warn 跳过可诊断。
 */
function* walkMaterialSources(root: string, prefix = ''): Generator<string> {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.') || isMacosSystemJunkName(e.name)) continue;
    if (e.isDirectory()) {
      yield* walkMaterialSources(
        path.join(root, e.name),
        prefix === '' ? e.name : `${prefix}/${e.name}`,
      );
      continue;
    }
    const child = path.join(root, e.name);
    if (e.isFile() || e.isSymbolicLink()) {
      if (e.isSymbolicLink()) {
        let statOk: ReturnType<typeof statSync>;
        try {
          statOk = statSync(child); // 跟链 stat（symlink/junction 目标形态）
        } catch (err) {
          getLogger().warn(
            { err: errMsg(err), entry: path.join(prefix, e.name) },
            'material walk: unfollowable symlink in materials - skipping',
          );
          continue;
        }
        if (!statOk.isFile()) continue; // 目录链/特殊文件链：有意不跟（环 + dot 剪枝绕行防线）
      }
      const ext = path.posix.extname(e.name).toLowerCase();
      if ((MATERIAL_ALLOWED_EXTENSIONS as readonly string[]).includes(ext)) {
        yield prefix === '' ? e.name : `${prefix}/${e.name}`;
      }
    }
  }
}

/** 车道登记行枚举（摘要投影，CR-033——backfill 只需身份/路径/状态面）。 */
function laneRows(lane: ResolvedLane): MaterialSummaryRow[] {
  if (lane.scope === 'global') return listMaterialSummaries('global');
  return lane.projectId !== null ? listMaterialSummaries('project', lane.projectId) : [];
}

/**
 * 车道 backfill（F-16）：orphan 清扫 + 候选逐份登记。**mtime 快路**：登记行在 + 派生 .md
 * 存在且 mtime ≥ 原件 → 原件自上次摄取起未动 → 跳过 ingest（零解析——txt 直读/mammoth/
 * pdfjs/端点解析全免），仅跑 reindexMaterial（hash-skip 让未变材料零 embed，且能补
 * pending_embed 与 drop 重建后的行；CR-007 让无模型 FTS-only 稳态同样免重写）。S7（ACS6）：
 * mtime 快路叠加 sourceByteHash 字节级核验（task2 2026-10-22 channel fix auditor5——legacy
 * 无指纹行不再 mtime-only 信任，落入完整登记一次性重新证明基线）。幂等：重复
 * 扫描零重复行（登记 UNIQUE + 索引 hash-skip）。**failed 退避**（CR-030 + S7）：failed 登记行
 * 在案且源字节未变 → 跳过不重解析（坏档每次启动重跑解析器是纯浪费；显式 reingest / 删文件重
 * 拖才重试）；源字节已变（修复failed源）→ 完整重登记重新发现。delete-pending 行走删除补偿
 * （步骤 1），不进登记候选。
 * **per-item 容错**（CR-018）：单材料抛错（out-of-contract 解析崩溃等）warn + continue，
 * 不中断车道内其余材料。
 *
 * 已知边界（诚实注记）：「原件改 → 用户又手改派生 .md」的交错场景下快路会漏一次原件变更
 * 重摄取——由下一次原件事件 / 手动重摄取收敛（AC4 校对闭环本就限定「原件未变时」）。
 */
export async function backfillMaterials(
  lane: MaterialLane,
  deps: MaterialIndexerDeps = {},
): Promise<MaterialBackfillReport> {
  const resolvedLane = resolveMaterialLane(lane);
  if (resolvedLane === null) return { registered: 0, skipped: 0, orphaned: 0 };
  // Reconciliation uses the existing owner lifetime/drain token with no author
  // capture. runRegisterMaterial still requires a committed native original.
  return withMaterialResourceAdmission(
    lane,
    () =>
      enqueueLaneWork(
        laneKeyOf(resolvedLane.scope, resolvedLane.projectId, resolvedLane.materialsRoot),
        () => runBackfillMaterials(resolvedLane, deps),
      ),
    deps.globalCapture,
  );
}

async function runBackfillMaterials(
  lane: ResolvedLane,
  deps: MaterialIndexerDeps,
): Promise<MaterialBackfillReport> {
  deps.signal?.throwIfAborted();
  const scopeInput: MaterialIngestScope = {
    scope: lane.scope,
    materialsRoot: lane.materialsRoot,
    projectId: lane.projectId,
  };

  // 1. orphan 清扫：车道登记行原件不在 → 删（含该车道 chunk 行）。S7：delete-pending 行先走
  //    删除补偿（公共路径③）——完成计数入 orphaned（删除意图落地）；未完成保持挂起**不**落入
  //    下方孤儿清行（孤儿判定只看「文件不在」，delete-pending 行的文件多半还在；即便原件已
  //    消失而派生被占用，补偿比孤儿清更完整——还会清拆书产物）。
  let orphaned = 0;
  for (const material of laneRows(lane)) {
    deps.signal?.throwIfAborted();
    if (material.status === 'delete-pending') {
      try {
        const completion = completePendingMaterialDeletion(material.materialId);
        if (completion !== null && completion.completed) orphaned += 1;
      } catch (err) {
        getLogger().warn(
          { err: errMsg(err), materialId: material.materialId },
          'material backfill: delete-pending compensation failed - continuing',
        );
      }
      continue;
    }
    const rel = relInMaterialsOfSourcePath(material);
    if (rel !== null && lane.scope === 'global') {
      try {
        const owner = getGlobalMaterialOwner();
        if (!owner) throw new Error('global-material-owner-unavailable');
        if (observeLocalMaterialSource(lane.materialsRoot, rel).kind === 'missing') {
          maintainGlobalMissing(
            owner,
            rel,
            material.materialId,
            path.join(lane.materialsRoot, derivedRelPathFor(rel)),
            lane.materialsRoot,
          );
          orphaned += 1;
        }
      } catch (err) {
        getLogger().warn(
          { err: errMsg(err), materialId: material.materialId },
          'material backfill: unqualified global orphan preserved',
        );
      }
      continue;
    }
    if (rel !== null && !existsSync(path.join(lane.materialsRoot, rel))) {
      try {
        deleteMaterialRows(material.materialId);
        orphaned += 1;
      } catch (err) {
        getLogger().warn(
          { err: errMsg(err), materialId: material.materialId },
          'material backfill: orphan delete failed - continuing',
        );
      }
    }
  }

  // 2. 候选逐份登记（mtime 快路跳过未变原件；failed 退避；per-item try/catch——CR-018）。
  const registeredByPath = new Map(laneRows(lane).map((m) => [m.provenance.sourcePath, m]));
  let registered = 0;
  let skipped = 0;
  for (const rel of walkMaterialSources(lane.materialsRoot)) {
    await yieldToEventLoop(undefined, deps.signal ? { signal: deps.signal } : undefined);
    deps.signal?.throwIfAborted();
    const sourcePath = materialSourcePath(lane.scope, rel);
    const existing = registeredByPath.get(sourcePath);
    // CR-030 退避 + S7 修复failed源可重新发现（ACS6，task2 2026-10-22 channel fix auditor5）：
    // failed 登记行在案且**字节级证明未变**（行带 sourceByteHash 且当前字节一致）→ 跳过不重解析。
    // legacy 行（无指纹）不再无限期退避：落入完整重登记**重新证明基线一次**——新失败行经
    // materialIngest 消费缝恒带指纹（读后失败），此后等值跳过照常生效（一次性重解析，非每轮）。
    // 字节读不到 ≠ 未变的证明（读失败不是证据）→ 同样落入完整路径（missing 分支自会清扫）。
    //
    // gate-v4 §3（B1/E5/A5，task2 2026-10-22 channel fix）：pre-read durable 失败（too-large
    // ——stat 门拒收，未消费任何字节，恒无 sourceByteHash）此前每轮 backfill 都重复登记——
    // 字节证明分支永不适配。补**退避声明重算比对**：行带 failureBackoff 时按**现时** size/限
    // 见证重算身份，与登记时身份一致 ⇒ 跳过不重复登记/DB 写。见证比对用 stat 不哈希（超限
    // 文件按内容哈希每轮不可承受）；size/限/词表任一变化 ⇒ 主张失效，落完整路径重证。
    // 这是退避主张不是消费证明——不伪造 sourceByteHash（E6：无法证明消费的字节保持未证明）。
    //
    // gate-v5（root §3 finding，task2 2026-10-22 channel fix）：身份等值只证明**见证未变**，
    // 不证明**失败谓词现时仍成立**。登记侧 stat 见证在 ingest 返回后采样——A 在内核 stat 门
    // 被拒后、采样前被替换为小 B，行会记 reason='too-large' + sourceSizeBytes=B.small：backfill
    // 按 B.small 重算身份恰与行一致（旧实现 → 永久跳过 B，而 B 早已不满足超限谓词——陈旧
    // 失败被误当有效的退避主张）。修复：无消费指纹的退避主张必须**在重试时刻重证实际的
    // 确定性 pre-read 谓词**——唯一 pre-read durable reason 是 too-large，谓词即
    // `现时 size > 现时限`，不满足即主张失效落完整路径（能力/限演进使谓词为假同理重试）。
    // post-read durable（parse-failed/scanned/empty）无消费指纹时（legacy 行）：size 单独
    // 不构成「这些字节失败过」的证据（post-read 失败的证明只有 sourceByteHash——消费缝恒
    // 附带）——不在此按 size 跳过，落完整路径重证一次，新行带字节证明后走上方等值快路收敛。
    if (
      existing !== undefined &&
      existing.status === 'failed' &&
      (lane.scope !== 'global' ||
        (() => {
          try {
            const owner = getGlobalMaterialOwner();
            if (!owner) return false;
            owner.assertParserIntakeCurrent();
            const current = globalPublicationProjection(
              existing.materialId,
              path.join(lane.materialsRoot, derivedRelPathFor(rel)),
              lane.materialsRoot,
            );
            const local = localFailureState(owner, rel, current);
            if (local.pending || globalPublicationState(owner, rel, current, undefined).pending)
              return false;
            return local.completed.some(
              (outcome) =>
                materialProjectionMatches(outcome.after, current.registryRowJson) &&
                JSON.stringify(outcome.source) ===
                  JSON.stringify(observeLocalMaterialSource(lane.materialsRoot, rel)),
            );
          } catch {
            return false;
          }
        })())
    ) {
      const failedSourceAbs = path.join(lane.materialsRoot, rel);
      if (existing.sourceByteHash !== undefined) {
        const failedBytes = hashSourceFileBytes(failedSourceAbs);
        if (failedBytes !== undefined && failedBytes === existing.sourceByteHash) {
          skipped += 1;
          continue;
        }
      } else {
        const backoff = existing.quality.failureBackoff;
        if (backoff !== undefined && backoff.reason === 'too-large') {
          let currentSize: number | undefined;
          try {
            currentSize = statSync(failedSourceAbs).size;
          } catch {
            currentSize = undefined; // 读不到 ≠ 未变（读失败不是证据）→ 完整路径
          }
          const currentLimit = failureLimitWitness('too-large')!;
          if (
            currentSize !== undefined &&
            currentSize > currentLimit && // 谓词重证：现时仍超限才允许退避（TOCTOU/限演进防线）
            materialFailureBackoffIdentity('too-large', currentSize, currentLimit) ===
              backoff.identity
          ) {
            skipped += 1;
            continue;
          }
        }
      }
    }
    try {
      if (existing !== undefined && existing.kind !== 'media') {
        const derivedAbs = path.join(lane.materialsRoot, derivedRelPathFor(rel));
        const sourceAbs = path.join(lane.materialsRoot, rel);
        try {
          // S7（ACS6 同mtime换内容）+ task2（2026-10-22 channel fix auditor5）：快路跳过须有
          // **字节级证明**——行带 sourceByteHash 且当前字节一致才信任。mtime 可被有意保留
          // （rsync -t / robocopy / utimes），单轴信任会把换过的内容当未变跳过。legacy 无指纹行
          // 不再保持 mtime-only 信任、字节读不到也不再视为未变（读失败不是证据）：落入完整登记
          // 路径重新解析一次即收敛（成功登记经消费缝恒落新指纹；未变材料的 reindex 仍有
          // contentHash hash-skip——零重复 embed，一次性本地解析成本）。
          // **指纹相等时不要求 derived mtime ≥ source mtime**：字节级证明（原件自登记起未变）
          // 已覆盖 mtime 前置的意图（派生内容必然现时）。若仍以 mtime 前置拦截，「行重证基线
          // 但派生 .md 内容未变未重写（mtime 陈旧）」的 legacy 行每轮 backfill 都落完整路径
          // 重解析——一次性收敛承诺失效（task2 2026-10-22 channel fix 复核补）。
          if (existsSync(derivedAbs) && existing.sourceByteHash !== undefined) {
            const currentBytes = hashSourceFileBytes(sourceAbs);
            if (currentBytes !== undefined && currentBytes === existing.sourceByteHash) {
              // Equal raw bytes cannot hide an interrupted same-content reingest.
              // The actual native family must have a qualified completed row and
              // no pending child before background reindex may take this fast path.
              const activeGlobalOwner = getGlobalMaterialOwner();
              const state =
                lane.scope === 'global' && activeGlobalOwner
                  ? globalPublicationState(
                      activeGlobalOwner,
                      rel,
                      globalPublicationProjection(
                        existing.materialId,
                        derivedAbs,
                        lane.materialsRoot,
                      ),
                      currentBytes,
                    )
                  : undefined;
              if (
                lane.scope !== 'global' ||
                (state?.published &&
                  !state.pending &&
                  activeGlobalOwner &&
                  !localFailureState(
                    activeGlobalOwner,
                    rel,
                    globalPublicationProjection(
                      existing.materialId,
                      derivedAbs,
                      lane.materialsRoot,
                    ),
                  ).pending)
              ) {
                await runReindexMaterial(existing.materialId, lane, deps);
                skipped += 1;
                continue;
              }
            }
          }
        } catch {
          // stat 失败（原件中途消失等）→ 落入完整登记路径，由其 missing 分支处理。
        }
      }
      const result = await runRegisterMaterial(scopeInput, rel, lane, deps);
      if (result.outcome === 'registered' || result.outcome === 'reused') registered += 1;
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      // CR-018：单材料失败（out-of-contract 抛错）不中断车道——warn + continue。
      getLogger().warn(
        { err: errMsg(err), rel },
        'material backfill: per-item register failed - continuing lane',
      );
    }
  }
  return { registered, skipped, orphaned };
}

/** 全局车道启动扫描入口（main/index.ts whenReady 挂点——mirror craft scanAndReindex 先例）。 */
export async function backfillGlobalMaterials(
  deps: MaterialIndexerDeps = {},
): Promise<MaterialBackfillReport> {
  return backfillMaterials({ scope: 'global' }, deps);
}

/** 项目车道开项目 backfill 入口（projectIpc project:watch 挂点——mirror chapterChunk 先例）。 */
export async function backfillProjectMaterials(
  projectDir: string,
  deps: MaterialIndexerDeps = {},
): Promise<MaterialBackfillReport> {
  return backfillMaterials({ scope: 'project', projectDir }, deps);
}
