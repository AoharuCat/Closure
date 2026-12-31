// Actual local-bff field writer and producer mutation builder; only native transport/provider/UI are mocked.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS } from '@closure/shared-contracts';
const mocked = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('@closure/storage-engine/db', () => ({
  closeDb: () => undefined,
  isDbOpen: () => false,
  getDb: () => {
    throw new Error('unowned global DB');
  },
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
}));
vi.mock('../../main/runtime/piDurable/nativeOperationTool', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/runtime/piDurable/nativeOperationTool')>()),
  currentNativeToolOccurrence: () => mocked.current,
}));
import {
  assertNativeChapterSourceCurrent,
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  nativeChapterSourceMutationSchema,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { sceneGraphUpdateHandler } from '../../main/ipc/toolHandlers/sceneGraphHandlers';
import { assertWorkbenchSourceEffectSupported } from '@closure/shell-core/core/workbenchEffects';
afterEach(() => vi.resetAllMocks());
it('gateway consumer matches all shared-contracts producer writer IDs', () => {
  expect(NATIVE_CHAPTER_SOURCE_TOOL_IDS).toEqual([...PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS]);
});
it.each([
  'overview_update',
  'asset_cards_update',
  'creative_brief_update',
  'creative_preferences_update',
  'growth_curve_update',
  'pacing_curve_update',
  'episode_outlines_update',
  'story_decisions_update',
  'setting_md_update',
  'author_profile_update',
])('%s is allowed by typed source-effect routing', (toolId) => {
  if (toolId !== 'author_profile_update')
    expect(PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS).toContain(toolId);
  expect(() => assertWorkbenchSourceEffectSupported(toolId, {}, 'p')).not.toThrow();
});
it.each(['chapters/one.md', 'settings/style.md', 'PROJECT.YAML', 'nested/../chapters/one.md'])(
  'generic write_file refuses formal source %s',
  (filePath) => {
    expect(() => assertWorkbenchSourceEffectSupported('write_file', { filePath }, 'p')).toThrow(
      'source-effect-adapter-unavailable',
    );
  },
);
it('ordinary exact-scope project notes and qualified writers retain their separate route', () => {
  expect(() =>
    assertWorkbenchSourceEffectSupported('write_file', { filePath: 'notes/idea.md' }, 'p'),
  ).not.toThrow();
  for (const id of PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS)
    expect(() =>
      assertWorkbenchSourceEffectSupported(
        id,
        id === 'chapter_write' ? { chapterId: 'ch-01' } : {},
        'p',
      ),
    ).not.toThrow();
});
it.each([false, true])(
  'actual scene graph writer reports exact mutation or uncertainty (receipt failure %s)',
  async (fails) => {
    const root = mkdtempSync(path.join(tmpdir(), 'workbench-scene-source-'));
    allowPath(root);
    saveProject(root, createEmptyProjectDocument('Owned scene effect'));
    try {
      const recordSourceMutation = vi.fn(async (_mutation: unknown) => {
        if (fails) throw new Error('receipt-save-uncertain');
      });
      const markEffectStarted = vi.fn();
      mocked.current = {
        operation: { projectPath: root },
        toolId: 'scene_graph_update',
        assertCurrent: async () => {},
        recordSourceMutation,
        markEffectStarted,
      };
      const result = await sceneGraphUpdateHandler({
        params: {
          autoApply: true,
          actions: [
            {
              op: 'add_line',
              line: { id: 'line', name: 'Owned line', topology_role: 'converging' },
            },
          ],
        },
        projectDir: root,
        sessionId: 'owned',
        abort: new AbortController().signal,
      });
      expect(markEffectStarted, JSON.stringify(result)).toHaveBeenCalledOnce();
      expect(recordSourceMutation).toHaveBeenCalledOnce();
      const mutation = nativeChapterSourceMutationSchema.parse(
        recordSourceMutation.mock.calls[0][0],
      );
      expect(mutation.targets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'creative-field',
            field: 'scene_graph',
            before: expect.objectContaining({ fieldVersion: 0 }),
            after: expect.objectContaining({ fieldVersion: 1 }),
          }),
        ]),
      );
      if (fails) {
        expect(result.metadata).toMatchObject({
          ok: false,
          nativeChapterSourceMutationUncertain: true,
        });
        expect(result.effectEvidence).toBeUndefined();
      } else {
        expect(result.metadata?.nativeChapterSourceMutation).toBe(
          recordSourceMutation.mock.calls[0][0],
        );
        expect(result.effectEvidence?.applied).toBe(true);
      }
    } finally {
      mocked.current = undefined;
      revokePath(root);
    }
  },
);
