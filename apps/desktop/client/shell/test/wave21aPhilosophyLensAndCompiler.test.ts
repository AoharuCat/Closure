import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_CREATIVE_PHILOSOPHY_ARCHETYPES,
  CREATIVE_PHILOSOPHY_ARCHETYPES,
  LEGACY_CREATIVE_PHILOSOPHY_ARCHETYPES,
  PERFORMANCE_MOTIVATION_SOURCES,
  applyEpisodeActions,
  boxScriptBudgetSchema,
  canonicalCreativePhilosophyArchetypeSchema,
  compileBookScreenwritingConstitution,
  compileChapterScreenwritingContext,
  creativePhilosophyArchetypeSchema,
  creativePhilosophySchema,
  episodeDramaticBudgetSchema,
  episodeOutlineSchema,
  formatSceneExecutionContractMarkdown,
  formatTextAsTypographicSkeleton,
  inferCreativePhilosophyCandidates,
  mergeSceneCraftBlueprint,
  normalizeCreativePhilosophyArchetype,
  normalizeCreativePhilosophyArchetypes,
  performanceMotivationSchema,
  projectDocumentSchema,
  resolveEffectivePhilosophyLens,
  sceneCraftBlueprintSchema,
  type CanonicalCreativePhilosophyArchetype,
} from '@closure/shared-contracts';
import { loadProject, saveProject } from '../main/sync';
import {
  creativeBriefUpdateHandler,
  detectUnconfirmedBriefPhilosophyCandidates,
} from '../main/ipc/toolHandlers/creativeBriefHandlers';
import { handleScreenwritingBlueprintCommit } from '../main/ipc/toolHandlers/screenwritingBlueprintHandlers';

type ProjectDocument = ReturnType<typeof projectDocumentSchema.parse>;

const tempDirs: string[] = [];

function makeTempProject(overrides: Partial<ProjectDocument> = {}): {
  dir: string;
  doc: ProjectDocument;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-w21a-'));
  tempDirs.push(dir);
  const now = '2026-12-05T00:00:00.000Z';
  const doc = projectDocumentSchema.parse({
    meta: {
      id: 'work-w21a-01',
      name: '孤城博弈',
      type: 'novel',
      version: 1,
      created_at: now,
      updated_at: now,
    },
    storyboard: { shots: [] },
    creative_brief: {
      rawRequirement: '少年靠信息不对等与差异优势提前布局，借筹码交换反杀宿敌',
      genre: '都市',
      tone: '冷峻智斗',
    },
    outline_v2: {
      phases: [
        {
          id: 'phase-1',
          title: '第一卷·暗牌试锋',
          story_units: [{ id: 'unit-1', phase_ref: 'phase-1', title: '拍卖截胡' }],
        },
      ],
    },
    episode_outlines: [
      {
        id: 'ep-1',
        index: 1,
        title: '暗标截胡',
        phase_ref: 'phase-1',
        unit_ref: 'unit-1',
        purpose: '靠信息差撬动第一笔关键筹码',
        sceneRefs: ['sc-1'],
        status: 'planned',
      },
    ],
    scene_graph: {
      nodes: [
        {
          id: 'sc-1',
          episodeId: 'ep-1',
          title: '拍卖厅落槌',
          summary: '主角在对手起哄加价时反手弃标逼其高位接盘',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
          role: 'core-anchor',
          lineTags: [],
          assetRefs: [],
          location_refs: [],
        },
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'user',
    },
    ...overrides,
  });
  saveProject(dir, doc);
  return { dir, doc };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('Wave 21A Lane 1: 6 Canonical + 2 Legacy Philosophy Contracts & EP19 Schemas', () => {
  it('locks canonical/legacy archetype sets and normalizes legacy values cleanly', () => {
    expect(CREATIVE_PHILOSOPHY_ARCHETYPES).toEqual([
      'plot_drive',
      'emotion_drive',
      'target_climax',
      'setting_collision',
      'character_study',
      'theme_academy',
    ]);
    expect(LEGACY_CREATIVE_PHILOSOPHY_ARCHETYPES).toEqual(['idea_theme', 'immersion_exp']);
    expect(ALL_CREATIVE_PHILOSOPHY_ARCHETYPES).toHaveLength(8);

    // Backward-compatible read of legacy values
    expect(creativePhilosophyArchetypeSchema.parse('idea_theme')).toBe('idea_theme');
    expect(creativePhilosophyArchetypeSchema.parse('immersion_exp')).toBe('immersion_exp');
    expect(canonicalCreativePhilosophyArchetypeSchema.safeParse('idea_theme').success).toBe(false);
    expect(canonicalCreativePhilosophyArchetypeSchema.parse('plot_drive')).toBe('plot_drive');

    expect(normalizeCreativePhilosophyArchetype('idea_theme')).toBe('setting_collision');
    expect(normalizeCreativePhilosophyArchetype('immersion_exp')).toBe('theme_academy');
    expect(normalizeCreativePhilosophyArchetype('target_climax')).toBe('target_climax');

    // Dedupe + cap at 3 + filter malformed runtime strings safely
    expect(
      normalizeCreativePhilosophyArchetypes([
        'idea_theme',
        'setting_collision',
        'immersion_exp',
        'plot_drive',
        'emotion_drive',
      ]),
    ).toEqual(['setting_collision', 'theme_academy', 'plot_drive']);
    expect(
      normalizeCreativePhilosophyArchetypes([
        'corrupt_unknown' as never,
        null as never,
        'idea_theme',
      ]),
    ).toEqual(['setting_collision']);
    expect(normalizeCreativePhilosophyArchetypes(undefined)).toEqual([]);
  });

  it('validates EP11/15 creativePhilosophy fields, multi-scale activePhilosophyLens, and EP19 performanceMotivation', () => {
    const phil = creativePhilosophySchema.parse({
      archetypes: ['plot_drive', 'emotion_drive'],
      rawColloquialSeed: '一个倒霉财务发现公司账本里有不存在的分公司，他想靠信息差套现跑路。',
      triageNotes: {
        origin: '普通人靠账本漏洞撬动庞然大物',
        enjoys: '步步为营的布局和当众揭牌',
        excels: '快节奏对话与反转信息差',
      },
      themePhrase: '代价',
      controllingIdea: '越想用捷径脱身，越会被系统拖入更深棋局',
      authorConfirmed: true,
    });
    expect(phil.themePhrase).toBe('代价');
    expect(phil.triageNotes?.origin).toContain('账本漏洞');

    const boxBudget = boxScriptBudgetSchema.parse({
      activePhilosophyLens: ['emotion_drive', 'idea_theme'],
      lensShiftReason: '本卷收束亲情线，局部切情绪流与设定碰撞',
    });
    expect(boxBudget.activePhilosophyLens).toEqual(['emotion_drive', 'idea_theme']);

    const epBudget = episodeDramaticBudgetSchema.parse({
      dramaticBudget: 'heavy_dramatize',
      activePhilosophyLens: ['character_study'],
    });
    expect(epBudget.activePhilosophyLens).toEqual(['character_study']);

    // EpisodeOutline schema + applyEpisodeActions set & clear (including lensShiftReason)
    const ep = episodeOutlineSchema.parse({
      id: 'ep-lens',
      index: 1,
      title: '单集切镜',
      activePhilosophyLens: ['target_climax'],
      lensShiftReason: '本集集中引爆终局名场面',
    });
    expect(ep.activePhilosophyLens).toEqual(['target_climax']);
    expect(ep.lensShiftReason).toBe('本集集中引爆终局名场面');
    const updatedEp = applyEpisodeActions(
      [ep],
      [
        {
          op: 'update_episode',
          episodeId: 'ep-lens',
          patch: {
            activePhilosophyLens: ['emotion_drive'],
            lensShiftReason: '先抑后扬蓄满情绪张力',
          },
        },
      ],
    );
    expect(updatedEp[0]?.activePhilosophyLens).toEqual(['emotion_drive']);
    expect(updatedEp[0]?.lensShiftReason).toBe('先抑后扬蓄满情绪张力');
    const clearedEp = applyEpisodeActions(updatedEp, [
      {
        op: 'update_episode',
        episodeId: 'ep-lens',
        patch: { activePhilosophyLens: null, lensShiftReason: null },
      },
    ]);
    expect(clearedEp[0]?.activePhilosophyLens).toBeUndefined();
    expect(clearedEp[0]?.lensShiftReason).toBeUndefined();

    // EP19 performanceMotivation on staging + deep-merge preservation
    expect(PERFORMANCE_MOTIVATION_SOURCES).toEqual([
      'deus_ex_micro',
      'character_source',
      'plot_contrast',
      'env_rule_trial',
    ]);
    const pm = performanceMotivationSchema.parse({
      source: 'character_source',
      beatHook: '损友故意把假竞拍牌塞进主角袖口搅局',
      respectsStoryMotive: true,
    });
    const bp = sceneCraftBlueprintSchema.parse({
      activePhilosophyLens: ['emotion_drive'],
      staging: { subtext: '嘴上客气实则亮刀', performanceMotivation: pm },
    });
    const mergedBp = mergeSceneCraftBlueprint(bp, { staging: { imageReveal: '拍卖锤停在半空' } });
    expect(mergedBp?.activePhilosophyLens).toEqual(['emotion_drive']);
    expect(mergedBp?.staging?.performanceMotivation?.source).toBe('character_source');
    expect(mergedBp?.staging?.imageReveal).toBe('拍卖锤停在半空');
  });
});

describe('Wave 21A Lane 1: Multi-Scale Effective Philosophy Lens Resolution', () => {
  it('resolves nearest non-empty override (scene > episode > phase > book > default) with normalization', () => {
    const book = { archetypes: ['plot_drive' as const] };
    const phaseBudget = { activePhilosophyLens: ['idea_theme' as const] };
    const episodeBudget = { activePhilosophyLens: ['emotion_drive' as const] };
    const scene = { activePhilosophyLens: ['target_climax' as const, 'immersion_exp' as const] };

    expect(resolveEffectivePhilosophyLens({ book, phaseBudget, episodeBudget, scene })).toEqual({
      effectiveArchetypes: ['target_climax', 'theme_academy'],
      source: 'scene',
      bookBaseline: ['plot_drive'],
      inherited: false,
    });

    // Empty scene override falls through to episode
    expect(
      resolveEffectivePhilosophyLens({
        book,
        phaseBudget,
        episodeBudget,
        scene: { activePhilosophyLens: [] },
      }),
    ).toEqual({
      effectiveArchetypes: ['emotion_drive'],
      source: 'episode',
      bookBaseline: ['plot_drive'],
      inherited: false,
    });

    // Empty episode falls through to phase (with legacy normalization)
    expect(
      resolveEffectivePhilosophyLens({
        book,
        phaseBudget,
        episodeBudget: { activePhilosophyLens: [] },
      }),
    ).toEqual({
      effectiveArchetypes: ['setting_collision'],
      source: 'phase',
      bookBaseline: ['plot_drive'],
      inherited: false,
    });

    // Inherits from book baseline when no local override exists
    expect(
      resolveEffectivePhilosophyLens({ book: { archetypes: ['idea_theme', 'setting_collision'] } }),
    ).toEqual({
      effectiveArchetypes: ['setting_collision'],
      source: 'book',
      bookBaseline: ['setting_collision'],
      inherited: true,
    });

    // Empty everything -> default
    expect(resolveEffectivePhilosophyLens({})).toEqual({
      effectiveArchetypes: [],
      source: 'default',
      bookBaseline: [],
      inherited: true,
    });
  });
});

describe('Wave 21A Lane 1: 0-LLM Philosophy Signal Detector (EP11 题材≠创作观)', () => {
  it('never infers creative philosophy from bare genre labels or generic progression/apocalypse premises', () => {
    expect(inferCreativePhilosophyCandidates({})).toEqual([]);
    expect(
      inferCreativePhilosophyCandidates({
        rawColloquialSeed: '穿越重生到末世仙侠世界，开启系统直播并卷入都市科幻无限流推理案件',
        premise: '玄幻修仙言情历史奇幻',
      }),
    ).toEqual([]);
    expect(
      inferCreativePhilosophyCandidates({
        rawColloquialSeed: '穿越到仙侠世界，从杂役变成宗门大佬',
      }),
    ).toEqual([]);
    expect(
      inferCreativePhilosophyCandidates({
        rawColloquialSeed: '末世来临，城市从繁华变成废墟',
      }),
    ).toEqual([]);
    // Genuine moral/character-state shift still triggers character_study
    const moralShift = inferCreativePhilosophyCandidates({
      rawColloquialSeed: '主角在重压下从善良一步步沦为冷血复仇者',
    });
    expect(moralShift[0]?.primary).toBe('character_study');
  });

  it('scores real narrative-engine cues across all 6 philosophies and always suggests non-exclusive combos + EP11 triage', () => {
    const cases: Array<{ expected: CanonicalCreativePhilosophyArchetype; text: string }> = [
      {
        expected: 'plot_drive',
        text: '主角凭借信息不对等与差异优势提前布局，借局中局和筹码交换以小博大完成推理破局。',
      },
      {
        expected: 'emotion_drive',
        text: '全程紧扣先抑后扬的情绪红线，先让主角受尽憋屈委屈再在人前显圣反杀打脸爽感宣泄。',
      },
      {
        expected: 'target_climax',
        text: '我最先想到那一幕高燃震撼名场面靶心，为了一碟醋包饺子，按就近原则倒推前戏与零单一用途铺垫。',
      },
      {
        expected: 'setting_collision',
        text: '把角色扔进极端规则的异质环境，早期放开多极碰撞与规则反噬，靠思想实验推动故事。',
      },
      {
        expected: 'character_study',
        text: '追踪主角在道德困境与内心挣扎中的人性转变，经历信念崩塌与自我和解的人物蜕变弧光。',
      },
      {
        expected: 'theme_academy',
        text: '以意短情长的主题短句作核心立意统筹群像众生相，借时代切片与社会隐喻传达荒诞讽刺。',
      },
    ];

    for (const c of cases) {
      const candidates = inferCreativePhilosophyCandidates({ rawColloquialSeed: c.text });
      expect(candidates.length).toBeGreaterThanOrEqual(1);
      expect(candidates[0]?.primary).toBe(c.expected);
      expect(candidates[0]?.secondary).toBeDefined();
      expect(candidates[0]?.secondary).not.toBe(c.expected);
      expect(['medium', 'high']).toContain(candidates[0]?.confidence);
      expect(candidates[0]?.evidence.length).toBeGreaterThanOrEqual(2);
      expect(candidates[0]?.followUpQuestions.some((q) => q.includes('从哪来'))).toBe(true);
      expect(candidates[0]?.followUpQuestions.some((q) => q.includes('我喜欢'))).toBe(true);
      expect(candidates[0]?.followUpQuestions.some((q) => q.includes('我擅长'))).toBe(true);
    }

    // Multi-philosophy text produces ranked non-exclusive combos
    const mixed = inferCreativePhilosophyCandidates({
      rawColloquialSeed: '靠信息不对等提前布局筹码交换，同时紧扣先抑后扬的情绪红线在人前显圣爆发。',
    });
    expect(mixed.length).toBeGreaterThanOrEqual(2);
    expect(new Set([mixed[0]?.primary, mixed[0]?.secondary])).toEqual(
      new Set(['plot_drive', 'emotion_drive']),
    );
  });
});

describe('Wave 21A Lane 1: Dynamic Tier S/D Compiler (Operational Rules, Lens Switch, ThemePhrase, EP19)', () => {
  it('injects crisp operational rules ONLY for active philosophies and compiles themePhrase + local lens switching', () => {
    const ruleSignatureByArchetype: Record<CanonicalCreativePhilosophyArchetype, string> = {
      plot_drive: '信息不对等/差异优势→行动→收获',
      emotion_drive: '先定压抑→释放情绪弧线与情绪红线',
      target_climax: '就近原则',
      setting_collision: '奥卡姆剃刀',
      character_study: '波×折奇折律',
      theme_academy: '意短情长',
    };

    for (const arch of CREATIVE_PHILOSOPHY_ARCHETYPES) {
      const tierS = compileBookScreenwritingConstitution({
        creativeBrief: {
          rawRequirement: '测试',
          creative_philosophy: { archetypes: [arch], themePhrase: '体面与代价' },
        },
      });
      expect(tierS.sectionsIncluded).toContain('philosophy_operational_rules');
      expect(tierS.markdown).toContain(ruleSignatureByArchetype[arch]);
      expect(tierS.markdown).toContain('主题短句（意短）：体面与代价');
      // Inactive philosophy rules must NOT leak into Tier S
      for (const other of CREATIVE_PHILOSOPHY_ARCHETYPES) {
        if (other !== arch) {
          expect(tierS.markdown).not.toContain(ruleSignatureByArchetype[other]);
        }
      }
    }

    // Local lens switch in Tier S notes non-exclusive switching from book baseline
    const switchedTierS = compileBookScreenwritingConstitution({
      creativeBrief: {
        rawRequirement: '测试',
        creative_philosophy: { archetypes: ['plot_drive'] },
      },
      episodeBudget: { activePhilosophyLens: ['emotion_drive'] },
    });
    expect(switchedTierS.effectivePhilosophyLens).toEqual({
      effectiveArchetypes: ['emotion_drive'],
      source: 'episode',
      bookBaseline: ['plot_drive'],
      inherited: false,
    });
    expect(switchedTierS.markdown).toContain(
      '当前段位局部切换为 [emotion_drive]（全书基线：[plot_drive]',
    );
    expect(switchedTierS.markdown).toContain('先定压抑→释放情绪弧线与情绪红线');
    expect(switchedTierS.markdown).not.toContain('信息不对等/差异优势→行动→收获');

    // Malformed runtime archetype strings in corrupted project.yaml never crash compiler
    const resilientTierS = compileBookScreenwritingConstitution({
      creativeBrief: {
        rawRequirement: '测试容错',
        creative_philosophy: {
          archetypes: ['corrupt_runtime_value' as never, 'plot_drive'],
        },
      },
    });
    expect(resilientTierS.effectivePhilosophyLens.effectiveArchetypes).toEqual(['plot_drive']);
    expect(resilientTierS.markdown).toContain('信息不对等/差异优势→行动→收获');

    // Budget stays within 1400 chars even with 3 active philosophies
    const tripleTierS = compileBookScreenwritingConstitution({
      creativeBrief: {
        rawRequirement: '测试',
        creative_philosophy: {
          archetypes: ['plot_drive', 'target_climax', 'setting_collision'],
          themePhrase: '秩序与自由',
          controllingIdea: '规则反噬制定者',
        },
      },
      effectiveAuthorOpinionsBlock: '- 严禁旁白说教',
    });
    expect(tripleTierS.charCount).toBeLessThanOrEqual(1400);
    expect(tripleTierS.estimatedTokens).toBeLessThanOrEqual(650);
    expect(tripleTierS.markdown).toContain('严禁旁白说教');
  });

  it('compiles Tier D multi-scale lens switching and EP19 performanceMotivation cleanly without leaking raw keys', () => {
    const { doc } = makeTempProject();
    doc.creative_brief!.creative_philosophy = { archetypes: ['plot_drive'] };
    doc.outline_v2!.phases[0]!.boxScriptBudget = {
      activePhilosophyLens: ['setting_collision'],
      lensShiftReason: '本卷进入密闭拍卖规则场',
    };
    doc.episode_outlines![0]!.activePhilosophyLens = ['emotion_drive'];
    doc.scene_graph!.nodes[0]!.craftBlueprint = {
      weight: 'heavy_dramatize',
      activePhilosophyLens: ['target_climax'],
      goal: '当众让宿敌高位接盘',
      staging: {
        subtext: '句句夸奖皆是捧杀',
        performanceMotivation: {
          source: 'character_source',
          beatHook: '损友假装手滑打翻茶盏打断对手报价节奏',
          respectsStoryMotive: true,
        },
      },
    };

    const contract = compileChapterScreenwritingContext({
      episodeId: 'ep-1',
      chapterId: 'ch-0001',
      episodes: doc.episode_outlines,
      outline: doc.outline_v2,
      sceneGraph: doc.scene_graph,
      creativeBrief: doc.creative_brief,
    });
    expect(contract.effectivePhilosophyLens).toEqual({
      effectiveArchetypes: ['emotion_drive'],
      source: 'episode',
      bookBaseline: ['plot_drive'],
      inherited: false,
    });

    const md = formatSceneExecutionContractMarkdown(contract);
    expect(md).toContain('当前段位局部切换为 [emotion_drive]（全书基线：[plot_drive]');
    expect(md).toContain('当前段位局部切换为 [target_climax]（全书基线：[plot_drive]');
    expect(md).toContain(
      '表演动机：策源=角色策源；抓手=损友假装手滑打翻茶盏打断对手报价节奏（服从故事动机）',
    );
    expect(md).toContain('局部创作观透镜：设定流（切换理由：本卷进入密闭拍卖规则场）');
    for (const rawKey of [
      'performanceMotivation',
      'character_source',
      'activePhilosophyLens',
      'craftBlueprint',
    ]) {
      expect(md).not.toContain(rawKey);
    }
  });
});

describe('Wave 21A Lane 1: Handlers (creativeBriefHandlers & screenwritingBlueprintHandlers)', () => {
  it('creativeBriefUpdateHandler deep-merges new philosophy fields and attaches detectedPhilosophyCandidates only when unconfirmed', async () => {
    const { dir } = makeTempProject();

    // 1. Unconfirmed brief with narrative-engine cues -> attaches detectedPhilosophyCandidates
    const res1 = await creativeBriefUpdateHandler({
      params: {
        updates: {
          creative_philosophy: {
            rawColloquialSeed: '靠信息不对等与差异优势提前布局，借局中局撬动对手筹码。',
            triageNotes: { origin: '信息差翻盘' },
            themePhrase: '算计与代价',
          },
        },
      },
      projectDir: dir,
      sessionId: 's-w21a-1',
      abort: new AbortController().signal,
    });
    expect(res1.metadata?.type).toBe('field_patch');
    const candidates = res1.metadata?.detectedPhilosophyCandidates as
      | Array<{ primary: string; secondary?: string }>
      | undefined;
    expect(candidates?.length).toBeGreaterThanOrEqual(1);
    expect(candidates?.[0]?.primary).toBe('plot_drive');
    const data1 = res1.metadata?.data as { creative_philosophy?: Record<string, unknown> };
    expect(data1.creative_philosophy?.themePhrase).toBe('算计与代价');

    // 2. Confirmed archetypes -> omits detectedPhilosophyCandidates, preserves existing triageNotes on partial merge
    const doc = loadProject(dir)!;
    doc.creative_brief!.creative_philosophy = {
      rawColloquialSeed: '靠信息不对等提前布局',
      triageNotes: { origin: '信息差翻盘' },
    };
    saveProject(dir, doc);
    const res2 = await creativeBriefUpdateHandler({
      params: {
        updates: {
          creative_philosophy: {
            archetypes: ['plot_drive', 'emotion_drive'],
            authorConfirmed: true,
            triageNotes: { excels: '快节奏智斗' },
          },
        },
      },
      projectDir: dir,
      sessionId: 's-w21a-2',
      abort: new AbortController().signal,
    });
    expect(res2.metadata?.detectedPhilosophyCandidates).toBeUndefined();
    const data2 = res2.metadata?.data as {
      creative_philosophy?: { triageNotes?: { origin?: string; excels?: string } };
    };
    expect(data2.creative_philosophy?.triageNotes).toEqual({
      origin: '信息差翻盘',
      excels: '快节奏智斗',
    });

    // 3. Helper respects authorConfirmed === false (still attaches candidates for Leader to confirm)
    const unconfirmed = detectUnconfirmedBriefPhilosophyCandidates({
      rawRequirement: '先抑后扬情绪红线，人前显圣爆发打脸爽感',
      creative_philosophy: { archetypes: ['plot_drive'], authorConfirmed: false },
    });
    expect(unconfirmed[0]?.primary).toBe('emotion_drive');
  });

  it('handleScreenwritingBlueprintCommit persists Wave 21A fields atomically in 1 save and surfaces unconfirmed candidates', async () => {
    const { dir } = makeTempProject();
    const saveSpy = vi.fn(saveProject);

    const res = await handleScreenwritingBlueprintCommit(
      dir,
      {
        conception: {
          creativePhilosophy: {
            rawColloquialSeed: '把角色丢进极端规则与异质环境，靠多极碰撞和规则反噬逼出求生抉择。',
            triageNotes: { origin: '极端规则逼人显形', enjoys: '规则漏洞博弈' },
            themePhrase: '规则与人性',
            authorConfirmed: false,
          },
        },
        boxScript: {
          phaseId: 'phase-1',
          budget: {
            activePhilosophyLens: ['setting_collision', 'plot_drive'],
            lensShiftReason: '第一卷主立极端规则与信息差博弈',
          },
          episodeUpdates: [
            {
              episodeId: 'ep-1',
              activePhilosophyLens: ['emotion_drive'],
              lensShiftReason: '单集切情绪蓄压',
            },
          ],
        },
        scenes: [
          {
            id: 'sc-1',
            episodeId: 'ep-1',
            craftBlueprint: {
              activePhilosophyLens: ['target_climax'],
              staging: {
                performanceMotivation: {
                  source: 'env_rule_trial',
                  beatHook: '前三名竞拍者相继触犯静音规则被罚离场，主角第四次反用规则破局',
                  respectsStoryMotive: true,
                },
              },
            },
          },
        ],
      },
      { saveProjectFn: saveSpy },
    );

    expect(res.ok).toBe(true);
    expect(res.saveCallCount).toBe(1);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(res.detectedPhilosophyCandidates?.[0]?.primary).toBe('setting_collision');

    const reloaded = loadProject(dir)!;
    expect(reloaded.creative_brief?.creative_philosophy?.themePhrase).toBe('规则与人性');
    expect(reloaded.creative_brief?.creative_philosophy?.triageNotes?.origin).toBe(
      '极端规则逼人显形',
    );
    expect(reloaded.outline_v2?.phases[0]?.boxScriptBudget?.activePhilosophyLens).toEqual([
      'setting_collision',
      'plot_drive',
    ]);
    expect(reloaded.outline_v2?.phases[0]?.boxScriptBudget?.lensShiftReason).toContain('极端规则');
    expect(reloaded.episode_outlines?.[0]?.activePhilosophyLens).toEqual(['emotion_drive']);
    expect(reloaded.episode_outlines?.[0]?.lensShiftReason).toBe('单集切情绪蓄压');
    expect(reloaded.scene_graph?.nodes[0]?.craftBlueprint?.activePhilosophyLens).toEqual([
      'target_climax',
    ]);
    expect(
      reloaded.scene_graph?.nodes[0]?.craftBlueprint?.staging?.performanceMotivation?.source,
    ).toBe('env_rule_trial');
  });
});

describe('Wave 21A Lane 1: EP18 Single-Source 10-Locale formatTextAsTypographicSkeleton', () => {
  it('masks letters and digits across all 10 locales while preserving line breaks, quotes, and punctuation', () => {
    expect(formatTextAsTypographicSkeleton('')).toBe('');

    const multilingualSample = [
      '「你真练啊！」他笑了一声，顿住……——3步！',
      '“Hello, world!” — café, niño, Straße, coração, Привет 42?',
      'あいうカタカナ・한글123。',
    ].join('\n');

    const skeleton = formatTextAsTypographicSkeleton(multilingualSample);
    expect(skeleton).toBe(
      [
        '「口口口口！」口口口口口，口口……——口口！',
        '“口口口口口, 口口口口口!” — 口口口口, 口口口口, 口口口口口口, 口口口口口口口, 口口口口口口 口口?',
        '口口口口口口口・口口口口口。',
      ].join('\n'),
    );

    // Custom placeholder character (and empty fallback to 口)
    expect(formatTextAsTypographicSkeleton('Hi, 你好!', '■')).toBe('■■, ■■!');
    expect(formatTextAsTypographicSkeleton('Hi!', '')).toBe('口口!');
  });
});
