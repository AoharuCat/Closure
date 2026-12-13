import { describe, expect, it } from 'vitest';
import {
  atlasStoryChangeDescriptorSchema,
  atlasSyncEditParamsSchema,
  atlasSyncExtendedEditParamsSchema,
  buildBootstrapAtlasWorkspace,
  buildStoryPatchesFromDescriptor,
  type SafeDeleteProjectInput,
} from '../src';
import {
  applyProjectDeleteCascade,
  analyzeProjectDeleteImpact,
  deleteTargetSchema,
  planAtlasCascadeDeleteDeltas,
} from '../src/server';
import {
  applyAtlasCommand,
  makeAtlasCommand,
  validateAtlasWorkspace,
  type AtlasWorkspace,
  type CommandPolicy,
} from '../src/atlas';

function createRichProject(): SafeDeleteProjectInput {
  return {
    meta: { id: 'proj-1', name: '测试作品', cover_image: 'assets/cover.png', version: 7 },
    outline_v2: {
      phases: [
        { id: 'vol-1', title: '第一卷' },
        { id: 'vol-2', title: '第二卷' },
      ],
    },
    episode_outlines: [
      {
        id: 'ep-1',
        index: 0,
        title: '第一集',
        phase_ref: 'vol-1',
        dependsOn: [],
        character_progressions: [{ characterId: 'char-lin', from: '谨慎', to: '主动' }],
      },
      {
        id: 'ep-2',
        index: 1,
        title: '第二集',
        phase_ref: 'vol-1',
        dependsOn: ['ep-1'],
        character_progressions: [{ characterId: 'char-su', from: '旁观', to: '介入' }],
      },
      {
        id: 'ep-3',
        index: 2,
        title: '第三集',
        phase_ref: 'vol-2',
        dependsOn: ['ep-2'],
        character_progressions: [],
      },
    ],
    novel: {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sort_order: 1,
          display_number: '1',
          word_count: 3200,
          status: 'final',
          summary: '林昭与苏砚在白鹿书院初遇。',
          episodeRefs: ['ep-1'],
          sceneSpanBindings: [{ sceneId: 'sc-1', spanPos: 0, spanRole: 'start' }],
          sections: [{ id: 'sec-1', content_file: 'chapters/ch1.md', word_count: 3200 }],
        },
        {
          id: 'ch-2',
          title: '第二章',
          sort_order: 2,
          display_number: '2',
          word_count: 2800,
          status: 'draft',
          episodeRefs: ['ep-2'],
          sections: [{ id: 'sec-2', content_file: 'chapters/ch2.md', word_count: 2800 }],
        },
        {
          id: 'ch-3',
          title: '第三章',
          sort_order: 3,
          display_number: '3',
          word_count: 2500,
          status: 'draft',
          episodeRefs: ['ep-3'],
          sections: [{ id: 'sec-3', content_file: 'chapters/ch3.md', word_count: 2500 }],
        },
      ],
      story_decisions: [
        {
          id: 'dec-1',
          summary: '主角是否隐藏身份',
          status: 'decided',
          episodeId: 'ep-1',
          scopeRef: 'arc-lin',
          linkedEntityIds: ['char-lin'],
        },
      ],
    },
    asset_cards: [
      {
        id: 'char-lin',
        type: 'character',
        name: '林昭',
        locked: false,
        status: 'active',
        relationships: [{ targetId: 'char-su', relationType: 'ally', label: '盟友' }],
        masqueradeIdentities: [
          {
            personaId: 'mask-1',
            knownByCharacterIds: ['char-su'],
            plannedRevealEpisodeRef: 'ep-2',
          },
        ],
      },
      {
        id: 'char-su',
        type: 'character',
        name: '苏砚',
        locked: true,
        status: 'locked',
        relationships: [{ targetId: 'char-lin', relationType: 'ally' }],
      },
      {
        id: 'loc-academy',
        type: 'location',
        name: '白鹿书院',
        status: 'active',
      },
      {
        id: 'org-sect',
        type: 'organization',
        name: '青云宗',
        basics: { headquarters: 'loc-academy' },
      },
    ],
    relationship_graph: {
      nodes: [
        { id: 'node-lin', assetCardId: 'char-lin', label: '林昭' },
        { id: 'node-su', assetCardId: 'char-su', label: '苏砚' },
      ],
      edges: [{ id: 're-1', from: 'node-lin', to: 'node-su', perspectiveCardId: 'char-lin' }],
    },
    scene_graph: {
      lines: [
        {
          id: 'line-main',
          name: '主线',
          phase_ref: 'vol-1',
          thread_ref: 'char-lin',
          convergence_target: 'sc-2',
          visibility: { status: 'hidden-until', target: 'sc-1' },
        },
      ],
      nodes: [
        {
          id: 'sc-1',
          title: '初入书院',
          episodeId: 'ep-1',
          lineTags: ['line-main'],
          assetRefs: ['char-lin', 'loc-academy'],
        },
        {
          id: 'sc-2',
          title: '夜探藏书阁',
          episodeId: 'ep-2',
          lineTags: ['line-main'],
          presentationSpans: [{ episodeId: 'ep-2', pos: 0 }],
          assetRefs: ['char-su'],
        },
      ],
      edges: [{ id: 'se-1', from: 'sc-1', to: 'sc-2' }],
    },
    promise_registry: {
      promises: [
        {
          id: 'pr-1',
          title: '玉佩来历',
          status: 'open',
          resolvedChapter: 'ch-3',
          deadlineEpisodeId: 'ep-3',
          related_asset_ids: ['char-lin'],
          related_promise_ids: ['pr-2'],
        },
        {
          id: 'pr-2',
          title: '师门密令',
          status: 'open',
          related_promise_ids: ['pr-1'],
        },
      ],
      beats: [{ id: 'pb-1', promiseId: 'pr-1', sceneRef: 'sc-1', episodeId: 'ep-1' }],
      arrangements: [{ id: 'pa-1', promiseId: 'pr-1', episodeId: 'ep-1', sceneRef: 'sc-1' }],
      occurrences: [{ id: 'po-1', promiseId: 'pr-1', episodeId: 'ep-1', sceneRef: 'sc-1' }],
    },
    info_release_map: {
      entries: [{ id: 'ir-1', sceneRef: 'sc-1', episodeId: 'ep-1' }],
    },
    growth_curve: [
      {
        character_id: 'char-lin',
        start_state: '谨小慎微',
        turning_points: [{ turning_point: '立誓破局', linked_episode_ids: ['ep-2'] }],
        regressions: [],
        linked_episode_ids: ['ep-1', 'ep-2'],
      },
    ],
    pacing_curve: { points: [{ refId: 'sc-1' }, { refId: 'sc-2' }] },
    emotion_curve: {
      points: [
        { refId: 'sc-1', characters: [{ characterId: 'char-lin' }] },
        { refId: 'sc-2', characters: [{ characterId: 'char-su' }] },
      ],
    },
    arc_registry: {
      beats: [
        { id: 'ab-1', episodeId: 'ep-1', arcRef: 'vol-1', arcKind: 'volume', action: 'advance' },
        { id: 'ab-2', episodeId: 'ep-1', arcRef: 'line-main', arcKind: 'line', action: 'advance' },
        {
          id: 'ab-3',
          episodeId: 'ep-1',
          arcRef: 'growth:char-lin',
          arcKind: 'growth',
          action: 'advance',
        },
      ],
    },
    storyboard: {
      shots: [
        {
          id: 'shot-1',
          source_ref: { module: 'novel', entity_id: 'ch-3' },
          image_url: 'assets/cover.png',
        },
      ],
    },
    video: { clips: [{ id: 'clip-1', shot_id: 'shot-1' }] },
  };
}

function buildComplexAtlas(): AtlasWorkspace {
  const base = buildBootstrapAtlasWorkspace('proj-1', 'author-1', '九州舆图');
  const next = applyAtlasCommand(
    base,
    makeAtlasCommand(
      base,
      {
        operationId: 'op-seed-complex',
        projectId: 'proj-1',
        actor: { id: 'author-1', kind: 'author' },
      },
      [
        {
          op: 'put',
          collection: 'frames',
          id: 'frame-local',
          value: {
            frameId: 'frame-local',
            version: 0,
            domainId: 'domain-main',
            parentFrameId: 'frame-main',
            spaceKind: 'metric',
            unit: 'm',
            precision: '0.1',
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-city',
          value: {
            objectId: 'obj-city',
            version: 0,
            kind: 'settlement',
            title: '白鹿城',
            locationId: 'loc-academy',
            domainId: 'domain-main',
            frameId: 'frame-main',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-academy',
          value: {
            objectId: 'obj-academy',
            version: 0,
            kind: 'building',
            title: '白鹿书院主体',
            domainId: 'domain-main',
            frameId: 'frame-main',
            parentObjectId: 'obj-city',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'floors',
          id: 'floor-1',
          value: {
            floorId: 'floor-1',
            version: 0,
            title: '一楼',
            domainId: 'domain-main',
            frameId: 'frame-main',
            order: 1,
            buildingObjectId: 'obj-academy',
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-hall',
          value: {
            objectId: 'obj-hall',
            version: 0,
            kind: 'room',
            title: '藏书阁大厅',
            domainId: 'domain-main',
            frameId: 'frame-main',
            floorId: 'floor-1',
            parentObjectId: 'obj-academy',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-gate',
          value: {
            objectId: 'obj-gate',
            version: 0,
            kind: 'landmark',
            title: '山脚驿站',
            domainId: 'domain-main',
            frameId: 'frame-main',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'connections',
          id: 'conn-road',
          value: {
            connectionId: 'conn-road',
            version: 0,
            from: { objectId: 'obj-gate' },
            destination: { kind: 'object', objectId: 'obj-hall' },
            direction: 'bidirectional',
            passageKind: 'road',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        {
          op: 'put',
          collection: 'maps',
          id: 'map-floor',
          value: {
            mapId: 'map-floor',
            version: 0,
            title: '书院一层平面图',
            domainId: 'domain-main',
            viewKind: 'floor',
            frameId: 'frame-main',
            floorId: 'floor-1',
            submapLinks: [],
          },
        },
        {
          op: 'put',
          collection: 'maps',
          id: 'map-surviving',
          value: {
            mapId: 'map-surviving',
            version: 0,
            title: '域总览图',
            domainId: 'domain-main',
            viewKind: 'region',
            frameId: 'frame-main',
            submapLinks: [{ objectId: 'obj-city', mapId: 'map-floor' }],
          },
        },
        {
          op: 'put',
          collection: 'layers',
          id: 'layer-floor',
          value: {
            layerId: 'layer-floor',
            version: 0,
            mapId: 'map-floor',
            title: '一楼图层',
            order: 0,
            visible: true,
            locked: false,
          },
        },
        {
          op: 'put',
          collection: 'features',
          id: 'feat-hall',
          value: {
            featureId: 'feat-hall',
            version: 0,
            mapId: 'map-floor',
            layerId: 'layer-floor',
            objectId: 'obj-hall',
            floorId: 'floor-1',
            presentation: { position: { x: 10, y: 20 }, label: '大厅' },
          },
        },
        {
          op: 'put',
          collection: 'bindings',
          id: 'bind-academy',
          value: {
            bindingId: 'bind-academy',
            version: 0,
            objectId: 'obj-academy',
            targetKind: 'setting',
            target: { authority: 'closure:setting', id: 'loc-academy' },
            relationKind: 'represents',
          },
        },
      ],
    ),
  );
  expect(next.receipt.status).toBe('applied');
  return next.workspace;
}

describe('M8 deleteTargetSchema', () => {
  it('覆盖全部 18 种可删除对象类型（含 Wave 8B story_unit）', () => {
    const kinds = [
      'chapter',
      'setting_card',
      'volume',
      'story_unit',
      'episode',
      'scene',
      'storyline',
      'atlas_entity',
      'promise',
      'arc',
      'growth_curve',
      'info_release',
      'story_decision',
      'workbench_draft',
      'deep_inquiry_run',
      'visual_asset',
      'material',
      'project',
    ] as const;
    for (const kind of kinds) {
      expect(deleteTargetSchema.parse({ kind, id: `id-${kind}` }).kind).toBe(kind);
    }
  });
});

describe('M8 analyzeProjectDeleteImpact & applyProjectDeleteCascade', () => {
  it('锁定设定卡阻断删除；解锁确认后执行全跨表级联（含关系网/场景/伏笔/成长弧/马甲/剧本/Atlas绑定）', () => {
    const project = createRichProject();
    const atlas = buildComplexAtlas();

    const blockedReport = analyzeProjectDeleteImpact(project, atlas, {
      kind: 'setting_card',
      id: 'char-su',
    });
    expect(blockedReport.exists).toBe(true);
    expect(blockedReport.blockedReason).toBeTruthy();
    expect(blockedReport.recommendedSoftAction?.action).toBe('archive_instead_of_delete');

    const blockedExec = applyProjectDeleteCascade(
      project,
      { kind: 'setting_card', id: 'char-su' },
      {},
      atlas,
    );
    expect(blockedExec.applied).toBe(false);
    expect(blockedExec.nextProject.asset_cards?.some((c) => c.id === 'char-su')).toBe(true);

    // Prose mention triggers soft archive recommendation even for unlocked card
    const proseMentionReport = analyzeProjectDeleteImpact(
      project,
      atlas,
      { kind: 'setting_card', id: 'char-lin' },
      { proseMentions: [{ chapterId: 'ch-1', mentionCount: 6 }] },
    );
    expect(proseMentionReport.hardNarrativeConflicts.some((c) => c.scope === 'prose')).toBe(true);
    expect(proseMentionReport.recommendedSoftAction?.action).toBe('archive_instead_of_delete');

    // Cascade delete unlocked character char-lin cleanly
    const res = applyProjectDeleteCascade(
      project,
      { kind: 'setting_card', id: 'char-lin' },
      {},
      atlas,
    );
    expect(res.applied).toBe(true);
    expect(res.nextProject.asset_cards?.some((c) => c.id === 'char-lin')).toBe(false);
    expect(
      res.nextProject.relationship_graph?.nodes?.some((n) => n.assetCardId === 'char-lin'),
    ).toBe(false);
    expect(res.nextProject.relationship_graph?.edges).toHaveLength(0);
    expect(res.nextProject.scene_graph?.nodes?.[0].assetRefs).toEqual(['loc-academy']);
    expect(res.nextProject.scene_graph?.lines?.[0].thread_ref).toBeUndefined();
    expect(res.nextProject.episode_outlines?.[0].character_progressions).toEqual([]);
    expect(res.nextProject.growth_curve).toEqual([]);
    expect(res.nextProject.arc_registry?.beats?.some((b) => b.arcRef === 'growth:char-lin')).toBe(
      false,
    );
    expect(res.nextProject.promise_registry?.promises?.[0].related_asset_ids).toEqual([]);
    expect(res.nextProject.emotion_curve?.points?.[0].characters).toEqual([]);
    expect(res.externalCleanupHints.some((h) => h.store === 'sqlite_cognition')).toBe(true);
  });

  it('章节删除策略：末章支持保留/连同集纲回滚；中间章区分清空保号与删章顺移', () => {
    const project = createRichProject();

    // Latest chapter rollback keeping episode
    const latestKeep = applyProjectDeleteCascade(
      project,
      { kind: 'chapter', id: 'ch-3' },
      {
        chapterPolicy: 'rollback_latest_keep_episode',
      },
    );
    expect(latestKeep.applied).toBe(true);
    expect(latestKeep.nextProject.novel?.chapters?.map((c) => c.id)).toEqual(['ch-1', 'ch-2']);
    expect(latestKeep.nextProject.episode_outlines?.some((e) => e.id === 'ep-3')).toBe(true);
    expect(latestKeep.nextProject.promise_registry?.promises?.[0].resolvedChapter).toBeUndefined();
    expect(latestKeep.nextProject.storyboard?.shots?.[0].source_ref).toBeUndefined();

    // Latest chapter rollback WITH episode cascade
    const latestWithEp = applyProjectDeleteCascade(
      project,
      { kind: 'chapter', id: 'ch-3' },
      {
        chapterPolicy: 'rollback_latest_with_episode',
      },
    );
    expect(latestWithEp.applied).toBe(true);
    expect(latestWithEp.nextProject.episode_outlines?.some((e) => e.id === 'ep-3')).toBe(false);
    expect(
      latestWithEp.nextProject.promise_registry?.promises?.[0].deadlineEpisodeId,
    ).toBeUndefined();

    // Intermediate chapter rejected under rollback_latest_* policy
    const wrongPolicy = applyProjectDeleteCascade(
      project,
      { kind: 'chapter', id: 'ch-2' },
      {
        chapterPolicy: 'rollback_latest_keep_episode',
      },
    );
    expect(wrongPolicy.applied).toBe(false);
    expect(wrongPolicy.report.blockedReason).toContain('非末章');

    // Intermediate clear keeps numbering slot & clears prose/summary
    const cleared = applyProjectDeleteCascade(
      project,
      { kind: 'chapter', id: 'ch-2' },
      {
        chapterPolicy: 'intermediate_clear_keep_numbering',
      },
    );
    expect(cleared.applied).toBe(true);
    expect(cleared.nextProject.novel?.chapters).toHaveLength(3);
    const ch2 = cleared.nextProject.novel?.chapters?.find((c) => c.id === 'ch-2');
    expect(ch2?.sort_order).toBe(2);
    expect(ch2?.sections).toEqual([]);
    expect(ch2?.word_count).toBe(0);

    // Intermediate remove shifts subsequent sort_order & display_number
    const shifted = applyProjectDeleteCascade(
      project,
      { kind: 'chapter', id: 'ch-2' },
      {
        chapterPolicy: 'intermediate_remove_shift_numbering',
      },
    );
    expect(shifted.applied).toBe(true);
    expect(shifted.nextProject.novel?.chapters?.map((c) => c.id)).toEqual(['ch-1', 'ch-3']);
    const ch3 = shifted.nextProject.novel?.chapters?.find((c) => c.id === 'ch-3');
    expect(ch3?.sort_order).toBe(2);
    expect(ch3?.display_number).toBe('2');
  });

  it('卷 / 场景 / 故事线 / 伏笔 / 信息释放 / 成长曲线 / 创作决策 / 视觉资产 / 项目级影响与级联', () => {
    const project = createRichProject();

    // Promise delete bypasses arrangement/occurrence trap cleanly and strips mutual links
    const delPromise = applyProjectDeleteCascade(project, { kind: 'promise', id: 'pr-1' });
    expect(delPromise.applied).toBe(true);
    expect(delPromise.nextProject.promise_registry?.promises?.map((p) => p.id)).toEqual(['pr-2']);
    expect(delPromise.nextProject.promise_registry?.promises?.[0].related_promise_ids).toEqual([]);
    expect(delPromise.nextProject.promise_registry?.arrangements).toEqual([]);
    expect(delPromise.nextProject.promise_registry?.occurrences).toEqual([]);
    expect(delPromise.report.recommendedSoftAction?.action).toBe('abandon_or_pause_promise');

    // Scene delete removes edges, line targets, chapter sceneSpanBindings, pacing & emotion points
    const delScene = applyProjectDeleteCascade(project, { kind: 'scene', id: 'sc-1' });
    expect(delScene.applied).toBe(true);
    expect(delScene.nextProject.scene_graph?.nodes?.map((n) => n.id)).toEqual(['sc-2']);
    expect(delScene.nextProject.scene_graph?.edges).toEqual([]);
    expect(delScene.nextProject.scene_graph?.lines?.[0].visibility?.status).toBe('open');
    expect(delScene.nextProject.novel?.chapters?.[0].sceneSpanBindings).toEqual([]);
    expect(delScene.nextProject.info_release_map?.entries).toEqual([]);
    expect(delScene.nextProject.pacing_curve?.points?.map((p) => p.refId)).toEqual(['sc-2']);
    expect(delScene.nextProject.emotion_curve?.points?.map((p) => p.refId)).toEqual(['sc-2']);

    // Volume delete removes phase and reassigns episode_outlines.phase_ref when provided
    const delVolume = applyProjectDeleteCascade(
      project,
      { kind: 'volume', id: 'vol-1' },
      {
        reassignments: { fallbackPhaseId: 'vol-2' },
      },
    );
    expect(delVolume.applied).toBe(true);
    expect(delVolume.nextProject.outline_v2?.phases?.map((p) => p.id)).toEqual(['vol-2']);
    expect(delVolume.nextProject.episode_outlines?.[0].phase_ref).toBe('vol-2');
    expect(delVolume.nextProject.arc_registry?.beats?.some((b) => b.arcRef === 'vol-1')).toBe(
      false,
    );

    // Visual asset clears cover_image & storyboard image_url + emits file cleanup hint
    const delAsset = applyProjectDeleteCascade(project, {
      kind: 'visual_asset',
      id: 'assets/cover.png',
    });
    expect(delAsset.applied).toBe(true);
    expect(delAsset.nextProject.meta?.cover_image).toBeUndefined();
    expect(delAsset.nextProject.storyboard?.shots?.[0].image_url).toBeUndefined();

    // Project delete is blocked without forceHardConflicts
    const blockedProj = applyProjectDeleteCascade(project, { kind: 'project', id: 'proj-1' });
    expect(blockedProj.applied).toBe(false);
    expect(blockedProj.report.blockedReason).toBeTruthy();

    // Dry-run does not mutate or report applied
    const dry = applyProjectDeleteCascade(
      project,
      { kind: 'info_release', id: 'ir-1' },
      { dryRun: true },
    );
    expect(dry.applied).toBe(false);
    expect(dry.dryRun).toBe(true);
    expect(dry.nextProject.info_release_map?.entries).toHaveLength(1);
  });

  it('planAtlasCascadeDeleteDeltas 按严格自底向上拓扑生成删除/解绑增量且通过 applyAtlasCommand + validateAtlasWorkspace', () => {
    const ws = buildComplexAtlas();
    const plan = planAtlasCascadeDeleteDeltas(ws, {
      kind: 'atlas_entity',
      collection: 'objects',
      id: 'obj-city',
    });

    // Surviving map must clean broken submapLinks before/alongside removals; descendants deleted leaf-first
    expect(plan.updatedIds).toContainEqual({ collection: 'maps', id: 'map-surviving' });
    expect(plan.removedIds.some((r) => r.collection === 'objects' && r.id === 'obj-hall')).toBe(
      true,
    );
    expect(plan.removedIds.some((r) => r.collection === 'floors' && r.id === 'floor-1')).toBe(true);
    expect(
      plan.removedIds.some((r) => r.collection === 'connections' && r.id === 'conn-road'),
    ).toBe(true);
    expect(
      plan.removedIds.some((r) => r.collection === 'bindings' && r.id === 'bind-academy'),
    ).toBe(true);

    // Verify strict post-order: children appear strictly before parent objects
    const idxHall = plan.deltas.findIndex((d) => d.collection === 'objects' && d.id === 'obj-hall');
    const idxAcademy = plan.deltas.findIndex(
      (d) => d.collection === 'objects' && d.id === 'obj-academy',
    );
    const idxCity = plan.deltas.findIndex((d) => d.collection === 'objects' && d.id === 'obj-city');
    const idxBind = plan.deltas.findIndex(
      (d) => d.collection === 'bindings' && d.id === 'bind-academy',
    );
    expect(idxBind).toBeLessThan(idxAcademy);
    expect(idxHall).toBeLessThan(idxAcademy);
    expect(idxAcademy).toBeLessThan(idxCity);

    // Apply entire cascade via real applyAtlasCommand and validate final workspace
    const cmd = makeAtlasCommand(
      ws,
      {
        operationId: 'op-cascade-city',
        projectId: 'proj-1',
        actor: { id: 'author-1', kind: 'author' },
      },
      plan.deltas,
      'design_revision',
    );
    const applied = applyAtlasCommand(ws, cmd);
    expect(applied.receipt.status).toBe('applied');
    expect(validateAtlasWorkspace(applied.workspace)).toEqual([]);
    expect(applied.workspace.maps['map-surviving'].submapLinks).toEqual([]);
    expect(applied.workspace.objects['obj-gate']).toBeDefined();
  });

  it('P0-2: 删除地点卡/场景时准确级联清理带 location:/scene: 前缀的规范 closure:atlas-target 绑定且不误伤无关绑定', () => {
    const base = buildComplexAtlas();
    const seeded = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        {
          operationId: 'op-add-prefixed-bindings',
          projectId: 'proj-1',
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'bindings',
            id: 'bind-loc-canonical',
            value: {
              bindingId: 'bind-loc-canonical',
              version: 0,
              objectId: 'obj-city',
              targetKind: 'location',
              target: {
                authority: 'closure:atlas-target',
                id: 'location:loc-academy',
                payload: {
                  kind: 'location',
                  id: 'loc-academy',
                  source: {
                    work: { namespace: 'project', workId: 'w-1', registryId: 'proj-1' },
                    domain: 'creative-field',
                    sourceId: 'asset_cards',
                  },
                },
              },
              relationKind: 'represents',
            },
          },
          {
            op: 'put',
            collection: 'bindings',
            id: 'bind-scene-canonical',
            value: {
              bindingId: 'bind-scene-canonical',
              version: 0,
              objectId: 'obj-hall',
              targetKind: 'scene',
              target: {
                authority: 'closure:atlas-target',
                id: 'scene:sc-1',
                payload: {
                  kind: 'scene',
                  id: 'sc-1',
                  source: {
                    work: { namespace: 'project', workId: 'w-1', registryId: 'proj-1' },
                    domain: 'creative-field',
                    sourceId: 'scene_graph',
                  },
                },
              },
              relationKind: 'occurs_in',
            },
          },
          {
            op: 'put',
            collection: 'bindings',
            id: 'bind-scene-same-bare-as-loc',
            value: {
              bindingId: 'bind-scene-same-bare-as-loc',
              version: 0,
              objectId: 'obj-gate',
              targetKind: 'scene',
              target: {
                authority: 'closure:atlas-target',
                id: 'scene:loc-academy',
                payload: {
                  kind: 'scene',
                  id: 'loc-academy',
                  source: {
                    work: { namespace: 'project', workId: 'w-1', registryId: 'proj-1' },
                    domain: 'creative-field',
                    sourceId: 'scene_graph',
                  },
                },
              },
              relationKind: 'occurs_in',
            },
          },
        ],
        'design_revision',
      ),
    );
    expect(seeded.receipt.status).toBe('applied');

    // Deleting location setting_card cleans BOTH canonical location:loc-academy AND legacy setting loc-academy,
    // clears obj-city.locationId, and preserves scene:loc-academy + scene:sc-1.
    const locPlan = planAtlasCascadeDeleteDeltas(seeded.workspace, {
      kind: 'setting_card',
      id: 'loc-academy',
    });
    expect(locPlan.removedIds).toContainEqual({ collection: 'bindings', id: 'bind-loc-canonical' });
    expect(locPlan.removedIds).toContainEqual({ collection: 'bindings', id: 'bind-academy' });
    expect(locPlan.removedIds).not.toContainEqual({
      collection: 'bindings',
      id: 'bind-scene-same-bare-as-loc',
    });
    expect(locPlan.removedIds).not.toContainEqual({
      collection: 'bindings',
      id: 'bind-scene-canonical',
    });
    expect(locPlan.updatedIds).toContainEqual({ collection: 'objects', id: 'obj-city' });

    const appliedLoc = applyAtlasCommand(
      seeded.workspace,
      makeAtlasCommand(
        seeded.workspace,
        {
          operationId: 'op-del-loc-card',
          projectId: 'proj-1',
          actor: { id: 'author-1', kind: 'author' },
        },
        locPlan.deltas,
        'design_revision',
      ),
    );
    expect(appliedLoc.receipt.status).toBe('applied');
    expect(validateAtlasWorkspace(appliedLoc.workspace)).toEqual([]);
    expect(appliedLoc.workspace.bindings['bind-loc-canonical']).toBeUndefined();
    expect(appliedLoc.workspace.bindings['bind-academy']).toBeUndefined();
    expect(appliedLoc.workspace.bindings['bind-scene-same-bare-as-loc']).toBeDefined();
    expect(appliedLoc.workspace.bindings['bind-scene-canonical']).toBeDefined();

    // Deleting scene sc-1 cleans canonical scene:sc-1 binding cleanly.
    const scenePlan = planAtlasCascadeDeleteDeltas(appliedLoc.workspace, {
      kind: 'scene',
      id: 'sc-1',
    });
    expect(scenePlan.removedIds).toEqual([{ collection: 'bindings', id: 'bind-scene-canonical' }]);
    const appliedScene = applyAtlasCommand(
      appliedLoc.workspace,
      makeAtlasCommand(
        appliedLoc.workspace,
        {
          operationId: 'op-del-scene',
          projectId: 'proj-1',
          actor: { id: 'author-1', kind: 'author' },
        },
        scenePlan.deltas,
        'design_revision',
      ),
    );
    expect(appliedScene.receipt.status).toBe('applied');
    expect(validateAtlasWorkspace(appliedScene.workspace)).toEqual([]);
    expect(appliedScene.workspace.bindings['bind-scene-canonical']).toBeUndefined();
    expect(appliedScene.workspace.bindings['bind-scene-same-bare-as-loc']).toBeDefined();
  });
});

describe('M3 buildBootstrapAtlasWorkspace & 扩展 story-change 描述符', () => {
  it('buildBootstrapAtlasWorkspace 产出立即可用且通过 validateAtlasWorkspace 校验的工作区', () => {
    const ws = buildBootstrapAtlasWorkspace('proj-boot', 'author-boot', '开荒卷世界图');
    expect(validateAtlasWorkspace(ws)).toEqual([]);
    expect(ws.revision).toBe(1);
    expect(Object.keys(ws.domains)).toEqual(['domain-main']);
    expect(Object.keys(ws.frames)).toEqual(['frame-main']);
    expect(Object.keys(ws.maps)).toEqual(['map-main']);
    expect(Object.keys(ws.layers)).toEqual(['layer-base']);
  });

  it('扩展 story-change 描述符编译为 StoryPatch[] 并通过 applyAtlasCommand story_change 校验且不破坏旧 AtlasSyncEditParams', () => {
    const ws = buildComplexAtlas();
    const obj = ws.objects['obj-city'];
    const conn = ws.connections['conn-road'];

    const objDescriptor = atlasStoryChangeDescriptorSchema.parse({
      kind: 'update_object_state',
      objectId: 'obj-city',
      expectedVersion: obj.version,
      state: 'besieged',
      properties: { threatLevel: { after: 3 } },
    });
    const sealDescriptor = atlasStoryChangeDescriptorSchema.parse({
      kind: 'destroy_or_seal',
      targetCollection: 'connections',
      targetId: 'conn-road',
      expectedVersion: conn.version,
      mode: 'seal',
    });

    const patches = [
      ...buildStoryPatchesFromDescriptor(ws, objDescriptor),
      ...buildStoryPatchesFromDescriptor(ws, sealDescriptor),
    ];
    expect(patches).toHaveLength(2);

    const allowStoryPolicy: CommandPolicy = { check: () => [] };
    const result = applyAtlasCommand(
      ws,
      {
        operationId: 'op-story-change-1',
        projectId: 'proj-1',
        baseRevision: ws.revision,
        actor: { id: 'author-1', kind: 'author' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        eventRef: { authority: 'closure:episode', id: 'ep-2' },
        qualificationRef: { authority: 'closure:time', id: 't-2' },
        storyPatches: patches,
      },
      allowStoryPolicy,
    );
    expect(result.receipt.status).toBe('applied');

    // Backward-compat check: legacy AtlasSyncEditParams still validates cleanly
    const legacy = atlasSyncEditParamsSchema.parse({
      intent: 'design_revision',
      baseRevision: 1,
      preconditions: [{ collection: 'objects', id: 'obj-city', version: 0 }],
      deltas: [{ op: 'put', collection: 'objects', id: 'obj-city', value: { title: 'x' } }],
    });
    expect(atlasSyncExtendedEditParamsSchema.parse(legacy).intent).toBe('design_revision');
  });
});

describe('Wave 8B Batch 8B.2 — SafeDelete Atlas 全级联契约', () => {
  it('删地点卡同步清理 outline_v2.phases[].map_location_refs、spatial_anchor、story_units[].spatial_trajectory 及 Atlas locationId/bindings', () => {
    const project = createRichProject();
    project.outline_v2 = {
      phases: [
        {
          id: 'vol-1',
          title: '第一卷',
          map_location_refs: ['loc-academy', 'loc-other'],
          spatial_anchor: {
            primaryDomainId: 'domain-main',
            primaryRegionObjectId: 'loc-academy',
          },
          story_units: [
            {
              id: 'unit-1',
              title: '潜入书院',
              spatial_trajectory: {
                originObjectId: 'loc-academy',
                waypointObjectIds: ['loc-academy', 'obj-gate'],
                destinationObjectId: 'loc-academy',
              },
            },
          ],
        },
      ],
      story_units: [
        {
          id: 'unit-root',
          phase_ref: 'vol-1',
          title: '根级远征',
          spatial_trajectory: {
            originObjectId: 'location:loc-academy',
          },
        },
      ],
    };

    const atlas = buildComplexAtlas();
    const report = analyzeProjectDeleteImpact(project, atlas, {
      kind: 'setting_card',
      id: 'loc-academy',
    });
    expect(
      report.autoCleanableRefs.some((r) => r.path === 'outline_v2.phases.vol-1.map_location_refs'),
    ).toBe(true);
    expect(
      report.autoCleanableRefs.some(
        (r) => r.path === 'outline_v2.phases.vol-1.story_units.unit-1.spatial_trajectory',
      ),
    ).toBe(true);
    expect(
      report.autoCleanableRefs.some(
        (r) => r.path === 'outline_v2.story_units.unit-root.spatial_trajectory',
      ),
    ).toBe(true);
    expect(report.atlasCascadePlan?.removedIds).toContainEqual({
      collection: 'bindings',
      id: 'bind-academy',
    });
    expect(report.atlasCascadePlan?.updatedIds).toContainEqual({
      collection: 'objects',
      id: 'obj-city',
    });

    const exec = applyProjectDeleteCascade(
      project,
      { kind: 'setting_card', id: 'loc-academy' },
      {},
      atlas,
    );
    expect(exec.applied).toBe(true);
    expect(exec.nextProject.outline_v2?.phases?.[0]?.map_location_refs).toEqual(['loc-other']);
    expect(
      exec.nextProject.outline_v2?.phases?.[0]?.spatial_anchor?.primaryRegionObjectId,
    ).toBeUndefined();
    expect(exec.nextProject.outline_v2?.phases?.[0]?.story_units?.[0]?.spatial_trajectory).toEqual({
      waypointObjectIds: ['obj-gate'],
    });
    expect(exec.nextProject.outline_v2?.story_units?.[0]?.spatial_trajectory).toBeUndefined();
  });

  it('删分卷(volume)与小故事单元(story_unit)仅扫描并级联清理挂载其上的 plan/candidate 图谱元素，不误伤 adopted 元素', () => {
    const project = createRichProject();
    project.outline_v2 = {
      phases: [
        {
          id: 'vol-1',
          title: '第一卷',
          story_units: [
            { id: 'unit-a', title: '单元A' },
            { id: 'unit-b', title: '单元B', supplies_prerequisite_for: ['unit-a'] },
          ],
        },
        { id: 'vol-2', title: '第二卷' },
      ],
    };

    const base = buildComplexAtlas();
    const allowPlanPolicy: CommandPolicy = { check: () => [] };
    const seededPlan = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        {
          operationId: 'op-seed-plan',
          projectId: 'proj-1',
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-plan-vol1',
            value: {
              objectId: 'obj-plan-vol1',
              version: 0,
              kind: 'landmark',
              title: '第一卷规划遗迹',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [{ authority: 'closure:phase', id: 'phase:vol-1' }],
              adoption: 'plan',
            },
          },
          {
            op: 'put',
            collection: 'connections',
            id: 'conn-plan-vol1',
            value: {
              connectionId: 'conn-plan-vol1',
              version: 0,
              from: { objectId: 'obj-gate' },
              destination: { kind: 'object', objectId: 'obj-plan-vol1' },
              direction: 'bidirectional',
              passageKind: 'path',
              sourceRefs: [{ authority: 'closure:phase', id: 'vol-1' }],
              adoption: 'plan',
            },
          },
        ],
        'plan',
      ),
      allowPlanPolicy,
    );
    expect(seededPlan.receipt.status).toBe('applied');

    const seededCand = applyAtlasCommand(
      seededPlan.workspace,
      makeAtlasCommand(
        seededPlan.workspace,
        {
          operationId: 'op-seed-cand',
          projectId: 'proj-1',
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-cand-unita',
            value: {
              objectId: 'obj-cand-unita',
              version: 0,
              kind: 'landmark',
              title: '单元A候选营地',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [{ authority: 'closure:story-unit', id: 'story_unit:unit-a' }],
              adoption: 'candidate',
            },
          },
        ],
        'candidate',
      ),
      allowPlanPolicy,
    );
    expect(seededCand.receipt.status).toBe('applied');

    // 1. Delete story_unit unit-a: removes ONLY obj-cand-unita, preserves obj-plan-vol1 & adopted obj-city/obj-gate
    const unitRes = applyProjectDeleteCascade(
      project,
      { kind: 'story_unit', id: 'unit-a' },
      {},
      seededCand.workspace,
    );
    expect(unitRes.applied).toBe(true);
    expect(unitRes.nextProject.outline_v2?.phases?.[0]?.story_units?.map((u) => u.id)).toEqual([
      'unit-b',
    ]);
    expect(
      unitRes.nextProject.outline_v2?.phases?.[0]?.story_units?.[0]?.supplies_prerequisite_for,
    ).toEqual([]);
    expect(unitRes.report.atlasCascadePlan?.removedIds).toEqual([
      { collection: 'objects', id: 'obj-cand-unita' },
    ]);

    // 2. Delete volume vol-1: sweeps BOTH vol-1 plan elements AND owned unit-a candidate element, never adopted!
    const volReport = analyzeProjectDeleteImpact(project, seededCand.workspace, {
      kind: 'volume',
      id: 'vol-1',
    });
    expect(volReport.atlasCascadePlan?.removedIds).toContainEqual({
      collection: 'objects',
      id: 'obj-plan-vol1',
    });
    expect(volReport.atlasCascadePlan?.removedIds).toContainEqual({
      collection: 'connections',
      id: 'conn-plan-vol1',
    });
    expect(volReport.atlasCascadePlan?.removedIds).toContainEqual({
      collection: 'objects',
      id: 'obj-cand-unita',
    });
    expect(
      volReport.atlasCascadePlan?.removedIds.some(
        (r) => r.id === 'obj-city' || r.id === 'obj-gate',
      ),
    ).toBe(false);

    // Execute planned Atlas deltas and confirm FK validity
    const applyVolAtlas = applyAtlasCommand(
      seededCand.workspace,
      makeAtlasCommand(
        seededCand.workspace,
        {
          operationId: 'op-apply-vol-del',
          projectId: 'proj-1',
          actor: { id: 'author-1', kind: 'author' },
        },
        volReport.atlasCascadePlan!.deltas,
        'design_revision',
      ),
    );
    expect(applyVolAtlas.receipt.status).toBe('applied');
    expect(validateAtlasWorkspace(applyVolAtlas.workspace)).toEqual([]);
    expect(applyVolAtlas.workspace.objects['obj-city']).toBeDefined();
    expect(applyVolAtlas.workspace.objects['obj-plan-vol1']).toBeUndefined();
    expect(applyVolAtlas.workspace.objects['obj-cand-unita']).toBeUndefined();
  });

  it('删视觉资产同步清理 maps/assets 引用、底图 baseImageRef 与地标 visualAssetId 弱引用', () => {
    const base = buildComplexAtlas();
    const seeded = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        {
          operationId: 'op-seed-visual',
          projectId: 'proj-1',
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'assets',
            id: 'fileasset-map01',
            value: {
              assetId: 'fileasset-map01',
              version: 0,
              relativePath: 'assets/fileasset-map01.png',
              mediaType: 'image/png',
              contentDigest: 'a'.repeat(64),
              byteSize: 1024,
              origin: 'image-studio',
            },
          },
          {
            op: 'put',
            collection: 'maps',
            id: 'map-main',
            value: {
              ...base.maps['map-main']!,
              baseImageRef: 'fileasset-map01',
              baseImagePlacement: {
                schemaVersion: 1,
                frameId: 'frame-main',
                origin: { x: 0, y: 0 },
                xAxis: { x: 100, y: 0 },
                yAxis: { x: 0, y: 100 },
              },
            },
          },
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-gate',
            value: {
              ...base.objects['obj-gate']!,
              properties: { visualAssetId: 'maps/assets/fileasset-map01.png', note: 'keep-me' },
            },
          },
        ],
        'design_revision',
      ),
    );
    expect(seeded.receipt.status).toBe('applied');

    const report = analyzeProjectDeleteImpact(createRichProject(), seeded.workspace, {
      kind: 'visual_asset',
      id: 'maps/assets/fileasset-map01.png',
    });
    expect(report.exists).toBe(true);
    expect(report.atlasCascadePlan?.removedIds).toContainEqual({
      collection: 'assets',
      id: 'fileasset-map01',
    });
    expect(report.atlasCascadePlan?.updatedIds).toContainEqual({
      collection: 'maps',
      id: 'map-main',
    });
    expect(report.atlasCascadePlan?.updatedIds).toContainEqual({
      collection: 'objects',
      id: 'obj-gate',
    });

    const applied = applyAtlasCommand(
      seeded.workspace,
      makeAtlasCommand(
        seeded.workspace,
        {
          operationId: 'op-del-visual',
          projectId: 'proj-1',
          actor: { id: 'author-1', kind: 'author' },
        },
        report.atlasCascadePlan!.deltas,
        'design_revision',
      ),
    );
    expect(applied.receipt.status).toBe('applied');
    expect(validateAtlasWorkspace(applied.workspace)).toEqual([]);
    expect(applied.workspace.assets['fileasset-map01']).toBeUndefined();
    expect(applied.workspace.maps['map-main']?.baseImageRef).toBeUndefined();
    expect(applied.workspace.maps['map-main']?.baseImagePlacement).toBeUndefined();
    expect(applied.workspace.objects['obj-gate']?.properties).toEqual({ note: 'keep-me' });
  });
});
