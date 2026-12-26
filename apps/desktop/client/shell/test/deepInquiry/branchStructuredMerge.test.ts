import YAML from 'yaml';
import { describe, expect, it } from 'vitest';
import { mergeProjectYamlThreeWay } from '@closure/creative-domains/runtime/deepInquiry/branchStructuredMerge';

describe('branchStructuredMerge RFC v6 authorial array merge keys', () => {
  it('merges concurrent main Ch5 and branch Ch8 emotion_curve.points edits by refId with 0 conflicts', () => {
    const baseDoc = {
      meta: { version: 1 },
      emotion_curve: {
        unit: 'chapter',
        points: [
          { refId: 'ch-05', sceneMood: 'tense', authorPulse: 'craft', characters: [] },
          { refId: 'ch-08', sceneMood: 'quiet', authorPulse: 'craft', characters: [] },
        ],
        emotional_promises: [],
        catharsis_points: [],
      },
    };
    const mainDoc = structuredClone(baseDoc);
    mainDoc.emotion_curve.points[0]!.authorPulse = 'fond';

    const branchDoc = structuredClone(baseDoc);
    branchDoc.emotion_curve.points[1]!.authorPulse = 'obsessed';

    const res = mergeProjectYamlThreeWay({
      baseYaml: YAML.stringify(baseDoc),
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
    });

    expect(res.conflicts).toHaveLength(0);
    expect(res.changed).toBe(true);
    const points = (res.mergedDoc.emotion_curve as { points: Array<Record<string, unknown>> })
      .points;
    expect(points).toHaveLength(2);
    expect(points.find((p) => p.refId === 'ch-05')?.authorPulse).toBe('fond');
    expect(points.find((p) => p.refId === 'ch-08')?.authorPulse).toBe('obsessed');
  });

  it('merges concurrent pacing_curve.points edits by refId and flags same-point same-field conflict', () => {
    const baseDoc = {
      pacing_curve: {
        unit: 'chapter',
        points: [
          { refId: 'ch-03', intensity: 4 },
          { refId: 'ch-06', intensity: 7 },
        ],
        risks: [],
      },
    };
    const mainDoc = structuredClone(baseDoc);
    mainDoc.pacing_curve.points[0]!.intensity = 6;
    const branchDoc = structuredClone(baseDoc);
    branchDoc.pacing_curve.points[1]!.intensity = 9;

    const clean = mergeProjectYamlThreeWay({
      baseYaml: YAML.stringify(baseDoc),
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
    });
    expect(clean.conflicts).toHaveLength(0);
    const points = (clean.mergedDoc.pacing_curve as { points: Array<Record<string, unknown>> })
      .points;
    expect(points.find((p) => p.refId === 'ch-03')?.intensity).toBe(6);
    expect(points.find((p) => p.refId === 'ch-06')?.intensity).toBe(9);

    const conflictBranch = structuredClone(baseDoc);
    conflictBranch.pacing_curve.points[0]!.intensity = 2;
    const conflicted = mergeProjectYamlThreeWay({
      baseYaml: YAML.stringify(baseDoc),
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(conflictBranch),
    });
    expect(conflicted.conflicts).toHaveLength(1);
    expect(conflicted.conflicts[0]).toMatchObject({
      domain: 'pacing_curve',
      entityId: 'ch-03',
      fieldPath: 'intensity',
      reason: 'both_modified',
    });
  });

  it('merges concurrent creative_brief.author_taste_profile.obsessions, structuredTaboos, and commitment_revisions by id without overwriting arrays', () => {
    const baseDoc = {
      creative_brief: {
        rawRequirement: '二战背景下的残酷魔法少女',
        taboos: ['强行洗白反派'],
        commitments: [{ type: 'tone', content: '残酷而不失微光' }],
        commitment_revisions: [
          {
            id: 'rev-1',
            supersedesCommitmentId: 'c-1',
            reason: '开书立项',
          },
        ],
        author_taste_profile: {
          writingOrientation: 'living_human_default',
          originDrive: '想看纯真在绞肉机里的反差',
          bridgePreference: 'crisp_skip',
          dualClimaxDefaultStrategy: 'undecided',
          obsessions: [
            {
              id: 'obs-1',
              kind: 'character_favoritism_comedy',
              title: '毕爵士犯傻',
              motive: '肃杀戏之间的呼吸',
              cadence: 'opportunistic_treat',
              confidence: 'author_confirmed',
              ratingScope: 'general',
            },
          ],
          structuredTaboos: [
            {
              id: 'tab-1',
              title: '绝不圣母原谅',
              description: '血债不能靠嘴炮抵消',
              ratingScope: 'general',
              enforcement: 'hard_on_endorsement',
            },
          ],
        },
      },
    };

    const mainDoc = structuredClone(baseDoc);
    mainDoc.creative_brief.author_taste_profile.obsessions.push({
      id: 'obs-2',
      kind: 'formal_stylistic_quirk',
      title: '每章标题一行诗',
      motive: '克制余韵',
      cadence: 'signature_constant',
      confidence: 'author_confirmed',
      ratingScope: 'general',
    });
    mainDoc.creative_brief.author_taste_profile.obsessions[0]!.title = '毕爵士偶尔犯傻破冰';
    mainDoc.creative_brief.commitment_revisions.push({
      id: 'rev-2',
      supersedesCommitmentId: 'c-1',
      reason: '主线强化真实代价',
    });

    const branchDoc = structuredClone(baseDoc);
    branchDoc.creative_brief.author_taste_profile.obsessions[0]!.motive = '偏心留点活人温度';
    branchDoc.creative_brief.author_taste_profile.obsessions.push({
      id: 'obs-3',
      kind: 'philosophical_digression',
      title: '末日政治思辨',
      motive: '废墟里的观念交锋',
      cadence: 'opportunistic_treat',
      confidence: 'inferred_low',
      ratingScope: 'general',
    });
    branchDoc.creative_brief.author_taste_profile.structuredTaboos.push({
      id: 'tab-2',
      title: '禁降智误会水章',
      description: '不靠不说话硬拖十章',
      ratingScope: 'general',
      enforcement: 'hard_on_endorsement',
    });
    branchDoc.creative_brief.commitment_revisions.push({
      id: 'rev-3',
      supersedesCommitmentId: 'c-2',
      reason: '影子分支补充卷末承诺',
    });

    const res = mergeProjectYamlThreeWay({
      baseYaml: YAML.stringify(baseDoc),
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
    });

    expect(res.conflicts).toHaveLength(0);
    const brief = res.mergedDoc.creative_brief as {
      commitment_revisions: Array<{ id: string }>;
      author_taste_profile: {
        obsessions: Array<{ id: string; title: string; motive: string }>;
        structuredTaboos: Array<{ id: string }>;
      };
    };
    expect(brief.author_taste_profile.obsessions.map((o) => o.id)).toEqual([
      'obs-1',
      'obs-2',
      'obs-3',
    ]);
    expect(brief.author_taste_profile.obsessions[0]).toMatchObject({
      id: 'obs-1',
      title: '毕爵士偶尔犯傻破冰',
      motive: '偏心留点活人温度',
    });
    expect(brief.author_taste_profile.structuredTaboos.map((t) => t.id)).toEqual([
      'tab-1',
      'tab-2',
    ]);
    expect(brief.commitment_revisions.map((r) => r.id)).toEqual(['rev-1', 'rev-2', 'rev-3']);
  });

  it('merges arc_registry.beats, promise_registry sub-arrays, info_release_map.entries, and scene_graph.lines by id', () => {
    const baseDoc = {
      arc_registry: {
        beats: [
          {
            id: 'arc-b1',
            episodeId: 'ep-1',
            episodeIndex: 0,
            arcRef: 'line-main',
            arcKind: 'line',
            action: 'advance',
            note: 'base note 1',
          },
          {
            id: 'arc-b2',
            episodeId: 'ep-2',
            episodeIndex: 1,
            arcRef: 'line-main',
            arcKind: 'line',
            action: 'advance',
            note: 'base note 2',
          },
        ],
        version: 1,
        updatedBy: 'agent',
      },
      promise_registry: {
        promises: [{ id: 'p-1', title: 'Secret', summary: 'Hidden key' }],
        beats: [{ id: 'pb-1', promiseId: 'p-1', sceneRef: 'sc-1', kind: 'plant', note: 'base' }],
        arrangements: [
          { id: 'arr-1', promiseId: 'p-1', episodeId: 'ep-1', kind: 'plant', note: 'plan-1' },
        ],
        occurrences: [
          { id: 'occ-1', promiseId: 'p-1', episodeId: 'ep-1', kind: 'plant', note: 'fact-1' },
        ],
        version: 1,
        updatedBy: 'agent',
      },
      info_release_map: {
        entries: [{ id: 'ir-1', sceneRef: 'sc-1', notes: 'base-ir' }],
        version: 1,
        updatedBy: 'agent',
      },
      scene_graph: {
        nodes: [],
        edges: [],
        lines: [{ id: 'line-main', name: 'Main Line', topology_role: 'converging' }],
        version: 1,
        updatedBy: 'agent',
      },
    };

    const mainDoc = structuredClone(baseDoc);
    mainDoc.arc_registry.beats[0]!.note = 'main edited beat 1';
    mainDoc.promise_registry.arrangements.push({
      id: 'arr-main',
      promiseId: 'p-1',
      episodeId: 'ep-2',
      kind: 'advance',
      note: 'main-plan',
    });
    mainDoc.scene_graph.lines.push({
      id: 'line-sub-a',
      name: 'Sub A',
      topology_role: 'side',
    });

    const branchDoc = structuredClone(baseDoc);
    branchDoc.arc_registry.beats[1]!.note = 'branch edited beat 2';
    branchDoc.arc_registry.beats.push({
      id: 'arc-b3',
      episodeId: 'ep-3',
      episodeIndex: 2,
      arcRef: 'line-main',
      arcKind: 'line',
      action: 'advance',
      note: 'branch added beat 3',
    });
    branchDoc.promise_registry.beats.push({
      id: 'pb-branch',
      promiseId: 'p-1',
      sceneRef: 'sc-2',
      kind: 'advance',
      note: 'branch-beat',
    });
    branchDoc.promise_registry.arrangements.push({
      id: 'arr-branch',
      promiseId: 'p-1',
      episodeId: 'ep-3',
      kind: 'payoff',
      note: 'branch-plan',
    });
    branchDoc.promise_registry.occurrences.push({
      id: 'occ-branch',
      promiseId: 'p-1',
      episodeId: 'ep-2',
      kind: 'advance',
      note: 'branch-fact',
    });
    branchDoc.info_release_map.entries.push({
      id: 'ir-branch',
      sceneRef: 'sc-2',
      notes: 'branch-ir',
    });
    branchDoc.scene_graph.lines.push({
      id: 'line-sub-b',
      name: 'Sub B',
      topology_role: 'side',
    });

    const res = mergeProjectYamlThreeWay({
      baseYaml: YAML.stringify(baseDoc),
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
    });

    expect(res.conflicts).toHaveLength(0);
    const arcBeats = (res.mergedDoc.arc_registry as { beats: Array<{ id: string; note: string }> })
      .beats;
    expect(arcBeats.map((b) => b.id)).toEqual(['arc-b1', 'arc-b2', 'arc-b3']);
    expect(arcBeats.find((b) => b.id === 'arc-b1')?.note).toBe('main edited beat 1');
    expect(arcBeats.find((b) => b.id === 'arc-b2')?.note).toBe('branch edited beat 2');

    const promiseReg = res.mergedDoc.promise_registry as {
      beats: Array<{ id: string }>;
      arrangements: Array<{ id: string }>;
      occurrences: Array<{ id: string }>;
    };
    expect(promiseReg.beats.map((b) => b.id)).toEqual(['pb-1', 'pb-branch']);
    expect(promiseReg.arrangements.map((a) => a.id)).toEqual(['arr-1', 'arr-main', 'arr-branch']);
    expect(promiseReg.occurrences.map((o) => o.id)).toEqual(['occ-1', 'occ-branch']);

    const irEntries = (res.mergedDoc.info_release_map as { entries: Array<{ id: string }> })
      .entries;
    expect(irEntries.map((e) => e.id)).toEqual(['ir-1', 'ir-branch']);

    const lines = (res.mergedDoc.scene_graph as { lines: Array<{ id: string }> }).lines;
    expect(lines.map((l) => l.id)).toEqual(['line-main', 'line-sub-a', 'line-sub-b']);
  });

  it('protects nodes with lockedByAuthor: true and isolates literaryTime.lockedByAuthor: true to temporal fields', () => {
    const baseDoc = {
      scene_graph: {
        nodes: [
          {
            id: 'sc-author-locked',
            title: 'Author Canon Scene',
            summary: 'Original summary',
            lockedByAuthor: true,
          },
          {
            id: 'sc-time-locked',
            title: 'Time Locked Scene',
            summary: 'Original non-time summary',
            storyTime: 5,
            storyTimeLabel: '第三日',
            literaryTime: {
              label: '第三日黄昏',
              lockedByAuthor: true,
            },
          },
        ],
        edges: [],
        lines: [],
      },
    };

    const mainDoc = structuredClone(baseDoc);
    const branchDoc = structuredClone(baseDoc);
    branchDoc.scene_graph.nodes[0]!.summary = 'Branch attempted overwrite';
    branchDoc.scene_graph.nodes[1]!.summary = 'Branch updated scene summary cleanly';
    branchDoc.scene_graph.nodes[1]!.storyTime = 99;
    branchDoc.scene_graph.nodes[1]!.storyTimeLabel = '第十日';
    branchDoc.scene_graph.nodes[1]!.literaryTime!.label = '第十日清晨';

    const res = mergeProjectYamlThreeWay({
      baseYaml: YAML.stringify(baseDoc),
      mainYaml: YAML.stringify(mainDoc),
      branchYaml: YAML.stringify(branchDoc),
    });

    const nodes = (
      res.mergedDoc.scene_graph as {
        nodes: Array<{
          id: string;
          summary?: string;
          storyTime?: number;
          storyTimeLabel?: string;
          literaryTime?: { label?: string };
        }>;
      }
    ).nodes;

    expect(nodes.find((n) => n.id === 'sc-author-locked')?.summary).toBe('Original summary');
    expect(nodes.find((n) => n.id === 'sc-time-locked')?.summary).toBe(
      'Branch updated scene summary cleanly',
    );
    expect(nodes.find((n) => n.id === 'sc-time-locked')?.storyTime).toBe(5);
    expect(nodes.find((n) => n.id === 'sc-time-locked')?.storyTimeLabel).toBe('第三日');
    expect(nodes.find((n) => n.id === 'sc-time-locked')?.literaryTime?.label).toBe('第三日黄昏');

    expect(res.conflicts.length).toBe(4);
    expect(
      res.conflicts.every((c) => c.reason === 'locked_field_protected' && c.locked === true),
    ).toBe(true);
    expect(res.conflicts.some((c) => c.entityId === 'sc-author-locked')).toBe(true);
    expect(
      res.conflicts.some(
        (c) => c.entityId === 'sc-time-locked' && c.fieldPath === 'literaryTime.label',
      ),
    ).toBe(true);
    expect(
      res.conflicts.some(
        (c) => c.entityId === 'sc-time-locked' && c.fieldPath === 'storyTimeLabel',
      ),
    ).toBe(true);
    expect(
      res.conflicts.some((c) => c.entityId === 'sc-time-locked' && c.fieldPath === 'summary'),
    ).toBe(false);
  });
});
