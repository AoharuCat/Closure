import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ModelConfig } from '@closure/shared-contracts';
import { setGenerationUsageSink } from '@closure/model-protocols';
import { setTaskSlotResolver } from '@closure/desktop-agent';

const fixture = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-summary-kind/1',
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
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import { currentNativeCarrierPreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '../../main/runtime/piDurable';
import {
  compactOnce,
  openLcmFixture,
  PRODUCER_SETTINGS,
  runTurn,
  sha256,
  SUMMARY_PREFIX,
  SUMMARY_SUFFIX,
  type LcmFixture,
} from '../lcm/lcmFixture';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';
import { fauxModelRef, makeFauxModels, rmBestEffort } from './piDurableFixture';

const ref = { keyId: 'owned-summary-kind', modelId: 'finite-summary' };
const seedRef = { ...ref, modelId: 'finite-seed' };
const projects: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const runtimes: ClosurePiDurableRuntime[] = [];
const servers: Server[] = [];
const controllers: AbortController[] = [];
afterEach(async () => {
  for (const controller of controllers.splice(0))
    controller.abort(new DOMException('owned teardown', 'AbortError'));
  while (hosts.length) await hosts.pop()!.close();
  while (runtimes.length) await runtimes.pop()!.close();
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

type Fault = 'missing-project' | 'missing-validator' | 'missing-budget';
type Attempt = {
  attempt_id: string;
  phase: string;
  status: string;
  usage_json: string | null;
  outcome_json: string;
};

async function actualHttp(fault?: Fault) {
  expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
  expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
  const projectPath = mkdtempSync(join(tmpdir(), 'owned-summary-kind-'));
  projects.push(projectPath);
  const dbPath = join(projectPath, '.closure/runtime/pi-durable.sqlite');
  const source = join(projectPath, 'source.txt');
  const original = 'current owned summary source';
  writeFileSync(source, original);
  const requests: string[] = [];
  let serverError: unknown;
  const server = createServer(async (request, response) => {
    try {
      expect(request.url).toBe('/v1/chat/completions');
      expect(request.headers.authorization).toBe('Bearer synthetic-summary-kind');
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
        stream: boolean;
        max_tokens: number;
      };
      expect(body.stream).toBe(true);
      requests.push(body.model);
      if (body.model === ref.modelId) expect(body.max_tokens).toBe(64);
      if (body.model === ref.modelId)
        expect(currentNativeCarrierPreparationContext()).toBeUndefined(); // Server callback is not a producer authority.
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({
          id: 'owned-summary-kind-response',
          model: body.model,
          choices: [
            {
              index: 0,
              delta: { content: 'Keep the exact original author decision.' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
        })}\n\ndata: [DONE]\n\n`,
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
  const summaryContexts: unknown[] = [];
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe(`${endpoint}/v1/chat/completions`);
    if (JSON.parse(String(init?.body)).model === ref.modelId)
      summaryContexts.push(currentNativeCarrierPreparationContext());
    return physicalFetch(input, init);
  });
  fixture.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'Owned summary fixture',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'synthetic-summary-kind',
        models: [ref, seedRef].map((selected) => ({
          id: selected.modelId,
          alias: selected.modelId,
          capability: 'text' as const,
          enabled: true,
        })),
      },
    ],
  };
  setTaskSlotResolver(() => ({ ...ref }));
  const plan = (id: string) =>
    id === 'owned-dispatch-plan' ? { ceilingTokens: 900000 } : undefined;
  const gateway = createGatewayModels();
  for (const selected of [ref, seedRef])
    gateway.setModelHardLimits(selected.keyId, selected.modelId, {
      version: 1,
      provenance: 'owned strict summary kind HTTP',
      contextWindow: 200000,
      maxOutputTokens: 64,
    });
  const serviceInstances: PiGatewayServices[] = [];
  const setValidator = PiGatewayServices.prototype.setPreparationSourceValidator;
  vi.spyOn(PiGatewayServices.prototype, 'setPreparationSourceValidator').mockImplementation(
    function (this: PiGatewayServices, validator) {
      serviceInstances.push(this);
      setValidator.call(this, validator);
    },
  );
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    resolveExternalModel: (selected) => resolveModel(selected),
    runBudgetPlans: { resolve: plan },
  });
  hosts.push(host);
  const sessionId = 'owned-summary-kind';
  const history = Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
    content: `Original exact decision ${index}: ` + 'brass clock memory '.repeat(500),
  }));
  const seeded = await host.ports.runNativeTurn(
    {
      projectPath,
      sessionId,
      requestId: 'owned-seed',
      modelRef: seedRef,
      userContent: 'Keep the decision.',
      history,
      runPlan: { planId: 'owned-dispatch-plan' },
      permissionMode: 'readonly',
      tools: [],
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    async () => {
      throw new Error('no tools');
    },
  );
  expect(seeded.status, JSON.stringify({ seeded, serverError })).toBe('completed');
  expect(requests).toEqual([seedRef.modelId]);
  const services = serviceInstances.at(-1);
  expect(services).toBeDefined();
  const db = new Database(dbPath, { readonly: true });
  const seedRows = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
  db.close();
  // Remove actual owned wiring, not source/task/actor records. The existing strict main gate must reject it before HTTP.
  const options = (
    services! as unknown as { options: { projectPath?: string; attemptRunBudget?: unknown } }
  ).options;
  if (fault === 'missing-validator')
    (services! as unknown as { preparationSourceValidator?: unknown }).preparationSourceValidator =
      undefined;
  if (fault === 'missing-project') delete options.projectPath;
  if (fault === 'missing-budget') delete options.attemptRunBudget;
  const capture = captureNativeOperation(
    {
      projectPath,
      roles: {
        contextSummary: { slot: 'extraction', maxOutputTokens: 64, permissionMode: 'readonly' },
      },
      runPlan: { planId: 'owned-dispatch-plan' },
    },
    plan,
  );
  const controller = new AbortController();
  controllers.push(controller);
  const result = await host.ports.runNativeSessionCompaction!({
    projectPath,
    sessionId,
    requestId: `owned-compact-${fault ?? 'success'}`,
    capture,
    instructions: 'Keep the exact decision.',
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
  const after = new Database(dbPath, { readonly: true });
  try {
    const summary = after
      .prepare(
        "SELECT attempt_id,phase,status,usage_json,outcome_json FROM closure_pi_attempts WHERE phase='compaction-summary' ORDER BY rowid",
      )
      .all() as Attempt[];
    expect(
      after
        .prepare(
          "SELECT * FROM closure_pi_attempts WHERE phase!='compaction-summary' ORDER BY rowid",
        )
        .all(),
    ).toEqual(seedRows);
    const placements = after.prepare('SELECT * FROM closure_pi_compaction').all();
    if (fault && fault !== 'missing-budget') {
      expect(result.status).toBe('error');
      expect(requests).toEqual([seedRef.modelId]);
      expect(summaryContexts).toEqual([]);
      expect(placements).toEqual([]);
      expect(summary.some((row) => row.status === 'settled')).toBe(false);
      const physical = summary.filter((row) => row.status !== 'denied');
      expect(physical.length).toBeGreaterThan(0);
      expect(JSON.stringify(physical)).toContain(
        'native-compaction-preparation-source-unavailable',
      );
      for (const row of physical) {
        expect(row.status).toBe('unknown');
        expect(row.usage_json).toBeNull();
        const hold = JSON.parse(row.outcome_json).runBudget;
        expect(hold.reservedTokens).toBe(200064);
        expect(hold.settledTokens).toBeUndefined();
      }
    } else if (fault === 'missing-budget') {
      // Preparation provenance is decoupled from observational budget holds: missing attemptRunBudget does not block qualified summary preparation.
      expect(result.status).toBe('completed');
      expect(requests).toEqual([seedRef.modelId, ref.modelId]);
      expect(summary).toHaveLength(1);
      expect(summary[0].status).toBe('settled');
      expect(JSON.parse(summary[0].outcome_json ?? 'null')?.runBudget).toBeUndefined();
      expect(placements).toHaveLength(1);
    } else {
      expect(result.status).toBe('completed');
      expect(requests).toEqual([seedRef.modelId, ref.modelId]);
      expect(summary).toHaveLength(1);
      expect(summary[0].status).toBe('settled');
      expect(JSON.parse(summary[0].usage_json!)).toMatchObject({
        input: 8,
        output: 5,
        totalTokens: 13,
      });
      expect(JSON.parse(summary[0].outcome_json).runBudget).toMatchObject({
        reservedTokens: 200064,
        settledTokens: 13,
      });
      expect(summaryContexts).toHaveLength(1);
      expect(summaryContexts[0]).toMatchObject({
        kind: 'compaction-summary',
        supportsImagePreparation: false,
        directVision: false,
      });
      expect(summaryContexts[0]).not.toHaveProperty('witness');
      expect(placements).toHaveLength(1);
      expect(placements[0]).toMatchObject({ attempt_id: summary[0].attempt_id });
    }
    expect(readFileSync(source, 'utf8')).toBe(original);
    console.info(
      'OWNED_SUMMARY_DISPATCH_PROOF',
      JSON.stringify({ fault, result, requests, summary, placements }),
    );
  } finally {
    after.close();
  }
}

describe('native summary dispatch classification is not project association', () => {
  it.each([true, false])(
    'generic/faux project association %s preserves real stock placement and provenance',
    async (withProject) => {
      expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
      expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
      const projectPath = mkdtempSync(join(tmpdir(), 'owned-generic-summary-'));
      projects.push(projectPath);
      let fixture: LcmFixture;
      if (withProject)
        fixture = await openLcmFixture({
          dbPath: join(projectPath, 'runtime.sqlite'),
          projectPath,
        });
      else {
        const fm = makeFauxModels();
        const rt = await openClosurePiDurableRuntime({
          dbPath: join(projectPath, 'runtime.sqlite'),
          openMode: 'create',
          ownerId: 'owned-generic',
          actor: 'owned-generic',
          models: fm.models,
          settings: { ...PRODUCER_SETTINGS },
        });
        const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
          agent: { model: fauxModelRef(fm.faux) },
        });
        fixture = { rt, faux: fm.faux, conv, conversationId: String(conv.id), projectPath };
      }
      runtimes.push(fixture.rt);
      await runTurn(
        fixture,
        'Original decision: preserve the clock.',
        'owned-generic-1',
        'Clock decision',
      );
      await runTurn(fixture, 'Keep the watchmaker.', 'owned-generic-2', 'Continue');
      const text = 'The author preserves the clock and the watchmaker.';
      const summary = await compactOnce(fixture, text);
      expect(summary.sourceIds.length).toBeGreaterThan(0);
      const rows = await fixture.rt.adapter.all<{
        attempt_id: string;
        status: string;
        summary_text_sha256: string;
        outcome_json: string | null;
      }>(
        "SELECT attempt_id,status,summary_text_sha256,outcome_json FROM closure_pi_attempts WHERE phase='compaction-summary'",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('settled');
      expect(rows[0].summary_text_sha256).toBe(sha256(text));
      expect(summary.provenance).toMatchObject({
        attempt_id: rows[0].attempt_id,
        summary_sha256: sha256(SUMMARY_PREFIX + text + SUMMARY_SUFFIX),
      });
      expect(JSON.parse(rows[0].outcome_json ?? 'null')?.runBudget).toBeUndefined();
    },
  );
  it('actual main HTTP summary uses qualified text preparation and places its exact provenance', async () =>
    actualHttp());
  it.each(['missing-project', 'missing-validator', 'missing-budget'] as const)(
    'actual main HTTP %s refuses before any summary fetch',
    async (fault) => actualHttp(fault),
  );
});
