/**
 * Bounded creative-field projection. Formal landing uses the native occurrence,
 * immutable source basis, actual author grant and held project lock. Model flags
 * select no authority; post-write failures remain possible partial effects.
 */
import type { ToolHandler } from './types';
import {
  creativeBriefSchema,
  inferCreativePhilosophyCandidates,
  type CreativePhilosophy,
  type CreativePhilosophyDetectionCandidate,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { applyNativeCreativeField } from './nativeCreativeFieldApply';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { getLogger } from '@closure/shell-core/logger';

/**
 * 本工具的 updates allowlist（字段级 set 语义；undefined 不覆盖）。
 * - world_constitution 不在内（归 genre_contract_update 领地）；
 * - commitments（e9-followup D-B1）与 genre_tags（Wave U3：对齐 PreWriteReadinessValve 建议工具）已入列；
 * - Wave 8 P0-02：放行 core_selling_point / reader_desire_substitute / primary_plot_modes
 *   与真源 creativeBriefSchema 已纳入的 plot_ruler_profile / structure_strictness。
 */
const BRIEF_UPDATE_FIELDS = [
  'genre',
  'genre_tags',
  'theme',
  'tone',
  'audience',
  'length',
  'structure_pattern',
  'narrative_perspective',
  'rawRequirement',
  'taboos',
  'userConstraints',
  'commitments',
  'emotion_arc_template',
  'shuangdian_preferences',
  'power_system_type',
  'core_selling_point',
  'reader_desire_substitute',
  'primary_plot_modes',
  'plot_ruler_profile',
  'structure_strictness',
  'selling_point_keywords',
  'creative_philosophy',
  'author_taste_profile',
  'commitment_revisions',
] as const;

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

const AUTHOR_PLAN_BRIEF_FIELDS = [
  'author_taste_profile',
  'commitment_revisions',
  'creative_philosophy',
  'plot_ruler_profile',
  'structure_strictness',
  'selling_point_keywords',
  'primary_plot_modes',
  'reader_desire_substitute',
  'core_selling_point',
  'shuangdian_preferences',
  'emotion_arc_template',
  'commitments',
  'taboos',
  'userConstraints',
] as const;

function stripAdultItemsFromArray(items: unknown): unknown {
  if (!Array.isArray(items)) return items;
  return items.filter(
    (item) =>
      !(
        isPlainObject(item) &&
        (item.ratingScope === 'adult_only' || isRestrictedJsonRecord(item, ADULT_PRUNE_OPTS))
      ),
  );
}

/**
 * Sanitizes a `creative_brief` projection for read callers:
 * - `!allowAdult`: silently drops `adult_only` items from `obsessions`, `structuredTaboos`,
 *   and `commitment_revisions` (zero existence leak), plus prunes restricted JSON blocks.
 * - `readContext.pov.kind !== 'author'`: strips author-plan fields to prevent spoiler leakage.
 */
export function sanitizeCreativeBriefForReadContext(
  brief: Record<string, unknown>,
  opts: { allowAdult: boolean; readContext?: NativeReadContext },
): Record<string, unknown> {
  let out: Record<string, unknown> = { ...brief };
  if (!opts.allowAdult) {
    if (isPlainObject(out.author_taste_profile)) {
      const taste: Record<string, unknown> = { ...out.author_taste_profile };
      if ('obsessions' in taste) taste.obsessions = stripAdultItemsFromArray(taste.obsessions);
      if ('structuredTaboos' in taste) {
        taste.structuredTaboos = stripAdultItemsFromArray(taste.structuredTaboos);
      }
      out.author_taste_profile = taste;
    }
    if ('commitment_revisions' in out) {
      out.commitment_revisions = stripAdultItemsFromArray(out.commitment_revisions);
    }
    out = pruneRestrictedJsonValue(out, ADULT_PRUNE_OPTS);
  }
  if (opts.readContext && opts.readContext.pov.kind !== 'author') {
    for (const key of AUTHOR_PLAN_BRIEF_FIELDS) {
      delete out[key];
    }
  }
  return out;
}

/** genre_contract_update 领地字段——updates 混入时忽略 + 路由提示（防双写通道）。commitments 与 genre_tags 已入 BRIEF_UPDATE_FIELDS，此处仅留 world_constitution。 */
const GENRE_CONTRACT_FIELDS = ['world_constitution'] as const;

type BriefUpdates = Partial<Record<(typeof BRIEF_UPDATE_FIELDS)[number], unknown>>;

type BriefReadResult =
  | { status: 'absent'; brief: Record<string, unknown> }
  | { status: 'ok'; brief: Record<string, unknown> }
  | { status: 'corrupt'; reason: string };

/**
 * Read the current creative_brief（mirror readAssetCards 三态）：`absent` = project 可载但
 * 无 creative_brief 字段（合法空——{} + rawRequirement:'' 兜底起步是正确 merge 基底）；
 * `corrupt` = loadProject 返 null（整文档坏/缺）或字段整体非对象——拒绝增量 merge（否则
 * envelope accept 会 action:'set' 覆盖真实不可读数据）。
 */
async function readCreativeBriefBase(projectDir: string): Promise<BriefReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, projectDir }, '[creative_brief] loadProject threw');
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }

  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存创作简报的增量编辑',
    };
  }

  const raw = doc.creative_brief;
  if (raw == null) return { status: 'absent', brief: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    getLogger().warn({ projectDir }, '[creative_brief] field is malformed (non-object)');
    return {
      status: 'corrupt',
      reason: 'creative_brief 字段形态坏（非对象）；请先在项目设定文件中修复，再提交创作简报编辑',
    };
  }
  return { status: 'ok', brief: raw as Record<string, unknown> };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Non-intrusively detect philosophy candidates when brief lacks author-confirmed archetypes (Wave 21A). */
export function detectUnconfirmedBriefPhilosophyCandidates(
  brief: Record<string, unknown>,
): CreativePhilosophyDetectionCandidate[] {
  const phil = isPlainObject(brief.creative_philosophy)
    ? (brief.creative_philosophy as CreativePhilosophy)
    : undefined;
  const hasConfirmedArchetypes =
    Array.isArray(phil?.archetypes) && phil.archetypes.length > 0 && phil.authorConfirmed !== false;
  if (hasConfirmedArchetypes) return [];
  return inferCreativePhilosophyCandidates({
    rawColloquialSeed:
      typeof phil?.rawColloquialSeed === 'string' ? phil.rawColloquialSeed : undefined,
    premise: typeof brief.rawRequirement === 'string' ? brief.rawRequirement : undefined,
    logline: typeof brief.core_selling_point === 'string' ? brief.core_selling_point : undefined,
    synopsis: typeof brief.theme === 'string' ? brief.theme : undefined,
  });
}

/**
 * fresh read + partial merge + full-object safeParse（trust-boundary，单源 helper 双档共用）。
 * undefined 字段不覆盖；rawRequirement 必填兜底（既有 string 保真，非 string/缺省 → ''，
 * mirror genreContractHandlers:142）。
 */
async function computeMergedBrief(
  projectDir: string,
  updates: BriefUpdates,
): Promise<
  | { ok: true; brief: Record<string, unknown>; updatedFields: string[] }
  | { ok: false; message: string }
> {
  const readResult = await readCreativeBriefBase(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `创作简报更新被拒：${readResult.reason}。`,
    };
  }

  // rawRequirement 是 creativeBriefSchema 唯一 required 字段——保真 / 兜底空串。
  const existing = readResult.brief;
  const merged: Record<string, unknown> = {
    ...existing,
    rawRequirement: typeof existing.rawRequirement === 'string' ? existing.rawRequirement : '',
  };
  const updatedFields: string[] = [];
  for (const field of BRIEF_UPDATE_FIELDS) {
    const value = updates[field];
    // CR-005（8.6 BMad CR）：trim 后空串视为未提供跳过——防 LLM/宽松 provider 的空串静默清空既有
    // 字段（rawRequirement 等无 min(1) 门，灵感原文被 '' 覆盖即丢）。数组字段语义不变：显式 [] =
    // 合法的「清空列表」（taboos/userConstraints/commitments——与 genre 通道 intentional clear 一致）。
    if (typeof value === 'string' && value.trim() === '') continue;
    if (value !== undefined) {
      if (
        field === 'creative_philosophy' &&
        isPlainObject(existing.creative_philosophy) &&
        isPlainObject(value)
      ) {
        const existingPhil = existing.creative_philosophy;
        const nextTriage =
          isPlainObject(existingPhil.triageNotes) || isPlainObject(value.triageNotes)
            ? {
                ...(isPlainObject(existingPhil.triageNotes) ? existingPhil.triageNotes : {}),
                ...(isPlainObject(value.triageNotes) ? value.triageNotes : {}),
              }
            : undefined;
        merged[field] = {
          ...existingPhil,
          ...value,
          ...(nextTriage !== undefined ? { triageNotes: nextTriage } : {}),
        };
      } else if (
        field === 'author_taste_profile' &&
        isPlainObject(existing.author_taste_profile) &&
        isPlainObject(value)
      ) {
        merged[field] = {
          ...existing.author_taste_profile,
          ...value,
        };
      } else {
        merged[field] = value;
      }
      updatedFields.push(field);
    }
  }

  // 全量校验（belt-and-suspenders）：直接消费真源 creativeBriefSchema，拦本次坏值 + 盘上既有坏数据。
  const validated = creativeBriefSchema.safeParse(merged);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const where = issue?.path?.[0];
    const origin =
      typeof where === 'string' && updatedFields.includes(where)
        ? '本次更新传入的值'
        : '盘上既有的创作简报数据（非本次更新）——请先修复项目设定文件';
    return {
      ok: false,
      message:
        `创作简报更新被拒：合并后的简报数据校验失败（${where === undefined ? '?' : String(where)}：${issue?.message ?? '未知'}）。` +
        `出问题的部分是${origin}。`,
    };
  }

  return { ok: true, brief: validated.data as Record<string, unknown>, updatedFields };
}

/** 挑出 updates 里的 genre-contract 领地字段（忽略 + 路由提示用）。 */
function findGenreContractKeys(updates: Record<string, unknown>): string[] {
  return GENRE_CONTRACT_FIELDS.filter((k) => updates[k] !== undefined);
}

/** Current projections are retained; the native adapter owns formal persistence. */
export const creativeBriefUpdateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  // CR-008 mirror：宽松 provider / 畸形 arguments 可送达 null/undefined params——头部归一守卫。
  const p = (params ?? {}) as { updates?: unknown; autoApply?: unknown };
  const autoApply = p.autoApply === true;
  const rawUpdates = p.updates;
  const updatesObj =
    rawUpdates && typeof rawUpdates === 'object' && !Array.isArray(rawUpdates)
      ? (rawUpdates as Record<string, unknown>)
      : {};
  const updates: BriefUpdates = updatesObj;

  const genreContractKeys = findGenreContractKeys(updatesObj);
  const routingNote =
    genreContractKeys.length > 0
      ? ` 注意：${genreContractKeys.join(' / ')} 属于 genre_contract_update 工具的领地（世界规则种子），本次已忽略——请改用该工具提交。`
      : '';

  // P16 mirror：allowlist 内无任何字段 = caller bug——友好 no-op 不产零变更 patch。
  const hasAnyField = BRIEF_UPDATE_FIELDS.some((f) => updates[f] !== undefined);
  if (!hasAnyField) {
    return {
      title: 'creative_brief_update',
      output:
        '创作简报更新已跳过：没有提供可更新字段。请在 updates 中至少提供 ' +
        `${BRIEF_UPDATE_FIELDS.join(' / ')} 之一。${routingNote}`,
      ...(autoApply
        ? {
            metadata: {
              ok: false,
              applied: false,
              reason: 'no_change',
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          }
        : {}),
    };
  }

  const trackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: null,
    payload: updates,
    readContext: ctx.readContext,
    checkPayloadReferencedIds: false,
    fieldLabel: 'creative_brief_update',
  });
  if (!trackGuard.allowed) {
    return {
      title: 'creative_brief_update',
      output: trackGuard.message!,
      isError: true,
      metadata: {
        ok: false,
        applied: false,
        reason: trackGuard.reason,
        ...(autoApply ? { nativeLeafDisposition: { status: 'failed-no-effect' } } : {}),
      },
    };
  }

  // Native formal landing; the central shell path selects this branch after authorization.
  if (autoApply) {
    return applyNativeCreativeField(ctx, 'creative_brief_update', async () => {
      const result = await computeMergedBrief(projectDir, updates);
      if (!result.ok) return { ok: false, output: result.message };
      const detectedPhilosophyCandidates = detectUnconfirmedBriefPhilosophyCandidates(result.brief);
      return {
        ok: true,
        data: result.brief,
        output: `创作简报已生效（本次更新字段：${result.updatedFields.join(', ')}）。${routingNote}`,
        metadata: {
          updatedFields: result.updatedFields,
          summary: `创作简报 · ${result.updatedFields.join(', ')} 已更新`,
          ...(detectedPhilosophyCandidates.length > 0 ? { detectedPhilosophyCandidates } : {}),
        },
      };
    });
  }

  // ── suggest 路径（默认）：只投影不落盘，返 field_patch envelope 人审 ──
  const result = await computeMergedBrief(projectDir, updates);
  if (!result.ok) {
    return { title: 'creative_brief_update', output: result.message };
  }

  const detectedPhilosophyCandidates = detectUnconfirmedBriefPhilosophyCandidates(result.brief);
  const safeBrief = sanitizeCreativeBriefForReadContext(result.brief, {
    allowAdult: trackGuard.allowAdult,
    readContext: ctx.readContext,
  });
  return {
    title: 'creative_brief_update',
    output:
      `创作简报更新已备好（本次更新字段：${result.updatedFields.join(', ')}）——默认会先呈现给作者，由作者决定是否采纳。` +
      routingNote,
    metadata: {
      type: 'field_patch',
      field: 'creative_brief',
      action: 'set',
      data: safeBrief,
      ...(detectedPhilosophyCandidates.length > 0 ? { detectedPhilosophyCandidates } : {}),
    },
  };
};
