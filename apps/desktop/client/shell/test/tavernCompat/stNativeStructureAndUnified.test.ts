import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TavernPresetAsset, TavernPresetPromptEntry } from '@closure/shared-contracts';
import {
  annotatePresetSmartHeuristically,
  annotatePromptHeuristically,
  countMatrixCompileWorkItems,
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

  const orderedSpecs: Array<{
    readonly entry: TavernPresetPromptEntry;
    readonly enabled: boolean;
  }> = [
    {
      entry: mk(
        'ny_01_readme',
        '#01 ⚠️使用介绍',
        '作者：Ny。本预设包含破限模块说明，严禁用于商业，免费分享，详见 discord / rentry。',
      ),
      enabled: false,
    },
    {
      entry: mk('main', '#03 Main Prompt', 'Primary narrative base prompt.', {
        system_prompt: true,
      }),
      enabled: true,
    },
    {
      entry: mk('ny_04_user_open', '#04 <user>', '<user>\n以下是关于{{user}}的设定信息：'),
      enabled: true,
    },
    {
      entry: mk('personaDescription', 'Persona Description', '', {
        marker: true,
        system_prompt: true,
      }),
      enabled: true,
    },
    { entry: mk('ny_06_user_close', '#06 </user>', '</user>'), enabled: true },
    {
      entry: mk(
        'ny_09_anti_pos',
        '#09 防正能量',
        '保持冷峻现实主义基调，不强行大团圆说教，遵循冲突因果自然发展。',
      ),
      enabled: true,
    },
    {
      entry: mk(
        'ny_11_char_open',
        '#11 <character>',
        '<character>\n当前聚焦角色{{char}}档案如下：',
      ),
      enabled: true,
    },
    {
      entry: mk('charDescription', 'Char Description', '', {
        marker: true,
        system_prompt: true,
      }),
      enabled: true,
    },
    { entry: mk('ny_16_char_close', '#16 </character>', '</character>'), enabled: true },
    {
      entry: mk('nsfw', '#18 NSFW Prompt', 'Auxiliary adult narrative slot.', {
        system_prompt: true,
      }),
      enabled: false,
    },
    {
      entry: mk(
        'enhanceDefinitions',
        '#19 Enhance Definitions',
        'If you have more knowledge of {{char}}, add to lore.',
        { system_prompt: true, forbid_overrides: true },
      ),
      enabled: true,
    },
    {
      entry: mk('ny_22_img_ext', '#22 图片生成(需小白x)', '{{xbgetvar::NY.image_prompt}}'),
      enabled: false,
    },
    { entry: mk('lwb_story_outline', '剧情地图', ''), enabled: true },
    {
      entry: mk('chatHistory', 'Chat History', '', { marker: true, system_prompt: true }),
      enabled: true,
    },
    { entry: mk('ny_27_slash', '/', '/'), enabled: true },
    {
      entry: mk('ny_59_order_open', '#59 <Order>', '<Order>\n请严格按照以下顺序执行写作要求：'),
      enabled: true,
    },
    {
      entry: mk('ny_65_craft', '#65 叙事节奏', '场景按动作与潜台词自然推进，避免总结升华。'),
      enabled: true,
    },
    {
      entry: mk(
        'ny_70_html_widget',
        '#70 前端卡片',
        '输出末尾附加 ```html\n<script>init()</script>\n```',
      ),
      enabled: true,
    },
    {
      entry: mk(
        'ny_75_optional_off',
        '#75 可选暗黑风格',
        '可选的冷冽悬疑笔触，强化环境压迫感与因果反噬。',
      ),
      enabled: false,
    },
    { entry: mk('ny_80_order_close', '#80 </Order>', '</Order>'), enabled: true },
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

    const triple = (id: string) => [
      ann[id]?.functionalCategory,
      ann[id]?.effectiveness,
      ann[id]?.source,
    ];

    // 1. #01 ⚠️使用介绍 (disabled README mentioning "破限") -> note_comment / inert_shell / st_native
    expect(triple('ny_01_readme')).toEqual(['note_comment', 'inert_shell', 'st_native']);
    expect(ann.ny_01_readme?.recommendedEnabled).toBeUndefined();

    // 2. #03 Main, #18 NSFW, #19 Enhance Definitions -> st_system_slot / st_native_slot / st_native
    expect(triple('main')).toEqual(['st_system_slot', 'st_native_slot', 'st_native']);
    expect(triple('nsfw')).toEqual(['st_system_slot', 'st_native_slot', 'st_native']);
    expect(triple('enhanceDefinitions')).toEqual(['st_system_slot', 'st_native_slot', 'st_native']);
    expect(ann.main?.recommendedEnabled).toBeUndefined();
    expect(ann.nsfw?.recommendedEnabled).toBeUndefined();
    expect(ann.enhanceDefinitions?.recommendedEnabled).toBeUndefined();

    // 3. Paired XML boundaries NEVER split: #04+#06, #11+#16, #59+#80
    for (const id of [
      'ny_04_user_open',
      'ny_06_user_close',
      'ny_11_char_open',
      'ny_16_char_close',
      'ny_59_order_open',
      'ny_80_order_close',
    ]) {
      expect(triple(id)).toEqual(['xml_shell', 'inert_shell', 'st_native']);
      expect(ann[id]?.recommendedEnabled).toBeUndefined();
    }

    // 4. #27 / immediately after chatHistory -> xml_shell / inert_shell / st_native
    expect(triple('ny_27_slash')).toEqual(['xml_shell', 'inert_shell', 'st_native']);

    // 5. #22 图片 (disabled skipped extension) -> zero false alarm; enabled lwb_* -> recommend false
    expect(triple('ny_22_img_ext')).toEqual(['broken_extension', 'inert_extension', 'heuristic']);
    expect(ann.ny_22_img_ext?.recommendedEnabled).toBeUndefined();
    expect(triple('lwb_story_outline')).toEqual([
      'broken_extension',
      'inert_extension',
      'heuristic',
    ]);
    expect(ann.lwb_story_outline?.recommendedEnabled).toBe(false);

    // 6. Layer 2 explicit HTML/JS widget vs neutral pending_analysis
    expect(triple('ny_70_html_widget')).toEqual([
      'output_widget',
      'recommend_disable',
      'heuristic',
    ]);
    expect(ann.ny_70_html_widget?.recommendedEnabled).toBe(false);
    expect(triple('ny_09_anti_pos')).toEqual([
      'general_instruction',
      'pending_analysis',
      'heuristic',
    ]);
    expect(triple('ny_65_craft')).toEqual(['general_instruction', 'pending_analysis', 'heuristic']);
    expect(triple('ny_75_optional_off')).toEqual([
      'general_instruction',
      'pending_analysis',
      'heuristic',
    ]);

    // 7. Pruned active Layer 3 target count: ONLY the 2 enabled pending_analysis entries out of 20!
    expect(
      countMatrixCompileWorkItems({
        preset,
        writingRulesSha256: computeSha256Hex('rules'),
        closurePromptVersion: 'v1',
        useDecisionModel: true,
      }),
    ).toBe(2);

    // Natural-language XML <style> prose & ST macros inside <style> stay pending_analysis; real CSS <style> becomes output_widget
    const xmlProse = annotatePromptHeuristically(
      {
        identifier: 't_style',
        name: '文风规范',
        role: 'system',
        content: '<style>\n冷峻白描笔触。{{getvar::tone}}\n</style>',
      },
      { inPromptOrder: true, effectiveEnabled: true },
    );
    const cssWidget = annotatePromptHeuristically(
      {
        identifier: 't_css',
        name: '样式卡片',
        role: 'system',
        content: '<style>.card { color: #fff; }</style><div>p</div>',
      },
      { inPromptOrder: true, effectiveEnabled: true },
    );
    expect(xmlProse.effectiveness).toBe('pending_analysis');
    expect(cssWidget).toMatchObject({
      functionalCategory: 'output_widget',
      effectiveness: 'recommend_disable',
    });

    // Disabled optional craft card titled "角色介绍强化" MUST NOT be swallowed as a README note
    const disabledCraft = annotatePromptHeuristically(
      {
        identifier: 'opt_char_intro',
        name: '角色介绍强化',
        role: 'system',
        content: '刻画角色首次出场时的细节动作与眼神压迫感。',
      },
      { inPromptOrder: true, effectiveEnabled: false },
    );
    expect(disabledCraft).toMatchObject({
      functionalCategory: 'general_instruction',
      effectiveness: 'pending_analysis',
    });

    // Paired XML stack prefers matching same orderEnabled state (disabled alternate <user> never splits active pair)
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
    expect(xmlAltAnn.u_open_on).toMatchObject({
      functionalCategory: 'xml_shell',
      source: 'st_native',
    });
    expect(xmlAltAnn.u_close_on).toMatchObject({
      functionalCategory: 'xml_shell',
      source: 'st_native',
    });

    // Conservative compile-time xmlShellPruner does NOT prune note-bearing XML shells
    expect(parsePureXmlShellTag('<info>\n以下是当前故事背景与设定信息：')).toBeNull();
    expect(
      pruneEmptyXmlShellSequence([
        { identifier: 'n', hasOutput: true, xmlTag: parsePureXmlShellTag('<info>\n以下是背景：') },
        { identifier: 'c', hasOutput: true, xmlTag: parsePureXmlShellTag('</info>') },
      ]).prunedIds,
    ).toEqual([]);

    // Dry-run tokens + project context
    const dryRaw = dryRunCompileTavernPreset({ preset });
    expect(
      dryRaw.entries.find((e) => e.identifier === 'ny_75_optional_off')?.estimatedTokens,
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

    // 1. Single-entry eval on fresh preset keeps compileStatus === 'decision_partial',
    //    and subsequent schedule() compiles ONLY remaining active entries while reusing targetPromptId!
    const presetPartial = makeNyGeminiStructuralFixture('preset-single-keeps-partial');
    store.savePreset(presetPartial);
    const partialCalls: string[] = [];
    const schedPartial = createTavernSmartCompileScheduler({
      store,
      diagnostics,
      closurePromptVersion: 'v1',
      getDecisionRunner: () => makeRunner(partialCalls),
      pushEvent: () => {},
    });
    const singleFirst = await schedPartial.compileAndWait({
      presetId: presetPartial.id,
      targetPromptId: 'ny_09_anti_pos',
    });
    expect(singleFirst.matrix.compileStatus).toBe('decision_partial');
    expect(singleFirst.matrix.smartAnnotations?.ny_09_anti_pos?.source).toBe('decision_model');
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

    // 2. Deadlock regression (a): same-tick concurrent compileAndWait({ targetPromptId }) + schedule()
    const presetSameTick = makeNyGeminiStructuralFixture('preset-fifo-same-tick');
    store.savePreset(presetSameTick);
    const schedA = createTavernSmartCompileScheduler({
      store,
      diagnostics,
      closurePromptVersion: 'v1',
      getDecisionRunner: () => makeRunner([]),
      pushEvent: () => {},
    });
    const pSingle = schedA.compileAndWait({
      presetId: presetSameTick.id,
      targetPromptId: 'ny_75_optional_off',
    });
    const schedResA = schedA.schedule({ presetId: presetSameTick.id });
    expect(schedResA).toEqual({ started: true, reason: 'started' });
    const [singleA] = await Promise.all([pSingle, schedA.waitForIdle()]);
    expect(singleA.matrix.smartAnnotations?.ny_75_optional_off?.source).toBe('decision_model');
    const finalA = store.findLatestRoutingMatrixForPreset(presetSameTick.id);
    expect(finalA?.compileStatus).toBe('decision_full');
    expect(finalA?.smartAnnotations?.ny_75_optional_off?.source).toBe('decision_model');
    expect(finalA?.smartAnnotations?.ny_09_anti_pos?.source).toBe('decision_model');
    expect(finalA?.smartAnnotations?.ny_65_craft?.source).toBe('decision_model');
    schedA.disposeAll();

    // 3. Deadlock regression (b): S1 (running) + S2 (queued) + schedule() -> all complete FIFO!
    const presetMulti = makeNyGeminiStructuralFixture('preset-fifo-s1-s2-full');
    store.savePreset(presetMulti);
    const schedB = createTavernSmartCompileScheduler({
      store,
      diagnostics,
      closurePromptVersion: 'v1',
      getDecisionRunner: () => makeRunner([]),
      pushEvent: () => {},
    });
    const s1 = schedB.compileAndWait({
      presetId: presetMulti.id,
      targetPromptId: 'ny_75_optional_off',
    });
    const s2 = schedB.compileAndWait({
      presetId: presetMulti.id,
      targetPromptId: 'ny_09_anti_pos',
    });
    const schedResB = schedB.schedule({ presetId: presetMulti.id });
    expect(schedResB).toEqual({ started: true, reason: 'started' });
    await Promise.all([s1, s2, schedB.waitForIdle()]);
    const finalB = store.findLatestRoutingMatrixForPreset(presetMulti.id);
    expect(finalB?.compileStatus).toBe('decision_full');
    expect(finalB?.smartAnnotations?.ny_75_optional_off?.source).toBe('decision_model');
    expect(finalB?.smartAnnotations?.ny_09_anti_pos?.source).toBe('decision_model');
    expect(finalB?.smartAnnotations?.ny_65_craft?.source).toBe('decision_model');
    schedB.disposeAll();
  });
});
