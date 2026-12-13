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

describe('CR-wave-b-6：record_arc_audit 不可覆盖 durable.settleEffect 失败产生的 unknown 处置', () => {
  it('prepared native occurrence（durable=null）下合法发布仍返回 confirmed；durable.settleEffect 失败时严禁覆盖为 confirmed', async () => {
    const arcParams = { arcRef: 'arc-1' };
    const arcOccurrence: PiNativeOccurrenceContext = {
      operation: {
        projectPath: '/private/project',
        sessionId: 'original',
        originalRequestId: 'original#arc',
      },
      occurrenceKey: 'host-arc-key',
      toolId: 'record_arc_audit',
      paramsHash: createHash('sha256').update(canonicalJsonString(arcParams)).digest('hex'),
      manifestRevision: 'host-frozen-manifest',
      conversationId: '7',
      requestId: 'original#arc',
      assertCurrent: vi.fn(async () => {}),
    };
    const publication = {
      kind: 'native-arc-audit',
      witnessSha256: 'd'.repeat(64),
      arcRef: 'arc-1',
      auditKind: 'arc-close',
    };
    const expectedEvidence = {
      kind: 'native-arc-audit-publication',
      version: 1,
      operation: arcOccurrence.operation,
      occurrenceKey: arcOccurrence.occurrenceKey,
      toolId: arcOccurrence.toolId,
      paramsHash: arcOccurrence.paramsHash,
      manifestRevision: arcOccurrence.manifestRevision,
      publication,
    };
    const arcTool: ToolDefinition = {
      id: 'record_arc_audit',
      description: 'fixture record_arc_audit',
      parameters: z.object({}).passthrough(),
      execute: async () => ({
        title: 'record_arc_audit',
        output: 'ok',
        metadata: {
          ok: true,
          recorded: true,
          qualified: true,
          nativeArcPublication: publication,
          nativeLeafDisposition: { status: 'confirmed', evidence: expectedEvidence },
        },
      }),
    };

    // 1. 正常 prepared native occurrence：durable === null，effectSettled === true -> confirmed
    install();
    const confirmed = await executeGrantedTool({
      tool: arcTool,
      toolId: 'record_arc_audit',
      params: arcParams,
      ctx: context(arcOccurrence),
      origin: 'workflow-node',
      occurrenceKey: 'host-arc-key',
    });
    expect(confirmed.metadata?.nativeLeafDisposition).toEqual({
      status: 'confirmed',
      evidence: expectedEvidence,
    });

    // 2. durable.settleEffect 抛错（settled === false）：即使 result.metadata 带 confirmed 证据，也必须保持 unknown
    __clearGatewayServicesForTest();
    const ctxLateNative: ToolContext = {
      projectPath: '/private/project',
      sessionId: 'chain-child',
      abort: new AbortController().signal,
    };
    installGatewayServices({
      gatewayMode: 'enforce',
      durableMode: 'record',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
      beginInvocation: async () => ({ status: 'started', invocationId: 'inv-arc-fail' }),
      recordEffectIntent: async () => {
        ctxLateNative.nativeOccurrence = arcOccurrence;
      },
      settleEffect: async () => {
        throw new Error('durable-settle-failed');
      },
    });
    const unsettled = await executeGrantedTool({
      tool: arcTool,
      toolId: 'record_arc_audit',
      params: arcParams,
      ctx: ctxLateNative,
      origin: 'workflow-node',
      occurrenceKey: 'mr1-arc-unsettled',
    });
    expect(unsettled.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });
  });
});
