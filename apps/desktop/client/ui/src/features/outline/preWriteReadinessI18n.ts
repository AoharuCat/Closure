import type { PreWriteFailedCheck, PreWriteReadinessIpcResult } from '@closure/shared-contracts';

export type PreWriteT = (key: string, vars?: Record<string, string | number>) => string;

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function asNumberArray(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
    : [];
}

function asIncompleteCharacterList(
  value: unknown,
): Array<{ characterId: string; characterName?: string; missingAnchors: string[] }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ characterId: string; characterName?: string; missingAnchors: string[] }> = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.characterId !== 'string' || !rec.characterId.trim()) continue;
    const characterName =
      typeof rec.characterName === 'string' && rec.characterName.trim().length > 0
        ? rec.characterName.trim()
        : undefined;
    out.push({
      characterId: rec.characterId.trim(),
      ...(characterName ? { characterName } : {}),
      missingAnchors: asStringArray(rec.missingAnchors),
    });
  }
  return out;
}

const SIMPLE_CHECK_SUMMARY_KEY: Record<string, string> = {
  'project.document_readable': 'outlinePage.readinessValve.checkSummary.project_document_readable',
  'input.valid': 'outlinePage.readinessValve.checkSummary.input_valid',
  'project.safe_path': 'outlinePage.readinessValve.checkSummary.project_safe_path',
  'foundation.text_model_configured':
    'outlinePage.readinessValve.check_foundation_text_model_configured',
  'foundation.creative_brief_core':
    'outlinePage.readinessValve.checkSummary.foundation_creative_brief_core',
  'foundation.protagonist_card':
    'outlinePage.readinessValve.checkSummary.foundation_protagonist_card',
  'foundation.writing_rules_initialized':
    'outlinePage.readinessValve.checkSummary.foundation_writing_rules_initialized',
  'foundation.writing_style_established':
    'outlinePage.readinessValve.checkSummary.foundation_writing_style_established',
  'plot.outline_core': 'outlinePage.readinessValve.checkSummary.plot_outline_core',
  'plot.volume_phase_goal': 'outlinePage.readinessValve.checkSummary.plot_volume_phase_goal',
  'plot.current_episode_substantive':
    'outlinePage.readinessValve.checkSummary.plot_current_episode_substantive',
  'plot.episode_scenes': 'outlinePage.readinessValve.checkSummary.plot_episode_scenes',
  'plot.chapter_brief_goal': 'outlinePage.readinessValve.checkSummary.plot_chapter_brief_goal',
  'plot.outline_mirror_fresh': 'outlinePage.readinessValve.checkSummary.plot_outline_mirror_fresh',
};

const SIMPLE_AUTHOR_HINT_KEY: Record<string, string> = {
  'project.document_readable': 'outlinePage.readinessValve.authorHint.project_document_readable',
  'foundation.text_model_configured':
    'outlinePage.readinessValve.authorHint.foundation_text_model_configured',
  'foundation.creative_brief_core':
    'outlinePage.readinessValve.authorHint.foundation_creative_brief_core',
  'foundation.protagonist_card':
    'outlinePage.readinessValve.authorHint.foundation_protagonist_card',
  'foundation.writing_style_established':
    'outlinePage.readinessValve.authorHint.foundation_writing_style_established',
  'plot.outline_core': 'outlinePage.readinessValve.authorHint.plot_outline_core',
  'plot.volume_phase_goal': 'outlinePage.readinessValve.authorHint.plot_volume_phase_goal',
  'plot.episode_scenes': 'outlinePage.readinessValve.authorHint.plot_episode_scenes',
  'entity.sa_character_completeness':
    'outlinePage.readinessValve.authorHint.entity_sa_character_completeness',
  'decisions.open_story_decisions':
    'outlinePage.readinessValve.authorHint.decisions_open_story_decisions',
  'decisions.pending_workbench_drafts':
    'outlinePage.readinessValve.authorHint.decisions_pending_workbench_drafts',
};

function resolveIfPresent(
  t: PreWriteT,
  key: string,
  vars?: Record<string, string | number>,
): string | null {
  const rendered = t(key, vars);
  return rendered !== key ? rendered : null;
}

/**
 * Localizes the top-level readiness valve summary from structured counts across all 10 locales.
 */
export function formatPreWriteResultSummary(
  result: Pick<PreWriteReadinessIpcResult, 'passed' | 'summaryZh'>,
  ctx: {
    chapterNumber: number;
    totalFailed: number;
    autoCount: number;
    authorCount: number;
  },
  t: PreWriteT,
): string {
  if (result.passed || ctx.totalFailed === 0) {
    return (
      resolveIfPresent(t, 'outlinePage.readinessValve.resultSummaryPassed', {
        chapter: ctx.chapterNumber,
      }) ?? result.summaryZh
    );
  }
  return (
    resolveIfPresent(t, 'outlinePage.readinessValve.resultSummaryBlocked', {
      total: ctx.totalFailed,
      auto: ctx.autoCount,
      author: ctx.authorCount,
    }) ?? result.summaryZh
  );
}

/**
 * Localizes a failed pre-write valve check by its structured `checkId`, `details`, and
 * `suggestedTools`, falling back to `humanizeFallback(check.summaryZh)` only for unknown IDs.
 */
export function formatPreWriteCheckSummary(
  check: PreWriteFailedCheck,
  ctx: {
    chapterNumber?: number | null;
    humanizeFallback: (raw: string) => string;
  },
  t: PreWriteT,
): string {
  const simpleKey = SIMPLE_CHECK_SUMMARY_KEY[check.checkId];
  if (simpleKey) {
    const resolved = resolveIfPresent(t, simpleKey);
    if (resolved) return resolved;
  }

  const details =
    check.details && typeof check.details === 'object'
      ? (check.details as Record<string, unknown>)
      : undefined;
  const listSep = resolveIfPresent(t, 'outlinePage.readinessValve.listSeparator') ?? ', ';
  const clauseSep = resolveIfPresent(t, 'outlinePage.readinessValve.clauseSeparator') ?? '; ';

  switch (check.checkId) {
    case 'entity.scene_dangling_refs': {
      const refs = asStringArray(details?.danglingRefs);
      if (refs.length > 0) {
        return (
          resolveIfPresent(
            t,
            'outlinePage.readinessValve.checkSummary.entity_scene_dangling_refs_with_list',
            { count: refs.length, refs: refs.join(listSep) },
          ) ?? ctx.humanizeFallback(check.summaryZh)
        );
      }
      return (
        resolveIfPresent(t, 'outlinePage.readinessValve.checkSummary.entity_scene_dangling_refs') ??
        ctx.humanizeFallback(check.summaryZh)
      );
    }

    case 'entity.sa_character_completeness': {
      const missingKeyChars = asStringArray(details?.missingKeyChars);
      const incompleteChars = asIncompleteCharacterList(details?.incompleteCharacters);
      const parts: string[] = [];
      if (missingKeyChars.length > 0) {
        const seg = resolveIfPresent(
          t,
          'outlinePage.readinessValve.checkSummary.entity_sa_missing_chars',
          { chars: missingKeyChars.join(listSep) },
        );
        if (seg) parts.push(seg);
      }
      if (incompleteChars.length > 0) {
        const items = incompleteChars
          .map((entry) => {
            const displayName = entry.characterName?.trim() || entry.characterId;
            return (
              resolveIfPresent(
                t,
                'outlinePage.readinessValve.checkSummary.entity_sa_incomplete_entry',
                { name: displayName, count: Math.max(1, entry.missingAnchors.length) },
              ) ?? `${displayName} (${entry.missingAnchors.length})`
            );
          })
          .join(listSep);
        const seg = resolveIfPresent(
          t,
          'outlinePage.readinessValve.checkSummary.entity_sa_incomplete_chars',
          { items },
        );
        if (seg) parts.push(seg);
      }
      if (parts.length > 0) {
        return parts.join(clauseSep);
      }
      return (
        resolveIfPresent(
          t,
          'outlinePage.readinessValve.checkSummary.entity_sa_character_completeness',
        ) ?? ctx.humanizeFallback(check.summaryZh)
      );
    }

    case 'entity.atlas_spatial_anchors': {
      if (details?.workspaceInitialized === false) {
        return (
          resolveIfPresent(
            t,
            'outlinePage.readinessValve.checkSummary.entity_atlas_uninitialized',
          ) ?? ctx.humanizeFallback(check.summaryZh)
        );
      }
      const unbound = asStringArray(details?.unboundLocations);
      if (unbound.length > 0) {
        return (
          resolveIfPresent(
            t,
            'outlinePage.readinessValve.checkSummary.entity_atlas_unbound_locations',
            { locations: unbound.join(listSep) },
          ) ?? ctx.humanizeFallback(check.summaryZh)
        );
      }
      return (
        resolveIfPresent(
          t,
          'outlinePage.readinessValve.checkSummary.entity_atlas_spatial_anchors',
        ) ?? ctx.humanizeFallback(check.summaryZh)
      );
    }

    case 'world.system_panel_ready': {
      const usesSystem = [
        'world_table_define',
        'world_table_mutate',
        'world_custom_table_update',
      ].some((id) => (check.suggestedTools ?? []).includes(id));
      const key = usesSystem
        ? 'outlinePage.readinessValve.checkSummary.world_system_panel_ready'
        : 'outlinePage.readinessValve.checkSummary.world_golden_finger_ready';
      return resolveIfPresent(t, key) ?? ctx.humanizeFallback(check.summaryZh);
    }

    case 'world.previous_chapter_landed': {
      if (typeof ctx.chapterNumber === 'number' && ctx.chapterNumber > 1) {
        return (
          resolveIfPresent(
            t,
            'outlinePage.readinessValve.checkSummary.world_previous_chapter_landed_num',
            { prev: ctx.chapterNumber - 1, current: ctx.chapterNumber },
          ) ?? ctx.humanizeFallback(check.summaryZh)
        );
      }
      return (
        resolveIfPresent(
          t,
          'outlinePage.readinessValve.checkSummary.world_previous_chapter_landed',
        ) ?? ctx.humanizeFallback(check.summaryZh)
      );
    }

    case 'world.prior_chapters_derived_fresh': {
      const staleChapters = asNumberArray(details?.staleChapters).map(
        (num) =>
          resolveIfPresent(t, 'outlinePage.readinessValve.chapterNumLabel', { num }) ?? `#${num}`,
      );
      const staleSummaryIds = asStringArray(details?.staleSummaryIds);
      const staleWorldIds = asStringArray(details?.staleWorldIds);
      const allItems = [...staleChapters, ...staleSummaryIds, ...staleWorldIds];
      if (allItems.length > 0) {
        return (
          resolveIfPresent(
            t,
            'outlinePage.readinessValve.checkSummary.world_prior_chapters_derived_fresh_with_list',
            { items: allItems.join(listSep) },
          ) ?? ctx.humanizeFallback(check.summaryZh)
        );
      }
      return (
        resolveIfPresent(
          t,
          'outlinePage.readinessValve.checkSummary.world_prior_chapters_derived_fresh',
        ) ?? ctx.humanizeFallback(check.summaryZh)
      );
    }

    case 'decisions.open_story_decisions': {
      const ids = asStringArray(details?.openDecisionIds);
      if (ids.length > 0) {
        return (
          resolveIfPresent(
            t,
            'outlinePage.readinessValve.checkSummary.decisions_open_story_decisions_count',
            { count: ids.length },
          ) ?? ctx.humanizeFallback(check.summaryZh)
        );
      }
      return (
        resolveIfPresent(
          t,
          'outlinePage.readinessValve.checkSummary.decisions_open_story_decisions',
        ) ?? ctx.humanizeFallback(check.summaryZh)
      );
    }

    case 'decisions.pending_workbench_drafts': {
      const ids = asStringArray(details?.pendingDraftIds);
      if (ids.length > 0) {
        return (
          resolveIfPresent(
            t,
            'outlinePage.readinessValve.checkSummary.decisions_pending_workbench_drafts_count',
            { count: ids.length },
          ) ?? ctx.humanizeFallback(check.summaryZh)
        );
      }
      return (
        resolveIfPresent(
          t,
          'outlinePage.readinessValve.checkSummary.decisions_pending_workbench_drafts',
        ) ?? ctx.humanizeFallback(check.summaryZh)
      );
    }

    default:
      return ctx.humanizeFallback(check.summaryZh);
  }
}

/**
 * Localizes a failed check's author guidance hint by structured `checkId`,
 * falling back to `humanizeFallback(check.authorQuestionHint)` only for unknown IDs.
 */
export function formatPreWriteCheckAuthorHint(
  check: PreWriteFailedCheck,
  ctx: {
    chapterNumber?: number | null;
    episodeTitle?: string;
    humanizeFallback: (raw: string) => string;
  },
  t: PreWriteT,
): string | null {
  if (!check.authorQuestionHint) return null;

  const simpleKey = SIMPLE_AUTHOR_HINT_KEY[check.checkId];
  if (simpleKey) {
    const resolved = resolveIfPresent(t, simpleKey);
    if (resolved) return resolved;
  }

  switch (check.checkId) {
    case 'plot.current_episode_substantive':
      if (typeof ctx.chapterNumber !== 'number' || ctx.chapterNumber <= 0) {
        return ctx.humanizeFallback(check.authorQuestionHint);
      }
      return (
        resolveIfPresent(
          t,
          'outlinePage.readinessValve.authorHint.plot_current_episode_substantive',
          { chapter: ctx.chapterNumber, title: ctx.episodeTitle ?? '' },
        ) ?? ctx.humanizeFallback(check.authorQuestionHint)
      );

    case 'world.system_panel_ready': {
      const usesSystem = [
        'world_table_define',
        'world_table_mutate',
        'world_custom_table_update',
      ].some((id) => (check.suggestedTools ?? []).includes(id));
      const key = usesSystem
        ? 'outlinePage.readinessValve.authorHint.world_system_panel_ready'
        : 'outlinePage.readinessValve.authorHint.world_golden_finger_ready';
      return resolveIfPresent(t, key) ?? ctx.humanizeFallback(check.authorQuestionHint);
    }

    case 'world.previous_chapter_landed':
      if (typeof ctx.chapterNumber === 'number' && ctx.chapterNumber > 1) {
        return (
          resolveIfPresent(
            t,
            'outlinePage.readinessValve.authorHint.world_previous_chapter_landed_num',
            { prev: ctx.chapterNumber - 1, current: ctx.chapterNumber },
          ) ?? ctx.humanizeFallback(check.authorQuestionHint)
        );
      }
      return (
        resolveIfPresent(
          t,
          'outlinePage.readinessValve.authorHint.world_previous_chapter_landed',
        ) ?? ctx.humanizeFallback(check.authorQuestionHint)
      );

    default:
      return ctx.humanizeFallback(check.authorQuestionHint);
  }
}
