import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { executeGrantedTool, resolvePersistingEffects } from '../src/gateway/dispatch';
import { executeChainToolCall } from '../src/gateway/lanes';
import { canonicalJsonString } from '../src/gateway/canonical';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway/seam';
import {
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '../src/types';
import type { PiNativeOccurrenceContext } from '@closure/shared-contracts';

const params = { autoApply: true, actions: [] };
const mutation = {
  version: 1,
  targets: [
    {
      kind: 'creative-field',
      field: 'promise_registry',
      before: { fieldVersion: 1, valueSha256: 'a'.repeat(64), locked: false, present: true },
      after: { fieldVersion: 2, valueSha256: 'b'.repeat(64), locked: false, present: true },
    },
  ],
};
const applied = (): ToolResult => ({
  title: 'saved',
  output: 'saved',
  metadata: { nativeChapterSourceMutation: mutation },
  effectEvidence: {
    adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
    applied: true,
    verifiedBy: 'promise_ledger_update:autoApply',
  },
});
function occurrence(assertCurrent = vi.fn(async () => {})): PiNativeOccurrenceContext {
  return {
    operation: {
      projectPath: '/private/project',
      sessionId: 'original',
      originalRequestId: 'original#1',
    },
    occurrenceKey: 'host-exact-key',
    toolId: 'promise_ledger_update',
    paramsHash: createHash('sha256').update(canonicalJsonString(params)).digest('hex'),
    manifestRevision: 'host-frozen-manifest',
    conversationId: '7',
    requestId: 'original#1',
    assertCurrent,
  };
}
function tool(execute: ToolDefinition['execute']): ToolDefinition {
  return { id: 'promise_ledger_update', description: 'fixture', parameters: z.object({}), execute };
}
function context(nativeOccurrence = occurrence()): ToolContext {
  return {
    projectPath: '/private/project',
    sessionId: 'chain-child',
    abort: new AbortController().signal,
    nativeOccurrence,
  };
}
function install() {
  installGatewayServices({
    gatewayMode: 'enforce',
    durableMode: 'record',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    beginInvocation: async () => ({ status: 'started', invocationId: 'mr1' }),
    recordEffectIntent: async () => {},
    settleEffect: async () => {},
  });
}
afterEach(__clearGatewayServicesForTest);

describe('native chapter source gateway occurrence propagation', () => {
  it('binds real first-party mutation receipt to host exact root/key/params/manifest', async () => {
    install();
    const native = occurrence();
    const execute = vi.fn(async () => applied());
    const result = await executeGrantedTool({
      tool: tool(execute),
      toolId: 'promise_ledger_update',
      params,
      ctx: context(native),
      origin: 'workflow-node',
      occurrenceKey: 'mr1-key',
    });
    expect(native.assertCurrent).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledOnce();
    expect(result.metadata?.nativeLeafDisposition).toEqual({
      status: 'confirmed',
      evidence: {
        kind: 'native-chapter-source-mutation',
        version: 1,
        operation: native.operation,
        occurrenceKey: native.occurrenceKey,
        toolId: native.toolId,
        paramsHash: native.paramsHash,
        manifestRevision: native.manifestRevision,
        mutation,
      },
    });
    expect(resolvePersistingEffects('write_world_events', {})).toEqual(['write']);
    expect(resolvePersistingEffects('amend_world_state', {})).toEqual(['write']);
  });

  it.each(['boolean-only', 'missing-mutation', 'unknown-post-state', 'foreign-adapter'])(
    'keeps %s result unknown',
    async (variant) => {
      install();
      const reply = applied();
      if (variant === 'boolean-only') {
        reply.effectEvidence = undefined;
        reply.metadata = { applied: true, source: 'agent' };
      }
      if (variant === 'missing-mutation') reply.metadata = { applied: true };
      if (variant === 'unknown-post-state')
        reply.metadata!.nativeChapterSourceMutationUncertain = true;
      if (variant === 'foreign-adapter')
        reply.effectEvidence = { ...reply.effectEvidence!, adapter: 'foreign' };
      const result = await executeGrantedTool({
        tool: tool(async () => reply),
        toolId: 'promise_ledger_update',
        params,
        ctx: context(),
        origin: 'workflow-node',
        occurrenceKey: 'mr1-key',
      });
      expect(result.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });
    },
  );

  it('refuses changed payload and rechecks current source before the handler', async () => {
    install();
    const execute = vi.fn(async () => applied());
    const native = occurrence();
    await expect(
      executeGrantedTool({
        tool: tool(execute),
        toolId: 'promise_ledger_update',
        params: { autoApply: true, actions: [1] },
        ctx: context(native),
        origin: 'workflow-node',
        occurrenceKey: 'mr1-key',
      }),
    ).rejects.toThrow('native-tool-occurrence-payload-mismatch');
    expect(execute).not.toHaveBeenCalled();
    const stale = occurrence(
      vi.fn(async () => {
        throw new Error('external-source-drift');
      }),
    );
    await expect(
      executeGrantedTool({
        tool: tool(execute),
        toolId: 'promise_ledger_update',
        params,
        ctx: context(stale),
        origin: 'workflow-node',
        occurrenceKey: 'mr1-key',
      }),
    ).rejects.toThrow('external-source-drift');
    expect(execute).not.toHaveBeenCalled();
  });

  it('prepared native occurrences own SDK receipt protocol without MR1 double-booking; non-native occurrences run MR1 begin→intent→handler→settle', async () => {
    const nativeEvents: string[] = [];
    installGatewayServices({
      gatewayMode: 'enforce',
      durableMode: 'record',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
      beginInvocation: async () => {
        nativeEvents.push('begin');
        return { status: 'started', invocationId: 'mr1' };
      },
      recordEffectIntent: async () => {
        nativeEvents.push('intent');
      },
      settleEffect: async () => {
        nativeEvents.push('settle');
        throw new Error('settle-save-failed');
      },
    });
    const native = occurrence(
      vi.fn(async () => {
        nativeEvents.push('current');
      }),
    );
    const nativeResult = await executeGrantedTool({
      tool: tool(async () => {
        nativeEvents.push('handler');
        return applied();
      }),
      toolId: 'promise_ledger_update',
      params,
      ctx: context(native),
      origin: 'workflow-node',
      occurrenceKey: 'mr1-key',
    });
    expect(nativeEvents).toEqual(['current', 'current', 'handler']);
    expect(nativeResult.metadata?.nativeLeafDisposition).toMatchObject({ status: 'confirmed' });

    const mr1Events: string[] = [];
    __clearGatewayServicesForTest();
    installGatewayServices({
      gatewayMode: 'enforce',
      durableMode: 'record',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
      beginInvocation: async () => {
        mr1Events.push('begin');
        return { status: 'started', invocationId: 'mr1' };
      },
      recordEffectIntent: async () => {
        mr1Events.push('intent');
      },
      settleEffect: async () => {
        mr1Events.push('settle');
        throw new Error('settle-save-failed');
      },
    });
    await executeGrantedTool({
      tool: tool(async () => {
        mr1Events.push('handler');
        return applied();
      }),
      toolId: 'promise_ledger_update',
      params,
      ctx: { ...context(), nativeOccurrence: undefined },
      origin: 'workflow-node',
      occurrenceKey: 'mr1-key-non-native',
    });
    expect(mr1Events).toEqual(['begin', 'intent', 'handler', 'settle']);
  });

  it('wraps programmatic mutations once and leaves read tool routing intact', async () => {
    install();
    let nativeCalls = 0;
    const ctx: ToolContext = {
      ...context(),
      nativeOccurrence: undefined,
      nativeOperationTool: async (input, execute) => {
        nativeCalls++;
        expect(input).toEqual({ toolId: 'promise_ledger_update', params });
        return execute(occurrence());
      },
    };
    const execute = vi.fn(async () => applied());
    const reply = await executeChainToolCall({
      tool: tool(execute),
      toolId: 'promise_ledger_update',
      params,
      ctx,
    });
    expect(nativeCalls).toBe(1);
    expect(execute).toHaveBeenCalledOnce();
    expect(reply.metadata?.nativeLeafDisposition).toMatchObject({ status: 'confirmed' });
    const read = { ...tool(async () => ({ title: 'read', output: 'read' })), id: 'query_promise' };
    await executeChainToolCall({ tool: read, toolId: read.id, params: {}, ctx });
    expect(nativeCalls).toBe(1);
  });

  it('returns a known native read witness without minting a write effect', async () => {
    install();
    const readParams = { chapterId: 'prior' };
    const native = {
      ...occurrence(),
      toolId: 'chapter_read',
      paramsHash: createHash('sha256').update(canonicalJsonString(readParams)).digest('hex'),
    };
    const descriptor = {
      version: 1,
      chapterId: 'prior',
      relativePath: 'chapters/prior.md',
      sha256: 'c'.repeat(64),
    };
    const read = {
      ...tool(async () => ({
        title: 'read',
        output: 'actual bytes',
        metadata: { nativeChapterSourceRead: descriptor },
      })),
      id: 'chapter_read',
    };
    const result = await executeGrantedTool({
      tool: read,
      toolId: read.id,
      params: readParams,
      ctx: context(native),
      origin: 'model',
      occurrenceKey: 'read-key',
    });
    expect(resolvePersistingEffects('chapter_read', readParams)).toEqual([]);
    expect(result.metadata?.nativeLeafDisposition).toEqual({
      status: 'confirmed',
      evidence: {
        kind: 'native-chapter-source-read',
        version: 1,
        operation: native.operation,
        occurrenceKey: native.occurrenceKey,
        toolId: native.toolId,
        paramsHash: native.paramsHash,
        manifestRevision: native.manifestRevision,
        read: descriptor,
      },
    });
  });
});

it.each(['outline_update', 'scene_graph_update', 'genre_contract_update', 'rewrite_passage'])(
  'requires actual source mutation evidence for %s',
  async (toolId) => {
    install();
    const native = { ...occurrence(), toolId };
    const def = {
      ...tool(async () => ({ ...applied(), metadata: { applied: true } })),
      id: toolId,
    };
    const result = await executeGrantedTool({
      tool: def,
      toolId,
      params,
      ctx: context(native),
      origin: 'model',
      occurrenceKey: 'host-exact-key',
    });
    expect(result.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });
  },
);

describe('first-party idempotent no-op native disposition settlement', () => {
  it.each([
    ['dismiss_stale_fields', { fields: ['world_setting'] }, 'no_stale_fields'],
    ['dismiss_stale_fields', { fields: ['creative_brief'] }, 'all_fields_locked'],
    ['sync_chapter_state', { chapterId: 'ch-0001' }, 'no_source_mutation'],
    ['screenwriting_blueprint_commit', { commit: true }, 'no_change'],
  ] as const)(
    'signs failed-no-effect evidence for %s (%s) instead of overwriting to unknown',
    async (toolId, toolParams, noOpReason) => {
      install();
      const assertCurrent = vi.fn(async () => {});
      const native: PiNativeOccurrenceContext = {
        ...occurrence(assertCurrent),
        toolId,
        paramsHash: createHash('sha256').update(canonicalJsonString(toolParams)).digest('hex'),
      };
      const def: ToolDefinition = {
        id: toolId,
        description: 'first-party idempotent no-op fixture',
        parameters: z.object({}).passthrough(),
        execute: async () => ({
          title: toolId,
          output: `idempotent no-op: ${noOpReason}`,
          metadata: {
            ok: true,
            applied: false,
            reason: noOpReason,
            nativeLeafDisposition: { status: 'failed-no-effect' },
          },
          effectEvidence: {
            adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
            applied: false,
            noEffect: true,
            verifiedBy: toolId,
            reason: noOpReason,
          },
        }),
      };

      const result = await executeGrantedTool({
        tool: def,
        toolId,
        params: toolParams,
        ctx: context(native),
        origin: 'model',
        occurrenceKey: native.occurrenceKey,
      });

      expect(assertCurrent).toHaveBeenCalledTimes(3);
      expect(result.metadata?.nativeLeafDisposition).toEqual({
        status: 'failed-no-effect',
        evidence: {
          kind: 'native-tool-no-effect',
          operation: native.operation,
          occurrenceKey: native.occurrenceKey,
          toolId,
          paramsHash: native.paramsHash,
          manifestRevision: native.manifestRevision,
        },
      });
    },
  );

  it('keeps dismiss_stale_fields strictly unknown when adapter is unregistered, evidence is forged, effect started, or metadata is contradictory', async () => {
    const dismissParams = { fields: ['world_setting'] };
    const makeDismissNative = (
      assertCurrent = vi.fn(async () => {}),
    ): PiNativeOccurrenceContext => ({
      ...occurrence(assertCurrent),
      toolId: 'dismiss_stale_fields',
      paramsHash: createHash('sha256').update(canonicalJsonString(dismissParams)).digest('hex'),
    });
    const baseNoOp = (): ToolResult => ({
      title: 'dismiss_stale_fields',
      output: 'no stale fields',
      metadata: {
        ok: true,
        applied: false,
        reason: 'no_stale_fields',
        nativeLeafDisposition: { status: 'failed-no-effect' },
      },
      effectEvidence: {
        adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
        applied: false,
        noEffect: true,
        verifiedBy: 'dismiss_stale_fields',
        reason: 'no_stale_fields',
      },
    });

    // 1. Unregistered applicationEvidenceAdapters -> strictly unknown
    installGatewayServices({
      gatewayMode: 'enforce',
      durableMode: 'record',
      applicationEvidenceAdapters: [],
      beginInvocation: async () => ({ status: 'started', invocationId: 'mr1' }),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
    const unregisteredRes = await executeGrantedTool({
      tool: {
        id: 'dismiss_stale_fields',
        description: 'fixture',
        parameters: z.object({}).passthrough(),
        execute: async () => baseNoOp(),
      },
      toolId: 'dismiss_stale_fields',
      params: dismissParams,
      ctx: context(makeDismissNative()),
      origin: 'model',
      occurrenceKey: 'host-exact-key',
    });
    expect(unregisteredRes.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });

    // 2. Host adapter registered, but each adversarial variant MUST remain unknown
    __clearGatewayServicesForTest();
    install();
    const cases: Array<{
      name: string;
      native?: PiNativeOccurrenceContext;
      reply: ToolResult;
    }> = [
      {
        name: 'forged-foreign-adapter',
        reply: {
          ...baseNoOp(),
          effectEvidence: {
            adapter: 'untrusted-adapter@v1',
            applied: false,
            noEffect: true,
            verifiedBy: 'dismiss_stale_fields',
            reason: 'no_stale_fields',
          },
        },
      },
      {
        name: 'forged-ok-true-without-evidence-or-disposition',
        reply: {
          title: 'dismiss_stale_fields',
          output: 'claimed ok without evidence',
          metadata: { ok: true, applied: false, reason: 'no_stale_fields' },
        },
      },
      {
        name: 'markEffectStarted-triggers-post-check-rejection',
        native: makeDismissNative(
          vi
            .fn(async () => {})
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('native-operation-tool-effect-unproved')),
        ),
        reply: baseNoOp(),
      },
      {
        name: 'uncertain-flag-set',
        reply: {
          ...baseNoOp(),
          metadata: { ...baseNoOp().metadata, nativeChapterSourceMutationUncertain: true },
        },
      },
      {
        name: 'possible-partial-effect',
        reply: {
          ...baseNoOp(),
          metadata: { ...baseNoOp().metadata, possiblePartialEffect: true },
        },
      },
      {
        name: 'contradictory-applied-true',
        reply: {
          ...baseNoOp(),
          metadata: { ...baseNoOp().metadata, applied: true },
        },
      },
      {
        name: 'contradictory-changed-true',
        reply: {
          ...baseNoOp(),
          metadata: { ...baseNoOp().metadata, changed: true },
        },
      },
      {
        name: 'mismatched-no-effect-evidence',
        reply: {
          ...baseNoOp(),
          metadata: {
            ...baseNoOp().metadata,
            nativeLeafDisposition: {
              status: 'failed-no-effect',
              evidence: { kind: 'native-tool-no-effect', toolId: 'forged_other_tool' },
            },
          },
        },
      },
      {
        name: 'effectApplied-without-mutation',
        reply: {
          title: 'dismiss_stale_fields',
          output: 'claimed applied',
          metadata: { ok: true, applied: true },
          effectEvidence: {
            adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
            applied: true,
            verifiedBy: 'dismiss_stale_fields',
          },
        },
      },
    ];

    for (const tc of cases) {
      const native = tc.native ?? makeDismissNative();
      const res = await executeGrantedTool({
        tool: {
          id: 'dismiss_stale_fields',
          description: tc.name,
          parameters: z.object({}).passthrough(),
          execute: async () => tc.reply,
        },
        toolId: 'dismiss_stale_fields',
        params: dismissParams,
        ctx: context(native),
        origin: 'model',
        occurrenceKey: native.occurrenceKey,
      });
      expect(res.metadata?.nativeLeafDisposition, tc.name).toEqual({ status: 'unknown' });
    }

    // 3. Zero-effect fallback never overwrites explicit unknown / profileEffect=unknown
    const zeroParams = { autoApply: false, actions: [] };
    for (const meta of [
      { ok: false, nativeLeafDisposition: { status: 'unknown' } },
      { ok: false, profileEffect: 'unknown' },
    ] as const) {
      const zeroNative: PiNativeOccurrenceContext = {
        ...occurrence(),
        toolId: 'outline_update',
        paramsHash: createHash('sha256').update(canonicalJsonString(zeroParams)).digest('hex'),
      };
      const zeroRes = await executeGrantedTool({
        tool: {
          id: 'outline_update',
          description: 'zero-effect unknown',
          parameters: z.object({}).passthrough(),
          execute: async () => ({ title: 'outline_update', output: 'uncertain', metadata: meta }),
        },
        toolId: 'outline_update',
        params: zeroParams,
        ctx: context(zeroNative),
        origin: 'model',
        occurrenceKey: zeroNative.occurrenceKey,
      });
      expect(zeroRes.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });
    }
  });
});
