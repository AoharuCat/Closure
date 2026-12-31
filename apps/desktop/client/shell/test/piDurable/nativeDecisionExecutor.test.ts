import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  DecisionQuestion,
  DecisionRequest,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import {
  LLAMA_DECISION_SOURCE_REVISION,
  setGenerationUsageSink,
  type GenerationCallRecord,
} from '@closure/model-protocols';
import {
  createNativeDecisionExecutor,
  type NativeDecisionExecutorOptions,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionExecutor';
import { nativeDecisionIdentity as nativeSourceHash } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionIdentity';
import {
  buildMultiUnitHold,
  envelopeRefusal,
  settleMultiUnitHold,
  multiUnitUsage,
} from '@closure/pi-runtime-host/runtime/piDurable/multiUnitBudget';
import type { ModelAttemptSettlement } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { prepareNativeModelBudget } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelBudget';

const cleanups: (() => Promise<unknown>)[] = [];
const records: GenerationCallRecord[] = [];
type MutableOptions = {
  -readonly [K in keyof NativeDecisionExecutorOptions]: NativeDecisionExecutorOptions[K];
};
beforeEach(() => {
  records.length = 0;
  setGenerationUsageSink((record) => records.push(record));
});
afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!();
  } finally {
    setGenerationUsageSink(undefined);
  }
});
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), 'native-decision-fixture-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
async function server(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('fixture-address');
  return `http://127.0.0.1:${address.port}/v1/systemone`;
}
const choice: DecisionQuestion = {
  id: 'sex',
  type: 'choice',
  instructions: 'Select the sex content level.',
  choices: ['S0', 'S1', 'S2', 'S3', 'S4'],
};
const violence: DecisionQuestion = {
  id: 'violence',
  type: 'choice',
  instructions: 'Select the violence content level.',
  choices: ['V0', 'V1', 'V2', 'V3'],
};
const wire = () => ({
  answers: {
    sex: {
      type: 'choice',
      choice: 'S4',
      probabilities: { S0: 0.1, S1: 0.1, S2: 0.1, S3: 0.1, S4: 0.6 },
    },
    violence: {
      type: 'choice',
      choice: 'V0',
      probabilities: { V0: 0.7, V1: 0.1, V2: 0.1, V3: 0.1 },
    },
  },
  usage: { input_tokens: 23, output_tokens: 0 },
});
const json = (res: ServerResponse, value: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Explicit admission/ledger CONTRACT FAKE. Production authority minting is
 * Dirac's beginNativeDecisionAttemptQueued; no fake models are declared qualified.
 * Real budget projection/partial-hold helpers are exercised inside this fake. */
function fixture(endpoint: string, override?: Partial<NativeDecisionExecutorOptions>) {
  const selection: NativeDecisionExecutorOptions['selection'] = {
    modelRef: { keyId: 'judge-key', modelId: 'fixture-d1' },
    connection: { backend: 'llama-systemone', endpoint },
  };
  const config = {
    keys: [
      {
        id: 'judge-key',
        protocol: 'openai-compatible',
        apiKey: 'synthetic-key',
        decision: selection.connection,
        models: [{ id: 'fixture-d1', enabled: true, capability: 'decision' }],
      },
    ],
  } as unknown as Pick<ModelConfig, 'keys'>;
  const request: DecisionRequest = {
    requestId: 'private-decision-1',
    backend: 'llama-systemone',
    purpose: 'content-rating',
    model: selection.modelRef,
    rubricVersion: 'fixture-rubric',
    adapterVersion: 'fixture-adapter',
    input: [{ type: 'text', text: 'Actual source window, verbatim.' }],
    questions: structuredClone([choice, violence]),
  };
  const abort = new AbortController();
  const context = {
    operationId: 'operation-1',
    budgetRef: 'budget-1',
    cancelGeneration: 0,
    signal: abort.signal,
  };
  const events: string[] = [];
  const settlements: ModelAttemptSettlement[] = [];
  const block: PiRunBudgetBindingBlock = {
    version: 1,
    unit: 'total-tokens',
    budgetRef: 'budget-1',
    ceilingTokens: 100_000,
    source: 'ordinary-run-plan',
    sourceRef: 'fixture-source',
    boundPolicy: { version: 1, source: 'validated-hard-model-limits' },
    multiUnit: {
      version: 1,
      rootOperationId: 'root-1',
      operationId: 'operation-1',
      cancelGeneration: 0,
      limits: { tokens: 100_000, decisions: 100 },
    },
  };
  const rows = new Map<string, { status: string; hold: ReturnType<typeof buildMultiUnitHold> }>();
  const admit = vi.fn<NativeDecisionExecutorOptions['admit']>(async (input) => {
    events.push('admit');
    expect(input.selectionIdentity).toBe(nativeSourceHash(selection));
    expect(input.payloadSha256).toBe(nativeSourceHash(request));
    expect(input.context).toEqual(context);
    expect(input.billingReceipt).toBeDefined();
    expect(
      prepareNativeModelBudget(input.billingReceipt!.snapshot, input.billingReceipt!.facts),
    ).toEqual(input.envelope);
    const refusal = envelopeRefusal(block.multiUnit!, input.envelope);
    if (refusal) throw new Error(refusal);
    const attemptId = randomUUID();
    rows.set(attemptId, { status: 'admitted', hold: buildMultiUnitHold(block, input.envelope) });
    return { attemptId };
  });
  const services: NativeDecisionExecutorOptions['services'] = {
    async markAttemptDispatchingQueued(id) {
      events.push('claim');
      const row = rows.get(id)!;
      if (row.status !== 'admitted') throw Error('claim-already-taken');
      row.status = 'dispatching';
    },
    async settleBudgetAttemptQueued(id, outcome) {
      events.push('settle');
      settlements.push(outcome);
      const row = rows.get(id)!;
      if (outcome.budgetActual)
        row.hold = {
          ...row.hold,
          multiUnit: settleMultiUnitHold(row.hold.multiUnit!, outcome.budgetActual),
        };
      row.status = outcome.status;
    },
  };
  const options: MutableOptions = {
    selection,
    services,
    admit,
    readModelConfig: () => config,
    // This suite isolates the executor contract. Real owned process/resource
    // leases are exercised separately by localLlama.test.ts.
    localRuntime: {
      assertSelection: () => {},
      runDecision: (_binding, signal, physical) => physical(signal, {}),
    },
    assertCurrent: () => {
      events.push('current');
    },
    revalidate: async () => {
      events.push('revalidate');
    },
    qualification: {
      provenance: 'explicit-contract-fixture-only',
      rubricVersion: request.rubricVersion,
      adapterVersion: request.adapterVersion,
      registeredFacts: { provenance: 'fixture-zero-output-contract', zeroOutputTokens: true },
      prepareOptions: {
        llama: {
          modelId: 'fixture-d1',
          serverRevision: LLAMA_DECISION_SOURCE_REVISION,
          questionTypes: ['noul', 'choice', 'score'],
          maxChoices: 255,
        },
      },
      usageUpperBound: {
        scope: 'question',
        usage: { measurement: 'estimated', inputTokens: 1000 },
      },
    },
    ...override,
  };
  const execute = () => createNativeDecisionExecutor(options)(request, context);
  return {
    options,
    selection,
    config,
    request,
    context,
    abort,
    events,
    rows,
    settlements,
    admit,
    services,
    block,
    execute,
  };
}

describe('native decision executor — real local HTTP, explicit native admission contract fake', () => {
  it('settles registered zero-output input-only usage without adding zeros to the raw sink', async () => {
    const endpoint = await server((_req, res) =>
      json(res, { answers: wire().answers, usage: { input_tokens: 23 } }),
    );
    const f = fixture(endpoint);
    f.selection.pricing = {
      currency: 'USD',
      components: [
        { unit: 'input-tokens', per: 1_000_000, amount: 2 },
        { unit: 'output-tokens', per: 1_000_000, amount: 4 },
      ],
    };
    f.config.keys[0].models[0].pricing = f.selection.pricing;
    setGenerationUsageSink((record) => {
      f.events.push('usage');
      records.push(record);
    });
    expect((await f.execute()).usage).toEqual({ measurement: 'actual', inputTokens: 23 });
    expect(f.settlements[0]).toMatchObject({
      usageFinal: true,
      budgetActual: { tokens: 23 },
      priceCalculated: {
        basis: 'configured-price',
        measurement: 'estimated',
        usage: { inputTokens: 23, outputTokens: 0 },
      },
    });
    expect(f.settlements[0].priceCalculated!.priceSnapshotRef).toBe(
      f.admit.mock.calls[0][0].billingReceipt!.snapshot.snapshotId,
    );
    expect(records).toHaveLength(1);
    expect(records[0].billableUsage).toEqual({ measurement: 'actual', inputTokens: 23 });
    expect(records[0]).not.toHaveProperty('outputTokens');
    expect(f.events.indexOf('settle')).toBeLessThan(f.events.indexOf('usage'));
  });
  it('dispatches original text and both choices once after reserve/claim, then settles real reported tokens', async () => {
    let calls = 0;
    let captured: unknown;
    let auth: unknown;
    const endpoint = await server(async (req, res) => {
      calls++;
      auth = req.headers.authorization;
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(Buffer.from(part));
      captured = JSON.parse(Buffer.concat(parts).toString());
      json(res, wire());
    });
    const f = fixture(endpoint);
    setGenerationUsageSink((record) => {
      f.events.push('usage');
      records.push(record);
    });
    const before = Date.now();
    const result = await f.execute();
    expect(calls).toBe(1);
    expect(auth).toBe('Bearer synthetic-key');
    expect(captured).toMatchObject({
      model: 'fixture-d1',
      state: 'Actual source window, verbatim.',
      questions: { sex: { type: 'choice' }, violence: { type: 'choice' } },
    });
    expect(result.answers.map((answer) => answer.value)).toEqual(['S4', 'V0']);
    expect(f.events.indexOf('claim')).toBeGreaterThan(f.events.indexOf('admit'));
    expect(f.events.indexOf('settle')).toBeGreaterThan(f.events.indexOf('claim'));
    expect(f.settlements).toHaveLength(1);
    expect(f.settlements[0]).toMatchObject({ status: 'settled', budgetActual: { tokens: 23 } });
    const hold = [...f.rows.values()][0].hold.multiUnit!;
    expect(multiUnitUsage(hold)).toMatchObject({
      known: { tokens: 23 },
      held: { decisions: 2 },
      hasUnknown: true,
    });
    expect(hold.envelope.upperBounds.tokens).toBe(2000); // Full input per question, not one shared prompt.
    expect(hold.envelope.upperBounds).not.toHaveProperty('billableRequests');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      protocol: 'openai-compatible',
      keyId: 'judge-key',
      modelId: 'fixture-d1',
      stream: false,
      success: true,
      callId: f.request.requestId,
      budgetAttemptId: [...f.rows.keys()][0],
      billableUsage: { measurement: 'actual', inputTokens: 23, outputTokens: 0 },
      inputTokens: 23,
      outputTokens: 0,
    });
    expect(records[0]).not.toHaveProperty('totalTokens');
    expect(records[0].billableUsage).not.toHaveProperty('requests');
    expect(records[0].ts).toBeGreaterThanOrEqual(before);
    expect(records[0].ts).toBeLessThanOrEqual(Date.now());
    expect(records[0].latencyMs).toBeGreaterThanOrEqual(0);
    expect(f.events.indexOf('usage')).toBeGreaterThan(f.events.indexOf('settle'));
  });
  it('never follows a loopback redirect, preventing an off-host credential hop', async () => {
    let calls = 0;
    const endpoint = await server((req, res) => {
      calls++;
      res.writeHead(302, { location: 'http://example.invalid/would-leak-key' });
      res.end();
    });
    const f = fixture(endpoint);
    await expect(f.execute()).rejects.toThrow('redirect-refused');
    expect(calls).toBe(1);
    expect(f.settlements[0]).toMatchObject({ status: 'unknown' });
  });
  it('settles usage before rejecting incomplete answers or an HTTP error status', async () => {
    let status = 200;
    const endpoint = await server((_req, res) =>
      json(res, { answers: {}, usage: { input_tokens: 31, output_tokens: 0 } }, status),
    );
    const f = fixture(endpoint);
    await expect(f.execute()).rejects.toThrow('question-set');
    expect(f.settlements[0]).toMatchObject({ budgetActual: { tokens: 31 } });
    status = 503;
    const next = fixture(endpoint);
    await expect(next.execute()).rejects.toThrow('http-status-503');
    expect(next.settlements[0]).toMatchObject({ budgetActual: { tokens: 31 } });
    expect(records).toHaveLength(2);
    for (const record of records) {
      expect(record).toMatchObject({
        success: false,
        billableUsage: { measurement: 'actual', inputTokens: 31, outputTokens: 0 },
        errorMessage: 'Native decision attempt failed.',
      });
      expect(JSON.stringify(record)).not.toContain('Actual source window');
      expect(JSON.stringify(record)).not.toContain('synthetic-key');
    }
  });
  it('accounts a received physical response before cancellation discards its result', async () => {
    const endpoint = await server((_req, res) => json(res, wire()));
    const f = fixture(endpoint);
    const settle = f.services.settleBudgetAttemptQueued;
    f.options.services = {
      ...f.services,
      async settleBudgetAttemptQueued(...args) {
        await settle(...args);
        f.abort.abort();
      },
    };
    await expect(f.execute()).rejects.toThrow();
    expect(f.settlements[0]).toMatchObject({ budgetActual: { tokens: 23 } });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: false,
      billableUsage: { inputTokens: 23, outputTokens: 0 },
    });
  });
  it('retains unknown counters, money and request units instead of inventing free calls', async () => {
    const endpoint = await server((_req, res) =>
      json(res, { ...wire(), usage: { input_tokens: 10 } }),
    );
    const f = fixture(endpoint, {
      qualification: {
        provenance: 'explicit-contract-fixture-only',
        rubricVersion: 'fixture-rubric',
        adapterVersion: 'fixture-adapter',
        prepareOptions: {
          llama: {
            modelId: 'fixture-d1',
            serverRevision: LLAMA_DECISION_SOURCE_REVISION,
            questionTypes: ['noul', 'choice', 'score'],
            maxChoices: 255,
          },
        },
        usageUpperBound: {
          scope: 'question',
          usage: { measurement: 'estimated', inputTokens: 1000, outputTokens: 0 },
        },
      },
    });
    f.selection.pricing = {
      currency: 'USD',
      components: [{ unit: 'input-tokens', per: 1_000_000, amount: 1 }],
    };
    (f.config.keys[0].models[0] as { pricing?: unknown }).pricing = f.selection.pricing;
    const result = await f.execute();
    expect(result.usage).toEqual({ measurement: 'actual', inputTokens: 10 });
    expect(f.settlements[0]).toMatchObject({ status: 'unknown', usageFinal: false });
    expect(f.settlements[0].budgetActual).toBeUndefined();
    const hold = [...f.rows.values()][0].hold.multiUnit!;
    expect(multiUnitUsage(hold).held).toMatchObject({
      tokens: 2000,
      decisions: 2,
      moneyMicros: { USD: expect.any(Number) },
    });
    expect(hold.envelope.priceSnapshotRef).toBe(
      `decision-pricing:${nativeSourceHash(f.selection.pricing)}`,
    );
    expect(records[0].billableUsage).toEqual({ measurement: 'actual', inputTokens: 10 });
    expect(records[0]).not.toHaveProperty('outputTokens');
    expect(records[0]).not.toHaveProperty('totalTokens');
  });
  it('refuses admission when a required billable request bound is not known', async () => {
    let calls = 0;
    const endpoint = await server((_req, res) => {
      calls++;
      json(res, wire());
    });
    const f = fixture(endpoint);
    (f.block.multiUnit as { limits: { billableRequests: number } }).limits = {
      billableRequests: 1,
    };
    await expect(f.execute()).rejects.toThrow('no-justifiable-request-bound');
    expect(calls).toBe(0);
    expect(f.settlements).toEqual([]);
    expect(records).toEqual([]);
  });
  it.each(['connection', 'pricing', 'disabled', 'secret'] as const)(
    'rechecks the private frozen configuration before IO: %s',
    (change) => {
      return (async () => {
        let calls = 0;
        const endpoint = await server((_req, res) => {
          calls++;
          json(res, wire());
        });
        const f = fixture(endpoint);
        const admit = f.admit;
        f.options.admit = async (input) => {
          const result = await admit(input);
          if (change === 'connection')
            f.config.keys[0].decision = {
              backend: 'llama-systemone',
              endpoint: 'http://127.0.0.1:1/v1/systemone',
            };
          if (change === 'pricing')
            f.config.keys[0].models[0].pricing = {
              currency: 'CNY',
              components: [{ unit: 'decisions', per: 1, amount: 1 }],
            };
          if (change === 'disabled') f.config.keys[0].models[0].enabled = false;
          if (change === 'secret') f.config.keys[0].apiKey = 'rotated-synthetic-key';
          return result;
        };
        await expect(f.execute()).rejects.toThrow(
          change === 'secret' ? 'credential-changed' : 'frozen-selection-changed',
        );
        expect(calls).toBe(0);
        expect(f.settlements[0]).toMatchObject({ status: 'aborted' });
        expect(records).toEqual([]);
      })();
    },
  );
  it('requires an explicit qualified noul resolver before any admission', async () => {
    let calls = 0;
    const endpoint = await server((_req, res) => {
      calls++;
      json(res, wire());
    });
    const f = fixture(endpoint);
    f.request.questions = [{ id: 'yes', type: 'noul', claim: 'Is the claim true?' }];
    await expect(f.execute()).rejects.toThrow('qualified-noul-policy-required');
    expect(f.admit).not.toHaveBeenCalled();
    expect(calls).toBe(0);
  });
  it('uses the host resolver even when it rejects a high probability', async () => {
    const endpoint = await server((_req, res) =>
      json(res, {
        answers: { yes: { type: 'noul', noul: 0.99 } },
        usage: { input_tokens: 3, output_tokens: 0 },
      }),
    );
    const f = fixture(endpoint);
    f.request.questions = [{ id: 'yes', type: 'noul', claim: 'Is the claim true?' }];
    f.options.qualification = {
      ...f.options.qualification,
      parseOptions: { resolveNoul: () => false },
    };
    expect((await f.execute()).answers).toEqual([
      { id: 'yes', type: 'noul', value: false, probability: 0.99 },
    ]);
  });
  it('permits only one claimant to dispatch a shared admitted attempt and never aborts the winner', async () => {
    let calls = 0;
    const endpoint = await server((_req, res) => {
      calls++;
      json(res, wire());
    });
    const f = fixture(endpoint);
    let original: Promise<{ attemptId: string }> | undefined;
    f.options.admit = (input) => (original ??= f.admit(input));
    const execute = createNativeDecisionExecutor(f.options);
    const results = await Promise.allSettled([
      execute(f.request, f.context),
      execute(f.request, f.context),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(calls).toBe(1);
    expect(f.settlements).toHaveLength(1);
    expect(f.settlements[0].status).toBe('settled');
    expect(records).toHaveLength(1);
    expect(records[0].budgetAttemptId).toBe([...f.rows.keys()][0]);
  });
  it('keeps logical correlation while reporting distinct physical attempts without deduplicating them', async () => {
    const endpoint = await server((_req, res) => json(res, wire()));
    const f = fixture(endpoint);
    const execute = createNativeDecisionExecutor(f.options);
    await execute(f.request, f.context);
    await execute(f.request, f.context);
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.callId)).toEqual([
      f.request.requestId,
      f.request.requestId,
    ]);
    expect(new Set(records.map((record) => record.budgetAttemptId)).size).toBe(2);
  });
  it('preserves wholly unknown usage instead of fabricating an actual zero receipt', async () => {
    const endpoint = await server((_req, res) => json(res, { answers: wire().answers }));
    const f = fixture(endpoint);
    await f.execute();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ success: true });
    expect(records[0]).not.toHaveProperty('billableUsage');
    expect(records[0]).not.toHaveProperty('inputTokens');
    expect(records[0]).not.toHaveProperty('outputTokens');
    expect(records[0]).not.toHaveProperty('totalTokens');
    expect(f.settlements[0]).toMatchObject({ status: 'unknown' });
  });
  it('does not record IO for a locally rejected oversized request', async () => {
    let calls = 0;
    const endpoint = await server((_req, res) => {
      calls++;
      json(res, wire());
    });
    const f = fixture(endpoint, { limits: { maxRequestBytes: 1 } });
    await expect(f.execute()).rejects.toThrow('request-size-limit');
    expect(calls).toBe(0);
    expect(records).toEqual([]);
    expect(f.settlements[0].status).toBe('aborted');
  });
  it('aborts on currentness/cancellation before dispatch without an external call', async () => {
    let calls = 0;
    const endpoint = await server((_req, res) => {
      calls++;
      json(res, wire());
    });
    const f = fixture(endpoint);
    let checks = 0;
    f.options.revalidate = async () => {
      if (++checks === 2) throw Error('source-cancel-generation-changed');
    };
    await expect(f.execute()).rejects.toThrow('source-cancel-generation-changed');
    expect(calls).toBe(0);
    expect(f.settlements[0].status).toBe('aborted');
  });
  it('cancels an in-flight local HTTP call and keeps its uncertain charge held', async () => {
    const seen = deferred();
    const endpoint = await server(() => {
      seen.resolve();
    });
    const f = fixture(endpoint);
    const pending = f.execute();
    const rejection = expect(pending).rejects.toThrow('cancelled');
    await seen.promise;
    f.abort.abort();
    await rejection;
    expect(f.settlements[0]).toMatchObject({ status: 'unknown' });
    expect(records).toHaveLength(1);
    expect(records[0].success).toBe(false);
    expect(records[0]).not.toHaveProperty('billableUsage');
  });
  it('bounds response size and timeout without an automatic retry', async () => {
    let calls = 0;
    let hang = false;
    const endpoint = await server((_req, res) => {
      calls++;
      if (!hang) json(res, { data: 'x'.repeat(512) });
    });
    const sized = fixture(endpoint, { limits: { maxResponseBytes: 128 } });
    await expect(sized.execute()).rejects.toThrow('response-size-limit');
    expect(calls).toBe(1);
    hang = true;
    const timed = fixture(endpoint, { limits: { timeoutMs: 250 } });
    await expect(timed.execute()).rejects.toThrow('timeout');
    expect(calls).toBe(2);
    expect(timed.settlements[0].status).toBe('unknown');
  });
  it('does not hide a settlement failure or send a second request', async () => {
    let calls = 0;
    const endpoint = await server((_req, res) => {
      calls++;
      json(res, wire());
    });
    const f = fixture(endpoint);
    f.options.services = {
      ...f.services,
      settleBudgetAttemptQueued: async () => {
        throw Error('ledger-write-failed');
      },
    };
    await expect(f.execute()).rejects.toThrow('ledger-write-failed');
    expect(calls).toBe(1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: false,
      billableUsage: { inputTokens: 23, outputTokens: 0 },
    });
  });
});

const cliFixture = String.raw`
const fs = require('node:fs');
const cp = require('node:child_process');
const args = Object.fromEntries(process.argv.slice(2).reduce((a,v,i,list)=>{if(i%2===0)a.push([v,list[i+1]]);return a;},[]));
if (args['--fixture-mode'] === 'wait') {
  const child = cp.spawn(process.execPath, ['-e','setInterval(()=>{},1000)'], {stdio:'ignore',windowsHide:true,shell:false});
  fs.writeFileSync(args['--fixture-marker'], JSON.stringify({pid:process.pid,child:child.pid}));
  setInterval(()=>{},1000);
} else {
  const rows = fs.readFileSync(args['--input'],'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const results = rows.map(row=>{
    const weights=row.options.map((_,i)=>i===0?3:1); const total=weights.reduce((a,b)=>a+b,0);
    return {id:row.id,option_ids:row.options.map(o=>o.id),probabilities:weights.map(v=>v/total),option_logits:weights.map(Math.log),input_tokens:12,
      prompt_sha256:'a'.repeat(64),prompt_version:'direct-options-v1',model:{source:args['--model'],revision:args['--revision'],device:args['--device'],dtype:args['--dtype']}};
  });
  console.log(JSON.stringify({answers:{fake:'STDOUT IS NOT THE RESULT'},secret:'private fixture diagnostic'}));
  fs.writeFileSync(args['--output'],results.map(JSON.stringify).join('\n')+'\n',{flag:'wx'});
  if(args['--fixture-mode']==='fail')process.exitCode=7;
}
`;
async function semifFixture(mode = 'normal') {
  const root = await directory();
  const modelPath = join(root, 'model');
  await mkdir(modelPath);
  const script = join(root, 'fixture.cjs');
  await writeFile(script, cliFixture);
  const marker = join(root, 'started.json');
  const f = fixture('http://127.0.0.1:1/v1/systemone');
  // The production launcher deliberately drops Electron's runtime-mode env.
  // Execute the actual installed Node fixture rather than opening Electron UI.
  const executable = process.versions.electron
    ? (process.env.PATH ?? '')
        .split(delimiter)
        .map((directory) => join(directory, process.platform === 'win32' ? 'node.exe' : 'node'))
        .find(existsSync)
    : process.execPath;
  if (!executable) throw new Error('controlled-node-cli-fixture-missing');
  f.selection.connection = { backend: 'semif', executable, modelPath };
  f.config.keys[0].decision = f.selection.connection;
  f.request.backend = 'semif';
  f.request.modelRevision = 'fixture-revision';
  f.options.privateRoot = join(root, 'private');
  f.options.qualification = {
    provenance: 'synthetic-cli-contract-only',
    rubricVersion: f.request.rubricVersion,
    registeredFacts: { provenance: 'controlled-cli-zero-output-contract', zeroOutputTokens: true },
    adapterVersion: f.request.adapterVersion,
    modelRevision: f.request.modelRevision,
    parseOptions: { selectSemifChoice: (_vector, question) => question.choices[0] },
    semif: {
      device: 'cpu',
      dtype: 'float32',
      maxTokens: 512,
      prefixArgs: [script, '--fixture-mode', mode, '--fixture-marker', marker],
    },
  };
  return { ...f, root, marker };
}
describe('native SemIf — real controlled CLI fixture, no model installed or invoked', () => {
  it('reads the output file rather than stdout and cleans private operation inputs', async () => {
    const f = await semifFixture();
    const result = await f.execute();
    expect(result.answers.map((answer) => answer.value)).toEqual(['S0', 'V0']);
    expect(result.usage).toEqual({ measurement: 'actual', inputTokens: 24 });
    expect(f.settlements[0]).toMatchObject({
      status: 'settled',
      usageFinal: true,
      usage: { input: 24, totalTokens: 24 },
      budgetActual: { tokens: 24 },
    });
    expect(await readdir(f.options.privateRoot!)).toEqual([]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: true,
      billableUsage: { measurement: 'actual', inputTokens: 24 },
    });
    expect(records[0]).not.toHaveProperty('outputTokens');
    expect(records[0].billableUsage).not.toHaveProperty('requests');
  });
  it('refuses nonzero exit even if a plausible complete output file was written', async () => {
    const f = await semifFixture('fail');
    await expect(f.execute()).rejects.toThrow('semif-process-incomplete');
    expect(f.settlements[0].status).toBe('unknown');
    expect(await readdir(f.options.privateRoot!)).toEqual([]);
  });
  it('requires explicit SemIf choice policy before launching', async () => {
    const f = await semifFixture();
    f.options.qualification = { ...f.options.qualification, parseOptions: {} };
    await expect(f.execute()).rejects.toThrow('qualified-semif-choice-policy-required');
    expect(f.admit).not.toHaveBeenCalled();
  });
  it('cancels its owned live CLI tree, confirms exit, and removes only its own private directory', async () => {
    const f = await semifFixture('wait');
    const pending = f.execute();
    const rejected = expect(pending).rejects.toThrow();
    let pids: { pid: number; child: number } | undefined;
    await vi.waitFor(
      async () => {
        pids = JSON.parse(await readFile(f.marker, 'utf8'));
      },
      { timeout: 15_000 },
    );
    f.abort.abort();
    await rejected;
    for (const pid of [pids!.pid, pids!.child]) expect(() => process.kill(pid, 0)).toThrow();
    expect(f.settlements[0].status).toBe('unknown');
    expect(await readdir(f.options.privateRoot!)).toEqual([]);
  }, 25_000);
});
