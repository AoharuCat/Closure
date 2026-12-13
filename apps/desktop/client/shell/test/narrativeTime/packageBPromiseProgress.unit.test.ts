import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  episodeOutlineSchema,
  nativeReadContextSchema,
  promiseEntrySchema,
  promiseRegistrySchema,
  sceneGraphSchema,
  type SourceQualification,
  type SourceRef,
  type DerivedQualification,
} from '@closure/shared-contracts';

const mockCapture = vi.hoisted(() => vi.fn());

vi.mock('../../main/narrativeTime/packageBSourceCapture', () => ({
  capturePackageBSourceEvidence: mockCapture,
}));

import { readPackageBPromiseProgress } from '../../main/narrativeTime/packageBPromiseProgress';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const WORK = { namespace: 'project' as const, workId: 'work-p24', registryId: '10001' };

function makeRef(sourceId: string, domain: SourceRef['domain'] = 'chapter-file'): SourceRef {
  return {
    work: WORK,
    domain,
    sourceId,
    clock:
      domain === 'project-document'
        ? 'project-document-version'
        : domain === 'world-generation'
          ? 'source-generation'
          : 'chapter-file-sha',
    revision: domain === 'project-document' ? '7' : HASH_A,
    contentHash: HASH_A,
  };
}

function makeCurrent(source: SourceRef): SourceQualification {
  return { status: 'current', expected: source, observed: source, checkedAtMs: 1 };
}

function makeDerived(product: SourceRef, deps: SourceRef[]): DerivedQualification {
  return {
    ...makeCurrent(product),
    product,
    dependencies: deps.map((d) => ({ ref: d, qualification: makeCurrent(d) })),
  };
}

describe('P2-4 packageBPromiseProgress payoff -> fulfilled + resolvedChapter', () => {
  beforeEach(() => {
    mockCapture.mockReset();
  });

  it('当 payoff 节拍经正文验证且 conclusion=fulfills 时推进状态为 fulfilled 并记录 resolvedChapter', async () => {
    const docRef = makeRef('project.yaml', 'project-document');
    const ep1Ref = makeRef('chapters/chapter-1.md');
    const ep2Ref = makeRef('chapters/chapter-2.md');
    const genRef = makeRef('ep2#1', 'world-generation');
    const context = nativeReadContextSchema.parse({
      version: 1,
      projectPath: '/tmp/work-p24',
      sessionId: 'sess-1',
      workId: WORK.workId,
      originalRequestId: 'req-1',
      target: { episodeId: 'episode-2', targetOrdinal: 1 },
      presentationOrder: { orderedEpisodeIds: ['episode-1', 'episode-2'], witnessSha256: HASH_A },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'unknown', reason: 'textual-mode' },
      pov: { kind: 'author' },
      provenance: { source: 'manual-chapter', manualActionId: 'act-1' },
      contextSha256: HASH_B,
    });
    const episodes = [
      episodeOutlineSchema.parse({ id: 'episode-1', index: 0, title: 'Ch1' }),
      episodeOutlineSchema.parse({ id: 'episode-2', index: 1, title: 'Ch2' }),
    ];
    const graph = sceneGraphSchema.parse({
      nodes: [
        {
          id: 's1',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          presentationSpans: [{ episodeId: 'episode-1', pos: 0 }],
        },
        {
          id: 's2',
          storyTime: 2,
          presentationOrder: { chapter: 1, pos: 0 },
          presentationSpans: [{ episodeId: 'episode-2', pos: 0 }],
        },
      ],
      edges: [],
      lines: [],
    });
    const registryValue = promiseRegistrySchema.parse({
      promises: [
        promiseEntrySchema.parse({
          id: 'p-jade-seal',
          title: '玉玺伏笔',
          summary: '碎裂声中揭晓旧印',
          status: 'open',
          autoFulfill: true,
        }),
      ],
      beats: [],
      arrangements: [],
    });
    const captureId = 'cap-p24';
    const baseAcceptance = {
      operation: { projectPath: '/tmp/work-p24', sessionId: 'sess-1', originalRequestId: 'req-0' },
      packetHash: HASH_A,
      originalEntryId: 'entry-1',
      receipt: { occurrenceKey: 'occ-key-1', paramsHash: HASH_B },
    };

    mockCapture.mockResolvedValue({
      assertCurrent: vi.fn(async () => {}),
      assertFinalSourcesCurrent: vi.fn(() => {}),
      value: {
        captureId,
        contextSha256: context.contextSha256,
        context,
        documentSource: { ref: docRef, qualification: makeCurrent(docRef) },
        worldSource: {
          qualification: makeDerived(genRef, [docRef, ep1Ref, ep2Ref]),
        },
        projectionSources: {
          captureId,
          contextSha256: context.contextSha256,
          scope: { status: 'qualified', context },
          registry: {
            status: 'available',
            value: registryValue,
            source: { ref: docRef, qualification: makeCurrent(docRef) },
          },
          structure: {
            graph,
            episodes,
            source: { ref: docRef, qualification: makeCurrent(docRef) },
          },
        },
        acceptedFacts: {
          promises: [
            {
              captureId,
              contextSha256: context.contextSha256,
              factId: 'fact-plant',
              occurrenceId: 'native:occ-plant',
              source: makeCurrent(ep1Ref),
              publication: makeDerived(genRef, [docRef, ep1Ref]),
              acceptance: {
                ...baseAcceptance,
                receipt: { occurrenceKey: 'occ-1', paramsHash: HASH_B },
              },
              annotation: {
                id: 'ann-plant',
                source: {
                  kind: 'published-source-span' as const,
                  version: 1 as const,
                  sourceRef: ep1Ref,
                  episodeId: 'episode-1',
                  span: {
                    coordinateSpace: 'chapter-body-bom-stripped-crlf-lf' as const,
                    bodyStart: 0,
                    bodyEnd: 6,
                    fullStart: 0,
                    fullEnd: 6,
                    spanSha256: HASH_A,
                  },
                },
                promise: {
                  occurrenceId: 'native:occ-plant',
                  promiseId: 'p-jade-seal',
                  sceneRef: 's1',
                  kind: 'plant',
                  semanticClaim: { conclusion: 'no-fulfillment', basisRefs: [ep1Ref] },
                },
              },
            },
            {
              captureId,
              contextSha256: context.contextSha256,
              factId: 'fact-payoff',
              occurrenceId: 'native:occ-payoff',
              source: makeCurrent(ep2Ref),
              publication: makeDerived(genRef, [docRef, ep2Ref]),
              acceptance: {
                ...baseAcceptance,
                receipt: { occurrenceKey: 'occ-2', paramsHash: HASH_B },
              },
              annotation: {
                id: 'ann-payoff',
                source: {
                  kind: 'published-source-span' as const,
                  version: 1 as const,
                  sourceRef: ep2Ref,
                  episodeId: 'episode-2',
                  span: {
                    coordinateSpace: 'chapter-body-bom-stripped-crlf-lf' as const,
                    bodyStart: 0,
                    bodyEnd: 8,
                    fullStart: 0,
                    fullEnd: 8,
                    spanSha256: HASH_A,
                  },
                },
                promise: {
                  occurrenceId: 'native:occ-payoff',
                  promiseId: 'p-jade-seal',
                  sceneRef: 's2',
                  kind: 'payoff',
                  semanticClaim: { conclusion: 'fulfills', basisRefs: [ep2Ref] },
                },
              },
            },
          ],
          cognition: [],
          actualTime: [],
        },
        gaps: [],
      },
    });

    const resp = await readPackageBPromiseProgress({
      projectDir: '/tmp/work-p24',
      sessionId: 'sess-1',
      params: {},
      abort: new AbortController().signal,
      readContext: context,
      nativeTurnReference: {
        sessionId: 'sess-1',
        originalRequestId: 'req-1',
        toolOccurrence: {
          callId: 'c1',
          toolName: 'query_promise',
          callIndex: 0,
          sourceMessageId: 'pi@1',
        },
      },
    } as never);

    const output = JSON.parse(resp.output);
    expect(output).toMatchObject({ ok: true });
    expect(resp.metadata?.ok).toBe(true);
    expect(output.entries).toHaveLength(1);
    expect(output.entries[0]).toMatchObject({
      disposition: 'automatic-fulfilled',
      resolvedChapter: 'episode-2',
      subject: { id: 'p-jade-seal', status: 'fulfilled' },
      progress: {
        stage: 'paid_off',
        fulfillment: 'fulfills',
        supportOccurrenceIds: ['native:occ-payoff'],
      },
    });
  });
});
