import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS } from '@closure/shared-contracts';
import { classifyTool, assertToolAllowed } from '../src/runtime/toolPolicy';
import { executeGrantedTool, resolvePersistingEffects } from '../src/gateway/dispatch';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway/seam';
import type {
  GatewayEffectRecord,
  GatewayEffectSettlement,
  GatewayInvocationBeginRequest,
  GatewayInvocationBeginResult,
  GatewayInvocationView,
  GatewayShellServices,
} from '../src/gateway/seam';
import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '../src/types';
import type { ToolContext, ToolDefinition, ToolResult } from '../src/types';

// Protocol unit tests only: this host double proves no native provenance or author permission.
function host(
  options: {
    durableMode?: 'record' | 'recover';
    intentFails?: boolean;
    settlement?: 'throw' | 'retain-open' | 'unknown';
    readFails?: boolean;
    adapters?: readonly string[];
  } = {},
) {
  const trace: string[] = [];
  const begins: GatewayInvocationBeginRequest[] = [];
  const intents: GatewayEffectRecord[] = [];
  const settlements: GatewayEffectSettlement[] = [];
  let row: GatewayInvocationView | undefined;
  installGatewayServices({
    gatewayMode: 'legacy',
    durableMode: options.durableMode ?? 'record',
    applicationEvidenceAdapters: options.adapters ?? [SHELL_EFFECT_EVIDENCE_ADAPTER],
    beginInvocation: async (request): Promise<GatewayInvocationBeginResult> => {
      trace.push('begin');
      begins.push(request);
      if (row)
        return row.state === 'open'
          ? { status: 'in-flight', invocationId: row.invocationId }
          : { status: 'reused', invocationId: row.invocationId, ok: row.state === 'confirmed' };
      row = {
        invocationId: 'unit-invocation',
        occurrenceKey: request.occurrenceKey,
        toolId: request.toolId,
        origin: request.origin,
        sessionId: request.sessionId,
        state: 'open',
        argsHash: 'unit-host-projection',
      };
      return { status: 'started', invocationId: row.invocationId };
    },
    recordEffectIntent: async (record) => {
      trace.push('intent');
      intents.push(record);
      if (options.intentFails) throw new Error('unit-intent-unavailable');
    },
    settleEffect: async (settlement) => {
      trace.push('settle');
      settlements.push(settlement);
      if (options.settlement === 'throw') throw new Error('unit-settlement-unavailable');
      if (row && options.settlement !== 'retain-open') {
        row.state = settlement.ok && options.settlement !== 'unknown' ? 'confirmed' : 'unknown';
      }
    },
    readInvocation: () => {
      trace.push('read');
      if (options.readFails) throw new Error('unit-projection-unavailable');
      return row ?? null;
    },
  });
  return { trace, begins, intents, settlements };
}

const ctx: ToolContext = {
  sessionId: 'unit-session',
  projectPath: '/unit-no-io-project',
  abort: new AbortController().signal,
};
const params = {
  episodeId: 'unit-episode',
  artifactKey: 'review.latest',
  payload: { verdict: 'pass' },
};
function applied(): ToolResult {
  return {
    title: 'feedback_ledger_write',
    output: 'unit-applied',
    metadata: { ok: true },
    effectEvidence: {
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'feedback_ledger_write',
    },
  };
}
function dispatch(execute: ToolDefinition['execute']) {
  return executeGrantedTool({
    tool: {
      id: 'feedback_ledger_write',
      description: 'unit tool',
      parameters: z.object({}).passthrough(),
      execute,
    },
    toolId: 'feedback_ledger_write',
    params,
    ctx,
    origin: 'workflow-node',
    occurrenceKey: 'unit-feedback-occurrence',
    grant: { workflowId: 'chapter-chain', stage: 'feedback-ledger' },
  });
}

afterEach(__clearGatewayServicesForTest);

describe('feedback ledger effect declaration and gateway settlement', () => {
  it('classifies feedback as a write with a persisting effect, outside native source mutation tools', () => {
    expect(classifyTool('feedback_ledger_write')).toBe('write');
    expect(classifyTool('feedback_ledger_read')).toBe('read');
    expect(resolvePersistingEffects('feedback_ledger_write', params)).toEqual(['write']);
    expect(
      resolvePersistingEffects('feedback_ledger_write', { ...params, autoApply: false }),
    ).toEqual(['write']);
    expect(PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS).not.toContain('feedback_ledger_write');
    expect(() =>
      assertToolAllowed({ toolName: 'feedback_ledger_write', sessionMode: 'discussion' }),
    ).toThrow();
    expect(() =>
      assertToolAllowed({ toolName: 'feedback_ledger_write', sessionMode: 'execution' }),
    ).not.toThrow();
  });

  it.each(['record', 'recover'] as const)(
    '%s begins and records intent before the handler, confirms by evidence and persisted occurrence, and replays without writing',
    async (durableMode) => {
      const h = host({ durableMode });
      const execute = vi.fn(async () => {
        h.trace.push('handler');
        return applied();
      });
      const first = await dispatch(execute);
      expect(h.trace).toEqual(['begin', 'intent', 'handler', 'settle', 'read']);
      expect(h.begins[0]).toMatchObject({
        toolId: 'feedback_ledger_write',
        params,
        effects: ['write'],
        sessionId: ctx.sessionId,
      });
      expect(h.intents[0]).toMatchObject({
        invocationId: 'unit-invocation',
        params,
        effects: ['write'],
        grant: { workflowId: 'chapter-chain', stage: 'feedback-ledger' },
      });
      expect(h.intents[0].manifestRevision).toMatch(/^builtin-registry-sha256:/);
      expect(h.settlements).toMatchObject([{ invocationId: 'unit-invocation', ok: true }]);
      expect(first.metadata).toMatchObject({ ok: true, feedbackLedgerEffect: 'confirmed' });
      const replay = await dispatch(execute);
      expect(replay.metadata).toMatchObject({
        ok: true,
        durableInvocationReplay: true,
        feedbackLedgerEffect: 'confirmed',
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(h.intents).toHaveLength(1);
    },
  );

  it('stops before the handler when intent recording fails', async () => {
    const h = host({ intentFails: true });
    const execute = vi.fn(async () => applied());
    await expect(dispatch(execute)).rejects.toThrow('unit-intent-unavailable');
    expect(execute).not.toHaveBeenCalled();
    expect(h.settlements).toMatchObject([{ ok: false }]);
  });

  it.each(['throw', 'retain-open', 'unknown'] as const)(
    'keeps an applied write UNKNOWN after %s settlement and refuses blind replay',
    async (settlement) => {
      const h = host({ settlement });
      const execute = vi.fn(async () => applied());
      const result = await dispatch(execute);
      expect(result.metadata).toMatchObject({
        ok: false,
        feedbackLedgerEffect: 'unknown',
        reason: 'feedback-ledger-settlement-unknown',
      });
      const replay = await dispatch(execute);
      expect(replay.metadata).toMatchObject({ ok: false, feedbackLedgerEffect: 'unknown' });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(h.intents).toHaveLength(1);
      expect(h.settlements).toHaveLength(1);
    },
  );

  it('keeps projection-read failure UNKNOWN without a second settlement or a second write', async () => {
    const h = host({ readFails: true, settlement: 'retain-open' });
    const execute = vi.fn(async () => applied());
    expect((await dispatch(execute)).metadata).toMatchObject({
      ok: false,
      feedbackLedgerEffect: 'unknown',
    });
    await dispatch(execute);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(h.settlements).toHaveLength(1);
  });

  it.each(['refusal', 'no-evidence', 'unregistered-adapter'] as const)(
    'never confirms %s',
    async (failure) => {
      const h = host(failure === 'unregistered-adapter' ? { adapters: [] } : {});
      const execute = vi.fn(async () => {
        const result = applied();
        if (failure === 'refusal') result.metadata = { ok: false, reason: 'write_failed' };
        if (failure === 'no-evidence') delete result.effectEvidence;
        return result;
      });
      const result = await dispatch(execute);
      expect(result.metadata).toMatchObject({ ok: false, feedbackLedgerEffect: 'unknown' });
      expect(h.settlements).toMatchObject([{ ok: false }]);
      expect((await dispatch(execute)).metadata).toMatchObject({
        ok: false,
        feedbackLedgerEffect: 'unknown',
      });
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    'absent',
    'off',
    'missing-begin',
    'missing-intent',
    'missing-settle',
    'missing-read',
  ] as const)(
    'refuses %s durable services before invocation, intent or handler, even if the handler would report success',
    async (scenario) => {
      const beginInvocation = vi.fn(
        async (): Promise<GatewayInvocationBeginResult> => ({
          status: 'started',
          invocationId: 'unused',
        }),
      );
      const recordEffectIntent = vi.fn(async () => {});
      const settleEffect = vi.fn(async () => {});
      const readInvocation = vi.fn(() => null);
      const services: GatewayShellServices = {
        gatewayMode: 'compat',
        durableMode: 'record',
        beginInvocation,
        recordEffectIntent,
        settleEffect,
        readInvocation,
      };
      if (scenario === 'off') services.durableMode = 'off';
      if (scenario === 'missing-begin') delete services.beginInvocation;
      if (scenario === 'missing-intent') delete services.recordEffectIntent;
      if (scenario === 'missing-settle') delete services.settleEffect;
      if (scenario === 'missing-read') delete services.readInvocation;
      if (scenario !== 'absent') installGatewayServices(services);
      const execute = vi.fn(async () => applied());
      await expect(dispatch(execute)).rejects.toThrow(
        'feedback-ledger-durable-protocol-unavailable',
      );
      expect(execute).not.toHaveBeenCalled();
      expect(beginInvocation).not.toHaveBeenCalled();
      expect(recordEffectIntent).not.toHaveBeenCalled();
      expect(settleEffect).not.toHaveBeenCalled();
      expect(readInvocation).not.toHaveBeenCalled();
    },
  );
});
