import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SourceUpdateDesktopApi,
  WorkbenchSourceUpdateView,
  WorkbenchSourceUpdateFindResult,
} from '@closure/shared-contracts';
import { SOURCE_UPDATE_PAGE_MAX_BYTES } from '@closure/shared-contracts';
import {
  inspectSourceUpdates,
  prepareSourceUpdate,
  readSourceUpdate,
  findSourceUpdates,
  startSourceUpdate,
  cancelSourceUpdate,
  reconcileSourceUpdate,
} from '../src/shared/api/sourceUpdates';

const operation = {
  projectPath: '/work',
  sessionId: 'source-update:1',
  originalRequestId: 'source-update:1#1',
};
const hash = 'a'.repeat(64);
const prepare = {
  projectPath: '/work',
  actionId: 'author-action',
  chapterIds: ['chapter-1'],
  stages: ['summary'] as const,
};
const action = { operation, expectedPacketHash: hash };
function view(): WorkbenchSourceUpdateView {
  const work = { namespace: 'project' as const, workId: 'work-id', registryId: '00001' };
  return {
    operation,
    conversationId: '1',
    submissionId: '1',
    inputEntryId: '1',
    packetHash: hash,
    state: 'prepared',
    facts: [],
    packet: {
      version: 1,
      purpose: 'source-update',
      actionId: prepare.actionId,
      projectPath: '/work',
      work,
      selections: [
        {
          chapterId: 'chapter-1',
          episodeId: 'episode-1',
          episodeIndex: 1,
          rawChapterSha256: hash,
          draftSha256: hash,
          sourceRefs: [
            {
              work,
              domain: 'chapter-file',
              sourceId: 'chapter-1',
              clock: 'chapter-file-sha',
              revision: hash,
            },
          ],
        },
      ],
      stages: ['summary'],
      recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: hash },
      steps: [],
      models: [],
      budget: null,
      sourceBasisSha256: hash,
      capturedAtMs: 1,
      unavailableStages: [],
    },
  };
}
function found(): WorkbenchSourceUpdateFindResult {
  const v = view();
  return {
    items: [
      {
        operation: v.operation,
        conversationId: v.conversationId,
        submissionId: v.submissionId,
        inputEntryId: v.inputEntryId,
        packetHash: v.packetHash,
        packet: v.packet,
        state: v.state,
      },
    ],
  };
}
const api = {
  inspectSourceUpdates: vi.fn(),
  prepareNativeSourceUpdate: vi.fn(),
  readNativeSourceUpdate: vi.fn(),
  findNativeSourceUpdates: vi.fn(),
  startNativeSourceUpdate: vi.fn(),
  cancelNativeSourceUpdate: vi.fn(),
  reconcileNativeSourceUpdate: vi.fn(),
} satisfies SourceUpdateDesktopApi;
beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { system: { ...api } },
  });
  for (const [name, port] of Object.entries(api))
    port.mockResolvedValue(
      name === 'findNativeSourceUpdates'
        ? found()
        : name === 'inspectSourceUpdates'
          ? catalog()
          : view(),
    );
});
function catalog() {
  const v = view();
  const current = { status: 'current' as const };
  return {
    projectPath: '/work',
    work: v.packet.work,
    checkedAtMs: 1,
    items: [
      {
        chapterId: 'chapter-1',
        episodeId: 'episode-1',
        episodeIndex: 1,
        source: v.packet.selections[0]!.sourceRefs[0],
        sourceState: current,
        world: current,
        summary: current,
        index: { status: 'partial' as const, reason: 'pending-embed' },
      },
    ],
  };
}
describe('source-update canonical browser reader and author actions', () => {
  it('passes the explicit resume identity only to start; cancel and reconcile remain strict', async () => {
    await startSourceUpdate({ ...action, resumeActionId: 'stable-resume' });
    expect(api.startNativeSourceUpdate).toHaveBeenCalledExactlyOnceWith({
      ...action,
      resumeActionId: 'stable-resume',
    });
    await expect(
      cancelSourceUpdate({ ...action, resumeActionId: 'injected' } as never),
    ).rejects.toThrow();
    await expect(
      reconcileSourceUpdate({ ...action, resumeActionId: 'injected' } as never),
    ).rejects.toThrow();
    expect(api.cancelNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.reconcileNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('uses all six exact ports; readonly inspection never starts, prepares or retries an action', async () => {
    await readSourceUpdate({ operation });
    await findSourceUpdates({ projectPath: '/work', actionId: prepare.actionId });
    await inspectSourceUpdates({ projectPath: '/work', chapterIds: ['chapter-1'] });
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
    await prepareSourceUpdate({ ...prepare, stages: ['summary'] });
    await startSourceUpdate(action);
    await cancelSourceUpdate(action);
    await reconcileSourceUpdate(action);
    for (const port of Object.values(api)) expect(port).toHaveBeenCalledTimes(1);
    expect(api.prepareNativeSourceUpdate).toHaveBeenCalledWith({ ...prepare, stages: ['summary'] });
    expect(api.reconcileNativeSourceUpdate).toHaveBeenCalledWith(action);
  });
  it.each(['operation', 'packet-hash', 'selection', 'stages', 'action'] as const)(
    'rejects substituted %s without falling back to another action',
    async (kind) => {
      const value = view();
      if (kind === 'operation') value.operation = { ...operation, originalRequestId: 'foreign' };
      if (kind === 'packet-hash') value.packetHash = 'b'.repeat(64);
      if (kind === 'selection') {
        value.packet.selections[0]!.chapterId = 'other';
        value.packet.selections[0]!.sourceRefs[0]!.sourceId = 'other';
      }
      if (kind === 'stages') value.packet.stages = ['index'];
      if (kind === 'action') value.packet.actionId = 'foreign-action';
      if (kind === 'operation' || kind === 'packet-hash') {
        api.startNativeSourceUpdate.mockResolvedValueOnce(value);
        await expect(startSourceUpdate(action)).rejects.toThrow();
      } else {
        api.prepareNativeSourceUpdate.mockResolvedValueOnce(value);
        await expect(prepareSourceUpdate({ ...prepare, stages: ['summary'] })).rejects.toThrow();
      }
      expect(api.reconcileNativeSourceUpdate).not.toHaveBeenCalled();
      expect(api.cancelNativeSourceUpdate).not.toHaveBeenCalled();
    },
  );
  it('does not replace a lost response with an automatic new preparation or start', async () => {
    api.prepareNativeSourceUpdate.mockRejectedValueOnce(new Error('response-lost'));
    await expect(prepareSourceUpdate({ ...prepare, stages: ['summary'] })).rejects.toThrow(
      'response-lost',
    );
    expect(api.prepareNativeSourceUpdate).toHaveBeenCalledTimes(1);
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('refuses invalid author input before any IPC', async () => {
    await expect(
      prepareSourceUpdate({ ...prepare, stages: ['summary'], chapterIds: [] }),
    ).rejects.toThrow();
    expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('rejects unrelated find results and oversized pages', async () => {
    await expect(
      findSourceUpdates({ projectPath: '/work', actionId: 'different' }),
    ).rejects.toThrow('response-find-mismatch');
    const value = view();
    value.facts.push({
      kind: 'entry',
      key: '1',
      conversationId: '1',
      raw: { text: 'x'.repeat(SOURCE_UPDATE_PAGE_MAX_BYTES) },
    });
    api.readNativeSourceUpdate.mockResolvedValueOnce(value);
    await expect(readSourceUpdate({ operation })).rejects.toThrow('response-too-large');
    expect(api.startNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it.each(['work', 'chapter', 'count', 'unproved-current'] as const)(
    'catalog rejects substituted %s',
    async (kind) => {
      const value = catalog();
      if (kind === 'work')
        value.items[0]!.source = {
          ...value.items[0]!.source!,
          work: { ...value.work, workId: 'foreign' },
        };
      if (kind === 'chapter') value.items[0]!.chapterId = 'foreign';
      if (kind === 'count') value.items = [];
      if (kind === 'unproved-current') delete (value.items[0] as { source?: unknown }).source;
      api.inspectSourceUpdates.mockResolvedValueOnce(value);
      await expect(
        inspectSourceUpdates({ projectPath: '/work', chapterIds: ['chapter-1'] }),
      ).rejects.toThrow();
      expect(api.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    },
  );
});
