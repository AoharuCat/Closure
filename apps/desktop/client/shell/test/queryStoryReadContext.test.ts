import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  type NativeReadContext,
  type ReadContextSelection,
} from '@closure/shared-contracts';

// Reconciled with the native host qualification boundary. Positive source/FTS/vector/graph
// behavior lives in retrievalNarrativeEvidence.test.ts using actual retained SQLite fixtures.
const { getProject, searchClosure, warn, readReadContextProjectFacts, getDb } = vi.hoisted(() => ({
  getProject: vi.fn(),
  searchClosure: vi.fn(),
  warn: vi.fn(),
  readReadContextProjectFacts: vi.fn(),
  getDb: vi.fn(() => {
    throw new Error('unexpected database access');
  }),
}));
vi.mock('../main/db/projectRepository', () => ({ getProject }));
vi.mock('../main/db/index', () => ({ getDb }));
vi.mock('../main/db/closureRetrieval', () => ({ searchClosure }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn }) }));
vi.mock('../main/runtime/piDurable/readContextProjectFacts', () => ({
  readReadContextProjectFacts,
}));
vi.mock('../main/fs/sourceObserver', () => ({
  resolveProjectWorkIdentity: () => ({
    ok: true,
    identity: { namespace: 'project', registryId: 'p1', workId: 'w1' },
  }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP, isPackaged: false },
  ipcMain: { handle: () => undefined },
}));

import {
  computeChapterGateFromReadContext,
  queryStoryHandler,
  renderReadContextFooter,
} from '../main/ipc/toolHandlers/closureHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

const testHash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

const OUTLINES = [
  { id: 'ep-a', index: 0 },
  { id: 'ep-b', index: 1 },
  { id: 'ep-c', index: 10 },
];
const CHAPTERS = [
  { id: 'ch-a', sort_order: 0 },
  { id: 'ch-b', sort_order: 1 },
  { id: 'ch-c', sort_order: 2 },
];
const FACTS = { episodeOutlines: OUTLINES, novelChapters: CHAPTERS, characterCardIds: [] };

function mkCtx(selection: ReadContextSelection, targetEpisodeId = 'ep-b'): NativeReadContext {
  const built = buildNativeReadContext({
    selection,
    projectPath: '/proj/alpha',
    sessionId: 's1',
    workId: 'w1',
    originalRequestId: 'req-1',
    targetEpisodeId,
    episodeOutlines: OUTLINES,
    novelChapters: CHAPTERS,
    characterCardIds: [],
    storyTimeEndByEpisode: [{ episodeId: 'ep-a', storyTimeEnd: 5 }],
    provenance: {
      source: 'workbench-answer',
      questionEntryId: '1',
      answerEntryId: '2',
      grantedAtMs: 1,
    },
    hash: testHash,
  });
  if (!built.ok) throw new Error(`fixture build failed: ${built.reason}`);
  return built.context;
}

const AUTHOR_CTX = mkCtx({ version: 1, hBoundary: 'target-chapter', pov: 'author' }); // target ep-b ordinal 1
const READER_CTX = mkCtx({ version: 1, hBoundary: 'target-chapter', pov: 'reader' });
const WHOLE_BOOK_CTX = mkCtx({ version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' });

function ctx(readContext?: NativeReadContext): ToolHandlerContext {
  return {
    params: { query: 'texas' },
    projectDir: '/proj/alpha',
    sessionId: 's1',
    abort: new AbortController().signal,
    readContext,
  };
}

describe('query_story host boundary and disclosure projection', () => {
  beforeEach(() => {
    getProject.mockReset().mockReturnValue({ projectId: 'p1' });
    searchClosure.mockReset();
    warn.mockReset();
    getDb.mockClear();
    readReadContextProjectFacts.mockReset().mockReturnValue(FACTS);
  });

  it.each([undefined, AUTHOR_CTX, READER_CTX, WHOLE_BOOK_CTX])(
    'refuses missing host proof even for a well-shaped serialized context',
    async (context) => {
      const result = await queryStoryHandler(ctx(context));
      expect(result.metadata).toMatchObject({
        ok: false,
        reason: 'retrieval-unavailable',
        error: 'read-context-unavailable',
      });
      expect(searchClosure).not.toHaveBeenCalled();
      expect(getDb).not.toHaveBeenCalled();
    },
  );

  it('refuses native answer revocation before facts or retrieval', async () => {
    const context = ctx(AUTHOR_CTX);
    context.validateReadContext = async () => {
      throw new Error('native-answer-revoked');
    };
    const result = await queryStoryHandler(context);
    expect(result.metadata).toMatchObject({ ok: false, error: 'native-answer-revoked' });
    expect(readReadContextProjectFacts).not.toHaveBeenCalled();
    expect(searchClosure).not.toHaveBeenCalled();
  });

  it('does not convert unreadable project facts into an empty eligible result', async () => {
    const context = ctx(AUTHOR_CTX);
    context.validateReadContext = async () => undefined;
    readReadContextProjectFacts.mockReturnValue(undefined);
    const result = await queryStoryHandler(context);
    expect(result.metadata).toMatchObject({ ok: false, error: 'read-context-work-mismatch' });
    expect(searchClosure).not.toHaveBeenCalled();
    expect(getDb).not.toHaveBeenCalled();
  });

  it('reports cancellation before host work instead of empty success', async () => {
    const context = ctx(AUTHOR_CTX);
    const controller = new AbortController();
    context.abort = controller.signal;
    context.validateReadContext = vi.fn(async () => undefined);
    controller.abort(new Error('cancelled-by-caller'));
    const result = await queryStoryHandler(context);
    expect(result.metadata).toMatchObject({ ok: false, reason: 'cancelled' });
    expect(context.validateReadContext).not.toHaveBeenCalled();
    expect(searchClosure).not.toHaveBeenCalled();
  });

  it('projects canonical order with gaps and author-only target pre-edit reference', () => {
    const author = computeChapterGateFromReadContext(AUTHOR_CTX, FACTS);
    const reader = computeChapterGateFromReadContext(READER_CTX, FACTS);
    expect(author.allowedChapterIds).toEqual(['ch-a', 'ch-b']);
    expect(author.byChapterId.get('ch-b')).toBe('eligible-target-pre-edit');
    expect(reader.allowedChapterIds).toEqual(['ch-a']);
    expect(
      computeChapterGateFromReadContext(
        mkCtx({ version: 1, hBoundary: 'target-chapter', pov: 'reader' }, 'ep-c'),
        FACTS,
      ).allowedChapterIds,
    ).toEqual(['ch-a', 'ch-b']);
  });

  it('keeps whole-book planning and unknown T explicit in the output contract', () => {
    expect(renderReadContextFooter(WHOLE_BOOK_CTX)).toContain('plan≠fact');
    expect(
      renderReadContextFooter({ ...READER_CTX, t: { kind: 'unknown', reason: 'no-window' } }),
    ).toContain('T=未知');
    expect(
      computeChapterGateFromReadContext(
        { ...AUTHOR_CTX, h: { kind: 'unavailable', reason: 'revoked' } },
        FACTS,
      ).allowedChapterIds,
    ).toEqual([]);
  });
});
