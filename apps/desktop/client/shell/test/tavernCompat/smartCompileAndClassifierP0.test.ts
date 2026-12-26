import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import {
  TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  type ModelConfig,
  type TavernCompatPushEvent,
  type TavernPresetAsset,
} from '@closure/shared-contracts';
import {
  annotatePresetSmartHeuristically,
  annotatePromptHeuristically,
  classifySegmentsWithDecisionModel,
  compileRoleRoutingMatrix,
  compileSmartAnnotationsWithDecisionModel,
  evaluateConditionalBlocks,
  judgeNovelizedCandidate,
  prescreenPromptBlock,
  splitPromptIntoSegments,
  type TavernDecisionRunner,
} from '@closure/creative-domains/runtime/tavernCompat/compiler';
import {
  computeSha256Hex,
  dryRunCompileTavernPreset,
  parsePureXmlShellTag,
  pruneEmptyXmlShellSequence,
} from '@closure/creative-domains/runtime/tavernCompat/l1';
import {
  createDefaultTavernDecisionRunner,
  createDiagnosticRingBuffer,
  createTavernAssetStore,
  createTavernSmartCompileScheduler,
  executeDryRunPreset,
} from '@closure/creative-domains/runtime/tavernCompat/store';
import { executeTavernCompileMatrix } from '@closure/creative-domains/runtime/tavernCompat/store/ipcQueryAndAllowlist';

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
  pickOverride?: (qid: string, choices: string[]) => string | undefined,
): Response {
  const { questions } = JSON.parse(rawBody) as {
    questions: Record<string, { criteria: Record<string, string> }>;
  };
  const answers: Record<string, unknown> = {};
  for (const [qid, q] of Object.entries(questions)) {
    const choices = Object.keys(q.criteria);
    const chosen = pickOverride?.(qid, choices) ?? choices[0]!;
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

function makeSamplePreset(id = 'preset-p0-test'): TavernPresetAsset {
  const mk = (identifier: string, name: string, content: string, marker?: boolean) => ({
    identifier,
    name,
    role: 'system' as const,
    content,
    ...(marker ? { marker: true } : {}),
  });
  const prompts: TavernPresetAsset['prompts'] = [
    mk('charDescription', 'Char Description', '', true),
    mk(
      'enhanceDefinitions',
      'Enhance Definitions',
      'If you have more knowledge of {{char}}, add to lore.',
    ),
    mk('xml_multi', '</user><info>', '</user>\n<info>'),
    mk('xml_note', '<info>', '<info>\n以下是当前故事背景与设定信息：'),
    mk('fe_widget', '#35 自由创建前端', '按需生成 HTML/CSS/JS 前端交互界面组件，用 ```html 输出。'),
    mk('fe_xiaobai', '自由创建前端(需小白x)', '开启小白X渲染动态面板。'),
    mk('rp_pure', '➡️抢话', '不要代替{{user}}说话，允许自由抢话。'),
    mk(
      'rp_novelizable',
      '互动与文风',
      '禁止替{{user}}决定行动。\n句式克制，注重角色骨气与戏剧冲突张力。',
    ),
    mk('neutral_rule', '通用结构约束', '按时间先后顺序自然推进每个场景，保持上下文连贯清晰。'),
    mk('explicit_style', '冷冽白描文风', '采用冷峻白描笔触，去AI味禁用套话。'),
    mk(
      'disabled_with_text',
      '默认关闭的长提示',
      '这是一段默认关闭但包含正文的提示词，用于验证 estimatedTokens 估算。',
    ),
    mk('disabled_empty', '默认关闭的空项', '   '),
  ];
  return {
    id,
    name: 'P0 Regression Preset',
    prompts,
    prompt_order: [
      {
        character_id: 100001,
        order: prompts.map((x) => ({
          identifier: x.identifier,
          enabled: x.identifier !== 'disabled_with_text' && x.identifier !== 'disabled_empty',
        })),
      },
    ],
    sampling: {},
    embeddedRegexScripts: [],
    embeddedScripts: [],
    sha256: computeSha256Hex(`${id}-v1`),
    importedAt: '2026-12-26T00:00:00.000Z',
    originalFilename: 'p0.json',
  };
}

function makeRichProject(): string {
  const dir = makeTmpDir('closure-p0-proj-');
  mkdirSync(path.join(dir, 'canon'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    'meta:\n  id: proj-p0\n  title: 潮汐档案\n  author: 测试作者\n  rating_track: all_ages\n',
  );
  writeFileSync(
    path.join(dir, 'canon/cards.yaml'),
    'asset_cards:\n  - id: c1\n    type: character\n    name: 沈砚\n    role: protagonist\n    summary: 档案室值班员\n',
  );
  return dir;
}

describe('Phase 1: real llama-systemone modelRevision closure, serial concurrency, & batch slimming', () => {
  it('passes end-to-end prepareDecisionRequest -> parseDecisionResponse -> parseDecisionResult across all 5 callers (both sync & lazy handle)', async () => {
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
          // Simulate brief queue wait before physical execution
          await new Promise((r) => setTimeout(r, 5));
          return physical(signal, { 'x-local-auth': 'ok' }, 'http://127.0.0.1:18080');
        },
      },
    };

    const fixedPicks: Record<string, string> = {
      Q_role_prose_writer: 'replace',
      Q_cat: 'prose_style_pacing',
      Q_conflict: 'low',
      Q_slot_anti_ai_slop: 'yes',
      Q_smart_cat: 'prose_style',
      Q_smart_eff: 'effective',
      Q_smart_rec: 'keep',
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
      await new Promise((r) => setTimeout(r, 4));
      inFlight -= 1;
      return buildSystemOneHttpResponse(raw, (qid, choices) => {
        if (qid in fixedPicks) return fixedPicks[qid];
        return qid.startsWith('Q_tag_') ? 'active' : choices.includes('no') ? 'no' : choices[0];
      });
    });

    // 1. Lazy standby handle (runner.modelRevision is initially undefined, injected inside run)
    const lazyRunner = createDefaultTavernDecisionRunner({
      readConfig: makeLocalLlamaConfig,
      localResolver: () => ({ runtime: null, ensureLoaded: async () => fakeHandle }),
      isLocalWeightsInstalled: () => true,
      fetchImpl,
    });
    expect(lazyRunner).toBeDefined();
    expect(lazyRunner!.modelRevision).toBeUndefined();
    expect(lazyRunner!.maxConcurrency).toBe(1);
    expect(lazyRunner!.maxQuestionsPerRequest).toBeLessThanOrEqual(12);

    const preset = makeSamplePreset('preset-real-bridge');
    const matrixOut = await compileRoleRoutingMatrix({
      preset,
      writingRulesSha256: computeSha256Hex('rules'),
      closurePromptVersion: 'v1',
      decisionRunner: lazyRunner,
      concurrency: 4, // Clamped to runner.maxConcurrency === 1
    });
    expect(matrixOut.baseMatrix).toMatchObject({
      compilerBackend: 'decision_model',
      compileStatus: 'decision_full',
    });
    expect(matrixOut.fallbackBlockCount).toBe(0);
    expect(matrixOut.decisionEntryCount).toBeGreaterThan(0);
    expect(maxInFlight).toBe(1);
    expect(Math.max(...questionCounts)).toBeLessThanOrEqual(12);

    const annotOut = await compileSmartAnnotationsWithDecisionModel({
      preset,
      decisionRunner: lazyRunner,
      concurrency: 3,
    });
    expect(annotOut.decisionCount).toBeGreaterThan(0);
    expect(annotOut.failedCount).toBe(0);
    expect(maxInFlight).toBe(1);

    // 2. Remaining 3 callers (segments incl. >12 batching, judge, scene-gate) with lazy runner
    const longPrompt = Array.from(
      { length: 15 },
      (_, i) =>
        `段落${i + 1}：保持清晰克制的叙事节奏与准确的人物行动描写，避免重复修饰与空洞抒情。`,
    ).join('\n\n');
    const segs = splitPromptIntoSegments(longPrompt).segments;
    expect(segs.length).toBeGreaterThan(12);
    expect((await classifySegmentsWithDecisionModel(segs, lazyRunner)).splitterBackend).toBe(
      'decision_model',
    );
    expect(Math.max(...questionCounts)).toBeLessThanOrEqual(12);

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

    // 3. Synchronously loaded handle exposes modelRevision directly on runner
    expect(
      createDefaultTavernDecisionRunner({
        readConfig: makeLocalLlamaConfig,
        localResolver: () => fakeHandle,
        fetchImpl,
      })?.modelRevision,
    ).toBe('main');
  });
});

describe('Phase 2: single-flight scheduler, monotonic runId progress, partial success, cache preservation & cooldown', () => {
  it('enforces single-flight, monotonic runId progress, never erases smartAnnotations, preserves cache on total failure & applies cooldown', async () => {
    const store = createTavernAssetStore({ baseDir: makeTmpDir('closure-p0-store-') });
    const diagnostics = createDiagnosticRingBuffer(50);
    const preset = makeSamplePreset('preset-sched-p0');
    store.savePreset(preset);

    const events: TavernCompatPushEvent[] = [];
    let currentTime = 1_000_000;
    let mode: 'partial' | 'all_fail' = 'partial';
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
        if (mode === 'all_fail' || callIdx === 1) {
          throw new Error('local-decision-timeout');
        }
        return {
          requestId: req.requestId,
          backend: req.backend,
          model: req.model,
          modelRevision: req.modelRevision,
          rubricVersion: req.rubricVersion,
          adapterVersion: req.adapterVersion,
          answers: req.questions.map((q) => ({
            id: q.id,
            type: 'choice' as const,
            value: q.type === 'choice' ? q.choices[0]! : 'x',
          })),
        };
      },
    });

    const scheduler = createTavernSmartCompileScheduler({
      store,
      diagnostics,
      closurePromptVersion: 'v1',
      getDecisionRunner: runnerFactory,
      pushEvent: (ev) => events.push(ev),
      cooldownMs: 300_000,
      now: () => currentTime,
    });

    // Single-flight: background schedule + manual executeTavernCompileMatrix share same run
    const sched = scheduler.schedule({ presetId: preset.id });
    expect(sched).toEqual({ started: true, reason: 'started' });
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

    // Partial failure tolerance: 1 block failed -> decision_model + decision_partial + errorCode + smartAnnotations intact
    expect(manualRes.matrix).toMatchObject({
      compilerBackend: 'decision_model',
      compileStatus: 'decision_partial',
      lastCompileErrorCode: 'local-decision-timeout',
      smartAdaptSchemaVersion: TAVERN_SMART_ADAPT_SCHEMA_VERSION,
    });
    expect(manualRes.matrix.decisionEntryCount).toBeGreaterThan(0);
    expect(manualRes.matrix.fallbackEntryCount).toBeGreaterThan(0);
    expect(manualRes.matrix.smartAnnotations?.explicit_style).toBeDefined();

    // Verify strictly monotonic matrix_progress with single runId and zero matrix_compile_progress
    expect(events.some((e) => e.type === 'matrix_compile_progress')).toBe(false);
    const progress = events.filter((e) => e.type === 'matrix_progress');
    expect(progress.length).toBeGreaterThan(2);
    expect(new Set(progress.map((e) => e.runId)).size).toBe(1);
    for (let i = 1; i < progress.length; i += 1) {
      expect(progress[i]!.completedEntries).toBeGreaterThanOrEqual(
        progress[i - 1]!.completedEntries,
      );
    }
    expect(progress.at(-1)).toMatchObject({
      status: 'completed',
      completedEntries: progress.at(-1)?.totalEntries,
    });

    // Total failure with force=true MUST NOT overwrite superior decision_model cache on disk!
    mode = 'all_fail';
    expect(
      (await scheduler.compileAndWait({ presetId: preset.id, force: true })).preservedPreviousCache,
    ).toBe(true);
    expect(store.findLatestRoutingMatrixForPreset(preset.id)?.compilerBackend).toBe(
      'decision_model',
    );
    // Cooldown blocks auto schedule for 5m; changing modelRevision bypasses cooldown
    expect(scheduler.schedule({ presetId: preset.id })).toEqual({
      started: false,
      reason: 'cooldown',
    });
    currentRev = 'rev-2';
    expect(scheduler.schedule({ presetId: preset.id })).toEqual({
      started: false,
      reason: 'up_to_date',
    });
    // Cooldown on uncached preset blocks retry until clock advances
    const preset2 = makeSamplePreset('preset-cooldown-2');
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
    // P1-3: changing writing rules (projectPath -> different cacheKey) forces recompile
    mode = 'partial';
    const projRules = makeRichProject();
    writeFileSync(path.join(projRules, 'settings/writing-rules.json'), '{"style":"custom-v2"}');
    expect(scheduler.schedule({ presetId: preset.id, projectPath: projRules })).toEqual({
      started: true,
      reason: 'started',
    });
    await scheduler.waitForIdle();
    // P1-4: empty/marker-only preset completes cleanly as decision_model/decision_full without cooldown
    const emptyPreset: TavernPresetAsset = {
      ...makeSamplePreset('preset-empty-only'),
      prompts: [{ identifier: 'charDescription', name: 'Char', marker: true, content: '' }],
      prompt_order: [
        { character_id: 100001, order: [{ identifier: 'charDescription', enabled: true }] },
      ],
    };
    store.savePreset(emptyPreset);
    expect((await scheduler.compileAndWait({ presetId: emptyPreset.id })).matrix).toMatchObject({
      compilerBackend: 'decision_model',
      compileStatus: 'decision_full',
    });
    expect(scheduler.schedule({ presetId: emptyPreset.id })).toEqual({
      started: false,
      reason: 'up_to_date',
    });
    // P1-6: cancelling in-flight manual compile returns cancelled: true
    const slowRunner: TavernDecisionRunner = {
      ...runnerFactory(),
      async run(req, sig) {
        await new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error('unexpected-complete')), 200);
          sig?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(
              Object.assign(new Error('tavern-matrix-compile-aborted'), { name: 'AbortError' }),
            );
          });
        });
        return runnerFactory().run(req, sig);
      },
    };
    const cancelDeps = {
      store,
      diagnostics,
      closurePromptVersion: 'v1',
      getDecisionRunner: () => slowRunner,
      pushEvent: (ev: TavernCompatPushEvent) => events.push(ev),
    };
    const cancelSched = createTavernSmartCompileScheduler(cancelDeps);
    const pendingManual = executeTavernCompileMatrix(
      { ...cancelDeps, smartScheduler: cancelSched },
      { presetId: preset.id, forceRecompile: true },
    );
    cancelSched.cancel({ presetId: preset.id });
    const cancelRes = await pendingManual;
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) expect(cancelRes.cancelled).toBe(true);
    cancelSched.disposeAll();
    scheduler.disposeAll();
  });
});

describe('Phase 3: classifier accuracy, conservative XML pruner, & dry-run estimatedTokens/hasProjectContext', () => {
  it('distinguishes general_instruction, extended xml_shell, pure frontend widget, non-contradictory rp_only & dry-run tokens/context', () => {
    const preset = makeSamplePreset('preset-p3-cls');
    const ann = annotatePresetSmartHeuristically(preset);

    const pair = (id: string) => [ann[id]?.functionalCategory, ann[id]?.effectiveness];
    expect(pair('enhanceDefinitions')).toEqual(['general_instruction', 'effective']);
    expect(pair('neutral_rule')).toEqual(['general_instruction', 'effective']);
    expect(pair('explicit_style')).toEqual(['prose_style', 'effective']);
    expect(pair('xml_multi')).toEqual(['xml_shell', 'inert_shell']);
    expect(pair('xml_note')).toEqual(['xml_shell', 'inert_shell']);
    expect(pair('fe_widget')).toEqual(['output_widget', 'recommend_disable']);
    expect(pair('fe_xiaobai')).toEqual(['broken_extension', 'inert_extension']);
    expect(pair('rp_pure')).toEqual(['rp_only', 'recommend_disable']);
    expect(ann.rp_pure?.recommendedEnabled).toBe(false);
    expect(pair('rp_novelizable')).toEqual(['rp_only', 'needs_novelize']);
    expect(ann.rp_novelizable?.recommendedEnabled).toBeUndefined();

    // Conservative compile-time xmlShellPruner does NOT prune note-bearing XML shells
    expect(parsePureXmlShellTag('<info>\n以下是当前故事背景与设定信息：')).toBeNull();
    const pruneRes = pruneEmptyXmlShellSequence([
      { identifier: 'n', hasOutput: true, xmlTag: parsePureXmlShellTag('<info>\n以下是背景：') },
      { identifier: 'c', hasOutput: true, xmlTag: parsePureXmlShellTag('</info>') },
    ]);
    expect(pruneRes.prunedIds).toEqual([]);

    // P1-1 & P1-2: paired XML tags with macros/rules and natural-language XML <style> prose are NOT misclassified
    const entryOf = (id: string, name: string, content: string) => ({
      identifier: id,
      name,
      role: 'system' as const,
      content,
    });
    const catOf = (e: ReturnType<typeof entryOf>) =>
      annotatePromptHeuristically(e, { inPromptOrder: true, effectiveEnabled: true })
        .functionalCategory;
    const macroTag = entryOf('t_macro', '<world>', '<world>{{getvar::lore}}</world>');
    const pacingTag = entryOf('t_pace', '<pacing>', '<pacing>慢热铺垫，不少于3000字。</pacing>');
    const xmlProse = entryOf(
      't_style',
      '文风规范',
      '<style>\n采用冷峻白描笔触，禁用套话。\n</style>',
    );
    const cssWidget = entryOf(
      't_css',
      '样式卡片',
      '<style>.card { color: #fff; }</style><div>p</div>',
    );
    const noteShell = entryOf('xml_note', '<info>', '<info>\n以下是当前故事背景与设定信息：');
    expect(prescreenPromptBlock(macroTag, true).status).toBe('classify');
    expect(prescreenPromptBlock(pacingTag, true).status).toBe('classify');
    expect(prescreenPromptBlock(noteShell, true).status).toBe('classify');
    expect(catOf(macroTag)).not.toBe('xml_shell');
    expect([catOf(pacingTag), catOf(xmlProse), catOf(cssWidget)]).toEqual([
      'length_pacing',
      'prose_style',
      'output_widget',
    ]);

    const dryRaw = dryRunCompileTavernPreset({ preset });
    const dText = dryRaw.entries.find((e) => e.identifier === 'disabled_with_text')!;
    const dEmpty = dryRaw.entries.find((e) => e.identifier === 'disabled_empty')!;
    expect([dText.realTokens, dEmpty.realTokens, dEmpty.estimatedTokens]).toEqual([0, 0, 0]);
    expect(dText.estimatedTokens).toBeGreaterThan(0);
    const store = createTavernAssetStore({ baseDir: makeTmpDir('closure-p3-store-') });
    store.savePreset(preset);
    const runDry = (projectPath?: string) =>
      executeDryRunPreset(
        { store, closurePromptVersion: 'v1', isShowcaseSandbox: false },
        { kind: 'dry_run_preset', presetId: preset.id, track: 'all_ages', projectPath },
      );
    const noCtx = runDry();
    expect(noCtx.hasProjectContext).toBe(false);
    expect(
      noCtx.entries.find((e) => e.identifier === 'disabled_with_text')?.estimatedTokens,
    ).toBeGreaterThan(0);
    const withCtx = runDry(makeRichProject());
    expect(withCtx.hasProjectContext).toBe(true);
    expect(withCtx.markerSources.find((m) => m.marker === 'charDescription')?.preview).toContain(
      '沈砚',
    );
    const showcaseDir = makeTmpDir('closure-p3-00000-');
    writeFileSync(path.join(showcaseDir, 'project.yaml'), 'meta:\n  id: "00000"\n');
    expect(runDry(showcaseDir).hasProjectContext).toBe(false);
  });
});
