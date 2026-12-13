import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILT_IN_STYLE_SUITES as SHARED_BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESETS as SHARED_BUILTIN_TITLE_PRESETS,
  GENRE_BUNDLE_REGISTRY,
  LEGACY_STYLE_SUITE_ID_ALIASES as SHARED_LEGACY_ALIASES,
  createBuiltInWritingPresets as sharedCreateBuiltInWritingPresets,
  createDefaultWritingRulesConfig,
  episodeOutlineSchema,
  resolveCanonicalStyleSuiteId as sharedResolveCanonicalStyleSuiteId,
  type SceneGraph,
  type SceneNode,
} from '@closure/shared-contracts';
import { lintChapterReportSchema } from '@closure/shared-contracts/server';
import {
  BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESETS,
  BUILTIN_TITLE_PRESET_CARDS,
  LEGACY_STYLE_SUITE_ID_ALIASES,
  applyStyleSuiteToConfig,
  createBuiltInWritingPresets,
  resolveCanonicalStyleSuiteId,
} from '../src/writing-rules';
import {
  METHODOLOGY_PRODUCES_VOCABULARY,
  PRODUCES_ROUTE_TABLE,
  checkMethodologyConsistency,
} from '../src/skill/methodology';
import { parseSkillFile } from '../src/skill/loader';
import { isDesignClassProduces, methodologyRouteBlockMessage } from '../src/runtime/toolPolicy';
import {
  PLAYBOOK_PREWRITE_MAX_CHARS,
  compileChapterTypedWave7Guidance,
  compileCompactGenrePlaybookDoctrine,
} from '../src/context/preWriteCraftInjection';
import { compileSharedStoryContext } from '../src/context/sharedStoryContext';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import {
  compilePreWriteBannedTerms,
  createDefaultChapterDistributionPolicyForBrief,
} from '../src/nodes/briefRuleHelpers';
import {
  getLintEngine,
  resetLintEngineForTests,
  resolveActiveFictionRulePacks,
  resolveUnifiedAntiClicheWordbank,
} from '../src/lint/lintEngine';
import { createLintNode } from '../src/nodes/lint-node';
import type { RunSnapshot } from '../src/contracts/run';
import { rmBestEffort } from './rmBestEffort';

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../../..');

const tempDirs: string[] = [];
function makeTempDir(prefix = 'closure-w10-agent-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetLintEngineForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmBestEffort(dir);
  }
});

function makeScene(overrides: Partial<SceneNode> & { id: string }): SceneNode {
  return {
    title: overrides.title ?? overrides.id,
    summary: overrides.summary ?? '',
    storyTime: overrides.storyTime ?? 1,
    episodeId: overrides.episodeId ?? 'ep-1',
    assetRefs: overrides.assetRefs ?? [],
    ...overrides,
  };
}

function makeRun(artifacts: Record<string, unknown>, projectPath = '/test-w10'): RunSnapshot {
  return {
    runId: 'run_w10_test',
    status: 'running',
    currentNodeId: null,
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

// ════════════════════════════════════════════════════════════════════════════
// 1. 单源文风套卡 + 旧 suiteId 向后兼容 + 章名预设单源一致
// ════════════════════════════════════════════════════════════════════════════

describe('Wave 10.1B (1) · styleSuites.ts 单一事实源与旧 ID 向后兼容', () => {
  it('Agent 侧导出与 @closure/shared-contracts 为同一引用（零双脑副本）', () => {
    expect(BUILT_IN_STYLE_SUITES).toBe(SHARED_BUILT_IN_STYLE_SUITES);
    expect(BUILTIN_TITLE_PRESETS).toBe(SHARED_BUILTIN_TITLE_PRESETS);
    expect(LEGACY_STYLE_SUITE_ID_ALIASES).toBe(SHARED_LEGACY_ALIASES);
    expect(createBuiltInWritingPresets).toBe(sharedCreateBuiltInWritingPresets);
    expect(resolveCanonicalStyleSuiteId).toBe(sharedResolveCanonicalStyleSuiteId);

    // 章名预设卡片严格对齐单源 BUILTIN_TITLE_PRESETS
    expect(BUILTIN_TITLE_PRESET_CARDS.map((c) => c.presetCardId)).toEqual(
      BUILTIN_TITLE_PRESETS.map((p) => p.presetCardId),
    );
  });

  it('旧版 Agent/UI 历史 suiteId 均可通过别名表无损解析并加载五槽配置', () => {
    const legacyChecks: Array<[string, string]> = [
      ['suite-02-rule-weird-cold', 'suite-02-weird-rules-taboo'],
      ['suite-03-ancient-romance-court', 'suite-06-delicate-romance-tension'],
      ['suite-04-folklore-xuanhuan', 'suite-02-weird-rules-taboo'],
      ['suite-05-suspense-noir-hardboiled', 'suite-04-hardboiled-noir-suspense'],
      ['suite-06-light-novel-ensemble', 'suite-05-light-novel-ensemble'],
      ['suite-07-sweet-daily-healing', 'suite-06-delicate-romance-tension'],
      ['suite-08-infinite-survival-game', 'suite-08-infinite-tactical-game'],
      ['suite-09-cyber-wasteland-punk', 'suite-09-cyber-wasteland-epic'],
      ['suite-05-light-novel-agile-fantasy', 'suite-05-light-novel-ensemble'],
      ['suite-09-epic-western-fantasy', 'suite-09-cyber-wasteland-epic'],
    ];

    for (const [legacyId, canonicalId] of legacyChecks) {
      expect(resolveCanonicalStyleSuiteId(legacyId)).toBe(canonicalId);
      const applied = applyStyleSuiteToConfig(legacyId, { allowAdult: false });
      expect(applied, `legacyId ${legacyId} must apply cleanly`).toBeDefined();
      expect(applied!.proseNarrative!.sourceSuiteId).toBe(canonicalId);
    }

    // 自定义预设 ID 原样透传
    expect(resolveCanonicalStyleSuiteId('user-custom-suite-x')).toBe('user-custom-suite-x');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. Skills 方法论路由注册：character-ensemble & world-system-tables
// ════════════════════════════════════════════════════════════════════════════

describe('Wave 10.1B (2) · character-ensemble 与 world-system-tables 路由注册与内置 SKILL.md 对齐', () => {
  it('词表、路由表与运行期 toolPolicy 均已登记两类新方法论 produces', () => {
    expect(METHODOLOGY_PRODUCES_VOCABULARY).toContain('character-ensemble');
    expect(METHODOLOGY_PRODUCES_VOCABULARY).toContain('world-system-tables');

    expect([...PRODUCES_ROUTE_TABLE['character-ensemble']].sort()).toEqual(
      ['asset_cards_update', 'growth_curve_update', 'relationship_graph_update'].sort(),
    );
    expect([...PRODUCES_ROUTE_TABLE['world-system-tables']].sort()).toEqual(
      ['asset_cards_update', 'world_table_define', 'world_table_mutate'].sort(),
    );

    expect(isDesignClassProduces('character-ensemble')).toBe(true);
    expect(isDesignClassProduces('world-system-tables')).toBe(true);

    const charBlockMsg = methodologyRouteBlockMessage('scene_graph_update', 'character-ensemble');
    expect(charBlockMsg).toContain('asset_cards_update');
    expect(charBlockMsg).toContain('relationship_graph_update');

    const tableBlockMsg = methodologyRouteBlockMessage('scene_graph_update', 'world-system-tables');
    expect(tableBlockMsg).toContain('world_table_define');
    expect(tableBlockMsg).toContain('world_table_mutate');
  });

  it('仓库真实内置 character-architect 与 world-system-architect SKILL.md 装配期一致性校验 0 issue', () => {
    const skillFiles = [
      path.join(
        REPO_ROOT,
        'apps/desktop/client/shell/resources/skills/character-architect/SKILL.md',
      ),
      path.join(
        REPO_ROOT,
        'apps/desktop/client/shell/resources/skills/world-system-architect/SKILL.md',
      ),
    ];

    for (const filePath of skillFiles) {
      expect(existsSync(filePath), `${filePath} must exist`).toBe(true);
      const raw = readFileSync(filePath, 'utf-8');
      const parsed = parseSkillFile(raw, filePath);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('methodology');

      const issues = checkMethodologyConsistency({
        format: 'directory',
        name: parsed!.name,
        location: path.dirname(filePath),
        entryPath: filePath,
        prompt: parsed!.prompt,
        kind: parsed!.kind,
        produces: parsed!.produces,
        appliesTo: parsed!.appliesTo,
        allowedTools: parsed!.allowedTools,
        workflowMode: 'prompt',
        assets: { references: [], scripts: [], assets: [] },
      });
      expect(issues, `${parsed!.name} should have zero consistency issues`).toEqual([]);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. 写前 Playbook 紧凑摘要（<= 400 字）与 R18 双轨隔离
// ════════════════════════════════════════════════════════════════════════════

describe('Wave 10.1B (3) · 写前 Playbook 紧凑摘要（<= 400 字）与全年龄 R18 硬隔离', () => {
  it('GENRE_BUNDLE_REGISTRY 全部题材包编译出的写前法则块均严格 <= 400 字且包含核心引擎/节奏标尺/暴雷死穴', () => {
    for (const bundle of Object.values(GENRE_BUNDLE_REGISTRY)) {
      const compiled = compileCompactGenrePlaybookDoctrine({
        genreTags: [bundle.taxonomyValue],
        allowAdult: bundle.adultOnly,
      });
      expect(compiled, `bundle ${bundle.bundleId} must compile`).not.toBeNull();
      expect(compiled!.charLength).toBeLessThanOrEqual(PLAYBOOK_PREWRITE_MAX_CHARS);
      expect(Array.from(compiled!.text).length).toBeLessThanOrEqual(400);
      expect(compiled!.text).toContain('核心引擎：');
      expect(compiled!.text).toContain('节奏标尺：');
      expect(compiled!.text).toContain('暴雷死穴：');
    }
  });

  it('全年龄模式下严格物理剥离 adult_only Playbook；解限模式正确装配 R18 Playbook（<= 400 字）', () => {
    // 纯 R18 标签在全年龄模式 -> null（0 泄漏）
    const pureR18InGeneral = compileCompactGenrePlaybookDoctrine({
      genreTags: ['禁忌背德', 'ABO信息素'],
      contentMode: 'general',
    });
    expect(pureR18InGeneral).toBeNull();

    // 混合标签（全龄 + R18）在全年龄模式 -> 仅返回全龄都市，严禁包含任何 R18 Playbook
    const mixedInGeneral = compileCompactGenrePlaybookDoctrine({
      genreTags: ['禁忌背德', '都市'],
      contentMode: 'public_serialized',
    });
    expect(mixedInGeneral).not.toBeNull();
    expect(mixedInGeneral!.playbookId).toBe('playbook-urban');
    expect(mixedInGeneral!.text).not.toContain('r18-');
    expect(mixedInGeneral!.text).not.toContain('禁忌');
    expect(mixedInGeneral!.charLength).toBeLessThanOrEqual(400);

    // 解限 R18 模式 -> 精准命中 r18-high-tension-taboo-romance 且 <= 400 字
    const r18Unlocked = compileCompactGenrePlaybookDoctrine({
      genreTags: ['禁忌背德', '都市'],
      contentMode: 'adult_native_r18',
    });
    expect(r18Unlocked).not.toBeNull();
    expect(r18Unlocked!.playbookId).toBe('r18-high-tension-taboo-romance');
    expect(r18Unlocked!.charLength).toBeLessThanOrEqual(400);
  });

  it('sharedStoryContext L0 StaticBookBone 注入写前题材法则，跨章前缀稳定且严守全龄隔离', async () => {
    const dir = makeTempDir('w10-shared-ctx-');
    const generalDoc = {
      meta: { title: '夜巡规则' },
      creative_brief: {
        genre_tags: ['规则怪谈', '禁忌背德'],
        content_rating: 'general',
      },
      novel: { chapters: [{ id: 'ch-1', order: 1, content: '第一章正文' }] },
    };

    const ctx1 = await compileSharedStoryContext({
      projectPath: dir,
      projectDoc: generalDoc,
    });
    expect(ctx1.l0StaticBookBone.genrePlaybookDoctrineSummary).toContain('rule-horror-time-loop');
    expect(ctx1.l0StaticBookBone.genrePlaybookDoctrineSummary).not.toContain('r18-');
    expect(
      Array.from(ctx1.l0StaticBookBone.genrePlaybookDoctrineSummary).length,
    ).toBeLessThanOrEqual(400);
    expect(ctx1.formattedL0).toContain('写前题材核心法则');
    expect(ctx1.formattedL0).toContain('rule-horror-time-loop');

    // 新增已写章节后，L0 静态骨相前缀逐字节稳定（零易变计数污染 KV-Cache）
    const ctx2 = await compileSharedStoryContext({
      projectPath: dir,
      projectDoc: {
        ...generalDoc,
        novel: {
          chapters: [
            { id: 'ch-1', order: 1, content: '第一章正文' },
            { id: 'ch-2', order: 2, content: '第二章正文' },
          ],
        },
      },
    });
    expect(ctx2.formattedL0).toBe(ctx1.formattedL0);
    expect(ctx2.l0StaticBookBone.genrePlaybookDoctrineSummary).toBe(
      ctx1.l0StaticBookBone.genrePlaybookDoctrineSummary,
    );

    // 切换 R18 轨道后，L0 注入 R18 专属法则块且 <= 400 字
    const ctxAdult = await compileSharedStoryContext({
      projectPath: dir,
      projectDoc: {
        meta: { title: '暗夜契约' },
        creative_brief: {
          genre_tags: ['禁忌背德'],
          content_rating: 'r18',
        },
      },
    });
    expect(ctxAdult.l0StaticBookBone.genrePlaybookDoctrineSummary).toContain(
      'r18-high-tension-taboo-romance',
    );
    expect(
      Array.from(ctxAdult.l0StaticBookBone.genrePlaybookDoctrineSummary).length,
    ).toBeLessThanOrEqual(400);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. 分章型 wave7-*.md 核心理论指针与精炼执行提醒（brief-compiler-node）
// ════════════════════════════════════════════════════════════════════════════

describe('Wave 10.1B (4) · brief-compiler-node 写前 Playbook 与分章型 wave7-*.md 主动注入', () => {
  it('五大章型分别精准挂载对应 wave7-*.md 理论指针', () => {
    const opening = compileChapterTypedWave7Guidance({ targetOrdinal: 0 });
    expect(opening?.theoryPointers).toContain('wave7-plotlines-expectations-golden-opening');

    const climax = compileChapterTypedWave7Guidance({
      targetOrdinal: 8,
      unitPhase: 'climax',
      hasClimaxPlan: true,
    });
    expect(climax?.theoryPointers).toContain('wave7-climax-twists-fourfold-settlement');
    expect(climax?.theoryPointers).not.toContain('wave7-plotlines-expectations-golden-opening');

    const dialogue = compileChapterTypedWave7Guidance({
      targetOrdinal: 6,
      presentCharacterCount: 4,
      dialogueRatioTier: 'dialogue_driven',
    });
    expect(dialogue?.theoryPointers).toContain('wave7-sabc-character-tiers');
    expect(dialogue?.theoryPointers).toContain('wave7-dialogue-subtext-and-cast-budget');

    const infogap = compileChapterTypedWave7Guidance({
      targetOrdinal: 10,
      manipulationDirectiveCount: 1,
    });
    expect(infogap?.theoryPointers).toContain('wave7-perspectives-infogap-channels');

    const sceneHud = compileChapterTypedWave7Guidance({
      targetOrdinal: 12,
      hasCustomSystemTables: true,
      sceneCount: 2,
    });
    expect(sceneHud?.theoryPointers).toContain('wave7-scene-narration-dialogue-and-hud');
  });

  it('端到端 brief-compiler-node：第 1 章注入 Playbook（全龄隔离）+ 黄金开篇；高潮博弈信息差章注入对应 wave7 指针', async () => {
    const node = createBriefCompilerNode();

    // Case A: 第 1 章（规则怪谈 + R18 混标，在 public_serialized 下剥离 R18）
    const ep1Outlines = [
      episodeOutlineSchema.parse({
        id: 'ep-1',
        index: 0,
        title: '夜班404便利店',
        purpose: '异常守则降临',
      }),
    ];
    const sg1: SceneGraph = {
      nodes: [makeScene({ id: 's-1', episodeId: 'ep-1', storyTime: 1, summary: '发现矛盾守则' })],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'agent',
    };
    const res1 = await node.run({
      run: makeRun({
        chapter_brief_input: { episodeId: 'ep-1', brief: { goal: '开篇切入便利店异常规则' } },
        scene_graph: sg1,
        episode_outlines: ep1Outlines,
        creative_brief: { genre_tags: ['规则怪谈', '禁忌背德'] },
        writing_rules: createDefaultWritingRulesConfig({
          bookDistributionProfile: 'public_serialized',
        }),
      }),
      requirement: '',
    });
    const brief1 = res1.artifact as {
      preloadedSections?: { canonAndTerms?: string; episodeAnchors?: string };
    };
    expect(brief1.preloadedSections?.canonAndTerms).toContain('rule-horror-time-loop');
    expect(brief1.preloadedSections?.canonAndTerms).not.toContain('r18-high-tension-taboo-romance');
    expect(brief1.preloadedSections?.episodeAnchors).toContain(
      'wave7-plotlines-expectations-golden-opening',
    );

    // Case B: 第 8 章单元高潮结算 + 多角色博弈 + 信息差操控 + 多场景镜头
    const ep8Outlines = Array.from({ length: 8 }, (_, idx) =>
      episodeOutlineSchema.parse({
        id: `ep-${idx + 1}`,
        index: idx,
        title: idx === 7 ? '朝堂掀桌结算' : `第${idx + 1}章`,
        ...(idx === 7 ? { unit_phase: 'climax' as const, purpose: '群臣议事谈判反转收官' } : {}),
      }),
    );
    const sg8: SceneGraph = {
      nodes: [
        makeScene({
          id: 's-8a',
          episodeId: 'ep-8',
          storyTime: 80,
          summary: '大殿对峙博弈',
          assetRefs: ['c1', 'c2', 'c3'],
        }),
        makeScene({
          id: 's-8b',
          episodeId: 'ep-8',
          storyTime: 81,
          summary: '账册亮牌收割',
          assetRefs: ['c1', 'c2', 'c3'],
        }),
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'agent',
    };
    const res8 = await node.run({
      run: makeRun({
        chapter_brief_input: { episodeId: 'ep-8', brief: { goal: '朝堂谈判高潮反转与四重结算' } },
        scene_graph: sg8,
        episode_outlines: ep8Outlines,
        creative_brief: { genre_tags: ['历史'] },
        asset_cards: [
          { id: 'c1', type: 'character', name: '沈砚' },
          { id: 'c2', type: 'character', name: '裴相' },
          { id: 'c3', type: 'character', name: '御史赵衡' },
        ],
        info_release_map: {
          entries: [
            {
              id: 'ir-1',
              episodeId: 'ep-8',
              sceneRef: 's-8a',
              directive: {
                mode: 'method_foreseen',
                actions: ['withhold'],
                target: '密折真印位置',
                forbiddenMoves: ['提前泄露暗桩名单'],
              },
            },
          ],
        },
      }),
      requirement: '',
    });
    const brief8 = res8.artifact as {
      preloadedSections?: { canonAndTerms?: string; episodeAnchors?: string };
    };
    expect(brief8.preloadedSections?.canonAndTerms).toContain('playbook-history');
    expect(brief8.preloadedSections?.episodeAnchors).toContain(
      'wave7-climax-twists-fourfold-settlement',
    );
    expect(brief8.preloadedSections?.episodeAnchors).toContain('wave7-sabc-character-tiers');
    expect(brief8.preloadedSections?.episodeAnchors).toContain(
      'wave7-dialogue-subtext-and-cast-budget',
    );
    expect(brief8.preloadedSections?.episodeAnchors).toContain(
      'wave7-perspectives-infogap-channels',
    );
    expect(brief8.preloadedSections?.episodeAnchors).toContain(
      'wave7-scene-narration-dialogue-and-hud',
    );
    expect(brief8.preloadedSections?.episodeAnchors).not.toContain(
      'wave7-plotlines-expectations-golden-opening',
    );
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. 反 AI 套话/去味三套词库统一入口（写前 + 写后同步生效）
// ════════════════════════════════════════════════════════════════════════════

describe('Wave 10.1B (5) · mergeAntiClicheWordbanks 写前提示与写后 lint 同步生效', () => {
  it('写作规则/预设包中新增与豁免的禁用词在 briefRuleHelpers（写前）与 lint-node/lintEngine（写后）完全同步', async () => {
    const projectDir = makeTempDir('w10-wordbank-sync-');
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });

    const rulesConfig = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    rulesConfig.cameraDiscipline.rhetoric.projectCustomLexicon = ['冰冷如霜的眸光'];

    // 写入项目级写作规则与统一反套话词库加减覆写
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify(rulesConfig, null, 2),
      'utf-8',
    );
    const wordbankOverride = {
      addCliches: ['星辰大海般的眼眸'],
      removeCliches: ['瞳孔地震', '嘴角勾起一抹弧度'],
      addCrutchWords: ['毋庸多言地'],
      removeCrutchWords: [],
      addFilterWords: [],
      removeFilterWords: [],
      disabledLintPackIds: [],
    };
    writeFileSync(
      path.join(projectDir, 'settings', 'anti-cliche-wordbank.json'),
      JSON.stringify(wordbankOverride, null, 2),
      'utf-8',
    );

    // 1) 写前禁词（briefRuleHelpers.ts）验证：新增词前置生效，豁免词物理剔除
    const preWriteTerms = compilePreWriteBannedTerms({
      projectCustomLexicon: rulesConfig.cameraDiscipline.rhetoric.projectCustomLexicon,
      cameraForbiddenTerms: ['嘴角勾起一抹弧度', '瞳孔地震', '三分凉薄'],
      wordbankOverride,
    });
    expect(preWriteTerms).toContain('星辰大海般的眼眸');
    expect(preWriteTerms).toContain('冰冷如霜的眸光');
    expect(preWriteTerms).toContain('毋庸多言地');
    expect(preWriteTerms).not.toContain('瞳孔地震');
    expect(preWriteTerms).not.toContain('嘴角勾起一抹弧度');

    const briefAug = createDefaultChapterDistributionPolicyForBrief({
      projectPath: projectDir,
      artifacts: {},
      episodeId: 'ep-1',
    });
    expect(briefAug).not.toBeNull();
    const doNotWriteJoined = briefAug!.doNotWriteItems.join('\n');
    expect(doNotWriteJoined).toContain('星辰大海般的眼眸');
    expect(doNotWriteJoined).toContain('冰冷如霜的眸光');
    expect(doNotWriteJoined).not.toContain('瞳孔地震');
    expect(doNotWriteJoined).not.toContain('嘴角勾起一抹弧度');

    // 2) 写后去味 lint（lint-node.ts + lintEngine.ts + fictionRulesetLoader.ts）验证：
    //    正文同时含「新增词」与「被豁免的默认套话词」，lint 必须拦截新增词且放行豁免词！
    const unified = resolveUnifiedAntiClicheWordbank(
      wordbankOverride,
      rulesConfig.cameraDiscipline.rhetoric.projectCustomLexicon,
    );
    expect(unified.addedPostWriteTerms).toContain('星辰大海般的眼眸');
    expect(unified.addedPostWriteTerms).toContain('冰冷如霜的眸光');
    expect(unified.exemptedTerms).toContain('瞳孔地震');

    const lintNode = createLintNode();
    const draftText =
      '他抬眼望向窗外，露出星辰大海般的眼眸，随后冰冷如霜的眸光扫过全场，身旁侍卫瞬间瞳孔地震。';
    const lintRes = await lintNode.run({
      run: makeRun(
        {
          'draft.initial': { text: draftText, wordCount: 40, chapterId: 'ep-1' },
          chapter_brief_input: { episodeId: 'ep-1', brief: { goal: '测试词库同步' } },
        },
        projectDir,
      ),
      requirement: '',
    });

    const report = lintChapterReportSchema.parse(lintRes.artifact);
    const matches = report.issues.map((i) => i.match);
    expect(matches).toContain('星辰大海般的眼眸');
    expect(matches).toContain('冰冷如霜的眸光');
    expect(matches).not.toContain('瞳孔地震');
  });

  it('disabledLintPackIds 支持按 canonical ID 或别名关闭指定写后词包', async () => {
    expect(
      resolveActiveFictionRulePacks({
        bookDistributionProfile: 'public_serialized',
        disabledLintPackIds: ['ai-slop-zh'],
      }),
    ).toEqual(['webnovel-12-slop-families', 'platform-audit-redline']);

    const engine = await getLintEngine();
    expect(engine).not.toBeNull();
    const report = engine!.scanText('他从某种意义上来说早已看穿一切，却还是瞳孔地震。', {
      chapterId: 'ep-disable-pack',
      antiClicheWordbankOverride: {
        disabledLintPackIds: ['ai-cliche-vocabulary'],
        removeCliches: ['瞳孔地震'],
      },
    });
    expect(report.issues.some((i) => i.match === '瞳孔地震')).toBe(false);
    expect(report.issues.some((i) => i.namespace === 'cliche.ai-vocabulary')).toBe(false);
  });
});
