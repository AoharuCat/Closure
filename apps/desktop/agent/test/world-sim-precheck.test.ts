import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assembleChapterChainArtifacts,
  buildNativeReadContext,
  customWorldTableDefSchema,
  sceneNodeSchema,
  type NativeReadContext,
  type SceneGraph,
} from '@closure/shared-contracts';
import type { AtlasBeliefField, AtlasWorkspace } from '@closure/shared-contracts/atlas';
import {
  buildCurvesPreloadSection,
  buildEpisodeAnchorsSection,
  buildFeedbackAndMemoryPreloadSection,
  buildStaticOverviewAnchorsSection,
  buildTimeHorizonPreloadSection,
  compileWorldSimulationGate,
  loadSafeAtlasPreloadSync,
  projectAtlasHistoryAsOfT,
  summarizeAtlasWorkspace,
} from '../src/nodes/world-sim-precheck';
import { buildDraftWriterVars } from '../src/nodes/chapter-nodes';
import type { RunSnapshot } from '../src/contracts/run';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function hashObj(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function makeReadCtx(opts: {
  pov?: 'author' | 'reader' | 'character';
  hBoundary?: 'target-chapter' | 'whole-book-author-plan';
  storyTime?: number;
  targetEpisodeId?: string;
}): NativeReadContext {
  const res = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: opts.hBoundary ?? 'target-chapter',
      pov: opts.pov ?? 'author',
      ...(opts.pov === 'character' ? { characterSubjectId: 'char_hero' } : {}),
      ...(opts.storyTime !== undefined ? { storyTime: opts.storyTime } : {}),
    },
    projectPath: '/proj',
    sessionId: 'sess-sim',
    workId: 'w-sim',
    originalRequestId: 'req-sim',
    targetEpisodeId: opts.targetEpisodeId ?? 'ep2',
    episodeOutlines: [
      { id: 'ep1', index: 0 },
      { id: 'ep2', index: 1 },
      { id: 'ep3', index: 2 },
    ],
    novelChapters: [
      { id: 'ch1', sort_order: 0 },
      { id: 'ch2', sort_order: 1 },
      { id: 'ch3', sort_order: 2 },
    ],
    characterCardIds: ['char_hero'],
    characterSubjects: [{ cardId: 'char_hero', subjectId: 'char_hero' }],
    storyTimeEndByEpisode: [
      { episodeId: 'ep1', storyTimeEnd: 10 },
      { episodeId: 'ep2', storyTimeEnd: 20 },
    ],
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    hash: hashObj,
  });
  if (!res.ok) throw new Error(res.reason);
  return res.context;
}

describe('L2 写前世界与局势推演门 + 动态 requiredToolCheckSpecs + 静态/动态前缀分离', () => {
  it('① 冷启动第 1 章零废话：全空工程产出 worldSimulationSheet=undefined 且 requiredToolCheckSpecs=[]', () => {
    const scene = sceneNodeSchema.parse({
      id: 's1',
      episodeId: 'ep1',
      storyTime: 1,
      presentationOrder: { chapter: 0, pos: 0 },
    });
    const gate = compileWorldSimulationGate({
      episodeId: 'ep1',
      isColdStartFirstChapter: true,
      chapterScenes: [scene],
      brief: { goal: '主角醒来' },
      hasActiveAtlas: false,
    });
    expect(gate.worldSimulationSheet).toBeUndefined();
    expect(gate.requiredToolCheckSpecs).toEqual([]);
  });

  it('有完整世界/空间/认知/伏笔/陈旧信号时汇算 5 大板块与精准 requiredToolCheckSpecs', () => {
    const s1 = sceneNodeSchema.parse({
      id: 's1',
      episodeId: 'ep2',
      storyTime: 12,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['char_hero', 'loc_gate'],
    });
    const s2 = sceneNodeSchema.parse({
      id: 's2',
      episodeId: 'ep2',
      storyTime: 15,
      presentationOrder: { chapter: 1, pos: 1 },
      assetRefs: ['char_hero', 'loc_palace'],
    });
    const gate = compileWorldSimulationGate({
      episodeId: 'ep2',
      isColdStartFirstChapter: false,
      readContext: makeReadCtx({ storyTime: 10 }),
      chapterScenes: [s1, s2],
      brief: {
        goal: '潜入皇城',
        mustHide: '令牌为假',
        doNotWrite: '不可直写内鬼名字',
        promiseTasks: [
          {
            promiseId: 'pr1',
            title: '青铜钥匙埋线',
            summary: '必须交付',
            beatKind: 'payoff',
            sceneRef: 's2',
          },
        ],
        openDecisions: [{ id: 'dec1', summary: '是否烧毁账册', risk: '高' }],
      },
      assetCards: [
        { id: 'char_hero', name: '林昭', type: 'character' } as never,
        { id: 'loc_gate', name: '西城门', type: 'location' } as never,
        { id: 'loc_palace', name: '皇城正殿', type: 'location' } as never,
      ],
      worldStateSnapshot: {
        at: 10,
        subjects: [{ subjectId: 'char_hero', state: { hp: 85, weapon: '铁剑' }, issueCount: 0 }],
      },
      cognitionSnapshot: {
        at: 10,
        characters: [
          { characterSubjectId: 'char_hero', facts: [{ path: '/gate', status: 'false_belief' }] },
        ],
      },
      hasActiveAtlas: true,
      atlasRouteAlerts: ['西城门 → 皇城正殿 约需2小时且有宵禁'],
      taboos: ['严禁跳过潜行过程'],
      staleFields: ['world_setting'],
      preflightWarnings: [
        {
          episodeId: 'ep1',
          code: 'world-preflight-stale-remaining',
          message: '第1章存在只读陈旧世界切片',
          source: 'stale-preflight',
        },
      ],
    });

    expect(gate.worldSimulationSheet).toBeDefined();
    expect(gate.worldSimulationSheet?.onStageCharacters?.[0]).toContain('林昭(char_hero)');
    expect(gate.worldSimulationSheet?.spatialBoundaries?.join('\n')).toContain('西城门');
    expect(gate.worldSimulationSheet?.spatialBoundaries?.join('\n')).toContain('宵禁');
    expect(gate.worldSimulationSheet?.cognitionIsolation?.join('\n')).toContain('令牌为假');
    expect(gate.worldSimulationSheet?.promiseAndTabooLines?.join('\n')).toContain('青铜钥匙埋线');
    expect(gate.worldSimulationSheet?.staleOrRippleAlerts?.join('\n')).toContain(
      '只读陈旧世界切片',
    );
    expect(gate.worldSimulationSheet?.summaryText).toContain('【在场角色物理/持物/状态基线】');
    expect(gate.worldSimulationSheet?.summaryText).toContain('【高危 stale / 涟漪冲突警报】');
    expect(gate.requiredToolCheckSpecs).toEqual(['atlas', 'world', 'cognition', 'promise']);
  });

  it('t.kind=unknown 严格隔离世界快照与在场推理，只保留作者静态已知限制', () => {
    const scene = sceneNodeSchema.parse({
      id: 's1',
      episodeId: 'ep2',
      storyTime: 12,
      presentationOrder: { chapter: 1, pos: 0 },
    });
    const gate = compileWorldSimulationGate({
      episodeId: 'ep2',
      isColdStartFirstChapter: false,
      readContext: makeReadCtx({ storyTime: undefined }),
      chapterScenes: [scene],
      brief: { goal: '潜行', mustHide: '秘道所在' },
      worldStateSnapshot: {
        at: 10,
        subjects: [{ subjectId: 'char_hero', state: { hp: 10 }, issueCount: 0 }],
      },
      cognitionSnapshot: {
        at: 10,
        characters: [{ characterSubjectId: 'char_hero', facts: [{ path: '/x', status: 'true' }] }],
      },
      hasActiveAtlas: false,
    });

    expect(gate.worldSimulationSheet?.onStageCharacters).toBeUndefined();
    expect(gate.worldSimulationSheet?.cognitionIsolation).toEqual(['禁透露（mustHide）：秘道所在']);
    expect(gate.requiredToolCheckSpecs).toEqual([]);
  });

  it('safe Atlas 仅读 adopted 且无 validityRef/future eventRef 条目；character POV 经 SpatialFogExtensionV1+AtlasBeliefField 启用防剧透空间视图', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-atlas-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    writeFileSync(
      path.join(dir, 'maps', 'atlas.json'),
      JSON.stringify({
        schemaVersion: 1,
        projectId: 'proj_atlas',
        revision: 1,
        history: [],
        receipts: {},
        domains: {
          d1: {
            domainId: 'd1',
            version: 1,
            title: '王都',
            geometryKind: 'topology',
            dimension: 2,
            ruleRefs: [],
            capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
          },
        },
        frames: {},
        floors: {},
        objects: {
          loc_a: {
            objectId: 'loc_a',
            version: 1,
            domainId: 'd1',
            title: '北门',
            kind: 'building',
            adoption: 'adopted',
            properties: { controlStatus: 'controlled' },
            sourceRefs: [],
          },
          loc_other: {
            objectId: 'loc_other',
            version: 1,
            domainId: 'd1',
            title: '南城',
            kind: 'settlement',
            adoption: 'adopted',
            sourceRefs: [],
          },
          loc_secret: {
            objectId: 'loc_secret',
            version: 1,
            domainId: 'd1',
            title: '剧透密室',
            kind: 'room',
            adoption: 'candidate',
            sourceRefs: [],
          },
          loc_timed: {
            objectId: 'loc_timed',
            version: 1,
            domainId: 'd1',
            title: '战后废墟',
            kind: 'landmark',
            adoption: 'adopted',
            eventRef: { authority: 'closure:story', id: 'ev_future', payload: { storyTime: 99 } },
            sourceRefs: [],
          },
          loc_valid_gated: {
            objectId: 'loc_valid_gated',
            version: 1,
            domainId: 'd1',
            title: '权限封存圣殿',
            kind: 'landmark',
            adoption: 'adopted',
            validityRef: { authority: 'closure:canon', id: 'canon_v2' },
            sourceRefs: [],
          },
          loc_vault: {
            objectId: 'loc_vault',
            version: 1,
            domainId: 'd1',
            title: '暗影密道地窖',
            kind: 'room',
            adoption: 'adopted',
            extensions: [
              {
                namespace: 'closure:spatial-fog',
                schemaVersion: 1,
                payload: {
                  defaultVisibility: 'secret_author_only',
                  discoveredByCharacterIds: ['char_villain'],
                },
              },
            ],
            sourceRefs: [],
          },
        },
        connections: {
          c1: {
            connectionId: 'c1',
            version: 1,
            from: { objectId: 'loc_a' },
            destination: { kind: 'object', objectId: 'loc_other' },
            direction: 'bidirectional',
            passageKind: 'road',
            adoption: 'adopted',
            sourceRefs: [],
            duration: { value: 4, unit: '小时' },
          },
          c_vault: {
            connectionId: 'c_vault',
            version: 1,
            from: { objectId: 'loc_a' },
            destination: { kind: 'object', objectId: 'loc_vault' },
            direction: 'bidirectional',
            passageKind: 'door',
            adoption: 'adopted',
            extensions: [
              {
                namespace: 'closure:spatial-fog',
                schemaVersion: 1,
                payload: {
                  defaultVisibility: 'secret_author_only',
                },
              },
            ],
            sourceRefs: [],
            duration: { value: 15, unit: '分钟' },
          },
          c_timed: {
            connectionId: 'c_timed',
            version: 1,
            from: { objectId: 'loc_a' },
            destination: { kind: 'object', objectId: 'loc_timed' },
            direction: 'bidirectional',
            passageKind: 'road',
            adoption: 'adopted',
            sourceRefs: [],
          },
          c_valid: {
            connectionId: 'c_valid',
            version: 1,
            from: { objectId: 'loc_a' },
            destination: { kind: 'object', objectId: 'loc_valid_gated' },
            direction: 'bidirectional',
            passageKind: 'road',
            adoption: 'adopted',
            sourceRefs: [],
          },
        },
        maps: {
          m1: {
            mapId: 'm1',
            version: 1,
            domainId: 'd1',
            title: '王都总图',
            viewKind: 'topology',
            submapLinks: [],
          },
        },
        layers: {},
        features: {},
        bindings: {},
        assets: {},
      }),
      'utf-8',
    );
    const s = sceneNodeSchema.parse({
      id: 's1',
      episodeId: 'ep2',
      storyTime: 10,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['loc_a'],
    });

    const authorRes = loadSafeAtlasPreloadSync({
      projectPath: dir,
      readContext: makeReadCtx({ storyTime: 10, pov: 'author' }),
      chapterScenes: [s],
      assetCards: [],
      cardIds: ['loc_a'],
    });
    expect(authorRes.hasActiveAtlas).toBe(true);
    expect(authorRes.summaryText).toContain('北门');
    expect(authorRes.summaryText).toContain('耗时=4小时');
    expect(authorRes.summaryText).toContain('暗影密道地窖');
    expect(authorRes.summaryText).not.toContain('剧透密室');
    expect(authorRes.summaryText).not.toContain('战后废墟');
    expect(authorRes.summaryText).not.toContain('权限封存圣殿');

    const beliefFields: AtlasBeliefField[] = [
      {
        target: { collection: 'objects', id: 'loc_a' },
        field: { kind: 'property', key: 'controlStatus' },
        value: 'contested',
        domain: 'character-belief',
        sourceVersions: [],
      },
    ];
    const charPovRes = loadSafeAtlasPreloadSync({
      projectPath: dir,
      readContext: makeReadCtx({ storyTime: 10, pov: 'character', hBoundary: 'target-chapter' }),
      chapterScenes: [s],
      assetCards: [],
      cardIds: ['loc_a', 'loc_vault', 'loc_timed', 'loc_valid_gated'],
      beliefFields,
    });
    expect(charPovRes.hasActiveAtlas).toBe(true);
    expect(charPovRes.summaryText).toContain('北门');
    expect(charPovRes.summaryText).toContain('耗时=4小时');
    expect(charPovRes.summaryText).not.toContain('暗影密道地窖');
    expect(charPovRes.summaryText).not.toContain('剧透密室');
    expect(charPovRes.summaryText).not.toContain('战后废墟');
    expect(charPovRes.summaryText).not.toContain('权限封存圣殿');
    expect(charPovRes.spatialTacticalPacket?.povMode).toBe('character');
    expect(
      charPovRes.spatialTacticalPacket?.activeLocations.some((l) => l.objectId === 'loc_a'),
    ).toBe(true);
    expect(
      charPovRes.spatialTacticalPacket?.activeLocations.some(
        (l) =>
          l.objectId === 'loc_vault' ||
          l.objectId === 'loc_timed' ||
          l.objectId === 'loc_valid_gated',
      ),
    ).toBe(false);
    expect(
      charPovRes.spatialTacticalPacket?.activeLocations
        .find((l) => l.objectId === 'loc_a')
        ?.oneHopNeighbors.some((n) => n.objectId === 'loc_vault'),
    ).toBe(false);
    expect(
      charPovRes.fogBoundaries?.some(
        (b) => b.includes('未知密道') && (b.includes('loc_vault') || b.includes('c_vault')),
      ),
    ).toBe(true);
    expect(
      charPovRes.fogBoundaries?.some((b) => b.includes('主观认知') && b.includes('controlStatus')),
    ).toBe(true);

    const unavailableHorizonRes = loadSafeAtlasPreloadSync({
      projectPath: dir,
      readContext: {
        ...makeReadCtx({ storyTime: 10, pov: 'author' }),
        h: { kind: 'unavailable', reason: 'missing_horizon' },
      },
      chapterScenes: [s],
      assetCards: [],
      cardIds: ['loc_a'],
    });
    expect(unavailableHorizonRes.hasActiveAtlas).toBe(false);
    expect(unavailableHorizonRes.summaryText).toBeUndefined();
  });

  it('③ stablePrefix 跨章与 Phase 1->2 字节稳定：静态全书锚点入 settings_context，动态章节锚点入 chapterTask', () => {
    const sceneGraph: SceneGraph = {
      nodes: [
        sceneNodeSchema.parse({
          id: 's1',
          episodeId: 'ep1',
          storyTime: 5,
          presentationOrder: { chapter: 0, pos: 0 },
        }),
        sceneNodeSchema.parse({
          id: 's2',
          episodeId: 'ep2',
          storyTime: 15,
          presentationOrder: { chapter: 1, pos: 0 },
        }),
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'agent',
    };
    const staticAnchors = buildStaticOverviewAnchorsSection({
      meta: { logline: '废柴侦探破皇城奇案', synopsis: '跨卷悬疑' },
      creativeBrief: {
        commitments: [{ type: 'core', content: '全书零超自然作弊' }],
        taboos: ['禁止主角失忆'],
      },
      creativePreferences: { note: '克制冷峻白描' },
      outlineMirror: { central_conflict: '皇室隐秘与真相博弈', ending_direction: '代价惨胜' },
    });

    const baseArtifacts = assembleChapterChainArtifacts(
      {
        creative_brief: {
          rawRequirement: '写一部古风悬疑',
          commitments: [{ type: 'core', content: '全书零超自然作弊' }],
        },
        scene_graph: sceneGraph,
        asset_cards: [],
      },
      'ep2',
      { goal: '潜伏试探' },
    );
    const staticSettingsContext = `${String(baseArtifacts.settings_context ?? '')}\n\n${staticAnchors}`;

    const runEp2: RunSnapshot = {
      runId: 'r2',
      status: 'running',
      currentNodeId: null,
      projectPath: '',
      completedNodes: [],
      pendingNodes: [],
      artifacts: {
        ...baseArtifacts,
        settings_context: staticSettingsContext,
        chapter_brief: {
          goal: '第2章潜伏',
          preloadedSections: { episodeAnchors: '第2章本集焦点' },
        },
        writing_memory: {
          version: 1,
          authorPlan: { origin: 'author-plan-reference', scenes: [], connections: [] },
          actual: { gaps: [] },
          acceptedPromise: { status: 'unavailable', reason: 'none' },
          gaps: [],
          prefetchedWorld: { stateDigest: '第2章hp=80' },
        },
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    const runEp3: RunSnapshot = {
      ...runEp2,
      runId: 'r3',
      artifacts: {
        ...runEp2.artifacts,
        chapter_brief: {
          goal: '第3章对决',
          preloadedSections: { episodeAnchors: '第3章本集焦点' },
        },
        writing_memory: {
          version: 1,
          authorPlan: { origin: 'author-plan-reference', scenes: [], connections: [] },
          actual: { gaps: [] },
          acceptedPromise: { status: 'unavailable', reason: 'none' },
          gaps: [],
          prefetchedWorld: { stateDigest: '第3章hp=35' },
        },
      },
    };

    const varsEp2Phase1 = buildDraftWriterVars(runEp2, { includeDynamicSupplement: false });
    const varsEp2Phase2 = buildDraftWriterVars(runEp2, { includeDynamicSupplement: true });
    const varsEp3Phase1 = buildDraftWriterVars(runEp3, { includeDynamicSupplement: false });

    // projectContext 严格不随章节快照漂移，且跨 Phase 1->2 字节全等
    expect(varsEp2Phase1.projectContext).toBe(varsEp2Phase2.projectContext);
    expect(varsEp2Phase1.projectContext).toBe(varsEp3Phase1.projectContext);
    expect(varsEp2Phase1.projectContext).toContain('禁止主角失忆');
    expect(varsEp2Phase1.projectContext).not.toContain('hp=80');
    expect(varsEp2Phase1.chapterTask).toContain('prefetchedWorld: stateDigest:第2章hp=80');
    expect(varsEp3Phase1.chapterTask).toContain('prefetchedWorld: stateDigest:第3章hp=35');
  });

  it('其他 L1 辅助预装模块（timeHorizon / curves / episodeAnchors / feedbackAndMemory）有数据输出且全空省略', () => {
    expect(buildTimeHorizonPreloadSection({ chapterScenes: [] })).toBeUndefined();
    expect(buildCurvesPreloadSection({ chapterScenes: [] })).toBeUndefined();
    expect(buildEpisodeAnchorsSection({})).toBeUndefined();
    expect(buildFeedbackAndMemoryPreloadSection({})).toBeUndefined();

    const th = buildTimeHorizonPreloadSection({
      toolOutput: JSON.stringify({
        calendars: [{ id: 'cal1', name: '太初历' }],
        scenes: [
          {
            sceneId: 's1',
            storyTime: 5,
            storyTimeLabel: '第三日夜',
            timePlanRef: { planId: 'tp1' },
          },
        ],
      }),
      chapterScenes: [
        sceneNodeSchema.parse({
          id: 's1',
          episodeId: 'ep2',
          storyTime: 5,
          presentationOrder: { chapter: 1, pos: 0 },
        }),
      ],
    });
    expect(th).toContain('太初历');
    expect(th).toContain('第三日夜');
  });

  it('时间视野反剧透门禁与防旁路：character POV、无许可或 allowRawFallback=false 时绝不回退裸读 sceneGraph', () => {
    const sgWithCal = {
      nodes: [
        sceneNodeSchema.parse({
          id: 's1',
          episodeId: 'ep2',
          storyTime: 5,
          storyTimeLabel: '第三日夜',
          presentationOrder: { chapter: 1, pos: 0 },
        }),
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'agent',
      narrativeTime: { calendars: [{ id: 'cal1', name: '秘密未来历法' }] },
    } as unknown as SceneGraph;

    // 1. character POV 严禁直读 toolOutput 或 raw sceneGraph
    expect(
      buildTimeHorizonPreloadSection({
        sceneGraph: sgWithCal,
        chapterScenes: sgWithCal.nodes,
        readContext: makeReadCtx({ pov: 'character', storyTime: 10 }),
      }),
    ).toBeUndefined();

    // 2. horizonPermitted=false 时即使传了 toolOutput 也拒
    expect(
      buildTimeHorizonPreloadSection({
        toolOutput: JSON.stringify({ calendars: [{ id: 'c1', name: '历' }], scenes: [] }),
        sceneGraph: sgWithCal,
        chapterScenes: sgWithCal.nodes,
        horizonPermitted: false,
      }),
    ).toBeUndefined();

    // 3. 工具已注册但拒绝时间视野（toolOutput 空 + allowRawFallback=false）绝不旁路裸读 sceneGraph
    expect(
      buildTimeHorizonPreloadSection({
        toolOutput: undefined,
        sceneGraph: sgWithCal,
        chapterScenes: sgWithCal.nodes,
        allowRawFallback: false,
      }),
    ).toBeUndefined();
  });

  it('Atlas summarizeAtlasWorkspace 仅匹配本章活跃资产卡与场引用，不收入非本章无关历史静态地标', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-atlas-scope-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    writeFileSync(
      path.join(dir, 'maps', 'atlas.json'),
      JSON.stringify({
        schemaVersion: 1,
        projectId: 'proj_atlas_scope',
        revision: 1,
        history: [],
        receipts: {},
        domains: {
          d1: {
            domainId: 'd1',
            version: 1,
            title: '全书地图',
            geometryKind: 'topology',
            dimension: 2,
            ruleRefs: [],
            capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
          },
        },
        frames: {},
        floors: {},
        objects: {
          obj_active: {
            objectId: 'obj_active',
            version: 1,
            domainId: 'd1',
            title: '本章城门',
            kind: 'building',
            adoption: 'adopted',
            locationId: 'loc_active_card',
            sourceRefs: [],
          },
          obj_unrelated: {
            objectId: 'obj_unrelated',
            version: 1,
            domainId: 'd1',
            title: '遥远旧卷废都',
            kind: 'settlement',
            adoption: 'adopted',
            locationId: 'loc_unrelated_card',
            sourceRefs: [],
          },
        },
        connections: {},
        maps: {
          m1: {
            mapId: 'm1',
            version: 1,
            domainId: 'd1',
            title: '全书地图',
            viewKind: 'topology',
            submapLinks: [],
          },
        },
        layers: {},
        features: {},
        bindings: {},
        assets: {},
      }),
      'utf-8',
    );
    const activeScene = sceneNodeSchema.parse({
      id: 's1',
      episodeId: 'ep2',
      storyTime: 10,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['loc_active_card'],
    });

    const atlasRes = loadSafeAtlasPreloadSync({
      projectPath: dir,
      readContext: makeReadCtx({ storyTime: 10, pov: 'author' }),
      chapterScenes: [activeScene],
      assetCards: [
        { id: 'loc_active_card', name: '本章城门卡', type: 'location' } as never,
        { id: 'loc_unrelated_card', name: '无关远古废都卡', type: 'location' } as never,
      ],
      cardIds: ['loc_active_card'],
    });
    expect(atlasRes.hasActiveAtlas).toBe(true);
    expect(atlasRes.summaryText).toContain('本章城门');
    expect(atlasRes.summaryText).not.toContain('遥远旧卷废都');
  });

  it('伪装地标（secret_author_only/rumored + surfaceFacadeTitle）在非作者 POV 下严格隔离真名/势力/战损/story_change 补丁与系统表指标，且控制态映射为中文无英文 contested', () => {
    const ws: AtlasWorkspace = {
      schemaVersion: 1,
      projectId: 'proj_facade_iso',
      revision: 3,
      history: [
        {
          operationId: 'op_hideout_patch',
          revision: 2,
          actor: { id: 'author_1', kind: 'author' },
          intent: 'story_change',
          eventRef: {
            authority: 'closure:story',
            id: 'ev_1',
            payload: { episodeId: 'ep1', storyTime: 8 },
          },
          qualificationRef: { authority: 'closure:time', id: 'ord_8' },
          storyPatches: [
            {
              collection: 'objects',
              id: 'obj_hideout',
              version: 1,
              fields: {},
              properties: {
                damageSummary: { after: '地下暗堂血阵破裂' },
                controllingFactionId: { after: 'fac_shadow' },
                controlStatus: { after: 'contested' },
                territoryChangeReason: { after: '影主亲自接管总坛' },
              },
            },
          ],
        },
        {
          operationId: 'op_rumor_patch',
          revision: 3,
          actor: { id: 'author_1', kind: 'author' },
          intent: 'story_change',
          eventRef: {
            authority: 'closure:story',
            id: 'ev_2',
            payload: { episodeId: 'ep1', storyTime: 9 },
          },
          qualificationRef: { authority: 'closure:time', id: 'ord_9' },
          storyPatches: [
            {
              collection: 'objects',
              id: 'obj_rumored_masked',
              version: 1,
              fields: {},
              properties: {
                sealReason: { after: '秘库玄门已下锁魂印' },
              },
            },
          ],
        },
      ],
      receipts: {},
      domains: {
        d1: {
          domainId: 'd1',
          version: 1,
          title: '北境',
          geometryKind: 'topology',
          dimension: 2,
          ruleRefs: [],
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
        },
      },
      frames: {},
      floors: {},
      objects: {
        obj_hideout: {
          objectId: 'obj_hideout',
          version: 1,
          domainId: 'd1',
          title: '暗影总坛',
          kind: 'building',
          adoption: 'adopted',
          locationId: 'loc_hideout',
          properties: {
            controllingFactionId: 'fac_shadow',
            controlStatus: 'contested',
            storyState: 'damaged',
            damageSummary: '地下暗堂血阵破裂',
            sealReason: '总坛玄铁暗门内锁',
            territoryChangeReason: '影主亲自接管总坛',
          },
          extensions: [
            {
              namespace: 'closure:spatial-fog',
              schemaVersion: 1,
              payload: {
                defaultVisibility: 'secret_author_only',
                surfaceFacadeTitle: '荒废客栈',
                surfaceFacadeNote: '门板半掩、蛛网密布的荒废驿店',
                discoveredByCharacterIds: ['char_villain'],
                linkedPromiseId: 'prm_hideout',
              },
            },
          ],
          sourceRefs: [],
        },
        obj_rumored_masked: {
          objectId: 'obj_rumored_masked',
          version: 1,
          domainId: 'd1',
          title: '血月秘库',
          kind: 'landmark',
          adoption: 'adopted',
          locationId: 'loc_rumored_masked',
          properties: {
            controllingFactionId: 'fac_shadow',
            controlStatus: 'occupied',
          },
          extensions: [
            {
              namespace: 'closure:spatial-fog',
              schemaVersion: 1,
              payload: {
                defaultVisibility: 'rumored',
                surfaceFacadeTitle: '塌方旧井',
                surfaceFacadeNote: '井口碎石堆积，乡民传闻夜半有异响',
              },
            },
          ],
          sourceRefs: [],
        },
        obj_public_fort: {
          objectId: 'obj_public_fort',
          version: 1,
          domainId: 'd1',
          title: '黑风堡',
          kind: 'settlement',
          adoption: 'adopted',
          locationId: 'loc_public_fort',
          properties: {
            controllingFactionId: 'fac_blood',
            controlStatus: 'contested',
          },
          sourceRefs: [],
        },
      },
      connections: {
        conn_fort_hideout: {
          connectionId: 'conn_fort_hideout',
          version: 1,
          from: { objectId: 'obj_public_fort' },
          destination: { kind: 'object', objectId: 'obj_hideout' },
          direction: 'bidirectional',
          passageKind: 'road',
          adoption: 'adopted',
          duration: { value: 1, unit: '小时' },
          sourceRefs: [],
        },
      },
      maps: {
        m1: {
          mapId: 'm1',
          version: 1,
          domainId: 'd1',
          title: '北境要图',
          viewKind: 'topology',
          submapLinks: [],
        },
      },
      layers: {},
      features: {},
      bindings: {},
      assets: {},
    };

    const garrisonDef = customWorldTableDefSchema.parse({
      tableId: 'tbl_secret_garrison',
      schemaVersion: 1,
      name: '暗桩防务表',
      category: 'faction_economy',
      mode: 'multi_row',
      columns: [
        { key: 'loc_id', label: '据点', type: 'text' },
        { key: 'garrison', label: '暗桩守军', type: 'number', unit: '人', min: 0 },
        { key: 'secret_arsenal', label: '秘库军械', type: 'number', unit: '箱', min: 0 },
      ],
      spatialBinding: {
        locationColumnKey: 'loc_id',
        overlayColumnKeys: ['garrison', 'secret_arsenal'],
        primaryMetricKey: 'garrison',
      },
    });
    const customTables = [
      {
        tableId: 'tbl_secret_garrison',
        name: '暗桩防务表',
        def: garrisonDef,
        rows: [
          {
            rowKey: 'r_hideout',
            values: { loc_id: 'loc_hideout', garrison: 880, secret_arsenal: 95 },
          },
          {
            rowKey: 'r_rumored',
            values: { loc_id: 'loc_rumored_masked', garrison: 240, secret_arsenal: 40 },
          },
          {
            rowKey: 'r_fort',
            values: { loc_id: 'loc_public_fort', garrison: 520, secret_arsenal: 18 },
          },
        ],
      },
    ];
    const assetCards = [
      {
        id: 'loc_hideout',
        name: '暗影总坛',
        type: 'location',
        summary: '总坛真实机密简介',
      } as never,
      {
        id: 'loc_rumored_masked',
        name: '血月秘库',
        type: 'location',
        summary: '秘库真实机密简介',
      } as never,
      { id: 'loc_public_fort', name: '黑风堡', type: 'location', summary: '边关重镇' } as never,
      { id: 'fac_shadow', name: '暗影教', type: 'faction' } as never,
      { id: 'fac_blood', name: '血煞宗', type: 'faction' } as never,
      { id: 'fac_merchant', name: '商行联盟', type: 'faction' } as never,
    ];
    const scene = sceneNodeSchema.parse({
      id: 's_facade',
      episodeId: 'ep2',
      storyTime: 10,
      presentationOrder: { chapter: 1, pos: 0 },
      assetRefs: ['loc_hideout', 'loc_rumored_masked', 'loc_public_fort'],
    });

    // 1. projectAtlasHistoryAsOfT 在非作者 POV 下绝不把未解锁/伪装对象的真实标题写进 appliedObjectNotes / recentStoryChanges
    const projReader = projectAtlasHistoryAsOfT(ws, {
      targetStoryTime: 10,
      povMode: 'reader',
      targetEpisodeIndex: 1,
      episodeIndexById: new Map([
        ['ep1', 0],
        ['ep2', 1],
      ]),
    });
    expect(projReader.appliedObjectNotes.get('obj_hideout')).toBeUndefined();
    expect(projReader.appliedObjectNotes.get('obj_rumored_masked')).toBeUndefined();
    expect(projReader.recentStoryChanges.join('\n')).not.toContain('暗影总坛');
    expect(projReader.recentStoryChanges.join('\n')).not.toContain('血月秘库');

    // 2. reader POV：伪装地标只输出表象名与 facadeNote，不泄露真名/真实势力/战损/story_change/自定义表数值；公开地标控制态转中文无 contested
    const readerRes = summarizeAtlasWorkspace(
      ws,
      [scene],
      assetCards,
      ['loc_hideout', 'loc_rumored_masked', 'loc_public_fort'],
      {
        readContext: makeReadCtx({ pov: 'reader', storyTime: 10 }),
        customSystemTables: customTables,
      },
    );
    expect(readerRes.hasActiveAtlas).toBe(true);
    const readerBlob = `${readerRes.summaryText ?? ''}\n${JSON.stringify(readerRes.spatialTacticalPacket ?? {})}\n${(readerRes.fogBoundaries ?? []).join('\n')}`;
    expect(readerBlob).toContain('荒废客栈');
    expect(readerBlob).toContain('门板半掩、蛛网密布的荒废驿店');
    expect(readerBlob).toContain('塌方旧井');
    expect(readerBlob).toContain('黑风堡');
    expect(readerBlob).toContain('血煞宗(争夺中)');
    for (const forbidden of [
      '暗影总坛',
      '血月秘库',
      '暗影教',
      'fac_shadow',
      '地下暗堂血阵破裂',
      '总坛玄铁暗门内锁',
      '影主亲自接管总坛',
      '秘库玄门已下锁魂印',
      '880',
      '95',
      '240',
      '40',
      '总坛真实机密简介',
      'contested',
    ]) {
      expect(readerBlob).not.toContain(forbidden);
    }
    const readerHideout = readerRes.spatialTacticalPacket?.activeLocations.find(
      (l) => l.objectId === 'obj_hideout',
    );
    expect(readerHideout?.title).toBe('荒废客栈');
    expect(readerHideout?.controllingFaction).toBeUndefined();
    expect(readerHideout?.damageOrStoryState).toBeUndefined();
    expect(readerHideout?.customTableMetrics).toBeUndefined();

    const readerFort = readerRes.spatialTacticalPacket?.activeLocations.find(
      (l) => l.objectId === 'obj_public_fort',
    );
    expect(readerFort?.controllingFaction).toBe('血煞宗(争夺中)');
    expect(readerFort?.customTableMetrics).toEqual(['暗桩守军=520人', '秘库军械=18箱']);

    // 3. character POV + 显式 AtlasBeliefField 覆写：仅允许表象名 + facadeNote + 显式认知覆写，绝不泄露真实底牌或英文 contested
    const beliefFields: AtlasBeliefField[] = [
      {
        target: { collection: 'objects', id: 'obj_hideout', locationId: 'loc_hideout' },
        field: { kind: 'property', key: 'controllingFactionId' },
        value: 'fac_merchant',
        domain: 'character-belief',
        sourceVersions: [],
      },
      {
        target: { collection: 'objects', id: 'obj_hideout', locationId: 'loc_hideout' },
        field: { kind: 'property', key: 'controlStatus' },
        value: 'abandoned',
        domain: 'character-belief',
        sourceVersions: [],
      },
      {
        target: { collection: 'objects', id: 'obj_hideout', locationId: 'loc_hideout' },
        field: { kind: 'property', key: 'damageSummary' },
        value: '屋檐漏雨年久失修',
        domain: 'character-belief',
        sourceVersions: [],
      },
    ];
    const charRes = summarizeAtlasWorkspace(
      ws,
      [scene],
      assetCards,
      ['loc_hideout', 'loc_public_fort'],
      {
        readContext: makeReadCtx({ pov: 'character', storyTime: 10 }),
        customSystemTables: customTables,
        beliefFields,
      },
    );
    const charBlob = `${charRes.summaryText ?? ''}\n${JSON.stringify(charRes.spatialTacticalPacket ?? {})}\n${(charRes.fogBoundaries ?? []).join('\n')}`;
    expect(charBlob).toContain('荒废客栈');
    expect(charBlob).toContain('商行联盟(荒废无主)');
    expect(charBlob).toContain('屋檐漏雨年久失修');
    expect(charBlob).toContain('血煞宗(争夺中)');
    for (const forbidden of [
      '暗影总坛',
      '暗影教',
      'fac_shadow',
      '地下暗堂血阵破裂',
      '总坛玄铁暗门内锁',
      '影主亲自接管总坛',
      '880',
      '95',
      'contested',
    ]) {
      expect(charBlob).not.toContain(forbidden);
    }
    const charHideout = charRes.spatialTacticalPacket?.activeLocations.find(
      (l) => l.objectId === 'obj_hideout',
    );
    expect(charHideout?.title).toBe('荒废客栈');
    expect(charHideout?.controllingFaction).toBe('商行联盟(荒废无主)');
    expect(charHideout?.damageOrStoryState).toBe('屋檐漏雨年久失修');
    expect(charHideout?.customTableMetrics).toBeUndefined();

    // 4. author POV 回归确认：作者视角仍能看到真名、真实势力（中文控制态）、战损与系统表指标
    const authorRes = summarizeAtlasWorkspace(ws, [scene], assetCards, ['loc_hideout'], {
      readContext: makeReadCtx({ pov: 'author', storyTime: 10 }),
      customSystemTables: customTables,
    });
    const authorHideout = authorRes.spatialTacticalPacket?.activeLocations.find(
      (l) => l.objectId === 'obj_hideout',
    );
    expect(authorHideout?.title).toBe('暗影总坛');
    expect(authorHideout?.controllingFaction).toBe('暗影教(争夺中)');
    expect(authorHideout?.damageOrStoryState).toContain('地下暗堂血阵破裂');
    expect(authorHideout?.customTableMetrics).toEqual(['暗桩守军=880人', '秘库军械=95箱']);
    expect(authorRes.summaryText).not.toContain('contested');
  });
});
