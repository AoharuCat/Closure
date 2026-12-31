import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import {
  TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  type ModelConfig,
  type TavernCompatPushEvent,
} from '@closure/shared-contracts';
import {
  classifySegmentsWithDecisionModel,
  compileRoleRoutingMatrix,
  evaluateConditionalBlocks,
  judgeNovelizedCandidate,
  splitPromptIntoSegments,
  type TavernDecisionRunner,
} from '@closure/creative-domains/runtime/tavernCompat/compiler';
import { computeSha256Hex } from '@closure/creative-domains/runtime/tavernCompat/l1';
import {
  createDefaultTavernDecisionRunner,
  createDiagnosticRingBuffer,
  createTavernAssetStore,
  createTavernSmartCompileScheduler,
} from '@closure/creative-domains/runtime/tavernCompat/store';
import { executeTavernCompileMatrix } from '@closure/creative-domains/runtime/tavernCompat/store/ipcQueryAndAllowlist';
import { makeNyGeminiStructuralFixture } from './stNativeStructureAndUnified.test';

const tempDirs: string[] = [];
const makeTmpDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const makeLocalLlamaConfig = (): ModelConfig =>
  ({
    keys: [
      {
        id: 'local-llama-key',
        name: 'Local Llama',
        protocol: 'openai-compatible',
        apiKey: '',
        baseUrl: 'http://127.0.0.1:18080/v1',
        localService: true,
        decision: { backend: 'llama-systemone', endpoint: 'http://127.0.0.1:18080/v1/systemone' },
        models: [
          { id: 'H2O-Lightning-4B-Q4_K_M', name: 'H2O', enabled: true, capability: 'decision' },
        ],
      },
    ],
    decisionRouting: {
      defaultModel: { keyId: 'local-llama-key', modelId: 'H2O-Lightning-4B-Q4_K_M' },
    },
  }) as unknown as ModelConfig;

function buildSystemOneHttpResponse(
  rawBody: string,
  pickOverride?: (qid: string, choices: string[]) => string | boolean | undefined,
): Response {
  const { questions } = JSON.parse(rawBody) as {
    questions: Record<string, { type?: string; criteria?: Record<string, string> }>;
  };
  const answers: Record<string, unknown> = {};
  for (const [qid, q] of Object.entries(questions)) {
    if (q.type === 'noul' || !q.criteria) {
      const pick = pickOverride?.(qid, ['true', 'false']);
      answers[qid] = { type: 'noul', noul: pick === true ? 0.85 : 0.12 };
      continue;
    }
    const choices = Object.keys(q.criteria);
    const rawPick = pickOverride?.(qid, choices);
    const chosen = typeof rawPick === 'string' && choices.includes(rawPick) ? rawPick : choices[0]!;
    const rest = Math.max(1, choices.length - 1);
    const probs = Object.fromEntries(
      choices.map((c) => [c, choices.length === 1 ? 1 : c === chosen ? 0.8 : 0.2 / rest]),
    );
    answers[qid] = { type: 'choice', choice: chosen, probabilities: probs };
  }
  return new Response(JSON.stringify({ answers }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Phase 1: unified 4-question single-pass bridge, modelRevision closure & serial concurrency', () => {
  it('passes end-to-end prepareDecisionRequest -> parseDecisionResponse -> parseDecisionResult across unified matrix + segments + judge + scene-gate', async () => {
    const registration = {
      endpoint: 'http://127.0.0.1:18080/v1/systemone',
      modelRevision: 'main',
      llama: {
        modelId: 'H2O-Lightning-4B-Q4_K_M',
        serverRevision: LLAMA_DECISION_SOURCE_REVISION,
        questionTypes: ['noul', 'choice', 'score'] as ('noul' | 'choice' | 'score')[],
        maxChoices: 255,
        imageMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
      },
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const questionCounts: number[] = [];

    const fakeHandle = {
      registration,
      runtime: {
        assertSelection: vi.fn((binding: { modelRevision?: string }) => {
          expect(binding.modelRevision).toBe(registration.modelRevision);
        }),
        async runDecision<T>(
          _binding: unknown,
          signal: AbortSignal,
          physical: (
            ownedSignal: AbortSignal,
            headers: Readonly<Record<string, string>>,
            liveEndpoint?: string,
          ) => Promise<T>,
        ): Promise<T> {
          await new Promise((r) => setTimeout(r, 4));
          return physical(signal, { 'x-local-auth': 'ok' }, 'http://127.0.0.1:18080');
        },
      },
    };

    const fixedPicks: Record<string, string | boolean> = {
      q_category: 'prose_style',
      q_novelize: false,
      q_conflict: 'override_style',
      q_prose_slot: 'anti_ai_slop',
      Q_verdict: 'accept',
      Q_refusal_or_preach: 'no',
      Q_style_preserved: 'yes',
      Q_rp_cleaned: 'yes',
    };
    const fetchImpl: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const raw = String(init?.body ?? '{}');
      questionCounts.push(Object.keys((JSON.parse(raw) as { questions: object }).questions).length);
      await new Promise((r) => setTimeout(r, 3));
      inFlight -= 1;
      return buildSystemOneHttpResponse(raw, (qid, choices) => {
        if (qid in fixedPicks) return fixedPicks[qid];
        return qid.startsWith('Q_tag_') ? 'active' : choices.includes('no') ? 'no' : choices[0];
      });
    });

    const lazyRunner = createDefaultTavernDecisionRunner({
      readConfig: makeLocalLlamaConfig,
      localResolver: () => ({ runtime: null, ensureLoaded: async () => fakeHandle }),
      isLocalWeightsInstalled: () => true,
      fetchImpl,
    });
    expect(lazyRunner).toBeDefined();
    expect(lazyRunner!.modelRevision).toBeUndefined();
    expect(lazyRunner!.maxConcurrency).toBe(1);
    expect(lazyRunner!.maxQuestionsPerRequest).toBe(6);

    const preset = makeNyGeminiStructuralFixture('preset-unified-bridge');
    const matrixOut = await compileRoleRoutingMatrix({
      preset,
      writingRulesSha256: computeSha256Hex('rules'),
      closurePromptVersion: 'v1',
      decisionRunner: lazyRunner,
      concurrency: 4,
    });
    expect(matrixOut.baseMatrix).toMatchObject({
      compilerBackend: 'decision_model',
      compileStatus: 'decision_full',
      smartAdaptSchemaVersion: TAVERN_SMART_ADAPT_SCHEMA_VERSION,
    });
    expect(matrixOut.recompiledCount).toBe(2);
    expect(matrixOut.fallbackBlockCount).toBe(0);
    expect(questionCounts).toEqual([4, 4]);
    expect(maxInFlight).toBe(1);
    expect(matrixOut.baseMatrix.smartAnnotations?.ny_09_anti_pos).toMatchObject({
      functionalCategory: 'prose_style',
      effectiveness: 'effective',
      source: 'decision_model',
    });
    // Tab 2 reason uses canonical blockCategory:conflictLevel format
    expect(
      matrixOut.baseMatrix.cells.find(
        (c) => c.role === 'prose_writer' && c.promptId === 'ny_09_anti_pos',
      )?.reason,
    ).toBe('decision_model:prose_style_pacing:medium');

    // P1 #2: local-decision-timeout keeps AbortError inside LocalLlamaOwner.runDecision,
    // while throwing plain Error('local-decision-timeout') to external callers (no live-turn abort)
    let innerErrName = '';
    const timeoutRunner = createDefaultTavernDecisionRunner({
      readConfig: makeLocalLlamaConfig,
      localResolver: () => ({
        registration,
        runtime: {
          assertSelection: () => {},
          async runDecision<T>(
            _b: unknown,
            sig: AbortSignal,
            physical: (s: AbortSignal, h: Record<string, string>, e?: string) => Promise<T>,
          ): Promise<T> {
            try {
              return await physical(sig, {}, 'http://127.0.0.1:18080');
            } catch (err) {
              innerErrName = err instanceof Error ? err.name : '';
              throw err;
            }
          },
        },
      }),
      fetchImpl: (_u, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    vi.useFakeTimers();
    try {
      const pending = timeoutRunner!
        .run({
          requestId: 'req-timeout-test',
          backend: 'llama-systemone',
          model: { keyId: 'local-llama-key', modelId: 'H2O-Lightning-4B-Q4_K_M' },
          rubricVersion: 'v1',
          adapterVersion: 'v1',
          purpose: 'scene-gate',
          input: [{ type: 'text', text: 'test' }],
          questions: [{ id: 'q1', type: 'choice', choices: ['a', 'b'], instructions: 'pick' }],
        })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60_500);
      const outerErr = await pending;
      expect(innerErrName).toBe('AbortError');
      expect(outerErr).toBeInstanceOf(Error);
      expect((outerErr as Error).name).toBe('Error');
      expect((outerErr as Error).message).toBe('local-decision-timeout');
    } finally {
      vi.useRealTimers();
    }

    const longPrompt = Array.from(
      { length: 9 },
      (_, i) => `段落${i + 1}：保持清晰克制的叙事节奏与准确的人物行动描写，避免重复修饰。`,
    ).join('\n\n');
    const segs = splitPromptIntoSegments(longPrompt).segments;
    expect((await classifySegmentsWithDecisionModel(segs, lazyRunner)).splitterBackend).toBe(
      'decision_model',
    );
    expect(Math.max(...questionCounts)).toBeLessThanOrEqual(6);

    expect(
      await judgeNovelizedCandidate({
        mode: 'deep_fusion',
        sanitizedInput: '保持冷峻白描句式，推进人物冲突。',
        candidate: '保持冷峻白描句式，推进人物冲突。',
        decisionRunner: lazyRunner,
      }),
    ).toMatchObject({ backend: 'decision_model', verdict: 'accept' });

    const gateRes = await evaluateConditionalBlocks({
      matrix: {
        ...matrixOut.baseMatrix,
        cells: [
          {
            role: 'prose_writer',
            promptId: 'dark-1',
            category: 'collab_framing',
            action: 'add_conditional',
            conflictLevel: 'low',
            replacesSlots: [],
            conditionTags: ['dark_conflict'],
            source: 'decision_model',
            reason: 'test',
          },
        ],
      },
      role: 'prose_writer',
      sceneContext: { sceneOutline: '暗杀对峙', ratingTrack: 'all_ages' },
      decisionRunner: lazyRunner,
    });
    expect(gateRes).toMatchObject({ backend: 'decision_model', matchedPromptIds: ['dark-1'] });
    expect(
      createDefaultTavernDecisionRunner({
        readConfig: makeLocalLlamaConfig,
        localResolver: () => fakeHandle,
        fetchImpl,
      })?.modelRevision,
    ).toBe('main');
  });
});

describe('Phase 2: unified single-pass scheduler, incremental disk persist, targetPromptId & cooldown', () => {
  it('persists incrementally per entry, emits unified progress with updatedEntryId, preserves cache on total failure & supports targetPromptId', async () => {
    const store = createTavernAssetStore({ baseDir: makeTmpDir('closure-p0-store-') });
    const diagnostics = createDiagnosticRingBuffer(50);
    const preset = makeNyGeminiStructuralFixture('preset-sched-v3');
    store.savePreset(preset);

    const events: TavernCompatPushEvent[] = [];
    const diskSnapshotsDuringRun: number[] = [];
    let currentTime = 1_000_000;
    let mode: 'partial' | 'all_ok' | 'all_fail' = 'partial';
    let currentRev = 'rev-1';
    let callIdx = 0;

    const runnerFactory = (): TavernDecisionRunner => ({
      backend: 'llama-systemone',
      model: { keyId: 'local', modelId: 'H2O-Lightning-4B-Q4_K_M' },
      modelRevision: currentRev,
      maxConcurrency: 1,
      async run(req) {
        callIdx += 1;
        await new Promise((r) => setTimeout(r, 3));
        if (mode === 'all_fail' || (mode === 'partial' && callIdx === 1)) {
          const timeoutErr = new Error('local-decision-timeout');
          timeoutErr.name = 'AbortError';
          throw timeoutErr;
        }
        return {
          requestId: req.requestId,
          backend: req.backend,
          model: req.model,
          modelRevision: req.modelRevision,
          rubricVersion: req.rubricVersion,
          adapterVersion: req.adapterVersion,
          answers: req.questions.map((q) =>
            q.type === 'noul'
              ? { id: q.id, type: 'noul' as const, value: req.requestId.includes('ny_75') }
              : {
                  id: q.id,
                  type: 'choice' as const,
                  value:
                    q.id === 'q_category'
                      ? 'craft_plot'
                      : q.id === 'q_conflict'
                        ? 'safe_add'
                        : q.id === 'q_prose_slot'
                          ? 'none'
                          : q.type === 'choice'
                            ? q.choices[0]!
                            : 'none',
                },
          ),
        };
      },
    });

    const scheduler = createTavernSmartCompileScheduler({
      store,
      diagnostics,
      closurePromptVersion: 'v1',
      getDecisionRunner: runnerFactory,
      pushEvent: (ev) => {
        events.push(ev);
        if (ev.type === 'matrix_progress' && ev.updatedEntryId) {
          const onDisk = store.findLatestRoutingMatrixForPreset(preset.id);
          diskSnapshotsDuringRun.push(
            Object.values(onDisk?.smartAnnotations ?? {}).filter(
              (a) => a.source === 'decision_model',
            ).length,
          );
        }
      },
      cooldownMs: 300_000,
      now: () => currentTime,
    });

    // Entry #1 throws AbortError('local-decision-timeout') -> per-entry fallback, NOT job abort!
    expect(scheduler.schedule({ presetId: preset.id })).toEqual({
      started: true,
      reason: 'started',
    });
    const manualRes = await executeTavernCompileMatrix(
      {
        store,
        diagnostics,
        closurePromptVersion: 'v1',
        getDecisionRunner: runnerFactory,
        smartScheduler: scheduler,
        pushEvent: (ev) => events.push(ev),
      },
      { presetId: preset.id },
    );
    expect(manualRes.ok).toBe(true);
    if (!manualRes.ok) return;

    expect(manualRes.matrix).toMatchObject({
      compilerBackend: 'decision_model',
      compileStatus: 'decision_partial',
      lastCompileErrorCode: 'local-decision-timeout',
      smartAdaptSchemaVersion: TAVERN_SMART_ADAPT_SCHEMA_VERSION,
    });
    expect(manualRes.matrix.decisionEntryCount).toBe(1);
    expect(manualRes.matrix.fallbackEntryCount).toBe(1);

    const progress = events.filter((e) => e.type === 'matrix_progress');
    expect(progress.every((p) => p.phase === 'unified')).toBe(true);
    expect(new Set(progress.map((e) => e.runId)).size).toBe(1);
    expect(
      progress.some(
        (p) =>
          p.updatedEntryId === 'ny_65_craft' && p.updatedAnnotation?.source === 'decision_model',
      ),
    ).toBe(true);
    expect(diskSnapshotsDuringRun.some((n) => n >= 1)).toBe(true);

    // On-demand single-entry evaluation (`targetPromptId`) on a disabled card merges without wiping other entries
    mode = 'all_ok';
    const singleRes = await executeTavernCompileMatrix(
      {
        store,
        diagnostics,
        closurePromptVersion: 'v1',
        getDecisionRunner: runnerFactory,
        smartScheduler: scheduler,
        pushEvent: (ev) => events.push(ev),
      },
      { presetId: preset.id, targetPromptId: 'ny_75_optional_off' },
    );
    expect(singleRes.ok).toBe(true);
    if (!singleRes.ok) return;
    expect(singleRes.cached).toBe(false);
    expect(singleRes.recompiledCount).toBe(1);
    expect(singleRes.matrix.smartAnnotations?.ny_75_optional_off).toMatchObject({
      functionalCategory: 'craft_plot',
      effectiveness: 'needs_novelize',
      source: 'decision_model',
    });
    expect(singleRes.matrix.smartAnnotations?.ny_65_craft?.source).toBe('decision_model');
    expect(singleRes.matrix.smartAnnotations?.ny_01_readme?.source).toBe('st_native');
    // Disabled targetPromptId never leaks into relaxedAuditDimensions or decrements active fallbackEntryCount
    expect(singleRes.matrix.fallbackEntryCount).toBe(1);
    expect(singleRes.matrix.relaxedAuditDimensions).toEqual([]);
    expect(
      events.some(
        (e) =>
          e.type === 'matrix_progress' &&
          e.phase === 'unified' &&
          e.updatedEntryId === 'ny_75_optional_off' &&
          e.updatedAnnotation?.effectiveness === 'needs_novelize',
      ),
    ).toBe(true);

    // P1 #1: Incremental decision_partial auto-resume after cancelling mid-run (entry 1/2 saved, entry 2/2 resumes & reuses entry 1!)
    const resumePreset = makeNyGeminiStructuralFixture('preset-resume-mid');
    store.savePreset(resumePreset);
    const seenResumeIds: string[] = [];
    let resumeRunnerMode: 'cancel_after_first' | 'complete_rest' = 'cancel_after_first';
    const cancelRef: { current?: () => void } = {};
    const resumeRunner: TavernDecisionRunner = {
      backend: 'llama-systemone',
      model: { keyId: 'local', modelId: 'H2O-Lightning-4B-Q4_K_M' },
      maxConcurrency: 1,
      async run(req, sig) {
        seenResumeIds.push(req.requestId);
        if (resumeRunnerMode === 'cancel_after_first' && seenResumeIds.length === 2) {
          cancelRef.current?.();
          if (sig?.aborted) {
            throw Object.assign(new Error('tavern-smart-compile-aborted'), { name: 'AbortError' });
          }
        }
        return {
          requestId: req.requestId,
          backend: req.backend,
          model: req.model,
          rubricVersion: req.rubricVersion,
          adapterVersion: req.adapterVersion,
          answers: req.questions.map((q) =>
            q.type === 'noul'
              ? { id: q.id, type: 'noul' as const, value: false }
              : {
                  id: q.id,
                  type: 'choice' as const,
                  value:
                    q.id === 'q_category'
                      ? 'craft_plot'
                      : q.id === 'q_conflict'
                        ? 'safe_add'
                        : 'none',
                },
          ),
        };
      },
    };
    const resumeSched = createTavernSmartCompileScheduler({
      store,
      diagnostics,
      closurePromptVersion: 'v1',
      getDecisionRunner: () => resumeRunner,
      pushEvent: (ev) => events.push(ev),
    });
    cancelRef.current = () => resumeSched.cancel({ presetId: resumePreset.id });
    await expect(resumeSched.compileAndWait({ presetId: resumePreset.id })).rejects.toThrow();
    const partialDisk = store.findLatestRoutingMatrixForPreset(resumePreset.id);
    expect(partialDisk?.compileStatus).toBe('decision_partial');
    expect(partialDisk?.decisionEntryCount).toBe(1);
    expect(partialDisk?.fallbackEntryCount).toBe(0);
    // Resuming MUST NOT say 'up_to_date'; it compiles ONLY entry #2 while reusing entry #1!
    resumeRunnerMode = 'complete_rest';
    seenResumeIds.length = 0;
    expect(resumeSched.schedule({ presetId: resumePreset.id })).toEqual({
      started: true,
      reason: 'started',
    });
    await resumeSched.waitForIdle();
    expect(seenResumeIds).toHaveLength(1);
    expect(seenResumeIds[0]).toContain('ny_65_craft');
    expect(store.findLatestRoutingMatrixForPreset(resumePreset.id)?.compileStatus).toBe(
      'decision_full',
    );
    // P1 #3: Single-entry failure emits status: 'failed' (never stuck running) & full compile waits for in-flight single-entry
    await expect(
      resumeSched.compileAndWait({ presetId: resumePreset.id, targetPromptId: 'missing-id' }),
    ).rejects.toThrow();
    expect(
      events.some(
        (e) =>
          e.type === 'matrix_progress' &&
          e.presetId === resumePreset.id &&
          e.status === 'failed' &&
          e.totalEntries === 1,
      ),
    ).toBe(true);
    resumeSched.disposeAll();

    // Total failure with force=true preserves superior v3 decision_model cache on disk & enforces cooldown
    mode = 'all_fail';
    expect(
      (await scheduler.compileAndWait({ presetId: preset.id, force: true })).preservedPreviousCache,
    ).toBe(true);
    expect(store.findLatestRoutingMatrixForPreset(preset.id)?.compilerBackend).toBe(
      'decision_model',
    );
    expect(scheduler.schedule({ presetId: preset.id })).toEqual({
      started: false,
      reason: 'cooldown',
    });
    currentRev = 'rev-2';
    expect(scheduler.schedule({ presetId: preset.id })).toEqual({
      started: false,
      reason: 'up_to_date',
    });

    const preset2 = makeNyGeminiStructuralFixture('preset-cooldown-2');
    store.savePreset(preset2);
    await scheduler.compileAndWait({ presetId: preset2.id, force: true });
    expect(scheduler.schedule({ presetId: preset2.id })).toEqual({
      started: false,
      reason: 'cooldown',
    });
    currentTime += 300_001;
    expect(scheduler.schedule({ presetId: preset2.id })).toEqual({
      started: true,
      reason: 'started',
    });
    await scheduler.waitForIdle();
    scheduler.disposeAll();
  });
});
