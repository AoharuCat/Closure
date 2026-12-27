/**
 * Bounded creative-field projection. Formal landing uses the native occurrence,
 * immutable source basis, actual author grant and held project lock. Model flags
 * select no authority; post-write failures remain possible partial effects.
 */
import type { ToolHandler } from './types';
import { creativePreferencesSchema } from '@closure/shared-contracts';
import { applyNativeCreativeField } from './nativeCreativeFieldApply';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
import { getLogger } from '@closure/shell-core/logger';

/** updates allowlist（五轴 + 自由备注；字段级 set，undefined 不覆盖）。 */
const PREFERENCES_UPDATE_FIELDS = [
  'outline_depth',
  'arc_timing',
  'world_depth',
  'character_depth',
  'post_write_depth',
  'note',
] as const;

type PreferencesUpdates = Partial<Record<(typeof PREFERENCES_UPDATE_FIELDS)[number], unknown>>;

type PreferencesReadResult =
  | { status: 'absent'; prefs: Record<string, unknown> }
  | { status: 'ok'; prefs: Record<string, unknown> }
  | { status: 'corrupt'; reason: string };

/** Read the current creative_preferences（mirror readCreativeBriefBase 三态）。 */
async function readCreativePreferencesBase(projectDir: string): Promise<PreferencesReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, projectDir }, '[creative_preferences] loadProject threw');
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }

  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存创作偏好的增量编辑',
    };
  }

  const raw = doc.creative_preferences;
  if (raw == null) return { status: 'absent', prefs: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    getLogger().warn({ projectDir }, '[creative_preferences] field is malformed (non-object)');
    return {
      status: 'corrupt',
      reason:
        'creative_preferences 字段形态坏（非对象）；请先在项目设定文件中修复，再提交创作偏好编辑',
    };
  }
  return { status: 'ok', prefs: raw as Record<string, unknown> };
}

/**
 * fresh read + partial merge + full-object safeParse（trust-boundary 单源 helper，双档共用，
 * mirror computeMergedBrief）。
 */
async function computeMergedPreferences(
  projectDir: string,
  updates: PreferencesUpdates,
): Promise<
  | { ok: true; prefs: Record<string, unknown>; updatedFields: string[] }
  | { ok: false; message: string }
> {
  const readResult = await readCreativePreferencesBase(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `创作偏好更新被拒：${readResult.reason}。`,
    };
  }

  const merged: Record<string, unknown> = { ...readResult.prefs };
  const updatedFields: string[] = [];
  for (const field of PREFERENCES_UPDATE_FIELDS) {
    const value = updates[field];
    // CR-005（8.6 BMad CR）：trim 后空串视为未提供跳过——防空串静默清空既有 note（mirror
    // creativeBriefHandlers 同修；轴值是 enum 非空串，此守卫实际只触 note）。
    if (typeof value === 'string' && value.trim() === '') continue;
    if (value !== undefined) {
      merged[field] = value;
      updatedFields.push(field);
    }
  }

  const validated = creativePreferencesSchema.safeParse(merged);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const where = issue?.path?.[0];
    const origin =
      typeof where === 'string' && updatedFields.includes(where)
        ? '本次更新传入的值（五轴取值须为各自档位枚举之一，其中 post_write_depth 仅支持 full 或 adaptive）'
        : '盘上既有的创作偏好数据（非本次更新）——请先修复项目设定文件';
    return {
      ok: false,
      message:
        `创作偏好更新被拒：合并后的偏好数据校验失败（${where === undefined ? '?' : String(where)}：${issue?.message ?? '未知'}）。` +
        `出问题的部分是${origin}。`,
    };
  }
  return { ok: true, prefs: validated.data as Record<string, unknown>, updatedFields };
}

/** Current projections are retained; the native adapter owns formal persistence. */
export const creativePreferencesUpdateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  // CR-008 mirror：params null/undefined 头部归一守卫（never-throws 契约）。
  const p = (params ?? {}) as { updates?: unknown; autoApply?: unknown };
  const autoApply = p.autoApply === true;
  const rawUpdates = p.updates;
  const updates: PreferencesUpdates =
    rawUpdates && typeof rawUpdates === 'object' && !Array.isArray(rawUpdates)
      ? (rawUpdates as PreferencesUpdates)
      : {};

  // P16 mirror：allowlist 内无任何字段 = caller bug——友好 no-op 不产零变更 patch。
  const hasAnyField = PREFERENCES_UPDATE_FIELDS.some((f) => updates[f] !== undefined);
  if (!hasAnyField) {
    return {
      title: 'creative_preferences_update',
      output:
        '创作偏好更新已跳过：没有提供可更新字段。请在 updates 中至少提供 ' +
        `${PREFERENCES_UPDATE_FIELDS.join(' / ')} 之一。`,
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
    fieldLabel: 'creative_preferences_update',
  });
  if (!trackGuard.allowed) {
    return {
      title: 'creative_preferences_update',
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
    return applyNativeCreativeField(ctx, 'creative_preferences_update', async () => {
      const result = await computeMergedPreferences(projectDir, updates);
      if (!result.ok) return { ok: false, output: result.message };
      return {
        ok: true,
        data: result.prefs,
        output: `创作偏好已生效（本次更新：${result.updatedFields.join(', ')}）。`,
        metadata: {
          updatedFields: result.updatedFields,
          summary: `创作偏好 · ${result.updatedFields.join(', ')} 已更新`,
        },
      };
    });
  }

  // ── suggest 路径（默认）：只投影不落盘，返 field_patch envelope 人审（generic PatchReview 链）──
  const result = await computeMergedPreferences(projectDir, updates);
  if (!result.ok) {
    return { title: 'creative_preferences_update', output: result.message };
  }

  return {
    title: 'creative_preferences_update',
    output: `创作偏好更新已备好（本次更新：${result.updatedFields.join(', ')}）——默认会先呈现给作者，由作者决定是否采纳。`,
    metadata: {
      type: 'field_patch',
      field: 'creative_preferences',
      action: 'set',
      data: result.prefs,
    },
  };
};
