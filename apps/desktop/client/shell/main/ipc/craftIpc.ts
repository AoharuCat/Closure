/**
 * E10.2b（task 09-05）W3+W5：手艺卡/蒸馏管线 IPC——十二 invoke 通道。
 * - `craft:distill-run` / `craft:distill-status`：接入主进程权威项目归属与 `EffectiveRatingTrack` 校验。
 * - `craft:card-*` / `craft:merge-review-*` / `craft:term-*`：手艺卡人审与词表管理面。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  SKILL_PROMPT_DESC_LIMIT,
  scanSkillOrProfileContent,
  truncateSkillPromptDescription,
} from '@closure/desktop-agent';
import {
  CRAFT_LEARNED_SKILL_CHANNELS,
  WORKSPACE_DIRECTORY_NAME,
  foldPathForDenyOrKey,
  isLegacyScatteredReadTool,
} from '@closure/shared-contracts';
import { canManageAuthorDualTrackProject } from './dualTrackShellHelpers';
import { createDomainActionRegistrar, executeDomainAction } from '../security/domainAction';
import { captureCurrentMainFrame, createMainProcessInternalEvent } from '../security/guardedIpc';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  isMaterialAdultRestricted,
  isMaterialAuthorizedForContext,
  resolveAuthoritativeMaterialReadContext,
  type AuthoritativeMaterialReadContext,
} from './materialIpc';
import type {
  CraftCard,
  CraftCardDeleteResult,
  CraftCardListInput,
  CraftCardPatchResult,
  CraftCardReviewResult,
  CraftCardSort,
  CraftCardStatus,
  CraftCardSummary,
  CraftCardCategory,
  CraftCrystallizeLearnedSkillResult,
  CraftDistillLedger,
  CraftDistillRunResult,
  CraftDistillSkipReason,
  CraftMergeReview,
  CraftMergeReviewAction,
  CraftMergeReviewResolveResult,
  CraftTerm,
  CraftTermApproveResult,
  CraftTermMergeResult,
  CraftTermStatus,
  CraftTeaching,
  CraftTeachingRank,
  InterruptedWorkItem,
  RecoverInterruptedWorkFailure,
} from '@closure/shared-contracts';
import {
  CRAFT_CARD_CATEGORY_VALUES,
  CRAFT_CARD_STATUSES,
  CRAFT_TEACHING_RANKS,
  CRAFT_TERM_STATUSES,
  detectConservativeRatingScope,
} from '@closure/shared-contracts';
import {
  claimCraftDistillSlot,
  deriveCardTitle,
  evaluateCraftDistillGateSync,
  isCraftDistillInflight,
  resolveTermTombstone,
  runCraftDistillBatch,
  prepareCraftDistillOperation,
  teachingIdFor,
} from './toolHandlers/craftDistillPipeline';
import {
  deleteCraftCardRow,
  getCraftCard,
  getCraftCardRow,
  listCraftCards,
  readCraftCardsWithMediaFreshness,
  unverifiedCraftMediaView,
  type CraftMediaReadContext,
  patchCraftCard,
  reviewCraftCard,
  runCraftMergeResolveTransaction,
  updateCraftTeachingRank,
  type CraftCardMutationResult,
  type CraftCardPatch,
  type CraftCardRow,
  type CraftMergeResolveCardAction,
} from '../db/closureCraftCardRepository';
import {
  approveCraftTerm,
  getCraftTerm,
  getCraftTermRatingScope,
  listCraftTerms,
  mergeCraftTerm,
} from '../db/closureCraftTermRepository';
import {
  getCraftMergeReview,
  listCraftMergeReviews,
} from '@closure/storage-engine/db/closureCraftMergeReviewRepository';
import {
  dismissInterruptedCraftDistill,
  getCraftDistillActiveActionId,
  getCraftDistillLedger,
  listCraftDistillLedgers,
  listInterruptedCraftDistillRows,
  reconcileOrphanRunningDistills,
} from '@closure/storage-engine/db/closureCraftDistillRepository';
import { getMaterialRow } from '../db/materialIndexer';
import {
  getProject,
  getProjectById,
  listProjects,
} from '@closure/storage-engine/db/projectRepository';
import { getLogger } from '@closure/shell-core/logger';
import { mediaTeachingFromNewClaim } from './toolHandlers/craftMediaEvidence';
import { registerHindsightMemoryIpc } from './hindsightMemoryIpc';

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 入参宽容归一（mirror materialIpc coerceXxx——renderer 传错形态是预期输入非攻击面）。 */
function coerceMaterialIdsInput(raw: unknown): string[] | null {
  if (raw === null || typeof raw !== 'object') return null;
  const { materialIds } = raw as { materialIds?: unknown };
  if (!Array.isArray(materialIds)) return null;
  const ids = materialIds.filter(
    (id): id is string => typeof id === 'string' && id.trim().length > 0,
  );
  return ids.length > 0 ? ids : null;
}

// ── id 形态预校验（全机器生成——坏形态 = renderer bug，与 not-found〔用户态〕显式区分）──

const CARD_ID_RE = /^card-[0-9a-f]{12}$/;
const TERM_ID_RE = /^term-[0-9a-f]{8}$/;
const REVIEW_ID_RE = /^mrev-[0-9a-f]{12}$/;
const TEACHING_ID_RE = /^tea-[0-9a-f]{12}$/;
const MATERIAL_ID_RE = /^mat-[0-9a-f]{12}$/;

function coerceIdField(raw: unknown, field: string): { id?: string; error?: string } {
  if (raw === null || typeof raw !== 'object') return { error: `需要 ${field}` };
  const value = (raw as Record<string, unknown>)[field];
  if (value === undefined) return { error: `需要 ${field}` };
  if (typeof value !== 'string' || value.trim().length === 0)
    return { error: `${field} 须为非空字符串` };
  return { id: value.trim() };
}

function coerceOptionalId(
  raw: unknown,
  field: string,
  re: RegExp,
): { id?: string; error?: string } {
  if (raw === null || typeof raw !== 'object') return {};
  const value = (raw as Record<string, unknown>)[field];
  if (value === undefined || value === null) return {};
  if (typeof value !== 'string') return { error: `${field} 须为字符串` };
  const trimmed = value.trim();
  if (trimmed.length === 0) return { error: `${field} 须为非空字符串` };
  if (!re.test(trimmed)) return { error: `${field} 形态非法（${trimmed.slice(0, 32)}）` };
  return { id: trimmed };
}

// ── W5 读面入参归一（值严格：形态宽容〔缺省=不过滤〕，在场值必须合法——显式坏参优于静默滤丢）──

const CARD_SORTS: readonly CraftCardSort[] = ['confidence-asc', 'updated-desc', 'created-desc'];

function coerceCardListInput(raw: unknown): CraftCardListInput {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object') throw new Error('craft:card-list 入参须为对象');
  const source = raw as Record<string, unknown>;
  const input: CraftCardListInput = {};
  if (source.status !== undefined) {
    if (!(CRAFT_CARD_STATUSES as readonly string[]).includes(source.status as string)) {
      throw new Error(
        `craft:card-list status 须为 ${CRAFT_CARD_STATUSES.join('|')}（收到：${String(source.status)}）`,
      );
    }
    input.status = source.status as CraftCardStatus;
  }
  if (source.category !== undefined) {
    if (!(CRAFT_CARD_CATEGORY_VALUES as readonly string[]).includes(source.category as string)) {
      throw new Error(
        `craft:card-list category 须为 13 大类 slug 之一（收到：${String(source.category)}）`,
      );
    }
    input.category = source.category as CraftCardCategory;
  }
  const termId = coerceOptionalId(source, 'termId', TERM_ID_RE);
  if (termId.error !== undefined) throw new Error(`craft:card-list ${termId.error}`);
  if (termId.id !== undefined) input.termId = termId.id;
  if (source.tags !== undefined) {
    if (!Array.isArray(source.tags) || source.tags.some((t) => typeof t !== 'string')) {
      throw new Error('craft:card-list tags 须为字符串数组');
    }
    // CR-2b-26 值归一（mirror searchCraft 防御归一——命中渲染展示 `#tag` 形态，UI chips 点击
    // 过滤把展示形态原样传回是自然输入）：剥前导 # + trim + 去空 + 去重；归一后全空 = 无该
    // 过滤项（不 throw——renderer 值抖动是预期输入非攻击面，mirror coerceMaterialIdsInput）。
    const tags = Array.from(
      new Set(
        (source.tags as string[])
          .map((t) => t.trim().replace(/^#/, ''))
          .filter((t) => t.length > 0),
      ),
    );
    if (tags.length > 0) input.tags = tags;
  }
  const materialId = coerceOptionalId(source, 'materialId', MATERIAL_ID_RE);
  if (materialId.error !== undefined) throw new Error(`craft:card-list ${materialId.error}`);
  if (materialId.id !== undefined) input.materialId = materialId.id;
  if (source.sort !== undefined) {
    if (!(CARD_SORTS as readonly string[]).includes(source.sort as string)) {
      throw new Error(
        `craft:card-list sort 须为 ${CARD_SORTS.join('|')}（收到：${String(source.sort)}）`,
      );
    }
    input.sort = source.sort as CraftCardSort;
  }
  return input;
}

function coerceTermListInput(raw: unknown): {
  status?: CraftTermStatus;
  category?: CraftCardCategory;
} {
  if (raw === null || raw === undefined || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const input: { status?: CraftTermStatus; category?: CraftCardCategory } = {};
  if (source.status !== undefined) {
    if (!(CRAFT_TERM_STATUSES as readonly string[]).includes(source.status as string)) {
      throw new Error(
        `craft:term-list status 须为 ${CRAFT_TERM_STATUSES.join('|')}（收到：${String(source.status)}）`,
      );
    }
    input.status = source.status as CraftTermStatus;
  }
  if (source.category !== undefined) {
    if (!(CRAFT_CARD_CATEGORY_VALUES as readonly string[]).includes(source.category as string)) {
      throw new Error(
        `craft:term-list category 须为 13 大类 slug 之一（收到：${String(source.category)}）`,
      );
    }
    input.category = source.category as CraftCardCategory;
  }
  return input;
}

// ── W5 写面入参归一（校验通过才落 repository——错误码与契约对齐）──

/** 卡 patch 字段校验 + 归一（trim 校验不静默改值——值原样透传，schema 层守形）。 */
function coerceCardPatch(raw: unknown): { patch?: CraftCardPatch; error?: string } {
  if (raw === null || typeof raw !== 'object') return { error: '需要 patch 对象' };
  const rawPatch = (raw as { patch?: unknown }).patch;
  if (rawPatch === null || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    return { error: '需要 patch 对象' };
  }
  const source = rawPatch as Record<string, unknown>;
  const patch: CraftCardPatch = {};
  if ('title' in source) {
    if (typeof source.title !== 'string' || source.title.trim().length === 0) {
      return { error: 'title 须为非空字符串' };
    }
    patch.title = source.title;
  }
  if ('termId' in source) {
    if (typeof source.termId !== 'string' || !TERM_ID_RE.test(source.termId)) {
      return { error: 'termId 形态非法（须 term-<8hex>）' };
    }
    patch.termId = source.termId;
  }
  if ('tags' in source) {
    if (
      !Array.isArray(source.tags) ||
      source.tags.some((t) => typeof t !== 'string' || t.trim().length === 0)
    ) {
      return { error: 'tags 须为非空字符串数组' };
    }
    patch.tags = source.tags as string[];
  }
  if ('dispute' in source) {
    if (typeof source.dispute !== 'boolean') return { error: 'dispute 须为 boolean' };
    patch.dispute = source.dispute;
  }
  if ('claim' in source) {
    const claim = source.claim;
    if (claim === null || typeof claim !== 'object' || Array.isArray(claim)) {
      return { error: 'claim 须为对象' };
    }
    const claimPatch: NonNullable<CraftCardPatch['claim']> = {};
    const c = claim as Record<string, unknown>;
    if ('condensed' in c) {
      if (typeof c.condensed !== 'string' || c.condensed.trim().length === 0) {
        return { error: 'claim.condensed 须为非空字符串' };
      }
      claimPatch.condensed = c.condensed;
    }
    for (const field of ['points', 'scenarios', 'counterexamples'] as const) {
      if (!(field in c)) continue;
      const items = c[field];
      if (
        !Array.isArray(items) ||
        items.some((x) => typeof x !== 'string' || x.trim().length === 0)
      ) {
        return { error: `claim.${field} 须为非空字符串数组` };
      }
      claimPatch[field] = items as string[];
    }
    patch.claim = claimPatch;
  }
  if (Object.keys(patch).length === 0) return { error: 'patch 须至少含一个字段' };
  return { patch };
}

const CARD_REVIEW_ACTIONS: ReadonlySet<string> = new Set(['verify', 'reject', 'recover']);

interface CoercedCardReview {
  action?: 'verify' | 'reject' | 'recover';
  rejectReason?: string;
  teachingRank?: { teachingId: string; rank: CraftTeachingRank; note?: string };
}

function coerceCardReview(raw: unknown): { review?: CoercedCardReview; error?: string } {
  if (raw === null || typeof raw !== 'object') return { error: '入参须为对象' };
  const source = raw as Record<string, unknown>;
  const out: CoercedCardReview = {};
  if (source.action !== undefined) {
    if (typeof source.action !== 'string' || !CARD_REVIEW_ACTIONS.has(source.action)) {
      return { error: `action 须为 verify|reject|recover（收到：${String(source.action)}）` };
    }
    out.action = source.action as CoercedCardReview['action'];
  }
  if (source.rejectReason !== undefined && source.rejectReason !== null) {
    if (typeof source.rejectReason !== 'string') return { error: 'rejectReason 须为字符串' };
    const trimmed = source.rejectReason.trim();
    if (trimmed.length > 0) out.rejectReason = trimmed;
  }
  if (source.teachingRank !== undefined) {
    const tr = source.teachingRank;
    if (tr === null || typeof tr !== 'object' || Array.isArray(tr)) {
      return { error: 'teachingRank 须为对象' };
    }
    const t = tr as Record<string, unknown>;
    if (typeof t.teachingId !== 'string' || !TEACHING_ID_RE.test(t.teachingId)) {
      return { error: 'teachingRank.teachingId 形态非法（须 tea-<12hex>）' };
    }
    if (
      typeof t.rank !== 'string' ||
      !(CRAFT_TEACHING_RANKS as readonly string[]).includes(t.rank)
    ) {
      return {
        error: `teachingRank.rank 须为 ${CRAFT_TEACHING_RANKS.join('|')}（收到：${String(t.rank)}）`,
      };
    }
    const rankEntry: { teachingId: string; rank: CraftTeachingRank; note?: string } = {
      teachingId: t.teachingId,
      rank: t.rank as CraftTeachingRank,
    };
    if (t.note !== undefined && t.note !== null) {
      if (typeof t.note !== 'string') return { error: 'teachingRank.note 须为字符串' };
      const note = t.note.trim();
      if (note.length > 0) rankEntry.note = note;
    }
    out.teachingRank = rankEntry;
  }
  if (out.action === undefined && out.teachingRank === undefined) {
    return { error: 'action 与 teachingRank 至少其一' };
  }
  return { review: out };
}

const MERGE_REVIEW_ACTIONS: ReadonlySet<string> = new Set(['merge', 'independent', 'dismiss']);

// ── merge resolve 三动作的卡面产物构造 ──
// （卡招式名 title 派生 = craftDistillPipeline.deriveCardTitle 单源 import——CR-2b-18，
//   彼处曾有手抄副本「两处同步维护」，已删换 import。）

/** 讲法构造（merge/independent 共用——teachingId 幂等键派生自 newClaim 三元组，重放同 id）。 */
function teachingFromNewClaim(review: CraftMergeReview, note: string | null): CraftTeaching {
  const nc = review.newClaim;
  if (nc.evidenceKind === 'media') return mediaTeachingFromNewClaim(nc, note);
  return {
    teachingId: teachingIdFor(nc.materialId, nc.materialContentHash, nc.quote),
    materialId: nc.materialId,
    materialContentHash: nc.materialContentHash,
    author: nc.author,
    quote: nc.quote,
    anchor: nc.anchor,
    rank: 'normal',
    note,
    stale: false,
    // E10.3b W7 additive 透传（absent = 10.2 蒸馏语义不变——旧行零迁移）：decon 实例经
    // 并排裁决成卡时 originKind/bookTitle/evidence 不丢（AC4 语义完整性）。
    ...(nc.originKind !== undefined ? { originKind: nc.originKind } : {}),
    ...(nc.bookTitle !== undefined ? { bookTitle: nc.bookTitle } : {}),
    ...(nc.evidence !== undefined ? { evidence: nc.evidence } : {}),
    // E10.4 W3 additive 透传（absent = unspecified 材料蒸馏语义/旧行零迁移——mirror
    // originKind）：来源三级经裁决成卡不丢（人审页三色 tier 徽章消费）。
    ...(nc.originTier !== undefined ? { originTier: nc.originTier } : {}),
  };
}

/**
 * repository result → craft:card-patch 契约 result 的 error 码面适配：patchCraftCard 不产
 * 'invalid-state'（编辑路径无状态机转换），契约（CraftCardPatchResult）也无此码——union 其余
 * 成员直通。invalid-state 是防御唯一可达路径（repository 未来若新增该码）：如实映射
 * operation-failed，坏值可见不吞（CR-2b-28：显式单成员判定替代原 switch + 不可达 default）。
 */
function toPatchResult(res: CraftCardMutationResult): CraftCardPatchResult {
  if (res.ok) return res;
  if (res.error === 'invalid-state') {
    return {
      ok: false,
      error: 'operation-failed',
      message: '意外错误码 invalid-state（patch 路径不产它）',
    };
  }
  return { ok: false, error: res.error };
}

/**
 * repository result → 契约 result 的 error 码面适配：card-review 两执行面（状态机
 * reviewCraftCard + 讲法级 updateCraftTeachingRank）均不产 'rejected-card'，契约
 * （CraftCardReviewResult）也无此码——其余成员直通；rejected-card 为防御唯一可达路径
 * （同上，CR-2b-28）。
 */
function mapMutationError(res: Exclude<CraftCardMutationResult, { ok: true }>): {
  ok: false;
  error: 'not-found' | 'invalid-input' | 'invalid-state' | 'operation-failed';
  message?: string;
} {
  if (res.error === 'rejected-card') {
    return {
      ok: false,
      error: 'operation-failed',
      message: '意外错误码 rejected-card（card-review 路径不产它）',
    };
  }
  return { ok: false, error: res.error };
}

// ── IPC 工厂（deps 注入，零 LLM/零窗口可测——mirror createMaterialIpcHandlers）──

export interface CraftIpcHandlers {
  distillRun(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftDistillRunResult>;
  distillStatus(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftDistillLedger[]>;
  cardList(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftCardSummary[]>;
  cardGet(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftCard | null>;
  cardPatch(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftCardPatchResult>;
  cardDelete(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftCardDeleteResult>;
  cardReview(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftCardReviewResult>;
  mergeReviewList(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftMergeReview[]>;
  mergeReviewResolve(
    rawInput: unknown,
    event?: IpcMainInvokeEvent,
  ): Promise<CraftMergeReviewResolveResult>;
  termList(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftTerm[]>;
  termApprove(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftTermApproveResult>;
  termMerge(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftTermMergeResult>;
  crystallizeLearnedSkill(
    rawInput: unknown,
    event?: IpcMainInvokeEvent,
  ): Promise<CraftCrystallizeLearnedSkillResult>;
}

const RESERVED_LEARNED_SKILL_SLUGS = new Set([
  'runtime',
  'inquiry',
  'sessions',
  'trash',
  'quarantine',
  'lint',
  'snapshots',
  'chapter-archive',
  'bundled',
]);
const SAFE_LEARNED_ALLOWED_TOOL_ID_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;
const LEARNED_SKILL_SECRET_FRAGMENT_RE =
  /\b(?:sk-or-[A-Za-z0-9._-]+|sk-(?:proj-|ant-)?[A-Za-z0-9._-]{16,}|pst-[A-Za-z0-9_-]{12,}|csv1:[A-Za-z0-9+/=]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/gi;

const crystallizeLearnedSkillInputSchema = z.object({
  projectPath: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  body: z.string(),
  kind: z.literal('methodology').optional(),
  appliesTo: z.string().optional(),
  produces: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  permission: z.enum(['discussion', 'execution', 'readonly', 'suggest', 'auto']).optional(),
  sourceSummary: z.string().optional(),
  overwrite: z.boolean().optional(),
});

function normalizeLearnedSkillSlugForIpc(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\\/\x00-\x1f\x7f]|\.\./.test(trimmed)) return '';
  if (/[^\x00-\x7f]/.test(trimmed)) {
    if (!/[\p{L}\p{N}]/u.test(trimmed)) return '';
    const digest = createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 10);
    return `learned-${digest}`;
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/_+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  if (!slug || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return '';
  if (RESERVED_LEARNED_SKILL_SLUGS.has(slug)) return '';
  return slug;
}

function sanitizeLearnedAllowedToolsForIpc(tools: readonly string[] | undefined): string[] {
  if (!tools || tools.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tools) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || !SAFE_LEARNED_ALLOWED_TOOL_ID_RE.test(trimmed)) continue;
    if (isLegacyScatteredReadTool(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function yamlQuoteLearnedLine(value: string): string {
  return JSON.stringify(value.replace(/[\r\n]+/g, ' ').trim());
}

function sanitizeLearnedExcerpt(excerpt: string | undefined): string | undefined {
  return excerpt ? excerpt.replace(LEARNED_SKILL_SECRET_FRAGMENT_RE, '[REDACTED]') : undefined;
}

function lstatLearnedSafe(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

function assertCraftWriteNotShowcase(rawInput: unknown, event?: IpcMainInvokeEvent): void {
  const rec =
    rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : undefined;
  assertNotShowcaseSandboxWrite({
    event,
    projectId: typeof rec?.projectId === 'string' ? rec.projectId : undefined,
    projectPath:
      typeof rec?.projectPath === 'string'
        ? rec.projectPath
        : typeof rec?.projectDir === 'string'
          ? rec.projectDir
          : undefined,
  });
}

function isCardAuthorizedForContext(
  row: CraftCardRow,
  ctx: AuthoritativeMaterialReadContext,
): boolean {
  if (!ctx.ok) return false;
  if (!ctx.allowAdult) {
    if (row.ratingScope === 'adult_only') return false;
    if (
      detectConservativeRatingScope({
        title: row.card.title,
        tags: row.card.tags,
        text: row.card.claim.condensed,
      }) === 'adult_only'
    )
      return false;
    for (const t of row.card.teachings) {
      if (
        detectConservativeRatingScope({
          text: t.evidenceKind === 'media' ? t.observation : t.quote,
        }) === 'adult_only'
      )
        return false;
    }
  }
  const seenMats = new Set<string>();
  for (const t of row.card.teachings) {
    if (seenMats.has(t.materialId)) continue;
    seenMats.add(t.materialId);
    const mat = getMaterialRow(t.materialId);
    if (mat !== null && !isMaterialAuthorizedForContext(mat, ctx)) return false;
  }
  return true;
}

function isMergeReviewAuthorizedForContext(
  review: CraftMergeReview,
  ctx: AuthoritativeMaterialReadContext,
): boolean {
  if (!ctx.ok) return false;
  const nc = review.newClaim;
  const mat = getMaterialRow(nc.materialId);
  if (mat !== null && !isMaterialAuthorizedForContext(mat, ctx)) return false;
  if (!ctx.allowAdult) {
    const ncText = nc.evidenceKind === 'media' ? nc.observation : nc.quote;
    if (
      detectConservativeRatingScope({ tags: nc.tags, text: `${nc.claim.condensed}\n${ncText}` }) ===
      'adult_only'
    )
      return false;
  }
  const existing = getCraftCardRow(review.existingCardId);
  if (existing !== null && !isCardAuthorizedForContext(existing, ctx)) return false;
  return true;
}

function isTermAuthorizedForContext(
  term: CraftTerm,
  ctx: AuthoritativeMaterialReadContext,
  requireAllCardsAuthorized = false,
): boolean {
  if (!ctx.ok) return false;
  if (!ctx.allowAdult) {
    if (getCraftTermRatingScope(term.termId) === 'adult_only' || /^r18-/i.test(term.termId))
      return false;
    if (
      detectConservativeRatingScope({ name: term.name, title: term.note ?? undefined }) ===
      'adult_only'
    )
      return false;
  }
  const linked = listCraftCards({ termId: term.termId });
  if (linked.length === 0) return true;
  let authorizedCount = 0;
  for (const summary of linked) {
    const row = getCraftCardRow(summary.cardId);
    if (row === null) continue;
    if (isCardAuthorizedForContext(row, ctx)) authorizedCount += 1;
    else if (requireAllCardsAuthorized) return false;
  }
  return authorizedCount > 0;
}

function resolveMergeReviewClaimRatingScope(review: CraftMergeReview): 'general' | 'adult_only' {
  const nc = review.newClaim;
  const mat = getMaterialRow(nc.materialId);
  const ncText = nc.evidenceKind === 'media' ? nc.observation : nc.quote;
  return detectConservativeRatingScope({
    explicitScope: mat && isMaterialAdultRestricted(mat) ? 'adult_only' : undefined,
    tags: nc.tags,
    text: `${nc.claim.condensed}\n${ncText}`,
  });
}

export interface CraftIpcDeps {
  /** 批量执行面（默认 runCraftDistillBatch；测试 spy/短路注入）。 */
  runBatch?: typeof runCraftDistillBatch;
  /** Main-owned authorization capture; never sourced from card-list/get input. */
  captureReadContext?: (event?: IpcMainInvokeEvent) => Promise<CraftMediaReadContext | undefined>;
}

async function captureCraftReadContext(
  event?: IpcMainInvokeEvent,
): Promise<CraftMediaReadContext | undefined> {
  let capturedFrame: ReturnType<typeof captureCurrentMainFrame>;
  try {
    capturedFrame = captureCurrentMainFrame(event);
  } catch {
    return undefined;
  }
  const [{ captureAuthorizedNativeProject }, { getSenderWatchedProjectDir }] = await Promise.all([
    import('../core/nativeProjectAuthority'),
    import('./projectIpc'),
  ]);
  const projectPath = getSenderWatchedProjectDir(event!.sender.id);
  if (projectPath === undefined) return { assertCurrent: () => capturedFrame.assertCurrent() };
  try {
    return captureAuthorizedNativeProject(event, projectPath, capturedFrame);
  } catch {
    return undefined;
  }
}

export function createCraftIpcHandlers(deps: CraftIpcDeps = {}): CraftIpcHandlers {
  const runBatch = deps.runBatch ?? runCraftDistillBatch;
  const captureReadContext = deps.captureReadContext ?? captureCraftReadContext;
  const resolveCraftReadContext = async (rawInput: unknown, event?: IpcMainInvokeEvent) => {
    if (event === undefined && deps.captureReadContext !== undefined) {
      const mediaContext = await captureReadContext(event);
      if (mediaContext?.projectPath) {
        const proj = resolveProjectForPath(mediaContext.projectPath);
        const rec =
          rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
            ? (rawInput as Record<string, unknown>)
            : {};
        const reqPath =
          typeof rec.projectPath === 'string' && rec.projectPath.trim()
            ? rec.projectPath.trim()
            : undefined;
        const reqId =
          typeof rec.projectId === 'string' && rec.projectId.trim()
            ? rec.projectId.trim()
            : undefined;
        const mismatch =
          (reqPath &&
            normalizeCraftProjectPathForCompare(reqPath) !==
              normalizeCraftProjectPathForCompare(mediaContext.projectPath)) ||
          (reqId && proj?.projectId !== reqId);
        return {
          ctx: {
            ok: !mismatch,
            allowedProjectId: proj?.projectId ?? null,
            activeProjectDir: mediaContext.projectPath,
            allowAdult: false,
          },
          mediaContext,
        };
      }
      return { ctx: resolveAuthoritativeMaterialReadContext(event, rawInput), mediaContext };
    }
    return {
      ctx: resolveAuthoritativeMaterialReadContext(event, rawInput),
      mediaContext: undefined,
    };
  };
  return {
    /** `craft:distill-run` 批量入队并在 finally 中释放槽位，确保异常不留死锁。 */
    async distillRun(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<CraftDistillRunResult> {
      assertNotShowcaseSandboxBilling({ event });
      const materialIds = coerceMaterialIdsInput(rawInput);
      if (materialIds === null) {
        return { ok: false, error: 'invalid-input', message: '需要非空 materialIds 字符串数组' };
      }
      for (const materialId of materialIds) {
        const materialRow = getMaterialRow(materialId);
        if (materialRow?.scope === 'project' && materialRow.projectId) {
          const projectPath = getProjectById(materialRow.projectId)?.path;
          assertNotShowcaseSandboxBilling({
            projectId: materialRow.projectId,
            projectPath,
            event,
          });
        }
      }
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) {
        return { ok: false, error: 'operation-failed', message: 'craft-distill-context-denied' };
      }
      const queued: string[] = [];
      const operations = new Map<string, ReturnType<typeof prepareCraftDistillOperation>>();
      const actionIds = new Map<string, string>();
      const skipped: Array<{ materialId: string; reason: CraftDistillSkipReason }> = [];
      reconcileOrphanRunningDistills(isCraftDistillInflight);
      try {
        for (const materialId of materialIds) {
          const targetRow = getMaterialRow(materialId);
          if (targetRow !== null && !isMaterialAuthorizedForContext(targetRow, ctx)) {
            skipped.push({ materialId, reason: 'not-found' });
            continue;
          }
          const gate = evaluateCraftDistillGateSync(materialId);
          if (gate.ok) {
            const existingActionId = getCraftDistillActiveActionId(materialId);
            const priorLedger = existingActionId ? getCraftDistillLedger(materialId) : null;
            const materialRow = existingActionId ? getMaterialRow(materialId) : null;
            const canReuseInterruptedAction =
              existingActionId !== null &&
              priorLedger?.status === 'failed' &&
              materialRow !== null &&
              priorLedger.contentHash === materialRow.contentHash;
            let chosenActionId = canReuseInterruptedAction ? existingActionId! : randomUUID();
            // Each validated author click starts a fresh operation unless resuming an interrupted run with matching source hash.
            if (deps.runBatch === undefined) {
              try {
                operations.set(
                  materialId,
                  prepareCraftDistillOperation(materialId, true, chosenActionId),
                );
              } catch (opErr) {
                if (canReuseInterruptedAction) {
                  chosenActionId = randomUUID();
                  operations.set(
                    materialId,
                    prepareCraftDistillOperation(materialId, true, chosenActionId),
                  );
                } else {
                  throw opErr;
                }
              }
            }
            actionIds.set(materialId, chosenActionId);
            // 同步段内 check+占位（单线程无竞态窗口）；释放归批量 per-item finally。
            claimCraftDistillSlot(materialId);
            queued.push(materialId);
          } else {
            skipped.push({ materialId, reason: gate.reason });
          }
        }
      } catch (err) {
        getLogger().warn(
          { err: errMsg(err), queued: [...queued] },
          'craft:distill-run gate loop interrupted - dispatching claimed items, returning operation-failed',
        );
        return { ok: false, error: 'operation-failed', message: `蒸馏入队中断：${errMsg(err)}` };
      } finally {
        // 唯一派发点（正常收尾与中断补偿共用）：已 claim 项恒交批量执行。
        if (queued.length > 0) {
          // 后台执行（不等蒸馏完成——invoke 即回，进度走事件）；belt catch（批内 per-item 已
          // never-throws，且预占位材料批内不调 gate——早退不可达，槽释放在 per-item finally）。
          void runBatch(queued, {
            operationForMaterial: (materialId) => operations.get(materialId),
            actionIdForMaterial: (materialId) => actionIds.get(materialId),
          }).catch((err) => {
            getLogger().warn(
              { err: errMsg(err) },
              'craft:distill-run background batch threw (belt - per-item failures already landed in ledger)',
            );
          });
        }
      }
      return { ok: true, queued, skipped };
    },

    /**
     * `craft:distill-status`——台账清单。materialIds 省略 = 全部行（徽章面兜底取数）；
     * **键在场但形态坏**（非数组）= 显式忽略该过滤键返回全部行 + warn 留痕（CR-2b-26：
     * 无过滤 = 全部是保留语义，忽略是注记过的显式决定——非静默吞坏参）；数组内混非字符串
     * 项过滤掉，有效 id 空集同无过滤。
     */
    async distillStatus(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<CraftDistillLedger[]> {
      reconcileOrphanRunningDistills(isCraftDistillInflight);
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) return [];
      let materialIds: string[] | undefined;
      if (rawInput !== null && typeof rawInput === 'object') {
        const { materialIds: rawIds } = rawInput as { materialIds?: unknown };
        if (Array.isArray(rawIds)) {
          const ids = rawIds.filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0,
          );
          if (ids.length > 0) materialIds = ids;
        } else if (rawIds !== undefined && rawIds !== null) {
          getLogger().warn(
            { type: typeof rawIds },
            'craft:distill-status materialIds 形态坏——忽略该过滤键（返回全部台账行）',
          );
        }
      }
      return listCraftDistillLedgers(materialIds).filter((ledger) => {
        const material = getMaterialRow(ledger.materialId);
        if (!material) return event === undefined && ctx.activeProjectDir === null;
        return isMaterialAuthorizedForContext(material, ctx);
      });
    },

    /** `craft:card-list`——队列过滤 + 主进程权威双轨与跨项目归属过滤（坏枚举 throw 模式 B）。 */
    async cardList(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftCardSummary[]> {
      const input = coerceCardListInput(rawInput);
      const { ctx, mediaContext } = await resolveCraftReadContext(rawInput, event);
      if (!ctx.ok) return [];
      const filterAuthorized = (items: CraftCardSummary[]) =>
        items.filter((summary) => {
          const row = getCraftCardRow(summary.cardId);
          return row !== null && isCardAuthorizedForContext(row, ctx);
        });
      const summaries = filterAuthorized(listCraftCards(input));
      if (
        !summaries.some((summary) =>
          getCraftCard(summary.cardId)?.teachings.some(
            (t) => t.evidenceKind === 'media' && !t.stale,
          ),
        )
      )
        return summaries;
      const context = mediaContext ?? (await captureReadContext(event));
      const cards = await readCraftCardsWithMediaFreshness(
        summaries.map((card) => card.cardId),
        context,
      );
      context?.assertCurrent();
      return filterAuthorized(listCraftCards(input)).map((summary) => {
        const card =
          cards.get(summary.cardId) ??
          (() => {
            const current = getCraftCard(summary.cardId);
            return current ? unverifiedCraftMediaView(current) : undefined;
          })();
        return card
          ? { ...summary, staleTeachingCount: card.teachings.filter((t) => t.stale).length }
          : summary;
      });
    },

    /** `craft:card-get`——整卡（主进程权威双轨与跨项目归属过滤；未知/未授权 id → null）。 */
    async cardGet(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftCard | null> {
      const { id, error } = coerceIdField(rawInput, 'cardId');
      if (error !== undefined) throw new Error(`craft:card-get ${error}`);
      if (!CARD_ID_RE.test(id!))
        throw new Error(`craft:card-get cardId 形态非法（须 card-<12hex>）`);
      const { ctx, mediaContext } = await resolveCraftReadContext(rawInput, event);
      if (!ctx.ok) return null;
      const row = getCraftCardRow(id!);
      if (row === null || !isCardAuthorizedForContext(row, ctx)) return null;
      const card = row.card;
      if (!card.teachings.some((t) => t.evidenceKind === 'media' && !t.stale)) return card;
      const context = mediaContext ?? (await captureReadContext(event));
      const cards = await readCraftCardsWithMediaFreshness([id!], context);
      context?.assertCurrent();
      return cards.get(id!) ?? null;
    },

    /** `craft:card-patch`——卡内容编辑（前置 00000 沙盒 + 双轨与跨项目归属校验）。 */
    async cardPatch(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftCardPatchResult> {
      assertCraftWriteNotShowcase(rawInput, event);
      const { id, error } = coerceIdField(rawInput, 'cardId');
      if (error !== undefined) return { ok: false, error: 'invalid-input', message: error };
      if (!CARD_ID_RE.test(id!))
        return { ok: false, error: 'invalid-input', message: 'cardId 形态非法（须 card-<12hex>）' };
      const { patch, error: patchError } = coerceCardPatch(rawInput);
      if (patchError !== undefined || patch === undefined)
        return { ok: false, error: 'invalid-input', message: patchError ?? 'patch 形态非法' };
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) return { ok: false, error: 'operation-failed', message: 'craft-context-denied' };
      const existing = getCraftCardRow(id!);
      if (existing === null || !isCardAuthorizedForContext(existing, ctx))
        return { ok: false, error: 'not-found' };
      if (patch.termId !== undefined) {
        const targetTerm = getCraftTerm(patch.termId);
        if (targetTerm !== null && !isTermAuthorizedForContext(targetTerm, ctx)) {
          return { ok: false, error: 'invalid-input', message: '目标词目不在当前权限范围内' };
        }
      }
      if (
        !ctx.allowAdult &&
        detectConservativeRatingScope({
          title: patch.title,
          tags: patch.tags,
          text: [
            patch.claim?.condensed,
            ...(patch.claim?.points ?? []),
            ...(patch.claim?.scenarios ?? []),
            ...(patch.claim?.counterexamples ?? []),
          ]
            .filter(Boolean)
            .join('\n'),
        }) === 'adult_only'
      ) {
        return { ok: false, error: 'operation-failed', message: 'adult-rail-restricted' };
      }
      try {
        return toPatchResult(await patchCraftCard(id!, patch));
      } catch (err) {
        getLogger().warn({ err: errMsg(err), cardId: id }, 'craft:card-patch repository threw');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
    },

    /** `craft:card-delete`（P1-09）：删除手艺卡行 + 关联检索索引行（前置 00000 沙盒 + 双轨与跨项目归属校验）。 */
    async cardDelete(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<CraftCardDeleteResult> {
      assertCraftWriteNotShowcase(rawInput, event);
      const { id, error } = coerceIdField(rawInput, 'cardId');
      if (error !== undefined) return { ok: false, error: 'invalid-input', message: error };
      if (!CARD_ID_RE.test(id!))
        return { ok: false, error: 'invalid-input', message: 'cardId 形态非法（须 card-<12hex>）' };
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) return { ok: false, error: 'operation-failed', message: 'craft-context-denied' };
      try {
        const existing = getCraftCardRow(id!);
        if (existing === null || !isCardAuthorizedForContext(existing, ctx)) {
          return { ok: false, error: 'not-found', message: '手艺卡不存在' };
        }
        deleteCraftCardRow(id!);
        return { ok: true, cardId: id!, deleted: true };
      } catch (err) {
        getLogger().warn({ err: errMsg(err), cardId: id }, 'craft:card-delete repository threw');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
    },

    /** `craft:card-review`——状态机动作 + 讲法级 rank（前置 00000 沙盒 + 双轨与跨项目归属校验）。 */
    async cardReview(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<CraftCardReviewResult> {
      assertCraftWriteNotShowcase(rawInput, event);
      const { id, error } = coerceIdField(rawInput, 'cardId');
      if (error !== undefined) return { ok: false, error: 'invalid-input', message: error };
      if (!CARD_ID_RE.test(id!))
        return { ok: false, error: 'invalid-input', message: 'cardId 形态非法（须 card-<12hex>）' };
      const { review, error: reviewError } = coerceCardReview(rawInput);
      if (reviewError !== undefined || review === undefined)
        return { ok: false, error: 'invalid-input', message: reviewError ?? '入参形态非法' };
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) return { ok: false, error: 'operation-failed', message: 'craft-context-denied' };
      const existing = getCraftCardRow(id!);
      if (existing === null || !isCardAuthorizedForContext(existing, ctx))
        return { ok: false, error: 'not-found' };
      try {
        if (review.teachingRank !== undefined) {
          const rankRes = updateCraftTeachingRank(
            id!,
            review.teachingRank.teachingId,
            review.teachingRank.rank,
            review.teachingRank.note,
          );
          if (!rankRes.ok) return mapMutationError(rankRes);
        }
        if (review.action !== undefined) {
          const actionRes = await reviewCraftCard(id!, review.action, {
            rejectReason: review.rejectReason,
          });
          if (!actionRes.ok) return mapMutationError(actionRes);
        }
        const card = getCraftCard(id!);
        return card === null
          ? { ok: false, error: 'not-found', message: '回读卡失败（并发删除？）' }
          : { ok: true, card };
      } catch (err) {
        getLogger().warn({ err: errMsg(err), cardId: id }, 'craft:card-review repository threw');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
    },

    /** `craft:merge-review-list`——并排任务队列（主进程权威双轨与跨项目归属过滤）。 */
    async mergeReviewList(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<CraftMergeReview[]> {
      let includeResolved = false;
      if (rawInput !== null && rawInput !== undefined && typeof rawInput === 'object') {
        const { includeResolved: flag } = rawInput as { includeResolved?: unknown };
        if (flag !== undefined) {
          if (typeof flag !== 'boolean')
            throw new Error('craft:merge-review-list includeResolved 须为 boolean');
          includeResolved = flag;
        }
      }
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) return [];
      return listCraftMergeReviews({ includeResolved }).filter((review) =>
        isMergeReviewAuthorizedForContext(review, ctx),
      );
    },

    /** `craft:merge-review-resolve`——三动作裁决（前置 00000 沙盒 + 双轨与跨项目归属校验 + 落卡 ratingScope 透传）。 */
    async mergeReviewResolve(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<CraftMergeReviewResolveResult> {
      assertCraftWriteNotShowcase(rawInput, event);
      const { id, error } = coerceIdField(rawInput, 'reviewId');
      if (error !== undefined) return { ok: false, error: 'invalid-input', message: error };
      if (!REVIEW_ID_RE.test(id!))
        return {
          ok: false,
          error: 'invalid-input',
          message: 'reviewId 形态非法（须 mrev-<12hex>）',
        };
      const source = rawInput as Record<string, unknown> | null;
      const action = source?.action;
      if (typeof action !== 'string' || !MERGE_REVIEW_ACTIONS.has(action))
        return {
          ok: false,
          error: 'invalid-input',
          message: 'action 须为 merge|independent|dismiss',
        };
      let note: string | undefined;
      if (source?.note !== undefined && source?.note !== null) {
        if (typeof source.note !== 'string')
          return { ok: false, error: 'invalid-input', message: 'note 须为字符串' };
        const trimmed = source.note.trim();
        if (trimmed.length > 0) note = trimmed;
      }
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) return { ok: false, error: 'operation-failed', message: 'craft-context-denied' };
      const reviewId = id!;
      let review: CraftMergeReview | null;
      try {
        review = getCraftMergeReview(reviewId);
      } catch (err) {
        getLogger().warn({ err: errMsg(err), reviewId }, 'craft:merge-review-resolve load threw');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
      if (review === null || !isMergeReviewAuthorizedForContext(review, ctx))
        return { ok: false, error: 'not-found', message: '并排任务不存在（或坏行）' };
      if (review.resolution !== null)
        return { ok: false, error: 'invalid-state', message: '该并排任务已裁决（裁决后不可改）' };

      const claimRatingScope = resolveMergeReviewClaimRatingScope(review);
      let createdCardId: string | undefined;
      try {
        let cardAction: CraftMergeResolveCardAction;
        if (action === 'merge') {
          const existing = getCraftCardRow(review.existingCardId);
          if (existing === null)
            return {
              ok: false,
              error: 'not-found',
              message: '对比方既有卡已删除——无法合并（可改判 independent/dismiss）',
            };
          cardAction = {
            kind: 'merge',
            cardId: review.existingCardId,
            ratingScope: claimRatingScope,
            teaching: teachingFromNewClaim(
              review,
              note ?? `并排对比合并（相似度 ${review.similarity.toFixed(3)}）`,
            ),
          };
        } else if (action === 'independent') {
          const nc = review.newClaim;
          const term = resolveTermTombstone(nc.termId);
          const nowIso = new Date().toISOString();
          createdCardId = `card-${randomBytes(6).toString('hex')}`;
          cardAction = {
            kind: 'independent',
            ratingScope: claimRatingScope,
            card: {
              cardId: createdCardId,
              category: term !== null ? term.category : nc.category,
              termId: term !== null ? term.termId : nc.termId,
              title: deriveCardTitle(nc.claim.condensed),
              claim: nc.claim,
              tags: nc.tags,
              teachings: [teachingFromNewClaim(review, note ?? null)],
              dispute: false,
              status: 'pending_review',
              rejectReason: null,
              confidence: nc.confidence,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          };
        } else {
          cardAction = { kind: 'dismiss' };
        }
        const tx = await runCraftMergeResolveTransaction(cardAction, reviewId, {
          action: action as CraftMergeReviewAction,
          resolvedAt: new Date().toISOString(),
          note: note ?? null,
        });
        if (!tx.ok) {
          return tx.error === 'invalid-state'
            ? {
                ok: false,
                error: 'invalid-state',
                message: '该并排任务已裁决（并发竞态）——卡面动作已回滚',
              }
            : { ok: false, error: tx.error, message: '卡面动作失败——未落账，可重试' };
        }
      } catch (err) {
        getLogger().warn({ err: errMsg(err), reviewId }, 'craft:merge-review-resolve action threw');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }

      const refreshed = getCraftMergeReview(reviewId);
      if (refreshed === null)
        return { ok: false, error: 'operation-failed', message: '回读并排任务失败' };
      return {
        ok: true,
        review: refreshed,
        ...(action === 'merge' ? { mergedIntoCardId: review.existingCardId } : {}),
        ...(action === 'independent' && createdCardId !== undefined ? { createdCardId } : {}),
      };
    },

    /** `craft:term-list`——词目清单（主进程权威双轨与跨项目归属过滤）。 */
    async termList(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftTerm[]> {
      const input = coerceTermListInput(rawInput);
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) return [];
      return listCraftTerms(input).filter((term) => isTermAuthorizedForContext(term, ctx));
    },

    /** `craft:term-approve`——核准待并词目（前置 00000 沙盒 + 双轨与跨项目归属校验）。 */
    async termApprove(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<CraftTermApproveResult> {
      assertCraftWriteNotShowcase(rawInput, event);
      const { id, error } = coerceIdField(rawInput, 'termId');
      if (error !== undefined) return { ok: false, error: 'invalid-input', message: error };
      if (!TERM_ID_RE.test(id!))
        return { ok: false, error: 'invalid-input', message: 'termId 形态非法（须 term-<8hex>）' };
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) return { ok: false, error: 'operation-failed', message: 'craft-context-denied' };
      const targetTerm = getCraftTerm(id!);
      if (targetTerm === null || !isTermAuthorizedForContext(targetTerm, ctx, true))
        return { ok: false, error: 'not-found' };
      try {
        return approveCraftTerm(id!);
      } catch (err) {
        getLogger().warn({ err: errMsg(err), termId: id }, 'craft:term-approve repository threw');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
    },

    /** `craft:term-merge`——归并词目（前置 00000 沙盒 + 双轨与跨项目归属校验）。 */
    async termMerge(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<CraftTermMergeResult> {
      assertCraftWriteNotShowcase(rawInput, event);
      const source = rawInput as Record<string, unknown> | null;
      const termId = source?.termId;
      const mergeIntoTermId = source?.mergeIntoTermId;
      if (
        typeof termId !== 'string' ||
        typeof mergeIntoTermId !== 'string' ||
        !TERM_ID_RE.test(termId) ||
        !TERM_ID_RE.test(mergeIntoTermId)
      ) {
        return {
          ok: false,
          error: 'invalid-input',
          message: '需要 termId 与 mergeIntoTermId（term-<8hex> 形态）',
        };
      }
      if (termId === mergeIntoTermId)
        return { ok: false, error: 'invalid-input', message: '不能归并到自身' };
      const ctx = resolveAuthoritativeMaterialReadContext(event, rawInput);
      if (!ctx.ok) return { ok: false, error: 'operation-failed', message: 'craft-context-denied' };
      const sourceTerm = getCraftTerm(termId);
      const targetTerm = getCraftTerm(mergeIntoTermId);
      if (sourceTerm === null || !isTermAuthorizedForContext(sourceTerm, ctx, true))
        return { ok: false, error: 'not-found' };
      const requireAllTargetCards = getCraftTermRatingScope(termId) === 'adult_only';
      if (
        targetTerm === null ||
        !isTermAuthorizedForContext(targetTerm, ctx, requireAllTargetCards)
      )
        return { ok: false, error: 'not-found' };
      try {
        return mergeCraftTerm(termId, mergeIntoTermId);
      } catch (err) {
        getLogger().warn(
          { err: errMsg(err), termId, mergeIntoTermId },
          'craft:term-merge repository threw',
        );
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
    },

    /**
     * `craft:crystallizeLearnedSkill`——触发 `/learn` 技能结晶：
     * 强制经过 `00000` 沙盒拦截、sender 归属与路径守卫、主进程权威全龄/R18 双轨裁决、
     * Hermes `scanSkillOrProfileContent` 静态安全扫描与原子写盘（`.closure/skills/<slug>/SKILL.md`）。
     */
    async crystallizeLearnedSkill(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<CraftCrystallizeLearnedSkillResult> {
      assertCraftWriteNotShowcase(rawInput, event);
      const emptySecurity: CraftCrystallizeLearnedSkillResult['security'] = {
        verdict: 'clean',
        findings: [],
        blockedReasons: [],
        warnings: [],
      };
      const parsedRes = crystallizeLearnedSkillInputSchema.safeParse(rawInput);
      if (!parsedRes.success) {
        return {
          ok: false,
          slug: '',
          descriptionTruncated: false,
          security: emptySecurity,
          reason: 'invalid-input',
          error: `入参无效：${parsedRes.error.issues.map((i) => i.message).join('; ')}`,
        };
      }
      const parsed = parsedRes.data;
      const projectRoot = path.resolve(parsed.projectPath);
      const skillsRoot = path.resolve(projectRoot, WORKSPACE_DIRECTORY_NAME, 'skills');
      const effectiveEvent =
        event ??
        (createMainProcessInternalEvent(
          'craft-crystallize-direct',
        ) as unknown as IpcMainInvokeEvent);
      return executeDomainAction<[typeof parsed], CraftCrystallizeLearnedSkillResult>(
        {
          channel: CRAFT_LEARNED_SKILL_CHANNELS.crystallizeLearnedSkill,
          frame: event ? 'main' : 'main-or-internal',
          sandboxWrite: 'write',
          auth: event ? 'project-bound' : 'frame-only',
          pathScope: {
            mode: 'write',
            paths: [projectRoot],
            strictInsideBase: projectRoot,
            strictInsideTargets: [skillsRoot],
          },
          dualTrack: 'resolve',
          redactDto: true,
          resolveProjectTarget: () => ({ projectPath: projectRoot }),
          handler: async ({ allowAdult }): Promise<CraftCrystallizeLearnedSkillResult> => {
            const slug = normalizeLearnedSkillSlugForIpc(parsed.name);
            if (!slug) {
              return {
                ok: false,
                slug: '',
                descriptionTruncated: false,
                security: emptySecurity,
                reason: 'invalid-slug',
                error: `技能名称无效或命中保留目录名：${parsed.name}`,
              };
            }
            if (!parsed.body.trim()) {
              return {
                ok: false,
                slug,
                descriptionTruncated: false,
                security: emptySecurity,
                reason: 'empty-body',
                error: '技能正文不能为空',
              };
            }
            const authorAllowAdult = canManageAuthorDualTrackProject(projectRoot, allowAdult);
            if (!authorAllowAdult) {
              const ratingScope = detectConservativeRatingScope({
                title: parsed.name,
                text: `${parsed.description}\n${parsed.body}\n${parsed.sourceSummary ?? ''}`,
              });
              if (ratingScope === 'adult_only') {
                const denied: CraftCrystallizeLearnedSkillResult = {
                  ok: false,
                  slug,
                  descriptionTruncated: false,
                  security: {
                    verdict: 'blocked',
                    findings: [],
                    blockedReasons: ['all-ages-rating-track-blocked'],
                    warnings: [],
                  },
                  reason: 'rating-track-blocked',
                  error: '当前处于全龄尺度轨，已拒绝结晶包含成人/受限表述的技能',
                };
                assertNoSecretLeakInDto(denied);
                return denied;
              }
            }

            const descResult = truncateSkillPromptDescription(
              parsed.description,
              SKILL_PROMPT_DESC_LIMIT,
            );
            const safeDescription =
              descResult.text && descResult.text.length > 0
                ? descResult.text
                : `Project skill: ${slug}`;
            const originalTitle = parsed.name.trim();
            const fmLines: string[] = [
              '---',
              `name: ${slug}`,
              ...(originalTitle && originalTitle !== slug
                ? [`title: ${yamlQuoteLearnedLine(originalTitle)}`]
                : []),
              `description: ${yamlQuoteLearnedLine(safeDescription)}`,
              'learned: true',
            ];
            if (parsed.kind === 'methodology') fmLines.push('kind: methodology');
            if (parsed.appliesTo?.trim())
              fmLines.push(`appliesTo: ${yamlQuoteLearnedLine(parsed.appliesTo)}`);
            if (parsed.produces?.trim())
              fmLines.push(`produces: ${yamlQuoteLearnedLine(parsed.produces)}`);
            if (parsed.permission) fmLines.push(`permission: ${parsed.permission}`);
            const cleanedTools = sanitizeLearnedAllowedToolsForIpc(parsed.allowedTools);
            if (cleanedTools.length > 0)
              fmLines.push(`allowed-tools: [${cleanedTools.join(', ')}]`);
            fmLines.push('---', '');

            const bodySections = [parsed.body.trim()];
            if (parsed.sourceSummary?.trim()) {
              bodySections.push(`## 结晶来源\n\n${parsed.sourceSummary.trim()}`);
            }
            const markdown = `${fmLines.join('\n')}${bodySections.join('\n\n')}\n`;

            const skillDir = path.resolve(skillsRoot, slug);
            const skillFilePath = path.resolve(skillDir, 'SKILL.md');
            const rootKey = foldPathForDenyOrKey(skillsRoot);
            const fileKey = foldPathForDenyOrKey(skillFilePath);
            const rootPrefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`;
            if (!fileKey.startsWith(rootPrefix)) {
              return {
                ok: false,
                slug,
                descriptionTruncated: descResult.truncated,
                security: emptySecurity,
                reason: 'path-escape',
                error: '目标路径超出 .closure/skills/ 安全边界',
              };
            }

            for (const ancestor of [
              path.join(projectRoot, WORKSPACE_DIRECTORY_NAME),
              skillsRoot,
              skillDir,
              skillFilePath,
            ]) {
              if (lstatLearnedSafe(ancestor)?.isSymbolicLink()) {
                return {
                  ok: false,
                  slug,
                  descriptionTruncated: descResult.truncated,
                  security: emptySecurity,
                  reason: 'path-escape',
                  error: '检测到符号链接路径逃逸风险，已拒绝落盘',
                };
              }
            }

            const rawScan = scanSkillOrProfileContent(markdown, {
              name: slug,
              source: 'project',
              path: skillFilePath,
            });
            const securityDto: CraftCrystallizeLearnedSkillResult['security'] = {
              verdict: rawScan.verdict,
              findings: rawScan.findings.map((f) => ({
                ruleId: f.ruleId,
                category: f.category,
                severity: f.severity,
                message: f.message,
                ...(f.excerpt !== undefined ? { excerpt: sanitizeLearnedExcerpt(f.excerpt) } : {}),
              })),
              blockedReasons: [...rawScan.blockedReasons],
              warnings: [...rawScan.warnings],
              ...(rawScan.trustedBypass !== undefined
                ? { trustedBypass: rawScan.trustedBypass }
                : {}),
            };

            if (rawScan.verdict === 'blocked') {
              return {
                ok: false,
                slug,
                descriptionTruncated: descResult.truncated,
                security: securityDto,
                reason: 'security-blocked',
                error: `技能未通过 Hermes 静态安全守卫，已拒绝落盘：${rawScan.blockedReasons.join('；')}`,
              };
            }
            if (existsSync(skillFilePath) && parsed.overwrite !== true) {
              return {
                ok: false,
                slug,
                skillDir,
                skillFilePath,
                descriptionTruncated: descResult.truncated,
                security: securityDto,
                reason: 'already-exists',
                error: `技能「${slug}」已存在；如需覆盖请显式传入 overwrite: true`,
              };
            }

            const successRes: CraftCrystallizeLearnedSkillResult = {
              ok: true,
              slug,
              skillDir,
              skillFilePath,
              markdown: sanitizeLearnedExcerpt(markdown),
              descriptionTruncated: descResult.truncated,
              security: securityDto,
            };
            // Pre-check DTO secret-leak invariant BEFORE disk mkdir/writeFile so failures never leave orphan files.
            assertNoSecretLeakInDto(successRes);

            await mkdir(skillDir, { recursive: true });
            const tmpPath = `${skillFilePath}.tmp-${process.pid}-${Date.now()}`;
            try {
              await writeFile(tmpPath, markdown, 'utf8');
              await rename(tmpPath, skillFilePath);
            } catch (err) {
              await rm(tmpPath, { force: true }).catch(() => undefined);
              throw err;
            }

            return successRes;
          },
        },
        effectiveEvent,
        [parsed],
      );
    },
  };
}

let registeredCraftHandlers: CraftIpcHandlers | null = null;

function normalizeCraftProjectPathForCompare(rawPath: string): string {
  const folded = foldPathForDenyOrKey(path.resolve(rawPath.trim()));
  return /^[a-z]:/i.test(folded) ? folded.toLowerCase() : folded;
}

function resolveProjectForPath(
  projectPath: string | undefined,
): { projectId: string; path: string } | null {
  if (!projectPath || !projectPath.trim()) return null;
  const trimmed = projectPath.trim();
  const resolved = path.resolve(trimmed);
  const directCandidate = [getProject(trimmed), getProject(resolved)].find(
    (p) => p && !p.deletedAt,
  );
  if (directCandidate) {
    return { projectId: directCandidate.projectId, path: directCandidate.path ?? resolved };
  }
  const targetKey = normalizeCraftProjectPathForCompare(resolved);
  const matched = listProjects().find(
    (p) => !p.deletedAt && p.path && normalizeCraftProjectPathForCompare(p.path) === targetKey,
  );
  return matched ? { projectId: matched.projectId, path: matched.path ?? resolved } : null;
}

/** 启动期对账：将无内存活跃控制器的 running 蒸馏台账标记为 interrupted。 */
export function reconcileOrphanCraftDistills(): number {
  return reconcileOrphanRunningDistills(isCraftDistillInflight);
}

/** 探测异常中断未完结的叙事工艺蒸馏任务（自动执行孤儿 running→interrupted 对账）。 */
export function listInterruptedCraftDistills(
  projectPath?: string,
  opts?: { includeAdultRestricted?: boolean },
): InterruptedWorkItem[] {
  reconcileOrphanRunningDistills(isCraftDistillInflight);
  const proj = resolveProjectForPath(projectPath);
  const rows = listInterruptedCraftDistillRows();
  const items: InterruptedWorkItem[] = [];
  for (const { ledger, updatedAtMs } of rows) {
    if (isCraftDistillInflight(ledger.materialId)) continue;
    const material = getMaterialRow(ledger.materialId);
    if (!material) continue;
    if (
      projectPath !== undefined &&
      (!proj || material.scope !== 'project' || material.projectId !== proj.projectId)
    )
      continue;
    const ownerProject =
      material.scope === 'project' && material.projectId !== null
        ? getProjectById(material.projectId)
        : undefined;
    if (ownerProject?.deletedAt) continue;
    const itemProjectPath =
      material.scope === 'project' && material.projectId !== null
        ? (ownerProject?.path ?? (proj?.projectId === material.projectId ? proj.path : undefined))
        : undefined;
    if (!opts?.includeAdultRestricted && isMaterialAdultRestricted(material)) {
      const allowAdult =
        !isShowcaseSandboxTarget({
          projectId: material.projectId ?? undefined,
          projectPath: itemProjectPath,
        }) &&
        canManageAuthorDualTrackProject(
          itemProjectPath,
          resolveProjectEffectiveRatingTrack(itemProjectPath).allowAdult,
        );
      if (!allowAdult) continue;
    }
    items.push({
      kind: 'craft-distill',
      id: ledger.materialId,
      ...(itemProjectPath ? { projectPath: itemProjectPath } : {}),
      title: `手艺蒸馏 · ${material.name}`,
      detail: ledger.error ?? undefined,
      status: 'interrupted',
      updatedAt: updatedAtMs || Date.now(),
      resumable: true,
    });
  }
  return items;
}

/** 一键恢复或忽略异常中断的叙事工艺蒸馏任务。 */
export async function recoverInterruptedCraftDistills(input: {
  projectPath?: string;
  itemIds?: readonly string[];
  action: 'resume' | 'dismiss';
}): Promise<{
  resumedIds: string[];
  dismissedIds: string[];
  failed: RecoverInterruptedWorkFailure[];
}> {
  const candidates = listInterruptedCraftDistills(input.projectPath, {
    includeAdultRestricted: input.action === 'dismiss',
  });
  const filterSet = input.itemIds ? new Set(input.itemIds) : null;
  const targets = filterSet ? candidates.filter((c) => filterSet.has(c.id)) : candidates;
  const resumedIds: string[] = [];
  const dismissedIds: string[] = [];
  const failed: RecoverInterruptedWorkFailure[] = [];
  if (targets.length === 0) return { resumedIds, dismissedIds, failed };

  if (input.action === 'dismiss') {
    for (const item of targets) {
      if (dismissInterruptedCraftDistill(item.id)) {
        dismissedIds.push(item.id);
      } else {
        failed.push({ id: item.id, kind: 'craft-distill', error: '记录已不存在或状态已变更' });
      }
    }
    return { resumedIds, dismissedIds, failed };
  }

  const handlers = registeredCraftHandlers ?? createCraftIpcHandlers();
  const materialIds = targets.map((t) => t.id);
  const res = await handlers.distillRun({
    materialIds,
    ...(input.projectPath ? { projectPath: input.projectPath } : {}),
  });
  if (!res.ok) {
    for (const id of materialIds) {
      failed.push({ id, kind: 'craft-distill', error: res.message ?? res.error });
    }
    return { resumedIds, dismissedIds, failed };
  }
  for (const id of res.queued) {
    resumedIds.push(id);
  }
  for (const skip of res.skipped) {
    failed.push({
      id: skip.materialId,
      kind: 'craft-distill',
      error: `无法续跑（${skip.reason}）`,
    });
  }
  return { resumedIds, dismissedIds, failed };
}

/**
 * 注册手艺卡/蒸馏管线十一通道（registerAllIpc 恰调一次；同 channel 二次 ipcMain.handle 会
 * 抛错——spec/shell/ipc-handlers.md 注册纪律）。
 */
function extractCraftDistillSandboxTarget(input: unknown) {
  const materialIds = coerceMaterialIdsInput(input);
  if (!materialIds) return undefined;
  for (const materialId of materialIds) {
    try {
      const row = getMaterialRow(materialId);
      if (row?.scope === 'project' && row.projectId) {
        const projectPath = getProjectById(row.projectId)?.path;
        if (
          row.projectId.trim() === '00000' ||
          (projectPath && projectPath.toLowerCase().includes('showcase-sandbox'))
        ) {
          return { projectId: row.projectId, projectPath };
        }
      }
    } catch {
      // Ignore DB lookup errors in partial unit-test mocks.
    }
  }
  return undefined;
}

export function registerCraftIpc(): void {
  const handlers = createCraftIpcHandlers();
  registeredCraftHandlers = handlers;
  const registrar = createDomainActionRegistrar({ frame: 'main', auth: 'frame-only' });
  registrar.action<[unknown], ReturnType<typeof handlers.distillRun>>({
    channel: 'craft:distill-run',
    resolveProjectTarget: extractCraftDistillSandboxTarget,
    handler: ({ event }, input) => handlers.distillRun(input, event),
  });
  for (const [channel, key] of [
    ['craft:distill-status', 'distillStatus'],
    ['craft:card-list', 'cardList'],
    ['craft:card-get', 'cardGet'],
    ['craft:card-patch', 'cardPatch'],
    ['craft:card-delete', 'cardDelete'],
    ['craft:card-review', 'cardReview'],
    ['craft:merge-review-list', 'mergeReviewList'],
    ['craft:merge-review-resolve', 'mergeReviewResolve'],
    ['craft:term-list', 'termList'],
    ['craft:term-approve', 'termApprove'],
    ['craft:term-merge', 'termMerge'],
    ['craft:crystallizeLearnedSkill', 'crystallizeLearnedSkill'],
  ] as const) {
    registrar.action<[unknown], unknown>({
      channel,
      handler: ({ event }, input) => handlers[key](input, event),
    });
  }
  registerHindsightMemoryIpc();
}
