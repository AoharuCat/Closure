import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { readNativeChapterProjectDocumentWithSha } from '../main/runtime/nativeChapterSourceReceipt';
import {
  nativeReadContextSchema,
  WORKSPACE_DIRECTORY_NAME,
  type ResolvedModel,
  type SdkNwmViewBinding,
} from '@closure/shared-contracts';
import type { VectorIntegrationOwner } from '../main/db/vectorIntegration';

const state = vi.hoisted(() => ({
  home: '',
  owner: undefined as VectorIntegrationOwner | undefined,
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => state.home,
    default: { ...actual, homedir: () => state.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.home, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../main/db/vectorIntegration', async (original) => ({
  ...(await original<typeof import('../main/db/vectorIntegration')>()),
  publishedVectorIntegrationOwner: () => state.owner,
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ apiKeys: [] }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(() => {
    throw new Error('fixture/unexpected-model-selection');
  }),
  handleGenerateText: vi.fn(() => {
    throw new Error('fixture/unexpected-llm');
  }),
  handleGenerateTextStream: vi.fn(() => {
    throw new Error('fixture/unexpected-llm');
  }),
}));

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { captureSdkNwmProjectBasis } from '../main/graphRag/nativeAuthorityBasis';
import { createRemoteEmbeddingProvider } from '@closure/pi-runtime-host/model/remoteEmbeddingProvider';
import {
  createRecipe,
  describeEmbeddingRecipe,
} from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import type {
  EmbeddingInput,
  EmbeddingRequestContext,
} from '@closure/pi-runtime-host/model/localEmbedding/types';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';
import {
  runSdkNwmNativeIndex,
  SDK_NWM_INDEX_ACTION,
  type SdkNwmNativeIndexAction,
} from '../main/runtime/piDurable/sdkNwmIndexAction';
import { makeFauxModels, NO_RETRY_NO_COMPACTION, rmBestEffort } from './piDurable/piDurableFixture';

const roots: string[] = [],
  runtimes: ClosurePiDurableRuntime[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const runtime of runtimes.splice(0)) await runtime.close();
  state.owner = undefined;
  closeDb();
  resetSqliteVecState();
  for (const root of roots.splice(0)) rmBestEffort(root);
});

const vector = () => Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0));
type Attempt = {
  attempt_id: string;
  conversation_id: string;
  task_id: string | null;
  phase: string;
  status: string;
  actor: string;
  outcome_json: string;
  usage_json: string | null;
};
async function fixture(remote = false, ceilingTokens = 80) {
  state.home = mkdtempSync(path.join(tmpdir(), 'sdk-native-index-'));
  roots.push(state.home);
  mkdirSync(path.join(state.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const projectPath = path.join(state.home, 'synthetic-book');
  mkdirSync(projectPath);
  allowPath(projectPath);
  const document = createEmptyProjectDocument('Synthetic SDK index');
  document.episode_outlines = [];
  saveProject(projectPath, document);
  const projectId = ensureProject({
    path: projectPath,
    localFingerprint: projectPath,
    name: document.meta.name,
    type: 'novel',
  }).projectId;
  const model: ResolvedModel = {
    keyId: 'synthetic-key',
    modelId: 'synthetic-embedding',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl: 'http://synthetic.invalid',
    apiKey: 'synthetic-only',
  };
  const llm = vi.fn(async (): Promise<never> => {
    throw new Error('fixture/index-must-not-call-llm');
  });
  const gateway = createGatewayModels({ gatewayDispatch: llm });
  gateway.setModelHardLimits(model.keyId, model.modelId, {
    version: 1,
    contextWindow: 32,
    maxOutputTokens: 1,
    provenance: 'synthetic-embedding-input-contract',
  });
  const localDescriptor = describeEmbeddingRecipe(
    createRecipe({
      mode: 'local',
      selectionRevision: 'selection',
      dimension: 128,
      build: {
        transformers: '4.3.2',
        ort: '1.31.1',
        platform: 'win32',
        arch: 'x64',
        provider: 'cpu',
        nativePayloadSha256: 'a'.repeat(64),
      },
    }),
  );
  const embed = vi.fn(
    async (context: EmbeddingRequestContext, inputs: readonly EmbeddingInput[]) => ({
      projectId: context.projectId,
      requestId: context.requestId,
      indexGeneration: context.indexGeneration,
      selectionRevision: context.selectionRevision,
      recipe: { id: localDescriptor.recipeId },
      vectors: inputs.map(vector),
    }),
  );
  const provider = remote
    ? createRemoteEmbeddingProvider({
        model,
        selectionRevision: 'selection',
        dimension: 128,
        assertCurrent() {},
      })
    : { descriptor: localDescriptor, embed };
  const drain = vi.fn(async () => {});
  state.owner = {
    provider,
    selectionRevision: 'selection',
    assertCurrent: vi.fn(),
    resources: { drain },
  } as unknown as VectorIntegrationOwner;
  const embedding = {
    provider: state.owner.provider,
    selectionRevision: 'selection',
    recipeId: provider.descriptor.recipeId,
    dimension: 128,
    modelName: provider.descriptor.model,
  };
  const basis = captureSdkNwmProjectBasis({
    projectId,
    projectPath,
    embeddingRecipeId: embedding.recipeId,
  });
  const dbPath = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const runtime = await openClosurePiDurableRuntime({
    dbPath,
    openMode: 'create',
    projectPath,
    actor: 'synthetic-author',
    ownerId: 'synthetic-sdk-owner',
    models: makeFauxModels().models,
    settings: NO_RETRY_NO_COMPACTION,
  });
  runtimes.push(runtime);
  const controller = new AbortController(),
    association = vi.fn();
  const input = {
    projectId,
    projectPath,
    actionId: 'explicit-index-click',
    selection: {
      version: 1 as const,
      hBoundary: 'whole-book-author-plan' as const,
      pov: 'author' as const,
    },
    branchId: basis.branchId,
    recipes: basis.recipes,
    embedding,
    signal: controller.signal,
    assertCurrent: association,
  };
  const options = {
    runtime,
    actor: 'synthetic-author',
    context: BACKGROUND_CONTEXT,
    gateway,
    plans: { resolve: (id: string) => (id === 'index-plan' ? { ceilingTokens } : undefined) },
    runPlan: { planId: 'index-plan' },
    signal: controller.signal,
    assertCurrent() {},
  };
  const binding: SdkNwmViewBinding = {
    projectId,
    viewId: 'qualified-view',
    generationId: 'generation',
    sourceSetSha256: 'b'.repeat(64),
    extractionRecipeId: basis.recipes.extraction,
    embeddingRecipeId: embedding.recipeId,
  };
  const run = <T>(execute: (action: SdkNwmNativeIndexAction) => Promise<T>) =>
    runSdkNwmNativeIndex(options, input, execute);
  const attempts = () =>
    runtime.adapter.transactionSyncQueued((tx) =>
      tx.allSync<Attempt>('SELECT * FROM closure_pi_attempts ORDER BY rowid'),
    );
  const callback = (action: SdkNwmNativeIndexAction, id = 'document-batch') => {
    const authority = action.operationAuthority(binding);
    return authority.callback(
      { kind: 'embed', role: 'document', texts: ['source A', 'source B'] },
      {
        command: {
          method: 'build',
          binding,
          projection: { chunks: [], entities: [], relations: [] },
        },
        operationId: action.operationId,
        callbackId: id,
        signal: controller.signal,
      },
    );
  };
  return {
    run,
    runtime,
    attempts,
    callback,
    projectId,
    projectPath,
    document,
    input,
    binding,
    controller,
    association,
    llm,
    embed,
    drain,
  };
}

describe('real native SDK index original and source provenance', () => {
  it('commits a registered author index action and a real read scope without bootstrapping a model', async () => {
    const f = await fixture();
    await f.run(async (action) => {
      const context = nativeReadContextSchema.parse(action.scope.context);
      expect(context).toMatchObject({
        workId: f.document.meta.id,
        originalRequestId: action.operationId,
        target: {},
        h: { kind: 'whole-book-author-plan' },
        pov: { kind: 'author' },
        provenance: { source: 'sdk-nwm-index' },
      });
      if (context.provenance.source !== 'sdk-nwm-index')
        throw new Error('expected index provenance');
      const provenance = context.provenance;
      const original = await f.runtime.adapter.transactionSyncQueued((tx) => ({
        entry: JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(provenance.actionEntryId),
          )!.record,
        ),
        binding: JSON.parse(
          tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            provenance.conversationId,
            action.operationId,
          )!.binding_json,
        ),
        submission: JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(provenance.conversationId),
            action.operationId,
          )!.record,
        ),
      }));
      expect(original.entry).toMatchObject({
        kind: SDK_NWM_INDEX_ACTION,
        id: Number(provenance.actionEntryId),
        conversationId: Number(provenance.conversationId),
        data: {
          packet: {
            purpose: 'sdk-nwm-index',
            projectId: f.projectId,
            projectPath: f.projectPath,
            workId: f.document.meta.id,
            operationId: action.operationId,
          },
        },
      });
      expect(original.entry.data.packet.source.sha256).toBe(
        readNativeChapterProjectDocumentWithSha(f.projectPath).source.sha256,
      );
      expect(original.binding.authority).toMatchObject({
        actor: 'synthetic-author',
        role: 'sdk-nwm-index',
        projectPath: f.projectPath,
        revisions: { [SDK_NWM_INDEX_ACTION]: nativeSourceHash(original.entry.data) },
      });
      expect(original.binding.conversationId).toBe(provenance.conversationId);
      expect(original.binding.runBudget).toMatchObject({
        budgetRef: action.operationId,
        sourceRef: 'index-plan',
        ceilingTokens: 80,
      });
      expect(original.submission).toMatchObject({
        type: 'write',
        status: 'done',
        entry: original.entry.id,
        requestId: action.operationId,
      });
      await f.callback(action);
      await action.scope.revalidate();
    });
    expect(f.embed).toHaveBeenCalledOnce();
    expect(f.llm).not.toHaveBeenCalled();
    expect(await f.attempts()).toEqual([]);
    expect(f.drain).toHaveBeenCalledOnce();
  });

  it.each(['source', 'association', 'authority', 'cancel'] as const)(
    'rejects %s drift after admission and joins the native callbacks',
    async (reason) => {
      const f = await fixture();
      await expect(
        f.run(async (action) => {
          const authority = action.operationAuthority(f.binding);
          if (reason === 'source') {
            f.document.meta.name = 'Changed source';
            saveProject(f.projectPath, f.document);
          } else if (reason === 'association')
            f.association.mockImplementation(() => {
              throw new Error('sender-association-changed');
            });
          else if (reason === 'authority') {
            const provenance = action.scope.context.provenance;
            if (provenance.source !== 'sdk-nwm-index') throw new Error('expected index provenance');
            await f.runtime.authority.cancelAuthorityQueued(
              'conversation',
              provenance.conversationId,
            );
          } else f.controller.abort(new Error('explicit-index-cancelled'));
          authority.assertCurrent();
        }),
      ).rejects.toThrow();
      expect(f.embed).not.toHaveBeenCalled();
      expect(f.llm).not.toHaveBeenCalled();
      expect(f.drain).toHaveBeenCalledOnce();
    },
  );
});

describe('physical remote SDK embeddings on the existing native ledger', () => {
  it('reserves before each dispatch, retains the actual author original, and settles observed usage once', async () => {
    const f = await fixture(true);
    const settle = vi.spyOn(f.runtime.services, 'settleModelAttemptQueued');
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const rows = await f.attempts(),
        row = rows.at(-1)!;
      const outcome = JSON.parse(row.outcome_json);
      expect(row).toMatchObject({
        status: 'dispatching',
        phase: 'sdk-nwm-embedding',
        actor: 'synthetic-author',
        task_id: null,
      });
      expect(outcome.runBudget).toMatchObject({
        budgetRef: 'sdk-nwm-index:explicit-index-click',
        reservedTokens: 64,
        bound: { source: 'validated-embedding-input-limits', maxInputTokens: 32, inputCount: 2 },
      });
      expect(outcome.sdkNwmEmbedding).toMatchObject({
        kind: 'index',
        role: 'sdk-nwm-index',
        originalRequestId: 'sdk-nwm-index:explicit-index-click',
        view: f.binding,
        modelRef: { keyId: 'synthetic-key', modelId: 'synthetic-embedding' },
        recipeId: f.binding.embeddingRecipeId,
      });
      const binding = await f.runtime.adapter.transactionSyncQueued((tx) =>
        JSON.parse(
          tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            row.conversation_id,
            outcome.sdkNwmEmbedding.originalRequestId,
          )!.binding_json,
        ),
      );
      expect(outcome.sdkNwmEmbedding.originalBindingSha256).toBe(nativeSourceHash(binding));
      expect(JSON.parse(String(init?.body))).toEqual({
        model: 'synthetic-embedding',
        input: ['source A', 'source B'],
      });
      const tokens = rows.length * 8;
      return new Response(
        JSON.stringify({
          data: [{ embedding: vector() }, { embedding: vector() }],
          usage: { prompt_tokens: tokens, total_tokens: tokens },
        }),
      );
    });
    vi.stubGlobal('fetch', fetch);
    await f.run(async (action) => {
      await f.callback(action, 'first');
      await f.callback(action, 'second');
    });
    const rows = await f.attempts();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.status)).toEqual(['settled', 'settled']);
    expect(rows.map((row) => JSON.parse(row.outcome_json).runBudget.settledTokens)).toEqual([
      8, 16,
    ]);
    expect(rows.map((row) => JSON.parse(row.usage_json!))).toEqual([
      { input: 8, totalTokens: 8 },
      { input: 16, totalTokens: 16 },
    ]);
    expect(
      new Set(rows.map((row) => JSON.parse(row.outcome_json).sdkNwmEmbedding.requestId)).size,
    ).toBe(2);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(f.llm).not.toHaveBeenCalled();
  });

  it('settles a late physical response once before rejecting cancellation and joining the owner', async () => {
    const f = await fixture(true);
    const settle = vi.spyOn(f.runtime.services, 'settleModelAttemptQueued');
    const fetch = vi.fn(async () => {
      f.controller.abort(new Error('late-index-cancelled'));
      return new Response(
        JSON.stringify({
          data: [{ embedding: vector() }, { embedding: vector() }],
          usage: { prompt_tokens: 9 },
        }),
      );
    });
    vi.stubGlobal('fetch', fetch);
    await expect(f.run((action) => f.callback(action))).rejects.toThrow('late-index-cancelled');
    const rows = await f.attempts();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('settled');
    expect(JSON.parse(rows[0].usage_json!)).toEqual({ input: 9 });
    expect(JSON.parse(rows[0].outcome_json).runBudget.settledTokens).toBe(9);
    expect(fetch).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledOnce();
    expect(f.drain).toHaveBeenCalledOnce();
  });

  it('holds missing-usage budget while in-flight and preserves unknown audit facts once settled without jamming later calls', async () => {
    const f = await fixture(true, 64);
    let releaseFirst!: () => void;
    const firstInFlight = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let startedFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => {
        startedFirst();
        await firstInFlight;
        return new Response(
          JSON.stringify({ data: [{ embedding: vector() }, { embedding: vector() }] }),
        );
      })
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({ data: [{ embedding: vector() }, { embedding: vector() }] }),
          ),
      );
    vi.stubGlobal('fetch', fetch);
    await f.run(async (action) => {
      const first = f.callback(action, 'unknown');
      await firstStarted;
      await expect(f.callback(action, 'blocked-in-flight')).rejects.toThrow('run-budget-exceeded');
      releaseFirst();
      await first;
      await f.callback(action, 'after-settled-unknown');
    });
    const rows = await f.attempts(),
      outcome = JSON.parse(rows[0].outcome_json);
    expect(rows.map((row) => row.status)).toEqual(['unknown', 'denied', 'unknown']);
    expect(rows[0].usage_json).toBeNull();
    expect(outcome.reason).toBe('usage-unknown:sdk-nwm-embedding');
    expect(outcome.runBudget.reservedTokens).toBe(64);
    expect(outcome.runBudget).not.toHaveProperty('settledTokens');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry a retryable HTTP failure inside one admitted physical attempt and preserves unknown audit facts without permanent hold jam', async () => {
    const f = await fixture(true, 64);
    let releaseFirst!: () => void;
    const firstInFlight = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let startedFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => {
        startedFirst();
        await firstInFlight;
        return new Response('{"error":{"message":"synthetic unavailable"}}', { status: 503 });
      })
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({ data: [{ embedding: vector() }, { embedding: vector() }] }),
          ),
      );
    vi.stubGlobal('fetch', fetch);
    await f.run(async (action) => {
      const first = f.callback(action, 'failed');
      const firstAssertion = expect(first).rejects.toThrow('synthetic unavailable');
      await firstStarted;
      await expect(f.callback(action, 'blocked-in-flight')).rejects.toThrow('run-budget-exceeded');
      releaseFirst();
      await firstAssertion;
      await f.callback(action, 'after-settled-unknown');
    });
    const rows = await f.attempts();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(rows.map((row) => row.status)).toEqual(['unknown', 'denied', 'unknown']);
    const hold = JSON.parse(rows[0].outcome_json).runBudget;
    expect(hold.reservedTokens).toBe(64);
    expect(hold).not.toHaveProperty('settledTokens');
    expect(rows[0].usage_json).toBeNull();
  });
});
