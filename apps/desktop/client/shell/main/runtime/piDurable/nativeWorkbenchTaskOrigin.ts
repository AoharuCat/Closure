import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { MANUAL_CHAPTER_REVISION, readNativeManualChapterInTx } from './nativeManualChapterAction';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';

/** Current native input controls or a concrete committed main author write. */
export function readNativeWorkbenchTaskOrigin(
  tx: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>,
  conversationId: string,
  binding: {
    readonly actor: string;
    readonly projectPath: string | null;
    readonly revisions: Readonly<Record<string, string>>;
  },
): string | undefined {
  // Authority bindings also describe global owners. A workbench task is project-only;
  // refuse a global binding before interpreting controls or reading a native original.
  if (binding.projectPath === null) throw new Error('native-workbench-project-authority-required');
  if (binding.revisions[MANUAL_CHAPTER_REVISION] !== undefined) {
    const snapshot: unknown = JSON.parse(binding.revisions['closure.operation'] ?? 'null');
    if (
      !isPlainObject(snapshot) ||
      snapshot.rootKind !== 'manual-chapter' ||
      typeof snapshot.sessionId !== 'string' ||
      typeof snapshot.originalRequestId !== 'string'
    )
      throw new Error('native-manual-chapter-current-task-corrupt');
    const original = readNativeManualChapterInTx(
      tx,
      {
        projectPath: binding.projectPath,
        sessionId: snapshot.sessionId,
        originalRequestId: snapshot.originalRequestId,
      },
      binding.actor,
    );
    if (
      original.conversationId !== conversationId ||
      original.author.packetSha256 !== binding.revisions[MANUAL_CHAPTER_REVISION]
    )
      throw new Error('native-manual-chapter-current-task-mismatch');
    return original.author.operation.originalRequestId;
  }
  return (
    JSON.parse(binding.revisions['closure.turn-controls'] ?? 'null') as {
      originRequestId?: string;
    } | null
  )?.originRequestId;
}
