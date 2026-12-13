import { beforeEach, expect, it, vi } from 'vitest';
import type { StoryRebuildResult } from '@closure/shared-contracts';
const f = vi.hoisted(() => ({
  handle: vi.fn(),
  rebuild: vi.fn(),
  available: vi.fn(),
  project: vi.fn(),
  inflight: vi.fn(),
  startBackground: vi.fn(),
  resetCooldown: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: f.handle } }));
vi.mock('../main/db/vectorIntegration', () => ({
  vectorIntegrationAvailable: f.available,
  qualifyWriterEntries: vi.fn(),
  hasCurrentVectorProjection: vi.fn(),
  vectorIntegrationDescriptor: vi.fn(),
  VECTOR_POLICIES: {},
}));
vi.mock('../main/db/embeddingSweepGate', () => ({
  isEmbeddingSweepInflight: f.inflight,
  runWithEmbeddingSweepGate: <T>(work: () => Promise<T>) => work(),
  startBackgroundEmbeddingSweep: f.startBackground,
}));
vi.mock('../main/db/embeddingAutoBackfill', () => ({
  resetAutoBackfillCooldown: f.resetCooldown,
  schedulePendingIndexAutoBackfill: vi.fn(() => false),
}));
vi.mock('../main/db/vectorRebuild', () => ({ rebuildProjectVectorSources: f.rebuild }));
vi.mock('../main/db/assetCardsIndexer', () => ({ ASSET_CARD_SOURCE_KIND: 'setting_card' }));
vi.mock('../main/db/settingMdIndexer', () => ({ SETTING_MD_SOURCE_KIND: 'setting_md' }));
vi.mock('../main/db/chapterChunkIndexer', () => ({ CHAPTER_SOURCE_KIND: 'chapter' }));
vi.mock('../main/db/chapterSummaryIndexer', () => ({
  CHAPTER_SUMMARY_SOURCE_KIND: 'chapter_summary',
}));
vi.mock('../main/db/projectRepository', () => ({
  getProjectById: f.project,
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  getEphemeralShowcaseProject: () => undefined,
}));
vi.mock('../main/db', () => ({ getDb: vi.fn() }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: f.warn, info: f.info }) }));
import { registerClosureIndexIpc } from '../main/ipc/closureIndexIpc';
beforeEach(() => {
  vi.resetAllMocks();
  f.available.mockReturnValue(true);
  f.project.mockReturnValue({ path: 'TEST-project' });
  f.inflight.mockReturnValue(false);
  f.startBackground.mockImplementation(
    (fn: () => Promise<void>, onError?: (err: unknown) => void) => {
      setImmediate(() => {
        void Promise.resolve()
          .then(fn)
          .catch((err) => onError?.(err));
      });
      return true;
    },
  );
});
function makeMainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}
function handler() {
  registerClosureIndexIpc();
  return f.handle.mock.calls.find(([channel]) => channel === 'closure:rebuild-story-index')![1] as (
    event: unknown,
    input: { projectId: string },
  ) => Promise<StoryRebuildResult>;
}
it('returns verification-pending immediately non-blocking and dispatches forced rebuild in background', async () => {
  let resolveRebuild!: (value: {
    gaps: unknown[];
    payloads: Record<string, number>;
    originalUnits: number;
  }) => void;
  f.rebuild.mockReturnValue(
    new Promise((resolve) => {
      resolveRebuild = resolve;
    }),
  );
  expect(await handler()(makeMainFrameEvent(), { projectId: 'TEST-project' })).toEqual({
    ok: false,
    error: 'verification-pending',
  });
  expect(f.resetCooldown).toHaveBeenCalledTimes(1);
  expect(f.startBackground).toHaveBeenCalledTimes(1);
  // Background work yields before running heavy rebuild.
  expect(f.rebuild).not.toHaveBeenCalled();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.rebuild).toHaveBeenCalledWith('TEST-project', { force: true, signal: undefined });
  resolveRebuild({
    gaps: [],
    payloads: { current: 1, unpublished: 0, retired: 0, errors: 0 },
    originalUnits: 1,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
});
it('returns sweep-in-progress when a background sweep is already running', async () => {
  f.inflight.mockReturnValue(true);
  expect(await handler()(makeMainFrameEvent(), { projectId: 'TEST-project' })).toEqual({
    ok: false,
    error: 'sweep-in-progress',
  });
  expect(f.rebuild).not.toHaveBeenCalled();
});
it('returns no-embedding-model when vector integration is unavailable', async () => {
  f.available.mockReturnValue(false);
  expect(await handler()(makeMainFrameEvent(), { projectId: 'TEST-project' })).toEqual({
    ok: false,
    error: 'no-embedding-model',
  });
  expect(f.rebuild).not.toHaveBeenCalled();
});
it('blocks subframe and 00000 showcase sandbox calls before rebuild', async () => {
  const h = handler();
  const mainFrame = { isDestroyed: () => false };
  const subframe = { isDestroyed: () => false };
  await expect(
    h(
      { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: subframe },
      { projectId: 'TEST-project' },
    ),
  ).rejects.toThrow('native IPC: untrusted-frame');
  await expect(h(makeMainFrameEvent(), { projectId: '00000' })).rejects.toThrow(
    'showcase-sandbox-readonly',
  );
  expect(f.rebuild).not.toHaveBeenCalled();
});
