import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  MACRO_RETCON_MIN_FOLLOWING_CHAPTERS,
  type MacroAutoFact,
  type MacroConflictItem,
  type MacroIssueCode,
  type MacroIssueFinding,
  type MacroLayer2RubricOutput,
  type MacroProposedMandate,
  type MacroReviewHandoffPacket,
  type MacroReviewLayer1Summary,
  type MacroReviewScopeLevel,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseSandboxPolicy';
import type { MacroChapterInput, MacroVolumeLedgerDigest } from './evidencePacker';

const STRUCTURAL_OMISSION_CODES = new Set<MacroIssueCode>([
  'world_amnesia_zero_aftermath',
  'zombie_setting_asset',
  'suspense_shelf_life_expired',
  'epistemic_gap_stall',
  'timeline_density_distortion',
  'character_growth_stagnation',
  'character_toolization',
  'volume_settlement_weak',
  'post_volume_sag_risk',
]);
const STYLE_AND_FLOW_CODES = new Set<MacroIssueCode>([
  'depiction_repetition_fatigue',
  'prose_style_drift',
  'author_flow_cold_streak',
  'cross_chapter_ai_cliche_ngram',
]);

export interface GroundMacroFindingsInput {
  readonly findings: readonly MacroIssueFinding[];
  readonly chapters: readonly MacroChapterInput[];
  readonly knownEntityIds?: readonly string[];
  readonly latestBookChapterOrder?: number;
}
export interface GroundMacroFindingsResult {
  readonly groundedFindings: MacroIssueFinding[];
  readonly droppedUngroundedIds: string[];
  readonly retconBridgeFindingIds: string[];
}

/** Macro grounding via chapter-span + entity/event existence check (never 6-gram); enforces >=3 downstream retcon_bridge. */
export function groundMacroFindings(input: GroundMacroFindingsInput): GroundMacroFindingsResult {
  const orderById = new Map(input.chapters.map((c) => [c.chapterId, c.order]));
  const entitySet = new Set(input.knownEntityIds ?? []);
  const maxVisibleOrder = input.chapters.reduce((m, c) => Math.max(m, c.order), 0);
  const latestOrder = Math.max(maxVisibleOrder, input.latestBookChapterOrder ?? maxVisibleOrder);
  const groundedFindings: MacroIssueFinding[] = [];
  const droppedUngroundedIds: string[] = [];
  const retconBridgeFindingIds: string[] = [];

  for (const finding of input.findings) {
    const validChapters = finding.chapterIds.filter((id) => orderById.has(id));
    const hasEntity =
      Boolean(finding.entityIds?.length) &&
      (entitySet.size === 0 || finding.entityIds!.some((id) => entitySet.has(id)));
    if (
      validChapters.length === 0 &&
      !(STRUCTURAL_OMISSION_CODES.has(finding.issueCode) && hasEntity)
    ) {
      droppedUngroundedIds.push(finding.id);
      continue;
    }
    const anchorOrder = validChapters.length
      ? validChapters.reduce((m, id) => Math.max(m, orderById.get(id) ?? 0), 0)
      : maxVisibleOrder;
    const downstreamChapters = Math.max(0, latestOrder - anchorOrder);
    const retconBridgeRecommended =
      finding.retconBridgeRecommended || downstreamChapters >= MACRO_RETCON_MIN_FOLLOWING_CHAPTERS;
    if (retconBridgeRecommended) retconBridgeFindingIds.push(finding.id);
    groundedFindings.push({
      ...finding,
      chapterIds: validChapters.length ? validChapters : finding.chapterIds,
      params: { ...finding.params, downstreamChapters },
      retconBridgeRecommended,
    });
  }
  return { groundedFindings, droppedUngroundedIds, retconBridgeFindingIds };
}

/** Dual-layer arbitration: Layer 1 owns counts, Layer 2 owns pull feel, creative disagreements stay side-by-side. */
export function arbitrateMacroLayers(input: {
  readonly layer1: MacroReviewLayer1Summary;
  readonly layer2?: MacroLayer2RubricOutput;
}): MacroConflictItem[] {
  if (!input.layer2) return [];
  const conflicts: MacroConflictItem[] = [];
  const pulseById = new Map(input.layer2.chapterPulses.map((p) => [p.chapterId, p]));
  const highlightChapterIds = new Set(input.layer2.highlights.map((h) => h.chapterId));
  let idx = 0;

  for (const f of input.layer1.findings) {
    if (!STYLE_AND_FLOW_CODES.has(f.issueCode) && f.issueCode !== 'homogenized_plot_solution')
      continue;
    const praised = f.chapterIds.filter((id) => {
      const p = pulseById.get(id);
      return (p !== undefined && p.pullScore >= 4) || highlightChapterIds.has(id);
    });
    if (praised.length === 0) continue;
    idx += 1;
    conflicts.push({
      id: `conflict_${idx}_${f.issueCode}`,
      topic:
        f.issueCode === 'depiction_repetition_fatigue'
          ? '高频描写复现与读感张力的取舍'
          : f.issueCode === 'homogenized_plot_solution'
            ? '相似破局桥段与追读爽感的取舍'
            : '文风波动/密度提示与实际读感的取舍',
      layer1Position: `客观统计在 ${praised.join('、')} 检测到重复或波动信号，提示可能存在审美疲劳风险。`,
      layer2Position:
        '连贯通读体验在这些章节中追读引力较高（或被选为全篇高光原段），读者体感并未发腻。',
      relatedIssueCodes: [f.issueCode],
    });
  }

  const hasL1PacingWarn = input.layer1.findings.some(
    (f) =>
      f.issueCode === 'volume_settlement_weak' ||
      f.issueCode === 'post_volume_sag_risk' ||
      f.issueCode === 'homogenized_plot_solution' ||
      f.issueCode === 'author_flow_cold_streak',
  );
  if (
    !hasL1PacingWarn &&
    (input.layer2.dropOffChapterId || input.layer2.skipRiskRanges.length > 0)
  ) {
    idx += 1;
    const label =
      input.layer2.dropOffChapterId ??
      `${input.layer2.skipRiskRanges[0]!.startChapterId}–${input.layer2.skipRiskRanges[0]!.endChapterId}`;
    conflicts.push({
      id: `conflict_${idx}_pull_vs_ledger`,
      topic: '结构台账健康但通读出现发倦拐点',
      layer1Position: '客观伏笔、字数与节奏台账未见明显结构失衡，各项计数处于常规区间。',
      layer2Position: `通读评审指出在 ${label} 附近追读拉力明显下滑，建议优先调整后续情节张力。`,
    });
  }
  return conflicts;
}

export interface SovereignHandoffResult {
  readonly handoff: MacroReviewHandoffPacket;
  readonly volumeRetrospectiveHandoffMarkdown: string;
}

/** Sovereign handoff bifurcation: readonly `autoFacts[]` (+ legacy slot markdown) vs `proposedMandates[]` (`pending_author_approval`). */
export function buildSovereignHandoffPacket(input: {
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly targetTitle?: string;
  readonly volumeIndex?: number;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly layer1: MacroReviewLayer1Summary;
  readonly layer2?: MacroLayer2RubricOutput;
  readonly volumeLedger: MacroVolumeLedgerDigest;
  readonly authorHighlights?: readonly string[];
  readonly approvedMandates?: readonly string[];
}): SovereignHandoffResult {
  const autoFacts: MacroAutoFact[] = [];
  const proposedMandates: MacroProposedMandate[] = [];
  const pushFact = (
    code: string,
    chapterIds: string[],
    params: Record<string, string | number | boolean>,
    summary: string,
  ): void => {
    autoFacts.push({
      id: `fact_${autoFacts.length + 1}`,
      code,
      chapterIds,
      params,
      summary: summary.slice(0, 580),
    });
  };
  const pushMandate = (
    targetScope: MacroProposedMandate['targetScope'],
    proposal: string,
    rationale: string,
    extra?: { targetId?: string; relatedIssueCodes?: MacroIssueCode[] },
  ): void => {
    proposedMandates.push({
      id: `mandate_${proposedMandates.length + 1}`,
      targetScope,
      ...(extra?.targetId ? { targetId: extra.targetId } : {}),
      proposal: proposal.slice(0, 780),
      rationale: rationale.slice(0, 780),
      approvalState: 'pending_author_approval',
      ...(extra?.relatedIssueCodes?.length ? { relatedIssueCodes: extra.relatedIssueCodes } : {}),
    });
  };

  const {
    promiseFulfillment,
    pacingParams,
    unresolvedForeshadows,
    unresolvedInfoGaps,
    characterArcs,
  } = input.volumeLedger;
  pushFact(
    'macro.pacing_summary',
    [],
    {
      chapterCount: pacingParams.chapterCount,
      avgWordCountPerChapter: pacingParams.avgWordCountPerChapter,
      unresolvedThreadCount: pacingParams.unresolvedThreadCount,
      fulfillmentRate: promiseFulfillment.fulfillmentRate,
    },
    `本阶段共 ${pacingParams.chapterCount} 章，均字 ${pacingParams.avgWordCountPerChapter}，伏笔回收 ${promiseFulfillment.resolved}/${promiseFulfillment.total}，待续线索 ${pacingParams.unresolvedThreadCount} 条。`,
  );
  for (const fs of unresolvedForeshadows.slice(0, 12))
    pushFact(
      'macro.carry_over_foreshadow',
      [],
      { itemId: fs.itemId, status: fs.status, plantedOrder: fs.plantedOrder },
      `未结伏笔「${fs.title}」${fs.summary ? `：${fs.summary}` : ''}`,
    );
  for (const gap of unresolvedInfoGaps.slice(0, 8))
    pushFact(
      'macro.carry_over_info_gap',
      [],
      { itemId: gap.itemId, plantedOrder: gap.plantedOrder },
      `未揭信息差「${gap.title}」${gap.summary ? `：${gap.summary}` : ''}`,
    );
  for (const arc of characterArcs.slice(0, 10))
    pushFact(
      'macro.character_state_transition',
      arc.chapterId ? [arc.chapterId] : [],
      { entityId: arc.entityId, predicate: arc.predicate },
      `${arc.name} 的「${arc.predicate}」变化：${arc.fromValue ?? '初态'} -> ${arc.toValue}`,
    );

  for (const finding of input.layer1.findings) {
    if (finding.retconBridgeRecommended) {
      pushMandate(
        'outline',
        `【向前找补方案（retcon_bridge）】针对 ${finding.chapterIds.join('、')} 的历史遗留问题，建议在后续新章通过自然补笔或事件回响承接修复，不直接回改已沉淀历史章节。`,
        `该处之后已累计沉淀 ${String(finding.params.downstreamChapters ?? MACRO_RETCON_MIN_FOLLOWING_CHAPTERS)} 章以上，直接回改易引发因果断层。`,
        { targetId: finding.chapterIds[0], relatedIssueCodes: [finding.issueCode] },
      );
    } else if (
      finding.issueCode === 'volume_settlement_weak' ||
      finding.issueCode === 'post_volume_sag_risk'
    ) {
      pushMandate(
        'pacing',
        finding.issueCode === 'post_volume_sag_risk'
          ? '建议在下一卷开篇前补点一根具体悬念或欲望引线，避免卷末结算后进入空档期。'
          : '建议对照开书核心承诺补齐本卷关键兑现拍点，拉实阶段结算力度。',
        `客观核对显示阶段结算或续卷牵引力偏弱（回收率 ${Math.round(promiseFulfillment.fulfillmentRate * 100)}%）。`,
        { targetId: input.targetId, relatedIssueCodes: [finding.issueCode] },
      );
    } else if (finding.issueCode === 'author_flow_cold_streak') {
      pushMandate(
        'author_taste',
        `已连续 ${input.layer1.coldCraftStreak} 章保持纯主线推进，建议在下一合适过渡缝隙安排一小段个人偏爱笔墨保持写作鲜活感。`,
        '避免长时间纯流水线推进导致手感发干。',
        { relatedIssueCodes: ['author_flow_cold_streak'] },
      );
    }
  }
  if (input.layer2?.pivotSuggestion?.trim()) {
    pushMandate(
      'outline',
      input.layer2.pivotSuggestion.trim(),
      input.layer2.dropOffChapterId
        ? `连贯通读在 ${input.layer2.dropOffChapterId} 附近检测到明显追读倦怠拐点。`
        : '连贯通读建议对后续情节走向进行破局调整。',
      { targetId: input.layer2.dropOffChapterId ?? input.targetId },
    );
  }

  const mdLines: string[] = [
    `[volume_retrospective_handoff volume="${input.targetTitle || input.targetId}" index=${input.volumeIndex ?? 1} chapters=${input.startChapterOrder}-${input.endChapterOrder}]`,
    `fulfillment=${promiseFulfillment.resolved}/${promiseFulfillment.total} (${Math.round(promiseFulfillment.fulfillmentRate * 100)}%) | overdue=${promiseFulfillment.overdue} | pacing=chapters=${pacingParams.chapterCount} avgWords=${pacingParams.avgWordCountPerChapter} range=${pacingParams.minWordCount}-${pacingParams.maxWordCount} unresolvedThreads=${pacingParams.unresolvedThreadCount}`,
  ];
  if (unresolvedForeshadows.length > 0)
    mdLines.push(
      '[carry_over_foreshadows]',
      ...unresolvedForeshadows
        .slice(0, 12)
        .map(
          (fs) =>
            `- (${fs.kind}/${fs.status}${fs.deadlineOrder != null ? ` deadline<=ch${fs.deadlineOrder}` : ''}) ${fs.title}: ${fs.summary ?? ''}`,
        ),
    );
  if (unresolvedInfoGaps.length > 0)
    mdLines.push(
      '[carry_over_info_gaps]',
      ...unresolvedInfoGaps.slice(0, 8).map((gap) => `- ${gap.title}: ${gap.summary ?? ''}`),
    );
  if (characterArcs.length > 0)
    mdLines.push(
      '[volume_character_growth]',
      ...characterArcs
        .slice(0, 12)
        .map(
          (g) =>
            `- ${g.name}.${g.predicate}: ${g.fromValue ? `${g.fromValue} -> ` : '-> '}${g.toValue}`,
        ),
    );
  const cleanHighlights = (input.authorHighlights ?? []).map((h) => h.trim()).filter(Boolean);
  if (cleanHighlights.length > 0)
    mdLines.push('[author_highlights]', ...cleanHighlights.slice(0, 8).map((h) => `- ${h}`));
  const cleanMandates = (input.approvedMandates ?? []).map((m) => m.trim()).filter(Boolean);
  if (cleanMandates.length > 0)
    mdLines.push('[next_volume_mandates]', ...cleanMandates.slice(0, 6).map((m) => `- ${m}`));

  return {
    handoff: { autoFacts, proposedMandates },
    volumeRetrospectiveHandoffMarkdown: mdLines.join('\n'),
  };
}

const UPSTREAM_MODULE_MAP: Readonly<Record<MacroIssueCode, string>> = Object.freeze({
  homogenized_plot_solution: 'StoryPlannerAndDirector',
  power_cost_inflation: 'FiveAxisLedger',
  resource_scarcity_evaporation: 'FiveAxisLedger',
  character_growth_stagnation: 'CharacterPipelineAndRevealLedger',
  character_toolization: 'CharacterAgencyAndSceneCraft',
  character_voice_drift: 'DialogueVoiceFingerprint',
  world_amnesia_zero_aftermath: 'WorldSimTick',
  zombie_setting_asset: 'WorldSettingAndAssetUtilization',
  suspense_shelf_life_expired: 'PromiseRegistry',
  epistemic_gap_stall: 'EpistemicEngine',
  timeline_density_distortion: 'NarrativeTimeEngine',
  prose_style_drift: 'ProseStyleDriftLedger',
  cross_chapter_ai_cliche_ngram: 'ProseLintAndAntiSlop',
  depiction_repetition_fatigue: 'DepictionExposureTable',
  depiction_long_forget_gap: 'DepictionExposureTable',
  volume_settlement_weak: 'VolumeOutlineAndPromisePayoff',
  post_volume_sag_risk: 'VolumeTransitionHookPlanner',
  author_flow_cold_streak: 'AuthorTasteGovernance',
  ink_allocation_inverted: 'AuthorTasteGovernance',
});

export interface MacroUpstreamTelemetryRecord {
  readonly runId: string;
  readonly reviewId: string;
  readonly projectId: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly ratingScope: RatingScopeTag;
  readonly timestampIso: string;
  readonly refusalDegraded: boolean;
  readonly entries: Array<{
    readonly issueCode: MacroIssueCode;
    readonly upstreamModule: string;
    readonly severity: MacroIssueFinding['severity'];
    readonly chapterIds: string[];
    readonly retconBridgeRecommended: boolean;
  }>;
}

/** Asynchronously append deterministic upstream telemetry to `.closure/diagnostics/macro-upstream-telemetry.jsonl` (blocked in 00000/readonly). */
export function emitMacroUpstreamTelemetry(input: {
  readonly projectPath?: string;
  readonly projectId: string;
  readonly permissionMode?: 'readonly' | 'discussion' | 'suggest' | 'execution' | 'auto';
  readonly runId: string;
  readonly reviewId: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly ratingScope?: RatingScopeTag;
  readonly findings: readonly MacroIssueFinding[];
  readonly refusalDegraded?: boolean;
  readonly nowIso?: string;
}): {
  readonly written: boolean;
  readonly filePath?: string;
  readonly record: MacroUpstreamTelemetryRecord;
  readonly writePromise?: Promise<void>;
} {
  const ratingScope: RatingScopeTag = input.ratingScope === 'adult_only' ? 'adult_only' : 'general';
  const record: MacroUpstreamTelemetryRecord = {
    runId: input.runId,
    reviewId: input.reviewId,
    projectId: input.projectId,
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    ratingScope,
    timestampIso: input.nowIso ?? new Date().toISOString(),
    refusalDegraded: input.refusalDegraded === true,
    entries: input.findings.map((f) => ({
      issueCode: f.issueCode,
      upstreamModule: UPSTREAM_MODULE_MAP[f.issueCode],
      severity: f.severity,
      chapterIds: f.chapterIds,
      retconBridgeRecommended: f.retconBridgeRecommended,
    })),
  };
  if (
    !input.projectPath ||
    input.permissionMode === 'readonly' ||
    isShowcaseSandboxTarget({ projectId: input.projectId, projectPath: input.projectPath })
  ) {
    return { written: false, record };
  }
  const diagDir = path.join(input.projectPath, '.closure', 'diagnostics');
  const filePath = path.join(diagDir, 'macro-upstream-telemetry.jsonl');
  const line = `${JSON.stringify(record)}\n`;
  const writePromise = mkdir(diagDir, { recursive: true })
    .then(() => appendFile(filePath, line, 'utf8'))
    .catch(() => undefined);
  return { written: true, filePath, record, writePromise };
}
