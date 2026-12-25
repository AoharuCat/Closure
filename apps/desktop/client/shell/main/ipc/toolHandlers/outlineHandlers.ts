/**
 * Outline tool handlers — outline_read, outline_update.
 *
 * outline_read returns the structured outline (outline_v2) from project.yaml,
 * parsed via local-bff's loadProject (single source of truth — the shell has
 * no direct yaml dependency).
 *
 * outline_update supports both:
 *   1. Incremental `actions: OutlineV2Action[]` mode (via `applyOutlineV2Actions`),
 *      preserving all existing phases, `story_units`, and phase-level metadata.
 *   2. Full/merged `outline` set mode, validated against `outlineV2Schema`
 *      (`outlinePhaseSchema` / `storyUnitSchema`) while carrying forward omitted
 *      on-disk `story_units` and Wave 7 phase fields so an incomplete payload
 *      never silently wipes existing meso-structure data.
 *
 * outline_update does NOT write directly to disk — it returns a `field_patch`
 * metadata envelope consumed by PatchReview UI or `applyWorkbenchDescription`.
 */
import type { ToolHandler } from './types';
import {
  applyOutlineV2Actions,
  collectAllStoryUnits,
  normalizeStoryUnitSixSteps,
  outlineV2ActionSchema,
  outlineV2Schema,
  type NativeReadContext,
  type OutlinePhase,
  type OutlineV2,
  type OutlineV2Action,
} from '@closure/shared-contracts';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { getLogger } from '@closure/shell-core/logger';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { resolveBoundedAuthorConstraint } from './authorReferenceRead';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  checkCreativeFieldWriteAllowedForTrack,
  collectProjectAdultIsolationScope,
  resolveCreativeFieldAllowAdult,
  valueContainsAdultSignal,
  type ProjectAdultIsolationScope,
} from './creativeFieldDualTrackGuard';

type OutlineReadResult =
  | { status: 'absent'; outline: undefined }
  | { status: 'ok'; outline: OutlineV2 }
  | { status: 'corrupt'; reason: string };

const PRESERVED_PHASE_M10_KEYS = [
  'plot_mode',
  'story_units',
  'map_location_refs',
  'protagonist_tier_identity',
  'map_transition_trigger',
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalize legacy/alias six-step keys on a raw story unit before Zod parsing
 * so canonical keys (`incident/desire/obstacle/solution/climax_twist/harvest_hook`)
 * are preserved and explicit `six_steps: null` is untouched.
 */
function normalizeRawStoryUnit(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  const hasSixStepsObject = isPlainRecord(raw.six_steps);
  const hasLegacyArcObject = isPlainRecord(raw.six_step_arc);
  if (!hasSixStepsObject && !hasLegacyArcObject) return raw;
  const normalized = normalizeStoryUnitSixSteps(raw);
  const { six_step_arc: _legacyArc, ...rest } = raw;
  return {
    ...rest,
    ...(normalized !== undefined
      ? { six_steps: normalized }
      : hasSixStepsObject
        ? { six_steps: {} }
        : {}),
  };
}

function normalizeRawStoryUnitList(rawList: unknown): unknown {
  if (!Array.isArray(rawList)) return rawList;
  return rawList.map(normalizeRawStoryUnit);
}

function normalizeRawPhase(rawPhase: unknown): unknown {
  if (!isPlainRecord(rawPhase)) return rawPhase;
  if (
    !Object.prototype.hasOwnProperty.call(rawPhase, 'story_units') ||
    rawPhase.story_units === undefined
  ) {
    return rawPhase;
  }
  return {
    ...rawPhase,
    story_units: normalizeRawStoryUnitList(rawPhase.story_units),
  };
}

function normalizeRawOutline(rawOutline: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...rawOutline };
  if (Array.isArray(rawOutline.phases)) {
    next.phases = rawOutline.phases.map(normalizeRawPhase);
  }
  if (
    Object.prototype.hasOwnProperty.call(rawOutline, 'story_units') &&
    rawOutline.story_units !== undefined
  ) {
    next.story_units = normalizeRawStoryUnitList(rawOutline.story_units);
  }
  return next;
}

function normalizeRawOutlineAction(rawAction: unknown): unknown {
  if (!isPlainRecord(rawAction)) return rawAction;
  switch (rawAction.op) {
    case 'add_phase':
      return { ...rawAction, phase: normalizeRawPhase(rawAction.phase) };
    case 'update_phase':
      return { ...rawAction, patch: normalizeRawPhase(rawAction.patch) };
    case 'add_story_unit':
    case 'upsert_story_unit':
      return { ...rawAction, unit: normalizeRawStoryUnit(rawAction.unit) };
    case 'update_story_unit': {
      if (!isPlainRecord(rawAction.patch)) return rawAction;
      const patch = rawAction.patch;
      if (isPlainRecord(patch.six_steps) || isPlainRecord(patch.six_step_arc)) {
        const normalized = normalizeStoryUnitSixSteps(patch);
        const { six_step_arc: _legacyArc, ...restPatch } = patch;
        return {
          ...rawAction,
          patch: {
            ...restPatch,
            ...(normalized !== undefined ? { six_steps: normalized } : {}),
          },
        };
      }
      return rawAction;
    }
    default:
      return rawAction;
  }
}

async function readOutlineV2Raw(projectDir: string): Promise<unknown> {
  try {
    const { loadProject } = await import('../../sync');
    const doc = loadProject(projectDir) as Record<string, unknown> | null;
    return doc?.outline_v2 ?? null;
  } catch {
    return null;
  }
}

async function readOutlineV2Checked(projectDir: string): Promise<OutlineReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, projectDir }, '[outline] loadProject threw');
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }

  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存大纲增量编辑',
    };
  }

  const raw = doc.outline_v2;
  if (raw == null) {
    return { status: 'absent', outline: undefined };
  }
  if (!isPlainRecord(raw)) {
    getLogger().warn({ projectDir }, '[outline] outline_v2 field is malformed (non-object)');
    return { status: 'corrupt', reason: 'outline_v2 字段形态坏（非对象）；请先修复项目设定文件' };
  }
  const normalized = normalizeRawOutline(raw);
  const validated = outlineV2Schema.safeParse(normalized);
  if (!validated.success) {
    getLogger().warn({ projectDir }, '[outline] outline_v2 field is schema-invalid');
    return { status: 'corrupt', reason: `大纲字段数据校验失败：${validated.error.message}` };
  }
  return { status: 'ok', outline: validated.data };
}

/**
 * Carry forward on-disk meso-structure (`story_units`, `opening_anchor`,
 * `ending_anchor`, and per-phase Wave 7 fields) whenever a full-set `outline`
 * payload omits them (`undefined`). Explicitly supplied values — including `[]`
 * — always win so intentional clears remain possible.
 */
function preserveOmittedMesoFields(
  incomingRaw: Record<string, unknown>,
  existing: OutlineV2 | undefined,
): Record<string, unknown> {
  if (!existing) return incomingRaw;

  const merged: Record<string, unknown> = { ...incomingRaw };

  if (merged.story_units === undefined && existing.story_units !== undefined) {
    merged.story_units = existing.story_units;
  }
  if (merged.opening_anchor === undefined && existing.opening_anchor !== undefined) {
    merged.opening_anchor = existing.opening_anchor;
  }
  if (merged.ending_anchor === undefined && existing.ending_anchor !== undefined) {
    merged.ending_anchor = existing.ending_anchor;
  }

  if (Array.isArray(merged.phases) && existing.phases.length > 0) {
    const existingById = new Map<string, OutlinePhase>(
      existing.phases.map((phase) => [phase.id, phase]),
    );
    merged.phases = merged.phases.map((rawPhase) => {
      if (!isPlainRecord(rawPhase) || typeof rawPhase.id !== 'string') return rawPhase;
      const prev = existingById.get(rawPhase.id);
      if (!prev) return rawPhase;
      const nextPhase: Record<string, unknown> = { ...rawPhase };
      for (const key of PRESERVED_PHASE_M10_KEYS) {
        if (nextPhase[key] === undefined && prev[key] !== undefined) {
          nextPhase[key] = prev[key];
        }
      }
      return nextPhase;
    });
  }

  return merged;
}

function parseRawActionsInput(rawActions: unknown): {
  provided: boolean;
  list: unknown[];
  invalidJson?: string;
} {
  if (rawActions === undefined) return { provided: false, list: [] };
  if (Array.isArray(rawActions)) return { provided: true, list: rawActions };
  if (typeof rawActions === 'string' && rawActions.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(rawActions.trim());
      if (Array.isArray(parsed)) return { provided: true, list: parsed };
    } catch (err) {
      return {
        provided: true,
        list: [],
        invalidJson: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { provided: true, list: [], invalidJson: 'actions 必须为操作数组' };
}

function extractExplicitEpisodeRefs(rec: Record<string, unknown>): string[] {
  const refs: string[] = [];
  for (const key of ['episodeId', 'episode_id', 'episode_ref']) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) refs.push(v.trim());
  }
  for (const key of ['episodeRefs', 'episode_refs', 'episode_ids', 'linked_episode_ids']) {
    const arr = rec[key];
    if (Array.isArray(arr)) {
      for (const v of arr) if (typeof v === 'string' && v.trim()) refs.push(v.trim());
    }
  }
  return refs;
}

function sanitizeOutlineForScope(
  rawOutline: unknown,
  projectDir: string,
  readContext: NativeReadContext | undefined,
): { outline: unknown; allowAdult: boolean; clipped: boolean } {
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  const stripAdultOnly = !allowAdult;
  const sanitizeOpts = { stripAuthorOnly: false, stripAdultOnly } as const;
  const adultEpisodeIds = stripAdultOnly
    ? collectAdultProjectEpisodeIds(projectDir)
    : new Set<string>();
  const boundedH = readContext?.h.kind === 'chapter-bounded' ? readContext.h : undefined;
  const bounded = boundedH !== undefined;
  const constraint = resolveBoundedAuthorConstraint(projectDir, readContext);
  const allowedEpisodeIds = boundedH
    ? new Set(
        (readContext?.presentationOrder?.orderedEpisodeIds ?? []).slice(
          0,
          Math.max(0, Math.floor(boundedH.targetOrdinal)) + 1,
        ),
      )
    : null;
  const maxEpisodes = boundedH ? Math.max(0, Math.floor(boundedH.targetOrdinal)) + 1 : Infinity;
  const maxEpIndex =
    constraint.bounded && constraint.maxEpisodeIndex !== undefined
      ? constraint.maxEpisodeIndex
      : maxEpisodes;

  if (!isPlainRecord(rawOutline)) {
    return {
      outline: stripAdultOnly ? pruneRestrictedJsonValue(rawOutline, sanitizeOpts) : rawOutline,
      allowAdult,
      clipped: bounded,
    };
  }

  const estimateEpisodesOf = (rec: Record<string, unknown>): number => {
    if (typeof rec.estimated_episodes === 'number' && rec.estimated_episodes > 0)
      return rec.estimated_episodes;
    if (Array.isArray(rec.story_units)) {
      let sum = 0;
      for (const u of rec.story_units) {
        if (
          isPlainRecord(u) &&
          typeof u.estimated_episodes === 'number' &&
          u.estimated_episodes > 0
        ) {
          sum += u.estimated_episodes;
        }
      }
      return sum;
    }
    return 0;
  };

  const sanitizeEpisodeRefArrays = (item: Record<string, unknown>): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...item };
    for (const key of ['episodeRefs', 'episode_refs', 'episode_ids', 'linked_episode_ids']) {
      if (!Array.isArray(copy[key])) continue;
      copy[key] = (copy[key] as unknown[]).filter((v) => {
        if (typeof v !== 'string') return true;
        const trimmed = v.trim();
        if (stripAdultOnly && adultEpisodeIds.has(trimmed)) return false;
        if (bounded && allowedEpisodeIds !== null && !allowedEpisodeIds.has(trimmed)) return false;
        return true;
      });
    }
    return copy;
  };

  const filterItemList = (
    items: unknown,
    enforceCumulative: boolean,
    sharedCursor?: { count: number },
  ): unknown[] => {
    if (!Array.isArray(items)) return [];
    const kept: unknown[] = [];
    const cursor = sharedCursor ?? { count: 0 };
    for (const rawItem of items) {
      if (!isPlainRecord(rawItem)) {
        if (!bounded)
          kept.push(stripAdultOnly ? pruneRestrictedJsonValue(rawItem, sanitizeOpts) : rawItem);
        continue;
      }
      if (stripAdultOnly && isRestrictedJsonRecord(rawItem, sanitizeOpts)) continue;
      const refs = extractExplicitEpisodeRefs(rawItem);
      if (stripAdultOnly && refs.length > 0 && refs.every((r) => adultEpisodeIds.has(r))) continue;
      const startEp =
        typeof rawItem.start_episode === 'number'
          ? rawItem.start_episode
          : typeof rawItem.episode_index === 'number'
            ? rawItem.episode_index
            : typeof rawItem.episodeIndex === 'number'
              ? rawItem.episodeIndex
              : undefined;
      const hasChildUnits = Array.isArray(rawItem.story_units) && rawItem.story_units.length > 0;
      const est = estimateEpisodesOf(rawItem);
      if (bounded && allowedEpisodeIds !== null) {
        if (refs.length > 0 && !refs.some((r) => allowedEpisodeIds.has(r))) continue;
        if (startEp !== undefined && startEp > maxEpIndex) continue;
        if (enforceCumulative && est > 0 && cursor.count >= maxEpisodes) continue;
        if (enforceCumulative && !hasChildUnits && est > 0) cursor.count += est;
      }
      const nextItem = sanitizeEpisodeRefArrays(rawItem);
      if (Array.isArray(nextItem.story_units)) {
        const cursorBefore = cursor.count;
        const filteredUnits = filterItemList(nextItem.story_units, enforceCumulative, cursor);
        if (hasChildUnits && filteredUnits.length === 0) continue;
        if (bounded && enforceCumulative && est > 0) {
          const delta = cursor.count - cursorBefore;
          if (delta < est) cursor.count += est - delta;
        }
        nextItem.story_units = filteredUnits;
      }
      kept.push(stripAdultOnly ? pruneRestrictedJsonValue(nextItem, sanitizeOpts) : nextItem);
    }
    return kept;
  };

  let out: Record<string, unknown> = { ...rawOutline };
  if (bounded) {
    delete out.ending_anchor;
    delete out.ending_direction;
    if (Array.isArray(out.major_turning_points)) {
      out.major_turning_points = out.major_turning_points
        .filter((tp) => {
          if (!isPlainRecord(tp)) return false;
          if (stripAdultOnly && isRestrictedJsonRecord(tp, sanitizeOpts)) return false;
          const refs = extractExplicitEpisodeRefs(tp);
          if (refs.length > 0)
            return refs.some((r) => allowedEpisodeIds!.has(r) && !adultEpisodeIds.has(r));
          const idx =
            typeof tp.episode_index === 'number'
              ? tp.episode_index
              : typeof tp.episodeIndex === 'number'
                ? tp.episodeIndex
                : undefined;
          return idx !== undefined && idx <= maxEpIndex;
        })
        .map((tp) => (isPlainRecord(tp) ? sanitizeEpisodeRefArrays(tp) : tp));
    }
  } else if (stripAdultOnly && Array.isArray(out.major_turning_points)) {
    out.major_turning_points = out.major_turning_points
      .filter((tp) => {
        if (!isPlainRecord(tp)) return true;
        if (isRestrictedJsonRecord(tp, sanitizeOpts)) return false;
        const refs = extractExplicitEpisodeRefs(tp);
        return !(refs.length > 0 && refs.every((r) => adultEpisodeIds.has(r)));
      })
      .map((tp) => (isPlainRecord(tp) ? sanitizeEpisodeRefArrays(tp) : tp));
  }
  if (Array.isArray(out.story_units)) out.story_units = filterItemList(out.story_units, true);
  if (Array.isArray(out.phases)) out.phases = filterItemList(out.phases, true);
  if (stripAdultOnly) out = pruneRestrictedJsonValue(out, sanitizeOpts);
  return { outline: out, allowAdult, clipped: bounded };
}

export const outlineReadHandler: ToolHandler = async ({ projectDir, readContext }) => {
  if (readContext) {
    if (readContext.h.kind === 'unavailable') {
      const rawReason = readContext.h.reason ?? 'unknown';
      const isSourceChanged = rawReason.includes('source-changed');
      return {
        title: 'outline_read',
        output: isSourceChanged
          ? '项目元数据已更新，当前阅读范围已作废；请调用 ask_author 重新确认阅读范围。'
          : `当前阅读范围不可用（${rawReason}）。请确认阅读范围后再查询大纲。`,
        metadata: {
          ok: false,
          reason: isSourceChanged
            ? 'read-context-unavailable:source-changed'
            : `read-context-unavailable:${rawReason}`,
          readContextStatus: 'unavailable',
        },
      };
    }
    if (readContext.pov.kind !== 'author') {
      return {
        title: 'outline_read',
        output: `当前视角为「${readContext.pov.kind}」，无权读取作者全知维度的总大纲（outline）。`,
        metadata: {
          ok: false,
          reason: 'author-plan-scope-required',
          readContextStatus: 'unavailable',
        },
      };
    }
  }
  const outline = await readOutlineV2Raw(projectDir);
  if (outline == null) {
    return { title: 'outline_read', output: '项目尚未建立大纲（outline 为空）。' };
  }
  const {
    outline: sanitized,
    allowAdult,
    clipped,
  } = sanitizeOutlineForScope(outline, projectDir, readContext);
  return {
    title: 'outline_read',
    output: JSON.stringify(sanitized, null, 2),
    metadata: { ok: true, allowAdult, clipped },
  };
};

function isOutlineRecordAdultRestricted(item: unknown, scope: ProjectAdultIsolationScope): boolean {
  if (!isPlainRecord(item)) return false;
  if (isRestrictedJsonRecord(item, { stripAuthorOnly: false, stripAdultOnly: true })) return true;
  if (valueContainsAdultSignal(item, scope.adultCustomCategoryIds)) return true;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (id && scope.adultPhaseIds.has(id)) return true;
  const refs = extractExplicitEpisodeRefs(item);
  if (refs.length > 0 && refs.every((r) => scope.adultEpisodeIds.has(r))) return true;
  if (Array.isArray(item.story_units) && item.story_units.length > 0) {
    if (item.story_units.every((u) => isOutlineRecordAdultRestricted(u, scope))) return true;
  }
  return false;
}

function mergePreservedHiddenAdultItems(
  incomingList: unknown[],
  existingList: readonly unknown[] | undefined,
  scope: ProjectAdultIsolationScope,
): unknown[] {
  if (!Array.isArray(existingList) || existingList.length === 0) return incomingList;
  const hiddenExisting = existingList.filter((item) => isOutlineRecordAdultRestricted(item, scope));
  if (hiddenExisting.length === 0) return incomingList;

  const incomingIds = new Set<string>();
  const incomingLabels = new Set<string>();
  for (const item of incomingList) {
    if (!isPlainRecord(item)) continue;
    if (typeof item.id === 'string' && item.id.trim()) incomingIds.add(item.id.trim());
    if (typeof item.label === 'string' && item.label.trim()) incomingLabels.add(item.label.trim());
  }

  const preserved = hiddenExisting.filter((item) => {
    if (!isPlainRecord(item)) return true;
    if (typeof item.id === 'string' && item.id.trim() && incomingIds.has(item.id.trim()))
      return false;
    if (
      typeof item.label === 'string' &&
      item.label.trim() &&
      incomingLabels.has(item.label.trim())
    )
      return false;
    return true;
  });
  return [...incomingList, ...preserved];
}

function preserveHiddenAdultOutlineEntries(
  merged: Record<string, unknown>,
  rawOnDisk: Record<string, unknown> | undefined,
  scope: ProjectAdultIsolationScope,
): Record<string, unknown> {
  if (!rawOnDisk) return merged;
  const next: Record<string, unknown> = { ...merged };

  if (Array.isArray(next.phases) && Array.isArray(rawOnDisk.phases)) {
    const existingPhaseById = new Map<string, Record<string, unknown>>();
    for (const p of rawOnDisk.phases) {
      if (isPlainRecord(p) && typeof p.id === 'string' && p.id.trim()) {
        existingPhaseById.set(p.id.trim(), p);
      }
    }
    const withPreservedPhaseUnits = next.phases.map((rawPhase) => {
      if (!isPlainRecord(rawPhase) || typeof rawPhase.id !== 'string') return rawPhase;
      const existingPhase = existingPhaseById.get(rawPhase.id.trim());
      if (!existingPhase || !Array.isArray(existingPhase.story_units)) return rawPhase;
      const incomingUnits = Array.isArray(rawPhase.story_units) ? rawPhase.story_units : [];
      const mergedUnits = mergePreservedHiddenAdultItems(
        incomingUnits,
        existingPhase.story_units,
        scope,
      );
      return mergedUnits.length !== incomingUnits.length
        ? { ...rawPhase, story_units: mergedUnits }
        : rawPhase;
    });
    next.phases = mergePreservedHiddenAdultItems(withPreservedPhaseUnits, rawOnDisk.phases, scope);
  }

  if (Array.isArray(rawOnDisk.story_units)) {
    const incomingTopUnits = Array.isArray(next.story_units) ? next.story_units : [];
    const mergedTopUnits = mergePreservedHiddenAdultItems(
      incomingTopUnits,
      rawOnDisk.story_units,
      scope,
    );
    if (mergedTopUnits.length > 0 || next.story_units !== undefined) {
      next.story_units = mergedTopUnits;
    }
  }

  if (Array.isArray(rawOnDisk.major_turning_points)) {
    const incomingTp = Array.isArray(next.major_turning_points) ? next.major_turning_points : [];
    const mergedTp = mergePreservedHiddenAdultItems(
      incomingTp,
      rawOnDisk.major_turning_points,
      scope,
    );
    if (mergedTp.length > 0 || next.major_turning_points !== undefined) {
      next.major_turning_points = mergedTp;
    }
  }

  return next;
}

export const outlineUpdateHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  const p = (params ?? {}) as { outline?: unknown; actions?: unknown };
  const hasOutline = p.outline !== undefined;
  const actionsInput = parseRawActionsInput(p.actions);

  if (hasOutline && actionsInput.provided) {
    return {
      title: 'outline_update',
      output: '大纲更新被拒：不能同时传入全量 outline 与增量 actions，请二选一提交。',
    };
  }

  const allowAdult = resolveCreativeFieldAllowAdult(projectDir, readContext);
  let rawProjectDoc: Record<string, unknown> | null = null;
  try {
    const { loadProject } = await import('../../sync');
    rawProjectDoc = (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    rawProjectDoc = null;
  }

  // ── Mode 1: Incremental `actions: OutlineV2Action[]` via `applyOutlineV2Actions` ──
  if (actionsInput.provided) {
    if (actionsInput.invalidJson) {
      return {
        title: 'outline_update',
        output: `大纲更新被拒：actions 格式无效（${actionsInput.invalidJson}）。`,
      };
    }
    if (actionsInput.list.length === 0) {
      return {
        title: 'outline_update',
        output:
          '大纲更新已跳过：actions 操作列表为空。请至少提供一条操作（set_meta / add_phase / update_phase / remove_phase / add_story_unit / upsert_story_unit / update_story_unit / remove_story_unit）。',
      };
    }

    let actions: OutlineV2Action[];
    try {
      actions = actionsInput.list.map((rawAction) =>
        outlineV2ActionSchema.parse(normalizeRawOutlineAction(rawAction)),
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        title: 'outline_update',
        output: `大纲更新被拒：操作格式无效（${reason}）。`,
      };
    }

    if (!allowAdult) {
      const scope = collectProjectAdultIsolationScope(projectDir, rawProjectDoc);
      const hiddenOutlineIds = new Set<string>();
      const rawOutline = isPlainRecord(rawProjectDoc?.outline_v2)
        ? rawProjectDoc.outline_v2
        : undefined;
      if (rawOutline) {
        for (const phase of Array.isArray(rawOutline.phases) ? rawOutline.phases : []) {
          if (isPlainRecord(phase)) {
            const pid = typeof phase.id === 'string' ? phase.id.trim() : '';
            if (isOutlineRecordAdultRestricted(phase, scope) && pid) hiddenOutlineIds.add(pid);
            for (const unit of Array.isArray(phase.story_units) ? phase.story_units : []) {
              if (isPlainRecord(unit) && isOutlineRecordAdultRestricted(unit, scope)) {
                const uid = typeof unit.id === 'string' ? unit.id.trim() : '';
                if (uid) hiddenOutlineIds.add(uid);
              }
            }
          }
        }
        for (const unit of Array.isArray(rawOutline.story_units) ? rawOutline.story_units : []) {
          if (isPlainRecord(unit) && isOutlineRecordAdultRestricted(unit, scope)) {
            const uid = typeof unit.id === 'string' ? unit.id.trim() : '';
            if (uid) hiddenOutlineIds.add(uid);
          }
        }
      }
      const actionTargetIds = actions.flatMap((a) => {
        const rec = a as unknown as Record<string, unknown>;
        return [
          typeof rec.phaseId === 'string' ? rec.phaseId : undefined,
          typeof rec.unitId === 'string' ? rec.unitId : undefined,
          typeof rec.storyUnitId === 'string' ? rec.storyUnitId : undefined,
          isPlainRecord(rec.phase) && typeof rec.phase.id === 'string' ? rec.phase.id : undefined,
          isPlainRecord(rec.unit) && typeof rec.unit.id === 'string' ? rec.unit.id : undefined,
          isPlainRecord(rec.storyUnit) && typeof rec.storyUnit.id === 'string'
            ? rec.storyUnit.id
            : undefined,
        ].filter((v): v is string => Boolean(v));
      });
      if (actionTargetIds.some((id) => hiddenOutlineIds.has(id))) {
        return {
          title: 'outline_update',
          output: '大纲更新被双轨安全策略拒绝：目标阶段或故事单元不在当前全龄/公开轨可见范围内。',
          isError: true,
          metadata: { ok: false, applied: false, reason: 'dual-track-isolated' },
        };
      }
      const guard = checkCreativeFieldWriteAllowedForTrack({
        projectDir,
        doc: rawProjectDoc,
        payload: actions,
        targetIds: actionTargetIds,
        allowAdultOverride: false,
        fieldLabel: 'outline_update',
      });
      if (!guard.allowed) {
        return {
          title: 'outline_update',
          output: guard.message!,
          isError: true,
          metadata: { ok: false, applied: false, reason: guard.reason },
        };
      }
    }

    const existing = await readOutlineV2Checked(projectDir);
    if (existing.status === 'corrupt') {
      return {
        title: 'outline_update',
        output: `大纲更新被拒：${existing.reason}。`,
      };
    }

    const projected = applyOutlineV2Actions(existing.outline, actions);
    const validated = outlineV2Schema.safeParse(projected);
    if (!validated.success) {
      return {
        title: 'outline_update',
        output: `大纲更新被拒：增量投影后的大纲校验失败（${validated.error.message}）。`,
      };
    }

    const phaseCount = validated.data.phases.length;
    const storyUnitCount = collectAllStoryUnits(validated.data).length;
    const unitSummary = storyUnitCount > 0 ? `、${storyUnitCount} 个小故事单元` : '';
    return {
      title: 'outline_update',
      output: `大纲增量更新已备好（${actions.length} 项操作 → 共 ${phaseCount} 个阶段${unitSummary}）。请在大纲面板审阅——确认后写入项目设定。`,
      metadata: {
        type: 'field_patch',
        field: 'outline',
        action: 'set',
        data: validated.data,
        mode: 'actions',
        actionCount: actions.length,
        phaseCount,
        storyUnitCount,
      },
    };
  }

  // ── Mode 2: Full/merged `outline` set (schema-validated + preserves omitted meso fields) ──
  if (!hasOutline) {
    return {
      title: 'outline_update',
      output: '大纲更新已跳过：未提供 outline 全量对象或 actions 增量操作列表。',
    };
  }
  if (!isPlainRecord(p.outline)) {
    return {
      title: 'outline_update',
      output: '大纲更新被拒：outline 必须为结构化对象。',
    };
  }

  if (!allowAdult) {
    const guard = checkCreativeFieldWriteAllowedForTrack({
      projectDir,
      doc: rawProjectDoc,
      payload: p.outline,
      allowAdultOverride: false,
      fieldLabel: 'outline_update',
    });
    if (!guard.allowed) {
      return {
        title: 'outline_update',
        output: guard.message!,
        isError: true,
        metadata: { ok: false, applied: false, reason: guard.reason },
      };
    }
  }

  // Best-effort read of existing on-disk outline_v2 to preserve omitted story_units & phase metadata.
  let existingOutline: OutlineV2 | undefined;
  const rawOnDisk = await readOutlineV2Raw(projectDir);
  if (isPlainRecord(rawOnDisk)) {
    const parsedOnDisk = outlineV2Schema.safeParse(normalizeRawOutline(rawOnDisk));
    if (parsedOnDisk.success) {
      existingOutline = parsedOnDisk.data;
    }
  }

  const normalizedIncoming = normalizeRawOutline(p.outline);
  let merged = preserveOmittedMesoFields(normalizedIncoming, existingOutline);
  if (!allowAdult && isPlainRecord(rawOnDisk)) {
    const adultScope = collectProjectAdultIsolationScope(projectDir, rawProjectDoc);
    merged = preserveHiddenAdultOutlineEntries(merged, rawOnDisk, adultScope);
  }
  const validated = outlineV2Schema.safeParse(merged);
  if (!validated.success) {
    return {
      title: 'outline_update',
      output: `大纲更新被拒：大纲结构校验失败（${validated.error.message}）。`,
    };
  }

  const phaseCount = validated.data.phases.length;
  const storyUnitCount = collectAllStoryUnits(validated.data).length;
  const unitSummary = storyUnitCount > 0 ? `、${storyUnitCount} 个小故事单元` : '';
  return {
    title: 'outline_update',
    output: `大纲更新已备好（共 ${phaseCount} 个阶段${unitSummary}）。请在大纲面板审阅——确认后写入项目设定。`,
    metadata: {
      type: 'field_patch',
      field: 'outline',
      action: 'set',
      data: validated.data,
      mode: 'set',
      phaseCount,
      storyUnitCount,
    },
  };
};
