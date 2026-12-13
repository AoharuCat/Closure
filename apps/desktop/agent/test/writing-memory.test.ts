import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  nativeReadContextSchema,
  readContextTSchema,
  sceneGraphSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { chapterReviewContext } from '../../../../packages/shared-contracts/src/contracts/chapter-chain-artifacts';

// The source/authority boundary is injected here; these tests exercise the real
// consumer selection and time handling, without DB, providers or fabricated receipts.
const boundary = vi.hoisted(() => ({ execute: vi.fn(), tools: new Map<string, { id: string }>() }));
vi.mock('../src/tool/registry', () => ({
  registry: { get: (id: string) => boundary.tools.get(id) },
}));
vi.mock('../src/gateway', () => ({ executeChainToolCall: boundary.execute }));
import {
  fetchTaskWorldMemoryViaTool,
  fetchWorldPatchesViaTool,
  fetchWorldStateSnapshotViaTool,
  type WorldQuerySession,
} from '../src/nodes/world-state-query';
import { compileWritingMemory, selectWritingMemoryPlan } from '../src/nodes/writing-memory';
import { buildDraftWriterVars } from '../src/nodes/chapter-nodes';
import { formatCompactPromptKv } from '../src/utils/compactPromptKv';
import type { RunSnapshot } from '../src/contracts/run';

const actualTime = readContextTSchema.parse({
  kind: 'actual-ordinal-bound',
  point: '9007199254740993',
  ordinalDomainRef: {
    workId: 'TEST-work',
    domainId: 'actual-sequence',
    revision: '3',
    registrationSource: {
      work: { namespace: 'project', workId: 'TEST-work', registryId: '10001' },
      domain: 'project-document',
      sourceId: 'project.yaml',
      clock: 'project-document-version',
      revision: '7',
      contentHash: 'a'.repeat(64),
    },
  },
});
function session(t: NativeReadContext['t'] = actualTime): WorldQuerySession {
  const readContext = nativeReadContextSchema.parse({
    version: 1,
    projectPath: '/TEST-writing-memory',
    sessionId: 'TEST-session',
    workId: 'TEST-work',
    originalRequestId: 'TEST-original',
    target: { episodeId: 'ep1', chapterId: 'chapter1', targetOrdinal: 0 },
    presentationOrder: { orderedEpisodeIds: ['ep1'], witnessSha256: 'b'.repeat(64) },
    h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false },
    t,
    pov: { kind: 'character', subjectId: 'subject:lin', cardId: 'card:lin' },
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    contextSha256: 'c'.repeat(64),
  });
  return {
    sessionId: readContext.sessionId,
    readContext,
    abort: new AbortController().signal,
    nativeTurnReference: { originalRequestId: 'TEST-original', sessionId: readContext.sessionId },
  };
}
function actualState(time: NativeReadContext['t'] = actualTime) {
  return {
    time,
    fields: [
      {
        path: '/condition',
        state: { injury: 'Old but still effective' },
        conflicts: [],
        issueCount: 0,
      },
    ],
    knowledge: [
      {
        claim: { status: 'believes', value: 'A recorded belief' },
        acquisition: { status: 'qualified' },
        readerDisclosure: { status: 'unrecorded' },
      },
    ],
    evidenceOnly: [],
    gaps: [],
  };
}
beforeEach(() => {
  boundary.tools.clear();
  for (const id of ['query_world_slice', 'query_story', 'build_world_snapshot'])
    boundary.tools.set(id, { id });
  boundary.execute.mockReset();
  boundary.execute.mockImplementation(async ({ toolId }: { toolId: string }) =>
    toolId === 'query_story'
      ? {
          output: 'Qualified original prose',
          metadata: {
            ok: true,
            sourceEvidence: { source: 'revision-7' },
            diagnostics: { sdkNwm: { state: 'ready' } },
          },
        }
      : {
          output: '',
          metadata: {
            ok: true,
            time: actualTime,
            narrativeState: actualState(),
            support: ['qualified-support'],
            snapshots: [{ subjects: [], narrativeState: actualState() }],
            completeness: 'qualified-sources',
            domain: 'accepted-prose',
          },
        },
  );
});

describe('D8 task-related writing memory', () => {
  it('keeps actual domain/revision/string point and recorded perspective differences', async () => {
    const selected = session();
    const memory = await fetchTaskWorldMemoryViaTool('/TEST-writing-memory', {
      cardIds: ['card:lin', 'card:lin'],
      query: 'Enter the city',
      session: selected,
    });
    expect(memory).toMatchObject({
      scope: { t: actualTime },
      state: actualState(),
      support: ['qualified-support'],
      evidence: { text: 'Qualified original prose', sources: { source: 'revision-7' } },
      gaps: [],
    });
    const call = boundary.execute.mock.calls.find(
      ([input]) => input.toolId === 'query_world_slice',
    )![0];
    expect(call.params).toEqual({ subjectIds: ['card:lin', 'subject:lin'], withPatches: true });
    expect(call.ctx.readContext).toBe(selected.readContext);
    expect(call.ctx.nativeTurnReference).toBe(selected.nativeTurnReference);
    expect(call.ctx.abort).toBe(selected.abort);
    expect(JSON.stringify(memory)).toContain('9007199254740993');
  });

  it.each(['domain', 'revision', 'registration', 'point'] as const)(
    'withholds actual state when returned %s differs',
    async (change) => {
      const changed = structuredClone(actualTime);
      if (changed.kind !== 'actual-ordinal-bound') throw new Error('fixture');
      if (change === 'domain') changed.ordinalDomainRef.domainId = 'another-sequence';
      if (change === 'revision') changed.ordinalDomainRef.revision = '4';
      if (change === 'registration') changed.ordinalDomainRef.registrationSource.revision = '8';
      if (change === 'point') changed.point = '9007199254740992';
      boundary.execute.mockResolvedValueOnce({
        output: '',
        metadata: {
          ok: true,
          time: actualTime,
          narrativeState: actualState(changed),
          support: ['must-not-be-used'],
        },
      });
      const memory = await fetchTaskWorldMemoryViaTool('/TEST-writing-memory', {
        cardIds: ['card:lin'],
        query: 'City',
        session: session(),
      });
      expect(memory.state).toBeUndefined();
      expect(memory.support).toBeUndefined();
      expect(memory.gaps).toContain('writing-memory-actual-time-mismatch');
    },
  );

  it('unknown time withholds temporal projections and records a gap while keeping qualified textual evidence', async () => {
    const selected = session({ kind: 'unknown', reason: 'actual-time-not-recorded' });
    const memory = await fetchTaskWorldMemoryViaTool('/TEST-writing-memory', {
      cardIds: ['card:lin'],
      query: 'City',
      session: selected,
    });
    expect(memory.scope?.t).toEqual(selected.readContext!.t);
    expect(memory.state).toBeUndefined();
    expect(memory.gaps).toContain('writing-memory-time-unknown');
    expect(memory.evidence?.text).toBe('Qualified original prose');
    expect(
      await fetchWorldStateSnapshotViaTool('/TEST-writing-memory', undefined, {
        session: selected,
      }),
    ).toBeUndefined();
    expect(await fetchWorldPatchesViaTool('/TEST-writing-memory', selected)).toBeUndefined();
    expect(boundary.execute.mock.calls.map(([input]) => input.toolId)).toEqual(['query_story']);
  });

  it('does not use authored scene ordinals as actual snapshot cuts', async () => {
    const selected = session();
    expect(
      await fetchWorldStateSnapshotViaTool('/TEST-writing-memory', 12, { session: selected }),
    ).toBeUndefined();
    expect(boundary.execute).not.toHaveBeenCalled();
    expect(
      await fetchWorldStateSnapshotViaTool('/TEST-writing-memory', undefined, {
        session: selected,
      }),
    ).toEqual({ subjects: [], narrativeState: actualState() });
    expect(boundary.execute.mock.calls[0][0].params.at).toBeUndefined();
    expect(boundary.execute.mock.calls[0][0].ctx.readContext.t).toEqual(actualTime);
  });

  it('keeps partial evidence and explicit SDK/source gaps rather than fabricating completeness', async () => {
    boundary.execute
      .mockResolvedValueOnce({
        output: '',
        metadata: {
          ok: true,
          time: actualTime,
          narrativeState: { ...actualState(), gaps: ['assertion-time-or-domain-unknown'] },
          completeness: 'partial-unverified',
        },
      })
      .mockResolvedValueOnce({
        output: 'Existing hybrid evidence',
        metadata: {
          ok: true,
          diagnostics: { sdkNwm: { state: 'index-required', reason: 'view-missing' } },
        },
      });
    const memory = await fetchTaskWorldMemoryViaTool('/TEST-writing-memory', {
      cardIds: ['card:lin'],
      query: 'City',
      session: session(),
    });
    expect(memory.state).toMatchObject({
      fields: [{ state: { injury: 'Old but still effective' } }],
    });
    expect(memory.gaps).toEqual([
      'writing-memory-world-partial',
      'assertion-time-or-domain-unknown',
      'sdk-nwm-index-required:view-missing',
    ]);
  });

  it('selects this chapter references, scene functions and Promise tasks in the author plan domain', () => {
    const graph = sceneGraphSchema.parse({
      nodes: [
        {
          id: 'current',
          title: 'Gate',
          summary: 'A recorded turning point',
          episodeId: 'ep1',
          storyTime: 12,
          presentationOrder: { chapter: 0, pos: 0 },
          assetRefs: ['card:lin'],
          role: 'core-anchor',
          outcomeType: 'A costly entry',
          pacingRole: 'Turning point',
        },
        {
          id: 'shared',
          title: 'Cross-chapter scene',
          episodeId: 'ep0',
          storyTime: 10,
          presentationOrder: { chapter: 0, pos: 1 },
          presentationSpans: [{ episodeId: 'ep1', pos: 1 }],
          assetRefs: ['card:lin', 'location:city'],
        },
        {
          id: 'future',
          title: 'Future',
          episodeId: 'ep2',
          storyTime: 100,
          presentationOrder: { chapter: 1, pos: 0 },
          assetRefs: ['future-card'],
        },
      ],
    });
    const plan = selectWritingMemoryPlan(graph, 'ep1', { goal: 'Enter the city' });
    expect(plan.cardIds).toEqual(['card:lin', 'location:city']);
    expect(plan.scenes).toMatchObject([
      {
        id: 'current',
        title: 'Gate',
        summary: 'A recorded turning point',
        role: 'core-anchor',
        authoredOrdinal: 12,
        outcomeType: 'A costly entry',
        pacingRole: 'Turning point',
        timeQualification: 'author-plan-only',
        assetRefs: ['card:lin'],
      },
      {
        id: 'shared',
        title: 'Cross-chapter scene',
        authoredOrdinal: 10,
        timeQualification: 'author-plan-only',
      },
    ]);
    expect(plan.query).toBe('Enter the city\nA recorded turning point\nCross-chapter scene');
  });

  it('keeps missing scene text unknown and bounds the task query', () => {
    const graph = sceneGraphSchema.parse({
      nodes: [
        {
          id: 'unwritten',
          episodeId: 'ep1',
          storyTime: 12,
          presentationOrder: { chapter: 0, pos: 0 },
        },
      ],
    });
    const plan = selectWritingMemoryPlan(graph, 'ep1', {});
    expect(plan.cardIds).toEqual([]);
    expect(plan.query).toBe('');
    expect(plan.scenes[0].title).toBeUndefined();
    expect(plan.scenes[0].summary).toBeUndefined();
    expect(selectWritingMemoryPlan(graph, undefined, {}).scenes).toEqual([]);
    expect(selectWritingMemoryPlan(undefined, 'ep1', { goal: 'Enter the city' }).query).toBe(
      'Enter the city',
    );
    expect(selectWritingMemoryPlan(graph, 'ep1', { goal: 'g'.repeat(2_000) }).query).toBe(
      'g'.repeat(1_800),
    );
  });
});

it.each([actualTime, { kind: 'unknown' as const, reason: 'actual-time-not-recorded' }])(
  'Promise/Writer consumers preserve selected time and unverified progress gaps',
  (t) => {
    const context = session(t).readContext!;
    const promise = {
      status: 'textual' as const,
      captureId: 'TEST-capture',
      projection: { scope: { t }, actualTimeSelection: 'unverified' },
      gaps: ['actual-time-as-of-unverified'],
    };
    const artifacts = {
      read_context: { context },
      chapter_actual_inputs: { version: 1, contextSha256: context.contextSha256, promise },
      writing_memory: {
        actual: { scope: { t }, gaps: ['actual-time-as-of-unverified'] },
        acceptedPromise: promise,
      },
    };
    const review = chapterReviewContext(artifacts);
    const chapterTask = buildDraftWriterVars({ artifacts } as RunSnapshot).chapterTask;
    expect(review.actualInputs.scope?.t).toEqual(t);
    expect(review.actualInputs.promise).toEqual(promise);
    expect(chapterTask).toContain(
      formatCompactPromptKv({ writingMemory: artifacts.writing_memory }),
    );
    expect(chapterTask).toContain(
      formatCompactPromptKv({
        inputContext: {
          authorPlan: review.authorPlan,
          actualInputs: review.actualInputs,
          gaps: review.gaps,
        },
      }),
    );
    expect(chapterTask).toContain('promise-actual-time-unverified');
  },
);

describe('Wave 4 L1 selectWritingMemoryPlan 主体兜底与 prefetchedWorld 投影', () => {
  it('合并 scene.assetRefs ∪ episodeCast ∪ characterProgressions ∪ povSubjectId ∪ pinnedCardIds 并去重保序', () => {
    const graph = sceneGraphSchema.parse({
      nodes: [
        {
          id: 's1',
          episodeId: 'ep2',
          storyTime: 10,
          presentationOrder: { chapter: 1, pos: 0 },
          assetRefs: ['char_hero', 'loc_gate'],
        },
      ],
    });
    const plan = selectWritingMemoryPlan(
      graph,
      'ep2',
      {
        characterProgressions: [{ characterId: 'char_rival', from: '疑', to: '信' }],
      },
      {
        episodeCast: ['char_hero', 'char_mentor'],
        episodeCharacterProgressions: [{ characterId: 'char_ally' }],
        povCardId: 'char_hero',
        povSubjectId: 'subj_pov',
        pinnedCardIds: ['card_pin1', 'loc_gate'],
      },
    );
    expect(plan.cardIds).toEqual([
      'char_hero',
      'loc_gate',
      'char_mentor',
      'char_ally',
      'char_rival',
      'subj_pov',
      'card_pin1',
    ]);
  });

  it('prefetchedWorld 注入 write-chapter 预取快照摘要；t.kind=unknown 与空第 1 章零输出', async () => {
    const runWithWorld = {
      runId: 'run-prefetched',
      status: 'running',
      currentNodeId: null,
      projectPath: '',
      completedNodes: [],
      pendingNodes: [],
      artifacts: {
        chapter_brief_input: { episodeId: 'ep2', brief: { goal: '潜入' } },
        episode_outlines: [
          { id: 'ep1', index: 0, title: 'Ch1' },
          { id: 'ep2', index: 1, title: 'Ch2' },
        ],
        read_context: { context: session({ kind: 'ordinal-bound', ceiling: 5 }).readContext },
        world_state_snapshot: {
          at: 5,
          subjects: [{ subjectId: 'char_hero', state: { hp: 80, weapon: '断剑' }, issueCount: 0 }],
        },
        cognition_snapshot: {
          at: 5,
          characters: [
            {
              characterSubjectId: 'char_hero',
              facts: [{ path: '/secret', status: 'false_belief' }],
            },
          ],
        },
        presence_signal: [
          {
            characterSubjectId: 'crow',
            factPath: '/knows/k',
            evidenceSceneId: 'sc1',
            presenceSceneId: 'sc2',
            storyTime: 4,
          },
        ],
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    } as RunSnapshot;

    const pkt = await compileWritingMemory({
      run: runWithWorld,
      episodeId: 'ep2',
      brief: { goal: '潜入' },
    });
    expect(pkt.prefetchedWorld?.stateDigest).toContain('char_hero');
    expect(pkt.prefetchedWorld?.cognitionDigest).toContain('char_hero');
    expect(pkt.prefetchedWorld?.presenceDigest).toContain('crow');

    const unknownCtx = session({ kind: 'unknown', reason: 'not-recorded' }).readContext;
    const runUnknown = {
      ...runWithWorld,
      artifacts: { ...runWithWorld.artifacts, read_context: { context: unknownCtx } },
    } as RunSnapshot;
    const pktUnknown = await compileWritingMemory({
      run: runUnknown,
      episodeId: 'ep2',
      brief: { goal: '潜入' },
    });
    expect(pktUnknown.prefetchedWorld).toBeUndefined();
  });
});
