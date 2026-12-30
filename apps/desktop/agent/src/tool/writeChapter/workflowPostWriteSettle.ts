import type { z } from 'zod';
import {
  autoCreatedChapterFileContent,
  buildAcceptStoryDecisions,
  describeAcceptSkip,
  planAutoCreateChapter,
  type ChapterAcceptArtifact,
  type RelationshipGraph,
  type SceneGraph,
} from '@closure/shared-contracts';
import { countCharacterCards } from '@closure/shared-contracts/agent-tools';
import { writeLintChapterLedger } from '../../lint/lintLedger';
import { nativeChapterModelMetadata } from '../../nodes/native-chapter-operation';
import type { ToolContext, ToolResult } from '../../types';
import {
  clearPendingStorySyncDraftNotice,
  recordPendingStorySyncDraftNotice,
} from '../batch-state';
import { persistCandidateTitlesToProjectYaml } from './dualTrackAndProjectLock';
import { readPlanEscalate, type writeChapterParams } from './paramsAndProjectInput';
import { triggerMilestoneCheckpointBestEffort } from './preWriteValveInput';
import type { PrepareChapterChainSessionResult } from './prepareSessionContext';
import {
  NEEDS_VERIFICATION_DISPLAY_CAP,
  applyStorySyncFeedback,
  clearSuspensionStreak,
  formatResearchSuspensionDetail,
  markSuspendedChapterInBatch,
  truncateQuoteForDisplay,
} from './storySyncAndSuspension';
import type { WorkflowChainExecutionOutcome } from './workflowChainExecution';
import type { WorkflowGateState } from './workflowPreFlightAndGuard';

export async function settleChapterPostWrite(args: {
  params: z.infer<typeof writeChapterParams>;
  ctx: ToolContext;
  author: NonNullable<ToolContext['manualChapter']>['author'] | ToolContext['nativeTurnReference'];
  preparedSession: PrepareChapterChainSessionResult;
  gateState: WorkflowGateState;
  execution: WorkflowChainExecutionOutcome;
}): Promise<ToolResult> {
  const { params, ctx, author, preparedSession, gateState, execution } = args;
  const { landingPlan, executionLanding } = gateState;
  const {
    project,
    initialArtifacts,
    directorPermissionMode,
    directorAutoApplyFlag,
    directorResult,
    pendingSceneGraphPatch,
    pendingPromisePatch,
    degradedWithoutSceneGraph,
    degradationNotice,
  } = preparedSession;
  const {
    summary,
    discardedLegacyPauseStage,
    acceptSkipReason,
    acceptSkipRunId,
    adjudication,
    planEscalationCard,
    auditRescueSuggestion,
    hasBlockFinding,
    contentDecisionRequired,
    isEscalatePause,
    authorContentDecision,
    planReviewOverriddenByAuthor,
    escalateSupersededByLeaderHandover,
  } = execution;

  const lines: string[] = [`status: ${summary.status}`];
  if (summary.draftTitle)
    lines.push(`draft: ${summary.draftTitle} (${summary.draftWordCount ?? 0} 字)`);
  if (summary.reviewVerdict) lines.push(`review verdict: ${summary.reviewVerdict}`);
  if (summary.routeDecision) {
    lines.push(`route: ${summary.routeDecision.decision} — ${summary.routeDecision.reason}`);
  }
  if ((summary.errors?.length ?? 0) > 0) lines.push(`errors: ${summary.errors.join('; ')}`);
  if (degradedWithoutSceneGraph && degradationNotice) lines.push('', degradationNotice);
  if (gateState.advisoryWarnings.length > 0) {
    lines.push(
      '',
      `【写前软提示（共 ${gateState.advisoryWarnings.length} 条，未阻断本章生成）】：`,
      ...gateState.advisoryWarnings.map((w) => `  · [${w.code}] ${w.message}`),
    );
  }

  const needsVerificationItems = summary.needsVerification ?? [];
  const needsVerificationTotal = summary.needsVerificationTotal ?? needsVerificationItems.length;
  if (
    summary.status !== 'failed' &&
    (summary.errors?.length ?? 0) === 0 &&
    needsVerificationItems.length > 0
  ) {
    lines.push(
      '',
      `【本章 ${needsVerificationTotal} 处建议查证】（真实性维判定超出把握——建议与作者商议后派研究员深查，查证结论经作者审落档，此处仅呈报不自动处理）：`,
    );
    for (const item of needsVerificationItems.slice(0, NEEDS_VERIFICATION_DISPLAY_CAP)) {
      const domain =
        typeof item.subClass === 'string' && item.subClass.trim().length > 0
          ? `（${item.subClass.trim()}）`
          : '';
      const reason = item.explanation ? `——${item.explanation}` : '';
      lines.push(`  · ${truncateQuoteForDisplay(item.quote)}${domain}${reason}`);
    }
    if (needsVerificationTotal > NEEDS_VERIFICATION_DISPLAY_CAP) {
      lines.push(`  · ……其余共 ${needsVerificationTotal} 处。`);
    }
  }

  if (discardedLegacyPauseStage !== null) {
    lines.push(
      '',
      `【快照迁移】上一条暂停链停在旧 ${discardedLegacyPauseStage} 停点（链流程重排后已退役）——已废弃该快照并按本次任务卡重新开跑本章。`,
    );
  }

  if (countCharacterCards(project.asset_cards) === 0) {
    lines.push(
      '【设定提示】本章写作时项目还没有任何角色卡——写手对人物的把握只能来自大纲与集纲的转述。建议下一章前为出场人物各建一张一句话基础卡（asset_cards_update），提升人物刻画的一致性。',
    );
  }

  if (summary.compileReport?.overloaded) {
    lines.push(
      `【复杂场景信号】本章任务卡与设定在自动瘦身（收窄状态快照、移出可自查段落）后规模估算仍约 ${summary.compileReport.total} tokens，超过机械警戒线——通常意味着本章场景过多或数据异常膨胀，不是质量问题。建议与作者商议拆章或清理膨胀数据；由人裁决，系统不会自动拦截。`,
    );
  }

  const isPaused = summary.status === 'paused';
  const savedBodyCheckpoint = ctx.skillExecutor!.getChainSnapshot?.(ctx.sessionId);
  const preExtractionLanding =
    savedBodyCheckpoint?.runId === summary.runId &&
    savedBodyCheckpoint?.artifacts.native_manual_pre_extraction_landing;
  const isStagePause =
    isPaused && !isEscalatePause && !escalateSupersededByLeaderHandover && !preExtractionLanding;

  if (isPaused && summary.researchSuspension) {
    const suspension = summary.researchSuspension;
    lines.push(
      '',
      `【本章挂起——出发核查${suspension.kind === 'research_contradiction' ? '发现任务卡与资料矛盾 / 写前偏离' : '多轮仍未通过'}，本章尚未动笔】`,
      ...formatResearchSuspensionDetail(suspension),
      '请核实以上证据后呈给作者决断：① 改任务卡 ② 改设定 ③ 维持原案。原生检查点与完整候选继续保留；本轮不自动跳章、终弃或重跑。' +
        '后续普通作者请求须明确内容意图；历史检查点、参与档位和旧信任设置本身不代表作者批准，也不授予新写入权限。',
      ...(await markSuspendedChapterInBatch(ctx, params.chapterId, suspension)),
    );
  } else if (isStagePause) {
    const stageLabel =
      summary.pausedStage === 'final'
        ? '终稿'
        : summary.pausedStage === 'draft'
          ? '草稿'
          : summary.pausedStage === 'brief'
            ? 'brief'
            : summary.pausedStage === 'verdict'
              ? '裁决'
              : 'checkpoint';
    lines.push(
      summary.pausedStage === 'final'
        ? `完整候选已保留在终稿检查点（自审环 ${summary.reviewSummary?.loopCount ?? 0} 轮${summary.reviewSummary ? `，审读结论 ${summary.reviewSummary.verdict || '（无）'}` : ''}），尚未落盘。后续由普通作者请求讨论、修改或提出准确执行范围。`
        : `链段在 ${stageLabel} 检查点保留草稿，尚未落盘；请通过普通作者请求说明后续内容意图。`,
    );
  }

  const isEscalate = summary.routeDecision?.decision === 'escalate_user';
  if (isEscalate) {
    lines.push('', '审读问题（仅供当前作者决断）：');
    for (const finding of summary.escalateFindings ?? []) {
      lines.push(
        `  · [${finding.severity}] "${finding.quote}"（${finding.location}）—— ${finding.explanation}`,
      );
    }
    if (hasBlockFinding) lines.push('BLOCK 硬违规仍需作者处理，任何参与档位或信任设置均不能替代。');
    if (adjudication) {
      lines.push(
        `裁决器参考分析：${adjudication.analysis}`,
        `参考倾向：${adjudication.recommendation} — ${adjudication.recommendationReason || '（无理由）'}`,
      );
      for (const option of adjudication.options)
        lines.push(`  · ${option.label}：${option.reason}`);
    } else lines.push('裁决器参考分析暂不可用；原始问题与候选仍保留，不自动采信或重跑。');
    if (auditRescueSuggestion) {
      lines.push(
        `【一键过审抢救建议】${auditRescueSuggestion.reason}` +
          `${auditRescueSuggestion.chapterId ? `（目标章节：${auditRescueSuggestion.chapterId}）` : ''}`,
      );
    }
  }

  const planEscalateCurrent = readPlanEscalate(summary);
  if (planEscalateCurrent) {
    lines.push(
      '',
      '【规划审核问题（仅供当前作者决断｜基于 brief-reviewer 实证 findings，未运行正文裁决器）】：',
    );
    if (planEscalateCurrent.summary) lines.push(`  摘要：${planEscalateCurrent.summary}`);
    for (const finding of planEscalateCurrent.findings) {
      lines.push(
        `  · [${finding.severity}] ${finding.dimension} — ${finding.note}${finding.grounding ? `（对照：${finding.grounding}）` : ''}`,
      );
    }
    if (planEscalationCard && planEscalationCard.methodologyQuestions.length > 0) {
      lines.push(
        '建议优先向作者确认的规划问题（可先调 scene_graph_update / outline_update 修正后再写章）：',
      );
      for (const q of planEscalationCard.methodologyQuestions) lines.push(`  ${q}`);
    }
  }
  if (contentDecisionRequired && !escalateSupersededByLeaderHandover) {
    lines.push(
      '内容问题与原生检查点已保留；本轮不自动落盘、续跑或选择裁决建议。后续通过普通作者请求讨论或修改。',
    );
  }
  if (summary.derivationStale === true) {
    lines.push(
      '【提取中断】完整正文已保留在原生检查点与草稿档案；未自动补写正文。既有衍生效果可能已发生，请核对原生回执，不会自动重跑。',
    );
    if (summary.errors.length) lines.push(`提取错误：${summary.errors.join('; ')}`);
  }

  const storySyncOutcome = await applyStorySyncFeedback({
    summary,
    ctx,
    permissionMode: directorPermissionMode,
    chapterId: summary.chapter_accept?.chapterId ?? params.chapterId,
    isPaused,
  });

  let autoCreatedAccept: ChapterAcceptArtifact | undefined;
  let candidateCreatePlan: NonNullable<ReturnType<typeof planAutoCreateChapter>> | undefined =
    landingPlan && summary.chapter_accept?.chapterId === landingPlan.stem ? landingPlan : undefined;
  if (
    !isPaused &&
    !summary.chapter_accept &&
    acceptSkipReason === 'no-chapter' &&
    summary.draftText !== undefined
  ) {
    const plan = landingPlan;
    const runId = acceptSkipRunId ?? summary.storySync?.runId;
    if (plan && runId) {
      candidateCreatePlan = plan;
      const storyDecisions = buildAcceptStoryDecisions({
        routeDecision: summary.routeDecision,
        episodeId: params.episodeId,
        runId,
        nowISO: new Date().toISOString(),
      });
      autoCreatedAccept = {
        chapterId: plan.stem,
        runId,
        candidate: {
          title: plan.title,
          content: autoCreatedChapterFileContent(plan, summary.draftText),
          ...(summary.draftWordCount !== undefined ? { wordCount: summary.draftWordCount } : {}),
        },
        ...(storyDecisions?.length ? { storyDecisions } : {}),
      };
    }
  }

  if (planReviewOverriddenByAuthor) {
    lines.push('【作者已显式放行写前规划冲突】已按当前规划直接进入正文写作。');
  }
  if (escalateSupersededByLeaderHandover) {
    const choiceText =
      authorContentDecision && 'text' in authorContentDecision ? authorContentDecision.text : '';
    lines.push(
      choiceText
        ? `【规划审阅暂停已交回主控】作者已确认「${choiceText}」，已清理本轮规划审阅暂停态（不会重复弹出任务卡审阅卡）；请按作者选择先修订规划/设定或先讨论，再重新发起 write_chapter。`
        : '【规划审阅暂停已交回主控】已清理本轮规划审阅暂停态（不会重复弹出任务卡审阅卡）；请按作者意见处理规划后再重新发起 write_chapter。',
    );
  }

  const metadata: Record<string, unknown> = {
    summary,
    ...nativeChapterModelMetadata(summary),
    ...(authorContentDecision ? { authorContentDecision } : {}),
    ...(planReviewOverriddenByAuthor ? { planReviewOverriddenByAuthor: true } : {}),
    ...(escalateSupersededByLeaderHandover ? { escalateSupersededByLeaderHandover: true } : {}),
    ...(degradedWithoutSceneGraph ? { degradedWithoutSceneGraph: true, degradationNotice } : {}),
    ...(gateState.advisoryWarnings.length > 0
      ? { prewriteAdvisoryWarnings: gateState.advisoryWarnings }
      : {}),
    ...(planEscalationCard ? { planEscalationCard } : {}),
    ...(auditRescueSuggestion ? { auditRescueSuggestion } : {}),
  };
  if (contentDecisionRequired || summary.status === 'error' || summary.status === 'aborted') {
    metadata.type = 'workbench-chapter-draft';
    metadata.candidate = summary.chapter_accept;
    metadata.draftContent = summary.draftText ?? summary.draftContent;
  }
  if (!isStagePause && isEscalate) {
    metadata.findings = {
      source: 'reader-audit',
      route: summary.routeDecision?.decision ?? 'escalate_user',
      ...(params.chapterId ? { chapterId: params.chapterId } : {}),
      items: summary.escalateFindings ?? [],
    };
  } else if (!isStagePause && !escalateSupersededByLeaderHandover && planEscalateCurrent) {
    metadata.findings = {
      source: 'plan-review',
      route: 'escalate',
      ...(params.chapterId ? { chapterId: params.chapterId } : {}),
      items: planEscalateCurrent.findings,
    };
  }

  let settleCheckpointTriggered = false;
  if (isStagePause) {
    metadata.type = 'workbench-chapter-draft';
    metadata.chainRunId = summary.runId;
    metadata.stage = summary.pausedStage;
    metadata.draftContent = summary.draftContent;
    metadata.incompleteOutput = summary.incompleteOutput;
    metadata.briefContent = summary.briefContent;
    metadata.readonly = true;
    lines.push('候选已保留在原生章节档案；尚未落盘。历史检查点不授予新的执行权限。');
  } else if (
    !contentDecisionRequired &&
    (summary.status === 'completed' || Boolean(preExtractionLanding)) &&
    (summary.chapter_accept || autoCreatedAccept)
  ) {
    const ca = summary.chapter_accept ?? autoCreatedAccept!;
    metadata.type = 'workbench-chapter-draft';
    metadata.candidate = ca;
    metadata.chainRunId = ca.runId;
    if (executionLanding && author && ctx.skillExecutor!.landChapterCandidate) {
      try {
        const landed = await ctx.skillExecutor!.landChapterCandidate(
          ctx.sessionId,
          ca,
          author,
          ctx.abort,
          candidateCreatePlan,
          params.episodeId,
        );
        if (
          landed.metadata?.type !== 'workbench-chapter-landed' ||
          landed.metadata.applied !== true
        )
          throw new Error('native-chapter-operation:landing-outcome-unproved');
        Object.assign(metadata, landed.metadata);
        if (summary.candidateTitles && summary.candidateTitles.length > 0) {
          metadata.candidateTitles = summary.candidateTitles;
          await persistCandidateTitlesToProjectYaml(
            ctx.projectPath,
            ca.chapterId,
            summary.candidateTitles,
            ctx.skillExecutor,
          );
        }
        metadata.derivedStatus = summary.status;
        clearSuspensionStreak(ctx.sessionId, params.episodeId);
        lines.push(landed.output);
        settleCheckpointTriggered = true;
        await triggerMilestoneCheckpointBestEffort(ctx, {
          category: 'chapter-settle',
          label: `定稿章节 ${ca.chapterId}${ca.candidate?.title ? `「${ca.candidate.title}」` : ''}`,
          episodeId: params.episodeId,
          chapterId: ca.chapterId,
        });
      } catch (error) {
        metadata.type = 'workbench-chapter-recovery';
        metadata.reason = error instanceof Error ? error.message : String(error);
        metadata.effectStatus = 'unverified';
        lines.push(
          `落盘未能得到完整确认；完整候选与原生检查点已保留，请核对实际文件/回执。不会自动重跑：${metadata.reason}`,
        );
      }
    } else {
      lines.push(
        `章节 ${ca.chapterId} 的完整候选已保留，尚未落盘。需要覆盖该目标与实际落盘工具的作者任务授权。`,
      );
    }
  } else if (isEscalate) {
    lines.push(
      `灰区内容问题尚需作者决断；完整候选保留，尚未落盘（${describeAcceptSkip(acceptSkipReason ?? 'no-chapter')}）。`,
    );
  } else if (summary.routeDecision?.decision === 'accept_as_truth') {
    lines.push(
      `warning: accept 未持久化——${describeAcceptSkip(acceptSkipReason ?? 'no-chapter')}。`,
    );
  }

  const contextDrafts: Array<{ field: string; value: unknown }> = [];
  if (directorResult?.infoReleaseMap && !directorAutoApplyFlag)
    contextDrafts.push({ field: 'info_release_map', value: directorResult.infoReleaseMap });
  if (directorResult?.emotionCurve && !directorAutoApplyFlag)
    contextDrafts.push({ field: 'emotion_curve', value: directorResult.emotionCurve });
  if (pendingSceneGraphPatch)
    contextDrafts.push({ field: 'scene_graph', value: pendingSceneGraphPatch });
  if (pendingPromisePatch)
    contextDrafts.push({ field: 'promise_registry', value: pendingPromisePatch });
  if (directorResult?.storyDecisionPatch)
    contextDrafts.push({ field: 'story_decisions', value: directorResult.storyDecisionPatch });
  if (contextDrafts.length) {
    metadata.contextDrafts = contextDrafts;
    lines.push('附带的规划/设定建议已保留为草稿材料；它们没有通过章节授权自动落盘。');
  }
  if (directorResult?.decisionNote) lines.push('', directorResult.decisionNote);

  if (storySyncOutcome) {
    metadata.storySyncDraftDescriptions = storySyncOutcome.patches;
    metadata.storySyncStage = storySyncOutcome.stage;
    lines.push(...storySyncOutcome.lines);
    const settledChapterId =
      summary.chapter_accept?.chapterId ?? autoCreatedAccept?.chapterId ?? params.chapterId;
    try {
      if (storySyncOutcome.stage.state === 'draft') {
        recordPendingStorySyncDraftNotice(ctx.projectPath, {
          episodeId: params.episodeId,
          ...(settledChapterId ? { chapterId: settledChapterId } : {}),
          runId: storySyncOutcome.stage.runId,
          patchCount: storySyncOutcome.patches.length,
          reason: storySyncOutcome.stage.reason ?? 'pending-review',
          recordedAt: Date.now(),
        });
      } else if (storySyncOutcome.stage.state === 'confirmed') {
        clearPendingStorySyncDraftNotice(ctx.projectPath, params.episodeId, settledChapterId);
      }
    } catch {
      // Best-effort pending draft notice.
    }
    if (!settleCheckpointTriggered && storySyncOutcome.stage.state === 'confirmed') {
      settleCheckpointTriggered = true;
      await triggerMilestoneCheckpointBestEffort(ctx, {
        category: 'chapter-settle',
        label: `故事反哺同步 ${settledChapterId ?? params.episodeId}`,
        episodeId: params.episodeId,
        ...(settledChapterId ? { chapterId: settledChapterId } : {}),
      });
    }
  }

  if (summary.archiveIssues && summary.archiveIssues.length > 0) {
    lines.push(
      '',
      `出发核查发现 ${summary.archiveIssues.length} 条档案议题（设定卡疑似过时或与正文矛盾——核查员只报告不改档案）：`,
    );
    for (const iss of summary.archiveIssues) lines.push(`  · ${iss.card_ref}：${iss.problem}`);
    lines.push('可与我讨论如何处理（改设定卡 / 暂记不理）。');
  }
  if (summary.driftWarnings && summary.driftWarnings.length > 0) {
    lines.push(
      '',
      `发现 ${summary.driftWarnings.length} 处故事时间漂移（本章提取的事件时间落在本章场景时间窗 [${summary.driftWarnings[0].windowMin}, ${summary.driftWarnings[0].windowMax}] 之外）：`,
    );
    for (const w of summary.driftWarnings) {
      lines.push(
        `  · ${w.sliceId}（storyTime ${w.storyTime}，在场景时间窗${w.direction === 'before' ? '之前' : '之后'}）`,
      );
    }
    lines.push('可与我讨论如何处理（核对场景图的故事时间 / 重提取该章世界状态）。');
  }

  if (!isPaused) {
    await writeLintChapterLedger({
      projectPath: ctx.projectPath,
      chapterId:
        summary.chapter_accept?.chapterId ?? autoCreatedAccept?.chapterId ?? params.chapterId,
      text: summary.draftText,
    });
  }

  return { title: `write_chapter: ${params.episodeId}`, output: lines.join('\n'), metadata };
}
