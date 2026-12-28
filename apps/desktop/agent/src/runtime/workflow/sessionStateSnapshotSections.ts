import type {
  BatchRunState,
  CreativeFieldKey,
  SceneGraphIssue,
  StaleChapterNoticeItem,
  StoryDecision,
  WorkbenchAuthority,
} from '@closure/shared-contracts';
import { BALANCED_ASK_CATEGORIES_DEFAULT } from '@closure/shared-contracts';
import { type SessionState } from '../../types';
import { renderForeignActiveBatchNotice } from './projectWorkStateNote';
import {
  clampIncidentMarkdownBytes,
  formatPinnedCraftGuideReminder,
  sanitizeInline,
  type PendingInquiryBranchSummary,
  type ProjectSessionRadarSummary,
} from './sessionStateProvidersAndRadar';
import type {
  LiveInquiryTreeBriefSummary,
  LiveReadingGraphBriefSummary,
  LiveStudioDraftBriefSummary,
} from './types/sessionInputTypes';

export function appendSessionStateTailSections(
  lines: string[],
  input: {
    session: SessionState;
    projectSessionRadar?: ProjectSessionRadarSummary;
    staleChapters?: readonly StaleChapterNoticeItem[];
    liveStudioDraftSummary?: LiveStudioDraftBriefSummary | null;
    liveInquiryTreeSummary?: LiveInquiryTreeBriefSummary | null;
    pendingInquiryBranches?: readonly PendingInquiryBranchSummary[] | null;
    liveReadingGraphSummary?: LiveReadingGraphBriefSummary | null;
    pinnedCraftGuideIds?: readonly string[];
    hindsightOpinionsBlock?: string | null;
    activeTargetTacticalSlice?: string | null;
    workbenchAuthority?: WorkbenchAuthority | null;
    openDecisions?: readonly StoryDecision[];
    openDecisionsTotal?: number;
    structureIssues?: readonly SceneGraphIssue[];
    structureIssuesTotal?: number;
    staleFields?: readonly CreativeFieldKey[];
    staleTotal?: number;
    activeBatch?: BatchRunState;
    foreignActiveBatch?: BatchRunState;
    runtimeIncidentsBlock?: string | null;
  },
): void {
  const {
    session,
    projectSessionRadar,
    staleChapters,
    liveStudioDraftSummary,
    liveInquiryTreeSummary,
    pendingInquiryBranches,
    liveReadingGraphSummary,
    pinnedCraftGuideIds,
    hindsightOpinionsBlock,
    activeTargetTacticalSlice,
    workbenchAuthority,
    openDecisions,
    openDecisionsTotal,
    structureIssues,
    structureIssuesTotal,
    staleFields,
    staleTotal,
    activeBatch,
    foreignActiveBatch,
    runtimeIncidentsBlock,
  } = input;

  if (projectSessionRadar && projectSessionRadar.otherSessions.length > 0) {
    const shown = projectSessionRadar.otherSessions.slice(0, 5);
    const formattedItems = shown.map((item) => {
      const cleanTitle = sanitizeInline(item.title || item.id).slice(0, 36);
      const roleTag = item.sessionRole === 'fork' ? ', 分叉' : '';
      return `「${cleanTitle}」(\`${item.id}\`, ${item.status}${roleTag}, ${item.messageCount}条, ${item.relativeUpdatedAt})`;
    });
    lines.push(
      `【项目会话雷达】本项目共 ${projectSessionRadar.totalSessions} 个主/分叉会话（除当前外还有 ${projectSessionRadar.otherCount} 个），近期其他会话（需回顾或接续时调用 recall_story(mode="sessions")）：`,
    );
    if (formattedItems.length <= 3) {
      for (const entry of formattedItems) lines.push(`  · ${entry}`);
    } else {
      for (let i = 0; i < formattedItems.length; i += 2) {
        lines.push(`  · ${formattedItems.slice(i, i + 2).join(' ； ')}`);
      }
    }
  }
  if (staleChapters && staleChapters.length > 0) {
    const shown = staleChapters.slice(0, 8);
    const chapterLines = shown.map((item) => {
      const titleText = item.title ? `「${sanitizeInline(item.title)}」` : '';
      const epText = item.episodeId ? `（${sanitizeInline(item.episodeId)}）` : '';
      const reasons = (item.staleReasons ?? []).map(sanitizeInline).filter(Boolean).slice(0, 3);
      return `  · ${sanitizeInline(item.chapterId)}${epText}${titleText}${reasons.length > 0 ? ` — 原因：${reasons.join('、')}` : ''}`;
    });
    const countLabel =
      staleChapters.length > shown.length
        ? `（此处列前 ${shown.length} 章 / 共 ${staleChapters.length} 章）`
        : `（共 ${staleChapters.length} 章）`;
    lines.push(
      `【待同步已改章节（2A 写后状态提醒）】${countLabel}：以下已写章节的正文已被修改，但对应的世界状态、伏笔、成长弧与摘要尚未同步回项目设定。在继续写新章或基于设定做重要查询前，请先主动提醒作者同步这些章节的状态；取得作者授权后可直接调用 sync_chapter_state（传入 chapterId / episodeId）完成等价 E 段状态回流，或引导作者点击写作页左侧章节栏顶部带橙色数字的刷新按钮 → 打开「作品资料」完成同步（请勿指引不存在的「一键同步本章状态」按钮）：`,
    );
    lines.push(chapterLines.join('\n'));
  }
  if (
    liveStudioDraftSummary &&
    (liveStudioDraftSummary.tabCount > 0 ||
      Boolean(liveStudioDraftSummary.lockedStylePackName?.trim()))
  ) {
    const activeTitle = liveStudioDraftSummary.activeTabTitle
      ? sanitizeInline(liveStudioDraftSummary.activeTabTitle)
      : '';
    const styleName = liveStudioDraftSummary.lockedStylePackName
      ? sanitizeInline(liveStudioDraftSummary.lockedStylePackName)
      : '';
    if (liveStudioDraftSummary.tabCount > 0) {
      const activePart = activeTitle ? `，当前活跃标签「${activeTitle}」` : '';
      const stylePart = styleName ? `；项目锁定画风包「${styleName}」` : '';
      lines.push(
        `【生图工作台实时草稿】当前打开 ${liveStudioDraftSummary.tabCount} 个草稿标签页${activePart}${stylePart}。当作者希望查看、微调提示词/画风/角色槽位或新建对比标签时，请先调用 studio_prompt_edit(action="read") 获取完整草稿与近期成图，再用 action="patch" | "create_tab" | "switch_tab" 实时写回界面。`,
      );
    } else if (styleName)
      lines.push(
        `【生图工作台实时状态】当前无打开的草稿标签页，项目锁定画风包「${styleName}」。如需协作编辑提示词或查询近期成图，可调用 studio_prompt_edit(action="read")。`,
      );
  }

  if (liveInquiryTreeSummary && liveInquiryTreeSummary.runs.length > 0) {
    lines.push(
      `【活跃深度创作 · 待补设定清单（共 ${liveInquiryTreeSummary.activeRunCount} 项活跃推演）】可随时按需加载 \`deep_inquiry_steer\` / \`deep_inquiry_decide\` / \`deep_inquiry_plan_change\` / \`deep_inquiry_control\` 实时协作调整后台推演：`,
    );
    for (const runBrief of liveInquiryTreeSummary.runs.slice(0, 3)) {
      lines.push(
        `  · 「${sanitizeInline(runBrief.title).slice(0, 40)}」(\`runId=${sanitizeInline(runBrief.runId)}\`, 状态=${runBrief.status}, 模式=${runBrief.executionMode}, 深度=L${runBrief.currentMaxDepthReached}/${runBrief.maxDepth}, 节点=${runBrief.completedNodes}/${runBrief.totalNodes} 活跃${runBrief.activeNodes})`,
      );
      for (const aw of runBrief.awaitingPrompts.slice(0, 2)) {
        lines.push(
          `    - [需要你确认 · L${aw.realDepth} · nodeId=${sanitizeInline(aw.nodeId)} · ${sanitizeInline(aw.kind)}] ${sanitizeInline(aw.title).slice(0, 36)}：${sanitizeInline(aw.summary).slice(0, 96)}`,
        );
      }
      if (runBrief.topOpenGap?.trim()) {
        lines.push(`    - 最高优先级缺口：${sanitizeInline(runBrief.topOpenGap).slice(0, 100)}`);
      }
      if (runBrief.decidedConstraints.length > 0) {
        const joined = runBrief.decidedConstraints
          .slice(0, 3)
          .map((c) => sanitizeInline(c).slice(0, 48))
          .join('；');
        lines.push(`    - 已裁决权威约束(${runBrief.decidedConstraints.length})：${joined}`);
      }
    }
  }
  const mergedPendingBranches: PendingInquiryBranchSummary[] = [];
  const seenPendingBranchRuns = new Set<string>();
  const pushPendingBranch = (item: PendingInquiryBranchSummary) => {
    if (item.mergeStatus !== 'ready_clean' && item.mergeStatus !== 'ready_conflict') return;
    const cleanRunId = item.runId.trim();
    const cleanBranch = item.branchName.trim();
    if (!cleanRunId || !cleanBranch || seenPendingBranchRuns.has(cleanRunId)) return;
    seenPendingBranchRuns.add(cleanRunId);
    mergedPendingBranches.push(item);
  };
  for (const item of pendingInquiryBranches ?? []) pushPendingBranch(item);
  for (const runBrief of liveInquiryTreeSummary?.runs ?? []) {
    const ext = runBrief as unknown as Record<string, unknown>;
    const meta = ext.branchMetadata as
      | {
          branchName?: unknown;
          mergeStatus?: unknown;
          mergeReport?: {
            conflicts?: unknown[];
            lockedConflictCount?: unknown;
            changedFiles?: unknown[];
          };
        }
      | undefined;
    const branchName =
      typeof meta?.branchName === 'string'
        ? meta.branchName
        : typeof ext.branchName === 'string'
          ? ext.branchName
          : '';
    const mergeStatus = (meta?.mergeStatus ?? ext.mergeStatus) as
      | PendingInquiryBranchSummary['mergeStatus']
      | undefined;
    if (branchName && (mergeStatus === 'ready_clean' || mergeStatus === 'ready_conflict')) {
      const conflictCount =
        typeof ext.conflictCount === 'number'
          ? ext.conflictCount
          : Array.isArray(meta?.mergeReport?.conflicts)
            ? meta.mergeReport.conflicts.length
            : 0;
      const lockedConflictCount =
        typeof ext.lockedConflictCount === 'number'
          ? ext.lockedConflictCount
          : typeof meta?.mergeReport?.lockedConflictCount === 'number'
            ? meta.mergeReport.lockedConflictCount
            : 0;
      const changedFileCount =
        typeof ext.changedFileCount === 'number'
          ? ext.changedFileCount
          : Array.isArray(meta?.mergeReport?.changedFiles)
            ? meta.mergeReport.changedFiles.length
            : undefined;
      pushPendingBranch({
        runId: runBrief.runId,
        title: runBrief.title,
        branchName,
        mergeStatus,
        conflictCount,
        lockedConflictCount,
        ...(changedFileCount !== undefined ? { changedFileCount } : {}),
      });
    }
  }
  if (mergedPendingBranches.length > 0) {
    lines.push(
      `【待合并深度推演影子分支（Shadow Branch · 共 ${mergedPendingBranches.length} 项待合并）】可按需加载 \`deep_inquiry_merge\` / \`deep_inquiry_discard_branch\`：`,
    );
    for (const b of mergedPendingBranches.slice(0, 3)) {
      const titlePart = b.title?.trim() ? `「${sanitizeInline(b.title).slice(0, 36)}」` : '';
      const conflicts = Math.max(0, Math.trunc(b.conflictCount ?? 0));
      const locked = Math.max(0, Math.trunc(b.lockedConflictCount ?? 0));
      const filesPart =
        typeof b.changedFileCount === 'number' ? `, 变更=${b.changedFileCount}文件` : '';
      const statusHint =
        b.mergeStatus === 'ready_clean'
          ? `status=ready_clean, 冲突=0${filesPart} — 无冲突，可引导作者一键直合或确认后调 deep_inquiry_merge`
          : `status=ready_conflict, 冲突=${conflicts}${locked > 0 ? `(锁定${locked})` : ''}${filesPart} — 请先调 deep_inquiry_read 审阅冲突并向作者提交合并方案`;
      lines.push(
        `  · ${titlePart}(\`runId=${sanitizeInline(b.runId)}\`, \`branch=${sanitizeInline(b.branchName)}\`, ${statusHint})`,
      );
    }
  }
  const resolvedReadingGraph = liveReadingGraphSummary ?? liveInquiryTreeSummary?.readingGraph;
  if (resolvedReadingGraph && resolvedReadingGraph.summaryLines.length > 0) {
    lines.push(
      `【活跃共读 · Reading DAG 图谱摘要（共 ${resolvedReadingGraph.totalSessions} 会话 / ${resolvedReadingGraph.totalTurns} 读解节点）】`,
    );
    for (const rawLine of resolvedReadingGraph.summaryLines.slice(0, 4)) {
      const cleaned = sanitizeInline(rawLine).slice(0, 180);
      if (cleaned) lines.push(`  ${cleaned}`);
    }
  }
  if (pinnedCraftGuideIds && pinnedCraftGuideIds.length > 0) {
    const pinnedReminder = formatPinnedCraftGuideReminder(pinnedCraftGuideIds);
    if (pinnedReminder) lines.push(pinnedReminder);
  }
  if (hindsightOpinionsBlock?.trim())
    lines.push(
      `【作者记忆与已确认创作偏好（Hindsight · 与写手同源）】\n${hindsightOpinionsBlock.trim().slice(0, 1800)}`,
    );
  if (activeTargetTacticalSlice?.trim())
    lines.push(
      `【活跃目标章/集战术切片（L2 TacticalSlice）】\n${activeTargetTacticalSlice.trim().slice(0, 2800)}`,
    );
  if (workbenchAuthority) {
    if (
      workbenchAuthority.state === 'execution' &&
      workbenchAuthority.grant &&
      workbenchAuthority.grant.revokedAtMs === undefined
    ) {
      const scope = workbenchAuthority.grant.scope;
      const head = `【当前工作台执行授权范围（WorkbenchAuthority · 压缩保活）】taskId=${sanitizeInline(scope.taskId)}；目标=${sanitizeInline(scope.goal).slice(0, 200)}；`;
      const termText =
        scope.termination.kind === 'task'
          ? `task:${sanitizeInline(scope.termination.taskId)}`
          : scope.termination.kind === 'continuing'
            ? `continuing(${sanitizeInline(scope.termination.condition).slice(0, 120)})`
            : `manual${scope.termination.condition ? `(${sanitizeInline(scope.termination.condition).slice(0, 120)})` : ''}`;
      const fmt = <T>(arr: T[], max: number, fn: (v: T) => string): string => {
        const suffix = arr.length > max ? ` …(共 ${arr.length} 项)` : '';
        return `${arr.slice(0, max).map(fn).join(', ')}${suffix}`;
      };
      lines.push(
        scope.termination.kind === 'manual'
          ? `${head}本会话已处于持久全量执行授权（已覆盖全部章节、设定、大纲、字段与写工具，终止边界=${termText}）。可直接调用对应写工具保存，无需再调用 workbench_request_execution 重复申请授权。`
          : `${head}已授权对象(targets)=[${fmt(scope.targets, 16, (t) => `${t.domain}:${sanitizeInline(t.id)}`)}]；已授权工具(toolIds)=[${fmt(scope.toolIds, 24, sanitizeInline)}]；终止边界=${termText}。仅限以上 targets 与 toolIds 内直接保存，超界必须重调 workbench_request_execution 申请。`,
      );
    }
    if (workbenchAuthority.question) {
      const q = workbenchAuthority.question;
      const proposedTargets = q.proposedScope.targets
        .slice(0, 10)
        .map((t) => `${t.domain}:${sanitizeInline(t.id)}`)
        .join(', ');
      const proposedTools = q.proposedScope.toolIds.slice(0, 16).map(sanitizeInline).join(', ');
      lines.push(
        `【待作者确认的工作台执行授权申请】questionId=${sanitizeInline(q.id)}；申请目标=${sanitizeInline(q.proposedScope.goal).slice(0, 160)}；拟操作对象=[${proposedTargets}]；拟用工具=[${proposedTools}]（等待作者明确同意前不可直接写正式作品）。`,
      );
    }
  }

  if (openDecisions && openDecisions.length > 0) {
    const decisionLines = openDecisions.map(
      (d) =>
        `  · [${d.id}] ${d.summary}（风险：${d.risk}${d.relatedEpisodeId ? `；关联：${d.relatedEpisodeId}` : '；全局'}）`,
    );
    const truncated = openDecisionsTotal !== undefined && openDecisionsTotal > openDecisions.length;
    const countLabel = truncated
      ? `（此处列前 ${openDecisions.length} 条 / 共 ${openDecisionsTotal} 条）`
      : '';
    lines.push(
      `未决创作决策（novel.story_decisions open，纯代码检测）：当前有以下待确认的创作决策${countLabel}——open 的解决者是作者本人（每章 brief #8 会警告主笔别当既定事实写）。若与作者本次指令相关（或作者长时间未处理），主动在回复里提出，引导作者确认（register 同 id open→decided）或明确放弃（drop）：`,
    );
    lines.push(decisionLines.join('\n'));
  } else if (openDecisions === undefined) {
    lines.push(
      `未决创作决策（novel.story_decisions open）：检查暂不可用（project.yaml 不可读），本轮不提供未决决策信息。`,
    );
  }

  if (structureIssues && structureIssues.length > 0) {
    const issueLines = structureIssues.map((iss) => {
      const targets = iss.targets.map((tgt) => tgt.id).join(', ');
      const sug = iss.suggestion ? `（建议：${iss.suggestion}）` : '';
      return `  · [${iss.severity}] ${iss.message}${targets ? `（涉及：${targets}）` : ''}${sug}`;
    });
    const truncated =
      structureIssuesTotal !== undefined && structureIssuesTotal > structureIssues.length;
    const countLabel = truncated
      ? `（此处列前 ${structureIssues.length} 条 / 共 ${structureIssuesTotal} 条；修了还会浮现剩余的，非新回归）`
      : '';
    lines.push(
      `结构健康度（当前 scene-graph 校验，纯代码检测）：当前结构有以下问题${countLabel}。若与作者本次指令相关，主动在回复里提出（指明问题 + 建议方向），由作者决定是否处理；作者要在 chat 里解决时，你调 scene_graph_update 工具产 bounded action patch（走 PatchReview 人审落地）：`,
    );
    lines.push(issueLines.join('\n'));
  } else if (structureIssues && structureIssues.length === 0) {
    lines.push(`结构健康度（当前 scene-graph 校验，纯代码检测）：当前结构无已知问题（校验通过）。`);
  } else if (structureIssues === undefined) {
    lines.push(
      `结构健康度（当前 scene-graph 校验）：结构校验暂不可用（project.yaml 不可读 / 无 scene_graph / 数据异常），本轮不提供结构议题。`,
    );
  }

  if (staleFields && staleFields.length > 0) {
    const fieldList = staleFields.join(', ');
    const count = staleTotal ?? staleFields.length;
    lines.push(
      `涟漪影响（当前 stale 待诊断）：当前有 ${count} 个创作字段标记为 stale（待诊断改动影响）：${fieldList}。作者要检查改动影响时（或在对话里说「检查改动影响」），你调 inspect_world({ mode: "impacts" }) tool——它读 stale 字段 + 纯代码缩小候选场 + 查 world state 累积状态 + scene 结构，判「实际受影响 + 影响类型」（找到了不是替你修了）。拿到 findings 后，在回复里按 severity 列出（error/warning/degraded 分级，前 N 条 + 总数标截断「前 N/共 M」防幻影回归），然后 present_result(awaiting_intent_confirmation=true) 等作者导演如何传播。`,
    );
    const autonomyHint =
      session.permissionMode === 'execution'
        ? '在当前真实授权范围内直接修改；遇到目标冲突或超出范围时专门问清。'
        : '只讨论与保存会话草稿；开始正式修改前专门问清许可与范围。';
    lines.push(
      `涟漪执行路由（拿到 inspect_world({ mode: "impacts" }) findings 后按 impactType 路由到既有工具，非新建执行器）：`,
      `- conflict/contradiction（计划与既有冲突）→ 提改计划：调 scene_graph_update（有界修改，受当前授权范围约束）或对应 field_update 工具（outline_update / overview_update / genre_contract_update / info_release_map_update / promise_ledger_update / emotion_curve_update）。`,
      `- stale-derivative（派生数据失效）→ 提重派生：调对应 field_update 工具让作者重新生成 outline/emotion_curve/etc.。`,
      `- 涉及正文的冲突（finding targets 是已写场景）→ 定点修：调 write_chapter 带 revisionIntent（选区精修），走 Epic 7 链路（revision-optimizer → runChapterChain redo → revision-guard → 词级 diff）。`,
      `- opportunity（新创作可能）→ 文字告诉作者新机会，作者决定是否用。`,
      `- no-impact / no-events（不需动 / 数据缺失）→ 不需动作；no-events 场告诉作者「需补提取 world state 后重诊」。`,
      `- dismiss：作者说「这场实际不受影响」时，调 dismiss_stale_fields 工具清对应字段 stale 标记（保存 stale:false）。`,
      `冲突灰区难判时（如「计划追正文 vs 正文追新计划」难裁决），在对话文字里给作者两选项由作者确认（V1 文字两选项；未来专属裁决器派发根 = TODO）。`,
      `Autonomy 映射：${autonomyHint}`,
      `执行完后调 present_result({awaiting_intent_confirmation:true, summary}) 收尾等作者确认下一步（mirror 涟漪流程收尾契约，3.3 线 D 自动生效）。`,
    );
  } else if (staleFields && staleFields.length === 0) {
    lines.push(`涟漪影响（当前 stale 待诊断）：当前所有创作字段均为最新，无待诊断改动。`);
  } else if (staleFields === undefined) {
    lines.push(
      `涟漪影响（当前 stale 待诊断）：stale 状态暂不可用（project.yaml 不可读），本轮不提供涟漪待诊断信息。`,
    );
  }

  if (activeBatch) {
    const gear = session.participationGear ?? activeBatch.gear ?? 'smart';
    const doneCount = activeBatch.doneSceneIds.length;
    const totalCount = activeBatch.orderedSceneIds.length;
    const doneSet = new Set(activeBatch.doneSceneIds);
    const suspendedActive = (activeBatch.suspendedSceneIds ?? []).filter((id) => !doneSet.has(id));
    const nextRunnable = activeBatch.orderedSceneIds.find(
      (id) => !doneSet.has(id) && !suspendedActive.includes(id),
    );
    lines.push('');
    lines.push(`## 批量写作协议（chat-fatigue 防护 · 参与档位=${gear}）`);
    lines.push(
      `当前批量（batchId=${activeBatch.batchId}）：${doneCount}/${totalCount} 场已完成` +
        `${nextRunnable ? `，下一场=${nextRunnable}` : '（待推进场已尽，待收口或决断挂起章）'}。` +
        `${suspendedActive.length > 0 ? `另有 ${suspendedActive.length} 场挂起（出发核查矛盾/超限，待作者决断后重写该章）。` : ''}` +
        `批量单位=线/幕（非场非章），边界=typed 锚点（core-anchor / secondary-anchor / fork-point）。`,
    );
    if (gear === 'smart') {
      lines.push(
        'smart 档（智能判轻重，默认主力）：批量前向作者通报走向单（不阻塞——通报后同轮继续推进）。' +
          '每场判轻重（你是语义裁判）：对照 start_batch / batch_status 返回的信号卡（锚点/Promise 节拍/情绪目标/信息释放/world-state 在场/大纲丰富度）' +
          '+ 题材承诺 + 作者意图判——重点场停下问该场 2-3 个关键创作选择（自然结束本轮等作者答，作者答后调 batch_status 续跑）；' +
          '非重点场直接调 write_chapter 写。发现大纲不合适→把「提议改大纲」作为问的一种（调 scene_graph_update 产 patch 走 PatchReview 人审）。',
        '信号卡每场带大纲丰富度（outlineRichness）：rich 场以大纲为主判；sparse/none 场勿依赖大纲--' +
          '以题材承诺（GenreContract commitments）+ 已写正文上下文 + world-state 在场信号判（大纲缺失不阻判，避免误判稀疏场为「没东西可写」）。',
      );
    } else if (gear === 'steer') {
      lines.push(
        'steer 档（掌舵）：批量前通报 + 逐场预告（写每场前一句话说明本场要做什么）。每场写前都问作者——' +
          '重点场细问 2-3 个关键创作选择，普通场快问一句确认即可。',
      );
    } else if (gear === 'balanced') {
      const cats = session.balancedAskCategories ?? BALANCED_ASK_CATEGORIES_DEFAULT;
      const catLabels = cats
        .map((c) =>
          c === 'protagonist_safety'
            ? '主角生死安危'
            : c === 'information_gap'
              ? '信息差关键抉择'
              : '方向转弯',
        )
        .join(' / ');
      lines.push(
        `balanced 档（平衡）：批量前走向单必须等作者确认后才开写（编译摘要=信任确认形态）。` +
          `每场只在你判断命中圈定类别（${catLabels}）时才问（是否命中是语义判断，归你），其余自控直写。`,
      );
    } else {
      lines.push(
        'hands_off 档（放手）：在真实作者任务范围内自主完成局部修订。规划、出发核查或审读明确要求作者内容决断时，必须停下提问；' +
          '历史 trustAdjudication 偏好不能代答、选择裁决建议或续跑。收尾呈现实际保存回执与保留草稿。',
      );
    }
    lines.push(
      '硬性打断穿透（与档位解耦）：write_chapter 返回 escalate findings 或 BLOCK（结构性问题/修订失败）时，必须停止逐场循环、向作者呈现 findings——' +
        '任何档位（含 hands_off + trustAdjudication=true）都不能代替当前作者内容决断；作者解决后按原生范围和实际来源核验后续请求。',
      '出发核查挂起（write_chapter 返回本章挂起——任务卡与资料矛盾/偏离须决断，或核查多轮未过）：该章跳过不重试，' +
        '**继续批量推进其他章**；把挂起明细呈给作者决断（改任务卡 / 改设定 / 维持原案），决断后按决断重调 write_chapter 重写该章（改了会自动重查，维持原案也会重新调查）。' +
        '挂起章的场已在批量状态标挂起（batch_status 可见），不会混入待推进。',
      '推进纪律：批量按场迭代、按章写（一章只写一次——write_chapter 带 chapterId，该章全部待写场随章写掉）；' +
        '不逐场汇报琐碎进度（chat-fatigue 是本协议的存在理由），只在档位协议规定处问、作者问时答；' +
        '批量中途作者说「继续」→ 先调 batch_status 对账再续跑。',
      '锚点收尾（一律）：到锚点或全部场完成 → 调 end_batch({outcome:"done"}) → 然后 present_result 收尾：' +
        'L0 全景（走向单回执——各章一行 verdict/字数摘要）+ 待验收项清单 + 若批量写作产生了 stale 字段，引导作者调 inspect_world({ mode: "impacts" }) 做涟漪诊断（3.4 Convention，stale 不丢）。',
    );
  } else if (foreignActiveBatch) {
    lines.push(renderForeignActiveBatchNotice(foreignActiveBatch));
  }
  if (runtimeIncidentsBlock && runtimeIncidentsBlock.trim().length > 0) {
    const clamped = clampIncidentMarkdownBytes(runtimeIncidentsBlock);
    if (clamped) lines.push(clamped);
  }
}
