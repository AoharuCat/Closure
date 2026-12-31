import type { GitCommitEntry } from '@closure/shared-contracts';

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

const AI_TASK_END_RE =
  /^(?:AI\s*任务结束|AI task ended)\s*·\s*(completed|error|aborted|interrupted|paused|已完成|已中止|未完成|出错|已中断|已暂停)\s*$/i;

const COMMIT_STATUS_MAP: Record<string, string> = {
  completed: 'completed',
  error: 'error',
  aborted: 'aborted',
  interrupted: 'interrupted',
  paused: 'paused',
  已完成: 'completed',
  已中止: 'aborted',
  未完成: 'error',
  出错: 'error',
  已中断: 'interrupted',
  已暂停: 'paused',
};

/**
 * Formats the first line of a commit message for display in the version timeline,
 * localizing both legacy English and persisted Chinese AI-task completion suffixes.
 */
export function formatCommitDisplayTitle(
  commit: Pick<GitCommitEntry, 'message' | 'tag'>,
  t: TranslateFn,
): string {
  const firstLine = (commit.message ?? '').split('\n')[0] ?? '';
  const stripped =
    commit.tag && /^v\d+$/i.test(commit.tag)
      ? firstLine.replace(new RegExp(`^${commit.tag}[:：]\\s*`, 'i'), '')
      : firstLine;

  const match = AI_TASK_END_RE.exec(stripped.trim());
  if (match?.[1]) {
    const status = COMMIT_STATUS_MAP[match[1].toLowerCase()] ?? match[1].toLowerCase();
    return `${t('timeline.commitStatus.aiTaskEnded')} · ${t(`timeline.commitStatus.${status}`)}`;
  }

  return stripped;
}
