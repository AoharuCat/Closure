import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  LEGACY_SCATTERED_READ_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  applySceneGraphActions,
  episodeActionSchema,
  formatChapterDisplayLabel,
  isLegacyScatteredReadTool,
  normalizeChapterIdParam,
  outlineV2ActionSchema,
  promiseActionSchema,
  sceneGraphActionSchema,
  sceneGraphSchema,
  stripProtocolPlaceholderTags,
  type AssetCard,
  type EpisodeOutline,
  type SceneGraph,
} from '../src';
import { evaluatePreWriteReadinessValve } from '../src/agent-tools';

function getBranches(jsonSchema: Record<string, unknown>): Record<string, unknown>[] {
  const list = Array.isArray(jsonSchema.oneOf)
    ? jsonSchema.oneOf
    : Array.isArray(jsonSchema.anyOf)
      ? jsonSchema.anyOf
      : [];
  return list.filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object'));
}

function findOpBranch(
  jsonSchema: Record<string, unknown>,
  op: string,
  discriminator = 'op',
): Record<string, unknown> | undefined {
  return getBranches(jsonSchema).find((branch) => {
    const props = branch.properties as Record<string, Record<string, unknown>> | undefined;
    const opProp = props?.[discriminator];
    return opProp?.const === op || (Array.isArray(opProp?.enum) && opProp.enum.includes(op));
  });
}

describe('Wave 10A BUG-BLOCKER-01: sceneGraphActionSchema & patchShapeOf JSON Schema fidelity', () => {
  it('preserves all scene/line/patch fields in Draft-7 input JSON Schema without additionalProperties:false stripping', () => {
    const jsonSchema = z.toJSONSchema(sceneGraphActionSchema, {
      target: 'draft-7',
      io: 'input',
    }) as Record<string, unknown>;

    const addScene = findOpBranch(jsonSchema, 'add_scene');
    expect(addScene).toBeDefined();
    const addSceneObj = (addScene!.properties as Record<string, Record<string, unknown>>).scene!;
    const addSceneProps = addSceneObj.properties as Record<string, unknown>;
    expect(addSceneObj.required).toContain('id');
    expect(addSceneObj.additionalProperties).not.toBe(false);
    for (const key of [
      'id',
      'episodeId',
      'title',
      'summary',
      'storyTime',
      'assetRefs',
      'lineId',
      'lineTags',
      'presentationOrder',
      'role',
    ]) {
      expect(addSceneProps, `add_scene.scene must retain "${key}"`).toHaveProperty(key);
    }

    const updateScene = findOpBranch(jsonSchema, 'update_scene');
    expect(updateScene).toBeDefined();
    const updateSceneProps = updateScene!.properties as Record<string, Record<string, unknown>>;
    expect(updateSceneProps.scene).toBeDefined();
    expect(updateSceneProps.patch).toBeDefined();
    expect(updateSceneProps.patch!.additionalProperties).not.toBe(false);
    const patchProps = updateSceneProps.patch!.properties as Record<string, unknown>;
    for (const key of [
      'episodeId',
      'title',
      'summary',
      'storyTime',
      'assetRefs',
      'lineId',
      'lineTags',
    ]) {
      expect(patchProps, `update_scene.patch must retain "${key}"`).toHaveProperty(key);
    }

    const addLine = findOpBranch(jsonSchema, 'add_line');
    expect(addLine).toBeDefined();
    const addLineObj = (addLine!.properties as Record<string, Record<string, unknown>>).line!;
    const addLineProps = addLineObj.properties as Record<string, unknown>;
    expect(addLineObj.required).toEqual(expect.arrayContaining(['id', 'name']));
    expect(addLineProps).toHaveProperty('name');
    expect(addLineObj.additionalProperties).not.toBe(false);
  });

  it('retains patch fields across other patchShapeOf action schemas in Draft-7 input JSON Schema', () => {
    const episodeJs = z.toJSONSchema(episodeActionSchema, {
      target: 'draft-7',
      io: 'input',
    }) as Record<string, unknown>;
    const updateEp = findOpBranch(episodeJs, 'update_episode');
    const epPatch = (updateEp?.properties as Record<string, Record<string, unknown>>)?.patch;
    expect(epPatch?.properties).toHaveProperty('title');
    expect(epPatch?.properties).toHaveProperty('summary');
    expect(epPatch?.properties).toHaveProperty('status');

    const outlineJs = z.toJSONSchema(outlineV2ActionSchema, {
      target: 'draft-7',
      io: 'input',
    }) as Record<string, unknown>;
    const updatePhase = findOpBranch(outlineJs, 'update_phase');
    const phasePatch = (updatePhase?.properties as Record<string, Record<string, unknown>>)?.patch;
    expect(phasePatch?.properties).toHaveProperty('title');
    expect(phasePatch?.properties).toHaveProperty('goal');

    const promiseJs = z.toJSONSchema(promiseActionSchema, {
      target: 'draft-7',
      io: 'input',
    }) as Record<string, unknown>;
    const updateBeat = findOpBranch(promiseJs, 'update_beat', 'type');
    const beatPatch = (updateBeat?.properties as Record<string, Record<string, unknown>>)?.patch;
    expect(beatPatch?.properties).toHaveProperty('kind');
    expect(beatPatch?.properties).toHaveProperty('episodeId');
  });

  it('rejects add_line without name up front to prevent Catch-22 projection failure', () => {
    expect(() =>
      sceneGraphActionSchema.parse({
        op: 'add_line',
        line: { id: 'line-main' },
      }),
    ).toThrow();
  });

  it('end-to-end: add_line(name) + add_scene(episodeId/lineId) + update_scene(patch) passes sceneGraphSchema and 1A PreWriteReadinessValve', () => {
    const episodeId = 'ep-583d6f1d-42be-4627-bd3a-0d95a9c38e65';
    const rawActions = [
      {
        op: 'add_line',
        line: {
          id: 'line-main',
          name: '主线：星冠初醒',
          topology_role: 'converging',
          is_main_thread: true,
        },
      },
      {
        op: 'add_scene',
        scene: {
          id: 'scene-ep03-01',
          episodeId,
          lineId: 'line-main',
          title: '商店街甜品屋试探左踝',
          summary: '维斯佩拉在甜品店借故试探帝皇左踝旧伤',
          storyTime: 10,
          presentationOrder: { chapter: 3, pos: 0 },
          assetRefs: ['char-teio'],
        },
      },
      {
        op: 'update_scene',
        scene: { id: 'scene-ep03-01' },
        patch: {
          assetRefs: ['char-teio', 'char-mcqueen'],
          lineTags: ['line-main'],
        },
      },
    ];

    const parsedActions = rawActions.map((a) => sceneGraphActionSchema.parse(a));
    const emptyGraph: SceneGraph = sceneGraphSchema.parse({});
    const projected = applySceneGraphActions(emptyGraph, parsedActions);
    const validatedGraph = sceneGraphSchema.parse(projected);

    expect(validatedGraph.lines).toHaveLength(1);
    expect(validatedGraph.lines[0]?.name).toBe('主线：星冠初醒');
    expect(validatedGraph.nodes).toHaveLength(1);
    expect(validatedGraph.nodes[0]).toMatchObject({
      id: 'scene-ep03-01',
      episodeId,
      title: '商店街甜品屋试探左踝',
      summary: '维斯佩拉在甜品店借故试探帝皇左踝旧伤',
      storyTime: 10,
      lineTags: ['line-main'],
      assetRefs: ['char-teio', 'char-mcqueen'],
    });
    expect('lineId' in (validatedGraph.nodes[0] as Record<string, unknown>)).toBe(false);

    const episodes: EpisodeOutline[] = [
      {
        id: episodeId,
        index: 2,
        title: '甜点盘边的静滞黑影',
        summary: '商店街甜品屋遭遇试探，雨夜地下通道破阵并立下保密互督协定。',
        goal: '揭露蚀界执事潜伏并完成帝皇与麦昆首次结界并肩破阵。',
        status: 'planned',
        key_events: ['甜品屋左踝试探', '雨夜零步结界封锁', '星步帝皇破阵'],
      } as unknown as EpisodeOutline,
    ];
    const protagonistCard: AssetCard = {
      id: 'char-teio',
      type: 'character',
      name: '东海帝皇',
      summary: '追逐无败三冠的星步帝皇',
      tags: ['主角'],
      status: 'active',
      characterTier: 'S',
      basics: { functionalRole: '主角' },
      desireAndBottomline: {
        coreDesire: '追上鲁道夫的背影夺得无败三冠',
        coreFear: '因骨折再也无法奔跑',
        oocAnchors: ['永不放弃赛道'],
      },
      personality: { surface: '阳光自信', innerTruth: '背负伤病阴影仍咬牙前行' },
      background: { keyPastEvents: ['特雷森学园觉醒星步'] },
      voice: { speechStyle: '明快直率', behaviorStyle: '步频轻快' },
      appearance: { visualSignature: '棕色马尾与星纹发饰' },
    } as unknown as AssetCard;

    const valve = evaluatePreWriteReadinessValve({
      targetEpisodeId: episodeId,
      creativeBrief: {
        genre_tags: ['二次元同人', '魔法少女'],
        core_selling_point: '东海帝皇白天冲刺三冠、夜晚对抗蚀界相位。',
      },
      outlineV2: {
        central_conflict: '赛道梦想与蚀界侵蚀双线博弈',
        main_goal: '守住特雷森并完成奇迹复活',
        phases: [{ id: 'p1', title: '第一卷', goal: '初醒与二冠' }],
      },
      episodeOutlines: episodes,
      sceneGraph: validatedGraph,
      assetCards: [protagonistCard],
      writingRulesInitialized: true,
    });

    const episodeScenesCheck = valve.checks.find((c) => c.checkId === 'plot.episode_scenes');
    expect(episodeScenesCheck?.passed).toBe(true);
  });
});

describe('Wave 10A shared helpers: legacy tool list, chapter labels, and placeholder sanitizer', () => {
  it('LEGACY_SCATTERED_READ_TOOL_IDS is disjoint from UNIFIED_RETRIEVAL_TOOL_IDS', () => {
    for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(isLegacyScatteredReadTool(facadeId)).toBe(false);
    }
    expect(isLegacyScatteredReadTool('catalog_entries')).toBe(true);
    expect(isLegacyScatteredReadTool('scene_graph_read')).toBe(true);
    expect(isLegacyScatteredReadTool('read_file')).toBe(true);
    expect(LEGACY_SCATTERED_READ_TOOL_IDS.length).toBeGreaterThanOrEqual(30);
  });

  it('normalizeChapterIdParam and formatChapterDisplayLabel avoid duplicate 第...章', () => {
    expect(normalizeChapterIdParam(' 第02章.md ')).toBe('第02章');
    expect(normalizeChapterIdParam('ch-0003.MD')).toBe('ch-0003');
    expect(formatChapterDisplayLabel('ch-0003')).toBe('第 3 章');
    expect(formatChapterDisplayLabel('第02章')).toBe('第02章');
    expect(formatChapterDisplayLabel('第02章.md')).toBe('第02章');
    expect(formatChapterDisplayLabel('第 2 章')).toBe('第 2 章');
    expect(formatChapterDisplayLabel('prologue')).toBe('prologue');
  });

  it('stripProtocolPlaceholderTags removes raw <tool_call_placeholder> while keeping story tags intact', () => {
    expect(stripProtocolPlaceholderTags('你好\n\n<tool_call_placeholder>')).toBe('你好');
    expect(stripProtocolPlaceholderTags('正文 <系统提示>测试尖括号保留</系统提示> 结尾')).toBe(
      '正文 <系统提示>测试尖括号保留</系统提示> 结尾',
    );
  });
});
