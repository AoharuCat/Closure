import type {
  DeleteImpactRef,
  DeleteImpactReport,
  RecommendedSoftAction,
  TrashManifest,
} from '@closure/shared-contracts';

export type SafeDeleteT = (key: string, vars?: Record<string, string | number>) => string;

const VISUAL_TARGET_KIND_KEY: Record<string, string> = {
  'project-cover': 'safeDelete.visualTargetKind.projectCover',
  'volume-cover': 'safeDelete.visualTargetKind.volumeCover',
  'character-identity-sheet': 'safeDelete.visualTargetKind.characterIdentitySheet',
  'character-portrait': 'safeDelete.visualTargetKind.characterPortrait',
  'character-avatar': 'safeDelete.visualTargetKind.characterAvatar',
  'character-stage-portrait': 'safeDelete.visualTargetKind.characterStagePortrait',
  'character-disguise-portrait': 'safeDelete.visualTargetKind.characterDisguisePortrait',
  'scene-illustration': 'safeDelete.visualTargetKind.sceneIllustration',
  'chapter-passage-illustration': 'safeDelete.visualTargetKind.chapterPassageIllustration',
  'card-visual': 'safeDelete.visualTargetKind.cardVisual',
  'atlas-base-image': 'safeDelete.visualTargetKind.atlasBaseImage',
  'atlas-landmark-visual': 'safeDelete.visualTargetKind.atlasLandmarkVisual',
  'world-sim-event': 'safeDelete.visualTargetKind.worldSimEvent',
};

const SOFT_ACTION_KEY: Record<string, string> = {
  archive_instead_of_delete: 'safeDelete.softAction.archive_instead_of_delete',
  rollback_latest_keep_episode: 'safeDelete.softAction.rollback_latest_keep_episode',
  intermediate_clear_keep_numbering: 'safeDelete.softAction.intermediate_clear_keep_numbering',
  reassign_episodes_before_remove_volume:
    'safeDelete.softAction.reassign_episodes_before_remove_volume',
  abandon_or_pause_promise: 'safeDelete.softAction.abandon_or_pause_promise',
  supersede_story_decision: 'safeDelete.softAction.supersede_story_decision',
};

const CHAPTER_POLICY_KEY: Record<string, string> = {
  rollback_latest_keep_episode: 'safeDelete.chapterPolicy.rollback_latest_keep_episode',
  rollback_latest_with_episode: 'safeDelete.chapterPolicy.rollback_latest_with_episode',
  intermediate_clear_keep_numbering: 'safeDelete.chapterPolicy.intermediate_clear_keep_numbering',
  intermediate_remove_shift_numbering:
    'safeDelete.chapterPolicy.intermediate_remove_shift_numbering',
  preserve_gap_freeze: 'safeDelete.chapterPolicy.preserve_gap_freeze',
  renumber_shift: 'safeDelete.chapterPolicy.renumber_shift',
};

const INTERNAL_USE_ID_RE = /\s*[（(]?\s*useId\s*=\s*[^)）\s,，]+[)）]?/gi;
const RAW_VISUAL_USE_PATH_RE = /^closure_visual_asset_uses\.([^.]+)\.([^.]+)\.(.+)$/i;
const RAW_BACKEND_VISUAL_SUMMARY_RE =
  /视觉资产正被引用[:：]\s*([a-z0-9_-]+)\s*[（(]\s*对象\s+([^,，]+)[\s,，]+槽位\s+([^)）]+)[)）]/i;

function isLikelyInternalId(value: string): boolean {
  return /^(?:char|book|vol|volume|scene|ch|chap|chapter|map|loc|atlas|card|asset|use|stage|persona)[-_][a-z0-9_-]+$/i.test(
    value.trim(),
  );
}

/**
 * Formats Bucket 7 (`visual_assets`) backlink items into natural human-readable text,
 * resolving subject names from project state and stripping raw internal `useId=` / raw slot tokens.
 */
export function formatVisualBacklinkRefText(
  item: DeleteImpactRef,
  resolveSubjectName: (targetKind: string, subjectId: string) => string | null,
  t: SafeDeleteT,
): string {
  const pathMatch = RAW_VISUAL_USE_PATH_RE.exec(item.path.trim());
  const rawSummaryMatch = RAW_BACKEND_VISUAL_SUMMARY_RE.exec(item.summary.trim());

  const targetKind = (pathMatch?.[1] ?? rawSummaryMatch?.[1] ?? '').trim().toLowerCase();
  const subjectId = (pathMatch?.[2] ?? rawSummaryMatch?.[2] ?? '').trim();

  // If the backend already provided a clean human summary (not the raw English targetKind template),
  // keep it while stripping any raw `(useId=...)` fragments.
  const cleanedSummary = item.summary.replace(INTERNAL_USE_ID_RE, '').trim();
  if (!rawSummaryMatch && cleanedSummary && !/[a-z]+-[a-z]+/i.test(cleanedSummary)) {
    return cleanedSummary;
  }

  const kindLabel = t(VISUAL_TARGET_KIND_KEY[targetKind] ?? 'safeDelete.visualTargetKind.fallback');
  const resolvedName = subjectId ? resolveSubjectName(targetKind, subjectId) : null;
  const displayName =
    resolvedName || (subjectId && !isLikelyInternalId(subjectId) ? subjectId : null);

  if (displayName) {
    return t('safeDelete.visualBacklinkWithName', { name: displayName, kind: kindLabel });
  }
  return t('safeDelete.visualBacklinkNoName', { kind: kindLabel });
}

/**
 * Computes a localized top-level impact summary from structured report counters,
 * staying synchronized with Blast Radius counters across all 10 UI locales.
 */
export function buildSafeDeleteTopSummary(
  report: DeleteImpactReport,
  visualBacklinkCount: number,
  totalBlastCount: number,
  _isVisualAssetTarget: boolean,
  t: SafeDeleteT,
): string {
  if (report.exists === false) {
    const kindKey = `overviewSetup.safeDelete_targetKind_${report.target.kind}`;
    const resolvedKind = t(kindKey);
    const kindLabel = resolvedKind !== kindKey ? resolvedKind : report.target.kind;
    return t('safeDelete.topSummaryNotFound', {
      kind: kindLabel,
      target: report.target.label?.trim() || report.target.id,
    });
  }

  const hardCount = report.hardNarrativeConflicts.length;
  const reassignCount = report.reassignableRefs.length;
  const autoCount = report.autoCleanableRefs.length;
  const effectiveTotal = Math.max(totalBlastCount, hardCount + reassignCount + autoCount);
  const visualSuffix =
    visualBacklinkCount > 0
      ? t('safeDelete.topSummaryVisualSuffix', { count: visualBacklinkCount })
      : '';
  return t('safeDelete.topSummary', {
    hard: hardCount,
    visualSuffix,
    reassign: reassignCount,
    auto: autoCount,
    total: effectiveTotal,
  });
}

/**
 * Localizes `DeleteImpactReport.recommendedSoftAction` by its structured `action` code,
 * falling back to `summaryZh` only for unrecognized custom action codes.
 */
export function formatRecommendedSoftAction(
  softAction: RecommendedSoftAction,
  t: SafeDeleteT,
): string {
  const key = SOFT_ACTION_KEY[softAction.action];
  if (key) {
    const resolved = t(key);
    if (resolved !== key) return resolved;
  }
  return softAction.summaryZh;
}

/**
 * Localizes a `TrashManifest` entry summary from structured operation, target, policy, and ref counts,
 * avoiding raw backend `summaryZh` leakage in non-Chinese UI locales.
 */
export function formatTrashManifestSummary(
  entry: TrashManifest,
  displayTitle: string,
  t: SafeDeleteT,
): string {
  const title = displayTitle.trim() || entry.target.label?.trim() || entry.target.id;
  const policyKey = entry.chapterPolicy ? CHAPTER_POLICY_KEY[entry.chapterPolicy] : undefined;
  const policyLabel = policyKey ? t(policyKey) : undefined;

  if (entry.operationKind === 'chapter_rollback') {
    if (policyLabel && policyLabel !== policyKey) {
      return t('safeDelete.trashSummary.chapterRollbackWithPolicy', {
        title,
        policy: policyLabel,
      });
    }
    return t('safeDelete.trashSummary.chapterRollback', { title });
  }

  const kindKey = `overviewSetup.safeDelete_targetKind_${entry.target.kind}`;
  const resolvedKind = t(kindKey);
  const kindLabel = resolvedKind !== kindKey ? resolvedKind : entry.target.kind;
  const removed = Array.isArray(entry.removedRefs) ? entry.removedRefs.length : 0;
  const updated = Array.isArray(entry.updatedRefs) ? entry.updatedRefs.length : 0;

  if (policyLabel && policyLabel !== policyKey) {
    return t('safeDelete.trashSummary.safeDeleteWithPolicy', {
      kind: kindLabel,
      title,
      policy: policyLabel,
      removed,
      updated,
    });
  }
  if (removed > 0 || updated > 0) {
    return t('safeDelete.trashSummary.safeDeleteWithRefs', {
      kind: kindLabel,
      title,
      removed,
      updated,
    });
  }
  return t('safeDelete.trashSummary.safeDeleteClean', {
    kind: kindLabel,
    title,
  });
}
