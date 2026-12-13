import type { GraphNavigationResult } from '@closure/shared-contracts/contracts/character-graph-bridge';
import { readChapterSourceChecked } from '../db/chapterChunkIndexer';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import type { CharacterGraphNavigationTarget } from './navigation';

/** Called only after native navigation has qualified the card or issued evidence handle. */
export function createCharacterGraphNavigationDelivery(capture: {
  projectId: string;
  projectPath: string;
  assertCurrent(): void | Promise<void>;
}) {
  return async (
    target: CharacterGraphNavigationTarget,
    { signal }: { signal: AbortSignal },
  ): Promise<GraphNavigationResult> => {
    signal.throwIfAborted();
    await capture.assertCurrent();
    if (target.projectId !== capture.projectId) return { status: 'unavailable' };
    if (target.kind === 'character') {
      signal.throwIfAborted();
      return { status: 'ready', target };
    }
    const identity = resolveProjectWorkIdentity(capture.projectPath);
    const ref = target.source;
    if (
      !identity.ok ||
      ref.domain !== 'chapter-file' ||
      ref.work.namespace !== 'project' ||
      ref.work.registryId !== capture.projectId ||
      identity.identity.registryId !== capture.projectId ||
      ref.work.workId !== identity.identity.workId ||
      ref.sourceId !== target.chapterId ||
      ref.clock !== 'chapter-file-sha'
    )
      return { status: 'stale' };
    let checked: { sha256: string | null; path: string } | undefined;
    const source = readChapterSourceChecked(
      capture.projectPath,
      target.chapterId,
      (_bytes, state, sourcePath) => {
        checked = { sha256: state.sha256, path: sourcePath };
      },
      signal,
    );
    if (
      source.kind !== 'text' ||
      !checked ||
      checked.sha256 !== ref.revision ||
      (ref.contentHash !== undefined && checked.sha256 !== ref.contentHash)
    )
      return { status: 'stale' };
    await capture.assertCurrent();
    signal.throwIfAborted();
    return { status: 'ready', target: { ...target, filePath: checked.path, content: source.text } };
  };
}
