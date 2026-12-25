import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CliProviderAdapter,
  CliTurnInput,
  Material,
  ResolvedModel,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  home: '',
  cap: 2048,
  protocol: 'claude-code-cli' as ResolvedModel['protocol'],
  mode: 'success',
  progress: [] as unknown[],
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => fixture.home },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const mock = { ...actual, homedir: () => fixture.home };
  return { ...mock, default: mock };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: () => ({
      keyId: 'fixture-key',
      modelId: 'fixture-model',
      protocol: fixture.protocol,
      cliExecutable: 'owned-no-process-fixture',
      configuredMaxOutputTokens: fixture.cap,
    }),
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    ModelResolutionError: class ModelResolutionError extends Error {},
    handleGenerateText: () => {
      throw new Error('raw HTTP is not authorized in this fixture');
    },
    handleGenerateTextStream: () => {
      throw new Error('raw HTTP is not authorized in this fixture');
    },
  })),
);
vi.mock('../../main/ipc/craftDistillNotify', () => ({
  sendCraftDistillProgress: (event: unknown) => {
    fixture.progress.push(event);
  },
}));
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { createCraftIpcHandlers } from '../../main/ipc/craftIpc';
import {
  cancelCraftDistillNativeOperation,
  evaluateCraftDistillGateSync,
  CLAIM_EXTRACTION_SYSTEM_PROMPT,
  CLAIM_EXTRACTION_MAX_TOKENS,
  __clearCraftDistillInflightForTest,
  __clearCraftDistillLlmCoreForTest,
} from '../../main/ipc/toolHandlers/craftDistillPipeline';
import { installCraftDistillLlmCoreProduction } from '../../main/ipc/toolHandlers/craftDistillLlmCore';
import { insertCraftTerm } from '../../main/db/closureCraftTermRepository';
import { listCraftCards } from '../../main/db/closureCraftCardRepository';
import { getCraftDistillLedger } from '@closure/storage-engine/db/closureCraftDistillRepository';
import { getMaterialRow, upsertMaterialRow } from '../../main/db/materialIndexer';
import { closeDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from '../helpers/bindTestGlobalMaterialOwner';

const materialId = 'mat-000000000777';
const derivedText = `Fictional clockmaker repairs a broken promise.

The ending pays off the earlier delay.`;
const calls: CliTurnInput[] = [];
const http: GatewayDispatchCall[] = [];
const httpAbortedAtDispatch: boolean[] = [];
const extractedClaim = JSON.stringify([
  {
    paraRange: { start: 0, end: 1 },
    quote: 'Fictional clockmaker repairs a broken promise.',
    condensed: 'Delay the repair, then pay off the earlier promise.',
    points: ['Delay before payoff'],
    scenarios: ['Ending'],
    counterexamples: [],
    tags: ['timing'],
  },
]);
const categorizedClaim = JSON.stringify({
  category: 'qingxu',
  termId: 'term-00000001',
  confidence: 0.8,
});
let root = '',
  workspace = '',
  derived = '',
  host: ClosureDialogueHost | undefined,
  unregister: (() => void) | undefined,
  globalOwner: BoundTestGlobalMaterialOwner | undefined;
let gateway: ReturnType<typeof createGatewayModels>;
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'native-craft-retry-'));
  fixture.home = root;
  fixture.cap = 2048;
  fixture.protocol = 'claude-code-cli';
  fixture.mode = 'success';
  fixture.progress.length = 0;
  calls.length = 0;
  http.length = 0;
  httpAbortedAtDispatch.length = 0;
  workspace = path.join(root, '.closure', 'materials');
  derived = path.join(workspace, '.derived', 'fixture.md');
  mkdirSync(path.dirname(derived), { recursive: true });
  writeFileSync(derived, derivedText);
  allowPath(root);
  _setModelConfigDirForTest(path.join(root, 'isolated-model-config'));
  setTaskSlotResolver(() => ({ keyId: 'fixture-key', modelId: 'fixture-model' }));
  globalOwner = await bindTestGlobalMaterialOwner(root);
  const material: Material = {
    materialId,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: 'Owned fictional fixture',
    format: 'txt',
    contentHash: `sha256:${'a'.repeat(64)}`,
    status: 'ready',
    chapters: [],
    chunkSpans: [],
    provenance: {
      medium: 'other',
      tier: 'unspecified',
      sourcePath: 'fixture.txt',
      via: 'builtin-text',
      extractor: 'builtin-text',
      ingestedAt: '2026-10-11T00:00:00Z',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: derivedText.length,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
  };
  upsertMaterialRow(material);
  insertCraftTerm({
    termId: 'term-00000001',
    category: 'qingxu',
    name: 'Owned fixture timing',
    status: 'active',
    mergedInto: null,
    note: null,
  });
  installCraftDistillLlmCoreProduction();
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities: {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: true,
      vision: false,
      toolIsolation: 'verified',
      dynamicTools: 'live',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
      outputTokenLimit: true,
      thinkingLevels: [],
    },
    discover: async () => ({
      protocol: 'claude-code-cli',
      status: 'catalog',
      models: [],
      checkedAt: 1,
    }),
    runTurn: async (input, callbacks) => {
      calls.push(input);
      callbacks.onVisibleRound(input.requestId + ':first');
      if (fixture.mode === 'round-failure') {
        callbacks.onUsage(
          { promptTokens: 995, completionTokens: 2048, totalTokens: 3043 },
          'partial-capped-usage',
        );
        callbacks.onVisibleRound(input.requestId + ':forbidden-second');
        throw input.signal.reason ?? new Error('fixture round limit not enforced');
      }
      if (fixture.mode === 'hold')
        await new Promise<void>((_resolve, reject) => {
          if (input.signal.aborted) reject(input.signal.reason);
          else
            input.signal.addEventListener('abort', () => reject(input.signal.reason), {
              once: true,
            });
        });
      return {
        text: input.system.includes(CLAIM_EXTRACTION_SYSTEM_PROMPT)
          ? extractedClaim
          : categorizedClaim,
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
        usageComplete: true,
      };
    },
    cancel: async () => undefined,
  };
  unregister = registerCliProviderAdapter(adapter);
  gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      http.push(call);
      httpAbortedAtDispatch.push(call.signal?.aborted === true);
      return {
        model: 'fixture-model',
        text: JSON.stringify(call.payload.request.messages).includes(
          CLAIM_EXTRACTION_SYSTEM_PROMPT.split('\n')[0],
        )
          ? extractedClaim
          : categorizedClaim,
        finishReason: 'stop',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      };
    },
  });
  gateway.setModelHardLimits('fixture-key', 'fixture-model', {
    contextWindow: 100000,
    maxOutputTokens: 20000,
    provenance: 'owned HTTP fixture bound',
    version: 1,
  });
  host = await openClosureDialogueHost({
    projectPath: workspace,
    runBudgetPlans: createFileRunBudgetPlanStore(workspace, () => undefined),
    resolveExternalTurnMode: () => 'text-only',
    qualifyExternalTurn: () => undefined,
    resolveExternalModel: () =>
      ({
        keyId: 'fixture-key',
        modelId: 'fixture-model',
        protocol: fixture.protocol,
        cliExecutable: 'owned-no-process-fixture',
        configuredMaxOutputTokens: fixture.cap,
      }) as ResolvedModel,
    gateway,
  });
  __setNativeRoutingPortsForTest(host.ports);
});
afterEach(async () => {
  if (host) await host.close();
  host = undefined;
  unregister?.();
  unregister = undefined;
  __setNativeRoutingPortsForTest(undefined);
  setTaskSlotResolver(undefined);
  _setModelConfigDirForTest(null);
  __clearCraftDistillInflightForTest();
  __clearCraftDistillLlmCoreForTest();
  if (globalOwner) await globalOwner.close();
  globalOwner = undefined;
  closeDb();
  resetSqliteVecState();
  revokePath(root);
  if (path.dirname(root) !== tmpdir() || !path.basename(root).startsWith('native-craft-retry-'))
    throw new Error('fixture cleanup scope');
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});
function nativeFacts() {
  const db = new Database(path.join(workspace, '.closure', 'runtime', 'pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    return db
      .prepare(
        'SELECT attempt_id,status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid',
      )
      .all() as {
      attempt_id: string;
      status: string;
      usage_json: string | null;
      outcome_json: string;
    }[];
  } finally {
    db.close();
  }
}
async function idle(status: 'failed' | 'done') {
  await vi.waitFor(
    () => {
      expect(getCraftDistillLedger(materialId)?.status, JSON.stringify(fixture.progress)).toBe(
        status,
      );
      expect(evaluateCraftDistillGateSync(materialId).ok).toBe(true);
    },
    { timeout: 10000 },
  );
}
describe('normal material Distill explicit retry on actual native SQLite', () => {
  it('retains the capped/round-aborted original while an explicit Retry captures the changed cap and admits a fresh single-round operation', async () => {
    fixture.mode = 'round-failure';
    const handlers = createCraftIpcHandlers();
    expect(await handlers.distillRun({ materialIds: [materialId] })).toMatchObject({
      ok: true,
      queued: [materialId],
    });
    await idle('failed');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      maxOutputTokens: 2048,
      maxRounds: 1,
      budget: { maxVisibleRounds: 1 },
    });
    const before = nativeFacts();
    expect(before).toHaveLength(1);
    expect(before[0].status).toBe('unknown');
    expect(JSON.parse(before[0].usage_json!)).toMatchObject({ totalTokens: 3043 });
    fixture.cap = 8192;
    fixture.mode = 'success';
    expect(await handlers.distillRun({ materialIds: [materialId] })).toMatchObject({
      ok: true,
      queued: [materialId],
    });
    await idle('done');
    expect(calls).toHaveLength(3);
    expect(calls[1]).toMatchObject({
      maxOutputTokens: 8192,
      maxRounds: 1,
      budget: { maxVisibleRounds: 1 },
    });
    expect(calls[1].requestId).not.toBe(calls[0].requestId);
    expect(calls[1].budget.deadlineMs).toBeGreaterThan(calls[0].budget.deadlineMs);
    const after = nativeFacts();
    expect(after).toHaveLength(3);
    expect(after[0]).toEqual(before[0]);
    expect(after[1].status).toBe('settled');
    expect(calls[1].requestId).toContain(getMaterialRow(materialId)!.contentHash);
    await handlers.distillRun({ materialIds: [materialId] });
    await vi.waitFor(() => expect(evaluateCraftDistillGateSync(materialId).ok).toBe(true));
    expect(calls).toHaveLength(3);
    expect(listCraftCards({ materialId })).toHaveLength(1); // Completed identical material still uses the existing content dedup gate.
  }, 20000);
  it('deduplicates concurrent author starts, cancels the active exact operation, and then permits an explicit fresh Retry', async () => {
    fixture.mode = 'hold';
    const handlers = createCraftIpcHandlers();
    const starts = await Promise.all([
      handlers.distillRun({ materialIds: [materialId] }),
      handlers.distillRun({ materialIds: [materialId] }),
    ]);
    expect(starts[0]).toMatchObject({ ok: true, queued: [materialId] });
    expect(starts[1]).toMatchObject({
      ok: true,
      queued: [],
      skipped: [{ materialId, reason: 'already-running' }],
    });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await cancelCraftDistillNativeOperation(materialId);
    await idle('failed');
    const cancelled = nativeFacts();
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].status).toBe('aborted');
    fixture.mode = 'success';
    await handlers.distillRun({ materialIds: [materialId] });
    await idle('done');
    expect(calls).toHaveLength(3);
    expect(listCraftCards({ materialId })).toHaveLength(1);
    expect(nativeFacts()[0]).toEqual(cancelled[0]);
    expect(calls[1].requestId).not.toBe(calls[0].requestId);
  }, 20000);
  it('refuses source drift before provider admission even for a fresh author action', async () => {
    let release: (() => void) | undefined;
    const lookup = new Promise<void>((resolve) => {
      release = resolve;
    });
    __setNativeRoutingPortsForTest({
      ...host!.ports,
      readNativeOperation: async (input) => {
        await lookup;
        return host!.ports.readNativeOperation!(input);
      },
    });
    const handlers = createCraftIpcHandlers();
    await handlers.distillRun({ materialIds: [materialId] });
    writeFileSync(derived, 'changed while lookup was pending');
    release?.();
    await idle('failed');
    expect(calls).toHaveLength(0);
    expect(nativeFacts()).toHaveLength(0);
    expect(getCraftDistillLedger(materialId)?.error).toContain('craft-derived-stale');
  }, 20000);
  it('retains strict HTTP dispatch controls and completed material deduplication', async () => {
    fixture.protocol = 'openai-compatible';
    fixture.cap = 20000;
    const handlers = createCraftIpcHandlers();
    await handlers.distillRun({ materialIds: [materialId] });
    await idle('done');
    expect(calls).toHaveLength(0);
    expect(http).toHaveLength(2);
    expect(http[0].payload.request.temperature).toBe(0);
    for (const call of http) {
      expect(call.payload.request.tools ?? []).toEqual([]);
      expect(call.payload.request.maxTokens).toBeLessThanOrEqual(20000);
    }
    expect(http[0].payload.request.maxTokens).toBe(CLAIM_EXTRACTION_MAX_TOKENS);
    expect(httpAbortedAtDispatch).toEqual([false, false]);
    await handlers.distillRun({ materialIds: [materialId] });
    await vi.waitFor(() => expect(evaluateCraftDistillGateSync(materialId).ok).toBe(true));
    expect(http).toHaveLength(2);
  }, 20000);
  it('proceeds observationally on root HTTP extraction without model hard bounds', async () => {
    fixture.protocol = 'openai-compatible';
    fixture.cap = 20000;
    gateway.setModelHardLimits('fixture-key', 'fixture-model', undefined);
    await createCraftIpcHandlers().distillRun({ materialIds: [materialId] });
    await idle('done');
    expect(calls).toHaveLength(0);
    expect(http).toHaveLength(1);
  }, 20000);
});
