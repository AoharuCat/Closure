import { describe, expect, it } from 'vitest';
import {
  computeChapterSceneWindow,
  detectStoryTimeDrift,
  type SceneGraph,
  type SceneNode,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { applyEpistemicAdmissionGateToWrites } from '../src/nodes/epistemicAdmissionBridge';
import { createStoryTimeDriftNode } from '../src/nodes/storytime-drift-node';
import { worldExtractionPromptVariables } from '../src/nodes/world-extractor-node';
import {
  mergeWorldEvents,
  type ExtractedPatch,
  type PerAxisEvents,
} from '../src/nodes/world-state-merge';

const makeRun = (artifacts: Record<string, unknown>): RunSnapshot => ({
  runId: 'run-epistemic-storytime-regression',
  status: 'running',
  currentNodeId: null,
  projectPath: '/test/project',
  completedNodes: [],
  pendingNodes: [],
  artifacts,
  review: null,
  archive: null,
  delivery: null,
  feedback: null,
});

const makeScene = (
  id: string,
  storyTime: number,
  episodeId: string,
  extra?: Partial<SceneNode>,
): SceneNode => ({
  id,
  storyTime,
  presentationOrder: { chapter: 2, pos: 0 },
  role: 'conflict',
  lineTags: [],
  episodeId,
  ...extra,
});

const charCard = (
  id: string,
  name: string,
  subjectId: string,
  extra?: Record<string, unknown>,
) => ({
  id,
  type: 'character',
  name,
  entityIdentity: { subjectId, aliases: [] },
  ...extra,
});

const cogPatch = (
  subjectId: string,
  path: string,
  value: string,
  grounding: string,
  epistemicMeta: ExtractedPatch['epistemicMeta'],
): ExtractedPatch => ({
  subjectId,
  path,
  op: 'replace',
  value,
  axis: 'cognitive',
  evidenceSceneId: 'sc-2-1',
  grounding,
  epistemicMeta,
});

const CH02_PROSE = [
  '督察官贝娅塔·诺瓦克将盖着红印的调令拍在长桌上，目光扫过在场三人：“第47中队必须在十四天六小时内完成损耗补齐，否则整编解散。”',
  '伊蕾娜垂眼接过四号体检表，指尖停在右下角那道被刀片刮擦出毛边的纸纤维上，原本的74.0%字迹下隐约透出更深的压痕。',
  '她又扫了一眼装订线旁的旧墨渍，立刻意识到这份档案在移交督察官前就被人动过手脚，且篡改者正是经手医务室的内部人员。',
  '窗外风雪呼啸，远在三百公里外后方指挥部的格雷戈尔对此一无所知。',
].join('\n');

describe('epistemic admission gate: Ch02 onstage HEARSAY & same-chapter INFERRED regression', () => {
  it('admits onstage speaker HEARSAY (newly-arrived Beata ultimatum) and grounded same-chapter INFERRED suspicion chain without explicit card abilities', () => {
    const orderMeta = {
      acquisitionTier: 'HEARSAY' as const,
      sourceSubjectId: 'character:beata-nowak',
      targetFactKey: 'squadron-47-14d6h-attrition-order',
    };
    const perAxis: PerAxisEvents = {
      physical: {
        storyTime: 2,
        title: '督察官抵达指挥室',
        subjects: [
          { id: 'character:beata-nowak', type: 'character', sourceCardId: 'card_beata' },
          { id: 'character:irena', type: 'character', sourceCardId: 'card_irena' },
        ],
        patches: [
          {
            subjectId: 'character:beata-nowak',
            path: '/location',
            op: 'replace',
            value: 'sc-2-1',
            axis: 'physical',
            evidenceSceneId: 'sc-2-1',
          },
          {
            subjectId: 'character:irena',
            path: '/items/form-4-abraded-corner',
            op: 'replace',
            value: true,
            axis: 'physical',
            evidenceSceneId: 'sc-2-1',
          },
        ],
      },
      cognitive: {
        storyTime: 2,
        title: '十四天通牒与四号表疑云',
        subjects: [
          { id: 'character:beata-nowak', type: 'character', sourceCardId: 'card_beata' },
          { id: 'character:irena', type: 'character', sourceCardId: 'card_irena' },
          { id: 'character:wanda', type: 'character', sourceCardId: 'card_wanda' },
          { id: 'group:squadron-47', type: 'group' },
        ],
        patches: [
          cogPatch(
            'character:irena',
            '/knows/squadron-47-14d6h-attrition-order',
            '14天6小时内补齐损耗否则整编解散',
            '第47中队必须在十四天六小时内完成损耗补齐，否则整编解散。',
            orderMeta,
          ),
          cogPatch(
            'character:wanda',
            '/knows/squadron-47-14d6h-attrition-order',
            '14天6小时内补齐损耗否则整编解散',
            '督察官贝娅塔·诺瓦克将盖着红印的调令拍在长桌上……十四天六小时内完成损耗补齐',
            orderMeta,
          ),
          cogPatch(
            'group:squadron-47',
            '/knows/squadron-47-14d6h-attrition-order',
            '14天6小时内补齐损耗',
            '第47中队必须在十四天六小时内完成损耗补齐',
            orderMeta,
          ),
          cogPatch(
            'character:irena',
            '/suspects/form-4-74pct-scraped',
            '四号体检表74.0%数据曾被刀片刮改',
            '指尖停在右下角那道被刀片刮擦出毛边的纸纤维上，原本的74.0%字迹下隐约透出更深的压痕。',
            {
              acquisitionTier: 'INFERRED',
              requiresAbilities: ['魔导损耗核算', '档案审查'],
              noticedCue: '四号体检表右下角纸纤维有刀片刮擦毛边与深压痕',
              basisFactIds: ['irena-form-4-corner-abraded-fiber'],
            },
          ),
          cogPatch(
            'character:irena',
            '/suspects/archive-tampered-pre-inspection',
            '档案在移交督察官前被内部篡改',
            '这份档案在移交督察官前就被人动过手脚，且篡改者正是经手医务室的内部人员。',
            {
              acquisitionTier: 'INFERRED',
              requiresAbilities: ['档案审查'],
              noticedCue: '装订线旁的旧墨渍与刮改压痕并存',
              basisFactIds: ['form-4-74pct-scraped'],
            },
          ),
          cogPatch(
            'character:irena',
            '/suspects/medical-insider-complicity',
            '经手医务室的内部人员参与伪造',
            '篡改者正是经手医务室的内部人员。',
            { acquisitionTier: 'INFERRED', basisFactIds: ['archive-tampered-pre-inspection'] },
          ),
          cogPatch(
            'character:irena',
            '/suspects/form-4-physical-tamper-link',
            '实物刮痕与损耗指标直接关联',
            '指尖停在右下角那道被刀片刮擦出毛边的纸纤维上',
            { acquisitionTier: 'INFERRED', basisFactIds: ['items/form-4-abraded-corner'] },
          ),
        ],
      },
    };

    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-2' },
      'draft.initial': { text: CH02_PROSE },
      'world_events.cognitive': perAxis.cognitive,
      asset_cards: [
        charCard('card_beata', '贝娅塔·诺瓦克', 'character:beata-nowak', {
          basics: { occupation: '督察官' },
        }),
        charCard('card_irena', '伊蕾娜', 'character:irena', { basics: { occupation: '中队长' } }),
        charCard('card_wanda', '旺达', 'character:wanda', { basics: { occupation: '副官' } }),
      ],
      scene_graph: {
        nodes: [
          makeScene('sc-2-1', 3, 'ep-2', {
            assetRefs: ['card_beata', 'card_irena', 'card_wanda'],
            literaryTime: { tier: 1, dayOffset: 2, rawLabel: '第2日冬夜', orderKey: 200 },
          }),
        ],
        edges: [],
        lines: [],
      },
      cognition_snapshot: { characters: [] },
    });

    const writes = mergeWorldEvents(perAxis, 'ep-2');
    const { audit } = applyEpistemicAdmissionGateToWrites({ run, writes, episodeId: 'ep-2' });
    expect(audit.evaluatedCount).toBe(7);
    expect(audit.acceptedCount).toBe(7);
    expect(audit.rejectedCount).toBe(0);
    expect(audit.rejections).toEqual([]);
  });

  it('still fail-closes cross-room mind-reading, absent speakers, concealed secret leaks, and explicit ability conflicts', () => {
    const perAxis: PerAxisEvents = {
      cognitive: {
        storyTime: 2,
        title: '非法全知渗透拦截',
        subjects: [
          { id: 'character:gregor', type: 'character', sourceCardId: 'card_gregor' },
          { id: 'character:irena', type: 'character', sourceCardId: 'card_irena' },
          { id: 'character:wanda', type: 'character', sourceCardId: 'card_wanda' },
        ],
        patches: [
          cogPatch(
            'character:gregor',
            '/knows/form-4-74pct-scraped',
            '格雷戈尔在三百公里外隔空察觉刮痕',
            '指尖停在右下角那道被刀片刮擦出毛边的纸纤维上',
            {
              acquisitionTier: 'INFERRED',
              noticedCue: '纸纤维毛边',
              basisFactIds: ['irena-form-4-corner-abraded-fiber'],
            },
          ),
          cogPatch(
            'character:irena',
            '/knows/secret-cipher-key',
            '凭空臆测的密码本',
            '这句话根本没有出现在本章正文里',
            {
              acquisitionTier: 'INFERRED',
              noticedCue: '不存在的提示',
              basisFactIds: ['hallucinated-clue'],
            },
          ),
          cogPatch(
            'character:irena',
            '/knows/hq-secret-plan',
            '后方绝密计划',
            '第47中队必须在十四天六小时内完成损耗补齐',
            { acquisitionTier: 'HEARSAY', sourceSubjectId: 'character:gregor' },
          ),
          cogPatch(
            'character:irena',
            '/knows/classified-purge-list',
            '隐藏清洗名单',
            '第47中队必须在十四天六小时内完成损耗补齐',
            {
              acquisitionTier: 'HEARSAY',
              sourceSubjectId: 'character:wanda',
              targetFactKey: 'classified-purge-list',
            },
          ),
          cogPatch(
            'character:wanda',
            '/knows/toxicology-breakdown',
            '法医毒理分析',
            '指尖停在右下角那道被刀片刮擦出毛边的纸纤维上',
            { acquisitionTier: 'INFERRED', requiresAbilities: ['法医'], noticedCue: '纸纤维毛边' },
          ),
        ],
      },
    };

    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-2' },
      'draft.initial': { text: CH02_PROSE },
      'world_events.cognitive': perAxis.cognitive,
      asset_cards: [
        charCard('card_gregor', '格雷戈尔', 'character:gregor'),
        charCard('card_irena', '伊蕾娜', 'character:irena'),
        charCard('card_wanda', '旺达', 'character:wanda', {
          abilities: { core: ['步枪射击', '无线电联络'] },
        }),
      ],
      scene_graph: {
        nodes: [
          makeScene('sc-2-1', 3, 'ep-2', { assetRefs: ['card_irena', 'card_wanda'] }),
          makeScene('sc-2-hq', 3, 'ep-2', { assetRefs: ['card_gregor'] }),
        ],
        edges: [],
        lines: [],
      },
      info_release_map: {
        entries: [
          {
            id: 'irm-ch02',
            episodeId: 'ep-2',
            sceneRef: 'sc-2-1',
            withhold: ['classified-purge-list'],
          },
        ],
        version: 1,
        updatedBy: 'agent',
      },
      cognition_snapshot: { characters: [] },
    });

    const writes = mergeWorldEvents(perAxis, 'ep-2');
    const { audit } = applyEpistemicAdmissionGateToWrites({ run, writes, episodeId: 'ep-2' });
    expect(audit.acceptedCount).toBe(0);
    expect(audit.rejectedCount).toBe(5);
    expect(audit.rejections.map((r) => [r.subjectId, r.path, r.reason])).toEqual([
      ['character:gregor', '/knows/form-4-74pct-scraped', 'missing_premise'],
      ['character:irena', '/knows/secret-cipher-key', 'missing_premise'],
      ['character:irena', '/knows/hq-secret-plan', 'uninformed_source'],
      ['character:irena', '/knows/classified-purge-list', 'uninformed_source'],
      ['character:wanda', '/knows/toxicology-breakdown', 'missing_ability'],
    ]);
  });

  it('rejects INFERRED ordered before RUMOR_FALSE, concealed withhold INFERRED shortcut, and off-chapter card HEARSAY listener', () => {
    const perAxis: PerAxisEvents = {
      physical: {
        storyTime: 2,
        title: '督察官宣读调令',
        subjects: [{ id: 'character:beata-nowak', type: 'character', sourceCardId: 'card_beata' }],
        patches: [
          {
            subjectId: 'character:beata-nowak',
            path: '/location',
            op: 'replace',
            value: 'sc-2-1',
            axis: 'physical',
            evidenceSceneId: 'sc-2-1',
          },
          {
            subjectId: 'character:beata-nowak',
            path: '/items/classified-purge-list',
            op: 'replace',
            value: 'sealed-folder',
            axis: 'physical',
            evidenceSceneId: 'sc-2-1',
          },
        ],
      },
      cognitive: {
        storyTime: 2,
        title: '失败封闭边界回归',
        subjects: [
          { id: 'character:beata-nowak', type: 'character', sourceCardId: 'card_beata' },
          { id: 'character:irena', type: 'character', sourceCardId: 'card_irena' },
          { id: 'character:offchapter', type: 'character', sourceCardId: 'card_offchapter' },
        ],
        patches: [
          // (i) INFERRED placed BEFORE same-chapter RUMOR_FALSE with verified grounding + noticedCue -> REJECTED
          cogPatch(
            'character:irena',
            '/knows/rumor-derived-truth',
            '由假消息反推的真知',
            '指尖停在右下角那道被刀片刮擦出毛边的纸纤维上',
            {
              acquisitionTier: 'INFERRED',
              noticedCue: '纸纤维毛边',
              basisFactIds: ['fake-transfer-rumor'],
            },
          ),
          cogPatch(
            'character:irena',
            '/misunderstands/fake-transfer-rumor',
            '虚假调防谣言',
            '第47中队必须在十四天六小时内完成损耗补齐',
            {
              acquisitionTier: 'RUMOR_FALSE',
              sourceSubjectId: 'character:beata-nowak',
              fabricatedBySource: true,
            },
          ),
          // (ii) INFERRED targeting withheld concealed secret with verified grounding + noticedCue + unknown basis -> REJECTED
          cogPatch(
            'character:irena',
            '/knows/classified-purge-list',
            '凭现场刮痕直接猜中隐蔽清洗名单',
            '指尖停在右下角那道被刀片刮擦出毛边的纸纤维上',
            {
              acquisitionTier: 'INFERRED',
              noticedCue: '四号体检表右下角纸纤维毛边',
              basisFactIds: ['untracked-clue'],
              targetFactKey: 'classified-purge-list',
            },
          ),
          // (iii) Off-chapter character card (zero scenes in ep-2, empty present) listening to onstage Beata -> REJECTED
          cogPatch(
            'character:offchapter',
            '/knows/squadron-47-14d6h-attrition-order',
            '远方未出场角色隔空听见调令',
            '第47中队必须在十四天六小时内完成损耗补齐，否则整编解散。',
            {
              acquisitionTier: 'HEARSAY',
              sourceSubjectId: 'character:beata-nowak',
              targetFactKey: 'squadron-47-14d6h-attrition-order',
            },
          ),
        ],
      },
    };

    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-2' },
      'draft.initial': { text: CH02_PROSE },
      'world_events.cognitive': perAxis.cognitive,
      asset_cards: [
        charCard('card_beata', '贝娅塔·诺瓦克', 'character:beata-nowak'),
        charCard('card_irena', '伊蕾娜', 'character:irena'),
        charCard('card_offchapter', '远方上校', 'character:offchapter'),
      ],
      scene_graph: {
        nodes: [makeScene('sc-2-1', 3, 'ep-2', { assetRefs: ['card_beata', 'card_irena'] })],
        edges: [],
        lines: [],
      },
      info_release_map: {
        entries: [
          {
            id: 'irm-ch02',
            episodeId: 'ep-2',
            sceneRef: 'sc-2-1',
            withhold: ['classified-purge-list', 'items/classified-purge-list'],
          },
        ],
        version: 1,
        updatedBy: 'agent',
      },
      cognition_snapshot: { characters: [] },
    });

    const writes = mergeWorldEvents(perAxis, 'ep-2');
    const { audit } = applyEpistemicAdmissionGateToWrites({ run, writes, episodeId: 'ep-2' });
    expect(audit.acceptedCount).toBe(1); // Only the fabricated RUMOR_FALSE itself is admitted
    expect(audit.rejectedCount).toBe(3);
    expect(audit.rejections.map((r) => [r.subjectId, r.path, r.reason])).toEqual([
      ['character:irena', '/knows/rumor-derived-truth', 'missing_premise'],
      ['character:irena', '/knows/classified-purge-list', 'missing_premise'],
      ['character:offchapter', '/knows/squadron-47-14d6h-attrition-order', 'uninformed_source'],
    ]);
  });
});

describe('storytime coordinate alignment: literaryTime.dayOffset vs declared scene storyTime', () => {
  const ch02SceneGraph: SceneGraph = {
    nodes: [
      makeScene('sc-2-1', 3, 'ep-2', {
        literaryTime: { tier: 1, dayOffset: 2, rawLabel: '第2日冬夜', orderKey: 200 },
      }),
      makeScene('sc-2-2', 4, 'ep-2', {
        presentationOrder: { chapter: 2, pos: 1 },
        literaryTime: { tier: 1, dayOffset: 2, rawLabel: '第2日深夜', orderKey: 210 },
      }),
    ],
    edges: [],
    lines: [],
    art_overrides: [],
    version: 0,
    updatedBy: 'agent',
  };

  it('aligns worldExtractionPromptVariables sceneGraph storyTime to resolveSceneDriftStoryTime', () => {
    const vars = worldExtractionPromptVariables('正文', 'ep-2', ch02SceneGraph);
    expect(vars.sceneGraph).toContain('storyTime: 2');
    expect(vars.sceneGraph).not.toContain('storyTime: 3');
    expect(vars.sceneGraph).not.toContain('storyTime: 4');
  });

  it('eliminates false-positive drift on sc-2-1 (storyTime: 3, dayOffset: 2) while still flagging out-of-window timestamps', async () => {
    expect(computeChapterSceneWindow(ch02SceneGraph, 'ep-2')).toEqual({ min: 2, max: 4 });
    expect(
      detectStoryTimeDrift(ch02SceneGraph, 'ep-2', [
        { sliceId: 'ep-2:2', storyTime: 2 },
        { sliceId: 'ep-2:3', storyTime: 3 },
        { sliceId: 'ep-2:4', storyTime: 4 },
      ]),
    ).toEqual([]);

    const res = await createStoryTimeDriftNode().run({
      run: makeRun({
        chapter_brief_input: { episodeId: 'ep-2' },
        scene_graph: ch02SceneGraph,
        'world_state.events': {
          writes: [
            { sliceId: 'ep-2:3', storyTime: 3, title: 't1', patchCount: 1, subjectCount: 1 },
            { sliceId: 'ep-2:99', storyTime: 99, title: 't2', patchCount: 1, subjectCount: 1 },
            { sliceId: 'ep-2:0', storyTime: 0, title: 't3', patchCount: 1, subjectCount: 1 },
          ],
          totalPatches: 3,
          totalSubjects: 1,
          writeErrors: [],
        },
      }),
      requirement: '',
    });

    const artifact = res.artifact as {
      checked: boolean;
      windowMin: number;
      windowMax: number;
      warnings: Array<{ sliceId: string; storyTime: number; direction: string }>;
    };
    expect(artifact.checked).toBe(true);
    expect(artifact.windowMin).toBe(2);
    expect(artifact.windowMax).toBe(4);
    expect(artifact.warnings).toEqual([
      { sliceId: 'ep-2:99', storyTime: 99, direction: 'after', windowMin: 2, windowMax: 4 },
      { sliceId: 'ep-2:0', storyTime: 0, direction: 'before', windowMin: 2, windowMax: 4 },
    ]);
  });
});
