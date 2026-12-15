import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { ModelConfig, PiNativeOperationRef } from '@closure/shared-contracts';
import { setGenerationUsageSink, type GenerationCallRecord } from '@closure/model-protocols';
import { setTaskSlotResolver } from '@closure/desktop-agent';

const fixture = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../main/ipc/configIpc', () => ({ readModelConfigFromDisk: () => fixture.config }));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-cache-alias/1',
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
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';

const ref = { keyId: 'owned-cache-alias', modelId: 'finite-http-cache-model' };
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

type Mode = 'provider-error' | 'author-abort' | 'success';
type Attempt = {
  attempt_id: string;
  conversation_id: string;
  task_id: string;
  status: string;
  usage_json: string | null;
  outcome_json: string;
};
const variants = [
  { name: 'prompt_cache_hit_tokens', wire: { prompt_cache_hit_tokens: 3 }, cache: 3 },
  { name: 'top-level cached_tokens', wire: { cached_tokens: 3 }, cache: 3 },
  {
    name: 'nested explicit zero wins',
    wire: {
      prompt_tokens_details: { cached_tokens: 0 },
      prompt_cache_hit_tokens: 3,
      cached_tokens: 5,
    },
    cache: 0,
  },
  {
    name: 'first alias explicit zero wins',
    wire: { prompt_cache_hit_tokens: 0, cached_tokens: 3 },
    cache: 0,
  },
  {
    name: 'nested null uses first alias',
    wire: {
      prompt_tokens_details: { cached_tokens: null },
      prompt_cache_hit_tokens: 3,
      cached_tokens: 5,
    },
    cache: 3,
  },
  { name: 'unreported cache stays absent in observations', wire: {}, cache: undefined },
] as const;

async function scenario(
  mode: Mode,
  variant: { name: string; wire: object; cache: number | undefined },
) {
  expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
  expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
  const projectPath = mkdtempSync(join(tmpdir(), 'owned-cache-alias-'));
  projects.push(projectPath);
  const source = join(projectPath, 'material.txt');
  const original = 'exact owned material';
  writeFileSync(source, original);
  const dbPath = join(projectPath, '.closure/runtime/pi-durable.sqlite');
  const usage = { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13, ...variant.wire };
  const records: GenerationCallRecord[] = [];
  setGenerationUsageSink((record) => records.push(record));
  let actualObserver: NativePreparationContext['onUsage'];
  let originalHold: unknown;
  let serverError: unknown;
  const requests: Record<string, unknown>[] = [];
  const writes: Promise<void>[] = [];
  const realObserve = PiGatewayServices.prototype.observeModelAttemptUsageQueued;
  const observed = vi
    .spyOn(PiGatewayServices.prototype, 'observeModelAttemptUsageQueued')
    .mockImplementation(function (this: PiGatewayServices, ...args) {
      const write = realObserve.apply(this, args);
      writes.push(write);
      return write;
    });
  const server = createServer(async (request, response) => {
    try {
      expect(request.url).toBe('/v1/chat/completions');
      expect(request.headers.authorization).toBe('Bearer synthetic-cache-alias');
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      const db = new Database(dbPath, { readonly: true });
      try {
        const held = db
          .prepare("SELECT outcome_json FROM closure_pi_attempts WHERE status='dispatching'")
          .all() as { outcome_json: string }[];
        expect(held).toHaveLength(1);
        originalHold = JSON.parse(held[0].outcome_json).runBudget;
      } finally {
        db.close();
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        `data: ${JSON.stringify({
          id: 'owned-alias-response',
          model: ref.modelId,
          choices: [
            {
              index: 0,
              delta: { content: 'exact visible answer' },
              finish_reason: mode === 'success' ? 'stop' : null,
            },
          ],
          usage,
        })}\n\n`,
      );
      if (mode === 'success') response.end('data: [DONE]\n\n');
      else if (mode === 'provider-error')
        response.end(
          'data: {"error":{"message":"owned rejection","type":"invalid_request_error"}}\n\n',
        );
    } catch (error) {
      serverError = error;
      response.destroy();
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('owned server has no port');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const physicalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe(`${endpoint}/v1/chat/completions`);
    actualObserver = currentNativePreparationContext()?.onUsage;
    return physicalFetch(input, init);
  });
  fixture.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'Owned alias fixture',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'synthetic-cache-alias',
        models: [
          { id: ref.modelId, alias: 'Finite cache fixture', capability: 'text', enabled: true },
        ],
      },
    ],
  };
  setTaskSlotResolver(() => ({ ...ref }));
  const plan = (id: string) => (id === 'owned-cache-plan' ? { ceilingTokens: 10_000 } : undefined);
  const capture = captureNativeOperation(
    {
      projectPath,
      roles: { extraction: { slot: 'extraction', maxOutputTokens: 64 } },
      runPlan: { planId: 'owned-cache-plan' },
    },
    plan,
  );
  const gateway = createGatewayModels();
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'owned HTTP cache fixture',
    contextWindow: 512,
    maxOutputTokens: 64,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    resolveExternalModel: (selected) => resolveModel(selected),
    runBudgetPlans: { resolve: plan },
  });
  hosts.push(host);
  const controller = new AbortController();
  controllers.push(controller);
  let operation: PiNativeOperationRef | undefined;
  const result = await host.ports.runNativeOperationRoot!({
    projectPath,
    source: 'decon',
    invocationKey: `owned-cache:${variant.name}:${mode}`,
    attempt: 1,
    rootCallKey: 'extraction#1',
    role: 'extraction',
    systemPrompt: 'Read the exact material.',
    userContent: original,
    sourceRevisions: { material: original },
    capture,
    abort: controller.signal,
    validateSource: () => {
      if (readFileSync(source, 'utf8') !== original) throw new Error('owned source changed');
    },
    onOperationBound: (value) => {
      operation = value;
    },
    onDelta: () => {
      if (mode === 'author-abort')
        controller.abort(new DOMException('author Stop after usage', 'AbortError'));
    },
  }).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  expect(serverError).toBeUndefined();
  expect(operation).toBeDefined();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ model: ref.modelId, stream: true, max_tokens: 64 });
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    keyId: ref.keyId,
    modelId: ref.modelId,
    inputTokens: 8,
    outputTokens: 5,
    totalTokens: 13,
    success: mode === 'success',
  });
  if (variant.cache === undefined) expect(records[0]).not.toHaveProperty('cacheReadTokens');
  else expect(records[0].cacheReadTokens).toBe(variant.cache);
  const db = new Database(dbPath, { readonly: true });
  try {
    const physical = db
      .prepare(
        "SELECT attempt_id,conversation_id,task_id,status,usage_json,outcome_json FROM closure_pi_attempts WHERE status!='denied' ORDER BY rowid",
      )
      .all() as Attempt[];
    expect(physical).toHaveLength(1);
    const attempt = physical[0];
    const hold = JSON.parse(attempt.outcome_json).runBudget;
    const nativeUsage = JSON.parse(attempt.usage_json ?? 'null');
    expect(nativeUsage).toMatchObject({
      input: 8 - (variant.cache ?? 0),
      output: 5,
      totalTokens: 13,
    });
    if (variant.cache === undefined && mode !== 'success')
      expect(nativeUsage).not.toHaveProperty('cacheRead');
    else expect(nativeUsage.cacheRead).toBe(variant.cache ?? 0); // Trusted SDK success retains its existing complete Usage convention.
    expect(hold).toMatchObject({ ceilingTokens: 10_000, reservedTokens: 576 });
    const projected = await host.ports.readNativeOperationUsage!({ operation: operation! });
    const attempts = projected.byCallKey.flatMap((group) => group.attempts);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ attemptId: attempt.attempt_id, taskId: attempt.task_id });
    expect(projected).toMatchObject({ calls: 1, totalTokens: 13 });
    if (mode === 'success') {
      expect(result).toHaveProperty('value');
      expect(attempt.status).toBe('settled');
      expect(hold.settledTokens).toBe(13);
      expect(projected).toMatchObject({ heldTokens: 0, hasUnknown: false });
    } else {
      expect(result).toHaveProperty('error');
      expect(attempt.status).toBe(mode === 'author-abort' ? 'aborted' : 'unknown');
      expect(hold).toEqual(originalHold);
      expect(hold.settledTokens).toBeUndefined();
      expect(projected).toMatchObject({ heldTokens: 0, hasUnknown: true });
      expect(attempts[0]).toMatchObject({ reservedTokens: 576, heldTokens: 0 });
    }
    const observations = observed.mock.calls.map((args) => args[2]);
    expect(observations.length).toBeGreaterThan(0);
    for (const snapshot of observations) {
      if (variant.cache === undefined) expect(snapshot).not.toHaveProperty('cacheRead');
      else expect(snapshot.cacheRead).toBe(variant.cache);
    }
    const before = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
    const count = writes.length;
    expect(actualObserver).toBeTypeOf('function');
    const late = {
      promptTokens: 8,
      completionTokens: 5,
      totalTokens: 13,
      ...(variant.cache === undefined ? {} : { cacheReadTokens: variant.cache }),
    };
    actualObserver!(late);
    actualObserver!(late);
    if (mode === 'success')
      actualObserver!({ promptTokens: 999, completionTokens: 999, totalTokens: 1998 });
    await vi.waitFor(() => expect(writes.length).toBe(count + (mode === 'success' ? 3 : 2)));
    await Promise.all(writes);
    expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(records).toHaveLength(1);
    console.info(
      'OWNED_CACHE_ALIAS_PROOF',
      JSON.stringify({
        mode,
        variant: variant.name,
        attempt,
        projected,
        physicalRequests: requests.length,
      }),
    );
  } finally {
    db.close();
  }
}

describe('actual native HTTP cache-read alias accounting', () => {
  for (const variant of variants) {
    it.each(['provider-error', 'author-abort', 'success'] as const)(
      `${variant.name}: %s keeps the original request and hold truthful`,
      async (mode) => scenario(mode, variant),
    );
  }
  it.each(['provider-error', 'author-abort'] as const)(
    'invalid preferred cache field: %s omits the invalid field rather than falling through or inventing zero',
    async (mode) => {
      await scenario(mode, {
        name: 'invalid preferred field',
        wire: { prompt_tokens_details: { cached_tokens: 'invalid' }, prompt_cache_hit_tokens: 3 },
        cache: undefined,
      });
    },
  );
});
