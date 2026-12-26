import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import {
  annotatePresetSmartHeuristically,
  annotatePromptHeuristically,
  computeMatrixCacheKey,
  countMatrixCompileWorkItems,
  isStNativeSystemSlot,
  prescreenPromptBlock,
  type TavernDecisionRunner,
} from '@closure/creative-domains/runtime/tavernCompat/compiler';
import {
  computeSha256Hex,
  dryRunCompileTavernPreset,
  parsePureXmlShellTag,
  pruneEmptyXmlShellSequence,
} from '@closure/creative-domains/runtime/tavernCompat/l1';
import {
  createDiagnosticRingBuffer,
  createTavernAssetStore,
  createTavernSmartCompileScheduler,
  executeDryRunPreset,
} from '@closure/creative-domains/runtime/tavernCompat/store';
import {
  executeTavernCompileMatrix,
  executeTavernQuery,
} from '@closure/creative-domains/runtime/tavernCompat/store/ipcQueryAndAllowlist';
import { readWritingRulesDigest } from '@closure/creative-domains/runtime/tavernCompat/store/runtimeSupport';

const tempDirs: string[] = [];
const makeTmpDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeRichProject(): string {
  const dir = makeTmpDir('closure-st-native-proj-');
  mkdirSync(path.join(dir, 'canon'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    'meta:\n  id: proj-st\n  title: 潮汐档案\n  author: 测试作者\n  rating_track: all_ages\n',
  );
  writeFileSync(
    path.join(dir, 'canon/cards.yaml'),
    'asset_cards:\n  - id: c1\n    type: character\n    name: 沈砚\n    role: protagonist\n    summary: 档案室值班员\n',
  );
  return dir;
}

/**
 * Sanitized structural fixture covering all 10 red-circled Ny-Gemini-1.4.6 entries
 * plus Layer 2 engineering guardrails and active Layer 3 pruning verification.
 */
export function makeNyGeminiStructuralFixture(id = 'preset-ny-gemini-fixture'): TavernPresetAsset {
  const mk = (
    identifier: string,
    name: string,
    content: string,
    extra?: Partial<TavernPresetPromptEntry>,
  ): TavernPresetPromptEntry => ({ identifier, name, role: 'system', content, ...extra });

  const p = (
    id: string,
    name: string,
    content: string,
    enabled: boolean,
    extra?: Partial<TavernPresetPromptEntry>,
  ) => ({ entry: mk(id, name, content, extra), enabled });
  const orderedSpecs = [
    p(
      'ny_01_readme',
      '#01 ⚠️使用介绍',
      '作者：Ny。本预设包含破限模块说明，严禁用于商业，免费分享，详见 discord / rentry。',
      false,
    ),
    p('main', '#03 Main Prompt', 'Primary narrative base prompt.', true, { system_prompt: true }),
    p('ny_04_user_open', '#04 <user>', '<user>\n以下是关于{{user}}的设定信息：', true),
    p('personaDescription', 'Persona Description', '', true, { marker: true, system_prompt: true }),
    p('ny_06_user_close', '#06 </user>', '</user>', true),
    p(
      'ny_09_anti_pos',
      '#09 防正能量',
      '保持冷峻现实主义基调，不强行大团圆说教，遵循冲突因果自然发展。',
      true,
    ),
    p(
      'ny_11_char_open',
      '#11 <character>',
      '# 不论剧情如何发展，均以<character></character>中规定的角色形象为准。<character>',
      true,
    ),
    p('charDescription', 'Char Description', '', true, { marker: true, system_prompt: true }),
    p('ny_16_char_close', '#16 </character>', '</character>\n</settings>', true),
    p('nsfw', '#18 NSFW Prompt', 'Auxiliary adult narrative slot.', false, { system_prompt: true }),
    p(
      'enhanceDefinitions',
      '#19 Enhance Definitions',
      'If you have more knowledge of {{char}}, add to lore.',
      true,
      { system_prompt: true, forbid_overrides: true },
    ),
    p('ny_22_img_ext', '#22 图片生成(需小白x)', '{{xbgetvar::NY.image_prompt}}', false),
    p('lwb_story_outline', '剧情地图', '', true),
    p('chatHistory', 'Chat History', '', true, { marker: true, system_prompt: true }),
    p('ny_27_slash', '/', '/', true),
    p('ny_59_order_open', '#59 <Order>', '<Order>\n请严格按照以下顺序执行写作要求：', true),
    p('ny_65_craft', '#65 叙事节奏', '场景按动作与潜台词自然推进，避免总结升华。', true),
    p(
      'ny_70_html_widget',
      '#70 前端卡片',
      '输出末尾附加 ```html\n<script>init()</script>\n```',
      true,
    ),
    p(
      'ny_75_optional_off',
      '#75 可选暗黑风格',
      '可选的冷冽悬疑笔触，强化环境压迫感与因果反噬。',
      false,
    ),
    p('ny_80_order_close', '#80 </Order>', '</Order>', true),
  ];

  return {
    id,
    name: 'Ny-Gemini Structural Fixture',
    prompts: orderedSpecs.map((s) => s.entry),
    prompt_order: [
      {
        character_id: 100001,
        order: orderedSpecs.map((s) => ({ identifier: s.entry.identifier, enabled: s.enabled })),
      },
    ],
    sampling: {},
    embeddedRegexScripts: [],
    embeddedScripts: [],
    sha256: computeSha256Hex(`${id}-v3`),
    importedAt: '2026-12-26T00:00:00.000Z',
    originalFilename: 'ny-gemini-fixture.json',
  };
}

describe('Layer 1 ST-native + Layer 2 minimal guardrails on all 10 Ny-Gemini entries & dry-run', () => {
  it('classifies all 10 red-circled Ny-Gemini entries accurately, preserves XML pairs, emits zero false alarms on disabled items & prunes Layer 3 targets', () => {
    const preset = makeNyGeminiStructuralFixture();
    const ann = annotatePresetSmartHeuristically(preset);

    const t = (id: string) => [
      ann[id]?.functionalCategory,
      ann[id]?.effectiveness,
      ann[id]?.source,
    ];
    expect(t('ny_01_readme')).toEqual(['note_comment', 'inert_shell', 'st_native']);
    expect(ann.ny_01_readme?.recommendedEnabled).toBeUndefined();
    for (const id of ['main', 'nsfw', 'enhanceDefinitions']) {
      expect(t(id)).toEqual(['st_system_slot', 'st_native_slot', 'st_native']);
      expect(ann[id]?.recommendedEnabled).toBeUndefined();
    }
    const xmlIds = [
      'ny_04_user_open',
      'ny_06_user_close',
      'ny_11_char_open',
      'ny_16_char_close',
      'ny_59_order_open',
      'ny_80_order_close',
      'ny_27_slash',
    ];
    for (const id of xmlIds) {
      expect(t(id)).toEqual(['xml_shell', 'inert_shell', 'st_native']);
      expect(ann[id]?.recommendedEnabled).toBeUndefined();
    }
    expect(t('ny_22_img_ext')).toEqual(['broken_extension', 'inert_extension', 'heuristic']);
    expect(ann.ny_22_img_ext?.recommendedEnabled).toBeUndefined();
    expect(t('lwb_story_outline')).toEqual(['broken_extension', 'inert_extension', 'heuristic']);
    expect(ann.lwb_story_outline?.recommendedEnabled).toBe(false);
    expect(t('ny_70_html_widget')).toEqual(['output_widget', 'recommend_disable', 'heuristic']);
    expect(ann.ny_70_html_widget?.recommendedEnabled).toBe(false);
    for (const id of ['ny_09_anti_pos', 'ny_65_craft', 'ny_75_optional_off']) {
      expect(t(id)).toEqual(['general_instruction', 'pending_analysis', 'heuristic']);
    }
    expect(
      countMatrixCompileWorkItems({
        preset,
        writingRulesSha256: computeSha256Hex('rules'),
        closurePromptVersion: 'v1',
        useDecisionModel: true,
      }),
    ).toBe(2);

    const h = (id: string, name: string, content: string, effectiveEnabled = true) =>
      annotatePromptHeuristically(
        { identifier: id, name, role: 'system', content },
        { inPromptOrder: true, effectiveEnabled },
      );
    expect(
      h('t_style', '文风规范', '<style>\n冷峻白描。{{getvar::tone}}\n</style>').effectiveness,
    ).toBe('pending_analysis');
    expect(
      h('t_css', '样式卡片', '<style>.card { color: #fff; }</style><div>p</div>'),
    ).toMatchObject({ functionalCategory: 'output_widget', effectiveness: 'recommend_disable' });
    expect(h('opt_char_intro', '角色介绍强化', '刻画角色首次出场细节动作。', false)).toMatchObject({
      functionalCategory: 'general_instruction',
      effectiveness: 'pending_analysis',
    });

    const xmlAltPreset: TavernPresetAsset = {
      ...preset,
      id: 'preset-xml-alt',
      prompts: [
        { identifier: 'u_open_on', name: '<user>', role: 'system', content: '<user>\nActive' },
        { identifier: 'u_open_off', name: '<user> alt', role: 'system', content: '<user>\nAlt' },
        { identifier: 'u_close_on', name: '</user>', role: 'system', content: '</user>' },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'u_open_on', enabled: true },
            { identifier: 'u_open_off', enabled: false },
            { identifier: 'u_close_on', enabled: true },
          ],
        },
      ],
    };
    const xmlAltAnn = annotatePresetSmartHeuristically(xmlAltPreset);
    for (const id of ['u_open_on', 'u_close_on']) {
      expect(xmlAltAnn[id]).toMatchObject({ functionalCategory: 'xml_shell', source: 'st_native' });
    }
    expect(parsePureXmlShellTag('<info>\n以下是当前故事背景与设定信息：')).toBeNull();
    expect(
      pruneEmptyXmlShellSequence([
        { identifier: 'n', hasOutput: true, xmlTag: parsePureXmlShellTag('<info>\n以下是背景：') },
        { identifier: 'c', hasOutput: true, xmlTag: parsePureXmlShellTag('</info>') },
      ]).prunedIds,
    ).toEqual([]);
    expect(
      dryRunCompileTavernPreset({ preset }).entries.find(
        (e) => e.identifier === 'ny_75_optional_off',
      )?.estimatedTokens,
    ).toBeGreaterThan(0);
    const store = createTavernAssetStore({ baseDir: makeTmpDir('closure-st-store-') });
    store.savePreset(preset);
    const withCtx = executeDryRunPreset(
      { store, closurePromptVersion: 'v1', isShowcaseSandbox: false },
      {
        kind: 'dry_run_preset',
        presetId: preset.id,
        track: 'all_ages',
        projectPath: makeRichProject(),
      },
    );
    expect(withCtx.hasProjectContext).toBe(true);
    expect(withCtx.markerSources.find((m) => m.marker === 'charDescription')?.preview).toContain(
      '沈砚',
    );
    expect(
      prescreenPromptBlock(
        {
          identifier: 't_p',
          name: 'T',
          role: 'system',
          content: '<world>{{getvar::lore}}</world>',
        },
        true,
      ).status,
    ).toBe('classify');
  });

  it('prevents AB-BA deadlock across same-tick and queued single-entry + full schedule ops, and keeps decision_partial until all active entries finish', async () => {
    const store = createTavernAssetStore({ baseDir: makeTmpDir('closure-fifo-store-') });
    const diagnostics = createDiagnosticRingBuffer(50);
    const makeRunner = (calledIds: string[]): TavernDecisionRunner => ({
      backend: 'llama-systemone',
      model: { keyId: 'local', modelId: 'H2O-Lightning-4B-Q4_K_M' },
      maxConcurrency: 1,
      async run(req) {
        calledIds.push(req.requestId);
        await new Promise((r) => setTimeout(r, 8));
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
    });

    const mkSched = (calls: string[] = []) =>
      createTavernSmartCompileScheduler({
        store,
        diagnostics,
        closurePromptVersion: 'v1',
        getDecisionRunner: () => makeRunner(calls),
        pushEvent: () => {},
      });
    const src = (m: TavernRoleRoutingMatrix | null | undefined, id: string) =>
      m?.smartAnnotations?.[id]?.source;
    // 1. Single-entry eval keeps decision_partial; schedule() compiles only remaining active entries.
    const presetPartial = makeNyGeminiStructuralFixture('preset-single-keeps-partial');
    store.savePreset(presetPartial);
    const partialCalls: string[] = [];
    const schedPartial = mkSched(partialCalls);
    const singleFirst = await schedPartial.compileAndWait({
      presetId: presetPartial.id,
      targetPromptId: 'ny_09_anti_pos',
    });
    expect(singleFirst.matrix.compileStatus).toBe('decision_partial');
    expect(src(singleFirst.matrix, 'ny_09_anti_pos')).toBe('decision_model');
    expect(singleFirst.matrix.smartAnnotations?.ny_65_craft?.effectiveness).toBe(
      'pending_analysis',
    );
    partialCalls.length = 0;
    expect(schedPartial.schedule({ presetId: presetPartial.id })).toEqual({
      started: true,
      reason: 'started',
    });
    await schedPartial.waitForIdle();
    expect(partialCalls).toHaveLength(1);
    expect(partialCalls[0]).toContain('ny_65_craft');
    expect(store.findLatestRoutingMatrixForPreset(presetPartial.id)?.compileStatus).toBe(
      'decision_full',
    );
    schedPartial.disposeAll();
    // 2. Deadlock regression (a): same-tick compileAndWait({ targetPromptId }) + schedule()
    const presetSameTick = makeNyGeminiStructuralFixture('preset-fifo-same-tick');
    store.savePreset(presetSameTick);
    const schedA = mkSched();
    const pSingle = schedA.compileAndWait({
      presetId: presetSameTick.id,
      targetPromptId: 'ny_75_optional_off',
    });
    expect(schedA.schedule({ presetId: presetSameTick.id })).toEqual({
      started: true,
      reason: 'started',
    });
    const [singleA] = await Promise.all([pSingle, schedA.waitForIdle()]);
    expect(src(singleA.matrix, 'ny_75_optional_off')).toBe('decision_model');
    const finalA = store.findLatestRoutingMatrixForPreset(presetSameTick.id);
    expect(finalA?.compileStatus).toBe('decision_full');
    expect([
      src(finalA, 'ny_75_optional_off'),
      src(finalA, 'ny_09_anti_pos'),
      src(finalA, 'ny_65_craft'),
    ]).toEqual(['decision_model', 'decision_model', 'decision_model']);
    schedA.disposeAll();
    // 3. Deadlock regression (b): S1 (running) + S2 (queued) + schedule() -> FIFO!
    const presetMulti = makeNyGeminiStructuralFixture('preset-fifo-s1-s2-full');
    store.savePreset(presetMulti);
    const schedB = mkSched();
    const s1 = schedB.compileAndWait({
      presetId: presetMulti.id,
      targetPromptId: 'ny_75_optional_off',
    });
    const s2 = schedB.compileAndWait({
      presetId: presetMulti.id,
      targetPromptId: 'ny_09_anti_pos',
    });
    expect(schedB.schedule({ presetId: presetMulti.id })).toEqual({
      started: true,
      reason: 'started',
    });
    await Promise.all([s1, s2, schedB.waitForIdle()]);
    const finalB = store.findLatestRoutingMatrixForPreset(presetMulti.id);
    expect(finalB?.compileStatus).toBe('decision_full');
    expect([
      src(finalB, 'ny_75_optional_off'),
      src(finalB, 'ny_09_anti_pos'),
      src(finalB, 'ny_65_craft'),
    ]).toEqual(['decision_model', 'decision_model', 'decision_model']);
    schedB.disposeAll();
  });

  it('supersedes stale Layer-1 decision_model annotations & cells across query, dry-run, cached compile, and single-entry eval while preserving Layer-3 craft entries', async () => {
    type AnnMap = TavernRoleRoutingMatrix['smartAnnotations'];
    const mkEntry = (
      identifier: string,
      name: string,
      content: string,
      system_prompt?: boolean,
    ): TavernPresetPromptEntry => ({ identifier, name, role: 'system', content, system_prompt });
    const makeSt = (
      id: string,
      cat: 'general_instruction' | 'craft_plot' = 'general_instruction',
    ) => ({
      identifier: id,
      functionalCategory: cat,
      effectiveness: 'effective' as const,
      reason: 'cached',
      source: 'decision_model' as const,
    });
    const staleCell = (
      promptId: string,
      role: 'prose_writer' | 'planner_director',
      action: 'overlay' | 'replace',
    ) => ({
      role,
      promptId,
      category: 'prose_style_pacing' as const,
      action,
      conflictLevel: 'none' as const,
      replacesSlots: action === 'replace' ? ['style'] : [],
      conditionTags: [],
      source: 'decision_model' as const,
      reason: 'stale',
    });
    const base = makeNyGeminiStructuralFixture('preset-st-native-11-03');
    const customShort = mkEntry(
      'uuid-custom-main-prompt',
      'main prompt',
      '<!--小说当前进度: 46/100-->\n任务与目的：**以延续storyline为目的输出**\n开始鲁取有效信息:',
      false,
    );
    const customLong = mkEntry(
      'uuid-custom-main-prompt-long',
      'Main Prompt',
      '请严格遵循以下长篇叙事要求与角色因果律，保持冷峻克制的第三人称视角。'.repeat(6),
      false,
    );
    const trailingOpen = mkEntry('ws_open', '<character >', '<character >\n说明');
    const added = [customShort, customLong, trailingOpen];
    const preset: TavernPresetAsset = {
      ...base,
      prompts: [...added, ...base.prompts],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            ...added.map((e) => ({ identifier: e.identifier, enabled: true })),
            ...base.prompt_order[0]!.order,
          ],
        },
      ],
    };
    const ann = annotatePresetSmartHeuristically(preset);
    const t3 = (m: AnnMap, id: string) => [
      m?.[id]?.functionalCategory,
      m?.[id]?.effectiveness,
      m?.[id]?.source,
    ];
    expect(
      isStNativeSystemSlot({ identifier: 'u-no', name: 'main prompt', system_prompt: false }),
    ).toBe(false);
    expect(t3(ann, customShort.identifier)).toEqual([
      'st_system_slot',
      'st_native_slot',
      'st_native',
    ]);
    expect(t3(ann, customLong.identifier)).toEqual([
      'general_instruction',
      'pending_analysis',
      'heuristic',
    ]);
    expect(t3(ann, 'ws_open')).toEqual(['xml_shell', 'inert_shell', 'st_native']);

    const store = createTavernAssetStore({ baseDir: makeTmpDir('closure-overlay-store-') });
    store.savePreset(preset);
    const rulesHash = readWritingRulesDigest(undefined).sha256;
    const cacheKey = computeMatrixCacheKey({
      presetSha256: preset.sha256,
      writingRulesSha256: rulesHash,
      closurePromptVersion: 'v1',
    });
    store.saveRoutingMatrix({
      cacheKey,
      presetId: preset.id,
      presetSha256: preset.sha256,
      writingRulesSha256: rulesHash,
      closurePromptVersion: 'v1',
      rubricVersion: 'closure-tavern-matrix-v1',
      compilerBackend: 'decision_model',
      compiledAt: '2026-12-26T00:00:00.000Z',
      cells: [
        staleCell('ny_11_char_open', 'prose_writer', 'replace'),
        staleCell(customShort.identifier, 'planner_director', 'overlay'),
        staleCell('ny_65_craft', 'prose_writer', 'overlay'),
      ],
      relaxedAuditDimensions: ['style'],
      monolithPromptIds: [],
      smartAdaptSchemaVersion: 3,
      compileStatus: 'decision_partial',
      smartAnnotations: {
        ny_11_char_open: makeSt('ny_11_char_open'),
        [customShort.identifier]: makeSt(customShort.identifier),
        ny_65_craft: makeSt('ny_65_craft', 'craft_plot'),
      },
    });
    const diagnostics = createDiagnosticRingBuffer(10);
    const assertAnns = (m: AnnMap) => {
      expect(t3(m, 'ny_11_char_open')).toEqual(['xml_shell', 'inert_shell', 'st_native']);
      expect(t3(m, customShort.identifier)).toEqual([
        'st_system_slot',
        'st_native_slot',
        'st_native',
      ]);
      expect(t3(m, 'ny_65_craft')).toEqual(['craft_plot', 'effective', 'decision_model']);
    };
    const assertMatrix = (m: TavernRoleRoutingMatrix | null | undefined) => {
      assertAnns(m?.smartAnnotations);
      const cell = (id: string, role?: string) =>
        m?.cells.find((c) => c.promptId === id && (!role || c.role === role));
      const c11 = cell('ny_11_char_open');
      const cSh = cell(customShort.identifier, 'planner_director');
      const c65 = cell('ny_65_craft');
      expect([
        c11?.action,
        c11?.source,
        cSh?.action,
        cSh?.source,
        c65?.action,
        c65?.source,
      ]).toEqual(['skip', 'heuristic', 'skip', 'heuristic', 'overlay', 'decision_model']);
    };
    const qDeps = {
      store,
      diagnostics,
      closurePromptVersion: 'v1',
      getSandboxController: () => null,
      isShowcaseSandbox: false,
    };
    const qRes = executeTavernQuery(qDeps, { kind: 'routing_matrix', presetId: preset.id });
    if (qRes.kind === 'routing_matrix') assertMatrix(qRes.matrix);
    const dryRes = executeDryRunPreset(qDeps, {
      kind: 'dry_run_preset',
      presetId: preset.id,
      track: 'all_ages',
    });
    assertAnns(
      Object.fromEntries(
        dryRes.entries.flatMap((e) =>
          e.annotation ? [[e.identifier, e.annotation] as const] : [],
        ),
      ),
    );
    const cDeps = { store, diagnostics, closurePromptVersion: 'v1', pushEvent: () => {} };
    const cHit = await executeTavernCompileMatrix(cDeps, { presetId: preset.id });
    expect(cHit.ok && cHit.cached).toBe(true);
    if (cHit.ok) assertMatrix(cHit.matrix);
    const cSingle = await executeTavernCompileMatrix(cDeps, {
      presetId: preset.id,
      targetPromptId: 'ny_75_optional_off',
      preferHeuristicOnly: true,
    });
    expect(cSingle.ok).toBe(true);
    if (cSingle.ok) assertMatrix(cSingle.matrix);
    assertMatrix(store.findLatestRoutingMatrixForPreset(preset.id));
  });
});
