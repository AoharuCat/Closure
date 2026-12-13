import type { EnhancedPolicyTrack } from '@closure/shared-contracts';
import { resolveProjectEnhancedPolicyTrack } from '../../shared/components/enhanced';
import { useAppStore } from '../../shared/store/appStore';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';

const TERMINAL_SAFETY_REFUSAL_RE =
  /content[_\s-]?filter|safety[_\s-]?block|prohibited[_\s-]?content/i;

export function isTerminalSafetyRefusal(value: unknown): boolean {
  if (value instanceof Error) return TERMINAL_SAFETY_REFUSAL_RE.test(value.message);
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    return rec.finishReason === 'content_filter' || rec.stopReason === 'content_filter';
  }
  return false;
}

/** Resolves chapter-aware enhanced policy track for inline AI (dual_track_hybrid is chapter-scoped, Fail-Closed). */
export function resolveChapterAwareEnhancedPolicyTrack(
  project: Parameters<typeof resolveProjectEnhancedPolicyTrack>[0],
  writingRulesByPath: Parameters<typeof resolveProjectEnhancedPolicyTrack>[1],
  novelChapters:
    | ReadonlyArray<{
        id: string;
        distributionMode?: string;
        chapterKind?: string;
        ruleOverrides?: { distributionPolicy?: { distributionMode?: string } };
      }>
    | undefined,
  targetChapterId?: string,
): EnhancedPolicyTrack {
  if (!project?.path || isSandboxShowcaseMeta(project)) return 'all_ages';
  const key = normalizeProjectPathForCompare(project.path);
  const profile = writingRulesByPath?.[key]?.bookDistributionProfile;
  if (profile === 'dual_track_hybrid') {
    if (!targetChapterId || !Array.isArray(novelChapters)) return 'all_ages';
    const chapter = novelChapters.find((ch) => ch.id === targetChapterId);
    const dist =
      chapter?.ruleOverrides?.distributionPolicy?.distributionMode ?? chapter?.distributionMode;
    if (dist === 'internal_unlocked' || chapter?.chapterKind === 'interlude_bonus') {
      return 'r18';
    }
    return 'all_ages';
  }
  return resolveProjectEnhancedPolicyTrack(project, writingRulesByPath);
}

/** Reads live store state to resolve chapter-aware enhanced track for an active chapter ID. */
export function resolveLiveChapterEnhancedTrack(targetChapterId?: string): EnhancedPolicyTrack {
  const s = useAppStore.getState();
  return resolveChapterAwareEnhancedPolicyTrack(
    s.currentProject as Parameters<typeof resolveProjectEnhancedPolicyTrack>[0],
    s.projectWritingRulesByPath,
    s.novelChapters,
    targetChapterId,
  );
}
