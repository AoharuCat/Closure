// Consolidated M4 (nativeHttpCacheUsageAliases, nativeHttpCompactionUsage, nativeHttpPartialUsage):
// shared electron + configIpc + clientIdentity + logger mocks.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { ModelConfig, PiNativeOperationRef } from '@closure/shared-contracts';
import { setGenerationUsageSink, type GenerationCallRecord } from '@closure/model-protocols';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';

const fixture = vi.hoisted(() => ({
  config: undefined as ModelConfig | undefined,
  userAgent: 'owned-native-http-usage/1',
}));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => fixture.userAgent,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { handleGenerateTextStream, resolveModel } from '../../main/ipc/modelGatewayIpc';
import {
  currentNativeCarrierPreparationContext,
  currentNativePreparationContext,
  currentNativePreparationWitness,
  type NativePreparationContext,
} from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { PiCompactionTracker } from '@closure/pi-runtime-host/runtime/piDurable/compaction';
import { _setGatewayRetryPolicyForTest } from '@closure/shell-core/model/modelRetryContext';
import { rmBestEffort } from './piDurableFixture';

describe('nativeHttpCacheUsageAliases', () => {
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
    fixture.userAgent = 'owned-cache-alias/1';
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
        requests.push(
          JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        );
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
    const plan = (id: string) =>
      id === 'owned-cache-plan' ? { ceilingTokens: 10_000 } : undefined;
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
      else expect(nativeUsage.cacheRead).toBe(variant.cache ?? 0);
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
          wire: {
            prompt_tokens_details: { cached_tokens: 'invalid' },
            prompt_cache_hit_tokens: 3,
          },
          cache: undefined,
        });
      },
    );
  });
});

describe('nativeHttpCompactionUsage', () => {
  const ref = { keyId: 'owned-http-summary', modelId: 'finite-summary' };
  const seedRef = { ...ref, modelId: 'finite-seed' };
  const projects: string[] = [];
  const hosts: ClosureDialogueHost[] = [];
  const servers: Server[] = [];
  const controllers: AbortController[] = [];
  afterEach(async () => {
    _setGatewayRetryPolicyForTest(null);
    for (const controller of controllers.splice(0))
      controller.abort(new DOMException('owned teardown', 'AbortError'));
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

  type Mode = 'peer-eof' | 'provider-error' | 'author-abort' | 'timeout-retry' | 'success';
  type Fault =
    | 'missing-source'
    | 'foreign-capture'
    | 'changed-source'
    | 'foreign-attempt'
    | 'foreign-model'
    | 'foreign-actor'
    | 'foreign-budget'
    | 'changed-authority'
    | 'missing-staging'
    | 'invalid-tail'
    | 'summary-image';
  type Attempt = {
    attempt_id: string;
    conversation_id: string;
    task_id: string;
    phase: string;
    carrier_attempt: number;
    status: string;
    usage_json: string | null;
    outcome_json: string;
  };

  async function scenario(mode: Mode, fault?: Fault) {
    fixture.userAgent = 'owned-http-compaction/1';
    expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
    expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
    const projectPath = mkdtempSync(join(tmpdir(), 'owned-http-compaction-'));
    projects.push(projectPath);
    const source = join(projectPath, 'source.txt');
    const original = 'exact selected session source';
    writeFileSync(source, original);
    const dbPath = join(projectPath, '.closure/runtime/pi-durable.sqlite');
    const controller = new AbortController();
    controllers.push(controller);
    const records: GenerationCallRecord[] = [];
    setGenerationUsageSink((record) => records.push(record));
    const requests: { model: string; stream: boolean }[] = [];
    const physical: { attempt: Attempt; task: unknown; authority: unknown }[] = [];
    let observer: NativePreparationContext['onUsage'];
    const observedWrites: Promise<void>[] = [];
    const observe = PiGatewayServices.prototype.observeModelAttemptUsageQueued;
    vi.spyOn(PiGatewayServices.prototype, 'observeModelAttemptUsageQueued').mockImplementation(
      function (this: PiGatewayServices, ...args) {
        const pending = observe.apply(this, args);
        observedWrites.push(pending);
        return pending;
      },
    );
    let serverError: unknown;
    const usage = {
      prompt_tokens: 8,
      completion_tokens: 5,
      total_tokens: 13,
      prompt_tokens_details: { cached_tokens: 3 },
      completion_tokens_details: { reasoning_tokens: 2 },
    };
    const frame = (model: string, text: string, terminal: boolean) =>
      `data: ${JSON.stringify({
        id: 'owned-summary-response',
        model,
        choices: [{ index: 0, delta: { content: text }, finish_reason: terminal ? 'stop' : null }],
        usage,
      })}\n\n`;
    const server = createServer(async (request, response) => {
      try {
        expect(request.url).toBe('/v1/chat/completions');
        expect(request.headers.authorization).toBe('Bearer synthetic-owned-compaction');
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model: string;
          stream: boolean;
          max_tokens?: number;
          max_completion_tokens?: number;
        };
        requests.push({ model: body.model, stream: body.stream });
        const isSummary = body.model === ref.modelId;
        if (isSummary) {
          expect(body.max_tokens ?? body.max_completion_tokens).toBe(64);
          if (fault === 'changed-source') writeFileSync(source, 'a changed author-selected source');
          const db = new Database(dbPath, { readonly: true });
          try {
            const attempts = db
              .prepare(
                "SELECT attempt_id,conversation_id,task_id,phase,carrier_attempt,status,usage_json,outcome_json FROM closure_pi_attempts WHERE phase='compaction-summary' AND status='dispatching'",
              )
              .all() as Attempt[];
            expect(attempts).toHaveLength(1);
            physical.push({
              attempt: attempts[0],
              task: JSON.parse(
                (
                  db
                    .prepare('SELECT record FROM tasks WHERE id=?')
                    .get(Number(attempts[0].task_id)) as { record: string }
                ).record,
              ),
              authority: db
                .prepare(
                  "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
                )
                .get(attempts[0].conversation_id),
            });
          } finally {
            db.close();
          }
        }
        const summaryOrdinal = requests.filter((entry) => entry.model === ref.modelId).length;
        if (isSummary && mode === 'timeout-retry' && summaryOrdinal === 1) {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.flushHeaders();
          return;
        }
        if (!body.stream) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              id: 'owned-json-response',
              model: body.model,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'Owned complete summary' },
                  finish_reason: 'stop',
                },
              ],
              usage,
            }),
          );
          return;
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const complete = !isSummary || mode === 'success' || mode === 'timeout-retry';
        response.write(
          frame(
            body.model,
            isSummary ? 'Owned summary preserves the author decision.' : 'Owned seed answer',
            complete,
          ),
        );
        if (complete || mode === 'peer-eof') response.end('data: [DONE]\n\n');
        else if (mode === 'provider-error')
          response.end(
            'data: {"error":{"message":"owned invalid request","type":"invalid_request_error"}}\n\n',
          );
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
    const fetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(`${endpoint}/v1/chat/completions`);
      if (JSON.parse(String(init?.body)).model === ref.modelId)
        observer = currentNativeCarrierPreparationContext()?.onUsage;
      return fetch(input, init);
    });
    fixture.config = {
      keys: [
        {
          id: ref.keyId,
          name: 'Owned finite summary',
          protocol: 'openai-compatible',
          baseUrl: endpoint,
          apiKey: 'synthetic-owned-compaction',
          timeoutSeconds: 1,
          models: [ref.modelId, seedRef.modelId].map((id) => ({
            id,
            alias: id,
            capability: 'text' as const,
            enabled: true,
          })),
        },
      ],
    };
    setTaskSlotResolver(() => ({ ...ref }));
    const ceilingTokens = mode === 'timeout-retry' ? 900000 : 200100;
    const plan = (id: string) => (id === 'owned-summary-plan' ? { ceilingTokens } : undefined);
    const summarySignals: Array<{
      signal: AbortSignal | undefined;
      abortedAtDispatch: boolean | undefined;
    }> = [];
    const gateway = createGatewayModels({
      gatewayDispatch: (call) => {
        if (call.payload.ref.modelId === ref.modelId) {
          expect(currentNativePreparationContext()).toBeUndefined();
          expect(currentNativePreparationWitness()).toBeUndefined();
          const preparation = currentNativeCarrierPreparationContext();
          expect(preparation).toMatchObject({
            kind: 'compaction-summary',
            supportsImagePreparation: false,
            directVision: false,
          });
          expect(preparation && 'witness' in preparation).toBe(false);
          summarySignals.push({ signal: call.signal, abortedAtDispatch: call.signal?.aborted });
          if (
            fault === 'foreign-attempt' ||
            fault === 'foreign-model' ||
            fault === 'foreign-actor'
          ) {
            const corrupt = new Database(dbPath);
            try {
              const column =
                fault === 'foreign-attempt'
                  ? 'task_id'
                  : fault === 'foreign-model'
                    ? 'model_id'
                    : 'actor';
              corrupt
                .prepare(
                  `UPDATE closure_pi_attempts SET ${column}=? WHERE phase='compaction-summary' AND status='dispatching'`,
                )
                .run('foreign-owned-fixture');
            } finally {
              corrupt.close();
            }
          }
          if (fault === 'foreign-budget' || fault === 'changed-authority') {
            const corrupt = new Database(dbPath);
            try {
              const row = corrupt
                .prepare(
                  "SELECT attempt_id,conversation_id,outcome_json FROM closure_pi_attempts WHERE phase='compaction-summary' AND status='dispatching'",
                )
                .get() as Attempt;
              if (fault === 'changed-authority')
                corrupt
                  .prepare(
                    "UPDATE closure_pi_authority SET input_revision=input_revision+1 WHERE scope='conversation' AND scope_id=?",
                  )
                  .run(row.conversation_id);
              else {
                const facts = JSON.parse(row.outcome_json);
                facts.runBudget.budgetRef = 'foreign-owned-budget';
                corrupt
                  .prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?')
                  .run(JSON.stringify(facts), row.attempt_id);
              }
            } finally {
              corrupt.close();
            }
          }
          if (fault === 'summary-image')
            call.native.context.messages.push({
              role: 'user',
              timestamp: 1,
              content: [
                {
                  type: 'image',
                  data: Buffer.from('no image authority').toString('base64'),
                  mimeType: 'image/png',
                },
              ],
            });
        }
        return handleGenerateTextStream(
          call.payload,
          call.signal,
          (delta) => {
            call.onDelta?.(delta);
            if (
              call.payload.ref.modelId === ref.modelId &&
              mode === 'author-abort' &&
              delta.type === 'text'
            ) {
              controller.abort(
                new DOMException('author Stop after actual partial output', 'AbortError'),
              );
            }
          },
          call.onFallback,
          call.native,
        );
      },
    });
    for (const model of [ref, seedRef])
      gateway.setModelHardLimits(model.keyId, model.modelId, {
        version: 1,
        provenance: 'owned strict HTTP summary bound',
        contextWindow: 200000,
        maxOutputTokens: 64,
      });
    _setGatewayRetryPolicyForTest({ delaysMs: [10, 10] });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: (selected) => resolveModel(selected),
      runBudgetPlans: { resolve: plan },
    });
    hosts.push(host);
    const sessionId = `owned-summary-${mode}`;
    const history = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `Original author source ${index}: ` + 'brass clock decision '.repeat(500),
    }));
    const seeded = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId,
        requestId: 'owned-seed',
        modelRef: seedRef,
        userContent: 'Keep the original decision.',
        history,
        runPlan: { planId: 'owned-summary-plan' },
        permissionMode: 'readonly',
        tools: [],
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => {
        throw new Error('no tools');
      },
    );
    expect(seeded.status, JSON.stringify(seeded)).toBe('completed');
    expect(requests).toEqual([{ model: seedRef.modelId, stream: true }]);
    const seededDb = new Database(dbPath, { readonly: true });
    try {
      expect(
        seededDb
          .prepare(
            "SELECT COUNT(*) AS count FROM closure_pi_attempts WHERE phase='compaction-summary'",
          )
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      seededDb.close();
    }
    const capture = captureNativeOperation(
      {
        projectPath,
        roles: {
          contextSummary: { slot: 'extraction', maxOutputTokens: 64, permissionMode: 'readonly' },
        },
        runPlan: { planId: 'owned-summary-plan' },
      },
      plan,
    );
    const before = new Database(dbPath, { readonly: true });
    let seedAttempts: unknown;
    try {
      seedAttempts = before.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
    } finally {
      before.close();
    }
    let selectedCapture = capture;
    if (fault === 'foreign-capture') {
      const foreignProject = mkdtempSync(join(tmpdir(), 'owned-foreign-compaction-'));
      projects.push(foreignProject);
      selectedCapture = captureNativeOperation(
        {
          projectPath: foreignProject,
          roles: { contextSummary: { slot: 'extraction', maxOutputTokens: 64 } },
          runPlan: { planId: 'owned-summary-plan' },
        },
        plan,
      );
    }
    if (fault === 'missing-source') unlinkSync(source);
    if (fault === 'missing-staging' || fault === 'invalid-tail') {
      const note = PiCompactionTracker.prototype.noteSummaryAttempt;
      vi.spyOn(PiCompactionTracker.prototype, 'noteSummaryAttempt').mockImplementation(function (
        this: PiCompactionTracker,
        ...args
      ) {
        note.apply(this, args);
        if (fault === 'missing-staging')
          this.consumeMatched(
            this.pending(args[0]).map((staging) => ({ conversationId: args[0], staging })),
          );
        else {
          const corrupt = new Database(dbPath);
          try {
            const record = JSON.parse(
              (
                corrupt.prepare('SELECT record FROM tasks WHERE id=?').get(Number(args[1])) as {
                  record: string;
                }
              ).record,
            );
            record.state.checkpoint.tail = 0;
            corrupt
              .prepare('UPDATE tasks SET record=? WHERE id=?')
              .run(JSON.stringify(record), Number(args[1]));
          } finally {
            corrupt.close();
          }
        }
      });
    }
    const result = await host.ports.runNativeSessionCompaction!({
      projectPath,
      sessionId,
      requestId: `owned-compact-${mode}`,
      capture: selectedCapture,
      instructions: 'Preserve the author decision.',
      sourceRevisions: { 'owned.source': original },
      abort: controller.signal,
      validateSource: () => {
        if (readFileSync(source, 'utf8') !== original)
          throw new Error('owned summary source changed');
      },
    }).catch((error: unknown) => ({
      status: 'error' as const,
      error: error instanceof Error ? error.message : String(error),
    }));
    expect(serverError).toBeUndefined();
    const db = new Database(dbPath, { readonly: true });
    try {
      const attempts = db
        .prepare(
          "SELECT attempt_id,conversation_id,task_id,phase,carrier_attempt,status,usage_json,outcome_json FROM closure_pi_attempts WHERE phase='compaction-summary' AND status!='denied' ORDER BY rowid",
        )
        .all() as Attempt[];
      const proof = {
        mode,
        fault,
        result,
        physical,
        attempts,
        requests,
        records: records.map((record) => ({
          modelId: record.modelId,
          success: record.success,
          totalTokens: record.totalTokens,
        })),
      };
      console.info('OWNED_COMPACTION_PROOF', JSON.stringify(proof));
      if (fault === 'foreign-budget') {
        expect(result.status).toBe('completed');
        return;
      }
      if (fault && fault !== 'changed-source') {
        expect(result.status).toBe('error');
        expect(physical).toEqual([]);
        expect(requests).toEqual([{ model: seedRef.modelId, stream: true }]);
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='pi.compaction'",
            )
            .get(),
        ).toEqual({ count: 0 });
        expect(
          db
            .prepare(
              "SELECT * FROM closure_pi_attempts WHERE phase!='compaction-summary' ORDER BY rowid",
            )
            .all(),
        ).toEqual(seedAttempts);
        for (const attempt of attempts) {
          expect(attempt.status).toBe('unknown');
          expect(attempt.usage_json).toBeNull();
          expect(JSON.parse(attempt.outcome_json).runBudget.settledTokens).toBeUndefined();
        }
        if (fault === 'missing-source' || fault === 'foreign-capture') expect(attempts).toEqual([]);
        if (fault === 'summary-image')
          expect(JSON.stringify(result)).toContain('exact-preparation-unsupported');
        if (fault === 'missing-staging')
          expect(JSON.parse(attempts[0].outcome_json).reason).toContain('staging-unavailable');
        if (fault === 'invalid-tail')
          expect(JSON.parse(attempts[0].outcome_json).reason).toContain('task-mismatch');
        return;
      }
      expect(physical.length).toBeGreaterThan(0);
      if (mode === 'peer-eof' && !fault) {
        expect(attempts.length).toBeGreaterThanOrEqual(1);
        expect(result.status).toBe('error');
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='pi.compaction'",
            )
            .get(),
        ).toEqual({ count: 0 });
      } else {
        expect(attempts).toHaveLength(mode === 'timeout-retry' ? 2 : 1);
      }
      expect(requests.filter((entry) => entry.model === ref.modelId)).toEqual(
        Array.from({ length: attempts.length }, () => ({ model: ref.modelId, stream: true })),
      );
      expect(observer).toBeTypeOf('function');
      const first = attempts[0];
      const firstHold = JSON.parse(first.outcome_json).runBudget;
      const initialHold = JSON.parse(physical[0].attempt.outcome_json).runBudget;
      expect(physical[0].attempt.attempt_id).toBe(first.attempt_id);
      expect(first.phase).toBe('compaction-summary');
      if (mode === 'success' && !fault) {
        expect(result.status).toBe('completed');
        expect(first.status).toBe('settled');
        expect(firstHold.settledTokens).toBe(13);
      } else {
        expect(first.status).toBe(mode === 'author-abort' ? 'aborted' : 'unknown');
        expect(firstHold).toEqual(initialHold);
        expect(firstHold.settledTokens).toBeUndefined();
        if (mode === 'timeout-retry') {
          expect(result.status).toBe('completed');
          expect(attempts[1].status).toBe('settled');
          expect(JSON.parse(attempts[1].outcome_json).runBudget.budgetRef).toBe(
            initialHold.budgetRef,
          );
          expect(attempts[1].task_id).toBe(first.task_id);
          expect(attempts[1].carrier_attempt).toBe(first.carrier_attempt + 1);
        } else expect(result.status).not.toBe('completed');
      }
      if (fault === 'changed-source') {
        expect(JSON.parse(first.outcome_json).reason).toBe('owned summary source changed');
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='pi.compaction'",
            )
            .get(),
        ).toEqual({ count: 0 });
        expect(readFileSync(source, 'utf8')).toBe('a changed author-selected source');
      }
      if (mode === 'timeout-retry')
        expect(
          summarySignals.length === 2 &&
            summarySignals.every((entry) => entry.signal instanceof AbortSignal) &&
            summarySignals[1].abortedAtDispatch === false,
        ).toBe(true);
      if (mode === 'peer-eof' && !fault) {
        expect(attempts.every((row) => row.status === 'unknown')).toBe(true);
      }
      if (mode !== 'timeout-retry')
        expect(JSON.parse(first.usage_json ?? 'null')).toMatchObject({
          input: 5,
          output: 5,
          cacheRead: 3,
          reasoning: 2,
          totalTokens: 13,
        });
      const beforeLate = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
      observer!({
        promptTokens: 8,
        completionTokens: 5,
        cacheReadTokens: 3,
        thinkingTokens: 2,
        totalTokens: 13,
      });
      observer!({
        promptTokens: 8,
        completionTokens: 5,
        cacheReadTokens: 3,
        thinkingTokens: 2,
        totalTokens: 13,
      });
      await vi.waitFor(() => expect(observedWrites.length).toBeGreaterThan(1));
      await Promise.all(observedWrites);
      expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(
        beforeLate,
      );
    } finally {
      db.close();
    }
  }

  describe('actual native HTTP compaction physical accounting', () => {
    it.each(['peer-eof', 'provider-error', 'author-abort', 'timeout-retry', 'success'] as const)(
      '%s keeps the original finite source, attempts and usage truthful',
      async (mode) => scenario(mode),
    );
    it.each([
      'missing-source',
      'foreign-capture',
      'changed-source',
      'foreign-attempt',
      'foreign-model',
      'foreign-actor',
      'foreign-budget',
      'changed-authority',
      'missing-staging',
      'invalid-tail',
      'summary-image',
    ] as const)('%s cannot escape the actual admitted compaction source', async (fault) =>
      scenario('success', fault),
    );
  });
});

describe('nativeHttpPartialUsage', () => {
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
    options: {
      cacheWrite?: boolean;
      anthropic?: boolean;
      originCorruption?: OriginCorruption;
    } = {},
  ) {
    fixture.userAgent = 'owned-native-http-usage/1';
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
        requests.push(
          JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        );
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
        response.write(
          frame({ content: 'visible owned text' }, mode === 'success' ? 'stop' : null),
        );
        if (mode === 'success') response.end('data: [DONE]\n\n');
        else if (mode === 'provider-error')
          response.end(
            'data: {"error":{"message":"owned content rejected","type":"invalid_request_error"}}\n\n',
          );
        else if (mode === 'peer-eof') response.end('data: [DONE]\n\n');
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
        resolve: (planId) =>
          planId === 'owned-usage-plan' ? { ceilingTokens: 10_000 } : undefined,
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
    if (options.cacheWrite || options.anthropic) expect(records[0].cacheWriteTokens).toBe(2);
    else expect(records[0]).not.toHaveProperty('cacheWriteTokens');
    const physicalAttempts = attempts.filter((attempt) => attempt.status !== 'denied');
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
    actualObserver!(late);
    if (mode === 'success')
      actualObserver!({ promptTokens: 999, completionTokens: 999, totalTokens: 1998 });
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
});
