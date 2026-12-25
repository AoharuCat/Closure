/**
 * Wave 8 P0-01: `outline_update` & `outline_read` shell handler tests.
 *
 * Verifies:
 *  1. Incremental `actions: OutlineV2Action[]` mode via `applyOutlineV2Actions`
 *     (add/update/remove phases & story_units, six-step alias normalization,
 *     preserving existing phases/story_units/map metadata, rejecting corrupt doc).
 *  2. Full/merged `outline` set mode aligned with real `outlinePhaseSchema` / `storyUnitSchema`:
 *     NEVER strips or wipes `story_units` or `phases[].{plot_mode, story_units,
 *     map_location_refs, protagonist_tier_identity, map_transition_trigger}` when
 *     an incomplete payload omits them, while still honoring explicit `[]` clears.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../main/sync', () => ({
  loadProject: vi.fn(() => ({ meta: { name: 'Outline Test' } })),
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn() }),
}));

import { loadProject } from '../main/sync';
import { outlineReadHandler, outlineUpdateHandler } from '../main/ipc/toolHandlers/outlineHandlers';

const ctx = (params: Record<string, unknown>) => ({
  params,
  projectDir: '/proj',
  sessionId: 'sess-outline',
  abort: new AbortController().signal,
});

const EXISTING_OUTLINE = {
  story_type: '玄幻升级',
  main_goal: '登临剑道绝巅',
  central_conflict: '寒门剑修对抗九宗封锁',
  ending_direction: '破境飞升并重写宗门秩序',
  major_turning_points: [{ type: 'core-anchor', label: '青云宗外门大比' }],
  opening_anchor: {
    premise_snapshot: '雨夜断剑入外门',
    opening_hook: '三年之约立誓',
  },
  story_units: [
    {
      id: 'unit-root-1',
      title: '外门立威',
      estimated_episodes: 5,
      plot_mode: '扮猪吃虎',
      six_steps: {
        incident: '被恶霸抢走灵石',
        desire: '夺回灵石并进内门',
        obstacle: '对方有筑基靠山',
        solution: '借比武规则当众反杀',
        climax_twist: '隐藏剑意觉醒',
        harvest_hook: '引起长老忌惮',
      },
    },
  ],
  phases: [
    {
      id: 'phase-1',
      title: '第一卷：青云初起',
      goal: '筑基破境',
      plot_mode: '升级打脸',
      map_location_refs: ['loc-qingyun-outer', 'loc-mist-valley'],
      protagonist_tier_identity: '外门杂役 -> 内门真传',
      map_transition_trigger: '宗门秘境开启，上界特使降临',
      story_units: [
        {
          id: 'unit-p1-1',
          phase_ref: 'phase-1',
          title: '秘境夺宝',
          estimated_episodes: 6,
          six_steps: {
            incident: '秘境名额被顶替',
            desire: '夺回名额拿走剑胎',
          },
        },
      ],
    },
  ],
};

describe('outlineUpdateHandler (Wave 8 P0-01)', () => {
  beforeEach(() => {
    vi.mocked(loadProject).mockReset();
    vi.mocked(loadProject).mockReturnValue({
      meta: { name: 'Outline Test' },
      outline_v2: EXISTING_OUTLINE,
    } as never);
  });

  it('incremental actions mode applies OutlineV2Action[] via applyOutlineV2Actions without wiping existing data', async () => {
    const res = await outlineUpdateHandler(
      ctx({
        actions: [
          {
            op: 'update_phase',
            phaseId: 'phase-1',
            patch: {
              map_location_refs: ['loc-qingyun-outer', 'loc-mist-valley', 'loc-sword-peak'],
              protagonist_tier_identity: '内门真传 -> 剑峰首座',
            },
          },
          {
            op: 'upsert_story_unit',
            phaseId: 'phase-1',
            unit: {
              id: 'unit-p1-2',
              title: '剑冢试炼',
              estimated_episodes: 4,
              plot_mode: '试炼突破',
              six_steps: {
                opening_situation: '剑冢异动',
                goal_anchor: '收服残剑',
                escalation_obstacles: '宿敌半路截杀',
                turning_point: '借剑意阵反困宿敌',
                climax_payoff: '一剑破阵斩强敌',
                aftermath_hook: '引来宗主密召',
              },
            },
          },
        ],
      }),
    );

    expect(res.metadata?.type).toBe('field_patch');
    expect(res.metadata?.field).toBe('outline');
    expect(res.metadata?.action).toBe('set');
    expect(res.metadata?.mode).toBe('actions');
    const data = res.metadata?.data as typeof EXISTING_OUTLINE;
    expect(data.story_units).toHaveLength(1);
    expect(data.story_units[0].id).toBe('unit-root-1');
    expect(data.phases[0].map_location_refs).toEqual([
      'loc-qingyun-outer',
      'loc-mist-valley',
      'loc-sword-peak',
    ]);
    expect(data.phases[0].protagonist_tier_identity).toBe('内门真传 -> 剑峰首座');
    expect(data.phases[0].map_transition_trigger).toBe('宗门秘境开启，上界特使降临');
    expect(data.phases[0].story_units).toHaveLength(2);
    expect(data.phases[0].story_units[1]).toMatchObject({
      id: 'unit-p1-2',
      phase_ref: 'phase-1',
      six_steps: {
        incident: '剑冢异动',
        desire: '收服残剑',
        obstacle: '宿敌半路截杀',
        solution: '借剑意阵反困宿敌',
        climax_twist: '一剑破阵斩强敌',
        harvest_hook: '引来宗主密召',
      },
    });
  });

  it('incremental actions accepts JSON-encoded actions string and rejects corrupt/missing project doc safely', async () => {
    const jsonRes = await outlineUpdateHandler(
      ctx({
        actions: JSON.stringify([{ op: 'set_meta', patch: { ending_direction: '踏碎虚空' } }]),
      }),
    );
    expect(jsonRes.metadata?.type).toBe('field_patch');
    expect((jsonRes.metadata?.data as { ending_direction: string }).ending_direction).toBe(
      '踏碎虚空',
    );

    vi.mocked(loadProject).mockReturnValue(null);
    const corruptRes = await outlineUpdateHandler(
      ctx({
        actions: [{ op: 'set_meta', patch: { ending_direction: 'x' } }],
      }),
    );
    expect(corruptRes.metadata).toBeUndefined();
    expect(corruptRes.output).toContain('被拒');
  });

  it('full outline set preserves omitted root story_units & phase Wave 7 fields instead of wiping them', async () => {
    // Caller sends an incomplete full-replace outline missing story_units & all 5 phase Wave 7 keys
    const res = await outlineUpdateHandler(
      ctx({
        outline: {
          central_conflict: '升级后的主冲突',
          ending_direction: '破境飞升',
          major_turning_points: [{ type: 'core-anchor', label: '青云宗外门大比' }],
          phases: [
            {
              id: 'phase-1',
              title: '第一卷：青云初起（精修）',
              goal: '筑基破境并立威',
            },
          ],
        },
      }),
    );

    expect(res.metadata?.type).toBe('field_patch');
    const data = res.metadata?.data as typeof EXISTING_OUTLINE;
    // Root story_units & opening_anchor carried forward
    expect(data.story_units).toHaveLength(1);
    expect(data.story_units[0].id).toBe('unit-root-1');
    expect(data.opening_anchor?.premise_snapshot).toBe('雨夜断剑入外门');
    // All 5 phase M10 fields preserved on phase-1
    expect(data.phases[0]).toMatchObject({
      id: 'phase-1',
      title: '第一卷：青云初起（精修）',
      plot_mode: '升级打脸',
      map_location_refs: ['loc-qingyun-outer', 'loc-mist-valley'],
      protagonist_tier_identity: '外门杂役 -> 内门真传',
      map_transition_trigger: '宗门秘境开启，上界特使降临',
    });
    expect(data.phases[0].story_units).toHaveLength(1);
    expect(data.phases[0].story_units[0].id).toBe('unit-p1-1');
  });

  it('full outline set honors explicit values including explicit [] intentional clears', async () => {
    const res = await outlineUpdateHandler(
      ctx({
        outline: {
          central_conflict: '主冲突',
          ending_direction: '结局',
          major_turning_points: [],
          story_units: [],
          phases: [
            {
              id: 'phase-1',
              title: '第一卷',
              plot_mode: '悬疑探案',
              map_location_refs: [],
              story_units: [],
              protagonist_tier_identity: '无名捕快',
              map_transition_trigger: '调任京城',
            },
          ],
        },
      }),
    );

    expect(res.metadata?.type).toBe('field_patch');
    const data = res.metadata?.data as typeof EXISTING_OUTLINE;
    expect(data.story_units).toEqual([]);
    expect(data.phases[0].plot_mode).toBe('悬疑探案');
    expect(data.phases[0].map_location_refs).toEqual([]);
    expect(data.phases[0].story_units).toEqual([]);
    expect(data.phases[0].protagonist_tier_identity).toBe('无名捕快');
    expect(data.phases[0].map_transition_trigger).toBe('调任京城');
  });

  it('rejects simultaneous outline + actions, empty params, and invalid schema cleanly without throwing', async () => {
    const both = await outlineUpdateHandler(
      ctx({
        outline: { phases: [] },
        actions: [{ op: 'remove_phase', phaseId: 'phase-1' }],
      }),
    );
    expect(both.metadata).toBeUndefined();
    expect(both.output).toContain('不能同时传入');

    const empty = await outlineUpdateHandler({
      params: null as unknown as Record<string, unknown>,
      projectDir: '/proj',
      sessionId: 's',
      abort: new AbortController().signal,
    });
    expect(empty.metadata).toBeUndefined();
    expect(empty.output).toContain('已跳过');

    const invalid = await outlineUpdateHandler(
      ctx({
        outline: { phases: [{ id: '', title: '' }] },
      }),
    );
    expect(invalid.metadata).toBeUndefined();
    expect(invalid.output).toContain('校验失败');
  });

  it('outlineReadHandler returns full outline_v2 JSON including story_units', async () => {
    const res = await outlineReadHandler(ctx({}));
    const parsed = JSON.parse(res.output) as typeof EXISTING_OUTLINE;
    expect(parsed.story_units[0].id).toBe('unit-root-1');
    expect(parsed.phases[0].map_location_refs).toEqual(['loc-qingyun-outer', 'loc-mist-valley']);
  });
});
