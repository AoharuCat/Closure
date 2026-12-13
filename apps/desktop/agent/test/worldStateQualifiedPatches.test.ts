import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildNativeReadContext, type WorldPatch } from '@closure/shared-contracts';
const port = vi.hoisted(() => ({ execute: vi.fn(), get: vi.fn(), readContext: vi.fn() }));
vi.mock('../src/gateway', () => ({ executeChainToolCall: port.execute }));
vi.mock('../src/nodes/native-chapter-operation', () => ({
  currentNativeChapterOperation: () => ({ readToolContext: port.readContext }),
  runResearchArchivePreparedRead: async (
    _toolId: string,
    _params: Record<string, unknown>,
    execute: () => Promise<unknown>,
  ) => execute(),
}));
vi.mock('../src/tool/registry', () => ({ registry: { get: port.get } }));
import {
  fetchWorldStateSnapshotsViaTool,
  fetchWorldPatchesViaTool,
  type WorldQuerySession,
} from '../src/nodes/world-state-query';
function session(): WorldQuerySession {
  const result = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author', storyTime: 10 },
    projectPath: '.',
    sessionId: 's',
    workId: 'work',
    originalRequestId: 'original',
    targetEpisodeId: 'ep',
    episodeOutlines: [{ id: 'ep', index: 0 }],
    novelChapters: [],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q', answerEntryId: 'a' },
    hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!result.ok) throw new Error(result.reason);
  return {
    sessionId: 's',
    abort: new AbortController().signal,
    readContext: result.context,
    nativeTurnReference: { sessionId: 's', originalRequestId: 'original' },
  };
}
const patch: WorldPatch = {
  id: 'p',
  sliceId: 'slice',
  subjectId: 'a',
  storyTime: 2,
  path: '/believes/key',
  op: 'replace',
  value: 'owned belief',
  axis: 'cognitive',
  source: 'derived',
};
describe('qualified patch-only representation reaches the actual raw-patch consumer', () => {
  it('consumes top-level cognitive patches with empty slice metadata and no fallback', async () => {
    port.get.mockReset().mockReturnValue({ id: 'query_world_slice' });
    port.execute.mockReset().mockResolvedValue({
      title: 'world',
      output: '',
      metadata: { ok: true, slices: [], patches: [patch], completeness: 'qualified-sources' },
    });
    expect(await fetchWorldPatchesViaTool('.', session())).toEqual([patch]);
    expect(port.execute).toHaveBeenCalledOnce();
    expect(port.get).toHaveBeenCalledOnce();
  });
  it('retains the supported slice representation for unfiltered qualified positives', async () => {
    port.get.mockReset().mockReturnValue({ id: 'query_world_slice' });
    port.execute.mockReset().mockResolvedValue({
      metadata: { ok: true, slices: [{ patches: [patch] }], completeness: 'qualified-sources' },
    });
    expect(await fetchWorldPatchesViaTool('.', session())).toEqual([patch]);
  });
  it.each([
    { ok: true, slices: [], patches: [patch], completeness: 'partial-unverified' },
    {
      ok: true,
      slices: [],
      patches: [{ ...patch, axis: 'invented' }],
      completeness: 'qualified-sources',
    },
  ])(
    'refuses incomplete or malformed producer records without a legacy query',
    async (metadata) => {
      port.get.mockReset().mockReturnValue({ id: 'query_world_slice' });
      port.execute.mockReset().mockResolvedValue({ metadata });
      await expect(fetchWorldPatchesViaTool('.', session())).rejects.toThrow('read-context-world-');
      expect(port.execute).toHaveBeenCalledOnce();
      expect(port.get).toHaveBeenCalledOnce();
    },
  );
});

// This suite exercises the actual helper and compiler caller. Host/source proof
// is exercised separately by the real SQLite/source handler suite.
describe('single fixed batch for every requested snapshot', () => {
  it('deduplicates one request and strictly restores original order and duplicates', async () => {
    port.readContext.mockReturnValue(session());
    port.get.mockReset().mockReturnValue({ id: 'build_world_snapshot' });
    port.execute.mockReset().mockImplementation(async ({ params }) => ({
      metadata: {
        ok: true,
        completeness: 'qualified-sources',
        snapshots: params.ats.map((at: number) => ({
          at,
          subjects: [{ subjectId: 'a', state: { location: String(at) }, issueCount: 0 }],
        })),
      },
    }));
    const results = await fetchWorldStateSnapshotsViaTool('.', [2, 1, 2], {
      subjectCap: 1,
      attrs: ['location'],
    });
    expect(results?.map((snapshot) => snapshot?.subjects[0].state)).toEqual([
      { location: '2' },
      { location: '1' },
      { location: '2' },
    ]);
    expect(port.execute).toHaveBeenCalledOnce();
    expect(port.execute.mock.calls[0][0].params).toEqual({
      ats: [2, 1],
      projection: 'state',
      readOnly: true,
      subjectCap: 1,
      attrs: ['location'],
    });
  });
  it('refuses more than 32 unique times before any dispatch while permitting many duplicates', async () => {
    port.readContext.mockReturnValue(session());
    port.get.mockReset();
    port.execute.mockReset();
    await expect(
      fetchWorldStateSnapshotsViaTool(
        '.',
        Array.from({ length: 33 }, (_, i) => i),
      ),
    ).rejects.toThrow('read-context-world-batch-limit:32-unique-times');
    expect(port.get).not.toHaveBeenCalled();
    expect(port.execute).not.toHaveBeenCalled();
    port.get.mockReturnValue({ id: 'build_world_snapshot' });
    port.execute.mockResolvedValue({
      metadata: {
        ok: true,
        completeness: 'qualified-sources',
        snapshots: [{ at: 1, subjects: [] }],
      },
    });
    expect(await fetchWorldStateSnapshotsViaTool('.', Array(40).fill(1))).toHaveLength(40);
    expect(port.execute).toHaveBeenCalledOnce();
  });
  it('brief compiler preserves the explicit over-limit failure rather than compiling an empty world', async () => {
    const { createBriefCompilerNode } = await import('../src/nodes/brief-compiler-node');
    const run = {
      runId: 'run',
      projectPath: '.',
      status: 'running' as const,
      currentNodeId: null,
      completedNodes: [],
      pendingNodes: [],
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      artifacts: {
        chapter_brief_input: { episodeId: 'ep', brief: {} },
        scene_graph: {
          nodes: Array.from({ length: 33 }, (_, i) => ({
            id: `s-${i}`,
            episodeId: 'ep',
            storyTime: i,
            presentationOrder: { chapter: 0, pos: i },
            lineTags: [],
          })),
          edges: [],
          lines: [],
          art_overrides: [],
          version: 1,
        },
      },
    };
    port.get.mockReset();
    port.execute.mockReset();
    await expect(createBriefCompilerNode().run({ run, requirement: '' })).rejects.toThrow(
      'read-context-world-batch-limit:32-unique-times',
    );
    expect(run.artifacts).not.toHaveProperty('chapter_brief');
    expect(port.execute).not.toHaveBeenCalled();
  });
});
