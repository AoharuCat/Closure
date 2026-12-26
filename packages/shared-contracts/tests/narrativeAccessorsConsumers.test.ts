import { describe, expect, it } from 'vitest';
import {
  analyzeFiveFamilyPlotLines,
  findDanglingSceneRefs,
  isSceneInEpisode,
  sceneGraphSchema,
  sceneNodeSchema,
  UNSCHEDULED_CHAPTER_SENTINEL,
} from '../src/index';
import {
  analyzeProjectDeleteImpact,
  applyProjectDeleteCascade,
} from '../src/contracts/safe-delete';
import {
  computeSpatialContinuityIssuesPure,
  syncSpatialFogWithPromisesAndInfoRelease,
} from '../src/atlas/spatial-plot-alignment';
import { buildBootstrapAtlasWorkspace, type AtlasWorkspace } from '../src/atlas';

function makeEmptyAtlas(): AtlasWorkspace {
  const base = buildBootstrapAtlasWorkspace('proj-test', 'author-1', '主世界');
  return {
    ...base,
    objects: {
      'obj-secret': {
        objectId: 'obj-secret',
        version: 0,
        domainId: 'domain-main',
        frameId: 'frame-main',
        geometry: { type: 'point', point: { x: 0, y: 0 } },
        kind: 'landmark',
        title: '密室',
        sourceRefs: [],
        adoption: 'adopted',
        authored: true,
        extensions: [
          {
            namespace: 'closure:spatial-fog',
            schemaVersion: 1,
            payload: {
              defaultVisibility: 'secret_author_only',
              linkedPromiseId: 'p-secret',
            },
          },
        ],
      },
    },
  };
}

describe('Single-source consumer regressions', () => {
  it('analyzeFiveFamilyPlotLines includes chapter 0 nodes and skips unscheduled/sentinel nodes', () => {
    const graph = sceneGraphSchema.parse({
      lines: [
        {
          id: 'l_pre',
          name: '前提线',
          topology_role: 'converging',
          line_family: 'prerequisite',
          supplies_prerequisite_for: ['l_main'],
        },
        {
          id: 'l_main',
          name: '主线',
          topology_role: 'converging',
          line_family: 'continuous',
          is_main_thread: true,
        },
      ],
      nodes: [
        {
          id: 's_ch0',
          lineTags: ['l_pre'],
          storyTime: 10,
          presentationOrder: { chapter: 0, pos: 0 },
        },
        {
          id: 's_ch1',
          lineTags: ['l_main'],
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
        },
        {
          id: 's_unsched',
          lineTags: ['l_pre'],
          storyTime: 99,
          presentationOrder: { chapter: UNSCHEDULED_CHAPTER_SENTINEL, pos: 0 },
          placement: { status: 'unscheduled' },
        },
      ],
      edges: [],
    });

    const report = analyzeFiveFamilyPlotLines({ graph });
    expect(report.issues.filter((i) => i.code === 'prerequisite_delivered_too_late')).toEqual([]);
    expect(report.stats.lineCountByFamily.prerequisite).toBe(1);
    expect(report.stats.lineCountByFamily.continuous).toBe(1);

    const lateGraph = sceneGraphSchema.parse({
      ...graph,
      nodes: [
        {
          id: 's_ch2',
          lineTags: ['l_pre'],
          storyTime: 1,
          presentationOrder: { chapter: 2, pos: 0 },
        },
        {
          id: 's_ch0_main',
          lineTags: ['l_main'],
          storyTime: 10,
          presentationOrder: { chapter: 0, pos: 0 },
        },
      ],
    });
    const lateReport = analyzeFiveFamilyPlotLines({ graph: lateGraph });
    expect(lateReport.issues.some((i) => i.code === 'prerequisite_delivered_too_late')).toBe(true);
  });

  it('findDanglingSceneRefs allows valid chapter-plan anchors and catches dangling milestone sceneIds', () => {
    const graph = sceneGraphSchema.parse({
      nodes: [{ id: 's1', lineTags: [], storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } }],
      edges: [],
      lines: [],
    });

    expect(
      findDanglingSceneRefs({
        sceneGraph: graph,
        infoRelease: { entries: [{ id: 'ir-1', sceneRef: 'chapter-plan:ep-1' }] },
      }),
    ).toEqual([]);

    expect(
      findDanglingSceneRefs({
        sceneGraph: graph,
        episodes: [{ id: 'ep-1', index: 0 }],
        infoRelease: {
          entries: [
            { id: 'ir-ok', sceneRef: 'chapter-plan:ep-1' },
            { id: 'ir-bad', sceneRef: 'chapter-plan:ep-missing' },
            { id: 'ir-empty', sceneRef: 'chapter-plan:' },
          ],
        },
        promiseLedger: {
          promises: [
            {
              id: 'p1',
              milestones: [
                { id: 'ms-ok', track: 'planned', beat: 'plant', sceneId: 's1' },
                { id: 'ms-bad', track: 'planned', beat: 'payoff', sceneId: 'ghost-scene' },
              ],
            },
          ],
        },
      }).map((d) => ({ ownerHint: d.ownerHint, refId: d.refId })),
    ).toEqual([
      { ownerHint: 'ir-bad', refId: 'chapter-plan:ep-missing' },
      { ownerHint: 'ir-empty', refId: 'chapter-plan:' },
      { ownerHint: 'ms-bad', refId: 'ghost-scene' },
    ]);
  });

  it('isSceneInEpisode respects placement precedence over legacy episodeId and presentationOrder', () => {
    const scheduledNode = sceneNodeSchema.parse({
      id: 'sc-placed',
      lineTags: [],
      storyTime: 0,
      episodeId: 'ep-legacy',
      presentationOrder: { chapter: 0, pos: 0 },
      placement: { status: 'scheduled', episodeIds: ['ep-new'], span: 'single' },
    });
    expect(isSceneInEpisode(scheduledNode, 'ep-new')).toBe(true);
    expect(isSceneInEpisode(scheduledNode, 'ep-legacy')).toBe(false);

    const unscheduledNode = sceneNodeSchema.parse({
      ...scheduledNode,
      placement: { status: 'unscheduled' },
    });
    expect(
      isSceneInEpisode(unscheduledNode, 'ep-new', { episodes: [{ id: 'ep-new', index: 0 }] }),
    ).toBe(false);
  });

  it('safe-delete scans and strips placement, locationIds, and promise milestones', () => {
    const project = {
      meta: { version: 1 },
      asset_cards: [{ id: 'loc-1', name: '北门', type: 'location' }],
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第一章' },
        { id: 'ep-2', index: 1, title: '第二章' },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'sc-1',
            title: '北门暗谈',
            placement: {
              status: 'scheduled' as const,
              episodeIds: ['ep-1'],
              span: 'single' as const,
            },
            locationIds: ['loc-1'],
            location_refs: ['loc-1'],
          },
        ],
      },
      promise_registry: {
        promises: [
          {
            id: 'p-1',
            title: '旧钥',
            milestones: [
              {
                id: 'ms-1',
                track: 'manuscript_verified',
                beat: 'plant',
                episodeId: 'ep-1',
                sceneId: 'sc-1',
              },
            ],
          },
        ],
      },
    };

    const cardImpact = analyzeProjectDeleteImpact(project, null, {
      kind: 'setting_card',
      id: 'loc-1',
    });
    expect(
      cardImpact.autoCleanableRefs.some((r) => r.path === 'scene_graph.nodes.sc-1.locationIds'),
    ).toBe(true);
    const cardApplied = applyProjectDeleteCascade(project, { kind: 'setting_card', id: 'loc-1' });
    expect(cardApplied.nextProject.scene_graph?.nodes?.[0]?.locationIds).toEqual([]);
    expect(cardApplied.nextProject.scene_graph?.nodes?.[0]?.location_refs).toEqual([]);

    const sceneImpact = analyzeProjectDeleteImpact(project, null, { kind: 'scene', id: 'sc-1' });
    expect(
      sceneImpact.hardNarrativeConflicts.some(
        (r) => r.path === 'promise_registry.promises.p-1.milestones.ms-1',
      ),
    ).toBe(true);

    const epImpact = analyzeProjectDeleteImpact(project, null, { kind: 'episode', id: 'ep-1' });
    expect(epImpact.autoCleanableRefs.some((r) => r.path === 'scene_graph.nodes.sc-1')).toBe(true);
    const epApplied = applyProjectDeleteCascade(project, { kind: 'episode', id: 'ep-1' });
    expect(epApplied.nextProject.scene_graph?.nodes?.[0]?.placement).toEqual({
      status: 'unscheduled',
    });
    expect(epApplied.nextProject.promise_registry?.promises?.[0]?.milestones).toEqual([]);
  });

  it('spatial-plot-alignment reads locationIds, placement, and milestone payoffs', () => {
    const workspace = makeEmptyAtlas();
    const leaked = computeSpatialContinuityIssuesPure({
      workspace,
      sceneGraph: {
        nodes: [
          {
            id: 'sc-leak',
            storyTime: 1,
            locationIds: ['obj-secret'],
            placement: { status: 'scheduled', episodeIds: ['ep-1'], span: 'single' },
          },
        ],
      },
      episodes: [{ id: 'ep-1', chapterOrdinal: 1 }],
      promiseRegistry: {
        promises: [{ id: 'p-secret', title: '密室真相', status: 'open' }],
      },
    });
    expect(leaked.some((i) => i.issueCode === 'spatial-secret-leak')).toBe(true);

    const unlocked = computeSpatialContinuityIssuesPure({
      workspace,
      sceneGraph: {
        nodes: [
          {
            id: 'sc-leak',
            storyTime: 1,
            locationIds: ['obj-secret'],
            placement: { status: 'scheduled', episodeIds: ['ep-1'], span: 'single' },
          },
        ],
      },
      episodes: [{ id: 'ep-1', chapterOrdinal: 1 }],
      promiseRegistry: {
        promises: [
          {
            id: 'p-secret',
            title: '密室真相',
            status: 'fulfilled',
            milestones: [
              { id: 'ms-pay', track: 'manuscript_verified', beat: 'payoff', sceneId: 'sc-leak' },
            ],
          },
        ],
      },
    });
    expect(unlocked.some((i) => i.issueCode === 'spatial-secret-leak')).toBe(false);

    const contradictsIgnored = syncSpatialFogWithPromisesAndInfoRelease({
      workspace,
      episodeOrderMap: { 'ep-2': 2, 'ep-10': 10 },
      promiseRegistry: {
        promises: [{ id: 'p-secret', title: '密室真相', status: 'open' }],
        occurrences: [
          {
            id: 'occ-bad',
            promiseId: 'p-secret',
            episodeId: 'ep-2',
            kind: 'payoff',
            semanticClaim: { conclusion: 'contradicts' },
          },
          {
            id: 'occ-ok',
            promiseId: 'p-secret',
            episodeId: 'ep-10',
            kind: 'payoff',
            semanticClaim: { conclusion: 'fulfills' },
          },
        ],
      },
    });
    expect(contradictsIgnored.fogBindings[0]?.readerUnlockedAtEpisodeId).toBe('ep-10');
  });
});
