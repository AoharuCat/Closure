import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Material, CliProviderAdapter, CliTurnInput } from '@closure/shared-contracts';
import Database from 'better-sqlite3';

const fixture = vi.hoisted(() => ({ home: '', native: false }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const value = { ...actual, homedir: () => fixture.home };
  return { ...value, default: value };
});
vi.mock('electron', () => ({ app: { getPath: () => fixture.home, isPackaged: false } }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    if (!fixture.native) throw new Error('real model must not be resolved by the producer fixture');
    return {
      keyId: 'owned-producer',
      modelId: 'owned-model',
      protocol: 'claude-code-cli',
      configuredMaxOutputTokens: 8192,
      cliExecutable: 'owned-no-process',
      baseUrl: '',
      apiKey: '',
      capability: 'text',
    };
  },
}));
import { closeDb } from '@closure/storage-engine/db';
import { upsertMaterialRow } from '../main/db/materialIndexer';
import {
  upsertDeconChapterFacts,
  upsertDeconProduct,
  getDeconJob,
  getDeconReport,
} from '@closure/storage-engine/db/closure-decon';
import { createDeconJob, startDeconJob } from '../main/decon/deconJob';
import { runDeconP5 } from '../main/decon/p5Output';
import { runDeconLlmCall, sha256DeconContent } from '../main/decon/deconRun';
import type { DeconGenerateText } from '@closure/creative-domains/decon/deconLlmCore';
import { composeDerivedText } from '../main/ipc/toolHandlers/materialIngest';
import { rmBestEffort } from './rmBestEffort';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { createNativePipelineOperation } from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

const now = new Date('2026-10-17T12:00:00Z'),
  materialId = 'mat-000000000519';
const proof = { version: 1, source: 'decon-p5-book-reading' };
let host: ClosureDialogueHost | undefined,
  unregister: (() => void) | undefined,
  globalOwner: BoundTestGlobalMaterialOwner | undefined;
beforeEach(async () => {
  fixture.home = mkdtempSync(join(tmpdir(), 'closure-decon-p5-purpose-'));
  fixture.native = false;
  globalOwner = await bindTestGlobalMaterialOwner(fixture.home);
});
afterEach(async () => {
  await globalOwner?.close();
  globalOwner = undefined;
  await host?.close();
  host = undefined;
  unregister?.();
  unregister = undefined;
  __setNativeRoutingPortsForTest(undefined);
  _setModelConfigDirForTest(null);
  closeDb();
  revokePath(fixture.home);
  rmBestEffort(fixture.home);
});
function seed(large = false, tier: 'coarse' | 'fine' = 'coarse') {
  const count = large ? 12 : 1;
  const bodies = Array.from(
    { length: count },
    (_, i) => `第${i + 1}章 Owned${i}\n\nAn owned witnessed choice.`,
  );
  let offset = 0;
  const composed = composeDerivedText(
    bodies.join(''),
    bodies.map((body, i) => {
      const start = offset;
      offset += body.length;
      return { start, end: offset, title: `Owned${i}` };
    }),
    'regex',
    'high',
  );
  const contentHash = 'sha256:' + 'e'.repeat(64),
    derivedHash = sha256DeconContent(composed.derived);
  const material: Material = {
    materialId,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: 'Owned P5 fixture',
    format: 'txt',
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: 'owned.txt',
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: now.toISOString(),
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
      charCount: composed.derived.length,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: composed.spans.map((span, index) => ({
      index,
      title: `Owned${index}`,
      ...span,
      paraStart: 0,
      paraEnd: 0,
      method: 'regex',
      confidence: 'high',
    })),
    chunkSpans: [],
    contentHash,
    status: 'ready',
  };
  upsertMaterialRow(material);
  const deps = {
    readCurrentFingerprints: () => ({ materialContentHash: contentHash, derivedHash }),
    now: () => now,
  };
  const created = createDeconJob(
    { materialId, tier, ...(tier === 'coarse' ? {} : { dimensions: ['qidaigan'] }) },
    deps,
  );
  if (!created.ok) throw new Error(created.error);
  const jobId = created.job.jobId;
  expect(startDeconJob(jobId, deps).ok).toBe(true);
  for (let index = 0; index < count; index++)
    upsertDeconChapterFacts({
      materialRef: 'global:' + materialId,
      derivedHash,
      chapterIndex: index,
      facts: {
        synopsis:
          `Owned chapter ${index}. ` +
          (large ? 'Owned summary advances. '.repeat(2000) : 'A witnessed choice.'),
        entities: [],
        events: [],
        relationshipEdges: [],
        foreshadowPlanted: [],
        infoGap: [],
      },
    });
  if (large)
    upsertDeconProduct({
      jobId,
      pass: 'p3b',
      unit: 'arcs',
      updatedAt: now.toISOString(),
      payload: {
        arcs: material.chapters.map((chapter) => ({
          index: chapter.index,
          title: null,
          fromChapter: chapter.index,
          toChapter: chapter.index,
          chapterCount: 1,
          charCount: 30,
          origin: 'single',
        })),
        audit: {
          source: 'single',
          volumeBoundaries: [],
          candidatesTotal: 0,
          candidatesUsed: 0,
          arcsMerged: 0,
          arcsSplit: 0,
        },
      },
    });
  return { jobId, derived: composed.derived };
}

it('declares only real book-reading calls, preserving the exact hash and ordinary chapter-review carrier', async () => {
  const f = seed(false, 'fine'),
    calls: Parameters<DeconGenerateText>[0][] = [];
  const result = await runDeconP5(f.jobId, {
    now: () => now,
    readDerivedText: () => f.derived,
    generateText: async (input) => {
      calls.push(input);
      return {
        text: '# Owned report\n\nAn owned witnessed choice.',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      };
    },
  });
  expect(result.status).toBe('done');
  const book = calls.filter((call) => call.requestKey?.startsWith('p5:book_reading:all:'));
  expect(book).toHaveLength(1);
  expect(book[0].markdownOutputAllocation).toEqual(proof);
  expect(book[0].maxTokens).toBe(16384);
  expect(book[0].requestKey).toBe(
    'p5:book_reading:all:call-sha256:' +
      createHash('sha256')
        .update(JSON.stringify([book[0].system ?? '', book[0].user]))
        .digest('hex'),
  );
  const ordinary = calls.filter((call) => call.requestKey?.startsWith('p5:chapter_review:'));
  expect(ordinary.length).toBeGreaterThan(0);
  for (const call of ordinary) expect(Object.hasOwn(call, 'markdownOutputAllocation')).toBe(false);
  for (const call of calls) expect(call.jsonCompletionAllowance).toBeUndefined();
  expect(getDeconReport(f.jobId, 'book_reading', 'all')).not.toBeNull();
});

it('carries the same separate purpose through real grouped drafts and synthesis without adding retries', async () => {
  const f = seed(true),
    calls: Parameters<DeconGenerateText>[0][] = [];
  const result = await runDeconP5(f.jobId, {
    now: () => now,
    readDerivedText: () => f.derived,
    generateText: async (input) => {
      calls.push(input);
      return {
        text: '# Owned book report\n\nAll owned source groups are retained.',
        usage: { totalTokens: 5 },
      };
    },
  });
  expect(result.status).toBe('done');
  // 12 ~48k-char single-chapter arcs under 90k dynamic group limit -> 12 group drafts + 1 synthesis (no hard cap of 5).
  expect(calls).toHaveLength(13);
  expect(calls.at(-1)?.user).toContain('【分组草稿');
  for (const call of calls) {
    expect(call.markdownOutputAllocation).toEqual(proof);
    expect(call.jsonCompletionAllowance).toBeUndefined();
    expect(call.attempt).toBe(1);
    expect(call.maxTokens).toBe(16384);
    expect(call.requestKey).toBe(
      'p5:book_reading:all:call-' +
        sha256DeconContent(JSON.stringify([call.system ?? '', call.user])),
    );
  }
  expect(new Set(calls.map((call) => call.requestKey)).size).toBe(calls.length);
});

it('runs the actual P5 producer through captured main pipeline/native SQLite while other P5 calls remain ordinary', async () => {
  const f = seed(false, 'fine');
  fixture.native = true;
  allowPath(fixture.home);
  _setModelConfigDirForTest(join(fixture.home, 'owned-model-config'));
  const calls: CliTurnInput[] = [];
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities: {
      text: true,
      closureTools: false,
      streaming: true,
      structuredOutput: true,
      vision: false,
      toolIsolation: 'verified',
      dynamicTools: 'live',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
      outputTokenLimit: true,
      thinkingLevels: ['off'],
    },
    discover: async () => ({
      protocol: 'claude-code-cli',
      status: 'catalog',
      checkedAt: 1,
      models: [],
    }),
    runTurn: async (input, callbacks) => {
      calls.push(input);
      callbacks.onVisibleRound(input.requestId + ':one');
      return {
        text: '# Owned native report\n\nAn owned witnessed choice.',
        usage: { totalTokens: 5 },
        usageComplete: true,
      };
    },
  };
  unregister = registerCliProviderAdapter(adapter);
  host = await openClosureDialogueHost({
    projectPath: fixture.home,
    runBudgetPlans: createFileRunBudgetPlanStore(fixture.home, () => undefined),
    resolveExternalTurnMode: () => 'text-only',
    qualifyExternalTurn: () => undefined,
    resolveExternalModel: () => ({
      keyId: 'owned-producer',
      modelId: 'owned-model',
      protocol: 'claude-code-cli',
      baseUrl: '',
      apiKey: '',
      capability: 'text',
      cliExecutable: 'owned-no-process',
      configuredMaxOutputTokens: 8192,
    }),
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('unexpected HTTP');
      },
    }),
  });
  __setNativeRoutingPortsForTest(host.ports);
  const pipeline = createNativePipelineOperation(
    {
      projectPath: fixture.home,
      source: 'decon',
      invocationKey: 'decon:owned-real-p5',
      allowCreate: true,
    },
    { 'writer-draft': { slot: 'writer-draft' } },
    16384,
  );
  const result = await runDeconP5(f.jobId, {
    now: () => now,
    readDerivedText: () => f.derived,
    generateText: (input) => pipeline.generateText(input),
  });
  expect(result.status).toBe('done');
  expect(calls).toHaveLength(2);
  expect(calls[0].markdownOutputAllocation).toEqual(proof);
  expect(calls[1].markdownOutputAllocation).toBeUndefined();
  for (const input of calls) {
    expect(input.maxOutputTokens).toBe(8192);
    expect(input.budget.maxVisibleRounds).toBe(1);
    expect(input.tools).toEqual([]);
  }
  const store = new Database(join(fixture.home, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    const attempts = store.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all() as {
      status: string;
      outcome_json: string;
    }[];
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) {
      expect(attempt.status).toBe('settled');
      expect(JSON.parse(attempt.outcome_json).runBudget.settledTokens).toBe(5);
    }
  } finally {
    store.close();
  }
});

it('rejects marker version/extra keys and wrong pass/unit/slot at the real consumer before generation', async () => {
  const f = seed(),
    job = getDeconJob(f.jobId)!;
  const generate = vi.fn<DeconGenerateText>();
  const original = {
    jobId: f.jobId,
    job,
    pass: 'p5:book_reading',
    unit: 'all',
    slot: 'writer-draft' as const,
    user: 'Owned facts',
    maxTokens: 16384,
    budget: job.budget,
    cost: job.cost,
    generate,
    nowIso: () => now.toISOString(),
    label: 'Owned book',
    markdownOutputAllocation: { version: 1 as const, source: 'decon-p5-book-reading' as const },
  };
  for (const extra of [
    { pass: 'p1b' },
    { unit: 'ch:0' },
    { slot: 'extraction' as const },
    { markdownOutputAllocation: { version: 2, source: proof.source } as never },
    { markdownOutputAllocation: { ...proof, extra: true } as never },
  ]) {
    await expect(runDeconLlmCall({ ...original, ...extra })).rejects.toThrow(
      'decon-markdown-output-caller-unqualified',
    );
  }
  expect(generate).not.toHaveBeenCalled();
  expect(getDeconJob(f.jobId)?.cost).toEqual(job.cost);
});
