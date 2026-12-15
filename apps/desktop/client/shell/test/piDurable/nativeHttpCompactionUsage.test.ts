import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { ModelConfig } from '@closure/shared-contracts';
import { setGenerationUsageSink, type GenerationCallRecord } from '@closure/model-protocols';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';

const fixture = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../main/ipc/configIpc', () => ({ readModelConfigFromDisk: () => fixture.config }));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-http-compaction/1',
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
import { handleGenerateTextStream, resolveModel } from '../../main/ipc/modelGatewayIpc';
import {
  currentNativeCarrierPreparationContext,
  currentNativePreparationContext,
  currentNativePreparationWitness,
  type NativePreparationContext,
} from '../../main/runtime/piDurable/nativePreparationWitness';
import { PiGatewayServices } from '../../main/runtime/piDurable/gatewayServices';
import { PiCompactionTracker } from '../../main/runtime/piDurable/compaction';
import { _setGatewayRetryPolicyForTest } from '../../main/model/modelRetryContext';
import { rmBestEffort } from './piDurableFixture';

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
        // Retain the old hidden fallback's physical receipt, rather than hanging or pretending it was not sent.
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
        if (fault === 'foreign-attempt' || fault === 'foreign-model' || fault === 'foreign-actor') {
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
      // Ordinary runBudget is observational under 1f06a0fa; mutating runBudget.budgetRef does not veto compaction.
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
