import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
const state = vi.hoisted(() => ({
  callbacks: new Map<string, Array<(_event: string, filename: string | null) => void>>(),
  run: vi.fn(async (_kind: string, _dir: string) => undefined),
}));
vi.mock('@closure/storage-engine/fs/watchFactory', () => ({
  watchDir: (dir: string, callback: (_event: string, filename: string | null) => void) => {
    const callbacks = state.callbacks.get(dir) ?? [];
    callbacks.push(callback);
    state.callbacks.set(dir, callbacks);
    return Object.assign(new EventEmitter(), { close() {} });
  },
}));
vi.mock('../main/db/assetCardsIndexer', () => ({
  reindexAssetCards: (dir: string) => state.run('asset', dir),
}));
vi.mock('../main/db/settingMdIndexer', () => ({
  reindexAllSettingMd: (dir: string) => state.run('setting', dir),
}));
vi.mock('../main/db/chapterChunkIndexer', () => ({
  reindexChapter: (_id: string, dir: string) => state.run('chapter', dir),
  rebuildChapterChunks: (_id: string, dir: string) => state.run('chapter-full', dir),
}));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProject: () => ({ projectId: '10001' }),
}));
vi.mock('../main/db/materialIndexer', () => ({
  withMaterialResourceAdmission: (_lane: unknown, run: () => Promise<void>) => run(),
  registerMaterial: async (lane: { projectDir: string }) => {
    await state.run('material', lane.projectDir);
    return { outcome: 'registered', materialId: 'fixture' };
  },
  reindexMaterial: async () => undefined,
  listMaterialRowsForLane: () => [],
  completePendingMaterialDeletion: () => null,
  resolveMaterialLane: () => ({ scope: 'project', projectId: '10001' }),
  getGlobalMaterialsRoot: () => process.env.TEMP,
  backfillGlobalMaterials: async () => undefined,
  backfillProjectMaterials: (dir: string) => state.run('material-full', dir),
}));
vi.mock('@closure/shell-core/core/materialNotify', () => ({ sendMaterialChanged() {} }));
vi.mock('@closure/shell-core/core/pathGuard', () => ({ assertSafePath() {} }));
import {
  startAssetCardsWatcher,
  stopAssetCardsWatcher,
  sealAssetCardsWatcherForRestore,
} from '../main/db/assetCardsWatcher';
import {
  startSettingMdWatcher,
  stopSettingMdWatcher,
  sealSettingMdWatcherForRestore,
} from '../main/db/settingMdWatcher';
import {
  startChapterChunkWatcher,
  stopChapterChunkWatcher,
  sealChapterChunkWatcherForRestore,
} from '../main/db/chapterChunkWatcher';
import {
  startProjectMaterialWatcher,
  stopProjectMaterialWatcher,
  sealProjectMaterialWatcherForRestore,
} from '../main/db/materialWatcher';
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const families = [
  [
    'asset',
    startAssetCardsWatcher,
    stopAssetCardsWatcher,
    sealAssetCardsWatcherForRestore,
    'project.yaml',
  ],
  [
    'setting',
    startSettingMdWatcher,
    stopSettingMdWatcher,
    sealSettingMdWatcherForRestore,
    'settings/a.md',
  ],
  [
    'chapter',
    startChapterChunkWatcher,
    stopChapterChunkWatcher,
    sealChapterChunkWatcherForRestore,
    'chapters/ch1.md',
  ],
  [
    'material',
    startProjectMaterialWatcher,
    stopProjectMaterialWatcher,
    sealProjectMaterialWatcherForRestore,
    'materials/a.txt',
  ],
] as const;
afterEach(() => {
  for (const family of families) family[2]();
  vi.useRealTimers();
  state.run.mockReset();
});
describe('real watcher callback admission, pending debounce and retained work', () => {
  it.each(families)(
    '%s seals pending debounce, drains actual tail, rejects restart, preserves other projects then resumes',
    async (_kind, start, stop, seal, filename) => {
      const dir = fs.mkdtempSync(path.join(process.env.TEMP!, 'watcher-a-')),
        other = fs.mkdtempSync(path.join(process.env.TEMP!, 'watcher-b-'));
      const pause = deferred();
      state.run.mockImplementation(async (_kind, target) => {
        if (target === dir) await pause.promise;
      });
      vi.useFakeTimers();
      start(dir);
      state.callbacks.get(dir)!.at(-1)!('change', filename);
      const hold = seal(dir);
      expect(state.run).toHaveBeenCalledTimes(1);
      let drained = false;
      const drain = hold.drain().then(() => {
        drained = true;
      });
      state.callbacks.get(dir)!.at(-1)!('change', filename);
      await vi.advanceTimersByTimeAsync(600);
      expect(state.run).toHaveBeenCalledTimes(1);
      expect(drained).toBe(false);
      expect(() => start(dir)).toThrow('project-restore-in-progress');
      stop();
      start(other);
      expect(() => start(dir)).toThrow('project-restore-in-progress');
      state.callbacks.get(other)!.at(-1)!('change', filename);
      await vi.advanceTimersByTimeAsync(600);
      expect(state.run).toHaveBeenCalledWith(_kind, other);
      pause.release();
      await drain;
      hold.assertSealed();
      await hold.release();
      stop();
      start(dir);
      state.callbacks.get(dir)!.at(-1)!('change', filename);
      await vi.advanceTimersByTimeAsync(600);
      expect(state.run.mock.calls.filter(([, target]) => target === dir)).toHaveLength(2);
    },
  );
  it.each(families)(
    '%s does not convert a failed real accepted tail into a successful restore drain',
    async (_kind, start, _stop, seal, filename) => {
      const dir = fs.mkdtempSync(path.join(process.env.TEMP!, 'watcher-fail-'));
      const pause = deferred();
      state.run.mockImplementation(async () => {
        await pause.promise;
        throw new Error('accepted-indexer-failure');
      });
      vi.useFakeTimers();
      start(dir);
      state.callbacks.get(dir)!.at(-1)!('change', filename);
      const hold = seal(dir),
        drain = hold.drain();
      pause.release();
      await expect(drain).rejects.toThrow('restore-watcher-drain-failed');
      hold.assertSealed();
      await hold.release();
    },
  );
});
