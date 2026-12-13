import type { GitCommitEntry } from '@closure/shared-contracts';

export type MilestoneCategoryBadgeKind =
  | 'chapter-settle'
  | 'safety-anchor'
  | 'deep-inquiry'
  | 'batch'
  | 'surgical-op';

export interface CommitMilestoneMeta {
  category: MilestoneCategoryBadgeKind | null;
  isChapterTag: boolean;
}

export function isChapterMilestoneTag(tag: string | undefined): boolean {
  if (!tag) return false;
  return /^ch\/.+/i.test(tag) || /^milestone\/ch-.+/i.test(tag);
}

/**
 * Classifies semantic milestone & safety-anchor commits recorded by `milestoneCheckpointService`
 * without cluttering ordinary manual or auto-backup commits.
 */
export function classifyCommitMilestone(
  commit: Pick<GitCommitEntry, 'message' | 'tag'>,
): CommitMilestoneMeta {
  const firstLine = (commit.message ?? '').trim().split('\n')[0] ?? '';
  const isChapterTag = isChapterMilestoneTag(commit.tag);

  if (
    firstLine.startsWith('[安全锚点]') ||
    firstLine.startsWith('[动笔前基线]') ||
    firstLine.startsWith('恢复前保护')
  ) {
    return { category: 'safety-anchor', isChapterTag };
  }

  if (firstLine.startsWith('[外科清理]')) {
    return { category: 'surgical-op', isChapterTag };
  }

  if (firstLine.includes('深度推演') || /deep[_-\s]?inquiry/i.test(firstLine)) {
    return { category: 'deep-inquiry', isChapterTag };
  }

  if (firstLine.includes('批量写作')) {
    return { category: 'batch', isChapterTag };
  }

  if (isChapterTag || (firstLine.startsWith('[里程碑]') && firstLine.includes('定稿'))) {
    return { category: 'chapter-settle', isChapterTag };
  }

  return { category: null, isChapterTag };
}
