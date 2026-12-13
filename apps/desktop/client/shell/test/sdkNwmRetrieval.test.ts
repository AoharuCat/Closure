import { describe, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  narrativeReadUsageSchema,
  type SdkNwmChunk,
  type SdkNwmOperationResult,
  type SourceRef,
} from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import type {
  NarrativeEntryProof,
  NarrativeReadScope,
} from '../main/db/narrativeReadQualification';
import {
  retrieveSdkNwmEvidence,
  sdkNwmProvenanceCandidates,
  sdkNwmRanks,
} from '../main/graphRag/retrieval';
import { narrativeReadUsage, storyNarrativeReadUsage } from '../main/graphRag/narrativeReadUsage';
import type { SdkNwmStoryChannel } from '../main/graphRag/query';

const source: SourceRef = {
  work: { namespace: 'project', registryId: '00001', workId: 'synthetic-book' },
  domain: 'chapter-file',
  sourceId: 'chapter',
  clock: 'chapter-file-sha',
  revision: 'a'.repeat(64),
};
const binding = {
  projectId: '00001',
  viewId: 'view',
  generationId: 'generation',
  sourceSetSha256: 'b'.repeat(64),
  extractionRecipeId: 'e',
  embeddingRecipeId: 'v',
};
const chunk: SdkNwmChunk = {
  id: 'entry-one',
  text: '持有玉佩',
  source,
  span: { start: 7, end: 11 },
};
const proof: NarrativeEntryProof = {
  entryId: chunk.id,
  sourceRef: source,
  label: 'eligible',
  byteStatus: 'verified-current',
  indexHash: null,
  charStart: 7,
  charEnd: 11,
};
const proofs = () => new Map([[chunk.id, proof]]);
function result(selected: string[] = ['sdk-one']): SdkNwmOperationResult {
  return {
    binding,
    graphName: 'owned-view',
    chunks: [
      { sdkId: 'sdk-one', chunk },
      { sdkId: 'sdk-unselected', chunk: { ...chunk, id: 'unselected', text: '隐藏身份' } },
    ],
    data: {
      metadata: {
        provenance: {
          chunks: selected.map((id) => ({ id, text: chunk.text })),
          entities: [],
          facts: ['This string is not evidence.'],
        },
      },
    },
  };
}

describe('SDK structured source mapping', () => {
  function readScope() {
    const built = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader', storyTime: 7 },
      projectPath: 'synthetic',
      workId: 'synthetic-book',
      sessionId: 's',
      originalRequestId: 'original',
      targetEpisodeId: 'target',
      episodeOutlines: [
        { id: 'before', index: 0 },
        { id: 'target', index: 1 },
      ],
      novelChapters: [
        { id: 'chapter', sort_order: 0 },
        { id: 'target-chapter', sort_order: 1 },
      ],
      characterCardIds: [],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'synthetic-selection' },
      hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    });
    if (!built.ok) throw new Error(built.reason);
    return {
      context: built.context,
      proofs: proofs(),
      diagnostics: { examined: 1, eligible: 1, exclusions: {} },
    } as NarrativeReadScope;
  }

  it('reports actual SDK evidence delivered, deduplicates channels and omits native internals', () => {
    const reading = readScope();
    const selected = sdkNwmProvenanceCandidates(result(), proofs());
    const channel: SdkNwmStoryChannel = {
      signal: new AbortController().signal,
      status: {
        state: 'ready',
        generationId: binding.generationId,
        candidates: { multipath: 1, neighbors: 1 },
      },
      selection: {
        binding,
        channels: [
          { kind: 'multipath', chunks: selected.chunks },
          { kind: 'neighbors', chunks: selected.chunks },
        ],
        assertCurrent: () => {},
      },
    };
    const usage = narrativeReadUsageSchema.parse(
      storyNarrativeReadUsage(reading, channel, [chunk.id], []),
    );
    expect(usage).toMatchObject({
      kind: 'story',
      status: 'available',
      actualTime: 'unverified',
      sourceCount: 1,
      scope: {
        workId: reading.context.workId,
        contextSha256: reading.context.contextSha256,
        h: reading.context.h,
        t: reading.context.t,
        pov: reading.context.pov,
      },
      sdk: { state: 'ready', candidates: { multipath: 1, neighbors: 1 }, deliveredHitCount: 1 },
    });
    expect(usage.scope).not.toHaveProperty('binding');
    expect(usage.scope).not.toHaveProperty('provenance');
    expect(usage.sdk).not.toHaveProperty('generationId');
    expect(JSON.stringify(usage)).not.toContain(chunk.text);
    expect(storyNarrativeReadUsage(reading, channel, [], ['total-token-budget'])).toMatchObject({
      status: 'partial',
      sourceCount: 0,
      sdk: { deliveredHitCount: 0 },
      gaps: ['total-token-budget'],
    });
    channel.status = {
      state: 'ready',
      generationId: 'g',
      candidates: { multipath: 0, neighbors: 0 },
    };
    channel.selection = {
      binding,
      channels: [
        { kind: 'multipath', chunks: sdkNwmProvenanceCandidates(result([]), proofs()).chunks },
      ],
      assertCurrent: () => {},
    };
    expect(storyNarrativeReadUsage(reading, channel, [chunk.id], []).sdk).toEqual({
      state: 'ready',
      candidates: { multipath: 0, neighbors: 0 },
      deliveredHitCount: 0,
    });
  });

  it.each([
    { state: 'disabled' },
    { state: 'index-required', reason: 'absent' },
    { state: 'unavailable', reason: 'runtime-not-started' },
  ] as const)(
    'keeps the actual SDK $state outcome distinct from local delivered sources',
    (status) => {
      const usage = narrativeReadUsageSchema.parse(
        storyNarrativeReadUsage(
          readScope(),
          { signal: new AbortController().signal, status },
          [chunk.id],
          [],
        ),
      );
      expect(usage.sdk).toEqual(status);
      expect(usage.sourceCount).toBe(1);
      expect(usage.status).toBe(status.state === 'disabled' ? 'available' : 'partial');
      expect(usage.sdk).not.toHaveProperty('deliveredHitCount');
    },
  );

  it('does not upgrade selected legacy/unknown T or unverified source rows into actual evidence', () => {
    const reading = readScope();
    for (const t of [
      { kind: 'unknown', reason: 'not-selected' },
      { kind: 'ordinal-bound', ceiling: 7 },
    ] as const) {
      const usage = narrativeReadUsage(
        'world',
        { ...reading.context, t },
        { status: 'available', actualTime: 'qualified', gaps: [] },
      );
      expect(usage.actualTime).toBe('unverified');
      expect(usage).not.toHaveProperty('sdk');
    }
    reading.proofs.set(chunk.id, { ...proof, byteStatus: 'unverified' });
    const usage = storyNarrativeReadUsage(reading, undefined, [chunk.id], []);
    expect(usage.status).toBe('partial');
    expect(usage).not.toHaveProperty('sourceCount');
    expect(usage.gaps).toContain('delivered-source-unverified');
  });

  it('uses selected provenance order, not the complete graph inventory or answer prose', () => {
    const mapped = sdkNwmProvenanceCandidates(result(), proofs());
    expect(mapped.chunks).toEqual([chunk]);
    expect(sdkNwmProvenanceCandidates(result([]), proofs()).chunks).toEqual([]);
  });

  it('preserves distinct identities for identical text at different sources', () => {
    const second = {
      ...chunk,
      id: 'entry-two',
      source: { ...source, sourceId: 'another-chapter' },
    };
    const input = result();
    input.chunks.push({ sdkId: 'sdk-two', chunk: second });
    input.data = {
      metadata: {
        provenance: {
          chunks: [
            { id: 'sdk-two', text: chunk.text },
            { id: 'sdk-one', text: chunk.text },
          ],
          entities: [],
        },
      },
    };
    const qualified = proofs();
    qualified.set(second.id, { ...proof, entryId: second.id, sourceRef: second.source });
    expect(sdkNwmProvenanceCandidates(input, qualified).chunks.map((item) => item.id)).toEqual([
      second.id,
      chunk.id,
    ]);
  });

  it('refuses missing IDs, altered text and source revisions instead of guessing citations', () => {
    expect(() => sdkNwmProvenanceCandidates(result(['missing']), proofs())).toThrow(
      'provenance-text-mismatch',
    );
    const altered = result();
    altered.chunks[0] = { sdkId: 'sdk-one', chunk: { ...chunk, text: '伪造文本' } };
    expect(() => sdkNwmProvenanceCandidates(altered, proofs())).toThrow('provenance-text-mismatch');
    const stale = result();
    stale.chunks[0] = {
      sdkId: 'sdk-one',
      chunk: { ...chunk, source: { ...source, revision: 'c'.repeat(64) } },
    };
    expect(() => sdkNwmProvenanceCandidates(stale, proofs())).toThrow(
      'provenance-outside-current-scope',
    );
    expect(() => sdkNwmProvenanceCandidates(result(), new Map())).toThrow(
      'provenance-outside-current-scope',
    );
  });

  it('contributes one rank per channel and uses current qualified local text', () => {
    const assertCurrent = vi.fn();
    const selection = {
      binding,
      channels: [
        { kind: 'multipath' as const, chunks: [chunk, chunk] },
        { kind: 'neighbors' as const, chunks: [chunk] },
      ],
      assertCurrent,
    };
    expect(sdkNwmRanks(selection, new Map([[chunk.id, chunk.text]]))).toEqual(
      new Map([[chunk.id, [1, 1]]]),
    );
    expect(sdkNwmRanks(selection, new Map())).toEqual(new Map());
    expect(() => sdkNwmRanks(selection, new Map([[chunk.id, '已修改']]))).toThrow(
      'current-entry-text-mismatch',
    );
    assertCurrent.mockImplementation(() => {
      throw new Error('source-revoked');
    });
    expect(() => sdkNwmRanks(selection, new Map([[chunk.id, chunk.text]]))).toThrow(
      'source-revoked',
    );
  });

  it('expands one bounded neighborhood using its own mapped evidence and the same authority', async () => {
    const retrieved = result();
    retrieved.data = {
      metadata: {
        provenance: {
          chunks: [{ id: 'sdk-one', text: chunk.text }],
          entities: [{ id: 'entity-one' }],
        },
      },
    };
    const execute = vi
      .fn()
      .mockResolvedValueOnce(retrieved)
      .mockResolvedValueOnce({
        ...result(),
        data: {
          rows: [
            ['entity-one', 'entity-two', 'relation', 'holds', 'untrusted description', ['sdk-one']],
          ],
        },
      });
    const assertCurrent = vi.fn();
    const lease = {
      binding,
      generationId: binding.generationId,
      execute,
      assertCurrent,
      release: vi.fn(),
    };
    const authority = {
      signal: new AbortController().signal,
      revalidate: vi.fn(async () => {}),
      assertCurrent,
      callback: vi.fn(),
    };
    const selected = await retrieveSdkNwmEvidence({
      lease,
      authority,
      query: '玉佩在谁手里',
      topK: 8,
      proofs: proofs(),
      assertCurrent,
    });
    expect(execute.mock.calls.map((call) => call[0])).toEqual([
      { method: 'retrieve', query: '玉佩在谁手里', topK: 8 },
      { method: 'read', template: 'neighbors', ids: ['entity-one'], limit: 16 },
    ]);
    expect(execute.mock.calls.every((call) => call[1] === authority)).toBe(true);
    expect(selected.channels.map((channel) => channel.chunks)).toEqual([[chunk], [chunk]]);
    expect(lease.release).not.toHaveBeenCalled(); // Handler owns ranking/assembly and final release.
  });
});
