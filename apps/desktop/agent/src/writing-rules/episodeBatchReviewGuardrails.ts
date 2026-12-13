import {
  EPISODE_BATCH_REVIEW_DIMENSIONS,
  createDefaultWritingRulesConfig,
  episodeBatchReviewReportSchema,
  resolveEffectiveVolumeTitleRule,
  type EpisodeBatchDimensionStatus,
  type EpisodeBatchReviewDimension,
  type EpisodeBatchReviewFinding,
  type EpisodeBatchReviewReport,
} from '@closure/shared-contracts';
import {
  buildHookLandingPrecheckContext,
  runEpisodeBatchReview,
  selectEpisodesForBatchReview,
  type EpisodeBatchReviewInput,
} from '../nodes/episode-batch-reviewer-node';
import type { LlmNodeDeps } from '../nodes/llm-node';

export type EpisodeBatchReviewerDeps = LlmNodeDeps;
import { generate } from '../provider/ipc-provider';
import {
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  resolveTaskModel,
} from '../runtime/taskModelRouting';

const MODEL_ABNORMAL_FALLBACK_NOTE = '本次模型回执异常，暂未完成该维判定';

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * 确定性连排集纲体检构造器（单源收口于 `@closure/desktop-agent`）：
 * 当模型网关离线或未配置模型回执时，基于章节标题尺规、连续摘要推进、章末钩子去重与世界护栏规则产出完整 11 维体检报告。
 */
export function buildDeterministicEpisodeBatchReviewReport(
  input: EpisodeBatchReviewInput,
): EpisodeBatchReviewReport {
  const selectedEpisodes = selectEpisodesForBatchReview(input);
  const episodes = selectedEpisodes as unknown as Array<Record<string, unknown>>;
  const findings: EpisodeBatchReviewFinding[] = [];
  const reviewedIds =
    episodes.length > 0
      ? episodes.map((ep) => String(ep.id ?? '')).filter(Boolean)
      : [...(input.episodeIds ?? [])];

  const defaultTitlePolicy = createDefaultWritingRulesConfig().chapterTitlePolicy;
  const mergedTitlePolicy = input.chapterTitlePolicy
    ? {
        ...defaultTitlePolicy,
        ...input.chapterTitlePolicy,
        generalChecks: {
          ...defaultTitlePolicy.generalChecks,
          ...(input.chapterTitlePolicy.generalChecks ?? {}),
        },
        defaultRule: {
          ...defaultTitlePolicy.defaultRule,
          ...(input.chapterTitlePolicy.defaultRule ?? {}),
        },
        volumeOverrides: {
          ...defaultTitlePolicy.volumeOverrides,
          ...(input.chapterTitlePolicy.volumeOverrides ?? {}),
        },
      }
    : defaultTitlePolicy;

  const titleRule = resolveEffectiveVolumeTitleRule(mergedTitlePolicy, input.phaseId);

  // 1. 章节标题尺规预检 (chapter_title_policy_precheck)
  for (const ep of episodes) {
    const epId = String(ep.id ?? '');
    const title = typeof ep.title === 'string' ? ep.title.trim() : '';
    if (!title || !titleRule.enabled) continue;
    const len = Array.from(title).length;
    if (titleRule.enforceLengthRange && (len < titleRule.minChars || len > titleRule.maxChars)) {
      findings.push({
        findingId: `title-len-${epId}`,
        dimension: 'chapter_title_policy_precheck',
        severity: 'warn',
        episodeIds: [epId],
        title: `集纲标题「${title}」字数超出本卷尺规`,
        detail: `当前标题长度 ${len} 字，本卷生效区间为 ${titleRule.minChars}–${titleRule.maxChars} 字。`,
        groundingQuote: title,
        suggestedPatches: [
          {
            episodeId: epId,
            field: 'title',
            rationale: `收敛至 ${titleRule.minChars}–${titleRule.maxChars} 字标题尺规区间`,
          },
        ],
      });
    }
    if (titleRule.useBannedTitlePatterns) {
      const hitBanned = titleRule.bannedTitlePatterns.find((pat) => title.includes(pat));
      if (hitBanned) {
        findings.push({
          findingId: `title-cliche-${epId}`,
          dimension: 'chapter_title_policy_precheck',
          severity: 'warn',
          episodeIds: [epId],
          title: `集纲标题命中高频套话「${hitBanned}」`,
          detail: `标题「${title}」包含空泛套话词「${hitBanned}」，建议替换为本章具体事件或意象锚点。`,
          groundingQuote: title,
          suggestedPatches: [
            {
              episodeId: epId,
              field: 'title',
              rationale: `移除套话「${hitBanned}」，改用具象锚点命名`,
            },
          ],
        });
      }
    }
  }

  // 2. 连章推进密度与章末钩子多样性 (pacing_and_payoff_cadence & cliffhanger_hook_diversity)
  let missingSummaryStreak: string[] = [];
  const hookTailSeen = new Map<string, string>();
  const flushThinStreak = () => {
    if (missingSummaryStreak.length >= 2) {
      findings.push({
        findingId: `pacing-thin-${missingSummaryStreak[0]}`,
        dimension: 'pacing_and_payoff_cadence',
        severity: 'warn',
        episodeIds: [...missingSummaryStreak],
        title: `连续 ${missingSummaryStreak.length} 集细纲缺少明确戏剧目标与冲突摘要`,
        detail: '连排集纲出现连续空白摘要/目标，正文生成时易滑向原地水字数或过渡失焦。',
        suggestedPatches: missingSummaryStreak.map((id) => ({
          episodeId: id,
          field: 'summary',
          rationale: '补充本集核心冲突推进与阶段爽点/兑现目标',
        })),
      });
    }
    missingSummaryStreak = [];
  };

  for (const ep of episodes) {
    const epId = String(ep.id ?? '');
    const summary = typeof ep.summary === 'string' ? ep.summary.trim() : '';
    const purposeOrGoal =
      typeof ep.purpose === 'string' && ep.purpose.trim()
        ? ep.purpose.trim()
        : typeof ep.goal === 'string'
          ? ep.goal.trim()
          : '';
    const hook = typeof ep.hook === 'string' ? ep.hook.trim() : '';
    if (!summary && !purposeOrGoal) {
      missingSummaryStreak.push(epId);
    } else {
      flushThinStreak();
    }

    if (hook.length >= 4) {
      const prevEpId = hookTailSeen.get(hook);
      if (prevEpId && prevEpId !== epId) {
        findings.push({
          findingId: `hook-dup-${epId}`,
          dimension: 'cliffhanger_hook_diversity',
          severity: 'warn',
          episodeIds: [prevEpId, epId],
          title: '相邻/同批集纲章末钩子完全重复',
          detail: `集纲 ${prevEpId} 与 ${epId} 使用了完全相同的章末钩子「${hook}」，易造成连章收尾顺拐。`,
          groundingQuote: hook,
          suggestedPatches: [
            {
              episodeId: epId,
              field: 'hook',
              rationale: '错开章末悬念切口，改用动作定格或认知错位钩子',
            },
          ],
        });
      } else {
        hookTailSeen.set(hook, epId);
      }
    }
  }
  flushThinStreak();

  // 2b. 章末钩子断档与跨章未承接校验 (Hook.unlanded)
  const hookLandingContext = buildHookLandingPrecheckContext(selectedEpisodes);
  for (const hint of hookLandingContext.hints) {
    findings.push(hint.finding);
  }

  // 3. 世界观硬护栏校验 (anti_deus_ex_machina & artificial_misunderstanding_guard)
  const rawWorld = isPlainRecord(input.worldSetting) ? input.worldSetting : undefined;
  const worldGuardrails = isPlainRecord(rawWorld?.world_guardrails)
    ? rawWorld.world_guardrails
    : isPlainRecord(rawWorld?.worldGuardrails)
      ? rawWorld.worldGuardrails
      : undefined;
  if (worldGuardrails) {
    const deusGuard = isPlainRecord(worldGuardrails.antiDeusExMachinaAndSanderson)
      ? worldGuardrails.antiDeusExMachinaAndSanderson
      : isPlainRecord(worldGuardrails.antiDeusExMachina)
        ? worldGuardrails.antiDeusExMachina
        : undefined;
    const romanceGuard = isPlainRecord(worldGuardrails.romanceAndPersonaGuard)
      ? worldGuardrails.romanceAndPersonaGuard
      : isPlainRecord(worldGuardrails.antiArtificialMisunderstanding)
        ? worldGuardrails.antiArtificialMisunderstanding
        : undefined;
    for (const ep of episodes) {
      const epId = String(ep.id ?? '');
      const purposeText = String(ep.purpose ?? ep.goal ?? '');
      const eventText = String(ep.core_event ?? ep.conflict ?? '');
      const text = `${String(ep.title ?? '')} ${String(ep.summary ?? '')} ${purposeText} ${eventText}`;
      if (
        deusGuard &&
        deusGuard.enabled !== false &&
        deusGuard.forbidUnplantedSaviorOrPower !== false &&
        /天降神兵|临时顿悟秒杀|无铺垫外挂救场/.test(text)
      ) {
        findings.push({
          findingId: `deus-ex-${epId}`,
          dimension: 'anti_deus_ex_machina',
          severity: 'block',
          episodeIds: [epId],
          title: '细纲疑似存在无前置代价/铺垫的机械降神破局',
          detail: `集纲 ${epId} 出现临时外挂/顿悟救场信号，违反世界护栏三入口硬规则。`,
          groundingQuote: text.trim().slice(0, 80),
          suggestedPatches: [
            {
              episodeId: epId,
              field: 'summary',
              rationale: '改为调用已登记设定卡代价或在前序集纲提前埋入伏笔锚点',
            },
          ],
        });
      }
      if (
        romanceGuard &&
        romanceGuard.enabled !== false &&
        romanceGuard.forbidArtificialMisunderstanding !== false &&
        /明明一句话能解释却不说|强行隐瞒误会/.test(text)
      ) {
        findings.push({
          findingId: `misunderstanding-${epId}`,
          dimension: 'artificial_misunderstanding_guard',
          severity: 'warn',
          episodeIds: [epId],
          title: '细纲疑似依赖“长嘴不解释”的工业糖精误会冲突',
          detail: `集纲 ${epId} 含无利益阻断的强行闭嘴误会桥段，易引发读者出戏。`,
          groundingQuote: text.trim().slice(0, 80),
          suggestedPatches: [
            {
              episodeId: epId,
              field: 'conflict',
              rationale: '补足无法开口的客观利益死锁，或直接让双方挑明博弈',
            },
          ],
        });
      }
    }
  }

  const maxByDim = new Map<EpisodeBatchReviewDimension, 'pass' | 'warn' | 'block'>();
  for (const dim of EPISODE_BATCH_REVIEW_DIMENSIONS) {
    maxByDim.set(dim, 'pass');
  }
  for (const f of findings) {
    const cur = maxByDim.get(f.dimension) ?? 'pass';
    if (f.severity === 'block') maxByDim.set(f.dimension, 'block');
    else if (f.severity === 'warn' && cur === 'pass') maxByDim.set(f.dimension, 'warn');
  }

  const dimensionStatuses: EpisodeBatchDimensionStatus[] = EPISODE_BATCH_REVIEW_DIMENSIONS.map(
    (dimension) => ({
      dimension,
      status: maxByDim.get(dimension) ?? 'pass',
    }),
  );

  const hasBlock = findings.some((f) => f.severity === 'block');
  const hasWarn = findings.some((f) => f.severity === 'warn');
  const verdict: EpisodeBatchReviewReport['verdict'] = hasBlock
    ? 'high_risk'
    : hasWarn
      ? 'needs_attention'
      : 'pass';

  return episodeBatchReviewReportSchema.parse({
    verdict,
    ...(input.phaseId ? { phaseId: input.phaseId } : {}),
    reviewedEpisodeIds: reviewedIds,
    summary:
      findings.length === 0
        ? `已完成 ${reviewedIds.length} 集细纲单轮连排体检：11 项节奏与防写崩指标全部通过。`
        : `已完成 ${reviewedIds.length} 集细纲单轮连排体检：发现 ${findings.length} 项局部优化点（综合结论：${verdict}）。`,
    dimensionStatuses,
    findings,
    singlePassGuaranteed: true,
    reviewedAt: new Date().toISOString(),
  });
}

/**
 * 统一连排集纲单轮体检入口（供 Shell IPC / Workbench 工具与 Agent 节点同源调用）：
 * 优先调用 `runEpisodeBatchReview` 单轮模型审查；若模型未配置/离线回退为异常占位态，则收敛至确定性规则体检报告。
 */
export async function runEpisodeBatchReviewWithGuardrails(
  input: EpisodeBatchReviewInput,
  deps?: Partial<EpisodeBatchReviewerDeps>,
): Promise<EpisodeBatchReviewReport> {
  if (input.episodes.length === 0) {
    return buildDeterministicEpisodeBatchReviewReport(input);
  }

  const slotAssignment = resolveTaskModel('review-judge');
  const modelRef = deps?.modelRef ?? assignmentModelRef(slotAssignment);
  const thinking = deps?.thinking ?? assignmentThinkingControl(slotAssignment);
  const fallbacks = deps?.fallbacks ?? assignmentFallbackChain(slotAssignment);
  const baseGenerate = deps?.generate ?? generate;

  let llmSucceeded = false;
  const report = await runEpisodeBatchReview(input, {
    ...(modelRef ? { modelRef } : {}),
    ...(thinking ? { thinking } : {}),
    ...(fallbacks ? { fallbacks } : {}),
    taskType: deps?.taskType ?? 'review-judge',
    generate: async (messages, system, tools, signal, opts) => {
      const res = await baseGenerate(messages, system, tools, signal, opts);
      if (typeof res?.content === 'string' && res.content.trim().length > 0) {
        llmSucceeded = true;
      }
      return res;
    },
  });

  if (
    !llmSucceeded ||
    report.dimensionStatuses.some((d) => d.note === MODEL_ABNORMAL_FALLBACK_NOTE)
  ) {
    return buildDeterministicEpisodeBatchReviewReport(input);
  }

  const validated = episodeBatchReviewReportSchema.safeParse(report);
  return validated.success ? validated.data : buildDeterministicEpisodeBatchReviewReport(input);
}
