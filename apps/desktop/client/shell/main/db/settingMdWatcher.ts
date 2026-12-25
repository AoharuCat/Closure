import { hasMacosSystemJunkSegment, normalizeUnicodePath } from '@closure/shared-contracts';
import type { NativeRestoreResourceHoldLike as NativeRestoreResourceHold } from '@closure/shell-core/core/writeLockHooks';
import { reindexAllSettingMd } from './settingMdIndexer';
import { createProjectReindexWatcher } from '@closure/storage-engine/db/projectWatcherCore';

/**
 * Setting-md Watcher - watches the active project directory for `settings/*.md`
 * changes (and null-filename atomic rename signals) and triggers an incremental
 * `reindexAllSettingMd` without self-write suppression (Story 2.3, design §3.1).
 */
export function shouldReactToSettingMdFilename(filename: string | null): boolean {
  if (filename === null) return true;
  if (hasMacosSystemJunkSegment(filename)) return false;
  const normalized = normalizeUnicodePath(filename).replace(/\\/g, '/');
  return normalized.startsWith('settings/') && normalized.toLowerCase().endsWith('.md');
}

const watcher = createProjectReindexWatcher({
  shouldReact: shouldReactToSettingMdFilename,
  reindex: reindexAllSettingMd,
  logs: {
    started: 'setting_md watcher started',
    error: 'setting_md watcher error',
    unavailable: 'setting_md watcher unavailable - backfill scan + manual rebuild still work',
  },
});

export function startSettingMdWatcher(projectDir: string): void {
  watcher.start(projectDir);
}

export function stopSettingMdWatcher(): void {
  watcher.stop();
}

export async function stopSettingMdWatcherForPath(projectPath: string): Promise<void> {
  await watcher.stopForPath(projectPath);
}

export function sealSettingMdWatcherForRestore(projectDir: string): NativeRestoreResourceHold {
  return watcher.sealForRestore(projectDir);
}
