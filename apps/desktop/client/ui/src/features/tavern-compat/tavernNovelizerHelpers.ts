/**
 * Pure UI helpers & 10-locale formatters for SillyTavern prompt novelization.
 * Zero React/DOM runtime side effects; all user-facing copy resolves through `t()`.
 */
import type {
  TavernMatrixCell,
  TavernNovelizationMode,
  TavernNovelizePromptPreviewResult,
  TavernPromptContentOverride,
  TavernRoleArchetype,
  TavernSegmentBucket,
} from '@closure/shared-contracts';
import type { TavernTranslateFn } from './tavernCompatI18n';
import { TAVERN_ROLE_ORDER } from './tavernCompatConstants';

export interface NovelizerBucketCounts {
  readonly frozen: number;
  readonly rpStripped: number;
  readonly rewritten: number;
  readonly kept: number;
}

const KNOWN_JUDGE_ISSUE_CODES = new Set<string>([
  'refusal_or_preach',
  'rp_not_cleaned',
  'excessive_shrinkage',
  'decision_refusal_or_preach',
  'decision_style_drift',
  'decision_rp_residual',
  'decision_retry',
  'rewriter_safety_refusal',
  'frozen_anchor_corrupted',
  'rewriter_error',
  'frozen_safety_leak_guard',
]);

export function countNovelizerBuckets(
  result: Pick<TavernNovelizePromptPreviewResult, 'segments' | 'frozenAnchorCount'>,
): NovelizerBucketCounts {
  let frozen = 0;
  let rpStripped = 0;
  let rewritten = 0;
  let kept = 0;
  for (const seg of result.segments) {
    if (seg.bucket === 'explicit_safety_lift') {
      frozen += 1;
    } else if (seg.bucket === 'rp_only') {
      rpStripped += 1;
    } else if (seg.bucket === 'rewrite_novel' && !seg.stripped) {
      rewritten += 1;
    } else if (seg.bucket === 'keep_novel' && !seg.stripped) {
      kept += 1;
    }
  }
  return {
    frozen: Math.max(frozen, result.frozenAnchorCount),
    rpStripped,
    rewritten,
    kept,
  };
}

export function isHighPriorityNovelizeRow(row: {
  readonly isMonolith: boolean;
  readonly cellsByRole: Partial<Record<TavernRoleArchetype, TavernMatrixCell>>;
}): boolean {
  if (row.isMonolith) return true;
  for (const role of TAVERN_ROLE_ORDER) {
    const cell = row.cellsByRole[role];
    if (!cell) continue;
    if (
      cell.category === 'mixed_monolith' ||
      cell.category === 'rp_interaction' ||
      cell.conflictLevel === 'high' ||
      cell.conflictLevel === 'breaks_core'
    ) {
      return true;
    }
  }
  return false;
}

export function getTavernNovelizationModeLabel(
  t: TavernTranslateFn,
  mode: TavernNovelizationMode,
): string {
  return t(`tavernCompat.novelizer.modes.${mode}`);
}

export function getTavernNovelizationModeDesc(
  t: TavernTranslateFn,
  mode: TavernNovelizationMode,
): string {
  return t(`tavernCompat.novelizer.modeDescs.${mode}`);
}

export function getTavernSegmentBucketLabel(
  t: TavernTranslateFn,
  bucket: TavernSegmentBucket,
): string {
  return t(`tavernCompat.novelizer.buckets.${bucket}`);
}

export function getTavernOverrideSourceLabel(
  t: TavernTranslateFn,
  source: TavernPromptContentOverride['source'],
): string {
  return t(`tavernCompat.novelizer.sources.${source}`);
}

export function getTavernPromptOverrideBadgeLabel(
  t: TavernTranslateFn,
  override: TavernPromptContentOverride,
): string {
  if (override.source === 'local_rp_strip') {
    return t('tavernCompat.novelizer.overrideBadgeLocalStrip');
  }
  return t('tavernCompat.novelizer.overrideBadgeMode', {
    mode: getTavernNovelizationModeLabel(t, override.mode),
  });
}

/**
 * Formats structured backend judge issue strings into 10-locale copy while passing
 * unknown/custom judge notes through verbatim without dropping information.
 */
export function formatTavernNovelizerJudgeIssue(issue: string, t: TavernTranslateFn): string {
  const trimmed = issue.trim();
  if (!trimmed) return '';
  const colonIdx = trimmed.indexOf(':');
  const code = colonIdx > 0 ? trimmed.slice(0, colonIdx).trim() : trimmed;
  if (KNOWN_JUDGE_ISSUE_CODES.has(code)) {
    return t(`tavernCompat.novelizer.judgeIssues.${code}`);
  }
  return trimmed;
}

export function formatTavernNovelizerFallbackReason(
  reason: string | undefined,
  t: TavernTranslateFn,
): string {
  const trimmed = reason?.trim();
  if (!trimmed) return '';
  if (trimmed === 'rewriter_unavailable') {
    return t('tavernCompat.novelizer.fallbackReasons.rewriter_unavailable');
  }
  if (trimmed === 'judge_rejected' || trimmed.startsWith('judge_rejected:')) {
    const inner = trimmed.startsWith('judge_rejected:')
      ? trimmed.slice('judge_rejected:'.length).trim()
      : '';
    const parts = inner
      .split(/;\s*/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) =>
        part === 'retry_exhausted'
          ? t('tavernCompat.novelizer.judgeIssues.decision_retry')
          : formatTavernNovelizerJudgeIssue(part, t),
      )
      .filter(Boolean);
    const localized =
      parts.length > 0 ? parts.join(' · ') : t('tavernCompat.novelizer.judgeIssues.decision_retry');
    return t('tavernCompat.novelizer.fallbackReasons.genericFallback', { reason: localized });
  }
  const colonIdx = trimmed.indexOf(':');
  const code = colonIdx > 0 ? trimmed.slice(0, colonIdx).trim() : trimmed;
  if (KNOWN_JUDGE_ISSUE_CODES.has(code)) {
    return t('tavernCompat.novelizer.fallbackReasons.genericFallback', {
      reason: t(`tavernCompat.novelizer.judgeIssues.${code}`),
    });
  }
  return t('tavernCompat.novelizer.fallbackReasons.genericFallback', { reason: trimmed });
}

export function upsertPromptContentOverride(
  existing: Readonly<Record<string, TavernPromptContentOverride>> | undefined,
  promptId: string,
  override: TavernPromptContentOverride,
): Record<string, TavernPromptContentOverride> {
  return {
    ...(existing ?? {}),
    [promptId]: override,
  };
}

export function removePromptContentOverride(
  existing: Readonly<Record<string, TavernPromptContentOverride>> | undefined,
  promptId: string,
): Record<string, TavernPromptContentOverride> | undefined {
  if (!existing || !(promptId in existing)) return existing ? { ...existing } : undefined;
  const next = { ...existing };
  delete next[promptId];
  return Object.keys(next).length > 0 ? next : undefined;
}
