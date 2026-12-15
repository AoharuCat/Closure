import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ALL_CORE_READONLY_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  WORKSPACE_DIRECTORY_NAME,
  buildBootstrapAtlasWorkspace,
} from '@closure/shared-contracts';
import {
  FiniteAtlasQueryAdapter,
  applyAtlasCommand,
  serializeAtlasDocument,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import {
  M2_CORE_READONLY_TOOL_IDS,
  M2_SPECIALIST_LOOP_ROLES,
  M2_STRICT_ONESHOT_ROLES,
  M2_ZERO_TOOL_ISOLATED_ROLES,
  classifyM2RoleAccess,
  loadAgentDefinition,
} from '../src/agent/agentDefinitions';
import { closeDb } from '../src/agent/persistence';
import {
  SHARED_STORY_DOMAINS_17,
  compileSharedStoryContext,
  getLiveStoryWatermark,
  setLiveStoryRadarHostProvider,
} from '../src/context/sharedStoryContext';
import {
  isLeaderPersonaAllowedForSession,
  renderLeaderPersonaSegment,
} from '../src/prompt/leaderPersona';
import { buildMainRunConfig, createWorkflowRuntime } from '../src/runtime/workflow';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { inspectWorldTool } from '../src/tool/unified-retrieval';
import {
  buildEpisodePlannerVars,
  buildStoryPlannerVars,
  dispatchEpisodePlannerTool,
  dispatchStoryPlannerTool,
} from '../src/tool/dispatch-planners';
import { resolveCouncilMemberAllowedTools } from '../src/tool/dispatch-council';
import {
  atlasSyncProposeTool,
  buildPostAcceptAtlasSyncCandidates,
  proposePostAcceptAtlasSync,
} from '../src/tool/atlas-sync';
import {
  BRIEF_REVIEWER_ALLOWED_TOOLS,
  createBriefReviewerNode,
} from '../src/nodes/brief-reviewer-node';
import {
  COMPLETENESS_VERIFY_ALLOWED_TOOLS,
  createCompletenessVerifyNode,
} from '../src/nodes/completeness-verify-node';
import {
  MULTI_REVIEW_ALLOWED_TOOLS,
  buildPostWriteSymmetryContext,
  createMultiReviewNode,
} from '../src/nodes/multi-review-node';
import {
  REVISION_OPTIMIZER_ALLOWED_TOOLS,
  createRevisionOptimizerNode,
  runWithInChainReadonlyLoopRunner,
} from '../src/nodes/revision-optimizer-node';
import { WORLD_AMENDER_ALLOWED_TOOLS, amendWorldState } from '../src/nodes/world-amender';
import { runWithNativeChapterOperation } from '../src/nodes/native-chapter-operation';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';
import type { ToolDefinition } from '../src/types';
import { rmBestEffort } from './rmBestEffort';
import { scriptedNativePorts } from './scriptedNativeFixtures';

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

const req = createRequire(import.meta.url);

function makeRichProjectFixture(projectPath: string) {
  mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'setting'), { recursive: true });
  mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
  mkdirSync(path.join(projectPath, 'materials'), { recursive: true });
  mkdirSync(path.join(projectPath, '.closure', 'decon'), { recursive: true });
  mkdirSync(path.join(projectPath, 'maps'), { recursive: true });
  mkdirSync(path.join(projectPath, '.git', 'refs', 'heads'), { recursive: true });
  mkdirSync(path.join(projectPath, '.git', 'logs'), { recursive: true });

  // Git Timeline state
  writeFileSync(path.join(projectPath, '.git', 'HEAD'), 'ref: refs/heads/arc-north\n', 'utf8');
  writeFileSync(
    path.join(projectPath, '.git', 'refs', 'heads', 'arc-north'),
    'abcdef1234567890abcdef1234567890abcdef12\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectPath, '.git', 'logs', 'HEAD'),
    '0000000 abcdef1 author <a@b.c> 1700000000 +0800\tcommit: 完成第一卷开篇里程碑\n',
    'utf8',
  );

  // Style & materials & decon
  writeFileSync(
    path.join(projectPath, 'settings', 'style.md'),
    '# 风格卡片\n\n## ① 声音画像\n冷峻克制的电影长镜头。\n\n## ④ 禁用套话\n严禁使用“嘴角勾起一抹弧度”。\n',
    'utf8',
  );
  writeFileSync(path.join(projectPath, 'materials', 'northern-weapons.md'), '# 北境兵器谱', 'utf8');
  writeFileSync(path.join(projectPath, '.closure', 'decon', 'ref-book-1.json'), '{}', 'utf8');

  // Custom card-schema.yaml (canonical CardSchemaSpec)
  const cardSchemaDoc = {
    schemaVersion: 1,
    appliedPresetIds: [],
    customCategories: [
      {
        id: 'mecha_frame',
        label: '机甲机体',
        baseType: 'prop',
        defaultTier: 'core',
      },
    ],
    customFields: [
      {
        key: 'san_value',
        label: '理智值',
        appliesTo: ['character'],
        control: 'number',
        promptTier: 'core',
      },
      {
        key: 'tactical_stance',
        label: '本场姿态',
        appliesTo: ['character'],
        control: 'text',
        promptTier: 'scene_brief',
      },
      {
        key: 'reactor_output',
        label: '炉心出力',
        appliesTo: ['mecha_frame'],
        control: 'text',
        promptTier: 'core',
      },
    ],
  };
  writeFileSync(
    path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'setting', 'card-schema.yaml'),
    yaml.stringify(cardSchemaDoc),
    'utf8',
  );

  // Chapters on disk
  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-1.md'),
    '第一章正文：风雪夜入北境。',
    'utf8',
  );

  // Valid Atlas workspace built via canonical Atlas commands + writeAtlasDocument
  const bootWs = buildBootstrapAtlasWorkspace('proj-wave7', 'author-1', '北境疆域图', {
    domainId: 'dom_north',
    frameId: 'frame_north',
    mapId: 'map_main',
    layerId: 'layer_base',
  });
  const seedObjectsRes = applyAtlasCommand(bootWs, {
    operationId: 'op-seed-objects',
    projectId: 'proj-wave7',
    baseRevision: bootWs.revision,
    actor: { id: 'author-1', kind: 'author' },
    intent: 'design_revision',
    preconditions: [
      { collection: 'objects', id: 'obj_bridge_01', version: null },
      { collection: 'objects', id: 'obj_citadel_02', version: null },
      { collection: 'connections', id: 'conn_bridge_citadel', version: null },
    ],
    deltas: [
      {
        op: 'put',
        collection: 'objects',
        id: 'obj_bridge_01',
        value: {
          objectId: 'obj_bridge_01',
          version: 0,
          domainId: 'dom_north',
          frameId: 'frame_north',
          kind: 'landmark',
          title: '断魂索桥',
          locationId: 'loc-bridge',
          geometry: { type: 'point', point: { x: 10, y: 20 } },
          sourceRefs: [],
          adoption: 'adopted',
          authored: true,
          properties: { storyState: 'intact' },
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'obj_citadel_02',
        value: {
          objectId: 'obj_citadel_02',
          version: 0,
          domainId: 'dom_north',
          frameId: 'frame_north',
          kind: 'settlement',
          title: '凛冬要塞',
          locationId: 'loc-citadel',
          geometry: { type: 'point', point: { x: 100, y: 200 } },
          sourceRefs: [],
          adoption: 'adopted',
          authored: true,
          properties: { storyState: 'intact' },
        },
      },
      {
        op: 'put',
        collection: 'connections',
        id: 'conn_bridge_citadel',
        value: {
          connectionId: 'conn_bridge_citadel',
          version: 0,
          from: { objectId: 'obj_bridge_01' },
          destination: { kind: 'object', objectId: 'obj_citadel_02' },
          direction: 'forward',
          passageKind: 'road',
          condition: { kind: 'predicate', key: 'gate_open', expected: true },
          sourceRefs: [],
          adoption: 'adopted',
          authored: true,
        },
      },
    ],
  });
  const seedPlanRes = applyAtlasCommand(seedObjectsRes.workspace, {
    operationId: 'op-seed-plan-tower',
    projectId: 'proj-wave7',
    baseRevision: seedObjectsRes.workspace.revision,
    actor: { id: 'author-1', kind: 'author' },
    intent: 'plan',
    preconditions: [{ collection: 'objects', id: 'obj_planned_tower', version: null }],
    deltas: [
      {
        op: 'put',
        collection: 'objects',
        id: 'obj_planned_tower',
        value: {
          objectId: 'obj_planned_tower',
          version: 0,
          domainId: 'dom_north',
          frameId: 'frame_north',
          kind: 'building',
          title: '未建成的观星黑塔',
          sourceRefs: [],
          adoption: 'plan',
        },
      },
    ],
  });
  const atlasDoc: AtlasWorkspace = seedPlanRes.workspace;
  writeFileSync(
    path.join(projectPath, 'maps', 'atlas.json'),
    serializeAtlasDocument(atlasDoc),
    'utf8',
  );

  // SQLite `.closure/closure.db` with custom_world_tables, world_state_amendments, lint_ledger, drafts, deep_inquiry
  const BetterSqlite3 = req('better-sqlite3') as typeof import('better-sqlite3');
  const db = new BetterSqlite3(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'closure.db'));
  db.exec(`
    CREATE TABLE chapter_summaries (chapter_id TEXT, chapter_ordinal INTEGER, one_line_summary TEXT);
    INSERT INTO chapter_summaries VALUES ('ch-1', 1, '林夜冒雪踏过断魂索桥抵达凛冬要塞');
    INSERT INTO chapter_summaries VALUES ('ch-5', 5, '[adult_only] 第五章未来高尺度剧情机密');

    CREATE TABLE world_state_amendments (subject_id TEXT, attribute TEXT, new_value TEXT, effective_from_ordinal INTEGER);
    INSERT INTO world_state_amendments VALUES ('char-lin', 'left_arm', '寒毒侵蚀已封脉（作者勘误）', 1);

    CREATE TABLE custom_world_tables (table_id TEXT, name TEXT, category TEXT);
    INSERT INTO custom_world_tables VALUES ('tbl_hud', '主角战力面板', 'litrpg');

    CREATE TABLE custom_world_table_rows (table_id TEXT, row_key TEXT, values_json TEXT);
    INSERT INTO custom_world_table_rows VALUES ('tbl_hud', 'char-lin', '{"level":3,"frost_resist":"42%"}');

    CREATE TABLE lint_ledger (rule_id TEXT, chapter_id TEXT);
    INSERT INTO lint_ledger VALUES ('cliche-smirk', 'ch-1');
    INSERT INTO lint_ledger VALUES ('cliche-smirk', 'ch-1');
    INSERT INTO lint_ledger VALUES ('abstract-emotion-tell', 'ch-1');

    CREATE TABLE workbench_drafts (draft_id TEXT, title TEXT, status TEXT);
    INSERT INTO workbench_drafts VALUES ('d-1', '第二卷势力洗牌草稿', 'active');

    CREATE TABLE deep_inquiry_runs (run_id TEXT, question TEXT, status TEXT);
    INSERT INTO deep_inquiry_runs VALUES ('di-1', '中世纪高寒要塞补给线极限推演', 'completed');
  `);
  db.close();

  // project.yaml with stage-evolving character card, story_units, promises, cognition, relationship_graph
  const projectDoc = {
    meta: { name: '霜铁王座', logline: '被放逐的铸剑师在极北要塞重启古机甲炉心' },
    creative_brief: {
      genres: ['奇幻', '机甲'],
      core_selling_point: '冷兵器苦寒求生与古机甲炉心觉醒反差',
      reader_desire_substitute: '绝境技术流反杀',
      primary_plot_modes: ['守城反击', '解密勘探'],
      narrative_perspective: '第三人称限知（林夜）',
      commitments: ['主角绝不降智圣母'],
      taboos: ['禁止机械降神'],
      content_rating: 'general',
    },
    world_setting: {
      premise: '永冬纪元第三百年，唯有地脉黑铁能承载炉心热能',
      world_constitution: ['炉心超载必付神经灼伤代价'],
      world_guardrails: {
        rationalAntagonistAndAntiSycophancy: { enabled: true },
      },
      calendar: { era: '永冬历302年' },
      terms: [{ term: '灰烬炉心', definition: '旧纪元遗留热核装置' }],
    },
    // Dead YAML world_state intentionally planted to prove dispatch-planners ignores it!
    world_state: { obsolete_yaml_ghost: 'DEAD_YAML_WORLD_STATE_SHOULD_NEVER_BE_READ' },
    asset_cards: [
      {
        id: 'char-lin',
        type: 'character',
        name: '林夜',
        importance: 'S',
        locked: true,
        summary: '北境流放学徒，沉默坚韧',
        details: { san_value: 88, tactical_stance: '隐忍试探' },
        evolutionStages: [
          {
            stageId: 'st-awakened',
            label: '炉心觉醒态',
            status: 'planned',
            effectiveFromChapterId: 'ep-3',
            phaseOrEpisodeAnchor: { fromEpisodeId: 'ep-3' },
            fieldOverrides: {
              summary: '执掌灰烬炉心的凛冬守夜统领',
            },
            customDetailOverrides: {
              san_value: 62,
              tactical_stance: '雷霆镇压',
            },
          },
        ],
      },
      {
        id: 'loc-bridge',
        type: 'location',
        name: '断魂索桥',
        summary: '横跨万丈冰渊的唯一铁索桥',
      },
      {
        id: 'loc-citadel',
        type: 'location',
        name: '凛冬要塞',
        summary: '北境第一重镇',
      },
      {
        id: 'char-scout',
        type: 'character',
        name: '老猎人巴克',
        importance: 'C',
        promotion_candidate: true,
        summary: '熟悉冰渊暗道的向导',
      },
    ],
    relationship_graph: {
      nodes: [{ id: 'char-lin' }, { id: 'char-scout' }],
      edges: [{ source: 'char-lin', target: 'char-scout', relation: '生死向导契约' }],
    },
    outline_v2: {
      central_conflict: '永冬南侵与要塞内部贵族瞒报军情之争',
      main_goal: '重燃三座远古烽火炉心',
      phases: [{ id: 'vol-1', title: '第一卷：风雪孤城', goal: '守住凛冬要塞首轮兽潮' }],
      story_units: [
        {
          id: 'unit-1',
          title: '索桥暗杀与入城立威',
          episode_ids: ['ep-1', 'ep-2', 'ep-3'],
          payoff_anchor: '当众揭穿军需官假账（四重兑现）',
        },
      ],
    },
    episode_outlines: [
      {
        id: 'ep-1',
        index: 0,
        phase_ref: 'vol-1',
        title: '风雪断魂桥',
        status: 'completed',
        core_event: '林夜过桥遭伏击',
      },
      {
        id: 'ep-2',
        index: 1,
        phase_ref: 'vol-1',
        title: '要塞验伤',
        status: 'planned',
        core_event: '入城核验军械库',
        writing_rules_override: { maxDialogueRatio: 0.45 },
      },
      {
        id: 'ep-3',
        index: 2,
        phase_ref: 'vol-1',
        title: '炉心初鸣',
        status: 'planned',
        core_event: '重启地下三层灰烬炉心',
      },
    ],
    novel: {
      chapters: [
        {
          id: 'ch-1',
          order: 1,
          episode_ref: 'ep-1',
          title: '第一章 风雪断魂桥',
          status: 'completed',
          sections: [{ id: 's1', content_file: 'chapters/ch-1.md' }],
        },
      ],
    },
    scene_graph: {
      lines: [{ id: 'line-main', name: '北境守御主线' }],
      nodes: [
        {
          id: 'sc-1',
          episodeRef: 'ep-2',
          title: '索桥至要塞押送',
          storyTime: '永冬302年冬月初二戌时',
          locationRef: 'loc-bridge',
          assetRefs: ['char-lin', 'loc-bridge', 'loc-citadel'],
        },
      ],
      edges: [],
    },
    cognition_state: {
      secrets: [
        {
          id: 'sec-traitor',
          title: '副城主私通冰渊异族',
          visibility: 'author_only',
          known_by: ['char-villain'],
        },
        {
          id: 'sec-wound',
          title: '林夜左臂寒毒',
          visibility: 'character',
          known_by: ['char-lin'],
        },
      ],
    },
    promise_registry: {
      promises: [
        {
          id: 'prm-overdue',
          summary: '断桥遗落的黑铁徽章来源',
          status: 'active',
          expected_payoff_episode: 'ep-1',
        },
        {
          id: 'prm-ep2',
          summary: '军械库暗门钥匙兑现',
          status: 'active',
          expected_payoff_episode: 'ep-2',
        },
      ],
    },
    growth_curve: [
      {
        character_id: 'char-lin',
        start_state: '只求自保的流放学徒',
        end_state: '扛起北境苍生防线的总铸师',
        turning_points: [],
      },
    ],
    emotion_curve: {
      points: [
        { episode_id: 'ep-1', emotion: '压抑紧绷', intensity: 7 },
        { episode_id: 'ep-2', emotion: '暗流博弈', intensity: 8 },
      ],
    },
    story_decisions: [
      { id: 'dec-1', status: 'decided', summary: '第一卷不提前引入王都皇室视角' },
      { id: 'dec-open-1', status: 'open', summary: '老猎人巴克是否在卷末牺牲待定', risk: 'medium' },
    ],
    info_release_map: {
      entries: [{ id: 'ir-1', episode_id: 'ep-2', fact: '军械库半数黑铁被调包', mode: 'hint' }],
    },
  };

  writeFileSync(path.join(projectPath, 'project.yaml'), yaml.stringify(projectDoc), 'utf8');
  return { projectDoc, atlasDoc };
}

function makeChainRunSnapshot(
  projectPath: string,
  artifacts: Record<string, unknown>,
): RunSnapshot {
  return {
    runId: 'run-wave7',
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

describe('Wave 7 Batch 3A — M1 Three-Tier Shared Context, M2 Read-Only Tool Loops, M3 World Atlas Closure', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'wave7-ctx-tools-atlas-'));
    registry.__clearForTest();
    registerBuiltinTools();
    setLiveStoryRadarHostProvider(undefined);
  });

  afterEach(() => {
    setLiveStoryRadarHostProvider(undefined);
    registry.__clearForTest();
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.restoreAllMocks();
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 1. M1 Three-Tier Shared Context Injection & Cross-Session A -> B -> A Watermark
  // ══════════════════════════════════════════════════════════════════════════

  it('M1: compiles L0 StaticBookBone, L1 LiveStoryRadar & L2 TacticalSlice across all 17 domains with stage-evolved cards & NativeReadContext isolation', async () => {
    makeRichProjectFixture(projectPath);

    // Chapter 2 author-scope compile (before chapter 3 card stage evolution)
    const ch2Ctx = await compileSharedStoryContext({
      projectPath,
      targetEpisodeId: 'ep-2',
      targetOrdinal: 2,
      includeL2: true,
    });

    expect(ch2Ctx.domainsCovered).toHaveLength(17);
    expect(ch2Ctx.domainsCovered).toEqual(SHARED_STORY_DOMAINS_17);
    expect(ch2Ctx.watermark.chaptersWrittenCount).toBe(1);
    expect(ch2Ctx.watermark.latestChapterId).toBe('ch-1');
    expect(ch2Ctx.watermark.branch).toBe('arc-north');

    // L0 StaticBookBone checks (all static structural anchors + custom card-schema)
    expect(ch2Ctx.formattedL0).toContain('《霜铁王座》');
    expect(ch2Ctx.formattedL0).toContain('冷兵器苦寒求生与古机甲炉心觉醒反差');
    expect(ch2Ctx.formattedL0).toContain('索桥暗杀与入城立威'); // story_units
    expect(ch2Ctx.formattedL0).toContain('机甲机体[mecha_frame]'); // card-schema.yaml custom category
    expect(ch2Ctx.formattedL0).toContain('北境疆域图'); // Atlas skeleton via object/map counts
    expect(ch2Ctx.formattedL0).toContain('灰烬炉心'); // standard terms
    expect(ch2Ctx.formattedL0).toContain('dec-1'); // decided decisions
    expect(ch2Ctx.formattedL0).toContain('materials/northern-weapons.md'); // thin directory index

    // L1 LiveStoryRadar checks (SQLite amendments, custom world tables, lint ledger, drafts, deep inquiry, promises, git)
    expect(ch2Ctx.formattedL1).toContain('寒毒侵蚀已封脉（作者勘误）');
    expect(ch2Ctx.formattedL1).toContain('主角战力面板 (tbl_hud');
    expect(ch2Ctx.formattedL1).toContain('cliche-smirk');
    expect(ch2Ctx.formattedL1).toContain('第二卷势力洗牌草稿');
    expect(ch2Ctx.formattedL1).toContain('中世纪高寒要塞补给线极限推演');
    expect(ch2Ctx.formattedL1).toContain('断桥遗落的黑铁徽章来源');
    expect(ch2Ctx.formattedL1).toContain('老猎人巴克(C)');
    expect(ch2Ctx.formattedL1).toContain('dec-open-1');
    expect(ch2Ctx.formattedL1).toContain('arc-north @ abcdef1');
    // General rating strips adult_only summary from chapter 5!
    expect(ch2Ctx.formattedL1).not.toContain('第五章未来高尺度剧情机密');

    // L2 TacticalSlice stage evolution: at ordinal 2, Lin Ye is still apprentice (san_value=88); at ordinal 4, stage evolves (san_value=62)!
    expect(ch2Ctx.formattedL2).toContain('北境流放学徒');
    expect(ch2Ctx.formattedL2).toContain('理智值=88');
    expect(ch2Ctx.formattedL2).toContain('本场姿态=隐忍试探');
    expect(ch2Ctx.formattedL2).toContain('frost_resist');

    const ch4Ctx = await compileSharedStoryContext({
      projectPath,
      targetEpisodeId: 'ep-3',
      targetOrdinal: 4,
      activeCardIds: ['char-lin'],
      includeL2: true,
    });
    expect(ch4Ctx.formattedL2).toContain('执掌灰烬炉心的凛冬守夜统领');
    expect(ch4Ctx.formattedL2).toContain('理智值=62');
    expect(ch4Ctx.formattedL2).toContain('本场姿态=雷霆镇压');

    // NativeReadContext character POV + H=1 isolation: hides author_only secret (`sec-traitor`) and future chapters (`ch-5`)!
    const restrictedCtx = await compileSharedStoryContext({
      projectPath,
      targetEpisodeId: 'ep-1',
      targetOrdinal: 1,
      includeL2: true,
      scope: {
        pov: 'character:char-lin',
        maxChapterOrdinal: 1,
        allowAdult: false,
      },
    });
    expect(restrictedCtx.formattedL1).toContain('林夜左臂寒毒');
    expect(restrictedCtx.formattedL1).not.toContain('副城主私通冰渊异族');
    expect(restrictedCtx.formattedL2).not.toContain('军械库半数黑铁被调包'); // info_release hidden from character POV
  });

  it('M1: cross-session A -> B -> A auto-refreshes radarWatermark for both Leader and subagents while keeping leaderPersona strictly Leader-only', async () => {
    const { projectDoc } = makeRichProjectFixture(projectPath);

    let lastSubagentSystemPrompt = '';
    const generate = vi.fn<GenerateFn>(async (_msgs, sys) => {
      lastSubagentSystemPrompt = sys;
      return { content: '子代理核查完毕', finishReason: 'stop' };
    });
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });

    const sessionA = runtime.createSession({ agentName: 'leader', projectPath });
    const sessionB = runtime.createSession({ agentName: 'leader', projectPath });

    const wmBefore = await getLiveStoryWatermark(projectPath);
    expect(wmBefore.chaptersWrittenCount).toBe(1);
    expect(wmBefore.latestChapterId).toBe('ch-1');

    // Session A spawns a subagent before Session B writes chapter 2
    await runtime.runSubagent(sessionA.id, 'continuity-checker', '检查当前最新进度');
    expect(lastSubagentSystemPrompt).toContain(`watermark="${wmBefore.digest}"`);
    expect(lastSubagentSystemPrompt).toContain('chapters=1 | latest=ch-1');
    // Strict Persona Boundary: subagent MUST NEVER contain leaderPersonaSegment!
    expect(lastSubagentSystemPrompt).not.toContain('主 Agent 对话人设与共创立场');
    expect(lastSubagentSystemPrompt).not.toContain('罗德岛总工程师');
    expect(lastSubagentSystemPrompt).not.toContain('零说教全肯定共犯式创作立场');

    // Session B writes ch-2.md, updates project.yaml novel.chapters, and switches git branch commit
    void sessionB;
    writeFileSync(
      path.join(projectPath, 'chapters', 'ch-2.md'),
      '第二章正文：军械库验伤。',
      'utf8',
    );
    const updatedDoc = {
      ...projectDoc,
      novel: {
        chapters: [
          ...projectDoc.novel.chapters,
          {
            id: 'ch-2',
            order: 2,
            episode_ref: 'ep-2',
            title: '第二章 要塞验伤',
            status: 'completed',
            sections: [{ id: 's2', content_file: 'chapters/ch-2.md' }],
          },
        ],
      },
    };
    writeFileSync(path.join(projectPath, 'project.yaml'), yaml.stringify(updatedDoc), 'utf8');
    writeFileSync(
      path.join(projectPath, '.git', 'refs', 'heads', 'arc-north'),
      '9999999888888877777776666666555555544444\n',
      'utf8',
    );

    const wmAfter = await getLiveStoryWatermark(projectPath);
    expect(wmAfter.chaptersWrittenCount).toBe(2);
    expect(wmAfter.latestChapterId).toBe('ch-2');
    expect(wmAfter.digest).not.toBe(wmBefore.digest);

    // Switch back to Session A (A -> B -> A): spawning subagent from Session A immediately reflects Session B's ch-2 & new watermark!
    await runtime.runSubagent(sessionA.id, 'continuity-checker', '再次核对最新章节');
    expect(lastSubagentSystemPrompt).toContain(`watermark="${wmAfter.digest}"`);
    expect(lastSubagentSystemPrompt).toContain('chapters=2 | latest=ch-2');
    expect(lastSubagentSystemPrompt).not.toContain('主 Agent 对话人设与共创立场');
    expect(lastSubagentSystemPrompt).not.toContain('罗德岛总工程师');

    // Verify Leader buildMainRunConfig DOES get leaderPersona, whereas child session NEVER does
    const mainConfig = await buildMainRunConfig(sessionA);
    expect(mainConfig.systemPrompt).toContain('主 Agent 对话人设与共创立场');
    expect(renderLeaderPersonaSegment()).toContain('可露希尔');
    expect(isLeaderPersonaAllowedForSession({ sessionRole: 'primary', agentName: 'leader' })).toBe(
      true,
    );
    expect(isLeaderPersonaAllowedForSession({ sessionRole: 'child', agentName: 'leader' })).toBe(
      false,
    );
    expect(
      isLeaderPersonaAllowedForSession({
        sessionRole: 'primary',
        agentName: 'story-planner-agent',
      }),
    ).toBe(false);
    expect(
      isLeaderPersonaAllowedForSession({ sessionRole: 'primary', agentName: 'multi-review-node' }),
    ).toBe(false);
  });

  it('M1: dispatch-planners eliminates dead YAML world_state and feeds live SQLite amendments + custom world tables', async () => {
    const { projectDoc } = makeRichProjectFixture(projectPath);

    // Direct sync call ignores dead YAML `projectDoc.world_state`
    const syncStoryVars = buildStoryPlannerVars('规划第二卷', projectDoc);
    expect(syncStoryVars.world_state_snapshot).toBe('');
    expect(syncStoryVars.world_state_snapshot).not.toContain(
      'DEAD_YAML_WORLD_STATE_SHOULD_NEVER_BE_READ',
    );

    const syncEpVars = buildEpisodePlannerVars('细化第2集', projectDoc);
    expect(syncEpVars.world_state_snapshot).toBe('');

    // Full tool dispatch hydrates live SQLite world_state_amendments + custom_world_tables + card-schema!
    const runAgentWithExplicitSystem = vi.fn(async () => ({ content: '# 规划草案\n卷二结构……' }));
    const toolCtx = {
      sessionId: 'leader-plan',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: {
        runAgentWithExplicitSystem,
        executeSkillByName: vi.fn(),
        runSubagent: vi.fn(),
        runChapterChain: vi.fn(),
      },
    };

    const storyRes = await dispatchStoryPlannerTool.execute(
      { intent: '规划第二卷走向' },
      toolCtx as never,
    );
    expect(storyRes.metadata).toMatchObject({ ok: true });
    const dispatchedStoryVars = runAgentWithExplicitSystem.mock.calls[0]![2] as Record<
      string,
      string
    >;
    expect(dispatchedStoryVars.world_state_snapshot).toContain('寒毒侵蚀已封脉（作者勘误）');
    expect(dispatchedStoryVars.world_state_snapshot).toContain('主角战力面板');
    expect(dispatchedStoryVars.world_state_snapshot).toContain('机甲机体[mecha_frame]');
    expect(dispatchedStoryVars.world_state_snapshot).not.toContain(
      'DEAD_YAML_WORLD_STATE_SHOULD_NEVER_BE_READ',
    );

    const epRes = await dispatchEpisodePlannerTool.execute(
      { intent: '细化ep-2与ep-3' },
      toolCtx as never,
    );
    expect(epRes.metadata).toMatchObject({ ok: true });
    const dispatchedEpVars = runAgentWithExplicitSystem.mock.calls[1]![2] as Record<string, string>;
    expect(dispatchedEpVars.world_state_snapshot).toContain('寒毒侵蚀已封脉（作者勘误）');
    expect(dispatchedEpVars.world_state_snapshot).toContain('主角战力面板');
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 2. M2 Broadened Read-Only Tool Access Under NativeReadContext & Strict Isolation
  // ══════════════════════════════════════════════════════════════════════════

  it('M2: wires UNIFIED_RETRIEVAL_TOOL_IDS + query_world_tables into council, 4 in-chain nodes (including PiDurable loop), and 7 specialist agents while enforcing strict oneShot/zeroTool isolation', async () => {
    makeRichProjectFixture(projectPath);

    // Register mock `query_world_tables` (Step 2B registers real remote proxy in builtin.ts)
    const queryWorldTablesSpy = vi.fn(async () => ({
      title: 'query_world_tables',
      output: '面板行：char-lin level=3\n\n[author_only] 隐藏GM备注\n\n[adult_only] R18隐藏词条',
      metadata: { ok: true },
    }));
    registry.register({
      id: 'query_world_tables',
      description: 'Read custom world tables',
      parameters: z.object({}).passthrough(),
      execute: queryWorldTablesSpy,
    });

    // 2a. `agentDefinitions.ts` searches `.closure/agents` & classifies M2 roles accurately
    mkdirSync(path.join(projectPath, '.closure', 'agents'), { recursive: true });
    writeFileSync(
      path.join(projectPath, '.closure', 'agents', 'custom-lore-checker.md'),
      '---\ndescription: Lore checker\ntools: [recall_story, inspect_world]\n---\nCheck lore carefully.',
      'utf8',
    );
    const loadedDef = await loadAgentDefinition({ projectPath, role: 'custom-lore-checker' });
    expect(loadedDef?.allowedTools).toEqual(['recall_story', 'inspect_world']);

    for (const r of M2_SPECIALIST_LOOP_ROLES) {
      expect(classifyM2RoleAccess(r)).toBe('readonly-loop');
    }
    for (const r of M2_STRICT_ONESHOT_ROLES) {
      expect(classifyM2RoleAccess(r)).toBe('strict-oneshot');
    }
    for (const r of M2_ZERO_TOOL_ISOLATED_ROLES) {
      expect(classifyM2RoleAccess(r)).toBe('zero-tool-isolated');
    }

    // 2b. `inspect_world(mode='bundle')` delegates to `query_world_tables` and filters by NativeReadContext!
    const bundleRes = await inspectWorldTool.execute(
      { mode: 'bundle', subjectIds: ['char-lin'] },
      {
        sessionId: 's-m2',
        projectPath,
        abort: new AbortController().signal,
        readContext: {
          projectId: 'proj-wave7',
          sessionId: 's-m2',
          contextSha256: 'a'.repeat(64),
          h: { kind: 'chapter-ordinal', chapterOrdinal: 1 } as never,
          t: { kind: 'unbounded' } as never,
          pov: { kind: 'character', characterId: 'char-lin' } as never,
          presentationOrder: 'chapter-ordinal' as never,
          allowAdult: false,
        } as never,
      },
    );
    expect(queryWorldTablesSpy).toHaveBeenCalledTimes(1);
    expect(bundleRes.output).toContain('面板行：char-lin level=3');
    expect(bundleRes.output).not.toContain('隐藏GM备注');
    expect(bundleRes.output).not.toContain('R18隐藏词条');

    // 2c. Council allowed tools include UNIFIED_RETRIEVAL_TOOL_IDS + dynamically registered `query_world_tables`
    const councilTools = resolveCouncilMemberAllowedTools();
    for (const id of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(councilTools).toContain(id);
    }
    expect(councilTools).toContain('query_world_tables');

    // 2d. All 4 In-Chain Nodes align to Wave 6/6B unified readonly facades
    for (const list of [
      REVISION_OPTIMIZER_ALLOWED_TOOLS,
      BRIEF_REVIEWER_ALLOWED_TOOLS,
      COMPLETENESS_VERIFY_ALLOWED_TOOLS,
    ]) {
      expect(list).toEqual([...UNIFIED_RETRIEVAL_TOOL_IDS]);
    }
    expect(MULTI_REVIEW_ALLOWED_TOOLS).toEqual([...ALL_CORE_READONLY_TOOL_IDS]);
    for (const id of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(WORLD_AMENDER_ALLOWED_TOOLS).toContain(id);
    }
    expect(WORLD_AMENDER_ALLOWED_TOOLS).toContain('query_world_tables');

    // Verify BriefReviewerNode multi-round tool call via unified facade
    let briefCalls = 0;
    const briefNode = createBriefReviewerNode({
      generate: async (_msgs, _sys, tools) => {
        briefCalls += 1;
        expect(tools.some((t) => t.id === 'inspect_world')).toBe(true);
        expect(tools.some((t) => t.id === 'query_world_tables')).toBe(false);
        if (briefCalls === 1) {
          return {
            content: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'tc-br-1', name: 'inspect_world', arguments: '{"mode":"bundle"}' }],
          };
        }
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: '已查证战力表，任务卡合理',
            findings: [],
          }),
          finishReason: 'stop',
        };
      },
    });
    const briefRes = await briefNode.run({
      run: makeChainRunSnapshot(projectPath, { chapter_brief: { goal: '核验战力面板' } }),
      requirement: '',
    });
    expect(briefCalls).toBe(2);
    expect((briefRes.artifact as { verdict: string }).verdict).toBe('pass');

    // Verify CompletenessVerifyNode multi-round tool call via unified facade
    let compCalls = 0;
    const compNode = createCompletenessVerifyNode({
      generate: async (_msgs, _sys, tools) => {
        compCalls += 1;
        expect(tools.some((t) => t.id === 'recall_story')).toBe(true);
        if (compCalls === 1) {
          return {
            content: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'tc-cv-1', name: 'inspect_world', arguments: '{"mode":"bundle"}' }],
          };
        }
        return {
          content: JSON.stringify({ findings: [], summary: '跨章完整性通过' }),
          finishReason: 'stop',
        };
      },
    });
    const compRes = await compNode.run({
      run: makeChainRunSnapshot(projectPath, {
        'draft.initial': { text: '林夜核对完军械库账册。' },
      }),
      requirement: '',
    });
    expect(compCalls).toBe(2);
    expect((compRes.artifact as { summary: string }).summary).toContain('跨章完整性通过');

    // Verify MultiReviewNode multi-round tool call via unified facade
    let reviewCalls = 0;
    const multiReviewNode = createMultiReviewNode({
      generate: async (_msgs, _sys, tools) => {
        reviewCalls += 1;
        expect(tools.some((t) => t.id === 'inspect_world')).toBe(true);
        if (reviewCalls === 1) {
          return {
            content: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'tc-mr-1', name: 'inspect_world', arguments: '{"mode":"bundle"}' }],
          };
        }
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: '多维审稿查表通过',
            dimensions: [],
            reasons: [],
          }),
          finishReason: 'stop',
        };
      },
    });
    const mrRes = await multiReviewNode.run({
      run: makeChainRunSnapshot(projectPath, {
        'draft.initial': {
          title: '第二章',
          text: '林夜翻开北境军械库黑铁账册。',
          wordCount: 14,
          chapterId: 'ch-2',
        },
      }),
      requirement: 'ep-2',
    });
    expect(reviewCalls).toBe(2);
    expect((mrRes.artifact as { verdict: string }).verdict).toBe('pass');

    // Verify RevisionOptimizerNode works inside PiDurable NativeChapterOperation via `runWithInChainReadonlyLoopRunner`!
    const nativeLoopRolesSeen: string[] = [];
    const nativeLoopToolCounts: number[] = [];
    const optNode = createRevisionOptimizerNode({
      generate: vi.fn<GenerateFn>(async () => {
        throw new Error('Should route through native child loop runner when active!');
      }),
    });
    const optRes = await runWithNativeChapterOperation(
      {
        operation: { projectPath, sessionId: 's-prod', originalRequestId: 'req-1' },
        projectPath,
        readToolContext: () => undefined,
      } as never,
      () =>
        runWithInChainReadonlyLoopRunner(
          async (loopReq) => {
            nativeLoopRolesSeen.push(loopReq.childRole);
            nativeLoopToolCounts.push(loopReq.tools.length);
            return {
              content: JSON.stringify({
                change: { summary: '根据战力表修补等级描述' },
                lockedItems: [],
                rationale: { source: 'audit-finding', note: '生产环境原生多轮查证成功' },
                provenance: { rawUserInstruction: '审稿返修', compilerNote: 'LLM编译' },
              }),
            };
          },
          () =>
            optNode.run({
              run: makeChainRunSnapshot(projectPath, {
                'draft.initial': { text: '第一段正常。\n\n第二段战力等级写错了。' },
                'review.latest': {
                  verdict: 'revise',
                  summary: '等级不符',
                  dimensions: [
                    {
                      name: 'consistency',
                      findings: [
                        {
                          severity: 'block',
                          quote: '第二段战力等级写错了。',
                          location: '段2',
                          explanation: '应为3级',
                        },
                      ],
                    },
                  ],
                  reasons: ['等级错误'],
                },
              }),
              requirement: '',
            }),
        ),
    );
    expect(nativeLoopRolesSeen).toEqual(['review-judge']);
    expect(nativeLoopToolCounts[0]).toBeGreaterThanOrEqual(UNIFIED_RETRIEVAL_TOOL_IDS.length);
    expect(optRes.stateKey).toBe('revision_intent');

    // 2e. Verify 7 specialist agents + strict oneShot/zeroTool isolation in WorkflowRuntime
    const toolsByRole = new Map<string, string[]>();
    const sysByRole = new Map<string, string>();
    const runtimeGen = vi.fn<GenerateFn>(async (_msgs, sys, tools: ToolDefinition[]) => {
      const matchRole = sys.match(/You are the \*\*([^*]+)\*\* agent\./)?.[1] ?? 'unknown';
      toolsByRole.set(
        matchRole,
        tools.map((t) => t.id),
      );
      sysByRole.set(matchRole, sys);
      return {
        content: '{"decision":"reject","reason":"test","amendmentPatches":[]}',
        finishReason: 'stop',
      };
    });
    const runtime = createWorkflowRuntime({
      generate: runtimeGen,
      nativeDialogue: scriptedNativePorts(runtimeGen),
    });
    const parent = runtime.createSession({ agentName: 'leader', projectPath });

    // `captureChapterRoleToolCandidates` covers specialist roles
    const capturedCandidates = runtime.captureChapterRoleToolCandidates('execution');
    for (const roleKey of [
      'director',
      'review-judge',
      'route-judge',
      'dispatch',
      'multi-review-agent',
      'brief-reviewer-agent',
      'revision-optimizer-agent',
      'completeness-verify-agent',
      'ripple-diagnosis-agent',
      'world-amender-agent',
    ]) {
      const specIds = (capturedCandidates[roleKey] ?? []).map((s) => s.id);
      for (const uid of UNIFIED_RETRIEVAL_TOOL_IDS) {
        expect(specIds, `${roleKey} should include ${uid}`).toContain(uid);
      }
    }

    // `amendWorldState` + `adjudicator-agent` + `ripple-diagnosis-agent` receive M2 read tools even when caller passes narrow/empty tools!
    const amendDispatchSpy = vi.fn(runtime.runAgentWithExplicitSystem.bind(runtime));
    await amendWorldState(
      {
        sessionId: parent.id,
        projectPath,
        skillExecutor: { runAgentWithExplicitSystem: amendDispatchSpy },
      },
      { subjectId: 'char-lin', problemDescription: '核查左臂状态', currentState: {} },
      '正文片段',
      { id: 'ep-1:1', storyTime: 1, title: '第一章' },
    );
    expect(amendDispatchSpy.mock.calls[0]![3]?.allowedTools).toContain('recall_story');
    expect(amendDispatchSpy.mock.calls[0]![3]?.allowedTools).toContain('query_world_tables');

    let lastSeenTools: string[] = [];
    let lastSeenSys = '';
    const captureGen = vi.fn<GenerateFn>(async (_msgs, sys, tools) => {
      lastSeenTools = tools.map((t) => t.id);
      lastSeenSys = sys;
      return { content: '{}', finishReason: 'stop' };
    });
    const captureRuntime = createWorkflowRuntime({
      generate: captureGen,
      nativeDialogue: scriptedNativePorts(captureGen),
    });
    const capParent = captureRuntime.createSession({ agentName: 'leader', projectPath });

    // Specialist `director-agent` invoked with legacy `allowedTools: []` still receives M2 read tools!
    await captureRuntime.runAgentWithExplicitSystem(
      capParent.id,
      'director-agent',
      {
        chapterBrief: '{}',
      },
      { allowedTools: [] },
    );
    for (const uid of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(lastSeenTools).toContain(uid);
    }

    // Strict One-Shot (`adjudicator-agent`, `story-sync-agent`, `route-agent`, `revision-guard-agent`, `world-extractor-physical`): FORCED to 0 tools!
    for (const strictRole of [
      'adjudicator-agent',
      'story-sync-agent',
      'route-agent',
      'revision-guard-agent',
      'world-extractor-physical',
    ]) {
      await captureRuntime.runAgentWithExplicitSystem(
        capParent.id,
        strictRole,
        {},
        { allowedTools: [...M2_CORE_READONLY_TOOL_IDS] },
      );
      expect(lastSeenTools, `${strictRole} must remain strictly zero-tool oneShot`).toEqual([]);
      expect(lastSeenSys).not.toContain('<live_story_radar');
    }

    // Strict Zero-Tool Isolated (`style-analyzer-agent`): FORCED to 0 tools AND 0 shared story context!
    await captureRuntime.runAgentWithExplicitSystem(
      capParent.id,
      'style-analyzer-agent',
      { sourceMaterial: '示例文本', userNote: '' },
      { allowedTools: ['recall_story', 'query_story'] },
    );
    expect(lastSeenTools).toEqual([]);
    expect(lastSeenSys).not.toContain('霜铁王座');
    expect(lastSeenSys).not.toContain('可露希尔');
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 3. M3 World Atlas Closure (`multi-review-node.ts` & `atlas-sync.ts`)
  // ══════════════════════════════════════════════════════════════════════════

  it('M3: multi-review-node resolves card IDs to SpatialObject.objectId, passes nativeTurnReference, and sends valid object-geometry proposals to atlas_check (plus graceful no-atlas fallback)', async () => {
    const { atlasDoc } = makeRichProjectFixture(projectPath);

    const routeCalls: Array<{ params: unknown; ctx: Record<string, unknown> }> = [];
    const checkCalls: Array<{ params: unknown; ctx: Record<string, unknown> }> = [];
    const adapter = new FiniteAtlasQueryAdapter();

    registry.register({
      id: 'atlas_route',
      description: 'Mock route',
      parameters: z.object({}).passthrough(),
      execute: async (params, ctx) => {
        routeCalls.push({ params, ctx: ctx as unknown as Record<string, unknown> });
        return { title: 'atlas_route', output: '步行约45分钟（需开启城门机关）' };
      },
    });
    registry.register({
      id: 'atlas_check',
      description: 'Mock check',
      parameters: z.object({}).passthrough(),
      execute: async (params, ctx) => {
        checkCalls.push({ params, ctx: ctx as unknown as Record<string, unknown> });
        const inputPayload = (params as { input: unknown }).input;
        const rejection = adapter.validateRequest(
          'check',
          { projectId: 'proj-wave7' },
          inputPayload as never,
        );
        expect(rejection).toBeUndefined();
        return { title: 'atlas_check', output: '几何与版本一致性校验通过（revision=3）' };
      },
    });

    const fakeTurnRef = Object.freeze({
      sessionId: 'sess-chain-m3',
      originalRequestId: 'req-chain-m3',
    });
    const fakeReadContext = {
      projectId: 'proj-wave7',
      sessionId: 'sess-chain-m3',
      contextSha256: 'b'.repeat(64),
      h: { kind: 'chapter-ordinal', chapterOrdinal: 2 },
      t: { kind: 'unbounded' },
      pov: { kind: 'author' },
      presentationOrder: 'chapter-ordinal',
    };

    const symmetry = await runWithNativeChapterOperation(
      {
        operation: { projectPath, sessionId: 'sess-chain-m3', originalRequestId: 'req-chain-m3' },
        projectPath,
        readContext: fakeReadContext,
        readToolContext: () => ({
          sessionId: 'sess-chain-m3',
          projectPath,
          abort: new AbortController().signal,
          readContext: fakeReadContext,
          nativeTurnReference: fakeTurnRef,
        }),
      } as never,
      () =>
        buildPostWriteSymmetryContext({
          projectPath,
          artifacts: {
            read_context: fakeReadContext,
            asset_cards: [
              { id: 'loc-bridge', type: 'location', name: '断魂索桥' },
              { id: 'loc-citadel', type: 'location', name: '凛冬要塞' },
            ],
          },
          episodeId: 'ep-2',
          episodeScenes: [
            {
              id: 'sc-1',
              assetRefs: ['loc-bridge', 'loc-citadel'],
            } as never,
          ],
          draftText: '林夜走过断魂索桥，望向远处未建成的观星黑塔，随后踏入凛冬要塞。',
        }),
    );

    // 1. Resolved `obj_bridge_01` -> `obj_citadel_02` (NOT raw `loc-bridge` / `loc-citadel`!)
    expect(routeCalls).toHaveLength(1);
    expect(routeCalls[0]!.params).toEqual({
      input: {
        fromObjectId: 'obj_bridge_01',
        toObjectId: 'obj_citadel_02',
        metric: 'duration',
      },
    });
    // 2. Forwarded `nativeTurnReference` & `readContext`
    expect(routeCalls[0]!.ctx.nativeTurnReference).toEqual(fakeTurnRef);
    expect(checkCalls).toHaveLength(1);
    expect(checkCalls[0]!.ctx.nativeTurnReference).toEqual(fakeTurnRef);
    expect(
      (checkCalls[0]!.params as { input: { kind: string; baseRevision: number } }).input.kind,
    ).toBe('object-geometry');
    expect(
      (checkCalls[0]!.params as { input: { kind: string; baseRevision: number } }).input
        .baseRevision,
    ).toBe(atlasDoc.revision);
    // 3. Unadopted `plan` object (`未建成的观星黑塔`) & connection `condition` (`gate_open`) flagged!
    expect(symmetry.atlasContext).toContain('未建成的观星黑塔');
    expect(symmetry.atlasContext).toContain('gate_open');
    expect(symmetry.atlasContext).toContain('步行约45分钟');

    // 4. Graceful no-atlas fallback on a fresh project without `maps/atlas.json`
    const noAtlasDir = mkdtempSync(path.join(os.tmpdir(), 'wave7-no-atlas-'));
    try {
      const emptySymmetry = await buildPostWriteSymmetryContext({
        projectPath: noAtlasDir,
        artifacts: { read_context: fakeReadContext },
        episodeId: 'ep-1',
        episodeScenes: [{ id: 'sc-x', assetRefs: ['loc-bridge'] } as never],
        draftText: '无地图项目正文正常推进。',
      });
      expect(emptySymmetry.atlasContext).toBe('');
    } finally {
      rmBestEffort(noAtlasDir);
    }
  });

  it('M3: atlas-sync surfaces bootstrap_workspace hints and story_change mutations (destroy_or_seal, update_connection_condition, update_object_state) alongside additive design_revision', async () => {
    const { atlasDoc } = makeRichProjectFixture(projectPath);

    // 1. Extended schema validates both `design_revision` and `story_change`
    const editSchema = atlasSyncProposeTool.parameters.shape.edit;
    const storyChangeParse = editSchema.safeParse({
      intent: 'story_change',
      baseRevision: atlasDoc.revision,
      descriptors: [
        {
          kind: 'destroy_or_seal',
          targetCollection: 'objects',
          targetId: 'obj_bridge_01',
          expectedVersion: atlasDoc.objects.obj_bridge_01!.version,
          mode: 'destroy',
          reason: '断魂索桥在兽潮伏击中被彻底炸毁坍塌',
        },
      ],
    });
    expect(storyChangeParse.success).toBe(true);

    // 2. `buildPostAcceptAtlasSyncCandidates` emits `story_change` descriptors + validated `StoryPatch[]` alongside `design_revision`
    const candidates = buildPostAcceptAtlasSyncCandidates({
      workspace: atlasDoc,
      episodeId: 'ep-2',
      artifacts: {
        'world_events.physical': {
          patches: [
            {
              subjectId: 'loc-bridge',
              path: '/destroyed',
              value: true,
              summary: '断魂索桥在激战中彻底炸毁坍塌',
            },
            {
              subjectId: 'loc-bridge',
              path: '/passage',
              value: 'loc-citadel',
              summary: '通往凛冬要塞的吊桥闸门落下需令牌通行',
            },
            {
              subjectId: 'loc-citadel',
              path: '/state',
              value: '戒严备战态',
              summary: '凛冬要塞进入一级戒严备战态',
            },
            {
              subjectId: 'loc-citadel',
              path: '/region',
              value: '新增北侧瓮城哨塔描写',
              summary: '补充凛冬要塞北侧瓮城哨塔方位',
            },
          ],
        },
      },
    });

    expect(candidates).toHaveLength(4);
    const destroyCand = candidates.find((c) => c.path === '/destroyed');
    expect(destroyCand?.suggestedIntent).toBe('story_change');
    expect(destroyCand?.storyChangeDescriptor).toMatchObject({
      kind: 'destroy_or_seal',
      targetCollection: 'objects',
      targetId: 'obj_bridge_01',
      mode: 'destroy',
    });
    expect(destroyCand?.storyPatches?.[0]).toMatchObject({
      collection: 'objects',
      id: 'obj_bridge_01',
      version: atlasDoc.objects.obj_bridge_01!.version,
    });

    const connCand = candidates.find((c) => c.path === '/passage');
    expect(connCand?.suggestedIntent).toBe('story_change');
    expect(connCand?.storyChangeDescriptor?.kind).toBe('update_connection_condition');
    expect(connCand?.storyPatches?.[0]?.collection).toBe('connections');

    const stateCand = candidates.find((c) => c.path === '/state');
    expect(stateCand?.suggestedIntent).toBe('story_change');
    expect(stateCand?.storyChangeDescriptor).toMatchObject({
      kind: 'update_object_state',
      objectId: 'obj_citadel_02',
      state: '戒严备战态',
    });

    const additiveCand = candidates.find((c) => c.path === '/region');
    expect(additiveCand?.suggestedIntent).toBe('design_revision');

    // 3. `proposePostAcceptAtlasSync` surfaces `bootstrap_workspace` readiness hint when no `maps/atlas.json` exists yet!
    const freshNoAtlasDir = mkdtempSync(path.join(os.tmpdir(), 'wave7-bootstrap-hint-'));
    try {
      const outcome = await proposePostAcceptAtlasSync({
        projectPath: freshNoAtlasDir,
        episodeId: 'ep-1',
        artifacts: {
          route_decision: { decision: 'accept_as_truth' },
          asset_cards: [
            { id: 'loc-harbor', type: 'location', name: '雾港' },
            { id: 'loc-lighthouse', type: 'location', name: '白骨灯塔' },
          ],
        },
      });
      expect(outcome.status).toBe('skipped-no-atlas');
      expect(outcome.bootstrapHint).toEqual({
        bootstrapSuggested: true,
        action: 'bootstrap_workspace',
        baseRevision: 0,
        detectedLocationIds: ['loc-harbor', 'loc-lighthouse'],
      });
    } finally {
      rmBestEffort(freshNoAtlasDir);
    }
  });
});
