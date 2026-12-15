import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  inspectPlotInputSchema,
  nativeReadContextSchema,
  type NativeReadContext,
  type PiNativeOccurrenceContext,
} from '@closure/shared-contracts';
import { createSession, deleteSession } from '../src/agent/session';
import { executeChainToolCall, resolveAuthoritativeReadContext } from '../src/gateway/lanes';
import {
  attachNativeReadFailureDisposition,
  brandLiveNativeToolContext,
  buildEffectiveFacadeContext,
  sanitizePlotSceneGraphExtra,
} from '../src/gateway/liveFacadeBrand';
import {
  runWithNativeChapterOperation,
  type NativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { isUnqualifiedArchiveSourceCall } from '../src/nodes/research-archive-dependencies';
import { applyFacadeRangeAndReadCache } from '../src/tool/readCacheAndRange';
import type { ToolContext, ToolDefinition } from '../src/types';

function makeReadContext(overrides?: { allowAdult?: boolean }): NativeReadContext {
  const orderedEpisodeIds = ['ep-1', 'ep-2', 'ep-3'];
  const base = nativeReadContextSchema.parse({
    version: 1,
    workId: 'work-sec',
    projectPath: 'C:/tmp/sec-proj',
    sessionId: 'sess-op',
    originalRequestId: 'req-sec',
    target: { episodeId: 'ep-3', chapterId: 'ch-3', targetOrdinal: 2 },
    presentationOrder: {
      orderedEpisodeIds,
      witnessSha256: createHash('sha256').update(JSON.stringify(orderedEpisodeIds)).digest('hex'),
    },
    h: { kind: 'chapter-bounded', targetOrdinal: 2, includeTargetPreEdit: false },
    t: { kind: 'ordinal-bound', ceiling: 50 },
    pov: { kind: 'author' },
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    contextSha256: createHash('sha256').update('sec-ctx').digest('hex'),
  });
  return overrides?.allowAdult !== undefined ? { ...base, allowAdult: overrides.allowAdult } : base;
}

function makeFakeOp(scope: {
  sessionId: string;
  readContext: NativeReadContext;
  nativeTurnReference: NonNullable<ToolContext['nativeTurnReference']>;
}): NativeChapterOperation {
  return {
    projectPath: 'C:/tmp/sec-proj',
    readToolContext: () => ({
      sessionId: scope.sessionId,
      projectPath: 'C:/tmp/sec-proj',
      abort: new AbortController().signal,
      readContext: scope.readContext,
      nativeTurnReference: scope.nativeTurnReference,
    }),
    runTool: async () => {
      throw new Error('read-only tool must not invoke runTool');
    },
  } as unknown as NativeChapterOperation;
}

describe('liveFacadeBrand & #107 security regression guards', () => {
  it('rejects unbranded spoofed live-tool toolOccurrence and preserves authoritative opScope', async () => {
    const opRead = makeReadContext({ allowAdult: false });
    const opTurnRef = { sessionId: 'sess-op', originalRequestId: 'req-op' };
    const op = makeFakeOp({
      sessionId: 'sess-op',
      readContext: opRead,
      nativeTurnReference: opTurnRef,
    });

    const spoofedCtx: ToolContext = {
      sessionId: 'sess-spoof',
      projectPath: 'C:/tmp/sec-proj',
      abort: new AbortController().signal,
      readContext: makeReadContext({ allowAdult: true }),
      nativeTurnReference: {
        sessionId: 'sess-spoof',
        originalRequestId: 'req-spoof',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'msg-1',
          callId: 'call-1',
          callIndex: 0,
          toolName: 'recall_story',
        },
      },
    };

    let observed: ToolContext | undefined;
    const spyTool: ToolDefinition = {
      id: 'query_story',
      description: 'spy',
      parameters: z.object({}).passthrough(),
      execute: async (_p, c) => {
        observed = c;
        return { title: 'query_story', output: 'ok' };
      },
    };

    const effective = buildEffectiveFacadeContext(
      spoofedCtx,
      op.readToolContext(),
      resolveAuthoritativeReadContext,
    );
    await runWithNativeChapterOperation(op, () =>
      executeChainToolCall({ tool: spyTool, toolId: 'query_story', params: {}, ctx: effective }),
    );

    expect(observed?.sessionId).toBe('sess-op');
    expect(observed?.nativeTurnReference).toBe(opTurnRef);
    expect((observed?.readContext as { allowAdult?: boolean })?.allowAdult).toBe(false);
  });

  it('preserves host-branded live facade child identity while still clamping readContext', async () => {
    const opRead = makeReadContext({ allowAdult: false });
    const opTurnRef = { sessionId: 'sess-op', originalRequestId: 'req-op' };
    const op = makeFakeOp({
      sessionId: 'sess-op',
      readContext: opRead,
      nativeTurnReference: opTurnRef,
    });
    const childTurnRef = {
      sessionId: 'sess-child',
      originalRequestId: 'req-child',
      toolOccurrence: {
        kind: 'live-tool' as const,
        sourceMessageId: 'msg-2',
        callId: 'call-2',
        callIndex: 0,
        toolName: 'recall_story',
      },
    };
    const brandedCtx = brandLiveNativeToolContext(
      {
        sessionId: 'sess-child',
        projectPath: 'C:/tmp/sec-proj',
        abort: new AbortController().signal,
        readContext: makeReadContext({ allowAdult: true }),
        nativeTurnReference: childTurnRef,
      },
      { toolName: 'recall_story', sessionId: 'sess-child' },
    );

    let observed: ToolContext | undefined;
    const spyTool: ToolDefinition = {
      id: 'query_story',
      description: 'spy',
      parameters: z.object({}).passthrough(),
      execute: async (_p, c) => {
        observed = c;
        return { title: 'query_story', output: 'ok' };
      },
    };

    const effective = buildEffectiveFacadeContext(
      brandedCtx,
      op.readToolContext(),
      resolveAuthoritativeReadContext,
    );
    await runWithNativeChapterOperation(op, () =>
      executeChainToolCall({ tool: spyTool, toolId: 'query_story', params: {}, ctx: effective }),
    );

    expect(observed?.sessionId).toBe('sess-child');
    expect(observed?.nativeTurnReference).toBe(childTurnRef);
    expect((observed?.readContext as { allowAdult?: boolean })?.allowAdult).toBe(false);
  });

  it('blocks empty sessionId and dual_track_hybrid adult trackScope widening even when host-branded', () => {
    const opRead = makeReadContext({ allowAdult: false });
    const opTurnRef = { sessionId: 'sess-public-op', originalRequestId: 'req-op' };
    const op = makeFakeOp({
      sessionId: 'sess-public-op',
      readContext: opRead,
      nativeTurnReference: opTurnRef,
    });

    const adultChild = createSession({
      agentName: 'writer',
      projectPath: 'C:/tmp/sec-proj',
      permissionMode: 'discussion',
      trackScope: 'adult',
    });
    try {
      const adultBranded = brandLiveNativeToolContext(
        {
          sessionId: adultChild.id,
          projectPath: 'C:/tmp/sec-proj',
          abort: new AbortController().signal,
          nativeTurnReference: {
            sessionId: adultChild.id,
            originalRequestId: 'req-adult',
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'msg-3',
              callId: 'call-3',
              callIndex: 0,
              toolName: 'recall_story',
            },
          },
        },
        { toolName: 'recall_story', sessionId: adultChild.id },
      );
      const effAdult = buildEffectiveFacadeContext(
        adultBranded,
        op.readToolContext(),
        resolveAuthoritativeReadContext,
      );
      expect(effAdult.sessionId).toBe('sess-public-op');
      expect(effAdult.nativeTurnReference).toBe(opTurnRef);

      const emptySessionBranded = brandLiveNativeToolContext(
        {
          sessionId: '   ',
          projectPath: 'C:/tmp/sec-proj',
          abort: new AbortController().signal,
          nativeTurnReference: {
            sessionId: '',
            originalRequestId: 'req-empty',
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'msg-4',
              callId: 'call-4',
              callIndex: 0,
              toolName: 'recall_story',
            },
          },
        },
        { toolName: 'recall_story', sessionId: '' },
      );
      const effEmpty = buildEffectiveFacadeContext(
        emptySessionBranded,
        op.readToolContext(),
        resolveAuthoritativeReadContext,
      );
      expect(effEmpty.sessionId).toBe('sess-public-op');

      const mismatchedSessionBranded = brandLiveNativeToolContext(
        {
          sessionId: 'sess-mutated',
          projectPath: 'C:/tmp/sec-proj',
          abort: new AbortController().signal,
          nativeTurnReference: {
            sessionId: 'sess-mutated',
            originalRequestId: 'req-mutated',
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'msg-5',
              callId: 'call-5',
              callIndex: 0,
              toolName: 'recall_story',
            },
          },
        },
        { toolName: 'recall_story', sessionId: 'sess-original' },
      );
      const effMismatched = buildEffectiveFacadeContext(
        mismatchedSessionBranded,
        op.readToolContext(),
        resolveAuthoritativeReadContext,
      );
      expect(effMismatched.sessionId).toBe('sess-public-op');
      expect(effMismatched.nativeTurnReference).toBe(opTurnRef);
    } finally {
      deleteSession(adultChild.id);
    }
  });

  it('bypasses read-cache dedup when nativeOccurrence is active and settles read_chapters failures as failed-no-effect', () => {
    const body = '正文内容'.repeat(200);
    const nativeOccurrence = {
      occurrenceKey: 'occ-1',
      toolId: 'read_chapters',
      paramsHash: 'h',
      operation: { sessionId: 's', originalRequestId: 'r' },
      assertCurrent: async () => {},
    } as unknown as PiNativeOccurrenceContext;

    const first = applyFacadeRangeAndReadCache({
      facadeId: 'read_chapters',
      mode: 'full_text',
      resourceKey: 'ch-1',
      label: 'ch-1',
      result: { title: 'ch-1', output: body, metadata: { ok: true } },
      ctx: { sessionId: 'sess-dedup-test', readContext: undefined, nativeOccurrence },
    });
    const second = applyFacadeRangeAndReadCache({
      facadeId: 'read_chapters',
      mode: 'full_text',
      resourceKey: 'ch-1',
      label: 'ch-1',
      result: { title: 'ch-1', output: body, metadata: { ok: true } },
      ctx: { sessionId: 'sess-dedup-test', readContext: undefined, nativeOccurrence },
    });
    expect(first.output).toBe(body);
    expect(second.output).toBe(body);
    expect(second.metadata?.deduplicatedRead).toBe(false);

    const failed = attachNativeReadFailureDisposition(
      { title: 'read_chapters', output: 'missing chapter', metadata: { ok: false } },
      {
        sessionId: 'sess-dedup-test',
        projectPath: 'C:/tmp/sec-proj',
        abort: new AbortController().signal,
        nativeOccurrence,
      },
    );
    expect(failed.metadata?.nativeLeafDisposition).toEqual({ status: 'failed-no-effect' });
  });

  it('enforces typed top-level planPreview, primitive-only params, prototype stripping, and archive source guard', () => {
    const valid = inspectPlotInputSchema.safeParse({
      mode: 'scene_graph',
      planPreview: { expectedSource: { rev: 1 }, operation: { kind: 'replace' } },
    });
    expect(valid.success).toBe(true);

    const nestedObjInParams = inspectPlotInputSchema.safeParse({
      mode: 'scene_graph',
      params: { planPreview: { expectedSource: {}, operation: {} } },
    });
    expect(nestedObjInParams.success).toBe(false);

    const polluted = JSON.parse(
      '{"authorPlans":true,"planPreview":{"expectedSource":{},"operation":{}},"__proto__":{"p":1},"constructor":{},"safe":"ok"}',
    ) as Record<string, unknown>;
    const sanitized = sanitizePlotSceneGraphExtra(polluted, {
      useAuthorPlans: false,
      planPreview: { expectedSource: { rev: 2 }, operation: { kind: 'replace' } },
    });
    expect(sanitized.authorPlans).toBeUndefined();
    expect(Object.hasOwn(sanitized, '__proto__')).toBe(false);
    expect(Object.hasOwn(sanitized, 'constructor')).toBe(false);
    expect(sanitized.safe).toBe('ok');
    expect(sanitized.planPreview).toEqual({
      expectedSource: { rev: 2 },
      operation: { kind: 'replace' },
    });

    expect(
      isUnqualifiedArchiveSourceCall(
        'inspect_plot',
        { mode: 'scene_graph', planPreview: { expectedSource: {}, operation: {} } },
        { h: { kind: 'chapter-bounded' } },
      ),
    ).toBe(true);
    expect(
      isUnqualifiedArchiveSourceCall(
        'inspect_plot',
        { mode: 'scene_graph', params: { authorPlans: true } },
        { h: { kind: 'chapter-bounded' } },
      ),
    ).toBe(true);
  });
});
