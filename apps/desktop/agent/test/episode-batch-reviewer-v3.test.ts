import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { describe, expect, it, vi } from 'vitest';
import {
  EPISODE_BATCH_REVIEW_DIMENSIONS,
  episodeBatchReviewReportSchema,
  type EpisodeOutline,
} from '@closure/shared-contracts';
import {
  buildEpisodeBatchReviewPromptVars,
  buildPlotStructureV3PrecheckContext,
  normalizeEpisodeBatchReviewOutput,
  runEpisodeBatchReview,
} from '../src/nodes/episode-batch-reviewer-node';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';

function makeEp(
  overrides: Partial<EpisodeOutline> & { id: string; index: number },
): EpisodeOutline {
  return {
    title: `第${overrides.index + 1}章`,
    purpose: '推进主线',
    summary: '正常推进摘要',
    core_event: '核心冲突推进',
    hook: '章末留悬念',
    dependsOn: overrides.index > 0 ? [`ep-${overrides.index}`] : [],
    character_progressions: [],
    emotional_beats: ['紧张'],
    pacing_beats: ['推进'],
    foreshadowing: [],
    payoffs: [],
    status: 'planned',
    ...overrides,
  };
}

describe('Wave 8A.2 — EpisodeBatchReviewer V3 四大审纲维与 Zod/豁免兼容', () => {
  it('episode-batch-reviewer-agent.yaml 解析合法、覆盖 11 维与四大 V3 审纲维且包含 {{plotStructureV3Context}} / {{narrativeEnumGuide}}', async () => {
    const raw = readFileSync(
      path.resolve(__dirname, '../prompts/episode-batch-reviewer-agent.yaml'),
      'utf8',
    );
    const parsed = yaml.parse(raw) as Record<string, unknown>;
    expect(parsed.agent_id).toBe('episode-batch-reviewer-agent');

    const { system, userTemplate } = await loadAgentPrompt('episode-batch-reviewer-agent');
    for (const dim of EPISODE_BATCH_REVIEW_DIMENSIONS) {
      expect(system).toContain(dim);
    }
    expect(system).toContain('单元节拍比例');
    expect(system).toContain('anti_block_lock');
    expect(system).toContain('精选 1–2 项');
    expect(system).toContain('防贤者时间');
    expect(system).toContain('核心卖点断粮');
    expect(system).toContain('literary_freeform');
    expect(system).toContain('freeform_override');
    expect(userTemplate).toContain('{{plotStructureV3Context}}');
    expect(userTemplate).toContain('{{narrativeEnumGuide}}');
  });

  it('① 单元节拍比例 + ② anti_block_lock 闭环 + ③ 高潮四选满格与防贤者时间 + ④ 卖点断粮确定性预检', () => {
    const episodes: EpisodeOutline[] = [
      makeEp({
        id: 'ep-1',
        index: 0,
        unit_ref: 'u-setup-heavy',
        unit_phase: 'setup',
        selling_point_beat: false,
      }),
      makeEp({
        id: 'ep-2',
        index: 1,
        unit_ref: 'u-setup-heavy',
        unit_phase: 'setup',
        selling_point_beat: false,
      }),
      makeEp({
        id: 'ep-3',
        index: 2,
        unit_ref: 'u-setup-heavy',
        unit_phase: 'setup',
        selling_point_beat: false,
      }),
      makeEp({
        id: 'ep-4',
        index: 3,
        unit_ref: 'u-setup-heavy',
        unit_phase: 'setup',
        selling_point_beat: false,
      }),
      makeEp({
        id: 'ep-5',
        index: 4,
        unit_ref: 'u-unclosed',
        unit_phase: 'climax',
        hook: '',
        selling_point_beat: false,
        climax_stakes_card: {
          build_mode: '层层递进拔高',
          protagonist_at_stake: '宗门资格',
          target_reward: '真传名额',
          payoff_settlement: {
            direct_gain: '获得真传令牌',
            psychological_release: '反击长老质疑',
            layered_reactions: '全场弟子倒吸凉气',
            next_hook: '',
          },
        },
      }),
      makeEp({
        id: 'ep-6',
        index: 5,
        unit_ref: 'u-overpacked',
        unit_phase: 'climax',
        hook: '新危机迫近',
        selling_point_beat: false,
        climax_stakes_card: {
          payoff_settlement: {
            direct_gain: '直接收益',
            psychological_release: '精神反馈',
            layered_reactions: '路人震惊',
            next_hook: '新钩子',
          },
        },
      }),
    ];

    const ctx = buildPlotStructureV3PrecheckContext(
      {
        creativeBrief: {
          core_selling_point: '废土炼器师逆袭',
          primary_plot_modes: ['建设养成'],
          structure_strictness: 'commercial_tight',
          plot_ruler_profile: { sellingPointMaxStarvationChapters: 3 },
        },
        outline: {
          phases: [
            {
              id: 'p1',
              title: '卷一',
              story_units: [
                { id: 'u-setup-heavy', title: '过长铺垫单元' },
                {
                  id: 'u-unclosed',
                  title: '绝境缺解法单元',
                  anti_block_lock: {
                    conflict_category: '权力地位类矛盾',
                    obstacle_category: '规则限制阻碍',
                  },
                },
                {
                  id: 'u-overpacked',
                  title: '四选全满高潮单元',
                  anti_deflation_renewal: { next_desire_seed: '新地图密信' },
                },
              ],
            },
          ],
        },
      },
      episodes,
    );

    const codes = new Set(ctx.hints.map((h) => h.code));
    expect(codes.has('unit_beat_proportion')).toBe(true);
    expect(codes.has('anti_block_lock_gap')).toBe(true);
    expect(codes.has('post_climax_renewal_gap')).toBe(true);
    expect(codes.has('climax_settlement_overpacked')).toBe(true);

    // 所有预检 finding 均使用合法的 11 维 Zod 枚举
    for (const h of ctx.hints) {
      expect(EPISODE_BATCH_REVIEW_DIMENSIONS).toContain(h.finding.dimension);
    }

    // 单独验证 ④ 连续卖点断粮（最后 4 章全非 climax 且无卖点兑现）
    const starvedCtx = buildPlotStructureV3PrecheckContext(
      {
        creativeBrief: {
          core_selling_point: '废土炼器师逆袭',
          primary_plot_modes: ['建设养成'],
          structure_strictness: 'commercial_tight',
          plot_ruler_profile: { sellingPointMaxStarvationChapters: 3 },
        },
        outline: { phases: [{ id: 'p1', title: '卷一' }] },
      },
      [
        makeEp({ id: 'ep-1', index: 0, selling_point_beat: true }),
        makeEp({ id: 'ep-2', index: 1, selling_point_beat: false }),
        makeEp({ id: 'ep-3', index: 2, selling_point_beat: false }),
        makeEp({ id: 'ep-4', index: 3, selling_point_beat: false }),
      ],
    );
    expect(starvedCtx.sellingPointStarvation?.consecutiveStarvationChapters).toBe(3);
    expect(starvedCtx.hints.some((h) => h.code === 'selling_point_starvation')).toBe(true);
  });

  it('literary_freeform 与 freeform_override 严格豁免防贤者时间、卖点断粮与单元节拍告警', () => {
    const episodes: EpisodeOutline[] = [
      makeEp({
        id: 'ep-1',
        index: 0,
        unit_ref: 'u-free',
        unit_phase: 'setup',
        freeform_override: true,
      }),
      makeEp({
        id: 'ep-2',
        index: 1,
        unit_ref: 'u-free',
        unit_phase: 'setup',
        freeform_override: true,
      }),
      makeEp({
        id: 'ep-3',
        index: 2,
        unit_ref: 'u-free',
        unit_phase: 'setup',
        freeform_override: true,
      }),
      makeEp({
        id: 'ep-4',
        index: 3,
        unit_ref: 'u-free',
        unit_phase: 'climax',
        hook: '',
        freeform_override: true,
      }),
    ];

    const literaryCtx = buildPlotStructureV3PrecheckContext(
      {
        creativeBrief: {
          core_selling_point: '慢热群像',
          structure_strictness: 'literary_freeform',
          plot_ruler_profile: { sellingPointMaxStarvationChapters: 2 },
        },
        outline: {
          phases: [{ id: 'p1', title: '卷一', story_units: [{ id: 'u-free', title: '留白卷' }] }],
        },
      },
      episodes.map((ep) => ({ ...ep, freeform_override: false })),
    );
    expect(literaryCtx.hints.some((h) => h.code === 'post_climax_renewal_gap')).toBe(false);
    expect(literaryCtx.hints.some((h) => h.code === 'selling_point_starvation')).toBe(false);
    expect(literaryCtx.hints.some((h) => h.code === 'unit_beat_proportion')).toBe(false);

    const freeformCtx = buildPlotStructureV3PrecheckContext(
      {
        creativeBrief: {
          core_selling_point: '商业强钩',
          structure_strictness: 'commercial_tight',
          plot_ruler_profile: { sellingPointMaxStarvationChapters: 2 },
        },
        outline: {
          phases: [
            {
              id: 'p1',
              title: '卷一',
              story_units: [{ id: 'u-free', title: '刻意留白单元', freeform_override: true }],
            },
          ],
        },
      },
      episodes,
    );
    expect(freeformCtx.hints).toHaveLength(0);
  });

  it('runEpisodeBatchReview 单轮调用注入 narrativeEnumGuide/plotStructureV3Context，合并 V3 预检并通过 Zod 11 维校验', async () => {
    const episodes: EpisodeOutline[] = [
      makeEp({
        id: 'ep-1',
        index: 0,
        unit_ref: 'u-lock',
        unit_phase: 'setup',
        selling_point_beat: true,
      }),
      makeEp({
        id: 'ep-2',
        index: 1,
        unit_ref: 'u-lock',
        unit_phase: 'climax',
        selling_point_beat: true,
      }),
    ];
    const input = {
      episodes,
      rangePreset: 'first_5' as const,
      creativeBrief: {
        core_selling_point: '工业降维打击',
        structure_strictness: 'balanced_organic' as const,
      },
      outline: {
        phases: [
          {
            id: 'p1',
            title: '卷一',
            story_units: [
              {
                id: 'u-lock',
                title: '死局缺解法',
                anti_block_lock: { obstacle_category: '人为暴力阻碍' },
              },
            ],
          },
        ],
      },
    };

    const { vars } = buildEpisodeBatchReviewPromptVars(input, episodes);
    expect(vars.narrativeEnumGuide).toContain('叙事枚举词表');
    expect(vars.plotStructureV3Context).toContain('anti_block_lock_gap');

    const generateSpy = vi.fn(async () => ({
      content: JSON.stringify({
        verdict: 'pass',
        summary: '模型未察觉防卡文锁缺失',
        dimensionStatuses: [],
        findings: [],
      }),
      finishReason: 'stop' as const,
    }));

    const report = await runEpisodeBatchReview(input, { generate: generateSpy as never });
    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(episodeBatchReviewReportSchema.safeParse(report).success).toBe(true);
    expect(report.dimensionStatuses).toHaveLength(11);
    expect(report.findings.some((f) => f.findingId === 'V3.anti-block-lock-u-lock')).toBe(true);
    expect(report.verdict).toBe('needs_attention');

    // V3 别名归一兼容
    const normalizedAlias = normalizeEpisodeBatchReviewOutput(
      JSON.stringify({
        verdict: 'needs_attention',
        summary: '测 V3 维度别名',
        findings: [
          {
            dimension: 'anti_block_lock',
            severity: 'warn',
            episodeIds: ['ep-2'],
            title: '缺少解法凭依',
            detail: '需补凭依',
          },
          {
            dimension: '卖点断粮',
            severity: 'info',
            episodeIds: ['ep-1'],
            title: '卖点偏弱',
            detail: '建议加节拍',
          },
        ],
      }),
      episodes,
    );
    expect(normalizedAlias).not.toBeNull();
    expect(normalizedAlias!.findings[0]!.dimension).toBe('anti_deus_ex_machina');
    expect(normalizedAlias!.findings[1]!.dimension).toBe('pacing_and_payoff_cadence');
  });
});
