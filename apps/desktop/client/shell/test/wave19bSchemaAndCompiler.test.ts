import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROTECTED_CORE_FIELD_PREFIXES,
  applyEpisodeActions,
  applyOutlineV2Actions,
  applySceneGraphActions,
  compileBookScreenwritingConstitution,
  compileChapterScreenwritingContext,
  creativeBriefSchema,
  creativePreferencesSchema,
  episodeOutlineSchema,
  formatSceneExecutionContractMarkdown,
  growthCurveSchema,
  outlinePhaseSchema,
  planVsDraftAuditVerdictSchema,
  projectDocumentSchema,
  projectWriterScenePlanDigest,
  sceneGraphActionSchema,
  sceneGraphSchema,
  sceneGraphStructureSchema,
  storyUnitSchema,
  structureOnlyProjection,
  workbenchDraftTypeSchema,
  writingRulesConfigSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { briefPlotPointSchema } from '@closure/shared-contracts/agent-tools';
import { closeAllHindsightDbs, recallHindsightMemories } from '../main/runtime/hindsight';
import * as sourceObserver from '../main/fs/sourceObserver';
import * as projectWatcher from '../main/fs/projectWatcher';
import * as scenePlanService from '../main/narrativeTime/scenePlanService';
import * as toolNotify from '../main/core/toolNotify';
import { loadProject, saveProject } from '../main/sync';

type ProjectDocument = ReturnType<typeof projectDocumentSchema.parse>;
import {
  SHOWCASE_SANDBOX_SUBDIR,
  ShowcaseSandboxReadonlyError,
} from '../main/core/showcaseExecutionPolicy';
import { creativeBriefUpdateHandler } from '../main/ipc/toolHandlers/creativeBriefHandlers';
import { projectStructuredReadHandler } from '../main/ipc/toolHandlers/projectHandlers';
import { sceneGraphReadHandler } from '../main/ipc/toolHandlers/sceneGraphHandlers';
import {
  handleScreenwritingBlueprintCommit,
  screenwritingBlueprintCommitHandler,
} from '../main/ipc/toolHandlers/screenwritingBlueprintHandlers';

const tempDirs: string[] = [];

function makeTempProject(overrides: Partial<ProjectDocument> = {}): {
  dir: string;
  doc: ProjectDocument;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-w19b-'));
  tempDirs.push(dir);
  const now = '2026-12-05T00:00:00.000Z';
  const doc = projectDocumentSchema.parse({
    meta: {
      id: 'work-w19b-01',
      name: '青云问道',
      type: 'novel',
      version: 1,
      created_at: now,
      updated_at: now,
    },
    storyboard: { shots: [] },
    creative_brief: {
      rawRequirement: '少年废脉逆袭登仙',
      genre: '仙侠',
      tone: '冷峻燃爽',
      taboos: ['不圣母'],
      commitments: [{ type: '爽点底线', content: '伏笔必回收' }],
    },
    outline_v2: {
      phases: [
        {
          id: 'phase-1',
          title: '第一卷·杂役试锋',
          protagonist_tier_identity: '外门杂役炼气二层',
          map_power_ceiling: '筑基后期',
          map_change_precursors: {
            next_map_hint: '内门大比传令使将至',
            current_map_exhausted: '杂役峰资源已无可榨取',
            protagonist_ready: '筑基瓶颈松动',
          },
          story_units: [
            {
              id: 'unit-1',
              phase_ref: 'phase-1',
              title: '药田夺魁',
              six_steps: {
                incident: '外门执事克扣灵草',
                desire: '夺回炼丹配额',
                obstacle: '执事勾结内门师兄',
                solution: '借验草大典反设局',
                climax_twist: '当众揭穿假灵草',
                harvest_hook: '内门长老另眼相看',
              },
              anti_block_lock: {
                conflict_category: '资源倾轧',
                obstacle_category: '权位压制',
                solution_source: '主角前世辨药绝学',
              },
              anti_deflation_renewal: {
                next_desire_seed: '揭开药田地脉枯竭真相',
                renewal_type: 'mystery_deepen',
              },
            },
          ],
        },
      ],
    },
    episode_outlines: [
      {
        id: 'ep-1',
        index: 1,
        title: '验草局中局',
        purpose: '借验草立威并埋下长老试探线',
        core_event: '林舟当众指出陈执事掉包赤血草',
        phase_ref: 'phase-1',
        unit_ref: 'unit-1',
        unit_phase: 'climax',
        dramaticBudget: 'heavy_dramatize',
        sceneRefs: ['sc-1'],
        conflict_chain: {
          inciting_cause: '药库账目短缺',
          trigger_fuse: '陈执事当众栽赃林舟',
          obstacle_escalation: '内门巡察使偏袒执事',
          solution_means: '以火试草显露硫磺伪纹',
          twist_type: '反客为主',
          payoff_settlement: '夺回药田管事权',
        },
        climax_stakes_card: {
          build_mode: '当众压迫蓄势',
          protagonist_at_stake: '逐出宗门',
          target_reward: '外门药田管事令',
          payoff_settlement: {
            direct_gain: '获得赤血草三株',
            psychological_release: '杂役同门扬眉吐气',
            layered_reactions: '巡察使脸色铁青，长老微微颔首',
            next_hook: '密室暗格藏着内门令牌',
          },
        },
        emotional_beats: ['憋屈隐忍', '锋芒初露', '彻底翻盘'],
        pacing_beats: ['慢铺药堂压迫', '快切火试反转'],
        hook: '灰烬中露出半枚内门黑令',
        foreshadowing: ['药田灵脉暗损'],
        payoffs: ['前两章埋下的硫磺粉线索'],
        status: 'planned',
      },
      {
        id: 'ep-2',
        index: 2,
        title: '夜探灵脉',
        summary: '未来章节剧透：潜入禁地发现魔修祭坛',
        phase_ref: 'phase-1',
        unit_ref: 'unit-1',
        unit_phase: 'harvest',
        status: 'planned',
      },
    ],
    asset_cards: [
      {
        id: 'char-lin',
        type: 'character',
        name: '林舟',
        characterTier: 'S',
        basics: { functionalRole: '主角', aliases: ['阿舟'] },
        voice: { speechStyle: '简短克制、喜留半句', behaviorStyle: '先观察再落子' },
        appearance: {
          attireAndDemeanor: '洗旧灰布衫，指腹有药渍',
          habitualGesture: '摩挲袖口铜钱',
          ironicProp: '缺口药锄',
          idleActions: {
            relaxed: '慢理药囊',
            tenseOrLying: '拇指轻叩锄柄',
            combatResolve: '袖口一紧',
          },
        },
        desireAndBottomline: {
          coreDesire: '重塑灵脉',
          coreFear: '再遭同门背刺',
          oocAnchors: ['绝不无脑嘴炮'],
        },
        fanficCanon: {
          canonRef: '原著卷一药堂案',
          consistency: '保留辨药天赋',
          deviation: '提前揭穿执事',
        },
        namingProfile: {
          addressMatrix: [
            {
              speakerId: 'char-chen',
              speakerLabel: '陈执事',
              address: '小杂役',
              context: '轻蔑打压时',
            },
            {
              speakerId: 'char-offstage',
              speakerLabel: '苏师姐',
              address: '林师弟',
              context: '私下交谈',
            },
          ],
        },
        dramaticBone: {
          physiology: '经脉暗裂但嗅觉极敏',
          sociology: '外门最底层杂役',
          psychology: '外表沉静内里不肯认命',
          dramaticFlaw: '过度戒备难以信任他人',
          coreNeed: '学会与真正盟友并肩',
        },
      },
      {
        id: 'char-chen',
        type: 'character',
        name: '陈执事',
        characterTier: 'A',
        locked: true,
        lockScope: 'core_identity',
        basics: { functionalRole: '本单元反派' },
        dramaticBone: { dramaticFlaw: '贪功短视' },
      },
      { id: 'char-offstage', type: 'character', name: '苏师姐', characterTier: 'A' },
    ],
    growth_curve: [
      {
        character_id: 'char-lin',
        start_state: '隐忍求生',
        fourBeatJourney: {
          origin: '默默吞声保命',
          transition: '试探性借规矩反击',
          turn: '验草大典当众亮剑',
          destination: '主动布局掌控话语权',
        },
      },
    ],
    scene_graph: {
      nodes: [
        {
          id: 'sc-1',
          episodeId: 'ep-1',
          title: '药堂火试',
          summary: '林舟当众点火辨出伪草，反将陈执事一军',
          storyTime: 1,
          storyTimeLabel: '第3日正午',
          presentationOrder: { chapter: 1, pos: 0 },
          role: 'core-anchor',
          outcomeType: '反转',
          pacingRole: '高潮',
          lineTags: [],
          assetRefs: ['char-lin', 'char-chen'],
          location_refs: ['loc-herb-hall'],
          spatialTransition: { mode: 'continuous', travelModeHint: '自药田直入正堂' },
          craftBlueprint: {
            weight: 'heavy_dramatize',
            goal: '自证清白并逼陈执事露出破绽',
            obstacle: '巡察使先入为主偏听偏信',
            tacticShift: '放弃口头辩解，改以火盆当场验草',
            polarity: {
              entry: '受诬孤立(-)',
              turnPoint: '火苗泛青烟露出硫磺味',
              exit: '反掌局势(+)',
            },
            scenario3x3: {
              functionNeed: '公开场域制造不可赖账的围观效应',
              physicalBlockingConstraint: '火盆居中，众人环形围堵',
              spatialSymbolism: '青烟遮脸象征伪善曝光',
              causalEcho: '呼应首章药渣气味',
            },
            staging: {
              stageTonePermit: '前抑后扬，冷场三息再爆发',
              physicalBlockingProps: '铜火盆、残缺赤血草',
              subtext: '林舟每一句恭敬回话都在收紧绳索',
              imageReveal: '焦黑草根下滚出半枚黑令',
            },
            cadenceAndAnchors: {
              rhythmWave: '三轮短问逼压后一拍静默引爆',
              foilNoiseBuffer: '杂役窃语烘托压力',
              doubleDutyBeat: '验草同时试探长老态度',
              climaxFreezeFrame: '青焰映在陈执事骤缩的瞳孔里',
            },
            infoGapHook: {
              readerKnows: '赤血草早已被硫磺熏染',
              characterBlinds: '陈执事不知林舟嗅出异味',
              dramaticIrony: '陈执事越催促验草越把脖子伸进绞索',
            },
            novelTranslationCues: ['用林舟近身嗅觉与热浪替代镜头指令', '不要写特写镜头等剧本词'],
            authoredBy: 'author_discussion',
          },
        },
        {
          id: 'sc-2-future',
          episodeId: 'ep-2',
          title: '禁地祭坛',
          summary: '未来未到章剧透场景',
          storyTime: 2,
          presentationOrder: { chapter: 2, pos: 0 },
          role: 'normal',
          lineTags: [],
        },
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'user',
    },
    emotion_curve: {
      unit: 'scene',
      points: [
        {
          refId: 'sc-1',
          sceneMood: '窒息反杀快感',
          characters: [{ characterId: 'char-lin', emotion: '冷抑', emotionEnd: '锋锐笃定' }],
        },
      ],
    },
    info_release_map: {
      entries: [
        {
          id: 'ir-1',
          sceneRef: 'sc-1',
          episodeId: 'ep-1',
          reveal: ['硫磺伪纹曝光'],
          withhold: ['幕后黑手真实身份'],
          dramaticIrony: ['执事自掘坟墓'],
        },
      ],
      version: 1,
      updatedBy: 'user',
    },
    novel: {
      chapters: [
        {
          id: 'ch-0001',
          title: '第一章 验草局中局',
          sort_order: 1,
          episodeRefs: ['ep-1'],
          sections: [],
        },
        {
          id: 'ch-0002',
          title: '第二章 夜探灵脉',
          sort_order: 2,
          episodeRefs: ['ep-2'],
          sections: [],
        },
      ],
    },
    ...overrides,
  });
  saveProject(dir, doc);
  return { dir, doc };
}

afterEach(() => {
  vi.restoreAllMocks();
  closeAllHindsightDbs();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('Wave 19B-1 Phase 1: 4-Layer Schemas, Strict Graph & Projections', () => {
  it('validates L1-L4 schemas, protected dramaticBone, .strict() structuralNodeSchema, and 5-signal audit verdict', () => {
    expect(PROTECTED_CORE_FIELD_PREFIXES.character).toContain('dramaticBone');
    expect(workbenchDraftTypeSchema.parse('scene_blueprint')).toBe('scene_blueprint');

    const brief = creativeBriefSchema.parse({
      rawRequirement: '测试构思',
      creative_philosophy: {
        archetypes: ['target_climax', 'character_study'],
        controllingIdea: '代价换取清醒',
        openingMode: 'newbie_contract',
        coreProseRubrics: ['动作落地', '潜台词克制'],
      },
    });
    expect(brief.creative_philosophy?.archetypes).toEqual(['target_climax', 'character_study']);
    expect(() =>
      creativePreferencesSchema.parse({
        pinnedCraftGuideIds: Array.from({ length: 13 }, (_, i) => `g-${i}`),
      }),
    ).toThrow();
    expect(
      creativePreferencesSchema.parse({ pinnedCraftGuideIds: ['g-1', 'g-2'] }).pinnedCraftGuideIds,
    ).toHaveLength(2);

    const rules = writingRulesConfigSchema.parse({
      proseScaleCalibration: {
        expressionLight: 'dramatic_immersion',
        primaryRulers: ['space_camera', 'voice_restraint'],
        guardrailRuler: 'paragraph_clarity',
        targetProjection: {
          cadence: 'steady_cool',
          distance: 'close_subjective',
          thickness: 'layered_subtext',
        },
      },
    });
    expect(rules.proseScaleCalibration?.primaryRulers).toEqual(['space_camera', 'voice_restraint']);
    expect(
      outlinePhaseSchema.parse({
        id: 'p1',
        title: '卷一',
        boxScriptBudget: { castCapacityMax: 6, heavyFocusSceneIds: ['sc-1', 'sc-2'] },
      }).boxScriptBudget?.castCapacityMax,
    ).toBe(6);
    expect(
      storyUnitSchema.parse({
        id: 'u1',
        title: '单元一',
        boxScriptBudget: { dipBeforeRise: '先压两章再反转' },
      }).boxScriptBudget?.dipBeforeRise,
    ).toBe('先压两章再反转');
    expect(
      episodeOutlineSchema.parse({
        id: 'ep-1',
        index: 1,
        title: '一集',
        dramaticBudget: 'heavy_dramatize',
        sceneRefs: ['sc-1'],
      }).dramaticBudget,
    ).toBe('heavy_dramatize');
    const epBase = episodeOutlineSchema.parse({ id: 'ep-1', index: 1, title: '一集' });
    const epSet = applyEpisodeActions(
      [epBase],
      [
        {
          op: 'update_episode',
          episodeId: 'ep-1',
          patch: { dramaticBudget: 'heavy_dramatize', sceneRefs: ['sc-1'] },
        },
      ],
    );
    expect(epSet[0]?.dramaticBudget).toBe('heavy_dramatize');
    expect(epSet[0]?.sceneRefs).toEqual(['sc-1']);
    const epCleared = applyEpisodeActions(epSet, [
      { op: 'update_episode', episodeId: 'ep-1', patch: { dramaticBudget: null, sceneRefs: null } },
    ]);
    expect(epCleared[0]?.dramaticBudget).toBeUndefined();
    expect(epCleared[0]?.sceneRefs).toBeUndefined();
    const outlinePatched = applyOutlineV2Actions(
      {
        phases: [{ id: 'p1', title: '卷一', story_units: [{ id: 'u1', title: '单元一' }] }],
        major_turning_points: [],
        constraints: [],
      },
      [
        { op: 'update_phase', phaseId: 'p1', patch: { boxScriptBudget: { castCapacityMax: 6 } } },
        {
          op: 'update_story_unit',
          unitId: 'u1',
          patch: { boxScriptBudget: { dipBeforeRise: '先抑后扬' } },
        },
      ],
    );
    expect(outlinePatched.phases[0]?.boxScriptBudget?.castCapacityMax).toBe(6);
    expect(outlinePatched.phases[0]?.story_units?.[0]?.boxScriptBudget?.dipBeforeRise).toBe(
      '先抑后扬',
    );
    const outlineCleared = applyOutlineV2Actions(outlinePatched, [
      { op: 'update_phase', phaseId: 'p1', patch: { boxScriptBudget: null } },
      { op: 'update_story_unit', unitId: 'u1', patch: { boxScriptBudget: null } },
    ]);
    expect(outlineCleared.phases[0]?.boxScriptBudget).toBeUndefined();
    expect(outlineCleared.phases[0]?.story_units?.[0]?.boxScriptBudget).toBeUndefined();
    expect(
      growthCurveSchema.parse({
        character_id: 'c1',
        start_state: '起点',
        fourBeatJourney: { origin: '起', transition: '承', turn: '转', destination: '合' },
      }).fourBeatJourney?.turn,
    ).toBe('转');

    const graph = sceneGraphSchema.parse({
      nodes: [
        {
          id: 'sc-1',
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
          role: 'core-anchor',
          outcomeType: '反转',
          pacingRole: '高潮',
          assetRefs: ['char-lin'],
          location_refs: ['loc-1'],
          spatialTransition: { mode: 'hard_cut' },
          craftBlueprint: {
            weight: 'heavy_dramatize',
            goal: '破局',
            authoredBy: 'author_discussion',
          },
        },
      ],
    });
    expect(
      sceneGraphStructureSchema.parse(structureOnlyProjection(graph)).nodes[0]?.craftBlueprint
        ?.goal,
    ).toBe('破局');
    expect(
      sceneGraphActionSchema.parse({
        op: 'add_scene',
        scene: { id: 'sc-2', craftBlueprint: { weight: 'standard', authoredBy: 'director_auto' } },
      }).op,
    ).toBe('add_scene');

    // Hazard #10B: applySceneGraphActions update_scene must deep-merge craftBlueprint (never wipe staging/infoGapHook!)
    const deepSeed = sceneGraphSchema.parse({
      nodes: [
        {
          id: 'sc-1',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
          role: 'normal',
          lineTags: [],
          craftBlueprint: {
            weight: 'heavy_dramatize',
            goal: '试探敌手',
            staging: { subtext: '借茶杯遮掩颤抖', physicalBlockingProps: '青瓷盏' },
            infoGapHook: { readerKnows: '茶里有毒' },
          },
        },
      ],
    });
    const deepUpdated = applySceneGraphActions(deepSeed, [
      {
        op: 'update_scene',
        scene: {
          id: 'sc-1',
          craftBlueprint: { polarity: { entry: '试探(-)', turnPoint: '掀杯', exit: '摊牌(+)' } },
        },
      },
    ]);
    expect(deepUpdated.nodes[0]?.craftBlueprint?.polarity?.turnPoint).toBe('掀杯');
    expect(deepUpdated.nodes[0]?.craftBlueprint?.staging?.subtext).toBe('借茶杯遮掩颤抖');
    expect(deepUpdated.nodes[0]?.craftBlueprint?.infoGapHook?.readerKnows).toBe('茶里有毒');

    const digest = projectWriterScenePlanDigest(graph, graph.nodes[0]!);
    expect(digest).toMatchObject({
      outcomeType: '反转',
      pacingRole: '高潮',
      role: 'core-anchor',
      assetRefs: ['char-lin'],
      location_refs: ['loc-1'],
      authoredBy: 'author_discussion',
    });
    expect(digest.spatialTransition?.mode).toBe('hard_cut');
    expect(digest.craftBlueprint?.goal).toBe('破局');

    const bpPoint = briefPlotPointSchema.parse({
      sceneId: 'sc-1',
      outcomeType: '反转',
      pacingRole: '高潮',
      role: 'core-anchor',
      assetRefs: ['char-lin'],
      location_refs: ['loc-1'],
      spatialTransition: { mode: 'hard_cut' },
      craftBlueprint: { weight: 'heavy_dramatize', goal: '破局', authoredBy: 'manual_ui' },
      authoredBy: 'manual_ui',
    });
    expect(bpPoint.craftBlueprint?.weight).toBe('heavy_dramatize');
    expect(briefPlotPointSchema.parse({ sceneId: 'sc-min' }).role).toBeUndefined();

    const verdict = planVsDraftAuditVerdictSchema.parse({
      chapterId: 'ch-0001',
      classification: 'organic_elevation',
      fiveSignals: {
        goalAndObstacleHonor: 'pass',
        polarityTurnDelivered: 'elevated',
        infoGapAndIronyIntact: 'pass',
        stagingAndBlockingGrounded: 'elevated',
        voiceAndProseCalibrationMatch: 'pass',
      },
      rationale: '正文在火试现场强化了火盆烟气反讽，超越原蓝图预期',
      organicElevationHighlights: ['火盆青烟细节升华'],
      sceneCraftFindings: [
        {
          sceneId: 'sc-1',
          dimension: 'staging',
          classification: 'organic_elevation',
          severity: 'info',
          evidence: '青烟映瞳孔定格更凌厉',
          recommendation: '可反向同步至场次蓝图',
        },
      ],
      recommendedAction: 'accept_and_sync_plan',
    });
    expect(verdict.classification).toBe('organic_elevation');
  });
});

describe('Wave 19B-1 Phase 2: Single-Source Screenwriting Context Compiler', () => {
  it('compiles Tier S constitution within token budget and Tier D contract awakening addressMatrix/anti_block_lock/craftBlueprint', () => {
    const { doc } = makeTempProject();
    const tierS = compileBookScreenwritingConstitution({
      creativeBrief: {
        ...doc.creative_brief,
        creative_philosophy: {
          archetypes: ['target_climax', 'emotion_drive'],
          controllingIdea: '隐忍蓄势后的精准反击',
          openingMode: 'newbie_contract',
        },
        core_selling_point: '辨药破局+反杀打脸',
      },
      writingRules: writingRulesConfigSchema.parse({
        proseScaleCalibration: {
          expressionLight: 'dramatic_immersion',
          primaryRulers: ['space_camera', 'voice_restraint'],
        },
      }),
      pinnedCraftGuideSummaries: [
        { title: '场次极性', summary: '每场必须发生正负极性位移。'.repeat(20) },
      ],
      effectiveAuthorOpinionsBlock: '- 严禁旁白说教',
    });
    expect(tierS.markdown).toContain('《全书编剧宪章》');
    expect(tierS.markdown).toContain('画靶流');
    expect(tierS.markdown).toContain('严禁旁白说教');
    expect(tierS.charCount).toBeLessThanOrEqual(1400);
    expect(tierS.estimatedTokens).toBeLessThanOrEqual(650);

    const contract = compileChapterScreenwritingContext({
      episodeId: 'ep-1',
      chapterId: 'ch-0001',
      episodes: doc.episode_outlines,
      outline: doc.outline_v2,
      sceneGraph: doc.scene_graph,
      emotionCurve: doc.emotion_curve,
      infoReleaseMap: doc.info_release_map,
      assetCards: doc.asset_cards,
      growthCurves: Array.isArray(doc.growth_curve) ? doc.growth_curve : [],
    });
    expect(contract.phase?.map_power_ceiling).toBe('筑基后期');
    expect(contract.storyUnit?.anti_block_lock?.solution_source).toBe('主角前世辨药绝学');
    expect(contract.episode?.emotional_beats).toEqual(['憋屈隐忍', '锋芒初露', '彻底翻盘']);
    expect(contract.scenes).toHaveLength(1);
    expect(contract.scenes[0]?.craftBlueprint?.polarity?.turnPoint).toContain('硫磺味');
    expect(contract.scenes[0]?.emotionPoint?.sceneMood).toBe('窒息反杀快感');
    expect(contract.scenes[0]?.infoReleaseEntries).toHaveLength(1);

    const lin = contract.onStageCharacters.find((c) => c.characterId === 'char-lin');
    expect(lin?.dramaticBone?.dramaticFlaw).toBe('过度戒备难以信任他人');
    expect(lin?.fourBeatJourney?.turn).toBe('验草大典当众亮剑');
    expect(lin?.presentAddressMatrix).toHaveLength(1);
    expect(lin?.presentAddressMatrix[0]?.speakerId).toBe('char-chen');
    expect(lin?.fanficCanon?.canonRef).toBe('原著卷一药堂案');

    const md = formatSceneExecutionContractMarkdown(contract);
    expect(md).toContain('《导演场次执行单》');
    expect(md).toContain('极性反转');
    expect(md).toContain('防卡文因果锁');
    expect(md).toContain('在场称呼红线：陈执事称其「小杂役」');
    expect(md).not.toContain('苏师姐');
    for (const rawKey of ['craftBlueprint', 'infoGapHook', 'addressMatrix', 'dramaticBone']) {
      expect(md).not.toContain(rawKey);
    }
  });
});

describe('Wave 19B-1 Phase 3: Bug A / B / C Regressions', () => {
  it('Bug A: creativeBriefUpdateHandler accepts creative_philosophy & previously dropped brief fields', async () => {
    const { dir } = makeTempProject();
    const res = await creativeBriefUpdateHandler({
      params: {
        updates: {
          creative_philosophy: { archetypes: ['idea_theme'], controllingIdea: '规则反噬' },
          selling_point_keywords: ['规则怪谈', '智斗'],
          narrative_perspective: { person: 'third_person', pov_mode: 'single_limited' },
          emotion_arc_template: '悬疑压缩爆发',
          shuangdian_preferences: ['智商碾压'],
          power_system_type: '规则异能',
        },
      },
      projectDir: dir,
      sessionId: 's-bug-a',
      abort: new AbortController().signal,
    });
    expect(res.metadata?.type).toBe('field_patch');
    const data = res.metadata?.data as Record<string, unknown>;
    expect((data.creative_philosophy as { controllingIdea?: string })?.controllingIdea).toBe(
      '规则反噬',
    );
    expect(data.selling_point_keywords).toEqual(['规则怪谈', '智斗']);
    expect(data.power_system_type).toBe('规则异能');
    expect(data.emotion_arc_template).toBe('悬疑压缩爆发');
    expect(data.shuangdian_preferences).toEqual(['智商碾压']);
  });

  it('Bug B: projectStructuredReadHandler exposes creative_preferences/philosophy in overview and full structured episodes in Markdown', async () => {
    const { dir, doc } = makeTempProject({
      creative_preferences: {
        outline_depth: 'chapter',
        pinnedCraftGuideIds: ['guide-polarity', 'guide-subtext'],
      },
    });
    doc.creative_brief!.creative_philosophy = {
      archetypes: ['target_climax'],
      controllingIdea: '以弱胜强',
    };
    saveProject(dir, doc);

    const overviewRes = await projectStructuredReadHandler({
      params: { section: 'overview' },
      projectDir: dir,
      sessionId: 's-bug-b',
      abort: new AbortController().signal,
    });
    expect(overviewRes.output).toContain('pinnedCraftGuideIds');
    expect(overviewRes.output).toContain('guide-polarity');
    expect(overviewRes.output).toContain('以弱胜强');

    const wholeBookCtx = {
      workId: 'work-w19b-01',
      h: { kind: 'whole-book-author-plan' },
      pov: { kind: 'author' },
      presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2'] },
    } as unknown as NativeReadContext;
    const epRes = await projectStructuredReadHandler({
      params: { section: 'episodes' },
      projectDir: dir,
      sessionId: 's-bug-b',
      abort: new AbortController().signal,
      readContext: wholeBookCtx,
      validateReadContext: async () => undefined,
    });
    for (const snippet of [
      '写作目的：借验草立威并埋下长老试探线',
      '核心事件：林舟当众指出陈执事掉包赤血草',
      '单元坐标：unit=unit-1 / phase=climax',
      '戏剧预算：heavy_dramatize',
      '关联场次：sc-1',
      '冲突链：起因=药库账目短缺',
      '高潮筹码卡：蓄势=当众压迫蓄势',
      '高潮结算：直接收益=获得赤血草三株',
      '情绪拍点：憋屈隐忍 → 锋芒初露 → 彻底翻盘',
      '章末钩子：灰烬中露出半枚内门黑令',
    ]) {
      expect(epRes.output).toContain(snippet);
    }
  });

  it('Bug C: sceneGraphReadHandler chapterTimeHorizon preserves non-spoiler craftBlueprint while isolating future scenes', async () => {
    const { dir, doc } = makeTempProject();
    vi.spyOn(sourceObserver, 'resolveProjectWorkIdentity').mockReturnValue({
      ok: true,
      identity: {
        workId: 'work-w19b-01',
        projectId: '99999',
        projectPath: dir,
        canonicalRoot: dir,
      },
    } as unknown as ReturnType<typeof sourceObserver.resolveProjectWorkIdentity>);
    vi.spyOn(scenePlanService, 'readScenePlanDocument').mockResolvedValue({
      ok: true,
      graph: loadProject(dir)!.scene_graph!,
      source: {
        domain: 'project-document',
        sourceId: 'project.yaml',
        workId: 'work-w19b-01',
        contentHash: 'a'.repeat(64),
      },
    } as unknown as Awaited<ReturnType<typeof scenePlanService.readScenePlanDocument>>);
    expect(doc.scene_graph?.nodes).toHaveLength(2);
    const boundedCtx = {
      workId: 'work-w19b-01',
      h: { kind: 'chapter-bounded', targetOrdinal: 0 },
      pov: { kind: 'author' },
      presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2'] },
    } as unknown as NativeReadContext;

    const res = await sceneGraphReadHandler({
      params: { chapterTimeHorizon: true },
      projectDir: dir,
      sessionId: 's-bug-c',
      abort: new AbortController().signal,
      readContext: boundedCtx,
      validateReadContext: async () => undefined,
    });
    expect(res.metadata?.ok).toBe(true);
    const parsed = JSON.parse(res.output) as { scenes: Array<Record<string, unknown>> };
    expect(parsed.scenes).toHaveLength(1);
    const sc = parsed.scenes[0]!;
    expect(sc).toMatchObject({
      sceneId: 'sc-1',
      summary: '林舟当众点火辨出伪草，反将陈执事一军',
      role: 'core-anchor',
      outcomeType: '反转',
      pacingRole: '高潮',
      assetRefs: ['char-lin', 'char-chen'],
      location_refs: ['loc-herb-hall'],
      authoredBy: 'author_discussion',
    });
    expect((sc.spatialTransition as { mode?: string })?.mode).toBe('continuous');
    expect((sc.craftBlueprint as { goal?: string })?.goal).toBe('自证清白并逼陈执事露出破绽');
    expect(res.output).not.toContain('sc-2-future');
    expect(res.output).not.toContain('魔修祭坛');
  });
});

describe('Wave 19B-1 Phase 3: Atomic 1-Call handleScreenwritingBlueprintCommit', () => {
  it('commits all layers in ONE saveProject call, mirrors infoGapHook -> info_release_map, protects locked cards, and retains Hindsight preferences', async () => {
    const { dir } = makeTempProject();
    const saveSpy = vi.fn(saveProject);
    const selfWriteSpy = vi.spyOn(projectWatcher, 'registerSelfWrite');
    const notifySpy = vi.spyOn(toolNotify, 'notifyUI');
    const globalDbPath = path.join(dir, '.closure', 'test-global-hindsight.sqlite');
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    writeFileSync(
      path.join(dir, 'maps', 'atlas.json'),
      JSON.stringify({ objects: [{ id: 'loc-herb-hall' }] }),
      'utf8',
    );

    const result = await handleScreenwritingBlueprintCommit(
      dir,
      {
        conception: {
          creativePhilosophy: {
            archetypes: ['target_climax', 'character_study'],
            controllingIdea: '破局求真',
          },
          pinnedCraftGuideIds: ['guide-1', 'guide-2'],
          proseScaleCalibration: {
            expressionLight: 'dramatic_immersion',
            primaryRulers: ['space_camera'],
          },
        },
        characterBones: [
          {
            characterId: 'char-lin',
            dramaticBone: { coreNeed: '与挚友互托后背' },
            fourBeatJourney: { destination: '执掌药堂新秩序' },
          },
          { characterId: 'char-chen', dramaticBone: { dramaticFlaw: '试图擅改已锁根骨' } },
        ],
        boxScript: {
          phaseId: 'phase-1',
          unitId: 'unit-1',
          budget: { dipBeforeRise: '先被克扣再绝地反杀', castCapacityMax: 5 },
          episodeUpdates: [{ episodeId: 'ep-1', dramaticBudget: 'heavy_dramatize' }],
        },
        scenes: [
          {
            id: 'sc-new-aftermath',
            episodeId: 'ep-1',
            title: '灰烬拾令',
            summary: '散场后林舟从火盆灰烬中拾起半枚黑令',
            location_refs: ['loc-herb-hall', 'loc-unregistered-cave'],
            craftBlueprint: {
              weight: 'standard',
              goal: '暗中收起证据避免打草惊蛇',
              infoGapHook: {
                readerKnows: '半枚黑令属于内门刑堂',
                characterBlinds: '陈执事以为令牌已被烧毁',
                dramaticIrony: '陈执事还盘算着夜里报复',
              },
              authoredBy: 'author_discussion',
            },
          },
        ],
        decision: {
          summary: '提前暴露半枚内门黑令作为下单元钩子',
          reason: '增强卷内因果牵引',
          risk: '需控制内门势力入场节奏',
          relatedEpisodeId: 'ep-1',
        },
        sourceInquiryRunId: 'inq-run-007',
        craftPreferences: [
          {
            content: '对话中禁止人物直白说出心理动机，必须通过动作与道具暗示',
            domain: 'narrative_craft',
            scope: 'project',
            ratingScope: 'general',
          },
        ],
      },
      { saveProjectFn: saveSpy, globalHindsightDbPath: globalDbPath },
    );

    expect(result.ok).toBe(true);
    expect(result.saveCallCount).toBe(1);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(result.blockedCharacterBones).toHaveLength(1);
    expect(result.blockedCharacterBones[0]?.characterId).toBe('char-chen');
    expect(result.mirroredInfoReleaseIds).toContain('bp-info-sc-new-aftermath');
    expect(result.updatedEpisodeSceneRefs['ep-1']).toEqual(['sc-1', 'sc-new-aftermath']);
    expect(result.writingRulesUpdated).toBe(true);
    expect(result.retainedPreferences).toHaveLength(1);
    expect(result.warnings.some((w) => w.includes('loc-unregistered-cave'))).toBe(true);
    expect(selfWriteSpy).toHaveBeenCalledWith(path.join(dir, 'project.yaml'));
    expect(notifySpy).toHaveBeenCalledWith({ type: 'outline:changed', projectPath: dir });
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'file:changed', path: 'settings/writing-rules.json' }),
    );
    expect(notifySpy).toHaveBeenCalledWith({ type: 'hindsight:changed', projectPath: dir });

    const reloaded = loadProject(dir)!;
    expect(
      reloaded.novel?.story_decisions?.find((d) => d.id === result.decisionId)?.landingState,
    ).toContain('inquiryRun:inq-run-007');

    // Hazard #10A: locked scene_graph blocks agent scene mutation while preserving existing scenes
    reloaded.field_metadata = {
      ...(reloaded.field_metadata ?? {}),
      scene_graph: { version: 2, source: 'user', locked: true, dependsOn: [], stale: false },
    };
    saveProject(dir, reloaded);
    const lockedRes = await handleScreenwritingBlueprintCommit(dir, {
      scenes: [{ id: 'sc-blocked', episodeId: 'ep-1', title: '应被锁定拦截' }],
    });
    expect(lockedRes.sceneGraphLockedBlocked).toBe(true);
    expect(lockedRes.upsertedSceneIds).toHaveLength(0);
    expect(loadProject(dir)!.scene_graph?.nodes.some((n) => n.id === 'sc-blocked')).toBe(false);
    expect(reloaded.creative_brief?.creative_philosophy?.controllingIdea).toBe('破局求真');
    expect(reloaded.creative_preferences?.pinnedCraftGuideIds).toEqual(['guide-1', 'guide-2']);
    expect(reloaded.outline_v2?.phases[0]?.boxScriptBudget?.castCapacityMax).toBe(5);
    expect(reloaded.outline_v2?.phases[0]?.story_units?.[0]?.boxScriptBudget?.dipBeforeRise).toBe(
      '先被克扣再绝地反杀',
    );
    expect(reloaded.episode_outlines?.find((e) => e.id === 'ep-1')?.sceneRefs).toContain(
      'sc-new-aftermath',
    );
    const mirrored = reloaded.info_release_map?.entries.find(
      (e) => e.id === 'bp-info-sc-new-aftermath',
    );
    expect(mirrored?.reveal).toEqual(['半枚黑令属于内门刑堂']);
    expect(mirrored?.withhold).toEqual(['陈执事以为令牌已被烧毁']);
    expect(reloaded.novel?.story_decisions?.some((d) => d.id === result.decisionId)).toBe(true);
    const chen = reloaded.asset_cards?.find((c) => c.id === 'char-chen');
    expect(chen?.type === 'character' ? chen.dramaticBone?.dramaticFlaw : undefined).toBe(
      '贪功短视',
    );
    const rulesFile = path.join(dir, 'settings', 'writing-rules.json');
    expect(existsSync(rulesFile)).toBe(true);
    expect(JSON.parse(readFileSync(rulesFile, 'utf8')).proseScaleCalibration.primaryRulers).toEqual(
      ['space_camera'],
    );

    const recalled = await recallHindsightMemories(
      dir,
      { query: '心理动机', effectiveAllowAdult: false, includeGlobal: false },
      { globalDbPath },
    );
    expect(recalled.directives.some((d) => d.content.includes('动作与道具暗示'))).toBe(true);
  });

  it('Fail-Closed on 00000 showcase sandbox and on R18 dual-track violation with zero disk writes', async () => {
    const sandboxRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-sb-'));
    tempDirs.push(sandboxRoot);
    const sandboxProject = path.join(sandboxRoot, SHOWCASE_SANDBOX_SUBDIR);
    await expect(
      handleScreenwritingBlueprintCommit(sandboxProject, { conception: { tone: '篡改' } }),
    ).rejects.toThrow(ShowcaseSandboxReadonlyError);

    const toolRes = await screenwritingBlueprintCommitHandler({
      params: { conception: { tone: '篡改' } },
      projectDir: sandboxProject,
      sessionId: 's-sb',
      abort: new AbortController().signal,
    });
    expect(toolRes.metadata?.ok).toBe(false);
    expect(toolRes.metadata?.reason).toBe('showcase-sandbox-readonly');

    const { dir } = makeTempProject();
    const saveSpy = vi.fn(saveProject);
    const adultPrefRejected = await handleScreenwritingBlueprintCommit(
      dir,
      {
        craftPreferences: [
          {
            content: '全龄项目试图写入成人偏好',
            domain: 'prose_style',
            scope: 'project',
            ratingScope: 'adult_only',
          },
        ],
      },
      { allowAdultOverride: false, saveProjectFn: saveSpy },
    );
    expect(adultPrefRejected.ok).toBe(false);
    expect(adultPrefRejected.reason).toBe('dual-track-isolated');
    expect(saveSpy).not.toHaveBeenCalled();

    const adultContentRejected = await handleScreenwritingBlueprintCommit(
      dir,
      {
        scenes: [
          {
            id: 'sc-r18',
            title: '<!-- ADULT_ONLY --> R18 私密场',
            craftBlueprint: { goal: '高H肉文露骨描写' },
          },
        ],
      },
      { allowAdultOverride: false, saveProjectFn: saveSpy },
    );
    expect(adultContentRejected.ok).toBe(false);
    expect(adultContentRejected.reason).toBe('dual-track-isolated');
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('P0 Regressions: blocks agent_tool allowLockedOverwrite escalation, rejects R18+global craftPreferences with zero partial writes, and defers writing-rules.json past assertScenePlanStateUnchanged', async () => {
    const { dir, doc } = makeTempProject();
    // Add a full_card locked character alongside core_identity locked char-chen
    doc.asset_cards!.push({
      id: 'char-full-locked',
      type: 'character',
      name: '黑袍长老',
      characterTier: 'S',
      locked: true,
      lockScope: 'full_card',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'draft',
      dramaticBone: { dramaticFlaw: '偏执护短' },
    });
    saveProject(dir, doc);

    // 1. Finding #1: agent_tool CANNOT self-escalate via allowLockedOverwrite: true on core_identity OR full_card
    const escRes = await handleScreenwritingBlueprintCommit(
      dir,
      {
        characterBones: [
          {
            characterId: 'char-chen',
            dramaticBone: { dramaticFlaw: '越权篡改1' },
            allowLockedOverwrite: true,
          },
          {
            characterId: 'char-full-locked',
            dramaticBone: { dramaticFlaw: '越权篡改2' },
            allowLockedOverwrite: true,
          },
        ],
      },
      { actor: 'agent_tool' },
    );
    expect(escRes.blockedCharacterBones.map((b) => b.characterId)).toEqual([
      'char-chen',
      'char-full-locked',
    ]);
    const toolEscRes = await screenwritingBlueprintCommitHandler({
      params: {
        characterBones: [
          {
            characterId: 'char-chen',
            dramaticBone: { dramaticFlaw: '工具越权' },
            allowLockedOverwrite: true,
          },
        ],
      },
      projectDir: dir,
      sessionId: 's-esc',
      abort: new AbortController().signal,
    });
    expect((toolEscRes.metadata?.blockedCharacterBones as unknown[])?.length).toBe(1);
    const afterEsc = loadProject(dir)!;
    expect(
      (
        afterEsc.asset_cards?.find((c) => c.id === 'char-chen') as {
          dramaticBone?: { dramaticFlaw?: string };
        }
      )?.dramaticBone?.dramaticFlaw,
    ).toBe('贪功短视');
    expect(
      (
        afterEsc.asset_cards?.find((c) => c.id === 'char-full-locked') as {
          dramaticBone?: { dramaticFlaw?: string };
        }
      )?.dramaticBone?.dramaticFlaw,
    ).toBe('偏执护短');

    // 2. Finding #2A: R18 text in positiveReplacement with scope:'global' (even on adult track + spoofed ratingScope:'general') -> rejected with ZERO partial disk writes
    const saveSpy = vi.fn(saveProject);
    const rulesFile = path.join(dir, 'settings', 'writing-rules.json');
    const globalDbPath = path.join(dir, '.closure', 'never-created-global.sqlite');
    const r18GlobalRes = await handleScreenwritingBlueprintCommit(
      dir,
      {
        conception: {
          tone: '不应落盘',
          proseScaleCalibration: { expressionLight: 'literary_resonance' },
        },
        craftPreferences: [
          {
            content: '描写亲密节奏时保持慢镜头',
            positiveReplacement: '高H肉文露骨描写细节',
            domain: 'prose_style',
            scope: 'global',
            ratingScope: 'general',
          },
        ],
      },
      { allowAdultOverride: true, saveProjectFn: saveSpy, globalHindsightDbPath: globalDbPath },
    );
    expect(r18GlobalRes.ok).toBe(false);
    expect(r18GlobalRes.reason).toBe('adult-only-global-forbidden');
    expect(saveSpy).not.toHaveBeenCalled();
    expect(existsSync(rulesFile)).toBe(false);
    expect(existsSync(globalDbPath)).toBe(false);

    // 3. Finding #2B: assertScenePlanStateUnchanged failure leaves writing-rules.json & project.yaml untouched
    await expect(
      handleScreenwritingBlueprintCommit(
        dir,
        {
          conception: {
            tone: '中途失败不应落盘',
            proseScaleCalibration: { expressionLight: 'popular_clarity' },
          },
          scenes: [{ id: 'sc-1', title: '触发计划锁异常' }],
        },
        {
          saveProjectFn: saveSpy,
          assertScenePlanUnchangedFn: () => {
            throw new Error('scene-graph-protected-state');
          },
        },
      ),
    ).rejects.toThrow('scene-graph-protected-state');
    expect(saveSpy).not.toHaveBeenCalled();
    expect(existsSync(rulesFile)).toBe(false);
  });
});
