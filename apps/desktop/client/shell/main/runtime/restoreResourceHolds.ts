import { sealProjectPersistence } from '@closure/desktop-agent';
import { sealProjectMaterialWatcherForRestore } from '../db/materialWatcher';
import { sealAssetCardsWatcherForRestore } from '../db/assetCardsWatcher';
import { sealSettingMdWatcherForRestore } from '../db/settingMdWatcher';
import { sealChapterChunkWatcherForRestore } from '../db/chapterChunkWatcher';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';

/** Synchronous admission precedes materials sealing; each pending debounce becomes real accepted work. */
export function sealProjectWatchersForRestore(owner: NativeRestoreWriteOwner): void {
  const holds = [
    sealProjectMaterialWatcherForRestore(owner.projectPath),
    sealAssetCardsWatcherForRestore(owner.projectPath),
    sealSettingMdWatcherForRestore(owner.projectPath),
    sealChapterChunkWatcherForRestore(owner.projectPath),
  ];
  const assertSealed = () => {
    for (const hold of holds) hold.assertSealed();
  };
  owner.attach('watchers', {
    assertSealed,
    async drain() {
      assertSealed();
      const settled = await Promise.allSettled(holds.map((hold) => hold.drain()));
      const failed = settled.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failed.length)
        throw new AggregateError(
          failed.map((result) => result.reason),
          'restore-watchers-drain-failed',
        );
      assertSealed();
    },
    async release() {
      assertSealed();
      for (const hold of [...holds].reverse()) await hold.release();
    },
  });
}

export function sealProjectTranscriptsForRestore(owner: NativeRestoreWriteOwner): void {
  owner.attach('transcripts', sealProjectPersistence(owner.projectPath));
}
