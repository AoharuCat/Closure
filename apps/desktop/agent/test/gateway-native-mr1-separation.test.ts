import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { PiNativeOccurrenceContext } from '@closure/shared-contracts';
import { canonicalJsonString } from '../src/gateway/canonical';
import { executeGrantedTool } from '../src/gateway/dispatch';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway/seam';
import type { GatewayShellServices } from '../src/gateway/seam';
import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '../src/types';
import type { ToolContext, ToolDefinition, ToolResult } from '../src/types';

// Dispatch unit seams only. These occurrence/receipt operands are not native
// provenance or author approval and do not establish real Main/SDK acceptance.
const params = { actions: [] };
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

function occurrence(
  toolId = 'promise_ledger_update',
  input: unknown = params,
  assertCurrent = vi.fn(async () => {}),
): PiNativeOccurrenceContext {
  return {
    operation: {
      projectPath: '/unit-no-io-project',
      sessionId: 'unit-session',
      originalRequestId: 'unit-original',
    },
    occurrenceKey: 'unit-sdk-occurrence',
    toolId,
    paramsHash: createHash('sha256').update(canonicalJsonString(input)).digest('hex'),
    manifestRevision: 'unit-sdk-manifest',
    conversationId: 'unit-conversation',
    requestId: 'unit-original',
    assertCurrent,
  };
}
function applied(): ToolResult {
  return {
    title: 'unit-saved',
    output: 'unit-saved',
    metadata: { nativeChapterSourceMutation: mutation },
    effectEvidence: {
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'unit-handler',
    },
  };
}
function dispatch(
  native: PiNativeOccurrenceContext | undefined,
  execute: ToolDefinition['execute'],
  toolId = native?.toolId ?? 'read_file',
  input: unknown = params,
) {
  const ctx: ToolContext = {
    projectPath: '/unit-no-io-project',
    sessionId: 'unit-session',
    abort: new AbortController().signal,
    ...(native ? { nativeOccurrence: native } : {}),
  };
  return executeGrantedTool({
    tool: { id: toolId, description: 'unit seam', parameters: z.object({}).passthrough(), execute },
    toolId,
    params: input,
    ctx,
    origin: 'workflow-node',
    occurrenceKey: native?.occurrenceKey ?? 'unit-mr1-occurrence',
    begunInvocationId: native?.occurrenceKey ?? 'unit-mr1-begun',
  });
}
function install(trace: string[], mode: 'record' | 'recover' = 'record', omitIntent = false) {
  const beginInvocation = vi.fn(async () => {
    trace.push('mr1-begin');
    throw new Error('unexpected-mr1-begin');
  });
  const recordEffectIntent = vi.fn(async () => {
    trace.push('mr1-intent');
    throw new Error('unexpected-mr1-intent');
  });
  const settleEffect = vi.fn(async () => {
    trace.push('mr1-settle');
  });
  const readInvocation = vi.fn(() => {
    trace.push('mr1-read');
    return null;
  });
  const services: GatewayShellServices = {
    gatewayMode: 'enforce',
    durableMode: mode,
    beginInvocation,
    ...(omitIntent ? {} : { recordEffectIntent }),
    settleEffect,
    readInvocation,
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  };
  installGatewayServices(services);
  return { beginInvocation, recordEffectIntent, settleEffect, readInvocation };
}
function expectNoMr1(hooks: ReturnType<typeof install>) {
  expect(hooks.beginInvocation).not.toHaveBeenCalled();
  expect(hooks.recordEffectIntent).not.toHaveBeenCalled();
  expect(hooks.settleEffect).not.toHaveBeenCalled();
  expect(hooks.readInvocation).not.toHaveBeenCalled();
}
afterEach(__clearGatewayServicesForTest);

describe('prepared Native occurrence separation from MR-1', () => {
  it.each(['record', 'recover'] as const)(
    'retains Native mutation evidence and both current guards under global %s without MR-1 calls',
    async (mode) => {
      const trace: string[] = [];
      const hooks = install(trace, mode);
      const current = vi.fn(async () => {
        trace.push('native-current');
      });
      const native = occurrence('promise_ledger_update', params, current);
      const result = await dispatch(native, async () => {
        trace.push('handler');
        return applied();
      });
      expect(trace).toEqual(['native-current', 'native-current', 'handler']);
      expectNoMr1(hooks);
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
    },
  );

  it('does not impose the generic missing-record-seam guard on a prepared Native write', async () => {
    const trace: string[] = [];
    const hooks = install(trace, 'record', true);
    const result = await dispatch(occurrence(), async () => applied());
    expect(result.metadata?.nativeLeafDisposition).toMatchObject({ status: 'confirmed' });
    expectNoMr1(hooks);
  });

  it('keeps a Native read witness on the SDK protocol without no-effect MR-1 settlement', async () => {
    const trace: string[] = [];
    const hooks = install(trace);
    const readParams = { chapterId: 'unit-chapter' };
    const native = occurrence('chapter_read', readParams);
    const read = {
      version: 1,
      chapterId: 'unit-chapter',
      relativePath: 'chapters/unit.md',
      sha256: 'c'.repeat(64),
    };
    const result = await dispatch(
      native,
      async () => ({
        title: 'unit-read',
        output: 'unit-bytes',
        metadata: { nativeChapterSourceRead: read },
      }),
      'chapter_read',
      readParams,
    );
    expectNoMr1(hooks);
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
        read,
      },
    });
  });

  it.each([
    'missing-evidence',
    'missing-mutation',
    'uncertain-mutation',
    'handler-refusal',
  ] as const)('retains Native UNKNOWN for %s without generic settlement', async (failure) => {
    const hooks = install([]);
    const reply = applied();
    if (failure === 'missing-evidence') delete reply.effectEvidence;
    if (failure === 'missing-mutation') reply.metadata = {};
    if (failure === 'uncertain-mutation')
      reply.metadata!.nativeChapterSourceMutationUncertain = true;
    if (failure === 'handler-refusal') reply.metadata!.ok = false;
    const result = await dispatch(occurrence(), async () => reply);
    expect(result.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });
    expectNoMr1(hooks);
  });

  it('preserves payload binding and final Native current-source refusal before the handler', async () => {
    const hooks = install([]);
    const execute = vi.fn(async () => applied());
    await expect(
      dispatch(occurrence(), execute, 'promise_ledger_update', { actions: [1] }),
    ).rejects.toThrow('native-tool-occurrence-payload-mismatch');
    const current = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error('unit-native-initial-refusal'));
    await expect(
      dispatch(occurrence('promise_ledger_update', params, current), execute),
    ).rejects.toThrow('unit-native-initial-refusal');
    const finalCurrent = vi
      .fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('unit-native-final-refusal'));
    await expect(
      dispatch(occurrence('promise_ledger_update', params, finalCurrent), execute),
    ).rejects.toThrow('unit-native-final-refusal');
    expect(execute).not.toHaveBeenCalled();
    expectNoMr1(hooks);
  });

  it('preserves Native handler exceptions without sending the SDK ID to generic failure settlement', async () => {
    const hooks = install([]);
    const error = new Error('unit-native-handler-refused');
    await expect(
      dispatch(occurrence(), async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expectNoMr1(hooks);
  });

  it('retains existing nonnative zero-effect settlement through the generic service', async () => {
    const trace: string[] = [];
    const hooks = install(trace);
    await dispatch(undefined, async () => {
      trace.push('handler');
      return { title: 'read', output: 'unit-read' };
    });
    expect(trace).toEqual(['mr1-settle', 'handler']);
    expect(hooks.settleEffect).toHaveBeenCalledWith(
      expect.objectContaining({
        invocationId: 'unit-mr1-begun',
        ok: true,
        detail: 'no-persisting-effects',
      }),
    );
    expect(hooks.beginInvocation).not.toHaveBeenCalled();
    expect(hooks.recordEffectIntent).not.toHaveBeenCalled();
  });

  it('retains the existing missing-record-seam refusal for unrelated nonnative writes', async () => {
    const hooks = install([], 'record', true);
    const execute = vi.fn(async () => applied());
    await expect(dispatch(undefined, execute, 'write_file')).rejects.toThrow(
      'gateway-record-seam-missing',
    );
    expect(execute).not.toHaveBeenCalled();
    expectNoMr1(hooks);
  });
});
