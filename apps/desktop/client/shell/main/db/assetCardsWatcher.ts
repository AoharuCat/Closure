import { hasMacosSystemJunkSegment, normalizeUnicodePath } from '@closure/shared-contracts';
import type { NativeRestoreResourceHoldLike as NativeRestoreResourceHold } from '@closure/shell-core/core/writeLockHooks';
import { reindexAssetCards } from './assetCardsIndexer';
import { createProjectReindexWatcher } from '@closure/storage-engine/db/projectWatcherCore';

/**
 * Asset-cards Watcher - watches the active project directory for root `project.yaml`
 * changes (and null-filename atomic rename signals) and triggers an incremental
 * `reindexAssetCards` without self-write suppression (Story 2.7, design §A).
 */
function shouldReact(filename: string | null): boolean {
  if (filename === null) return true;
  if (hasMacosSystemJunkSegment(filename)) return false;
  return normalizeUnicodePath(filename).replace(/\\/g, '/') === 'project.yaml';
}

const watcher = createProjectReindexWatcher({
  shouldReact,
  reindex: reindexAssetCards,
  logs: {
    started: 'asset_cards watcher started',
    error: 'asset_cards watcher error',
    unavailable: 'asset_cards watcher unavailable - backfill scan + manual rebuild still work',
  },
});

export function startAssetCardsWatcher(projectDir: string): void {
  watcher.start(projectDir);
}

export function stopAssetCardsWatcher(): void {
  watcher.stop();
}

export async function stopAssetCardsWatcherForPath(projectPath: string): Promise<void> {
  await watcher.stopForPath(projectPath);
}

export function sealAssetCardsWatcherForRestore(projectDir: string): NativeRestoreResourceHold {
  return watcher.sealForRestore(projectDir);
}
