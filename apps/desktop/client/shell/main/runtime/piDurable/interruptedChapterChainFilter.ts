import { isTerminalUnrecoverableChapterErrorSnapshot } from './dialogueHost/ports/chapterCheckpointErrorPolicy';

/**
 * Returns true when an error snapshot represents an unrecoverable terminal crash
 * that must not be surfaced as a resumable paused chapter chain.
 */
export function isTerminalCrashChapterSnapshot(rawSnapshot: unknown): boolean {
  return isTerminalUnrecoverableChapterErrorSnapshot(rawSnapshot);
}

/**
 * Evaluates whether a detached chapter checkpoint pointer + snapshot qualifies
 * as an abnormal interrupted chain eligible for recovery listing.
 */
export function isListableInterruptedChapterSnapshot(
  rowStatus: string,
  snapStatus: string,
  rawSnapshot: Record<string, unknown>,
): boolean {
  if (rowStatus === 'running') {
    return snapStatus === 'running' || snapStatus === 'interrupted';
  }
  if (rowStatus === 'paused') {
    return (
      snapStatus === 'interrupted' ||
      (snapStatus === 'error' && !isTerminalCrashChapterSnapshot(rawSnapshot))
    );
  }
  if (rowStatus === 'consumed') {
    return (
      snapStatus === 'running' ||
      snapStatus === 'interrupted' ||
      snapStatus === 'paused' ||
      (snapStatus === 'aborted' && rawSnapshot.resumable === true) ||
      (snapStatus === 'error' && !isTerminalCrashChapterSnapshot(rawSnapshot))
    );
  }
  return false;
}
