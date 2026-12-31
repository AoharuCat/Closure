import {
  captureVectorSource,
  captureVectorIntegrationWitness,
  embedVectorDocument,
  searchWriterVectors,
  hasCurrentVectorProjection,
  VECTOR_POLICIES,
  vectorIntegrationAvailable,
  vectorIntegrationDescriptor,
} from '../../db/vectorIntegration';
import { prepareCraftCardClaim } from '../../db/closureCraftCardRepository';
import { createManagedHeartbeat } from '@closure/shell-core/core/managedHeartbeat';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
/**
 * E10.2b（task 09-05）Wave 3：经验文档蒸馏管线主体（design §0 管线 / §1.3 台账 / §2.1-2.3 各缝）。
 * 管线（按材料触发，craft:distill-run 批量队列）：
 *   材料（ready/low-confidence 派生 .md——章界挂起与蒸馏正交〔F-09〕；pending/failed 不可蒸）
 *     → 台账双 hash 门控（原件 hash 全量重蒸 / 派生 .md 变更→讲法 stale 复核不重蒸〔F-07〕）
 *     → 切条（LLM 约束式：全局段落号引用〔F-16 段偏移零换算〕+ provenance 摘要注入〔F-11〕）
 *     → 锚定核验（纯代码：paraRange→splitParagraphBlocks 映射 char span + 引文子串匹配容忍
 *        空白归一；**无锚即丢**——失败丢该条非整体，计数落台账 stats.droppedNoAnchor，AC1）
 *     → 词表归类（LLM 受控 13 大类 + active 词目清单内选；越界整体重试一次 → 仍越界转 pending
 *        词目提案〔design §2.2〕；confidence 只排序不自动批准——R3 红线）
 *     → 去重（#claim 向量同形状对比：新 condensed vs 既有卡 condensed〔F-09〕；三档分流
 *        ≥0.98 自动挂候选 / 0.85-0.98 建 merge_review / <0.85 新建卡；无 embed 模型 → 去重
 *        不可用全部新建卡 + 台账诚实 note〔管线产物本就全量人审——pending_review 队列即人审
 *        面，「降中档」语义落地为新建卡进队〕；冲突 LLM 判语义相反 → dispute 标记 + note，
 *        禁纯代码词面判——R4 红线）
 *     → 落卡（**每材料单事务**〔F-04〕：新卡 insert / 讲法 append / review 行 / pending 词目 /
 *        重蒸旧讲法 stale / 台账 done 同一 `db.transaction`——崩溃全回滚，重跑从零干净起板；
 *        belt = teaching (materialId+contentHash+quote 归一) 幂等键〔W1 tea-<sha12> 派生〕）
 *
 * 范式判据（ADR-3 / creative-vs-mechanical spec）：切条（完整主张判定）/ 归类（受控词表内选）/
 * 冲突判定（语义相反）= LLM 约束式缝；锚定核验 / 相似度算数 / 三档分流 / 台账记账 / 状态机 =
 * 纯代码。LLM 缝全按 E10.2a 沉淀（creative-vs-mechanical spec 两 Pattern）：
 * - **finishReason 权威停因**（CR-2）：切条输出截断判定看 provider 停因不猜比值——'length' →
 *   材料级失败挂起（不落半程产物），非 'length' 通过，缺省无启发式回退（切条输出 JSON 截断
 *   必然解析失败，无需比值兜底）。
 * - **独立 maxTokens 核算**（CR-2 配套纪律）：切条是生成式大 JSON 输出，预算独立常量、不 mirror
 *   小 JSON 缝的 4096（见 CLAIM_EXTRACTION_MAX_TOKENS 注记）。
 * - **超限诚实挂起**（F-17）：主张数超 MAX_CLAIMS_PER_MATERIAL → 台账 failed + 诚实 note，
 *   不静默截断（截断即隐性丢主张 = 假信心门家族）。
 *
 * never-throws（W3.4）：单材料失败落台账 failed + error + 终态进度事件，批量继续（mirror
 * backfill per-item try/catch）；进度事件 best-effort push（craftDistillNotify，可丢——读侧
 * 兜底 distill-status 拉取）。
 *
 * 依赖边界：LLM 生成走 install seam（craftDistillLlmCore 生产装配真身——configIpc/
 * modelGatewayIpc 在既有环上，本模块位于 craftIpc/repository 链上不可静态引入，mirror
 * materialIngest installMaterialLLMCore 先例）；embed/query 使用原 owner 显式绑定的 provider、
 * 完整配方与当前原件读口，旧 resolveModel/embed deps 不授予新向量空间。
 *
 * expected_downstream_consumers:
 * - W3 craftIpc（craft:distill-run 批量入队 / craft:distill-status 台账查询）。
 * - W5 手艺页（经 distill-status + craft:distill-progress 事件刷新台账徽章）。
 * - W4/W5 merge-review resolve 执行面（三动作裁决的消费）。**review 路径的冲突信号**
 *   （CR-2b-D1 拍板 a 案 2026-09-05）：去重段 judgeDispute 的 verdict 随 review 行
 *   disputeHint 持久化（可选键二态——缺省 = LLM 判定不可用，不写暗示已检查的标记），
 *   并排视图提示 LLM 预判（auto-merge 档 dispute 落卡之外，中档也有了信号）；合并后
 *   仍可经 craft:card-patch dispute 位人工标记；auto-merge 路径的 dispute 由本管线
 *   落卡（dispute=1 + 讲法 note，§2.3）。
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  CraftCard,
  CraftCardCategory,
  CraftClaim,
  CraftClaimExtractionItem,
  CraftDistillLedger,
  CraftDistillPhase,
  CraftDistillProgressEvent,
  CraftDistillSkipReason,
  CraftDistillStats,
  CraftMergeReview,
  CraftTeaching,
  CraftTeachingAnchor,
  CraftTerm,
  GenerationFinishReason,
  Material,
  ResolvedModel,
} from '@closure/shared-contracts';
import {
  detectConservativeRatingScope,
  formatCraftCardCategories,
  craftTeachingSchema,
  craftClaimSchema,
  craftMediaMergeClaimSchema,
} from '@closure/shared-contracts';
import {
  craftClaimExtractionItemSchema,
  craftDisputeVerdictOutputSchema,
  craftKnownTermCategorizationSchema,
  craftProposedTermCategorizationSchema,
} from '@closure/shared-contracts/server';
import {
  assertCraftMediaEvidenceCurrent,
  mediaTeachingFromNewClaim,
  mediaTeachingIdFor,
  type CraftMediaCandidate,
  type CraftMediaDistillInput,
  type CraftMediaSourceGuard,
  type MediaEvidence,
} from './craftMediaEvidence';
import { getDb } from '@closure/storage-engine/db';
import {
  appendCraftTeaching,
  getCraftCardRow,
  insertCraftCardRowSync,
  listCraftTeachingIdsByMaterial,
  markCraftTeachingsStaleByMaterial,
  type CraftCardRow,
} from '../../db/closureCraftCardRepository';
import {
  findCraftTermByName,
  getCraftTerm,
  insertCraftTerm,
  listCraftTerms,
  proposedCraftTermId,
  upgradeCraftTermRatingScope,
} from '../../db/closureCraftTermRepository';
import {
  getCraftDistillLedger,
  setCraftDistillActiveActionId,
  upsertCraftDistillLedger,
} from '@closure/storage-engine/db/closureCraftDistillRepository';
import { insertCraftMergeReview } from '@closure/storage-engine/db/closureCraftMergeReviewRepository';
import type { CapturedGlobalMaterialAuthorization } from '../../runtime/piDurable/globalMaterialOwner';
import {
  assertGlobalMaterialColdCancellation,
  derivedRelPathForMaterial,
  getGlobalMaterialsRoot,
  getMaterialRow,
} from '../../db/materialIndexer';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';

import { sendCraftDistillProgress } from '../craftDistillNotify';
import {
  splitParagraphBlocks,
  type MaterialParagraphBlock,
} from '@closure/shell-core/core/materialPaths';
import { getLogger } from '@closure/shell-core/logger';

// ── 常量（阈值全部 R3 推测值起步——W6 真实语料校准，design §6）──

/**
 * 材料级主张数上限（F-17）：超限挂起（台账 failed + 诚实 note）——不静默截断。
 * 200 = 两百份语料量级下单材料手艺数的宽松上界（3-8 条/3000 字密度 × 异常长材料护栏）。
 */
export const MAX_CLAIMS_PER_MATERIAL = 200;

/**
 * 切条二分拆段最大深度（Wave A1 / M-P1-06 防失控红线）：
 * 连续遇到 `finishReason === 'length'` 时最多按段落边界二分拆分 3 层（单段最多放大至 2^3=8 份），
 * 超深即诚实挂起，严禁无限二分放大计费。
 */
export const MAX_SPLIT_DEPTH = 3;

/**
 * 单材料切条 LLM 调用总次数硬上限（Wave A1 / M-P1-06 防失控红线）：
 * 无论材料分段数或二分拆段次数多少，单次蒸馏切条调用总数绝不超过 `MAX_EXTRACT_CALLS_PER_MATERIAL`
 * 且受 `computeMaxExtractCallsForMaterial(initialSegments)` 约束。
 */
export const MAX_EXTRACT_CALLS_PER_MATERIAL = 64;

/** 计算单材料有效切条调用上限：允许单段完成至多 MAX_SPLIT_DEPTH 层二分，同时对多段材料严控 ≤ 64 次。 */
export function computeMaxExtractCallsForMaterial(initialSegments: number): number {
  const normalized =
    Number.isFinite(initialSegments) && initialSegments > 0 ? Math.floor(initialSegments) : 1;
  return Math.min(MAX_EXTRACT_CALLS_PER_MATERIAL, Math.max(15, normalized * 3));
}

/**
 * 切条分段字符预算（超限按块边界分段串行——design §2.1；单块超限保持整段不硬截，mirror
 * CR-1 极端流纪律）。**与输出预算自洽（CR-2b-3）**：密度上限 8 条/3000 字（切条判据参考
 * 密度）→ 18000 字段最多 48 条 × ~350 tokens/条 ≈ 17k tokens，与 CLAIM_EXTRACTION_MAX_
 * TOKENS=16384 预算匹配（30k 会让密集段合法产出 ~80 条 ≈ 28k tokens 必然触发 length
 * 硬截断挂起——密度上限与分段上限的换算在此钉死，改动任一侧须同步核另一侧）。
 */
export const CRAFT_DISTILL_SEGMENT_CHAR_LIMIT = 18_000;

/**
 * 高置信自动挂候选阈（R3 推测值——Neo4j SAME_AS ≥0.98；校准注记：驳回率 >2% 调高，design §6）。
 */
export const DEDUP_AUTO_SIMILARITY = 0.98;

/** 中置信人审并排阈（R3 推测值——0.85-0.98 档；同上校准注记）。 */
export const DEDUP_REVIEW_SIMILARITY = 0.85;

/** 去重 KNN 窗口（只需 top-1 最大相似度定档——16 = 平局余量，非分页面）。 */
const DEDUP_KNN_K = 16;

/**
 * 切条输出 token 预算（**独立核算**——E10.2a CR-2 配套纪律：切条是生成式大 JSON，不 mirror
 * 分章兜底 4096 那种小 JSON 预算）。换算依据（CR-2b-3 钉死）：每条 = 四件套 + quote + tags
 * 估 250-400 tokens（中文 ~1.5-2 字/token）；CRAFT_DISTILL_SEGMENT_CHAR_LIMIT=18000 字段
 * 按密度上限 8 条/3000 字最多 48 条 ≈ 17k tokens ≤ 16384 预算余量内（截断由
 * finishReason='length' 权威判定挂起，不静默截断主张——分段上限与预算的换算见彼常量注记）。
 */
export const CLAIM_EXTRACTION_MAX_TOKENS = 16384;

/** 归类输出预算（小 JSON：{category,termId,confidence} 或 proposedTerm 形态）。 */
export const CATEGORIZATION_MAX_TOKENS = 1024;

/** 冲突判定输出预算（小 JSON：{dispute,reason}——reason 一句话）。 */
export const DISPUTE_MAX_TOKENS = 1024;

/**
 * 相位内进度发射 tick 间隔（CR-2b-5——运行可见性硬要求）：长相位（3 分钟切条等）全靠相位
 * 切换发一次事件会让耗时全程冻结在 0s——相位内按本间隔重复发 running 事件（同相位
 * elapsedMs 递增），终态停发。
 */
export const CRAFT_DISTILL_PROGRESS_TICK_MS = 1000;

/** 台账 hash 哨兵（missing-derived 等无基面可 hash 的失败态——成功运行即被真 hash 覆盖）。 */
const UNKNOWN_HASH = `sha256:${'0'.repeat(64)}`;

// ── LLM 缝（installXxxCore setter 防环先例——materialIngest.ts 同型）──

/** 蒸馏 LLM 任务档（C3.2 六档成员：extraction「提取·汇编」= 切条/归类；review-judge = 冲突判定）。 */
export type CraftDistillGenerateSlot = 'extraction' | 'review-judge';

/**
 * 蒸馏单次文本生成 seam（never-throws 由调用方兜——失败 → 材料级失败挂起）。
 * `finishReason` 透传 provider 停因（E10.2a CR-2——截断判定权威信号）；`maxTokens` 由调用方
 * 按缝的输出量独立核算传入（缺省 = 装配侧常量 belt）。
 */
export type CraftDistillGenerateText = (input: {
  slot: CraftDistillGenerateSlot;
  system?: string;
  user: string;
  maxTokens?: number;
  /** Stable logical call within the captured author operation; retries keep this key. */
  requestKey?: string;
  attempt?: number;
  /**
   * MR-3 D5（interface-contract §4.3/§5）：消费面身份——project 车道蒸馏生成经
   * craftDistillLlmCore 的 native one-shot 路由按 (projectPath, subjectKey) 归档。
   * 这些字段仅定位材料；付费资格来自作者入口捕获的原生 operation 闭包。
   */
  projectPath?: string;
  subjectKey?: string;
}) => Promise<{
  text: string;
  finishReason?: GenerationFinishReason;
}>;

export interface CraftDistillLlmCore {
  createOperation?: (
    options: import('@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation').NativePipelineOperationOptions,
  ) => import('@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation').NativePipelineOperation;
  /** Bare production calls refuse; the author start injects one captured operation for all slots. */
  generateText: CraftDistillGenerateText;
}

let llmCore: CraftDistillLlmCore | null = null;

/** 生产装配点（main/index.ts whenReady；未装配时蒸馏一律 'llm-unavailable' 失败挂起）。 */
export function installCraftDistillLlmCore(next: CraftDistillLlmCore): void {
  llmCore = next;
}

/** 测试缝：探针已装配内核。 */
export function __getCraftDistillLlmCoreForTest(): CraftDistillLlmCore | null {
  return llmCore;
}

/** 测试缝：清装配内核（用例间隔离）。 */
export function __clearCraftDistillLlmCoreForTest(): void {
  llmCore = null;
}

// ── DI deps（mirror MaterialIngestDeps / CraftCardIndexDeps——测试零网络）──

export interface CraftDistillDeps {
  /** Already consumed and registered media analysis; never run text quote extraction over it. */
  mediaInput?: CraftMediaDistillInput;
  /** Observe real query qualification before consuming its hits; grants no source/native authority. */
  onClaimComparisonQualified?: () => void;
  /** One captured author operation per material, retained across all phases and repairs. */
  operationForMaterial?: (
    materialId: string,
  ) => import('@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation').NativePipelineOperation | undefined;
  /** Optional authorActionId to persist on the running ledger for crash-resilient zero-cost pi-durable replay. */
  actionIdForMaterial?: (materialId: string) => string | undefined;
  /** 生成注入（优先于 install 装配内核；测试注入 mock）。 */
  generateText?: CraftDistillGenerateText;
  /** 解析 embed 模型；null → 去重不可用（全部新建卡 + 台账诚实 note）。缺省 resolveEmbeddingModel。 */
  resolveModel?: () => ResolvedModel | null;
  /** 单文本 embed；缺省 generateEmbeddings 包装（30s 超时，mirror card repo defaultEmbed）。 */
  embed?: (model: ResolvedModel, text: string) => Promise<number[]>;
  /** 进度事件发射面（默认 sendCraftDistillProgress；测试收集断言）。 */
  notify?: (event: CraftDistillProgressEvent) => void;
  /** 相位内进度 tick 间隔（CR-2b-5；默认 CRAFT_DISTILL_PROGRESS_TICK_MS——测试注入缩短）。 */
  progressTickMs?: number;
  /** 可选取消信号，触发时自动停止心跳。 */
  signal?: AbortSignal;
  /** 时钟注入（createdAt/distilledAt 可测）。 */
  now?: () => Date;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sha256Content(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf-8').digest('hex')}`;
}

/** 空白归一（锚定子串匹配 + teaching 幂等键的 quote 归一单源——LLM 引文空白抖动不误杀）。 */
function stripWhitespace(text: string): string {
  return text.replace(/\s+/g, '');
}

/**
 * teaching 幂等键（W1 契约 JSDoc 钉死形态）：`tea-<sha12>` = sha256(materialId\0contentHash\0
 * quote 归一) 前 12 hex——同材料同内容同引文重跑同 id（appendCraftTeaching 幂等 no-op +
 * 批内 pre-landing 去重双保险，F-04）。
 */
export function teachingIdFor(
  materialId: string,
  materialContentHash: string,
  quote: string,
): string {
  return `tea-${createHash('sha256')
    .update(`${materialId}\0${materialContentHash}\0${stripWhitespace(quote)}`)
    .digest('hex')
    .slice(0, 12)}`;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

// ── 派生 .md 读取（materialIndexer readDerivedText 同式——BOM strip + CRLF→LF 归一）──

function projectMaterialsRoot(projectId: string): string | null {
  const record = getProjectById(projectId);
  const projectPath = record?.path;
  if (typeof projectPath !== 'string' || projectPath.length === 0) return null;
  return path.join(path.resolve(projectPath), 'materials');
}

/**
 * MR-3 D5：project 车道蒸馏生成的消费面身份（interface-contract §4.3）。projectPath 由
 * registry 行经 projectMaterialsRoot 上溯（`<project>/materials` → `<project>`）；global
 * 车道 / registry 行缺失 → undefined（W 类：材料定位无项目映射）。subjectKey
 * = materialId（同材料多 slot/多段各归各 conversation——载荷身份由 craftDistillLlmCore
 * invocationKey 的 slot + 内容哈希承载）。
 */
function craftDistillGenerateSubject(
  material: Material,
): { projectPath: string; subjectKey: string } | undefined {
  if (material.scope !== 'project' || material.projectId === null) return undefined;
  const root = projectMaterialsRoot(material.projectId);
  if (root === null) return undefined;
  return { projectPath: path.dirname(root), subjectKey: material.materialId };
}

function readDerivedTextForMaterial(material: Material): string | null {
  const derivedRel = derivedRelPathForMaterial(material);
  if (derivedRel === null) return null;
  const root =
    material.scope === 'global'
      ? getGlobalMaterialsRoot()
      : material.projectId !== null
        ? projectMaterialsRoot(material.projectId)
        : null;
  if (root === null) return null;
  try {
    const raw = readFileSync(path.join(root, derivedRel), 'utf-8');
    const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return stripped.replace(/\r\n?/g, '\n');
  } catch {
    return null;
  }
}

/** Called only by the validated author start, before its batch enters the background queue. */
export function prepareCraftDistillOperation(
  materialId: string,
  allowCreate = true,
  authorActionId?: string,
  mediaInput?: CraftMediaDistillInput,
): import('@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation').NativePipelineOperation {
  const material = getMaterialRow(materialId);
  if (material === null) throw new Error('pi operation: craft-material-missing');
  const projectRoot =
    material.scope === 'global'
      ? getGlobalMaterialsRoot()
      : material.projectId !== null
        ? projectMaterialsRoot(material.projectId)
        : null;
  if (projectRoot === null) throw new Error('pi operation: craft-workspace-missing');
  const projectPath = material.scope === 'global' ? projectRoot : path.dirname(projectRoot);
  const derived = mediaInput
    ? JSON.stringify(mediaInput.candidates)
    : readDerivedTextForMaterial(material);
  const derivedHash = derived === null ? null : sha256Content(derived);
  const createOperation = llmCore?.createOperation;
  if (createOperation === undefined)
    throw new Error('pi operation: craft-operation-core-unavailable');
  return createOperation({
    projectPath,
    source: 'craft-distill',
    invocationKey: `craft:${materialId}:${material.contentHash}:${derivedHash ?? 'missing'}${authorActionId === undefined ? '' : `:action:${authorActionId}`}`,
    allowCreate,
    sourceRevisions: {
      [`material:${materialId}`]: material.contentHash,
      [`derived:${materialId}`]: derivedHash ?? 'missing',
      ...(mediaInput
        ? Object.fromEntries(
            mediaInput.candidates.flatMap((candidate) => [
              [
                `media-source:${candidate.mediaEvidence.source.sourceId}`,
                JSON.stringify(candidate.mediaEvidence.source),
              ],
              [
                `media-analysis:${candidate.mediaEvidence.analysis.claimId}`,
                JSON.stringify(candidate.mediaEvidence.analysis),
              ],
            ]),
          )
        : {}),
    },
    validateSource: () => {
      const live = getMaterialRow(materialId);
      if (
        live === null ||
        live.contentHash !== material.contentHash ||
        live.scope !== material.scope ||
        live.projectId !== material.projectId
      ) {
        throw new Error('pi operation: craft-source-stale');
      }
      mediaInput?.assertCurrent();
      if (mediaInput && JSON.stringify(live) !== JSON.stringify(material))
        throw new Error('pi operation: craft-media-stale');
      const current = mediaInput
        ? JSON.stringify(mediaInput.candidates)
        : readDerivedTextForMaterial(live);
      if ((current === null ? null : sha256Content(current)) !== derivedHash)
        throw new Error('pi operation: craft-derived-stale');
    },
  });
}

// ── W3.1 切条缝：分段 + prompt + 约束式解析 + 锚定核验（纯代码）──

/** 切条分段（全局段落号区间——LLM paraRange 即全档坐标，F-16 零偏移换算）。 */
interface ExtractSegment {
  blockStart: number;
  blockEnd: number;
}

/** 段落→章归属（锚点 chapterIndex 用——零章/未命中恒 0，W1 anchor 契约）。 */
function buildBlockChapterMap(
  blocks: readonly MaterialParagraphBlock[],
  chapters: Material['chapters'],
): number[] {
  return blocks.map((b) => {
    for (const c of chapters) {
      if (b.start >= c.charStart && b.start < c.charEnd) return c.index;
    }
    return 0;
  });
}

/**
 * 切条分段（design §2.1）：有章材料按章 char span 相交切块（mirror mapParagraphRanges——章界
 * 落段边界，块范围与章 span 对齐）；零章材料全文一段；段内超过 {@link
 * CRAFT_DISTILL_SEGMENT_CHAR_LIMIT} 按块边界再切（单块超限保持整段不硬截——LLM 输入大但
 * 截断防御在输出侧 finishReason，mirror materialIngest CR-1 极端流纪律）。
 */
function buildExtractSegments(
  blocks: readonly MaterialParagraphBlock[],
  chapters: Material['chapters'],
): ExtractSegment[] {
  const ranges: Array<[number, number]> = [];
  if (chapters.length > 0) {
    for (const c of chapters) {
      let first = -1;
      let last = -1;
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].end > c.charStart && blocks[i].start < c.charEnd) {
          if (first === -1) first = i;
          last = i;
        }
      }
      if (first !== -1) ranges.push([first, last + 1]);
    }
  }
  if (ranges.length === 0) ranges.push([0, blocks.length]);
  const segments: ExtractSegment[] = [];
  for (const [rangeStart, rangeEnd] of ranges) {
    let start = rangeStart;
    let len = 0;
    for (let i = rangeStart; i < rangeEnd; i++) {
      const blockLen = blocks[i].end - blocks[i].start;
      if (len > 0 && len + blockLen > CRAFT_DISTILL_SEGMENT_CHAR_LIMIT) {
        segments.push({ blockStart: start, blockEnd: i });
        start = i;
        len = 0;
      }
      len += blockLen;
    }
    segments.push({ blockStart: start, blockEnd: rangeEnd });
  }
  return segments;
}

/** provenance 摘要注入块（标题+作者+简介——e10-2a 元数据接缝 F-11；字段缺省整块跳过）。 */
function buildProvenanceBlock(material: Material): string {
  const lines: string[] = [];
  if (material.name.trim()) lines.push(`标题：${material.name.trim()}`);
  if (material.provenance.author?.trim()) lines.push(`作者：${material.provenance.author.trim()}`);
  if (material.provenance.description?.trim())
    lines.push(`简介：${material.provenance.description.trim()}`);
  if (lines.length === 0) return '';
  return `【材料信息】\n${lines.join('\n')}\n\n`;
}

/**
 * 切条 user prompt（纯函数，导出供直测/断言）：正文片段段落以【P全局段号】标记——paraRange
 * 引用的即全档坐标（F-16），锚定映射零偏移换算。
 */
export function buildClaimExtractionUserPrompt(
  derived: string,
  blocks: readonly MaterialParagraphBlock[],
  segment: ExtractSegment,
  material: Material,
): string {
  const numbered: string[] = [];
  for (let i = segment.blockStart; i < segment.blockEnd; i++) {
    numbered.push(`【P${i}】${derived.slice(blocks[i].start, blocks[i].end)}`);
  }
  return [
    buildProvenanceBlock(material),
    '【正文片段（【P段落号】标记每段开始；段落号是全文档全局编号）】',
    numbered.join('\n\n'),
    `（本片段段落号范围 P${segment.blockStart}–P${segment.blockEnd - 1}；paraRange 采用半开区间 [start, end)，例如单段【P${segment.blockStart}】必须写 {"start":${segment.blockStart},"end":${segment.blockStart + 1}}，严禁写 start===end，且只能引用该范围内实际出现的段落号）`,
  ].join('\n');
}

/**
 * 切条 system prompt（R3 切条判据 + 用户通透学保义红线 + R10 自由打标指引）。导出供测试断言。
 */
export const CLAIM_EXTRACTION_SYSTEM_PROMPT = [
  '你是写作经验文档的蒸馏器。把经验文档（讲义/访谈/批评/字幕整理稿等）中的可复用写作手艺切条抽取出来，改写成 AI 可直接消费的手艺卡主张。',
  '切条判据：切条单位 = 一个完整主张（招式）= 主张 + 操作要点 + 适用场景 + 反例四件套；宁大勿碎——同一招式的细节合为一条，覆盖两个不同招式的内容切成两条；参考密度 3-8 条/3000 字（按内容密度自然切，非硬指标）。',
  '每条输出字段：',
  '- paraRange：{"start":段号,"end":段号}——该主张依据的段落半开区间 [start, end)（例如单段【P7】写 {"start":7,"end":8}，连跨【P7】至【P8】写 {"start":7,"end":9}，严禁 start===end），只能引用输入中实际出现的段落号；',
  '- quote：该区间内的原文引文（逐字摘录关键句即可，不得改写、不得拼接不同位置的文字）；',
  '- condensed：保义浓缩——在保留原文精神与总体经验的前提下，浓缩改写成结构清晰的主张表述。红线：不得引入原文没有的主张或信息，不得丢失原文的关键信息；',
  '- points：操作要点（原文有的才写，没有则空数组）；',
  '- scenarios：适用场景（同上）；',
  '- counterexamples：反例/常见误用（同上）；',
  '- tags：自由标签——按题材/场景/流派/强度/适用文体等你认为有用的维度自由打标，不受任何词表限制。',
  '仅基于提供的文本作答；不要使用任何工具（联网搜索、命令执行、浏览器等）——本环境不提供工具，调用工具会导致失败。',
  '输出：纯 JSON 数组（每元素含上述字段），不要输出任何解释或前后缀。',
].join('\n');

/**
 * 归类 system prompt（受控词表——R2 红线禁自由生成类目；大类 13 类静态注入 system，active
 * 词目清单随 user 动态注入）。导出供测试断言。
 */
export const CATEGORIZATION_SYSTEM_PROMPT = [
  '你是写作手艺卡的归类器。每条手艺卡主张必须归入受控两级词表：大类（13 类，见下）+ 词目（随输入给出的 active 清单）。',
  formatCraftCardCategories(),
  '规则：',
  '- 优先从 active 词目清单中选最贴合的词目：输出 {"category":"<大类slug>","termId":"<清单内词目id>","confidence":0到1的小数}；category 必须与所选词目的大类一致；清单外的 termId 会被整体拒收。',
  '- 清单内确实没有合适词目时才提新词目：输出 {"proposedTerm":{"category":"<13类内slug>","name":"<简短中文词目名>"},"confidence":0到1的小数}；大类永远只能取 13 类之一，禁止自造类目。',
  '- confidence 是你对该归类的置信度（0-1），只用于人审队列排序，不会被自动采纳。',
  '仅基于提供的文本作答；不要使用任何工具（联网搜索、命令执行、浏览器等）——本环境不提供工具，调用工具会导致失败。',
  '只输出 JSON，不要任何其他文字。',
].join('\n');

/** 冲突判定 system prompt（语义相反判定——R4 红线：分歧不裁决，出处与裁决正交）。导出供测试断言。 */
export const DISPUTE_SYSTEM_PROMPT = [
  '你是写作手艺卡的分歧判定器。同一招式下两条来自不同来源的主张，判断它们是否语义相反（教法冲突：「一说应该 X，另一说应该非 X」）。',
  '只判语义是否相反，不裁决谁对——分歧保留给人审确认。',
  '仅基于提供的文本作答；不要使用任何工具（联网搜索、命令执行、浏览器等）——本环境不提供工具，调用工具会导致失败。',
  '输出 {"dispute":true或false,"reason":"判定理由（一句话）"}，只输出 JSON，不要任何其他文字。',
].join('\n');

/**
 * 归类 user prompt（active 词目清单 + 待归类主张——纯函数，导出供直测）。CR-2b-19：与切条
 * 同注入材料 provenance 块（标题/作者/简介——AC9 prompt 装配断言两侧都盖；buildProvenanceBlock
 * 单源复用，字段缺省整块跳过）。
 */
export function buildCategorizationUserPrompt(
  item: CraftClaim,
  activeTerms: readonly CraftTerm[],
  corrective: boolean,
  material: Material,
): string {
  const lines = activeTerms.map((t) => `${t.termId} | ${t.category} | ${t.name}`);
  return [
    buildProvenanceBlock(material),
    '【active 词目清单（termId | 大类 | 词目名）】',
    ...lines,
    '',
    '【待归类主张】',
    `主张：${item.condensed}`,
    ...(item.points.length > 0 ? [`操作要点：${item.points.join('；')}`] : []),
    ...(item.scenarios.length > 0 ? [`适用场景：${item.scenarios.join('；')}`] : []),
    ...(corrective
      ? [
          '',
          '注意：上一次输出的 termId 不在词目清单内或与词目大类不一致。请改选清单内词目 id；若词表确实没有合适词目，输出新词目提案（proposedTerm 形态）。',
        ]
      : []),
  ].join('\n');
}

// ── LLM 输出解析（约束式——越界整体拒收不部分采纳，mirror parseChapterFallbackResponse）──

/** 宽松 JSON 抽取（首个 open 到末个 close 的切片——LLM 前后缀噪声容忍，mirror 候选行缝）。 */
function parseJsonLoose(raw: string, open: string, close: string): unknown {
  const s = raw.indexOf(open);
  const e = raw.lastIndexOf(close);
  if (s === -1 || e <= s) return null;
  try {
    return JSON.parse(raw.slice(s, e + 1));
  } catch {
    return null;
  }
}

/** 归类输出两态（craftCategorizationOutputSchema 的判别形态——known/proposal 手工判别后分别 safeParse）。 */
type CategorizationResult =
  | { kind: 'known'; category: CraftCardCategory; termId: string; confidence: number }
  | { kind: 'proposal'; category: CraftCardCategory; name: string; confidence: number }
  | { kind: 'bad' };

function parseCategorizationResponse(raw: string): CategorizationResult {
  const obj = parseJsonLoose(raw, '{', '}');
  if (obj === null || typeof obj !== 'object') return { kind: 'bad' };
  if ('proposedTerm' in obj) {
    const parsed = craftProposedTermCategorizationSchema.safeParse(obj);
    if (!parsed.success) return { kind: 'bad' };
    return {
      kind: 'proposal',
      category: parsed.data.proposedTerm.category,
      name: parsed.data.proposedTerm.name,
      confidence: parsed.data.confidence,
    };
  }
  const parsed = craftKnownTermCategorizationSchema.safeParse(obj);
  if (!parsed.success) return { kind: 'bad' };
  return {
    kind: 'known',
    category: parsed.data.category,
    termId: parsed.data.termId,
    confidence: parsed.data.confidence,
  };
}

/** 相位②归类稳定回执键（canonical 键序哈希——忽略对象属性插入顺序，确保跨崩溃恢复 100% 命中 pi-durable replayed）。 */
export function buildCategorizeRequestKey(
  item: CraftClaim & { tags: string[]; paraRange?: { start: number; end: number }; quote?: string },
): string {
  return `categorize:${sha256Content(
    JSON.stringify({
      condensed: item.condensed,
      points: item.points,
      scenarios: item.scenarios,
      counterexamples: item.counterexamples,
      ...(item.paraRange
        ? { paraRange: { start: item.paraRange.start, end: item.paraRange.end }, quote: item.quote }
        : {}),
      tags: item.tags,
    }),
  )}`;
}

/** 相位③冲突判定稳定回执键（基于新旧 condensed 确定性哈希，跨崩溃恢复零成本命中 replayed）。 */
export function buildDisputeRequestKey(existingCondensed: string, newCondensed: string): string {
  return `dispute:${sha256Content(JSON.stringify([existingCondensed, newCondensed]))}`;
}

/** 归类缝（design §2.2）：越界（termId 不在清单/大类不一致/输出坏）整体重试一次 → 仍坏按 per-claim 丢弃降级（CR-2b-2，不编造提案名）。 */
async function categorizeClaim(
  item: CraftClaim & { tags: string[] },
  activeTerms: readonly CraftTerm[],
  generate: CraftDistillGenerateText,
  material: Material,
  requestKey: string = buildCategorizeRequestKey(item),
): Promise<
  Extract<CategorizationResult, { kind: 'known' | 'proposal' }> | { kind: 'fail'; message: string }
> {
  const termIndex = new Map(activeTerms.map((t) => [t.termId, t] as const));
  for (let attempt = 0; attempt < 2; attempt++) {
    let text: string;
    let finishReason: GenerationFinishReason | undefined;
    try {
      const response = await generate({
        slot: 'extraction',
        system: CATEGORIZATION_SYSTEM_PROMPT,
        user: buildCategorizationUserPrompt(item, activeTerms, attempt > 0, material),
        maxTokens: CATEGORIZATION_MAX_TOKENS,
        requestKey,
        attempt: attempt + 1,
        ...(craftDistillGenerateSubject(material) ?? {}),
      });
      text = (response?.text ?? '').trim();
      finishReason = response?.finishReason;
    } catch (err) {
      if (attempt > 0) return { kind: 'fail', message: `归类调用失败：${errMsg(err)}` };
      continue;
    }
    if (finishReason === 'length') {
      if (attempt > 0)
        return { kind: 'fail', message: '归类输出因 token 上限截断（finishReason=length）' };
      continue;
    }
    if (!text) {
      if (attempt > 0) return { kind: 'fail', message: '归类返回空回复' };
      continue;
    }
    const parsed = parseCategorizationResponse(text);
    if (parsed.kind === 'bad') {
      if (attempt > 0)
        return { kind: 'fail', message: '归类输出两次不可解析（整体拒收——不硬给归类）' };
      continue;
    }
    if (parsed.kind === 'known') {
      const term = termIndex.get(parsed.termId);
      if (term === undefined || term.category !== parsed.category) {
        // 越界/大类不一致 → 重试一次（约束式纪律：集外引用不部分采纳）。
        if (attempt > 0) {
          return {
            kind: 'fail',
            message: `归类 termId 两次越界（${parsed.termId} 不在 active 清单内）`,
          };
        }
        continue;
      }
      return parsed;
    }
    return parsed; // proposal（category 已被 zod 限制在 13 类内——R2 红线 schema 层强制）
  }
  return { kind: 'fail', message: '归类输出不可用（重试耗尽）' };
}

/** 冲突判定缝（review-judge 档——never-throws：失败返 null 按「无分歧」落，warn 留痕）。 */
async function judgeDispute(
  existingCondensed: string,
  newCondensed: string,
  generate: CraftDistillGenerateText,
  generateSubject: { projectPath: string; subjectKey: string } | undefined,
  requestKey: string = buildDisputeRequestKey(existingCondensed, newCondensed),
): Promise<{ dispute: boolean; reason: string } | null> {
  try {
    const response = await generate({
      slot: 'review-judge',
      system: DISPUTE_SYSTEM_PROMPT,
      user: `【既有卡主张】\n${existingCondensed}\n\n【新主张】\n${newCondensed}`,
      maxTokens: DISPUTE_MAX_TOKENS,
      requestKey,
      ...(generateSubject ?? {}),
    });
    if (response.finishReason === 'length') return null;
    const parsed = craftDisputeVerdictOutputSchema.safeParse(
      parseJsonLoose((response.text ?? '').trim(), '{', '}'),
    );
    if (!parsed.success) return null;
    return { dispute: parsed.data.dispute, reason: parsed.data.reason };
  } catch (err) {
    getLogger().warn(
      { err: errMsg(err) },
      'craft distill: dispute judge failed - treating as no dispute',
    );
    return null;
  }
}

// ── 词目墓碑链跟随（CR-2b-9 单源 helper）──

/** 墓碑链跟随深度帽（病态长链/环不悬挂——词目归并的现实链长远 < 16）。 */
const TERM_TOMBSTONE_MAX_DEPTH = 16;

/**
 * 词目墓碑链跟随（CR-2b-9 单源 helper）：命中 status='merged' 墓碑词目时沿 mergedInto 链
 * 跟到最终活词目（active/pending）——A→B→C 归并链后提案命中墓碑 A，卡须挂 C 而非死词目。
 * 环防护 = seen 集 + 深度帽；链断（目标行缺失）或环时返回链上最后可达词目（保守——比编造
 * 或丢条好；活词目/未知 id 原样返回）。**两处消费单源**：本管线归类提案路径 + craftIpc
 * merge-review-resolve independent 路径（彼处接线归 W5 组——字段名/语义在此钉死）。
 */
export function resolveTermTombstone(termId: string): CraftTerm | null {
  let current = getCraftTerm(termId);
  const seen = new Set<string>();
  while (current !== null && current.status === 'merged' && current.mergedInto !== null) {
    if (seen.has(current.termId) || seen.size >= TERM_TOMBSTONE_MAX_DEPTH) break;
    seen.add(current.termId);
    current = getCraftTerm(current.mergedInto);
  }
  return current;
}

// ── 去重相似度算数（纯代码——F-09 同形状：新 condensed vs 既有卡 condensed）──

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * 余弦相似度（两向量取公共维前缀——批内比对与 KNN 同度量）。E10.3b W5 导出——P6 拆书落卡
 * 的**批内向量比对**复用（落卡单事务前新卡不在 vec 表，同 run 相似主张须内存比对防近重复卡；
 * 私有→导出，零行为变更——knnClaimSimilarities 的 db 内臂同族）。
 */
export { cosineSimilarity };

/**
 * #claim 向量 KNN（vec0 metadata 过滤 vector_kind='claim'——W2 测试钉死的形态；craft_id 前缀
 * belt 解码）。E10.3b W1 导出——P6 拆书落卡的去重三档分流复用（私有→导出，零行为变更；
 * DEDUP 阈值常量与 teachingIdFor 已导出无需动）。
 */
export function knnClaimSimilarities(
  _queryVector: number[],
): Array<{ cardId: string; similarity: number }> {
  throw new Error('craft-dedup/async-exact-recipe-source-required');
}
export type ClaimComparisonFence = (permittedMissing?: ReadonlySet<string>) => void;
export async function searchClaimSimilarities(
  condensed: string,
  qualified?: (fence: ClaimComparisonFence) => void,
): Promise<Array<{ cardId: string; similarity: number; expectedCondensed: string }>> {
  const assertProviderCurrent = captureVectorIntegrationWitness();
  if (!assertProviderCurrent) throw new Error('craft-dedup/current-provider-unavailable');
  const readOriginals = () =>
    getDb()
      .prepare('SELECT card_id,claim_json FROM closure_craft_card ORDER BY card_id')
      .all() as Array<{ card_id: string; claim_json: string }>;
  const cards = readOriginals(),
    baseline = JSON.stringify(cards);
  const assertOriginalsCurrent: ClaimComparisonFence = (permittedMissing) => {
    assertProviderCurrent();
    const live = readOriginals();
    const liveIds = new Set(live.map((row) => row.card_id));
    const expected = permittedMissing
      ? cards.filter((row) => !permittedMissing.has(row.card_id) || liveIds.has(row.card_id))
      : cards;
    if (JSON.stringify(live) !== (permittedMissing ? JSON.stringify(expected) : baseline))
      throw new Error('craft-dedup/current-claim-originals-changed');
  };
  const requireCompleteCoverage = async () => {
    // All statuses participate in dedup. A legitimate no-provider NULL claim is still an
    // original to compare, so an incomplete derived index cannot establish absence.
    assertOriginalsCurrent();
    for (const card of cards) {
      assertProviderCurrent();
      if (
        !(await hasCurrentVectorProjection('craft', `card:${card.card_id}`, VECTOR_POLICIES.claims))
      ) {
        throw new Error('craft-dedup/current-claim-payload-or-recipe-unavailable');
      }
      assertProviderCurrent();
    }
    assertOriginalsCurrent();
  };
  await requireCompleteCoverage();
  const identities = new Map(cards.map((row) => [`card:${row.card_id}`, row.card_id]));
  const hits = await searchWriterVectors(condensed, 'craft', [...identities.keys()], DEDUP_KNN_K, {
    claims: true,
  });
  // Recheck after the query/read await: a disappearing payload or a new pending original
  // must not turn an otherwise usable provider into a successful no-match.
  await requireCompleteCoverage();
  qualified?.(assertOriginalsCurrent);
  const condensedById = new Map(
    cards.map((row) => [
      row.card_id,
      (JSON.parse(row.claim_json) as { condensed: string }).condensed,
    ]),
  );
  return hits.flatMap((hit) => {
    const cardId = identities.get(hit.entryId);
    return cardId === undefined
      ? []
      : [
          {
            cardId,
            similarity: clamp01(1 - hit.distance),
            expectedCondensed: condensedById.get(cardId)!,
          },
        ];
  });
}
// ── 台账门控与编排 ──

/** 在途蒸馏守卫（进程内权威——ledger 'running' 行是崩溃残留的 stale 态，重启后由新运行覆盖自愈）。 */
const inflightDistills = new Set<string>();
const activeDistillOperations = new Map<
  string,
  import('@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation').NativePipelineOperation
>();

export async function cancelCraftDistillNativeOperation(
  materialId: string,
  globalCapture?: CapturedGlobalMaterialAuthorization,
): Promise<void> {
  const active = activeDistillOperations.get(materialId);
  if (active !== undefined) await active.cancel('material-delete');
  else if (getMaterialRow(materialId)?.scope === 'global')
    await assertGlobalMaterialColdCancellation(globalCapture);
  else if (llmCore?.createOperation !== undefined)
    await prepareCraftDistillOperation(materialId, false).cancel('material-delete');
}

/**
 * 蒸馏资格门（**单源**，CR-2b-15——双 hash 门逻辑曾两处手抄）分三件：
 * - {@link loadDistillableMaterial}：登记行 + 就绪态（gate 链与 distillMaterial 共用核心）。
 * - {@link decideCraftDistillHashGate}：双 hash 幂等判定纯函数（零 IO——derived 文本归调用方读取）。
 * - {@link evaluateCraftDistillGateSync}（便宜档，零文件 IO）/ {@link evaluateCraftDistillGate}
 *   （全量档，含 readFileSync+SHA256 执行体）两个包装：**invoke 同步循环只用便宜档**——N 份
 *   材料的派生读取/哈希不在 craft:distill-run handler 里跑（阻塞主进程）；全量档归 batch
 *   worker 异步路径（runCraftDistillBatch per-item）与 distillMaterial 内部判定。
 */

/** 资格检查核心：登记行存在 + 就绪态（ready/low-confidence 可蒸——章界挂起与蒸馏正交，F-09）。 */
function loadDistillableMaterial(
  materialId: string,
):
  | { ok: true; material: Material }
  | { ok: false; reason: 'not-found' | 'not-ready'; message: string } {
  const material = getMaterialRow(materialId);
  if (material === null)
    return { ok: false, reason: 'not-found', message: '登记行不存在（或坏行）' };
  if (material.status !== 'ready' && material.status !== 'low-confidence') {
    return {
      ok: false,
      reason: 'not-ready',
      message: `材料未就绪（status=${material.status}——pending/failed 不可蒸馏）`,
    };
  }
  return { ok: true, material };
}

/**
 * 双 hash 门控判定（单源纯函数，零 IO——F-07 语义）：
 * - `proceed`：全量重蒸（无台账 / 原件 hash 变 / 前次 failed / 派生不可读〔distillMaterial
 *   后续报 missing-derived〕）。
 * - `skip-unchanged`：done + 双 hash 匹配 → 材料级幂等 skip（AC7）。
 * - `derived-changed`：done + 原件未变 + 派生 .md 变 → 讲法 stale 复核不重蒸（不烧 LLM）。
 */
export type CraftDistillHashGateDecision =
  { action: 'proceed' } | { action: 'skip-unchanged' } | { action: 'derived-changed' };

export function decideCraftDistillHashGate(
  priorLedger: CraftDistillLedger | null,
  materialContentHash: string,
  derived: string | null,
): CraftDistillHashGateDecision {
  if (
    priorLedger === null ||
    priorLedger.status !== 'done' ||
    priorLedger.contentHash !== materialContentHash
  ) {
    return { action: 'proceed' };
  }
  if (derived === null) return { action: 'proceed' };
  return sha256Content(derived) === priorLedger.derivedHash
    ? { action: 'skip-unchanged' }
    : { action: 'derived-changed' };
}

type CraftDistillGateResult =
  { ok: true } | { ok: false; reason: CraftDistillSkipReason; message?: string };

/**
 * 蒸馏资格门·便宜档（**零文件 IO**——craft:distill-run invoke 同步循环专用，CR-2b-15）：
 * 在途槽 / 登记行 / 就绪态三项同步检查。双 hash 幂等判定（readFileSync+SHA256 执行体）**不
 * 在此跑**——已蒸馏未变更材料可能被本门放行入队，批内全量门/distillMaterial 判 hash-unchanged
 * 后跳过（逐材料结果回报；台账徽章读 distill-status 真相源，事件可丢）。
 */
export function evaluateCraftDistillGateSync(materialId: string): CraftDistillGateResult {
  if (inflightDistills.has(materialId))
    return { ok: false, reason: 'already-running', message: '该材料正在蒸馏中' };
  const eligibility = loadDistillableMaterial(materialId);
  return eligibility.ok
    ? { ok: true }
    : { ok: false, reason: eligibility.reason, message: eligibility.message };
}

/**
 * 蒸馏资格门·全量档（含 readFileSync+SHA256——**batch worker 异步路径专用**，勿在 invoke
 * 同步循环调）：便宜档三项 + 双 hash 幂等判定（done 且双 hash 匹配 → `hash-unchanged`；
 * 派生变不在此拦——批内走讲法 stale 复核路径，对 UI 语义是「已处理」非跳过）。
 */
export function evaluateCraftDistillGate(materialId: string): CraftDistillGateResult {
  const cheap = evaluateCraftDistillGateSync(materialId);
  if (!cheap.ok) return cheap;
  const material = getMaterialRow(materialId);
  if (material === null)
    return { ok: false, reason: 'not-found', message: '登记行不存在（或坏行）' };
  const decision = decideCraftDistillHashGate(
    getCraftDistillLedger(materialId),
    material.contentHash,
    readDerivedTextForMaterial(material),
  );
  return decision.action === 'skip-unchanged'
    ? { ok: false, reason: 'hash-unchanged', message: '已蒸馏且原件与派生均未变更' }
    : { ok: true };
}

/** 认领在途槽（handler 通过门后同步占位——单线程同步段内 check+add 无竞态窗口；批量收尾释放）。 */
export function claimCraftDistillSlot(materialId: string): void {
  inflightDistills.add(materialId);
}

/** 探测指定材料是否正处于当前进程内存活跃蒸馏队列中（孤儿对账用）。 */
export function isCraftDistillInflight(materialId: string): boolean {
  return inflightDistills.has(materialId) || activeDistillOperations.has(materialId);
}

/** 测试缝：清在途槽（用例间隔离——spy runBatch 不释放占位的场景）。 */
export function __clearCraftDistillInflightForTest(): void {
  inflightDistills.clear();
}

/** 材料级失败档（distillMaterial never-throws 的失败回报面——'hash-unchanged' 是幂等 skip 非失败）。 */
type DistillFailReason =
  'not-found' | 'not-ready' | 'missing-derived' | 'llm-unavailable' | 'failed';

export type DistillMaterialResult =
  | { ok: true; outcome: 'done'; ledger: CraftDistillLedger }
  | { ok: true; outcome: 'derived-stale-marked' }
  | { ok: false; reason: DistillFailReason | CraftDistillSkipReason; message?: string };

/** 锚定通过的切条产物（claim 四件套 + 锚点 + 幂等键）。 */
interface AnchoredClaim {
  item: CraftClaim & { tags: string[]; paraRange?: { start: number; end: number }; quote?: string };
  source:
    | { kind: 'text'; quote: string; anchor: CraftTeachingAnchor }
    | { kind: 'media'; observation: string; mediaEvidence: MediaEvidence };
  teachingId: string;
}

/** 归类解析后的条目（termId 已解析——提案已物化为 pending 词目行载荷）。 */
interface ClaimEntry {
  anchored: AnchoredClaim;
  category: CraftCardCategory;
  termId: string;
  confidence: number;
}

/** 落卡动作（单事务内依次执行——F-04）。 */
type LandAction =
  | { kind: 'new-card'; card: CraftCard; vector: number[] | null; modelId: string | null }
  | {
      kind: 'append';
      targetCardId: string;
      expectedCondensed: string;
      teaching: CraftTeaching;
      dispute: boolean;
    }
  | { kind: 'review'; review: CraftMergeReview; expectedCondensed: string };

const EMPTY_STATS: CraftDistillStats = {
  claims: 0,
  anchored: 0,
  droppedNoAnchor: 0,
  droppedMalformed: 0,
  droppedNoCategory: 0,
  mergedAuto: 0,
  mergeReviews: 0,
  newCards: 0,
  disputes: 0,
};

/**
 * 卡招式名（title）蒸馏期派生：condensed 首句截 30 字——人审可改（schema 仅 min(1) 不锁形态）。
 * **单源导出**（CR-2b-18）：craftIpc merge-review-resolve independent 建卡同款消费（彼处曾有
 * 手抄副本「两处同步维护」——已删换本 import）。
 */
export function deriveCardTitle(condensed: string): string {
  const firstSentence = condensed.split(/[。！？!?\n]/)[0] ?? condensed;
  const base = firstSentence.length > 30 ? `${firstSentence.slice(0, 30)}…` : firstSentence;
  return base || condensed.slice(0, 30) || '未命名招式';
}

/**
 * 蒸馏一份材料（never-throws——一切失败态落台账 failed + 终态进度事件，批量继续；进度相位
 * extracting→categorizing→dedup→landing + 终态，design §0 运行可见性）。
 *
 * 台账双 hash 门控（F-07）：done + 双 hash 匹配 → skip（幂等）；done + 原件 hash 同 + 派生变
 * → **讲法 stale 复核不重蒸**（不烧 LLM）；其余（无台账/原件变/前次 failed）→ 全量重蒸（旧
 * 讲法在落卡事务内标 stale）。
 */
export async function distillMaterial(
  materialId: string,
  deps: CraftDistillDeps = {},
): Promise<DistillMaterialResult> {
  const notify = deps.notify ?? sendCraftDistillProgress;
  const now = deps.now ?? (() => new Date());
  const startedAt = Date.now();
  let currentPhase: CraftDistillPhase | null = null;
  const emit = (
    status: CraftDistillProgressEvent['status'],
    phase: CraftDistillPhase | null,
    error?: string,
  ): void => {
    // 终态（done/failed）清相位——ticker 不再重发（belt：finally clearInterval 双保险）。
    currentPhase = status === 'running' ? phase : null;
    notify({
      materialId,
      status,
      phase,
      elapsedMs: Date.now() - startedAt,
      ...(error !== undefined ? { error } : {}),
    });
  };
  // CR-2b-5 相位内周期发射：无相位不发电；AbortSignal + unref() 托管心跳
  const ticker = createManagedHeartbeat(
    deps.progressTickMs ?? CRAFT_DISTILL_PROGRESS_TICK_MS,
    () => {
      if (currentPhase !== null) emit('running', currentPhase);
    },
    deps.signal,
  );
  try {
    return await runDistillMaterial(materialId, deps, now, emit);
  } catch (err) {
    // belt never-throws：out-of-contract 抛错也落 failed 台账（重跑干净起板——落卡单事务未触达）。
    getLogger().warn(
      { err: errMsg(err), materialId },
      'craft distill: material threw - landing failed ledger',
    );
    const material = getMaterialRow(materialId);
    try {
      upsertCraftDistillLedger({
        materialId,
        contentHash: material?.contentHash ?? UNKNOWN_HASH,
        derivedHash: UNKNOWN_HASH,
        status: 'failed',
        stats: EMPTY_STATS,
        phase: null,
        error: `蒸馏异常中断：${errMsg(err)}`,
        distilledAt: null,
      });
    } catch {
      // 双重失败（连台账都写不进）——只剩日志。
    }
    emit('failed', null, `蒸馏异常中断：${errMsg(err)}`);
    return { ok: false, reason: 'failed', message: errMsg(err) };
  } finally {
    ticker.stop();
  }
}

/** Real media consumer entry: the existing classify/dedup/review/landing path, without fake extraction. */
export async function distillMediaCraftCandidates(
  materialId: string,
  input: CraftMediaDistillInput,
  deps: Omit<CraftDistillDeps, 'mediaInput'> = {},
): Promise<DistillMaterialResult> {
  const gate = evaluateCraftDistillGateSync(materialId);
  if (!gate.ok) return { ok: false, reason: gate.reason, message: gate.message ?? gate.reason };
  claimCraftDistillSlot(materialId);
  try {
    const operation = deps.operationForMaterial?.(materialId);
    if (operation) activeDistillOperations.set(materialId, operation);
    return await distillMaterial(materialId, { ...deps, mediaInput: input });
  } finally {
    activeDistillOperations.delete(materialId);
    inflightDistills.delete(materialId);
  }
}

export interface ClassifiedCraftMediaCandidate extends CraftMediaCandidate {
  category: CraftCardCategory;
  termId: string;
  confidence: number;
}
export interface CraftMediaReviewInput {
  candidates: readonly ClassifiedCraftMediaCandidate[];
  sourceGuard?: CraftMediaSourceGuard;
  /** The research owner retains the settled image-delivery witness and exact analysis/source revisions. */
  assertCurrent(): void;
}
export type StageMediaCraftResult =
  | { ok: true; createdCardIds: string[]; skippedTeachingIds: string[] }
  | { ok: false; reason: CraftDistillSkipReason | 'invalid-input' | 'failed'; message: string };

/** Stage already analysed/classified evidence for human review. No model call, vector work or author intake. */
export function stageMediaCraftCandidatesForReview(
  materialId: string,
  input: CraftMediaReviewInput,
): StageMediaCraftResult {
  const gate = evaluateCraftDistillGateSync(materialId);
  if (!gate.ok) return { ok: false, reason: gate.reason, message: gate.message ?? gate.reason };
  claimCraftDistillSlot(materialId);
  try {
    if (!input.candidates.length || input.candidates.length > MAX_CLAIMS_PER_MATERIAL) {
      return { ok: false, reason: 'invalid-input', message: 'craft-media/invalid-candidate-count' };
    }
    const material = getMaterialRow(materialId)!; // The synchronous gate above qualified this registered row.
    const laneRoot =
      material.scope === 'global'
        ? getGlobalMaterialsRoot()
        : material.projectId !== null
          ? projectMaterialsRoot(material.projectId)
          : null;
    if (!laneRoot) throw new Error('craft-media/workspace-missing');
    const root = material.scope === 'project' ? path.dirname(laneRoot) : laneRoot;
    const baseline = JSON.stringify(material),
      candidatesBaseline = JSON.stringify(input.candidates);
    const assertCurrent = () => {
      input.assertCurrent();
      if (
        JSON.stringify(getMaterialRow(materialId)) !== baseline ||
        JSON.stringify(input.candidates) !== candidatesBaseline
      ) {
        throw new Error('craft-media/source-or-analysis-changed');
      }
      for (const candidate of input.candidates)
        assertCraftMediaEvidenceCurrent(candidate.mediaEvidence, material, root, input.sourceGuard);
    };
    assertCurrent();
    const cards: CraftCard[] = [];
    const timestamp = new Date().toISOString();
    for (const candidate of input.candidates) {
      const parsed = craftMediaMergeClaimSchema.safeParse({
        claim: candidate.claim,
        tags: candidate.tags,
        observation: candidate.observation,
        mediaEvidence: candidate.mediaEvidence,
        category: candidate.category,
        termId: candidate.termId,
        confidence: candidate.confidence,
        materialId,
        materialContentHash: material.contentHash,
        author: material.provenance.author,
        evidenceKind: 'media',
        originKind: 'media_analysis',
        ...(material.provenance.tier === 'unspecified'
          ? {}
          : { originTier: material.provenance.tier }),
      });
      if (!parsed.success)
        return { ok: false, reason: 'invalid-input', message: parsed.error.message };
      const originalTerm = getCraftTerm(parsed.data.termId),
        term = resolveTermTombstone(parsed.data.termId);
      if (
        !originalTerm ||
        originalTerm.category !== parsed.data.category ||
        !term ||
        term.status === 'merged'
      ) {
        return {
          ok: false,
          reason: 'invalid-input',
          message: 'craft-media/classification-term-unavailable',
        };
      }
      cards.push({
        cardId: `card-${randomBytes(6).toString('hex')}`,
        category: term.category,
        termId: term.termId,
        title: deriveCardTitle(parsed.data.claim.condensed),
        claim: parsed.data.claim,
        tags: parsed.data.tags,
        teachings: [mediaTeachingFromNewClaim(parsed.data, null)],
        dispute: false,
        status: 'pending_review',
        rejectReason: null,
        confidence: parsed.data.confidence,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    }
    const materialScope = detectConservativeRatingScope({
      explicitScope: material.ratingScope,
      name: material.name,
      filePath: material.provenance.sourcePath,
      title: material.provenance.description ?? undefined,
    });
    return getDb().transaction((): StageMediaCraftResult => {
      assertCurrent();
      const seen = new Set(listCraftTeachingIdsByMaterial(materialId));
      const createdCardIds: string[] = [],
        skippedTeachingIds: string[] = [];
      for (const card of cards) {
        const teaching = card.teachings[0]!;
        if (seen.has(teaching.teachingId)) {
          skippedTeachingIds.push(teaching.teachingId);
          continue;
        }
        const cardScope = detectConservativeRatingScope({
          explicitScope: materialScope,
          title: card.title,
          tags: card.tags,
          text: `${card.claim.condensed}\n${teaching.evidenceKind === 'media' ? teaching.observation : teaching.quote}`,
        });
        insertCraftCardRowSync(card, { vector: null, modelId: null, assertCurrent }, cardScope);
        seen.add(teaching.teachingId);
        createdCardIds.push(card.cardId);
      }
      assertCurrent();
      return { ok: true, createdCardIds, skippedTeachingIds };
    })();
  } catch (error) {
    getLogger().warn({ materialId, err: errMsg(error) }, 'craft media candidate staging refused');
    return { ok: false, reason: 'failed', message: errMsg(error) };
  } finally {
    inflightDistills.delete(materialId);
  }
}

async function runDistillMaterial(
  materialId: string,
  deps: CraftDistillDeps,
  now: () => Date,
  emit: (
    status: CraftDistillProgressEvent['status'],
    phase: CraftDistillPhase | null,
    error?: string,
  ) => void,
): Promise<DistillMaterialResult> {
  // 资格 + 双 hash 判定全走单源 helper（CR-2b-15——与 gate 链零手抄漂移）。
  const eligibility = loadDistillableMaterial(materialId);
  if (!eligibility.ok)
    return { ok: false, reason: eligibility.reason, message: eligibility.message };
  const material = eligibility.material;
  const priorLedger = getCraftDistillLedger(materialId);
  const mediaInput = deps.mediaInput;
  if (
    mediaInput &&
    (!mediaInput.candidates.length || mediaInput.candidates.length > MAX_CLAIMS_PER_MATERIAL)
  ) {
    throw new Error('craft-media/invalid-candidate-count');
  }
  const derived = mediaInput
    ? JSON.stringify(mediaInput.candidates)
    : readDerivedTextForMaterial(material);
  const assertMediaCurrent = () => {
    if (!mediaInput) return;
    mediaInput.assertCurrent();
    const laneRoot =
      material.scope === 'global'
        ? getGlobalMaterialsRoot()
        : material.projectId !== null
          ? projectMaterialsRoot(material.projectId)
          : null;
    if (!laneRoot) throw new Error('craft-media/workspace-missing');
    for (const candidate of mediaInput.candidates)
      assertCraftMediaEvidenceCurrent(
        candidate.mediaEvidence,
        material,
        material.scope === 'project' ? path.dirname(laneRoot) : laneRoot,
        mediaInput.sourceGuard,
      );
  };
  assertMediaCurrent();
  const hashGate = decideCraftDistillHashGate(priorLedger, material.contentHash, derived);
  const hashDecision =
    mediaInput && hashGate.action === 'derived-changed' ? { action: 'proceed' as const } : hashGate;

  // 双 hash 门控分支①：done + 原件未变 + 派生未变 → 幂等 skip。
  if (hashDecision.action === 'skip-unchanged') {
    return { ok: false, reason: 'hash-unchanged', message: '已蒸馏且原件与派生均未变更' };
  }

  // 台账草稿（失败态也要有行可落——missing-derived 用 UNKNOWN 哨兵）。
  const draft: CraftDistillLedger = {
    materialId,
    contentHash: material.contentHash,
    derivedHash: derived !== null ? sha256Content(derived) : UNKNOWN_HASH,
    status: 'running',
    stats: { ...EMPTY_STATS },
    phase: null,
    error: null,
    distilledAt: null,
  };
  const stats = draft.stats;
  const fail = (
    reason: DistillFailReason,
    message: string,
  ): { ok: false; reason: DistillFailReason; message: string } => {
    upsertCraftDistillLedger({ ...draft, status: 'failed', phase: null, error: message });
    emit('failed', null, message);
    return { ok: false, reason, message };
  };

  // 双 hash 门控分支②：done + 原件未变 + 派生已变 → 讲法 stale 复核（F-07：不自动重蒸烧 LLM）。
  // （'derived-changed' 判定隐含 priorLedger/derived 非 null——单源 helper 内的语义，此处显式
  //  条件仅为 TS 局部收窄，行为等价。）
  if (hashDecision.action === 'derived-changed' && priorLedger !== null && derived !== null) {
    markCraftTeachingsStaleByMaterial(materialId);
    const note =
      '派生 .md 已变更（校对编辑）：旧讲法已标 stale 待人审复核，未重新蒸馏（锚定基面已变，引文快照仍可回看）。';
    upsertCraftDistillLedger({
      ...draft,
      derivedHash: sha256Content(derived),
      status: 'done',
      phase: null,
      error: note,
      distilledAt: priorLedger.distilledAt,
    });
    // 不发进度事件（未蒸馏——台账徽章读 distill-status；事件面留给真蒸馏运行）。
    return { ok: true, outcome: 'derived-stale-marked' };
  }

  const generate =
    deps.generateText ??
    deps.operationForMaterial?.(materialId)?.generateText ??
    llmCore?.generateText;
  if (generate === undefined) {
    return fail(
      'llm-unavailable',
      '蒸馏 LLM 内核未装配（craftDistillLlmCore 未接线）——已挂起，装配后重试。',
    );
  }
  if (derived === null) {
    return fail('missing-derived', '派生 .md 读取失败（缺失或车道不可解析）——请先重摄取材料。');
  }
  const blocks = splitParagraphBlocks(derived);
  if (!mediaInput && blocks.length === 0) {
    return fail('failed', '材料无有效段落（派生 .md 全空白）——不可蒸馏。');
  }
  const blockChapter = buildBlockChapterMap(blocks, material.chapters);
  /** 前次蒸馏存在（原件变/前次 failed）→ 落卡事务内先标旧讲法 stale（重蒸语义）。 */
  const reDistill = priorLedger !== null;

  // ── 相位①：切条（extracting）──
  draft.phase = 'extracting';
  upsertCraftDistillLedger(draft);
  const trackedActionId = deps.actionIdForMaterial?.(materialId);
  if (trackedActionId !== undefined) {
    setCraftDistillActiveActionId(materialId, trackedActionId);
  }
  emit('running', 'extracting');

  const anchoredList: AnchoredClaim[] = [];
  const seenTeachingIds = new Set<string>();
  if (mediaInput) {
    for (const candidate of mediaInput.candidates) {
      craftClaimSchema.parse(candidate.claim);
      const teachingId = mediaTeachingIdFor(materialId, candidate.mediaEvidence);
      craftTeachingSchema.parse({
        teachingId,
        materialId,
        materialContentHash: material.contentHash,
        author: material.provenance.author,
        rank: 'normal',
        note: null,
        stale: false,
        evidenceKind: 'media',
        originKind: 'media_analysis',
        observation: candidate.observation,
        mediaEvidence: candidate.mediaEvidence,
      });
      stats.claims++;
      if (seenTeachingIds.has(teachingId)) continue;
      seenTeachingIds.add(teachingId);
      anchoredList.push({
        item: { ...candidate.claim, tags: candidate.tags },
        teachingId,
        source: {
          kind: 'media',
          observation: candidate.observation,
          mediaEvidence: candidate.mediaEvidence,
        },
      });
      stats.anchored++;
    }
  }
  const initialSegments = mediaInput ? [] : buildExtractSegments(blocks, material.chapters);
  const segmentQueue: Array<ExtractSegment & { splitDepth: number }> = initialSegments.map(
    (seg) => ({
      ...seg,
      splitDepth: 0,
    }),
  );
  const maxExtractCalls = computeMaxExtractCallsForMaterial(initialSegments.length);
  let extractCalls = 0;
  while (segmentQueue.length > 0) {
    if (extractCalls >= maxExtractCalls) {
      return fail(
        'failed',
        `切条 LLM 调用次数已达单材料上限（${extractCalls}/${maxExtractCalls}，全局帽 ${MAX_EXTRACT_CALLS_PER_MATERIAL}）——为防止二分拆段失控计费已挂起，不落半程产物。`,
      );
    }
    const segment = segmentQueue.shift()!;
    const user = buildClaimExtractionUserPrompt(derived, blocks, segment, material);
    let text: string;
    let finishReason: GenerationFinishReason | undefined;
    try {
      extractCalls += 1;
      const response = await generate({
        slot: 'extraction',
        system: CLAIM_EXTRACTION_SYSTEM_PROMPT,
        user,
        maxTokens: CLAIM_EXTRACTION_MAX_TOKENS,
        requestKey: `extract:${segment.blockStart}:${segment.blockEnd}`,
        ...(craftDistillGenerateSubject(material) ?? {}),
      });
      text = (response?.text ?? '').trim();
      finishReason = response?.finishReason;
    } catch (err) {
      return fail('failed', `切条调用失败：${errMsg(err)}`);
    }
    // CR-2 权威停因：'length' = 输出被 token 上限掐断。若该分段含多个段落块（blockEnd - blockStart > 1）
    // 且拆分深度未超 MAX_SPLIT_DEPTH，自适应按段落边界二分拆小重跑，避免整份材料挂死；
    // 单块超限或超最大深度立即材料级挂起（保义与防失控双红线）。
    if (finishReason === 'length') {
      if (segment.blockEnd - segment.blockStart > 1) {
        if (segment.splitDepth >= MAX_SPLIT_DEPTH) {
          return fail(
            'failed',
            `切条输出因 token 上限截断（finishReason=length），且已达最大二分拆分深度（MAX_SPLIT_DEPTH=${MAX_SPLIT_DEPTH}）——已挂起，不落半程产物。`,
          );
        }
        const mid = Math.floor((segment.blockStart + segment.blockEnd) / 2);
        const nextDepth = segment.splitDepth + 1;
        getLogger().warn(
          {
            materialId,
            blockStart: segment.blockStart,
            blockEnd: segment.blockEnd,
            mid,
            splitDepth: nextDepth,
          },
          'craft distill: extract segment hit finishReason=length — binary splitting and retrying',
        );
        segmentQueue.unshift(
          { blockStart: segment.blockStart, blockEnd: mid, splitDepth: nextDepth },
          { blockStart: mid, blockEnd: segment.blockEnd, splitDepth: nextDepth },
        );
        continue;
      }
      return fail(
        'failed',
        '切条输出因 token 上限截断（finishReason=length）——已挂起，不落半程产物。',
      );
    }
    if (!text) return fail('failed', '切条返回空回复——已挂起。');
    const arr = parseJsonLoose(text, '[', ']');
    if (!Array.isArray(arr))
      return fail('failed', '切条输出不可解析为 JSON 数组——整体拒收（不硬给切条）。');
    for (const raw of arr) {
      const parsed = craftClaimExtractionItemSchema.safeParse(raw);
      if (!parsed.success) {
        // 条目级容错（mirror 候选行纪律但条目级）：坏形状丢该条 + droppedMalformed 计数
        // （CR-2b-12 口径拆分——坏形状 ≠ 无锚，锚定通过率不失真；幻觉闸门族——无有效主张即无锚）。
        stats.droppedMalformed += 1;
        continue;
      }
      stats.claims += 1;
      const rawItem = parsed.data;
      const cleanQuote = rawItem.quote.replace(/^【P\d+】\s*/, '').trim() || rawItem.quote;
      const item = cleanQuote === rawItem.quote ? rawItem : { ...rawItem, quote: cleanQuote };
      const s = item.paraRange.start;
      const e = item.paraRange.end;
      // 约束式核验：paraRange 须落在该片段注入的全局段落范围内（集外 = 幻觉位置，丢该条）。
      // 兼容模型常见闭区间输出（如单段【P7】输出 {start:7,end:7} 或连跨 P7..P8 输出 {start:7,end:8}），
      // 前提仍是引文逐字/空白归一存在于真实原文连续段落内（无锚即丢纪律不变）。
      if (s < segment.blockStart || s > e || e > segment.blockEnd || s >= segment.blockEnd) {
        stats.droppedNoAnchor += 1;
        continue;
      }
      let resolvedStart = -1;
      let resolvedEnd = -1;
      const candidateRanges: Array<[number, number]> = [];
      if (s < e) {
        candidateRanges.push([s, e]);
      }
      if (e < segment.blockEnd) {
        candidateRanges.push([s, e + 1]);
      }
      for (const [cs, ce] of candidateRanges) {
        const candSpan = derived.slice(blocks[cs]!.start, blocks[ce - 1]!.end);
        if (isQuoteInSpan(item.quote, candSpan)) {
          resolvedStart = cs;
          resolvedEnd = ce;
          break;
        }
      }
      if (resolvedStart < 0) {
        // 片段内唯一最短连续段落校准（修复模型将段号按 1-based 偏移 ±1 的情形，仍严格要求本片段内唯一原文命中）
        for (let len = 1; len <= Math.min(4, segment.blockEnd - segment.blockStart); len++) {
          const matches: Array<[number, number]> = [];
          for (let ps = segment.blockStart; ps + len <= segment.blockEnd; ps++) {
            const pe = ps + len;
            if (isQuoteInSpan(item.quote, derived.slice(blocks[ps]!.start, blocks[pe - 1]!.end))) {
              matches.push([ps, pe]);
            }
          }
          if (matches.length === 1) {
            [resolvedStart, resolvedEnd] = matches[0]!;
            break;
          }
          if (matches.length > 1) break;
        }
      }
      if (resolvedStart < 0) {
        stats.droppedNoAnchor += 1;
        continue;
      }
      const spanStart = blocks[resolvedStart]!.start;
      const spanEnd = blocks[resolvedEnd - 1]!.end;
      stats.anchored += 1;
      const teachingId = teachingIdFor(materialId, material.contentHash, item.quote);
      // 批内幂等键去重（F-04 belt——同引文两条只落一次）。
      if (seenTeachingIds.has(teachingId)) continue;
      seenTeachingIds.add(teachingId);
      anchoredList.push({
        item: { ...item, paraRange: { start: resolvedStart, end: resolvedEnd } },
        source: {
          kind: 'text',
          quote: item.quote,
          anchor: {
            chapterIndex: blockChapter[resolvedStart]!,
            charStart: spanStart,
            charEnd: spanEnd,
            paraStart: resolvedStart,
            paraEnd: resolvedEnd,
          },
        },
        teachingId,
      });
    }
  }
  if (stats.claims > MAX_CLAIMS_PER_MATERIAL) {
    return fail(
      'failed',
      `切条主张数 ${stats.claims} 超过上限 ${MAX_CLAIMS_PER_MATERIAL}——为避免静默截断已挂起（材料可能异常，请人工检查）。`,
    );
  }

  // ── 相位②：归类（categorizing）──
  draft.phase = 'categorizing';
  upsertCraftDistillLedger(draft);
  emit('running', 'categorizing');

  const activeTerms = listCraftTerms({ status: 'active' });
  const pendingTermsToInsert: CraftTerm[] = [];
  const reusedProposedTermIds = new Set<string>();
  const resolvedProposals = new Map<string, CraftTerm>();
  const claimEntries: ClaimEntry[] = [];
  const droppedNoCategorySummaries: string[] = [];
  for (const anchored of anchoredList) {
    const categorization = await categorizeClaim(
      anchored.item,
      activeTerms,
      generate,
      material,
      buildCategorizeRequestKey(anchored.item),
    );
    if (categorization.kind === 'fail') {
      // CR-2b-2 per-claim 降级：单条病理性归类（两次越界/不可解析）只丢该条——不炸整材料
      // （原样材料级 failed 会永久卡死 + 重试重烧全部 LLM），mirror 无锚即丢哲学：不编造
      // 词目名，drop + 计数 + 台账 note 列明丢条目摘要；其余主张照常落卡。
      stats.droppedNoCategory += 1;
      droppedNoCategorySummaries.push(anchored.item.condensed.slice(0, 20));
      getLogger().warn(
        { materialId, claim: anchored.item.condensed.slice(0, 40), reason: categorization.message },
        'craft distill: claim categorization failed - dropping claim (material continues)',
      );
      continue;
    }
    let category: CraftCardCategory;
    let termId: string;
    if (categorization.kind === 'known') {
      category = categorization.category;
      termId = categorization.termId;
    } else {
      // 提案 → pending 词目行（find-first 复用：同 (category,name) 既有行不重插；merged 墓碑
      // 链跟随到最终活词目——CR-2b-9 单源 helper，A→B→C 链后命中墓碑 A 挂 C 不挂死词目）。
      const key = `${categorization.category}\0${categorization.name}`;
      let term =
        resolvedProposals.get(key) ??
        findCraftTermByName(categorization.category, categorization.name);
      if (term === null) {
        term = {
          termId: proposedCraftTermId(categorization.category, categorization.name),
          category: categorization.category,
          name: categorization.name,
          status: 'pending',
          mergedInto: null,
          note: '蒸馏管线归类提案（词表外命中，待人审核准/归并）',
        };
        resolvedProposals.set(key, term);
        pendingTermsToInsert.push(term);
      } else {
        term = resolveTermTombstone(term.termId) ?? term;
        if (term.status === 'pending') reusedProposedTermIds.add(term.termId);
      }
      category = term.category;
      termId = term.termId;
    }
    claimEntries.push({ anchored, category, termId, confidence: categorization.confidence });
  }

  // ── 相位③：去重（dedup）──
  draft.phase = 'dedup';
  upsertCraftDistillLedger(draft);
  emit('running', 'dedup');

  const db = getDb();
  const assertProvider = captureVectorIntegrationWitness();
  const descriptor = vectorIntegrationDescriptor();
  const dedupOffReason: string | null = assertProvider
    ? null
    : '去重不可用（显式向量 provider/当前配方尚未由原 owner 绑定）——新卡保持 pending embedding';
  const currentNativeOperation = () =>
    deps.operationForMaterial?.(materialId) ?? activeDistillOperations.get(materialId);
  const nativeOperation = currentNativeOperation();
  if (!nativeOperation) return fail('failed', 'craft-distill/native-author-operation-unavailable');
  const assertDistillOwnerCurrent = () => {
    if (currentNativeOperation() !== nativeOperation)
      throw new Error('craft-distill/native-operation-owner-changed');
    nativeOperation.assertCurrent();
    assertMediaCurrent();
    if (
      JSON.stringify(getMaterialRow(materialId)) !== JSON.stringify(material) ||
      (mediaInput
        ? JSON.stringify(mediaInput.candidates)
        : readDerivedTextForMaterial(material)) !== derived
    )
      throw new Error('craft-distill/source-changed');
    if (assertProvider) assertProvider();
    else if (vectorIntegrationAvailable())
      throw new Error('craft-distill/provider-selection-changed');
  };
  assertDistillOwnerCurrent();
  const source = await captureVectorSource(
    material.projectId,
    [{ domain: 'material', sourceId: materialId }],
    undefined,
    { includeProjectDocument: false },
  );
  const assertDistillSourceCurrent = () => {
    assertDistillOwnerCurrent();
    if (!source.current()) throw new Error('craft-distill/source-changed');
  };
  assertDistillSourceCurrent();
  const landActions: LandAction[] = [];
  const comparisonFences: ClaimComparisonFence[] = [];
  const missingFallbackTargets = new Set<string>();
  /**
   * 批内新建卡向量（同材料相似主张互去重——落卡前卡不在 vec 表，内存比对补盲）+
   * 批内已排程卡登记（CR-2b-8：批内卡未落库时 getCraftCardRow 回查 null ≠ 被删——落卡事务
   * 内 new-card action 先执行，同事务 append/review 行指向它可达）。
   */
  const batchVectors: Array<{ cardId: string; vector: number[] }> = [];
  const scheduledBatchCards = new Map<string, CraftCard>();
  // E10.4 W3：来源三级透传（additive，absent = unspecified/旧行零迁移——mirror originKind 形态）。
  // 来源材料 provenance.tier ∈ {original, community, criticism} 随讲法与 merge-review newClaim
  // 落库（人审页三色 tier 徽章消费）；unspecified 材料键不出现（二态纪律——非 undefined 哨兵）。
  const originTier =
    material.provenance.tier === 'unspecified' ? undefined : material.provenance.tier;
  for (const entry of claimEntries) {
    const { item, source: claimSource, teachingId } = entry.anchored;
    const condensed = item.condensed;
    let vector: number[] | null = null;
    if (dedupOffReason === null) {
      try {
        assertDistillSourceCurrent();
        const arr = await embedVectorDocument(condensed, {
          projectId: material.projectId ?? 'global',
          generation: material.contentHash,
        });
        assertDistillSourceCurrent();
        if (!arr || arr.length !== descriptor?.dimension)
          throw new Error('craft-distill/document-vector-unavailable');
        vector = arr;
      } catch (err) {
        assertDistillSourceCurrent();
        throw err;
      }
    }
    let best: { cardId: string; similarity: number; expectedCondensed: string } | null = null;
    if (vector !== null) {
      for (const b of batchVectors) {
        const sim = cosineSimilarity(vector, b.vector);
        if (best === null || sim > best.similarity)
          best = {
            cardId: b.cardId,
            similarity: sim,
            expectedCondensed: scheduledBatchCards.get(b.cardId)!.claim.condensed,
          };
      }
      assertDistillSourceCurrent();
      try {
        const hits = await searchClaimSimilarities(condensed, (fence) => {
          comparisonFences.push(fence);
          deps.onClaimComparisonQualified?.();
        });
        assertDistillSourceCurrent();
        for (const hit of hits) {
          if (best === null || hit.similarity > best.similarity) best = hit;
        }
      } catch (err) {
        // Failed/unknown lookup cannot establish absence, even when document staging works.
        assertDistillSourceCurrent();
        throw err;
      }
    }
    // CR-2b-8：命中卡回查一次——db 行在（常态）或批内已排程卡（同事务先落，append 可达）；
    // 两者皆无 = 命中卡 mid-run 被删（vec/卡行漂移的罕见竞态）→ 降「新建卡」档，不建指向
    // 已删卡的 review 行（死行 resolve not-found / UI 右栏空转）。
    const existingRow: CraftCardRow | null = best === null ? null : getCraftCardRow(best.cardId);
    let existingCondensed: string | null = null;
    if (best !== null) {
      if (existingRow !== null) {
        existingCondensed = existingRow.card.claim.condensed;
        if (existingCondensed !== best.expectedCondensed)
          throw new Error('craft-distill/dedup-target-changed');
      } else {
        const batchCard = scheduledBatchCards.get(best.cardId);
        if (batchCard !== undefined) {
          existingCondensed = batchCard.claim.condensed;
        } else {
          getLogger().warn(
            { materialId, cardId: best.cardId },
            'craft distill: KNN hit card missing (deleted mid-run) - downgrading to new card',
          );
          missingFallbackTargets.add(best.cardId);
          best = null;
        }
      }
    }
    const teachingBase = {
      teachingId,
      materialId,
      materialContentHash: material.contentHash,
      author: material.provenance.author,
      ...(claimSource.kind === 'text'
        ? { quote: claimSource.quote, anchor: claimSource.anchor }
        : {
            evidenceKind: 'media' as const,
            originKind: 'media_analysis' as const,
            observation: claimSource.observation,
            mediaEvidence: claimSource.mediaEvidence,
          }),
      rank: 'normal' as const,
      stale: false,
      // E10.4 W3：来源三级随讲法落库（新建卡 / auto 档 append 同源——teachingBase 单点）。
      ...(originTier !== undefined ? { originTier } : {}),
    };
    if (best !== null && existingCondensed !== null && best.similarity >= DEDUP_AUTO_SIMILARITY) {
      // 冲突判定（review-judge 档）：语义相反 → dispute 标记 + 讲法 note（R4——分歧不裁决）。
      // CR-2b-13：判定失败（LLM 不可用/输出坏）note 诚实标注「分歧判定不可用」——不写暗示
      // 已检查的「自动挂候选」（judgeDispute never-throws 返 null 的三态在此分家）。
      const verdict = await judgeDispute(
        existingCondensed,
        condensed,
        generate,
        craftDistillGenerateSubject(material),
        buildDisputeRequestKey(existingCondensed, condensed),
      );
      assertDistillSourceCurrent();
      const dispute = verdict?.dispute === true;
      if (dispute) stats.disputes += 1;
      const teaching: CraftTeaching = {
        ...teachingBase,
        note: dispute
          ? `疑似分歧（LLM 判定）：${verdict!.reason}`
          : verdict !== null
            ? `相似度 ${best.similarity.toFixed(3)} 自动挂候选（LLM 判定无分歧）`
            : `相似度 ${best.similarity.toFixed(3)} 自动挂候选——分歧判定不可用（LLM 失败），人审请留意语义冲突`,
      };
      landActions.push({
        kind: 'append',
        targetCardId: best.cardId,
        expectedCondensed: best.expectedCondensed,
        teaching,
        dispute,
      });
      stats.mergedAuto += 1;
      continue;
    }
    if (best !== null && existingCondensed !== null && best.similarity >= DEDUP_REVIEW_SIMILARITY) {
      const verdict = await judgeDispute(
        existingCondensed,
        condensed,
        generate,
        craftDistillGenerateSubject(material),
        buildDisputeRequestKey(existingCondensed, condensed),
      );
      if (verdict?.dispute === true) stats.disputes += 1;
      const review: CraftMergeReview = {
        reviewId: `mrev-${randomBytes(6).toString('hex')}`,
        newClaim: {
          claim: {
            condensed: item.condensed,
            points: item.points,
            scenarios: item.scenarios,
            counterexamples: item.counterexamples,
          },
          ...(claimSource.kind === 'text'
            ? { quote: claimSource.quote, anchor: claimSource.anchor }
            : {
                evidenceKind: 'media' as const,
                originKind: 'media_analysis' as const,
                observation: claimSource.observation,
                mediaEvidence: claimSource.mediaEvidence,
              }),
          materialId,
          materialContentHash: material.contentHash,
          author: material.provenance.author,
          category: entry.category,
          termId: entry.termId,
          tags: item.tags,
          confidence: entry.confidence,
          // E10.4 W3：来源三级随 newClaim 落库（裁决成卡时经 craftIpc teachingFromNewClaim
          // 透传进 teaching——mirror originKind AC4 语义完整性先例）。
          ...(originTier !== undefined ? { originTier } : {}),
        },
        existingCardId: best.cardId,
        similarity: clamp01(best.similarity),
        // CR-2b-D1（拍板 a 案）：verdict 随 review 行持久化——并排人审可见 LLM 预判提示。
        // 可选键二态：在场 = 判定成功（dispute 真假均可能）；缺省 = 判定不可用（LLM 失败）。
        ...(verdict !== null
          ? { disputeHint: { dispute: verdict.dispute, reason: verdict.reason } }
          : {}),
        resolution: null,
        createdAt: now().toISOString(),
      };
      landActions.push({ kind: 'review', review, expectedCondensed: best.expectedCondensed });
      stats.mergeReviews += 1;
      continue;
    }
    // 新建卡（<0.85 或无相似命中或去重不可用）——pending_review 起板，无 entry 检索行（F-06）。
    const nowIso = now().toISOString();
    const card: CraftCard = {
      cardId: `card-${randomBytes(6).toString('hex')}`,
      category: entry.category,
      termId: entry.termId,
      title: deriveCardTitle(condensed),
      claim: {
        condensed: item.condensed,
        points: item.points,
        scenarios: item.scenarios,
        counterexamples: item.counterexamples,
      },
      tags: item.tags,
      teachings: [{ ...teachingBase, note: null }],
      dispute: false,
      status: 'pending_review',
      rejectReason: null,
      confidence: entry.confidence,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    landActions.push({
      kind: 'new-card',
      card,
      vector,
      modelId: vector !== null ? (descriptor?.model ?? null) : null,
    });
    scheduledBatchCards.set(card.cardId, card);
    if (vector !== null) batchVectors.push({ cardId: card.cardId, vector });
    stats.newCards += 1;
  }

  // ── 相位④：落卡（landing——每材料单事务，F-04）──
  draft.phase = 'landing';
  upsertCraftDistillLedger(draft);
  emit('running', 'landing');

  const preparedClaims = new Map<string, Awaited<ReturnType<typeof prepareCraftCardClaim>>>();
  try {
    for (const action of landActions) {
      if (action.kind !== 'new-card') continue;
      assertDistillSourceCurrent();
      preparedClaims.set(
        action.card.cardId,
        await prepareCraftCardClaim(action.card, undefined, { requireCurrentProvider: true }),
      );
      assertDistillSourceCurrent();
    }
    const landedAt = now().toISOString();
    // 台账 note 合成（ledger.error 双职——失败/挂起原因 + 诚实 note 落此，W1 契约注记）：
    // 归类丢条摘要（CR-2b-2，上限 5 条防长材料刷屏）+ 去重不可用降级 note。
    const ledgerNotes: string[] = [];
    if (droppedNoCategorySummaries.length > 0) {
      const shown = droppedNoCategorySummaries.slice(0, 5).join(' / ');
      const ellipsis = droppedNoCategorySummaries.length > 5 ? ' 等' : '';
      ledgerNotes.push(
        `${droppedNoCategorySummaries.length} 条主张归类失败已丢弃（${shown}${ellipsis}）——词表校准后可重蒸找回`,
      );
    }
    if (dedupOffReason !== null) ledgerNotes.push(dedupOffReason);
    const materialRatingScope = detectConservativeRatingScope({
      explicitScope: material.ratingScope,
      name: material.name,
      filePath: material.provenance.sourcePath,
      title: material.provenance.description ?? undefined,
      text: derived,
    });
    db.transaction(() => {
      assertDistillSourceCurrent();
      for (const id of missingFallbackTargets) {
        if (getCraftCardRow(id) !== null)
          throw new Error('craft-distill/missing-fallback-target-reappeared');
      }
      for (const fence of comparisonFences) fence(missingFallbackTargets);
      for (const term of pendingTermsToInsert) insertCraftTerm(term, materialRatingScope);
      for (const reusedId of reusedProposedTermIds)
        upgradeCraftTermRatingScope(reusedId, materialRatingScope);
      if (reDistill) markCraftTeachingsStaleByMaterial(materialId); // 原件变更重蒸：旧讲法 stale 与新落卡同事务
      for (const action of landActions) {
        if (action.kind === 'new-card') {
          const prepared = preparedClaims.get(action.card.cardId);
          if (!prepared) throw new Error('craft-distill/final-preparation-missing');
          const cardScope = detectConservativeRatingScope({
            explicitScope: materialRatingScope,
            title: action.card.title,
            tags: action.card.tags,
            text: action.card.claim.condensed,
          });
          insertCraftCardRowSync(action.card, prepared, cardScope);
        } else if (action.kind === 'append') {
          if (
            getCraftCardRow(action.targetCardId)?.card.claim.condensed !== action.expectedCondensed
          )
            throw new Error('craft-distill/dedup-target-changed');
          const appendScope = detectConservativeRatingScope({
            explicitScope: materialRatingScope,
            text:
              action.teaching.evidenceKind === 'media'
                ? action.teaching.observation
                : action.teaching.quote,
          });
          const res = appendCraftTeaching(action.targetCardId, action.teaching, appendScope); // teachingId 幂等键命中 → no-op
          if (!res.ok)
            throw new Error(`讲法挂载失败（${action.targetCardId}: ${res.error}）——整体回滚`);
          if (action.dispute) {
            db.prepare('UPDATE closure_craft_card SET dispute=1, updated_at=? WHERE card_id=?').run(
              now().toISOString(),
              action.targetCardId,
            );
          }
        } else {
          if (
            getCraftCardRow(action.review.existingCardId)?.card.claim.condensed !==
            action.expectedCondensed
          )
            throw new Error('craft-distill/dedup-target-changed');
          insertCraftMergeReview(action.review);
        }
      }
      upsertCraftDistillLedger({
        ...draft,
        status: 'done',
        phase: null,
        error: ledgerNotes.length > 0 ? ledgerNotes.join('；') : null,
        distilledAt: landedAt,
      });
    })();

    const finalLedger = getCraftDistillLedger(materialId);
    emit('done', null);
    return finalLedger === null
      ? {
          ok: true,
          outcome: 'done',
          ledger: { ...draft, status: 'done', phase: null, distilledAt: landedAt },
        }
      : { ok: true, outcome: 'done', ledger: finalLedger };
  } finally {
    for (const prepared of preparedClaims.values()) prepared.dispose?.();
  }
}

/** 引文子串判定（空白归一——stripWhitespace 后包含即命中；空引文（全空白）不命中）。 */
function isQuoteInSpan(quote: string, spanText: string): boolean {
  const q = stripWhitespace(quote);
  return q.length > 0 && stripWhitespace(spanText).includes(q);
}

/**
 * 批量蒸馏（craft:distill-run 后台队列 + 测试直入口）：逐材料串行（API 并发纪律——切条/归类/
 * 去重三缝单材料内本就串行）；never-throws per-item（单材料失败落台账继续，mirror backfill
 * CR-018）。在途守卫：已认领（handler 门后占位）直接执行；未认领先过门（拒绝项跳过）。返回
 * 逐材料结果（按处理序）。
 */
export async function runCraftDistillBatch(
  materialIds: readonly string[],
  deps: CraftDistillDeps = {},
): Promise<DistillMaterialResult[]> {
  const results: DistillMaterialResult[] = [];
  for (const materialId of materialIds) {
    if (!inflightDistills.has(materialId)) {
      const gate = evaluateCraftDistillGate(materialId);
      if (!gate.ok) continue;
      inflightDistills.add(materialId);
    }
    try {
      const operation = deps.operationForMaterial?.(materialId);
      if (operation !== undefined) activeDistillOperations.set(materialId, operation);
      results.push(await distillMaterial(materialId, deps));
    } catch (err) {
      // belt（distillMaterial 自身 never-throws——此层防御测试注入 deps 抛错的场景）。
      getLogger().warn(
        { err: errMsg(err), materialId },
        'craft distill batch: item threw - continuing',
      );
      results.push({ ok: false, reason: 'failed', message: errMsg(err) });
    } finally {
      activeDistillOperations.delete(materialId);
      inflightDistills.delete(materialId);
    }
  }
  return results;
}
registerPiDurableHostPorts({
  mediaCraftAnalysis: {
    stageMediaCraftCandidatesForReview: stageMediaCraftCandidatesForReview as never,
  },
});
