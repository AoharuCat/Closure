import { createServer } from 'node:http';
import '../../main/ipc/modelGatewayIpc';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Json,
  ModelConfig,
  ModelRetryStatusEvent,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { INVOCATION_CARRIER_KEY } from '@closure/shared-contracts/server';
import { setGenerationUsageSink } from '@closure/model-protocols';
const fixture = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'synthetic-location-retry-fixture',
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

import { _resetBreakerForTest } from '@closure/shell-core/ipc/circuitBreaker';
import {
  _setGatewayRetryPolicyForTest,
  runWithModelRetryObserver,
} from '@closure/shell-core/model/modelRetryContext';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  PiGatewayServices,
  type ModelAttemptSettlement,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { wrapModelsForAdmission } from '@closure/pi-runtime-host/runtime/piDurable/models';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  PREPARATION_ORIGIN_MEMO,
  readNativePreparationFacts,
} from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  prepareNativeModelBudget,
  type NativeModelBudgetReceipt,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeModelBudget';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { PiCompactionTracker } from '@closure/pi-runtime-host/runtime/piDurable/compaction';
import { rmBestEffort } from './piDurableFixture';

const LOCATION_ERROR_BODY = JSON.stringify({
  error: {
    code: 400,
    status: 'FAILED_PRECONDITION',
    message: 'User location is not supported for the API use.',
  },
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  _setGatewayRetryPolicyForTest(null);
  setGenerationUsageSink(undefined);
  _resetBreakerForTest();
  while (cleanups.length) await cleanups.pop()!();
});

async function createNativeRetryFixture(options: {
  readonly respond: (
    callIndex: number,
    isStream: boolean,
  ) => { status: number; contentType: string; body: string };
  readonly enableMultiUnitHardCaps?: boolean;
}) {
  let httpCalls = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString()) as { stream?: boolean };
    httpCalls += 1;
    const reply = options.respond(httpCalls, parsed.stream === true);
    res.writeHead(reply.status, { 'content-type': reply.contentType });
    res.end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('fixture-server-address');

  const projectPath = mkdtempSync(join(tmpdir(), 'closure-native-loc-retry-'));
  const db = BetterSqliteAdapter.open(join(projectPath, 'pi-durable.sqlite'));
  cleanups.push(async () => {
    db.close();
    rmBestEffort(projectPath);
  });

  const actor = 'TEST-author';
  const requestId = 'req-native-loc-1';
  const providerId = 'loc_http';
  const modelId = 'gemini-test';

  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 1000);
    tx.execSync(`CREATE TABLE tasks(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL);
      CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL);
      CREATE TABLE submissions(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL);`);
  });

  const ownerScope = {
    kind: 'project' as const,
    projectPath,
    workId: 'w-loc',
    registryId: 'r-loc',
  };
  const authority = new ClosurePiAuthority(db, {
    defaultActor: actor,
    defaultProjectPath: projectPath,
    defaultOwnerScope: ownerScope,
  });
  const hardLimits = {
    version: 1 as const,
    provenance: 'TEST-hard-limits',
    contextWindow: 100_000,
    maxOutputTokens: 4096,
  };
  const block: PiRunBudgetBindingBlock = {
    version: 1,
    budgetRef: 'budget-loc-retry',
    unit: 'total-tokens',
    ceilingTokens: 1_000_000,
    source: 'ordinary-run-plan',
    sourceRef: 'plan-loc-retry',
    boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    ...(options.enableMultiUnitHardCaps
      ? {
          multiUnit: {
            version: 1,
            rootOperationId: 'root-loc-1',
            operationId: 'op-loc-1',
            cancelGeneration: 0,
            limits: { tokens: 1000, billableRequests: 10, moneyMicros: { USD: 10_000 } },
          },
        }
      : {}),
  };
  authority.setAuthority({
    scope: 'conversation',
    scopeId: '11',
    actor,
    projectPath,
    ownerScope,
    model: { provider: providerId, modelId },
    revisions: {
      'closure.turn-controls': JSON.stringify({
        version: 1,
        budgetRef: block.budgetRef,
        validatedBound: hardLimits,
      }),
    },
  });
  const verdict = db.transactionSync((tx) =>
    authority.adjudicateInTx(tx, 'conversation', '11', {
      actor,
      expectedProjectPath: projectPath,
    }),
  );
  if (!verdict.ok) throw new Error(`authority-refused:${verdict.code}`);

  const bindingJson = JSON.stringify({
    conversationId: '11',
    requestId,
    authority: verdict.binding,
    runBudget: block,
  });
  const userEntry = {
    id: 20,
    conversationId: 11,
    kind: 'pi.user',
    model: [{ role: 'user', content: 'hello' }],
  };
  db.transactionSync((tx) => {
    tx.runSync(
      'INSERT INTO closure_pi_bindings (conversation_id,request_id,binding_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?)',
      '11',
      requestId,
      bindingJson,
      canonicalJsonHash(JSON.parse(bindingJson) as Json),
      1000,
    );
    tx.runSync(
      'INSERT INTO submissions VALUES (?,?,?,?)',
      16,
      11,
      requestId,
      JSON.stringify({
        id: 16,
        conversationId: 11,
        requestId,
        type: 'input',
        status: 'placed',
        entry: 20,
      }),
    );
    tx.runSync('INSERT INTO entries VALUES (?,?,?)', 20, 11, JSON.stringify(userEntry));
    tx.runSync(
      'INSERT INTO tasks VALUES (?,?,?)',
      18,
      11,
      JSON.stringify({
        id: 18,
        conversationId: 11,
        kind: 'pi.generation',
        abortRequested: false,
        state: { status: 'running', checkpoint: { phase: 'request', attempt: 1, cutoff: 20 } },
        memos: {
          [PREPARATION_ORIGIN_MEMO]: {
            version: 1,
            conversationId: 11,
            taskId: 18,
            requestId,
            submissionId: 16,
            inputEntryId: 20,
          },
        },
      }),
    );
  });

  fixture.config = {
    keys: [
      {
        id: providerId,
        name: 'Synthetic Location Retry HTTP',
        protocol: 'openai-compatible',
        apiKey: 'sk-synthetic',
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        models: [{ id: modelId, alias: 'Gemini Test', capability: 'text', enabled: true }],
      },
    ],
  };

  const receipt: NativeModelBudgetReceipt = {
    snapshot: {
      modelRef: { keyId: providerId, modelId },
      protocol: 'openai-compatible',
      connectionIdentity: 'frozen-loc-fixture',
      snapshotId: 'snap-loc-1',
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

  const services = new PiGatewayServices(db, {
    authority,
    actor,
    projectPath,
    expectedOwnerScope: ownerScope,
    attemptRunBudget: () => ({ kind: 'budget', binding: block }),
    ...(options.enableMultiUnitHardCaps
      ? {
          prepareModelBudgetInTx: () => ({
            ...structuredClone(receipt),
            envelope: prepareNativeModelBudget(receipt.snapshot, receipt.facts),
          }),
        }
      : {}),
  });

  const arcRecordedAttemptIds: string[] = [];
  const seenArcAttempts = new Set<string>();

  vi.spyOn(services, 'assertModelPreparationCurrent').mockImplementation(async (witness) => {
    db.transactionSync((tx) => {
      readNativePreparationFacts(tx, { witness, authority, actor, projectPath });
    });
  });
  vi.spyOn(services, 'recordArcHttpInput').mockImplementation(async (witness) => {
    if (seenArcAttempts.has(witness.attemptId)) {
      throw new Error('native-arc: physical-attempt-reused');
    }
    seenArcAttempts.add(witness.attemptId);
    arcRecordedAttemptIds.push(witness.attemptId);
  });

  const compactionEvents: string[] = [];
  const compactionTracker = {
    noteSummaryAttempt: (_conv: string, _task: string, _fk: string, attemptId: string) => {
      compactionEvents.push(`bind:${attemptId}`);
    },
    releaseAttempt: (_conv: string, attemptId: string) => {
      compactionEvents.push(`release:${attemptId}`);
    },
    findStaging: () => undefined,
  } as unknown as PiCompactionTracker;

  const gateway = createGatewayModels();
  gateway.ensureModel({ keyId: providerId, modelId, protocol: 'openai-compatible' });
  gateway.setModelHardLimits(providerId, modelId, hardLimits);
  const wrapped = wrapModelsForAdmission(gateway.models, services, compactionTracker);
  const model = wrapped.getModel(providerId, modelId)!;

  return {
    db,
    authority,
    actor,
    projectPath,
    services,
    wrapped,
    model,
    providerId,
    modelId,
    receipt,
    getHttpCalls: () => httpCalls,
    arcRecordedAttemptIds,
    compactionEvents,
    readAttempts: () =>
      db.transactionSync((tx) =>
        tx.allSync<{
          attempt_id: string;
          status: string;
          carrier_attempt: number;
          outcome_json: string | null;
        }>(
          'SELECT attempt_id, status, carrier_attempt, outcome_json FROM closure_pi_attempts ORDER BY rowid',
        ),
      ),
  };
}

function sseOkBody(text: string): string {
  return (
    `data: ${JSON.stringify({
      id: 'sse-1',
      model: 'gemini-test',
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: 'sse-1',
      model: 'gemini-test',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })}\n\n` +
    'data: [DONE]\n\n'
  );
}

describe('Native pi-durable admission-layer location-unsupported retry (per-attempt isolation)', () => {
  it('(a) streamSimple retries HTTP 400 location-unsupported with real SQLite + distinct attemptIds/Arc rows and emits single start + ModelRetryStatusEvent', async () => {
    const delays: number[] = [];
    const retryEvents: ModelRetryStatusEvent[] = [];
    _setGatewayRetryPolicyForTest({
      delaysMs: [0, 10, 20],
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const f = await createNativeRetryFixture({
      respond: (call) =>
        call <= 2
          ? { status: 400, contentType: 'application/json', body: LOCATION_ERROR_BODY }
          : { status: 200, contentType: 'text/event-stream', body: sseOkBody('Recovered cleanly') },
    });

    const stream = runWithModelRetryObserver(
      { scope: 'chat', targetId: 'native-stream-1', onRetry: (e) => retryEvents.push(e) },
      () =>
        f.wrapped.streamSimple(
          f.model,
          { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
          {
            metadata: {
              [INVOCATION_CARRIER_KEY]: {
                conversationId: 11,
                task: 18,
                phase: 'generation',
                attempt: 1,
                cutoff: 20,
                model: { provider: f.providerId, modelId: f.modelId },
              },
            },
          },
        ),
    );

    const eventTypes: string[] = [];
    let finalText = '';
    for await (const ev of stream) {
      eventTypes.push(ev.type);
      if (ev.type === 'done') {
        finalText = ev.message.content
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('');
      }
    }

    expect(finalText).toBe('Recovered cleanly');
    expect(f.getHttpCalls()).toBe(3);
    expect(delays).toEqual([0, 10]);
    expect(retryEvents).toHaveLength(2);
    expect(retryEvents[0]).toMatchObject({ attempt: 1, maxRetries: 3, reasonCode: 'acp-network' });
    expect(eventTypes.filter((t) => t === 'start')).toHaveLength(1);
    expect(eventTypes.at(-1)).toBe('done');

    const rows = f.readAttempts();
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.attempt_id)).size).toBe(3);
    expect(rows.map((r) => r.status)).toEqual(['unknown', 'unknown', 'settled']);
    expect(new Set(f.arcRecordedAttemptIds).size).toBe(3);
  });

  it('(a2) allocates a fresh createNativePhysicalCallAccounting instance per retry (zero physical-attempt-reuse / physical-record-reuse)', async () => {
    _setGatewayRetryPolicyForTest({ delaysMs: [0, 5], sleep: async () => {} });

    const f = await createNativeRetryFixture({
      respond: (call) =>
        call <= 2
          ? { status: 400, contentType: 'application/json', body: LOCATION_ERROR_BODY }
          : { status: 200, contentType: 'text/event-stream', body: sseOkBody('Billed clean') },
    });

    let seq = 0;
    const admittedIds: string[] = [];
    const accountingIds: string[] = [];
    const settlements: Array<{ attemptId: string; outcome: ModelAttemptSettlement }> = [];
    const contractServices = {
      beginModelAttempt: () => {
        seq += 1;
        const attemptId = `phys-attempt-${seq}`;
        admittedIds.push(attemptId);
        return { attemptId };
      },
      markAttemptDispatching: () => {},
      nativeModelBudgetReceipt: async (attemptId: string) => {
        accountingIds.push(attemptId);
        return structuredClone(f.receipt);
      },
      nativePreparationFlags: async () => ({ supportsImagePreparation: false }),
      prepareChatgptPlanAttempt: async () => undefined,
      assertNativeSourceCurrent: async () => undefined,
      assertModelPreparationCurrent: async () => undefined,
      observeModelAttemptUsageQueued: async () => undefined,
      recordArcHttpInput: async () => undefined,
      recordToolImageDeliveries: async () => undefined,
      settleModelAttempt: (attemptId: string, outcome: ModelAttemptSettlement) => {
        settlements.push({ attemptId, outcome });
      },
      markUnknownPresent: () => {},
      clearUnknownPresent: () => {},
      preparationProjectPath: f.projectPath,
    } as unknown as PiGatewayServices;

    const gateway = createGatewayModels();
    gateway.ensureModel({ keyId: f.providerId, modelId: f.modelId, protocol: 'openai-compatible' });
    const wrapped = wrapModelsForAdmission(gateway.models, contractServices);
    const model = wrapped.getModel(f.providerId, f.modelId)!;

    const stream = wrapped.streamSimple(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      {
        metadata: {
          [INVOCATION_CARRIER_KEY]: {
            conversationId: 11,
            task: 18,
            phase: 'generation',
            attempt: 1,
            cutoff: 20,
            model: { provider: f.providerId, modelId: f.modelId },
          },
        },
      },
    );

    let text = '';
    for await (const ev of stream) {
      if (ev.type === 'done') {
        text = ev.message.content
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('');
      }
    }

    expect(text).toBe('Billed clean');
    expect(admittedIds).toEqual(['phys-attempt-1', 'phys-attempt-2', 'phys-attempt-3']);
    expect(accountingIds).toEqual(['phys-attempt-1', 'phys-attempt-2', 'phys-attempt-3']);
    expect(settlements.map((s) => s.outcome.status)).toEqual(['unknown', 'unknown', 'settled']);
    expect(settlements[2]!.outcome.budgetActual).toEqual({ tokens: 15, decisions: 0 });
    expect(settlements[2]!.outcome.priceCalculated).toBeDefined();
  });

  it('(b) completeSimple (including compaction-summary bind/release) retries location-unsupported with independent attemptIds', async () => {
    _setGatewayRetryPolicyForTest({ delaysMs: [0, 5], sleep: async () => {} });

    const f = await createNativeRetryFixture({
      respond: (call) =>
        call <= 2
          ? { status: 400, contentType: 'application/json', body: LOCATION_ERROR_BODY }
          : {
              status: 200,
              contentType: 'text/event-stream',
              body: sseOkBody('Compacted summary.'),
            },
    });
    vi.spyOn(f.services, 'prepareCompactionSummary').mockResolvedValue(async () => {});

    const message = await f.wrapped.completeSimple(
      f.model,
      { messages: [{ role: 'user', content: 'summarize', timestamp: 1 }] },
      {
        metadata: {
          [INVOCATION_CARRIER_KEY]: {
            conversationId: 11,
            task: 18,
            phase: 'compaction-summary',
            attempt: 1,
            firstKept: 20,
            model: { provider: f.providerId, modelId: f.modelId },
          },
        },
      },
    );

    expect(message.stopReason).toBe('stop');
    expect(f.getHttpCalls()).toBe(3);
    const rows = f.readAttempts();
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.attempt_id)).size).toBe(3);
    expect(rows.map((r) => r.status)).toEqual(['unknown', 'unknown', 'settled']);
    expect(f.compactionEvents).toEqual([
      `bind:${rows[0]!.attempt_id}`,
      `release:${rows[0]!.attempt_id}`,
      `bind:${rows[1]!.attempt_id}`,
      `release:${rows[1]!.attempt_id}`,
      `bind:${rows[2]!.attempt_id}`,
    ]);
  });

  it('(c) preserves original location-unsupported error on exhaustion without overwriting with internal error codes', async () => {
    _setGatewayRetryPolicyForTest({ delaysMs: [0, 5], sleep: async () => {} });

    const f = await createNativeRetryFixture({
      respond: () => ({ status: 400, contentType: 'application/json', body: LOCATION_ERROR_BODY }),
    });

    const stream = f.wrapped.streamSimple(
      f.model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      {
        metadata: {
          [INVOCATION_CARRIER_KEY]: {
            conversationId: 11,
            task: 18,
            phase: 'generation',
            attempt: 1,
            cutoff: 20,
            model: { provider: f.providerId, modelId: f.modelId },
          },
        },
      },
    );

    let terminalError = '';
    for await (const ev of stream) {
      if (ev.type === 'error') terminalError = ev.error.errorMessage ?? '';
    }

    expect(f.getHttpCalls()).toBe(3);
    expect(terminalError).toContain('User location is not supported for the API use');
    expect(terminalError).not.toContain('physical-attempt-reuse');
    expect(terminalError).not.toContain('other-attempt-unsettled');
    const rows = f.readAttempts();
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.status)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('(d) executes 0 admission-layer retries on HTTP 503 (owned exclusively by pi-durable, zero stacking) and still refuses non-location unsettled priors', async () => {
    const retryEvents: ModelRetryStatusEvent[] = [];
    _setGatewayRetryPolicyForTest({ delaysMs: [0, 5], sleep: async () => {} });

    const f = await createNativeRetryFixture({
      respond: () => ({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'service unavailable' } }),
      }),
    });

    const stream = runWithModelRetryObserver(
      { scope: 'chat', targetId: 'native-503', onRetry: (e) => retryEvents.push(e) },
      () =>
        f.wrapped.streamSimple(
          f.model,
          { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
          {
            metadata: {
              [INVOCATION_CARRIER_KEY]: {
                conversationId: 11,
                task: 18,
                phase: 'generation',
                attempt: 1,
                cutoff: 20,
                model: { provider: f.providerId, modelId: f.modelId },
              },
            },
          },
        ),
    );

    for await (const _ev of stream) {
      /* drain */
    }
    expect(f.getHttpCalls()).toBe(1);
    expect(retryEvents).toHaveLength(0);

    // Negative security check: marking a second attempt dispatching after a 503 unknown prior on
    // the SAME ordinal MUST STILL fail closed with `native-preparation-other-attempt-unsettled`.
    const second = f.services.beginModelAttempt({
      conversationId: '11',
      task: '18',
      phase: 'generation',
      attempt: 1,
      cutoff: '20',
      model: { provider: f.providerId, modelId: f.modelId },
    });
    expect(() => f.services.markAttemptDispatching(second.attemptId)).toThrow(
      'native-preparation-other-attempt-unsettled',
    );
  });

  it('(e) honors real multiUnit explicit-hard-caps unknown-replay-refused denial on retry without extra I/O while preserving original location-unsupported error', async () => {
    _setGatewayRetryPolicyForTest({ delaysMs: [0, 5], sleep: async () => {} });

    const f = await createNativeRetryFixture({
      respond: () => ({ status: 400, contentType: 'application/json', body: LOCATION_ERROR_BODY }),
      enableMultiUnitHardCaps: true,
    });

    const stream = f.wrapped.streamSimple(
      f.model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      {
        metadata: {
          [INVOCATION_CARRIER_KEY]: {
            conversationId: 11,
            task: 18,
            phase: 'generation',
            attempt: 1,
            cutoff: 20,
            model: { provider: f.providerId, modelId: f.modelId },
          },
        },
      },
    );

    const eventTypes: string[] = [];
    let terminalError = '';
    for await (const ev of stream) {
      eventTypes.push(ev.type);
      if (ev.type === 'error') terminalError = ev.error.errorMessage ?? '';
    }
    expect(f.getHttpCalls()).toBe(1);
    expect(eventTypes).toEqual(['start', 'error']);
    expect(terminalError).toContain('User location is not supported for the API use');
    expect(terminalError).not.toContain('unknown-replay-refused');
    expect(terminalError).not.toContain('physical-attempt-reuse');
    const rows = f.readAttempts();
    // Row 1 = original unknown attempt; Row 2 = real denied retry row in SQLite
    expect(rows.map((r) => r.status)).toEqual(['unknown', 'denied']);
  });

  it('(f) refuses missing nativeInputOrigin prior as other-attempt-unsettled and emits reason=aborted when aborted during backoff sleep', async () => {
    const f = await createNativeRetryFixture({
      respond: () => ({ status: 400, contentType: 'application/json', body: LOCATION_ERROR_BODY }),
    });

    // 1. Missing nativeInputOrigin on a prior unknown row MUST fail closed even with location-unsupported reason
    const first = f.services.beginModelAttempt({
      conversationId: '11',
      task: '18',
      phase: 'generation',
      attempt: 1,
      cutoff: '20',
      model: { provider: f.providerId, modelId: f.modelId },
    });
    f.services.settleModelAttempt(first.attemptId, {
      status: 'unknown',
      reason: 'HTTP 400: User location is not supported for the API use.',
    });
    // Strip nativeInputOrigin from persisted row to simulate an unverified/truncated historical unknown row
    f.db.transactionSync((tx) => {
      tx.runSync(
        "UPDATE closure_pi_attempts SET outcome_json = json_remove(outcome_json, '$.nativeInputOrigin') WHERE attempt_id = ?",
        first.attemptId,
      );
    });
    f.services.markUnknownPresent('11');
    const second = f.services.beginModelAttempt({
      conversationId: '11',
      task: '18',
      phase: 'generation',
      attempt: 1,
      cutoff: '20',
      model: { provider: f.providerId, modelId: f.modelId },
    });
    expect(() => f.services.markAttemptDispatching(second.attemptId)).toThrow(
      'native-preparation-other-attempt-unsettled',
    );

    // 2. Aborting signal during backoff sleep MUST emit reason='aborted' & stopReason='aborted' (not 'error')
    const f2 = await createNativeRetryFixture({
      respond: () => ({ status: 400, contentType: 'application/json', body: LOCATION_ERROR_BODY }),
    });
    const controller = new AbortController();
    _setGatewayRetryPolicyForTest({
      delaysMs: [500],
      sleep: (_ms, sig) =>
        new Promise((_resolve, reject) => {
          controller.abort(new DOMException('stopped by user', 'AbortError'));
          reject(sig?.reason ?? new DOMException('stopped by user', 'AbortError'));
        }),
    });
    const stream = f2.wrapped.streamSimple(
      f2.model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      {
        signal: controller.signal,
        metadata: {
          [INVOCATION_CARRIER_KEY]: {
            conversationId: 11,
            task: 18,
            phase: 'generation',
            attempt: 1,
            cutoff: 20,
            model: { provider: f2.providerId, modelId: f2.modelId },
          },
        },
      },
    );
    const events: Array<{ type: string; reason?: string; stopReason?: string }> = [];
    for await (const ev of stream) {
      events.push({
        type: ev.type,
        ...('reason' in ev ? { reason: String(ev.reason) } : {}),
        ...(ev.type === 'error' ? { stopReason: ev.error.stopReason } : {}),
      });
    }
    expect(f2.getHttpCalls()).toBe(1);
    expect(events.at(-1)).toEqual({ type: 'error', reason: 'aborted', stopReason: 'aborted' });
  });
});
