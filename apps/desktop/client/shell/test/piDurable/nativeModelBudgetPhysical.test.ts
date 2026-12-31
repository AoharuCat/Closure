import { createServer } from 'node:http';
import '../../main/ipc/modelGatewayIpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ModelConfig, type PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import { INVOCATION_CARRIER_KEY } from '@closure/shared-contracts/server';
import { setGenerationUsageSink, type GenerationCallRecord } from '@closure/model-protocols';
const fixture = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'synthetic-budget-fixture',
}));
vi.mock('../../main/ipc/agentImageParts', () => ({
  resolveImageParts: async (messages: unknown) => messages,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedHostContextOneShot: () => {
    throw new Error('recursive native routing forbidden');
  },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import {
  createGatewayModels,
  resolveAssignmentProviderId,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { wrapModelsForAdmission } from '@closure/pi-runtime-host/runtime/piDurable/models';
import type {
  PiGatewayServices,
  ModelAttemptSettlement,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { createNativePhysicalCallAccounting } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  prepareNativeModelBudget,
  prepareNativeModelPriceSettlement,
  type NativeModelBudgetReceipt,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeModelBudget';
import {
  buildMultiUnitHold,
  multiUnitUsage,
  settleMultiUnitHold,
} from '@closure/pi-runtime-host/runtime/piDurable/multiUnitBudget';
import { _resetBreakerForTest } from '@closure/shell-core/ipc/circuitBreaker';
import {
  NativeExternalTurn,
  type NativeExternalHttpFallbackCandidate,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import type { ExternalInvocationTarget } from '@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  setGenerationUsageSink(undefined);
  _resetBreakerForTest();
  while (cleanups.length) await cleanups.pop()!();
});

async function scenario(
  usage: Record<string, number> | undefined,
  fail: boolean | 'primary503' = false,
  stream?: {
    protocol: 'openai-compatible' | 'anthropic-compatible';
    ending: 'partial' | 'complete' | 'early-only';
  },
) {
  const events: string[] = [],
    bodies: Record<string, unknown>[] = [],
    records: GenerationCallRecord[] = [];
  const observations: unknown[] = [];
  let observed!: () => void;
  const firstObservation = new Promise<void>((resolve) => {
    observed = resolve;
  });
  let disconnect: (() => void) | undefined;
  const server = createServer(async (req, res) => {
    events.push('http');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    bodies.push(body);
    if (stream) {
      expect(body.stream).toBe(true);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (value: Record<string, unknown>) =>
        res.write(
          `${stream.protocol === 'anthropic-compatible' ? `event: ${value.type}\n` : ''}data: ${JSON.stringify(value)}\n\n`,
        );
      if (stream.protocol === 'anthropic-compatible') {
        event({
          type: 'message_start',
          message: {
            id: 'local-stream',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 10, output_tokens: 2 },
          },
        });
        event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        event({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Partial local text.' },
        });
      } else
        event({
          id: 'local-stream',
          model: body.model,
          choices: [{ index: 0, delta: { content: 'Partial local text.' }, finish_reason: null }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        });
      if (stream.ending === 'partial') {
        disconnect = () => res.destroy();
        return;
      }
      if (stream.protocol === 'anthropic-compatible') {
        event({ type: 'content_block_stop', index: 0 });
        event({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          ...(stream.ending === 'complete' ? { usage: { output_tokens: 8 } } : {}),
        });
        event({ type: 'message_stop' });
      } else {
        event({
          id: 'local-stream',
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        });
        if (stream.ending === 'complete')
          event({
            id: 'local-stream',
            model: body.model,
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          });
        res.write('data: [DONE]\n\n');
      }
      res.end();
      return;
    }
    const unavailable = fail === 'primary503' && body.model === 'physical-model';
    res.writeHead(unavailable ? 503 : 200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'local-physical',
        model: body.model,
        ...(unavailable
          ? { error: { message: 'Synthetic local unavailable.' } }
          : fail === true
            ? {}
            : {
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content: 'Exact local answer.' },
                    finish_reason: 'stop',
                  },
                ],
              }),
        ...(usage ? { usage } : {}),
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture-address');
  fixture.config = {
    keys: [
      {
        id: 'physical',
        name: 'Synthetic local HTTP',
        protocol: stream?.protocol ?? 'openai-compatible',
        apiKey: 'synthetic-only',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        models: [
          { id: 'physical-model', alias: 'Physical fixture', enabled: true, capability: 'text' },
        ],
      },
    ],
  };
  const receipt: NativeModelBudgetReceipt = {
    snapshot: {
      modelRef: { keyId: 'physical', modelId: 'physical-model' },
      protocol: stream?.protocol ?? 'openai-compatible',
      connectionIdentity: 'frozen-local-fixture',
      snapshotId: 'original-price',
      pricing: {
        currency: 'USD',
        components: [
          { unit: 'input-tokens', per: 1_000_000, amount: 2 },
          { unit: 'output-tokens', per: 1_000_000, amount: 4 },
        ],
      },
    },
    facts: {
      provenance: 'explicit-local-contract-fake',
      tokenUpperBound: 150,
      zeroDecisions: true,
      usageUpperBound: {
        measurement: 'estimated',
        inputTokens: 100,
        outputTokens: 50,
        requests: 1,
      },
    },
  };
  const block: PiRunBudgetBindingBlock = {
    version: 1,
    unit: 'total-tokens',
    budgetRef: 'original-budget',
    ceilingTokens: 1000,
    source: 'ordinary-run-plan',
    sourceRef: 'explicit-fixture',
    boundPolicy: { version: 1, source: 'validated-hard-model-limits' },
    multiUnit: {
      version: 1,
      rootOperationId: 'original-root',
      operationId: 'original-operation',
      cancelGeneration: 0,
      limits: { tokens: 1000, billableRequests: 10, moneyMicros: { USD: 10000 } },
    },
  };
  let hold = buildMultiUnitHold(block, prepareNativeModelBudget(receipt.snapshot, receipt.facts));
  const settlements: ModelAttemptSettlement[] = [];
  // Explicit admission CONTRACT FAKE; authority/root qualification is covered by
  // the host owner's real admission suite. Real hold helpers and Pi HTTP run here.
  const services = {
    beginModelAttempt: (carrier: { budgetEnvelope?: unknown }) => {
      expect(carrier).not.toHaveProperty('budgetEnvelope');
      events.push('reserve');
      return { attemptId: 'physical-attempt' };
    },
    nativeModelBudgetReceipt: async () => structuredClone(receipt),
    markAttemptDispatching: () => {
      events.push('claim');
    },
    nativePreparationFlags: async () => ({ supportsImagePreparation: false }),
    prepareChatgptPlanAttempt: async () => undefined,
    assertNativeSourceCurrent: async () => undefined,
    assertModelPreparationCurrent: async () => undefined,
    assertCompactionSourceCurrent: async () => undefined,
    recordArcHttpInput: async () => undefined,
    observeModelAttemptUsageQueued: async (_id: string, _carrier: unknown, usage: unknown) => {
      observations.push(usage);
      observed();
    },
    clearUnknownPresent: () => undefined,
    markUnknownPresent: () => undefined,
    settleModelAttempt: (_id: string, outcome: ModelAttemptSettlement) => {
      events.push('settle');
      settlements.push(outcome);
      if (outcome.priceCalculated)
        expect(outcome.priceCalculated).toEqual(
          prepareNativeModelPriceSettlement(
            receipt.snapshot,
            outcome.priceCalculated.usage,
            receipt.facts,
          ),
        );
      hold = {
        ...hold,
        multiUnit: settleMultiUnitHold(hold.multiUnit!, {
          ...outcome.budgetActual,
          ...(outcome.priceCalculated ? { moneyMicros: outcome.priceCalculated.moneyMicros } : {}),
        }),
      };
    },
  } as unknown as PiGatewayServices;
  setGenerationUsageSink((record) => {
    events.push('sink');
    records.push(record);
  });
  const gateway = createGatewayModels();
  const responseMode = stream ? 'stream' : 'json';
  const providerId = resolveAssignmentProviderId('physical', false, undefined, 50, {
    responseMode,
  });
  gateway.ensureModel({ keyId: 'physical', modelId: 'physical-model', providerId });
  gateway.setProviderGeneration(providerId, { responseMode });
  const wrapped = wrapModelsForAdmission(gateway.models, services);
  const model = wrapped.getModel(providerId, 'physical-model')!;
  const options = {
    metadata: {
      [INVOCATION_CARRIER_KEY]: {
        conversationId: 'original-conversation',
        task: 'original-task',
        phase: 'generation',
        attempt: 1,
        model: { provider: providerId, modelId: model.id },
        budgetEnvelope: { version: 1, upperBounds: { tokens: 0 } },
      },
    },
  };
  const context = {
    messages: [{ role: 'user' as const, content: 'Synthetic physical request.', timestamp: 0 }],
  };
  return {
    events,
    bodies,
    records,
    settlements,
    receipt,
    services,
    gateway,
    model,
    context,
    block,
    observations,
    firstObservation,
    disconnect: () => {
      if (!disconnect) throw new Error('fixture-stream-not-open');
      disconnect();
    },
    complete: () => wrapped.completeSimple(model, context, options),
    stream: (signal?: AbortSignal) =>
      wrapped.streamSimple(model, context, { ...options, ...(signal ? { signal } : {}) }).result(),
    hold: () => multiUnitUsage(hold.multiUnit!),
  };
}

describe('native model physical budget bridge — real local HTTP and explicit admission contract fake', () => {
  describe('physical usage finality', () => {
    for (const protocol of ['openai-compatible', 'anthropic-compatible'] as const) {
      it.each(['disconnect', 'cancel'] as const)(
        `${protocol} retains partial counters but holds cost after %s`,
        async (interruption) => {
          const f = await scenario(undefined, false, { protocol, ending: 'partial' });
          const cancel = new AbortController();
          const running = f.stream(cancel.signal);
          await f.firstObservation;
          if (interruption === 'cancel')
            cancel.abort(new DOMException('Synthetic stop', 'AbortError'));
          else f.disconnect();
          await running;
          expect(f.settlements).toHaveLength(1);
          expect(f.settlements[0]).toMatchObject({ usageFinal: false });
          expect(f.settlements[0]).not.toHaveProperty('budgetActual');
          expect(f.settlements[0]).not.toHaveProperty('priceCalculated');
          expect(f.records).toHaveLength(1);
          expect(f.records[0]).toMatchObject({
            success: false,
            billableUsage: { measurement: 'actual', inputTokens: 10, outputTokens: 2 },
          });
          expect(f.hold()).toMatchObject({
            known: {},
            held: { tokens: 150, billableRequests: 1 },
            hasUnknown: true,
          });
          expect(f.hold().held.moneyMicros!.USD).toBeGreaterThanOrEqual(400);
          // An eventual larger final fact must not conflict with an earlier fixed
          // partial total. Exercise the real hold settlement helper via this fake.
          f.services.settleModelAttempt('physical-attempt', {
            status: 'unknown',
            usageFinal: true,
            budgetActual: { tokens: 18 },
          });
          expect(f.hold().known.tokens).toBe(18);
        },
      );
      it(`${protocol} does not finalize an early usage snapshot merely because the stream ends cleanly`, async () => {
        const f = await scenario(undefined, false, { protocol, ending: 'early-only' });
        expect((await f.stream()).stopReason).toBe('stop');
        expect(f.settlements[0]).toMatchObject({ usageFinal: false });
        expect(f.settlements[0]).not.toHaveProperty('budgetActual');
        expect(f.settlements[0]).not.toHaveProperty('priceCalculated');
        expect(f.hold().held.tokens).toBe(150);
        expect(f.records[0].billableUsage).toMatchObject({ inputTokens: 10, outputTokens: 2 });
      });
      it(`${protocol} settles the explicit final usage receipt instead of its earlier cumulative snapshot`, async () => {
        const f = await scenario(undefined, false, { protocol, ending: 'complete' });
        expect((await f.stream()).stopReason).toBe('stop');
        expect(f.settlements[0]).toMatchObject({
          usageFinal: true,
          budgetActual: { tokens: 18 },
          priceCalculated: { basis: 'configured-price' },
        });
        // Configured-price consumption rounds upward to an integral micro-unit.
        const micros = f.settlements[0].priceCalculated!.moneyMicros.USD;
        expect(micros).toBeGreaterThanOrEqual(52);
        expect(micros).toBeLessThanOrEqual(53);
        expect(f.records[0].billableUsage).toEqual({
          measurement: 'actual',
          inputTokens: 10,
          outputTokens: 8,
        });
        expect(f.hold().known).toMatchObject({ tokens: 18, moneyMicros: { USD: micros } });
      });
    }
  });
  it('settles and observes each actual HTTP fallback against its own frozen receipt', async () => {
    const f = await scenario(
      { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      'primary503',
    );
    fixture.config!.keys[0].models.push({
      id: 'secondary-model',
      alias: 'Secondary fixture',
      enabled: true,
      capability: 'text',
    });
    const receipts = new Map<string, NativeModelBudgetReceipt>();
    const outcomes = new Map<string, ModelAttemptSettlement>();
    const targets: ExternalInvocationTarget[] = [];
    const events: string[] = [];
    setGenerationUsageSink((record) => {
      events.push(`sink:${record.budgetAttemptId}`);
      f.records.push(record);
    });
    Object.assign(f.services, {
      beginModelAttemptQueued: async (_carrier: unknown, target: ExternalInvocationTarget) => {
        targets.push(target);
        const attemptId = `fallback-${targets.length}`;
        const secondary = target.modelRef.modelId === 'secondary-model';
        receipts.set(attemptId, {
          ...f.receipt,
          snapshot: {
            ...f.receipt.snapshot,
            modelRef: target.modelRef,
            snapshotId: secondary ? 'secondary-price' : 'original-price',
            pricing: secondary
              ? {
                  currency: 'EUR',
                  components: [
                    { unit: 'input-tokens', per: 1_000_000, amount: 4 },
                    { unit: 'output-tokens', per: 1_000_000, amount: 8 },
                  ],
                }
              : f.receipt.snapshot.pricing,
          },
        });
        events.push(`reserve:${attemptId}`);
        return { attemptId };
      },
      nativeModelBudgetReceipt: async (id: string) => receipts.get(id),
      markAttemptDispatchingQueued: async (id: string) => {
        events.push(`claim:${id}`);
      },
      updateExternalUsageQueued: async () => undefined,
      retireExternalFallbackQueued: async (id: string) => {
        events.push(`retire:${id}`);
      },
      settleModelAttemptQueued: async (id: string, outcome: ModelAttemptSettlement) => {
        const receipt = receipts.get(id)!;
        if (outcome.priceCalculated)
          expect(outcome.priceCalculated).toEqual(
            prepareNativeModelPriceSettlement(
              receipt.snapshot,
              outcome.priceCalculated.usage,
              receipt.facts,
            ),
          );
        expect(outcomes.has(id)).toBe(false);
        outcomes.set(id, outcome);
        events.push(`settle:${id}`);
      },
    });
    const candidate = (modelId: string): NativeExternalHttpFallbackCandidate => ({
      kind: 'http',
      ref: { keyId: 'physical', modelId },
      resolved: {
        keyId: 'physical',
        modelId,
        protocol: 'openai-compatible',
        baseUrl: fixture.config!.keys[0].baseUrl!,
        apiKey: 'synthetic-only',
        capability: 'text',
      },
      hardLimits: {
        version: 1,
        contextWindow: 100,
        maxOutputTokens: 50,
        provenance: 'explicit-contract-fake',
      },
      qualifyConsent: () => undefined,
      dispatch: (messages, options, delta, usage) =>
        f.gateway.generateHttpFallback(
          {
            ref: { keyId: 'physical', modelId },
            background: false,
            maxOutputTokens: 50,
            generation: { responseMode: 'json' },
          },
          messages,
          options,
          delta,
          usage,
        ),
    });
    const owner = new NativeExternalTurn(
      undefined,
      {
        protocol: 'openai-compatible',
        executable: 'never-executed',
        keyId: 'physical',
        modelId: 'physical-model',
        projectPath: process.cwd(),
        sessionId: 'logical-session',
        requestId: 'logical-request',
        mode: 'text-only',
        system: '',
        messages: [],
        tools: [],
        maxRounds: 5,
        signal: new AbortController().signal,
        budget: {
          mode: 'cli-observed',
          deadlineMs: Date.now() + 60000,
          maxVisibleRounds: 5,
          reservationTokens: 1000,
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        entries: [{ ref: { keyId: 'physical', modelId: 'secondary-model' } }],
        qualify: async () => candidate('secondary-model'),
      },
      candidate('physical-model'),
      undefined,
      undefined,
      undefined,
      {
        isCurrentOwner: () => true,
        assertHttpSuccessor: async () => undefined,
        assertToolSource: async () => undefined,
        readToolResults: async () => [],
      },
    );
    try {
      const result = await owner
        .stream(
          f.model,
          f.context.messages,
          undefined,
          {
            conversationId: 'original-conversation',
            task: 'original-task',
            phase: 'generation',
            attempt: 1,
            model: { provider: f.model.provider, modelId: f.model.id },
          },
          f.services,
        )
        .result();
      expect(result.stopReason).toBe('stop');
      await owner.markNativeCompleted();
      expect(f.bodies.map((body) => body.model)).toEqual(['physical-model', 'secondary-model']);
      expect(targets[1]).toMatchObject({
        previousAttemptId: 'fallback-1',
        fallbackIndex: 1,
        modelRef: { modelId: 'secondary-model' },
      });
      expect(
        f.records.map((record) => [record.budgetAttemptId, record.modelId, record.success]),
      ).toEqual([
        ['fallback-1', 'physical-model', false],
        ['fallback-2', 'secondary-model', true],
      ]);
      expect(outcomes.get('fallback-1')).toMatchObject({
        priceCalculated: { priceSnapshotRef: 'original-price', moneyMicros: { USD: 40 } },
      });
      expect(outcomes.get('fallback-2')).toMatchObject({
        priceCalculated: { priceSnapshotRef: 'secondary-price', moneyMicros: { EUR: 80 } },
      });
      for (const id of outcomes.keys())
        expect(events.indexOf(`settle:${id}`)).toBeLessThan(events.indexOf(`sink:${id}`));
      expect(events.indexOf('retire:fallback-1')).toBeLessThan(
        events.indexOf('reserve:fallback-2'),
      );
    } finally {
      await owner.close();
    }
  });
  it.each(['complete', 'stream'] as const)(
    'settles the original %s receipt before its unique sink observation',
    async (mode) => {
      const f = await scenario({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
      expect((await f[mode]()).stopReason).toBe('stop');
      expect(f.bodies).toHaveLength(1);
      expect(f.settlements).toHaveLength(1);
      expect(f.records).toHaveLength(1);
      expect(f.settlements[0]).toMatchObject({
        budgetActual: { tokens: 15, decisions: 0 },
        usageFinal: true,
        priceCalculated: {
          basis: 'configured-price',
          measurement: 'estimated',
          moneyMicros: { USD: 40 },
        },
      });
      expect(f.settlements[0].budgetActual).not.toHaveProperty('moneyMicros');
      expect(f.records[0]).toMatchObject({
        budgetAttemptId: 'physical-attempt',
        keyId: 'physical',
        modelId: 'physical-model',
        billableUsage: { measurement: 'actual', inputTokens: 10, outputTokens: 5 },
      });
      expect(f.records[0].billableUsage).not.toHaveProperty('requests');
      expect(f.hold()).toMatchObject({
        known: { tokens: 15, moneyMicros: { USD: 40 } },
        held: { billableRequests: 1 },
        hasUnknown: true,
      });
      expect(f.events.indexOf('claim')).toBeLessThan(f.events.indexOf('http'));
      expect(f.events.indexOf('settle')).toBeLessThan(f.events.indexOf('sink'));
    },
  );
  it.each([undefined, { prompt_tokens: 10 }])(
    'keeps unknown token/money/request dimensions held for %j',
    async (usage) => {
      const f = await scenario(usage);
      await f.complete();
      expect(f.settlements[0]).toMatchObject({ usageFinal: false });
      expect(f.settlements[0]).not.toHaveProperty('priceCalculated');
      expect(f.hold()).toMatchObject({
        held: { tokens: 150, billableRequests: 1 },
        hasUnknown: true,
      });
      expect(f.hold().held.moneyMicros!.USD).toBeGreaterThanOrEqual(400);
      if (usage)
        expect(f.records[0].billableUsage).toEqual({ measurement: 'actual', inputTokens: 10 });
      else expect(f.records[0]).not.toHaveProperty('billableUsage');
    },
  );
  it('preserves reported usage on a bad physical response and uses a fixed safe error summary', async () => {
    const f = await scenario({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, true);
    await f.complete();
    expect(f.records).toHaveLength(1);
    expect(f.records[0]).toMatchObject({
      success: false,
      errorMessage: 'Native model attempt failed.',
      billableUsage: { inputTokens: 10, outputTokens: 5 },
    });
    expect(f.settlements[0]).toMatchObject({
      budgetActual: { tokens: 15 },
      priceCalculated: { moneyMicros: { USD: 40 } },
    });
  });
  it('does not record admission/preparation failure as actual I/O', async () => {
    const f = await scenario({ prompt_tokens: 10, completion_tokens: 5 });
    vi.spyOn(f.services, 'assertNativeSourceCurrent').mockRejectedValue(
      new Error('original-source-cancelled'),
    );
    await expect(f.complete()).rejects.toThrow('original-source-cancelled');
    expect(f.bodies).toEqual([]);
    expect(f.records).toEqual([]);
  });
  it('refuses a second physical dispatch or a changed target on one original receipt', () => {
    const receipt: NativeModelBudgetReceipt = {
      snapshot: {
        modelRef: { keyId: 'key', modelId: 'model' },
        protocol: 'openai-compatible',
        connectionIdentity: 'frozen',
        snapshotId: 'original',
      },
      facts: { provenance: 'explicit-registration' },
    };
    const original = { protocol: 'openai-compatible' as const, keyId: 'key', modelId: 'model' };
    const accounting = createNativePhysicalCallAccounting('original-attempt', receipt);
    expect(() => accounting.claimDispatch({ ...original, modelId: 'foreign' })).toThrow(
      'frozen-target-mismatch',
    );
    accounting.claimDispatch(original);
    expect(() => accounting.claimDispatch(original)).toThrow('physical-attempt-reuse');
  });
});
