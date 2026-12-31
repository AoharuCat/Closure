/** R5 F-507: equivalent project metadata must not restart the outline:changed save echo. */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyProjectDocument,
  loadProject,
  saveProject,
  subscribeProjectSaved,
} from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const { handle } = vi.hoisted(() => ({ handle: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/ipc/gitIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/gitIpc')>()),
  commitProjectCreateNode: vi.fn(),
}));

import { registerProjectMetaIpc } from '../main/ipc/projectMetaIpc';
import { allowPath } from '@closure/shell-core/core/pathGuard';

type Handler = (
  event: unknown,
  dir: string,
  payload: any,
  baseChapterIds?: string[],
) => Promise<{ ok: boolean; error?: string; mergedChapterIds?: string[] }>;
const mainFrame = { isDestroyed: () => false };
const mainEvent = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};
function handler(channel: string): Handler {
  const entry = handle.mock.calls.find(([name]) => name === channel);
  if (!entry) throw new Error(`missing ${channel}`);
  return entry[1] as Handler;
}

describe('project metadata semantic no-op writes', () => {
  let dir: string;
  let unsubscribe: () => void;
  const saved = vi.fn();

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'closure-r5-meta-'));
    allowPath(dir);
    handle.mockReset();
    registerProjectMetaIpc();
    saveProject(dir, createEmptyProjectDocument('Novel', 'novel'));
    saved.mockClear();
    unsubscribe = subscribeProjectSaved(saved);
  });

  afterEach(() => {
    unsubscribe();
    rmBestEffort(dir);
  });

  const yaml = (dir: string) => readFileSync(path.join(dir, 'project.yaml'), 'utf8');

  it('save-meta repeats leave YAML and broadcasts unchanged; a real edit writes once', async () => {
    const before = yaml(dir);
    expect(
      await handler('project:save-meta')(mainEvent, dir, { name: 'Novel', type: 'novel' }),
    ).toEqual({ ok: true });
    expect(yaml(dir)).toBe(before);
    expect(saved).not.toHaveBeenCalled();

    expect(await handler('project:save-meta')(mainEvent, dir, { name: 'Edited' })).toEqual({
      ok: true,
    });
    expect(yaml(dir)).not.toBe(before);
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('empty chapter echoes and repeated populated index do not write; first meaningful index does', async () => {
    const sync = handler('project:sync-chapters-meta');
    const before = yaml(dir);
    expect(await sync(mainEvent, dir, [])).toEqual({ ok: true });
    expect(yaml(dir)).toBe(before);
    expect(saved).not.toHaveBeenCalled();

    const chapters = [{ id: 'one', title: 'One', sort_order: 0, status: 'draft', sections: [] }];
    expect(await sync(mainEvent, dir, chapters)).toEqual({ ok: true });
    const changed = yaml(dir);
    expect(changed).not.toBe(before);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(await sync(mainEvent, dir, chapters)).toEqual({ ok: true });
    expect(yaml(dir)).toBe(changed);
    expect(saved).toHaveBeenCalledTimes(1);
  });

  // R5 复审外部写守卫：UI 待存快照 vs 工具并发新增章。baseChapterIds = UI 见过的盘上
  // 章 id；「盘上有、payload 没有、从未见过」的章被合回（不静默抹掉），「见过但没有」
  // 是用户删除（不复活），缺省不传守卫关闭（旧全量胜出语义）。
  describe('sync-chapters-meta external-write guard', () => {
    const sync = () => handler('project:sync-chapters-meta');
    const chapterIds = (): string[] =>
      ((loadProject(dir) as any)?.novel?.chapters ?? []).map((ch: any) => ch.id);

    it('merges back a tool-added chapter the pending snapshot never saw', async () => {
      // Seed the disk index with one + two; the UI's belief (base) only knows 'one'.
      expect(
        await sync()(mainEvent, dir, [
          { id: 'one', title: 'One', sort_order: 0, status: 'draft', sections: [] },
          { id: 'two', title: 'Two', sort_order: 1, status: 'draft', sections: [] },
        ]),
      ).toEqual({ ok: true });
      // Tool adds 'two' AFTER the UI snapshot was taken (belief lacks it) while the
      // UI concurrently renames 'one'.
      const result = await sync()(
        mainEvent,
        dir,
        [{ id: 'one', title: 'One renamed', sort_order: 0, status: 'draft', sections: [] }],
        ['one'],
      );
      expect(result).toEqual({ ok: true, mergedChapterIds: ['two'] });
      expect(chapterIds().sort()).toEqual(['one', 'two']);
      const doc = loadProject(dir) as any;
      expect(doc.novel.chapters.find((ch: any) => ch.id === 'one').title).toBe('One renamed');
    });

    it('reports an external chapter even when the merged result is already on disk', async () => {
      const disk = [
        { id: 'one', title: 'One', sort_order: 0, status: 'draft', sections: [] },
        { id: 'two', title: 'Two', sort_order: 1, status: 'draft', sections: [] },
      ];
      expect(await sync()(mainEvent, dir, disk)).toEqual({ ok: true });
      saved.mockClear();
      const before = yaml(dir);
      const result = await sync()(mainEvent, dir, [disk[0]], ['one']);
      expect(result).toEqual({ ok: true, mergedChapterIds: ['two'] });
      expect(yaml(dir)).toBe(before);
      expect(saved).not.toHaveBeenCalled();
    });

    it('does not resurrect a chapter the user deliberately deleted', async () => {
      expect(
        await sync()(mainEvent, dir, [
          { id: 'one', title: 'One', sort_order: 0, status: 'draft', sections: [] },
          { id: 'two', title: 'Two', sort_order: 1, status: 'draft', sections: [] },
        ]),
      ).toEqual({ ok: true });
      // 'two' is in the UI's belief and absent from the payload = a real deletion.
      const result = await sync()(
        mainEvent,
        dir,
        [{ id: 'one', title: 'One', sort_order: 0, status: 'draft', sections: [] }],
        ['one', 'two'],
      );
      expect(result).toEqual({ ok: true });
      expect(chapterIds()).toEqual(['one']);
    });

    it('legacy callers without baseChapterIds keep full-replace semantics (guard off)', async () => {
      expect(
        await sync()(mainEvent, dir, [
          { id: 'one', title: 'One', sort_order: 0, status: 'draft', sections: [] },
          { id: 'two', title: 'Two', sort_order: 1, status: 'draft', sections: [] },
        ]),
      ).toEqual({ ok: true });
      const result = await sync()(mainEvent, dir, [
        { id: 'one', title: 'One', sort_order: 0, status: 'draft', sections: [] },
      ]);
      expect(result).toEqual({ ok: true });
      expect(chapterIds()).toEqual(['one']);
    });
  });
});
