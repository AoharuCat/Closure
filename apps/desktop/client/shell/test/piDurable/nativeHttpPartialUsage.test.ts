import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { ModelConfig, PiNativeOperationRef } from '@closure/shared-contracts';
import { setGenerationUsageSink, type GenerationCallRecord } from '@closure/model-protocols';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';

const fixture = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../main/ipc/configIpc', () => ({ readModelConfigFromDisk: () => fixture.config }));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-native-http-usage/1',
}));
vi.mock('../../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '../../main/runtime/piDurable/nativeOperation';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import {
  currentNativePreparationContext,
  type NativePreparationContext,
} from '../../main/runtime/piDurable/nativePreparationWitness';
import { PiGatewayServices } from '../../main/runtime/piDurable/gatewayServices';
import { rmBestEffort } from './piDurableFixture';

const ref = { keyId: 'owned-http-usage', modelId: 'finite-http-model' };
const projects: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const servers: Server[] = [];
const controllers: AbortController[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0))
    controller.abort(new DOMException('fixture teardown', 'AbortError'));
  while (hosts.length) await hosts.pop()!.close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setTaskSlotResolver(undefined);
  setGenerationUsageSink(undefined);
  for (const project of projects.splice(0)) rmBestEffort(project);
});

type Attempt = {
  attempt_id: string;
  conversation_id: string;
  task_id: string;
  status: string;
  usage_json: string | null;
  outcome_json: string;
};
type Mode = 'peer-eof' | 'provider-error' | 'author-abort' | 'success';
type OriginCorruption = 'missing' | 'binding' | 'task' | 'model' | 'actor';

async function scenario(
  mode: Mode,
  options: { cacheWrite?: boolean; anthropic?: boolean; originCorruption?: OriginCorruption } = {},
) {
  expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
  expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
  const projectPath = mkdtempSync(join(tmpdir(), 'owned-native-http-usage-'));
  projects.push(projectPath);
  const source = join(projectPath, 'material.txt');
  const original = 'finite captured material';
  writeFileSync(source, original);
  const dbPath = join(projectPath, '.closure/runtime/pi-durable.sqlite');
  const totalTokens = options.anthropic ? 14 : 13;
  const promptTokens = options.anthropic ? 9 : 8;
  const reported = {
    prompt_tokens: 8,
    completion_tokens: 5,
    total_tokens: 13,
    prompt_tokens_details: {
      cached_tokens: 3,
      ...(options.cacheWrite ? { cache_write_tokens: 2 } : {}),
    },
    completion_tokens_details: { reasoning_tokens: 2 },
  };
  const nativeObserved = options.anthropic
    ? { input: 4, output: 5, totalTokens: 14, cacheRead: 3, cacheWrite: 2 }
    : {
        input: options.cacheWrite ? 3 : 5,
        output: 5,
        totalTokens: 13,
        cacheRead: 3,
        reasoning: 2,
        ...(options.cacheWrite ? { cacheWrite: 2 } : {}),
      };
  let originalHold: unknown;
  let actualObserver: NativePreparationContext['onUsage'];
  const writes: Promise<void>[] = [];
  const realObserve = PiGatewayServices.prototype.observeModelAttemptUsageQueued;
  const observe = vi
    .spyOn(PiGatewayServices.prototype, 'observeModelAttemptUsageQueued')
    .mockImplementation(function (this: PiGatewayServices, ...args) {
      const work = realObserve.apply(this, args);
      writes.push(work);
      return work;
    });
  const requests: Record<string, unknown>[] = [];
  let heldResponse: ServerResponse | undefined;
  let serverError: unknown;
  const frame = (delta: unknown, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: 'owned-response',
      model: ref.modelId,
      choices: [{ index: 0, delta, finish_reason }],
      usage: reported,
    })}\n\n`;
  const server = createServer(async (request, response) => {
    try {
      expect(request.url).toBe(
        options.anthropic ? '/v1/messages?beta=true' : '/v1/chat/completions',
      );
      expect(
        options.anthropic
          ? request.headers['x-api-key'] === 'synthetic-owned-http-usage'
          : request.headers.authorization === 'Bearer synthetic-owned-http-usage',
      ).toBe(true);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      const before = new Database(dbPath, { readonly: true });
      try {
        const held = before
          .prepare("SELECT outcome_json FROM closure_pi_attempts WHERE status='dispatching'")
          .all() as { outcome_json: string }[];
        expect(held).toHaveLength(1);
        originalHold = JSON.parse(held[0].outcome_json).runBudget;
      } finally {
        before.close();
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (options.anthropic) {
        const event = (type: string, data: unknown) =>
          `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
        response.end(
          event('message_start', {
            type: 'message_start',
            message: {
              id: 'owned-anthropic',
              type: 'message',
              role: 'assistant',
              content: [],
              model: ref.modelId,
              stop_reason: null,
              usage: {
                input_tokens: 4,
                output_tokens: 0,
                cache_read_input_tokens: 3,
                cache_creation_input_tokens: 2,
              },
            },
          }) +
            event('content_block_start', {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            }) +
            event('content_block_delta', {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'visible owned text' },
            }) +
            event('content_block_stop', { type: 'content_block_stop', index: 0 }) +
            event('message_delta', {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn', stop_sequence: null },
              usage: { output_tokens: 5 },
            }) +
            event('message_stop', { type: 'message_stop' }),
        );
        return;
      }
      response.write(frame({ content: 'visible owned text' }, mode === 'success' ? 'stop' : null));
      if (mode === 'success') response.end('data: [DONE]\n\n');
      else if (mode === 'provider-error')
        response.end(
          'data: {"error":{"message":"owned content rejected","type":"invalid_request_error"}}\n\n',
        );
      else if (mode === 'peer-eof')
        response.end('data: [DONE]\n\n'); // The native decoder must reject missing terminal finish_reason.
      else heldResponse = response;
    } catch (error) {
      serverError = error;
      response.destroy();
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('owned server missing port');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const physicalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe(
      `${endpoint}${options.anthropic ? '/v1/messages?beta=true' : '/v1/chat/completions'}`,
    );
    actualObserver = currentNativePreparationContext()?.onUsage;
    return physicalFetch(input, init);
  });
  fixture.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'Owned HTTP fixture',
        protocol: options.anthropic ? 'anthropic-compatible' : 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'synthetic-owned-http-usage',
        models: [
          { id: ref.modelId, alias: 'Finite owned HTTP', capability: 'text', enabled: true },
        ],
      },
    ],
  };
  setTaskSlotResolver(() => ({ ...ref }));
  const capture = captureNativeOperation(
    {
      projectPath,
      roles: { extraction: { slot: 'extraction', maxOutputTokens: 64 } },
      runPlan: { planId: 'owned-usage-plan' },
    },
    (planId) => (planId === 'owned-usage-plan' ? { ceilingTokens: 10_000 } : undefined),
  );
  const records: GenerationCallRecord[] = [];
  setGenerationUsageSink((record) => records.push(record));
  const gateway = createGatewayModels();
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'finite owned HTTP server',
    contextWindow: 512,
    maxOutputTokens: 64,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    resolveExternalModel: (selected) => resolveModel(selected),
    runBudgetPlans: {
      resolve: (planId) => (planId === 'owned-usage-plan' ? { ceilingTokens: 10_000 } : undefined),
    },
  });
  hosts.push(host);
  const controller = new AbortController();
  controllers.push(controller);
  let operation: PiNativeOperationRef | undefined;
  const result = await host.ports.runNativeOperationRoot!({
    projectPath,
    source: 'decon',
    invocationKey: `owned-material:${mode}`,
    attempt: 1,
    rootCallKey: 'extraction#1',
    role: 'extraction',
    systemPrompt: 'Read the exact finite material.',
    userContent: original,
    sourceRevisions: { material: original },
    capture,
    abort: controller.signal,
    validateSource: () => {
      if (readFileSync(source, 'utf8') !== original) throw new Error('owned material changed');
    },
    onOperationBound: (current) => {
      operation = current;
    },
    onDelta: () => {
      if (mode === 'author-abort')
        controller.abort(new DOMException('author Stop after reported usage', 'AbortError'));
    },
  }).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  heldResponse?.end();
  expect(serverError).toBeUndefined();
  const db = new Database(dbPath, { readonly: true });
  let attempts: Attempt[];
  try {
    attempts = db
      .prepare(
        'SELECT attempt_id,conversation_id,task_id,status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid',
      )
      .all() as Attempt[];
    expect(operation).toBeDefined();
    expect(
      db
        .prepare(
          'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=?',
        )
        .all(projectPath, operation!.sessionId),
    ).toEqual([{ conversation_id: attempts[0].conversation_id }]);
  } finally {
    db.close();
  }
  expect(
    requests,
    'error' in result ? String(result.error) : JSON.stringify(result.value),
  ).toHaveLength(1);
  expect(requests[0]).toMatchObject({ model: ref.modelId, stream: true, max_tokens: 64 });
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    keyId: ref.keyId,
    modelId: ref.modelId,
    inputTokens: promptTokens,
    outputTokens: 5,
    totalTokens,
    cacheReadTokens: 3,
    ...(options.anthropic ? {} : { thinkingTokens: 2 }),
    success: mode === 'success',
  });
  expect(records[0]).not.toHaveProperty('cacheWriteTokens'); // The unchanged machine-record schema has no cache-write field; native accounting below preserves it.
  const physicalAttempts = attempts.filter((attempt) => attempt.status !== 'denied');
  // Under observational budget (1f06a0fa), a peer-eof retry attempt is admitted and rejected before HTTP dispatch (usage_json: null, requests still 1).
  if (mode === 'peer-eof' && physicalAttempts.length === 2) {
    expect(physicalAttempts[1]).toMatchObject({ status: 'unknown', usage_json: null });
  } else {
    expect(physicalAttempts).toHaveLength(1);
  }
  for (const denied of attempts.filter((attempt) => attempt.status === 'denied'))
    expect(denied).toMatchObject({ usage_json: null, outcome_json: null });
  const attempt = physicalAttempts[0];
  const hold = JSON.parse(attempt.outcome_json).runBudget;
  expect(hold).toMatchObject({
    ceilingTokens: 10_000,
    reservedTokens: 576,
    bound: { source: 'validated-hard-model-limits', maxOutputTokens: 64, contextWindow: 512 },
  });
  expect(JSON.parse(attempt.usage_json ?? 'null')).toMatchObject(nativeObserved);
  const usage = await host.ports.readNativeOperationUsage!({ operation: operation! });
  const physical = usage.byCallKey.flatMap((group) => group.attempts);
  expect(physical).toHaveLength(physicalAttempts.length);
  expect(physical[0].attemptId).toBe(attempt.attempt_id);
  expect(physical[0].taskId).toBe(attempt.task_id);
  expect(usage).toMatchObject({ calls: physicalAttempts.length, totalTokens });
  if (mode === 'success') {
    expect(result).toHaveProperty('value');
    expect(attempt.status).toBe('settled');
    expect(hold.settledTokens).toBe(totalTokens);
    expect(usage).toMatchObject({ heldTokens: 0, hasUnknown: false, estimated: false });
  } else {
    expect(result).toHaveProperty('error');
    expect(attempt.status).toBe(mode === 'author-abort' ? 'aborted' : 'unknown');
    expect(hold.settledTokens).toBeUndefined();
    expect(hold.observedTokens).toBeUndefined();
    expect(hold).toEqual(originalHold);
    expect(usage).toMatchObject({
      heldTokens: 0,
      hasUnknown: true,
      estimated: true,
    });
    expect(physical[0]).toMatchObject({
      observedTokens: totalTokens,
      reservedTokens: 576,
      heldTokens: 0,
    });
  }
  expect(actualObserver).toBeTypeOf('function');
  const beforeLate = JSON.stringify(attempt);
  const observationsBeforeLate = observe.mock.calls.length;
  const late = {
    promptTokens,
    completionTokens: 5,
    totalTokens,
    cacheReadTokens: 3,
    ...(options.anthropic ? {} : { thinkingTokens: 2 }),
    ...(options.cacheWrite || options.anthropic ? { cacheWriteTokens: 2 } : {}),
  };
  actualObserver!(late);
  actualObserver!(late); // Duplicate/late real observations do not add fees or release holds.
  if (mode === 'success')
    actualObserver!({ promptTokens: 999, completionTokens: 999, totalTokens: 1998 }); // A faulty late callback cannot overwrite final truth.
  await vi.waitFor(() =>
    expect(observe).toHaveBeenCalledTimes(observationsBeforeLate + (mode === 'success' ? 3 : 2)),
  );
  await Promise.all(writes);
  const after = new Database(dbPath, { readonly: true });
  try {
    expect(
      JSON.stringify(
        after
          .prepare(
            'SELECT attempt_id,conversation_id,task_id,status,usage_json,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
          )
          .get(attempt.attempt_id),
      ),
    ).toBe(beforeLate);
  } finally {
    after.close();
  }
  expect(observe).toHaveBeenCalled();
  expect(requests).toHaveLength(1);
  expect(records).toHaveLength(1);
  if (options.originCorruption) {
    const corrupt = new Database(dbPath);
    let corruptRows: unknown;
    try {
      const facts = JSON.parse(attempt.outcome_json);
      if (options.originCorruption === 'missing') delete facts.nativeInputOrigin;
      if (options.originCorruption === 'binding')
        facts.nativeInputOrigin.bindingHash = '0'.repeat(64);
      if (options.originCorruption === 'task')
        facts.nativeInputOrigin.taskId = `${attempt.task_id}-foreign`;
      corrupt
        .prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?')
        .run(JSON.stringify(facts), attempt.attempt_id);
      if (options.originCorruption === 'model')
        corrupt
          .prepare("UPDATE closure_pi_attempts SET model_id='foreign-model' WHERE attempt_id=?")
          .run(attempt.attempt_id);
      if (options.originCorruption === 'actor')
        corrupt
          .prepare("UPDATE closure_pi_attempts SET actor='foreign-actor' WHERE attempt_id=?")
          .run(attempt.attempt_id);
      corruptRows = corrupt.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
    } finally {
      corrupt.close();
    }
    await expect(host.ports.readNativeOperationUsage!({ operation: operation! })).rejects.toThrow(
      options.originCorruption === 'actor'
        ? 'native-operation-usage-attempt-actor-or-task-unsupported'
        : /native-operation-usage-(original-task-unmappable|physical-origin-(corrupt|mismatch))/,
    );
    const unchanged = new Database(dbPath, { readonly: true });
    try {
      expect(unchanged.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(
        corruptRows,
      );
    } finally {
      unchanged.close();
    }
    expect(requests).toHaveLength(1);
    expect(records).toHaveLength(1);
  }
}

describe('ordinary native HTTP observations on the original physical attempt', () => {
  it.each(['peer-eof', 'provider-error', 'author-abort', 'success'] as const)(
    '%s preserves actual usage without settling uncertain consumption or sending a successor',
    async (mode) => {
      await scenario(mode);
    },
  );
  it('preserves actually reported OpenAI cache-write observations without adding them to total again', async () => {
    await scenario('provider-error', { cacheWrite: true });
  });
  it('preserves actually reported Anthropic input/cache-write/read in the same Pi field convention as success', async () => {
    await scenario('success', { anthropic: true });
  });
  it.each(['missing', 'binding', 'task', 'model', 'actor'] as const)(
    'refuses %s terminal input-origin corruption without rewriting the old ledger or starting a new request',
    async (originCorruption) => {
      await scenario('provider-error', { originCorruption });
    },
  );
});
