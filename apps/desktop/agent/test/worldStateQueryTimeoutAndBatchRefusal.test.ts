import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildNativeReadContext, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

const port = vi.hoisted(() => ({
  execute: vi.fn(),
  get: vi.fn(),
}));

vi.mock('../src/gateway', () => ({ executeChainToolCall: port.execute }));
vi.mock('../src/nodes/native-chapter-operation', () => ({
  currentNativeChapterOperation: () => undefined,
  runResearchArchivePreparedRead: async (
    _toolId: string,
    _params: Record<string, unknown>,
    execute: () => Promise<unknown>,
  ) => execute(),
}));
vi.mock('../src/tool/registry', () => ({ registry: { get: port.get } }));

import { logger } from '../src/logger';
import {
  fetchTaskWorldMemoryViaTool,
  QUERY_STORY_TIMEOUT_MS,
  type WorldQuerySession,
} from '../src/nodes/world-state-query';
import { createSession, deleteSession, updateSessionPermissionMode } from '../src/agent/session';
import { closeDb } from '../src/agent/persistence';
import { endBatchTool, startBatchTool } from '../src/tool/batch-tools';
import { clearActiveBatchStamp } from '../src/tool/batch-state';
import { rmBestEffort } from './rmBestEffort';

function makeSession(abort = new AbortController().signal): WorldQuerySession {
  const result = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author', storyTime: 10 },
    projectPath: '.',
    sessionId: 'sess-timeout',
    workId: 'work',
    originalRequestId: 'req-1',
    targetEpisodeId: 'ep1',
    episodeOutlines: [
      { id: 'ep0', index: 0 },
      { id: 'ep1', index: 1 },
    ],
    novelChapters: [],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q', answerEntryId: 'a' },
    hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!result.ok) throw new Error(result.reason);
  return {
    sessionId: 'sess-timeout',
    abort,
    readContext: result.context,
    nativeTurnReference: { sessionId: 'sess-timeout', originalRequestId: 'req-1' },
  };
}

describe('Run 22 P0: world-state-query timeout fuse & batchRefusal metadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exports 18_000ms default timeout and degrades query_story hang cleanly without leaking timers or unhandled rejections', async () => {
    expect(QUERY_STORY_TIMEOUT_MS).toBe(18_000);
    let rejectLate!: (err: Error) => void;
    port.get.mockImplementation((toolId: string) =>
      toolId === 'query_story' ? { id: 'query_story' } : undefined,
    );
    port.execute.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectLate = reject;
        }),
    );

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const memory = await fetchTaskWorldMemoryViaTool('.', {
      cardIds: ['char-a'],
      query: 'forest clue',
      session: makeSession(),
      queryStoryTimeoutMs: 25,
    });

    expect(memory.evidence).toBeUndefined();
    expect(memory.gaps).toContain('writing-memory-evidence-timeout');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-timeout', timeoutMs: 25 }),
      'writing-memory-evidence-timeout',
    );
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
    warnSpy.mockRestore();

    // Late rejection after timeout must not trigger unhandledRejection.
    rejectLate(new Error('late-provider-failure'));
    await Promise.resolve();
  });

  it('does not swallow parent AbortSignal when query_story fails on abort', async () => {
    const controller = new AbortController();
    port.get.mockImplementation((toolId: string) =>
      toolId === 'query_story' ? { id: 'query_story' } : undefined,
    );
    port.execute.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
          setTimeout(() => controller.abort(), 5);
        }),
    );

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await expect(
      fetchTaskWorldMemoryViaTool('.', {
        cardIds: ['char-a'],
        query: 'forest clue',
        session: makeSession(controller.signal),
        queryStoryTimeoutMs: 500,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('batchRefusal always emits metadata.ok === false and refusalReason on start_batch and end_batch', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-batch-refusal-'));
    let sessionId: string | undefined;
    try {
      mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME), { recursive: true });
      writeFileSync(
        path.join(projectPath, 'project.yaml'),
        JSON.stringify({ name: 'RefusalTest', novel: { chapters: [] } }),
      );
      const session = createSession({ projectPath });
      sessionId = session.id;
      updateSessionPermissionMode(session.id, 'readonly');
      const ctx = { sessionId: session.id, projectPath, abort: new AbortController().signal };

      const startRes = await startBatchTool.execute(
        { chapterIds: ['ch1'], intent: 'test refusal' },
        ctx,
      );
      expect(startRes.metadata).toMatchObject({ ok: false });
      expect(typeof (startRes.metadata as { refusalReason?: unknown })?.refusalReason).toBe(
        'string',
      );
      expect(startRes.effectEvidence).toMatchObject({ applied: false, noEffect: true });

      const endRes = await endBatchTool.execute({ summary: 'no active batch' }, ctx);
      expect(endRes.metadata).toMatchObject({ ok: false });
      expect(typeof (endRes.metadata as { refusalReason?: unknown })?.refusalReason).toBe('string');
      expect(endRes.effectEvidence).toMatchObject({ applied: false, noEffect: true });
    } finally {
      if (sessionId) {
        clearActiveBatchStamp(sessionId);
        deleteSession(sessionId, projectPath);
      }
      closeDb(projectPath);
      rmBestEffort(projectPath);
    }
  });
});
