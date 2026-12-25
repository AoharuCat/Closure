import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { compileDialogueAndInquiryRulesSummary } from '@closure/desktop-agent';
import { loadProject } from '../../sync';
import {
  WORKSPACE_DIRECTORY_NAME,
  applyAssetCardActions,
  applyEpisodeActions,
  applyPromiseActions,
  applySceneGraphActions,
  applySettingMdActions,
  assetCardActionSchema,
  assetCardSchema,
  assetCardsSchema,
  creativeBriefSchema,
  episodeActionSchema,
  episodeOutlineSchema,
  episodeOutlinesSchema,
  normalizeSettingMdContent,
  outlineV2Schema,
  promiseActionSchema,
  promiseRegistrySchema,
  relationshipGraphSchema,
  sceneGraphActionSchema,
  sceneGraphSchema,
  settingMdActionSchema,
  storyDecisionActionSchema,
  storyDecisionDraftSchema,
  type ActorAgendaStep,
  type AssetCard,
  type AssetCardAction,
  type AuthorApplyTarget,
  type AuthorProposalPayload,
  type CausalRipple,
  type ChapterBrief,
  type CreativeFieldKey,
  type DeepInquiryApplyPlanCandidateView,
  type DeepInquiryCreateInput,
  type DeepInquiryRunSummary,
  type DeepInquiryStageApplyInput,
  type DeepInquiryStageApplyResult,
  type EpisodeAction,
  type EpisodeOutline,
  type FactionWorldClock,
  type InquiryContradictionView,
  type InquiryDivergenceOptionView,
  type InquirySisterCardView,
  type Json,
  type PromiseAction,
  type SceneGraph,
  type SceneGraphAction,
  type SettingMdAction,
  type StoryDecisionAction,
  type WorldSimEdge,
} from '@closure/shared-contracts';
import { chapterBriefSchema } from '@closure/shared-contracts/agent-tools';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { slugifySettingDoc } from '@closure/shell-core/core/settingSlug';
import {
  authorApplicationLaneFor,
  normalizeSettingMdTargetSlug,
} from '../researchAuthor/authorApplicationLane';
import {
  CREATIVE_FIELD_DOC_KEY,
  observeCreativeFieldBaseline,
} from '@closure/pi-runtime-host/runtime/researchAuthor/authorApplicationState';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { getDeepInquiryStore, type StoredApplyPlanCandidate } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

export interface InquiryStageOutcomeItem {
  readonly candidateId: string;
  readonly targetKind: DeepInquiryApplyPlanCandidateView['targetKind'];
  readonly targetId: string;
  readonly creativeField?: string;
}

export interface ExtendedDeepInquiryStageApplyResult extends DeepInquiryStageApplyResult {
  readonly applied: InquiryStageOutcomeItem[];
  readonly staged: InquiryStageOutcomeItem[];
  readonly errors: string[];
}

export interface WorldSandboxActorAgendaPlan {
  readonly actorId: string;
  readonly actorName: string;
  readonly tier: 'S' | 'A';
  readonly agendaTitle: string;
  readonly publicStance: string;
  readonly privateScheme: string;
  readonly activeSuperiorityChips?: string[];
  readonly unmannedOutcome?: string;
  readonly nextCollisionEpisodeId?: string;
  readonly nextCollisionHint?: string;
  readonly steps: ActorAgendaStep[];
}

export interface WorldSandboxBranchPlan {
  readonly branchId: string;
  readonly title: string;
  readonly summary: string;
  readonly pros: string[];
  readonly cons: string[];
  readonly recommended?: boolean;
  readonly affectedChaptersHint?: string;
  readonly asOfEpisodeId?: string;
  readonly actorAgendaPlans: WorldSandboxActorAgendaPlan[];
  readonly factionClocks: FactionWorldClock[];
  readonly causalRipples: CausalRipple[];
  readonly simEdges: WorldSimEdge[];
}

export function buildWorldSandboxApplyPlanCandidates(input: {
  summary: DeepInquiryRunSummary;
  branches: readonly WorldSandboxBranchPlan[];
  sourceCardIds: readonly string[];
}): DeepInquiryApplyPlanCandidateView[] {
  return input.branches.slice(0, 3).map((branch) => {
    const actorLines = branch.actorAgendaPlans.map(
      (plan) =>
        `- **${plan.actorName}（${plan.tier}级）** · ${plan.agendaTitle}\n  - 明面立场：${plan.publicStance}\n  - 私下算计：${plan.privateScheme}\n  - 后续走子（${plan.steps.length} 步）：${plan.steps.map((s) => `${s.order}. ${s.title}`).join(' → ')}`,
    );
    const clockLines = branch.factionClocks.map(
      (clock) =>
        `- **${clock.title}**（${clock.segmentsFilled}/${clock.segmentsTotal} 格 · ${clock.stageLabel}）：${clock.nextStageEffectSummary}`,
    );
    const rippleLines = branch.causalRipples.map(
      (ripple) =>
        `- [${ripple.channelKind}] ${ripple.originEventSummary}（预计 ${ripple.etaStoryTimeDays} 天后抵达${ripple.estimatedArrivalEpisodeId ? ` · ${ripple.estimatedArrivalEpisodeId}` : ''}）`,
    );
    const edgeLines = branch.simEdges.map(
      (edge) =>
        `- [${edge.track}] ${edge.fromActorId} → ${edge.toActorId}（${edge.relationType}${edge.sentiment ? ` / ${edge.sentiment}` : ''}）：${edge.summary}`,
    );
    const markdownBody = [
      `# 世界沙盘暗流破局分支：${branch.title}`,
      '',
      branch.summary,
      '',
      '## 叙事收益',
      ...branch.pros.map((p) => `- ${p}`),
      '',
      '## 潜在代价与张力',
      ...branch.cons.map((c) => `- ${c}`),
      ...(actorLines.length > 0
        ? ['', '## 活棋手议程步进（ActorAgendaStep[]）', ...actorLines]
        : []),
      ...(clockLines.length > 0
        ? ['', '## 势力与宏观时钟（FactionWorldClock[]）', ...clockLines]
        : []),
      ...(rippleLines.length > 0 ? ['', '## 延迟因果涟漪（CausalRipple[]）', ...rippleLines] : []),
      ...(edgeLines.length > 0 ? ['', '## 明暗双局关系边（WorldSimEdge[]）', ...edgeLines] : []),
    ].join('\n');

    return {
      candidateId: branch.branchId,
      targetKind: 'world-undercurrent-plan',
      title: `暗流破局分支：${branch.title}`,
      targetLabel: '世界暗流模拟计划（world-undercurrent-plan）',
      summary: branch.summary,
      markdownBody,
      structuredPayload: branch,
      sourceCardIds: [...input.sourceCardIds],
    };
  });
}

function sha256Hex(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex');
}

function normalizeCreativeFieldTargetKey(
  rawField: StoredApplyPlanCandidate['creativeField'],
): Exclude<
  CreativeFieldKey,
  | 'world_setting'
  | 'growth_curve'
  | 'pacing_curve'
  | 'emotion_curve'
  | 'asset_cards'
  | 'info_release_map'
  | 'arc_registry'
  | 'creative_preferences'
> | null {
  switch (rawField) {
    case 'outline':
    case 'outline_v2':
      return 'outline';
    case 'episode_outlines':
      return 'episode_outlines';
    case 'scene_graph':
      return 'scene_graph';
    case 'creative_brief':
      return 'creative_brief';
    case 'promise_registry':
      return 'promise_registry';
    case 'relationship_graph':
      return 'relationship_graph';
    default:
      return null;
  }
}

export function buildInquiryApplyPlanCandidates(input: {
  summary: DeepInquiryRunSummary;
  cards: readonly InquirySisterCardView[];
  contradictions: readonly InquiryContradictionView[];
  divergenceOptions: readonly InquiryDivergenceOptionView[];
  narrativeReportMarkdown: string;
  asOfEpisodeId?: string;
  selectedOptionIds?: readonly string[];
  authorNote?: string;
  scenarioId?: DeepInquiryCreateInput['scenarioId'];
  worldSandboxBranches?: readonly WorldSandboxBranchPlan[];
}): StoredApplyPlanCandidate[] {
  const {
    summary,
    cards,
    contradictions,
    divergenceOptions,
    narrativeReportMarkdown,
    asOfEpisodeId,
    selectedOptionIds,
    authorNote,
    scenarioId,
    worldSandboxBranches,
  } = input;
  const runSlice = summary.runId.slice(0, 8);
  const completedCards = cards.filter((c) => c.status === 'completed');
  const completedCardIds = completedCards.map((c) => c.cardId);
  const safeBase = sanitizeDiskName(summary.title).slice(0, 32) || 'inquiry-setting';
  const candidates: StoredApplyPlanCandidate[] = [];

  if (
    (scenarioId === 'world-sandbox' || (worldSandboxBranches && worldSandboxBranches.length > 0)) &&
    worldSandboxBranches &&
    worldSandboxBranches.length > 0
  ) {
    const undercurrentCandidates = buildWorldSandboxApplyPlanCandidates({
      summary,
      branches: worldSandboxBranches,
      sourceCardIds: completedCardIds,
    });
    for (const cand of undercurrentCandidates) {
      // Stored as JSON in `inquiry_runs.apply_plan_json` and returned via `DeepInquiryApplyPlanCandidateView`.
      candidates.push(cand as unknown as StoredApplyPlanCandidate);
    }
  }
  const rulesSummary = summary.projectPath
    ? compileDialogueAndInquiryRulesSummary(summary.projectPath, { maxStyleChars: 400 })
    : '';
  const rulesFootnote = rulesSummary
    ? `\n\n---\n\n> **项目文风与尺度对齐备注**\n>\n> ${rulesSummary.split('\n').slice(0, 4).join('\n> ')}`
    : '';

  // 1. World / Setting Markdown proposal (`setting-md`)
  const settingMarkdownBody = narrativeReportMarkdown.includes('项目文风与尺度创作规则')
    ? narrativeReportMarkdown
    : `${narrativeReportMarkdown}${rulesFootnote}`;
  candidates.push({
    candidateId: `cand-setting-${runSlice}`,
    targetKind: 'setting-md',
    title: `沉淀设定档案：《${summary.title}》`,
    targetLabel: `settings/${safeBase}.md`,
    targetRelPath: `settings/${safeBase}.md`,
    summary: '将本次深度推演形成的核心规则、代价约束与风物细节暂存为项目设定文档提案。',
    markdownBody: settingMarkdownBody,
    structuredPayload: {
      settingId: safeBase,
      title: summary.title,
      targetRelPath: `settings/${safeBase}.md`,
      markdown: settingMarkdownBody,
    },
    sourceCardIds: completedCardIds,
  });

  // 2. Character / Lore Asset Cards proposal (`asset-cards`)
  const subtextNotes = contradictions
    .filter((c) => c.category === 'subjective_cognition' || c.category === 'dramatic_tension')
    .map((c) => `- **${c.title}**：表层「${c.claimA.text}」 vs 潜台词/真相「${c.claimB.text}」`)
    .join('\n');
  if (
    summary.genrePreset === 'romance-psychological' ||
    summary.genrePreset === 'mystery-asymmetry' ||
    contradictions.some(
      (c) => c.category === 'subjective_cognition' || c.category === 'dramatic_tension',
    ) ||
    completedCards.length > 0
  ) {
    const isPersonaFocus =
      summary.genrePreset === 'romance-psychological' ||
      summary.genrePreset === 'mystery-asymmetry' ||
      contradictions.some((c) => c.category === 'subjective_cognition');
    const cardSummary = (
      subtextNotes ||
      completedCards
        .slice(0, 2)
        .map((c) => `${c.sisterPersona}：${c.summaryExcerpt ?? c.question}`)
        .join('；') ||
      summary.rootQuestion
    ).slice(0, 240);
    const synthesizedCard: AssetCard = isPersonaFocus
      ? {
          id: `inq-char-${runSlice}`,
          type: 'character',
          name: `推演认知备忘：${summary.title.slice(0, 24)}`,
          summary: cardSummary,
          tags: ['deep-inquiry', summary.genrePreset],
          relationships: [],
          sourceRefs: [`deep-inquiry:${summary.runId}`],
          status: 'draft',
          visibility: 'author_only',
          details: {
            runId: summary.runId,
            subtextNotes: subtextNotes || undefined,
            authorNote: authorNote || undefined,
          },
        }
      : {
          id: `inq-lore-${runSlice}`,
          type: 'lore',
          name: `推演设定卡：${summary.title.slice(0, 24)}`,
          summary: cardSummary,
          tags: ['deep-inquiry', summary.genrePreset],
          relationships: [],
          sourceRefs: [`deep-inquiry:${summary.runId}`],
          status: 'draft',
          details: {
            runId: summary.runId,
            authorNote: authorNote || undefined,
          },
        };
    const loreCard: AssetCard | undefined =
      isPersonaFocus && contradictions.length > 0
        ? {
            id: `inq-lore-${runSlice}`,
            type: 'lore',
            name: `推演规则锚点：${summary.title.slice(0, 24)}`,
            summary: (contradictions[0]?.claimB.text || cardSummary).slice(0, 240),
            tags: ['deep-inquiry', summary.genrePreset, 'lore-anchor'],
            relationships: [],
            sourceRefs: [`deep-inquiry:${summary.runId}`],
            status: 'draft',
            details: {
              runId: summary.runId,
              contradictionId: contradictions[0]?.contradictionId,
            },
          }
        : undefined;
    const relationshipGraphActions = loreCard
      ? [
          {
            op: 'upsert_edge' as const,
            edge: {
              id: `rel-inq-${runSlice}`,
              fromCardId: synthesizedCard.id,
              toCardId: loreCard.id,
              relationType: 'secret' as const,
              label: contradictions[0]?.title?.slice(0, 48) || '推演因果关联',
              visibility: 'secret' as const,
              actuality: 'planned' as const,
            },
          },
        ]
      : undefined;
    candidates.push({
      candidateId: `cand-character-${runSlice}`,
      targetKind: 'asset-cards',
      title: isPersonaFocus
        ? '更新人物心理潜台词与认知边界卡片'
        : `沉淀世界设定卡片：《${summary.title}》`,
      targetLabel: '人物卡 / 资产卡（asset_cards）',
      summary: '同步推演得出的角色潜台词、NWM 视角信息隔离边界与核心设定卡片。',
      markdownBody:
        subtextNotes ||
        completedCards
          .slice(0, 2)
          .map((c) => `### ${c.sisterPersona}\n${c.summaryExcerpt ?? c.question}`)
          .join('\n\n'),
      structuredPayload: {
        card: synthesizedCard,
        ...(loreCard ? { cards: [synthesizedCard, loreCard] } : {}),
        ...(relationshipGraphActions ? { relationshipGraphActions } : {}),
      },
      sourceCardIds: completedCardIds,
    });
  }

  const chosenOption =
    (selectedOptionIds && selectedOptionIds.length > 0
      ? divergenceOptions.find((o) => selectedOptionIds.includes(o.optionId))
      : undefined) ??
    divergenceOptions.find((o) => o.recommended) ??
    divergenceOptions[0];

  // 3. Structural `outline_v2` conclusion & constraints (`creative-field`: `outline_v2`)
  const rulingConstraints = contradictions
    .filter((c) => c.authorRuling || c.recommendedDisposition)
    .slice(0, 4)
    .map((c) => {
      const disp = c.authorRuling?.disposition ?? c.recommendedDisposition;
      return `[${disp}] ${c.title}${c.authorRuling?.note ? `：${c.authorRuling.note}` : ''}`;
    });
  const outlineDesignNotes = [
    `[深度推演 ${runSlice}] ${summary.title}`,
    ...(chosenOption ? [`采纳走向：${chosenOption.title} — ${chosenOption.summary}`] : []),
    ...(authorNote ? [`作者拍板：${authorNote}`] : []),
  ].join('\n');
  const outlinePhaseId = `phase-inq-${runSlice}`;
  const outlinePhases = [
    {
      id: outlinePhaseId,
      title: (chosenOption?.title ?? summary.title).slice(0, 48),
      goal: (chosenOption?.summary ?? summary.rootQuestion).slice(0, 240),
      ...(contradictions[0]?.claimB.text
        ? { antagonist: contradictions[0].claimB.text.slice(0, 120) }
        : {}),
      ...(chosenOption?.pros[0] ? { climax: chosenOption.pros[0].slice(0, 160) } : {}),
      ...(chosenOption?.affectedChaptersHint
        ? { hook: chosenOption.affectedChaptersHint.slice(0, 120) }
        : {}),
    },
  ];
  const outlineTurningPoints = chosenOption
    ? [
        {
          type: 'secondary-anchor' as const,
          label: chosenOption.title.slice(0, 64),
          description: chosenOption.summary.slice(0, 240),
        },
      ]
    : [];
  candidates.push({
    candidateId: `cand-outline-v2-${runSlice}`,
    targetKind: 'creative-field',
    creativeField: 'outline_v2',
    title: `转入总大纲备注与约束：${summary.title}`,
    targetLabel: '总大纲备注与约束（outline_v2）',
    summary: chosenOption?.summary ?? '将推演确认的冲突约束与弧线设想结构化转入总大纲。',
    markdownBody: outlineDesignNotes,
    structuredPayload: {
      arc_design_notes: outlineDesignNotes,
      constraints: rulingConstraints,
      phases: outlinePhases,
      ...(outlineTurningPoints.length > 0 ? { major_turning_points: outlineTurningPoints } : {}),
      ...(summary.rootQuestion.trim()
        ? { main_goal_fallback: summary.rootQuestion.trim().slice(0, 240) }
        : {}),
      ...(chosenOption?.summary
        ? { central_conflict_fallback: chosenOption.summary.slice(0, 240) }
        : {}),
    },
    sourceCardIds: completedCardIds,
  });

  // 4. Structural `episode_outlines` & `scene_graph` & `chapterBrief` notes when plot divergence / episode anchor exists
  const hasEpisodeAndScene = Boolean(chosenOption || asOfEpisodeId || authorNote);
  if (hasEpisodeAndScene) {
    const targetEpisodeId = asOfEpisodeId?.trim() || 'ep-inquiry-' + runSlice;
    const epSummary = chosenOption
      ? `${chosenOption.title}：${chosenOption.summary}`
      : authorNote || summary.rootQuestion;
    const epHook = chosenOption?.pros[0] ?? chosenOption?.affectedChaptersHint;
    candidates.push({
      candidateId: `cand-episode-${runSlice}`,
      targetKind: 'creative-field',
      creativeField: 'episode_outlines',
      title: `转入分集细纲（${targetEpisodeId}）`,
      targetLabel: `分集细纲（episode_outlines · ${targetEpisodeId}）`,
      summary: epSummary,
      markdownBody: epSummary,
      structuredPayload: {
        episodeId: targetEpisodeId,
        patch: {
          phase_ref: outlinePhaseId,
          title: chosenOption
            ? chosenOption.title.slice(0, 40)
            : `推演剧情节点：${summary.title.slice(0, 24)}`,
          summary: epSummary,
          purpose: authorNote || `承接深度推演 ${runSlice} 核心决策`,
          ...(epHook ? { hook: epHook } : {}),
        },
        episodes: [
          {
            episodeId: targetEpisodeId,
            phase_ref: outlinePhaseId,
            title: chosenOption
              ? chosenOption.title.slice(0, 40)
              : `推演剧情节点：${summary.title.slice(0, 24)}`,
            summary: epSummary,
            purpose: authorNote || `承接深度推演 ${runSlice} 核心决策`,
            ...(epHook ? { hook: epHook } : {}),
            episodeRefs: [targetEpisodeId],
          },
        ],
      },
      sourceCardIds: completedCardIds,
    });

    candidates.push({
      candidateId: `cand-scene-${runSlice}`,
      targetKind: 'creative-field',
      creativeField: 'scene_graph',
      title: `转入场景图节点提案：${chosenOption?.title ?? summary.title}`,
      targetLabel: '场景图节点（scene_graph）',
      summary: '将推演选定剧情分支转入场景图待确认节点，供后续剧情编排串联。',
      markdownBody: epSummary,
      structuredPayload: {
        actions: [
          {
            op: 'add_scene',
            scene: {
              id: `scene-inq-${runSlice}`,
              lineTags: ['main'],
              ...(asOfEpisodeId ? { episodeId: asOfEpisodeId } : {}),
              storyTime: 0,
              presentationOrder: { chapter: 0, pos: 0 },
              title: (chosenOption?.title ?? summary.title).slice(0, 48),
              summary: epSummary.slice(0, 240),
              role: 'normal',
            },
          },
        ] satisfies SceneGraphAction[],
      },
      sourceCardIds: completedCardIds,
    });

    const briefNoteText = [
      `[推演备忘 ${runSlice}]`,
      ...(chosenOption ? [`剧情走向：${chosenOption.title}（${chosenOption.summary}）`] : []),
      ...(rulingConstraints.length > 0
        ? [`红队约束：${rulingConstraints.slice(0, 2).join('；')}`]
        : []),
      ...(authorNote ? [`作者指示：${authorNote}`] : []),
    ].join(' | ');
    const briefPatch: Partial<ChapterBrief> = {
      goal: (chosenOption?.summary ?? summary.rootQuestion).slice(0, 300),
      ...(chosenOption?.pros[0] ? { nextHook: chosenOption.pros[0] } : {}),
      ...(chosenOption?.cons[0] ? { doNotWrite: `防范代价：${chosenOption.cons[0]}` } : {}),
    };
    candidates.push({
      candidateId: `cand-brief-${runSlice}`,
      targetKind: 'creative-field',
      creativeField: 'creative_brief',
      title: `写入 chapterBrief 与创作简报备注（${asOfEpisodeId ?? '全局'}）`,
      targetLabel: '章节简报与创作备注（chapterBrief）',
      summary: briefNoteText,
      markdownBody: briefNoteText,
      structuredPayload: {
        episodeId: asOfEpisodeId,
        note: briefNoteText,
        chapterBriefPatch: briefPatch,
      },
      sourceCardIds: completedCardIds,
    });
  }

  // 5. Promise Registry (`promise_registry` 伏笔账本)
  if (contradictions.length > 0 || chosenOption || completedCards.length > 0) {
    const firstContradiction = contradictions[0];
    const promiseTitle = firstContradiction
      ? `伏笔核验：${firstContradiction.title}`.slice(0, 80)
      : `推演伏笔：${chosenOption?.title ?? summary.title}`.slice(0, 80);
    const promiseSummary = (
      firstContradiction
        ? `${firstContradiction.claimA.text} / ${firstContradiction.claimB.text}`
        : (chosenOption?.summary ?? summary.rootQuestion)
    ).slice(0, 240);
    const promiseAction: PromiseAction = {
      type: 'add_promise',
      promise: {
        id: `prom-inq-${runSlice}`,
        title: promiseTitle,
        summary: promiseSummary,
        ...(chosenOption?.pros[0] ? { payoffExpectation: chosenOption.pros[0].slice(0, 200) } : {}),
        source_type: 'agent',
        tags: ['deep-inquiry', summary.genrePreset],
      },
      ...(hasEpisodeAndScene
        ? {
            firstBeat: {
              sceneRef: `scene-inq-${runSlice}`,
              ...(asOfEpisodeId ? { episodeId: asOfEpisodeId } : {}),
              kind: 'plant' as const,
              note: promiseSummary,
            },
          }
        : {}),
    };
    candidates.push({
      candidateId: `cand-promise-${runSlice}`,
      targetKind: 'creative-field',
      creativeField: 'promise_registry',
      title: `登记伏笔账本提案：${promiseTitle}`,
      targetLabel: '伏笔账本（promise_registry）',
      summary: promiseSummary,
      markdownBody: `- **${promiseTitle}**：${promiseSummary}`,
      structuredPayload: {
        actions: [promiseAction] satisfies PromiseAction[],
      },
      sourceCardIds: completedCardIds,
    });
  }

  // 5. Story Decision ADR (`story-decision`)
  if (chosenOption) {
    const decisionDraft = {
      id: `inq-dec-${runSlice}`,
      summary: `剧情分支采纳：${chosenOption.title}`,
      reason: chosenOption.summary || summary.rootQuestion,
      alternatives: divergenceOptions
        .filter((o) => o.optionId !== chosenOption.optionId)
        .map((o) => `${o.title}：${o.summary}`),
      risk: chosenOption.cons.join('；') || '需核实与既有伏笔及时间线一致性',
      status: 'decided' as const,
      source: 'workbench' as const,
      landingState: '待章节正文落地',
      ...(asOfEpisodeId ? { relatedEpisodeId: asOfEpisodeId } : {}),
    };
    candidates.push({
      candidateId: `cand-outline-${runSlice}`,
      targetKind: 'story-decision',
      title: `记录剧情分歧拍板与章节钩子：${chosenOption.title}`,
      targetLabel: '剧情决策与细纲备忘（story_decisions）',
      summary: chosenOption.summary,
      markdownBody: [
        `# 剧情走向提案：${chosenOption.title}`,
        '',
        chosenOption.summary,
        '',
        '## 预期叙事收益',
        ...chosenOption.pros.map((p) => `- ${p}`),
        '',
        '## 需防范代价',
        ...chosenOption.cons.map((c) => `- ${c}`),
      ].join('\n'),
      structuredPayload: {
        actions: [{ op: 'register', decision: decisionDraft }] satisfies StoryDecisionAction[],
      },
      sourceCardIds: completedCardIds,
    });
  }

  return candidates;
}

function buildUniqueSettingInsertAfterAction(
  existingText: string,
  title: string,
  markdownBody: string,
): SettingMdAction | null {
  const normalized = normalizeSettingMdContent(existingText) ?? existingText;
  const trimmedEnd = normalized.trimEnd();
  if (!trimmedEnd) return null;
  const cleanTitle = title.replace(/\r?\n/g, ' ').trim() || '推演补充';
  const insertion = `\n\n---\n\n## ${cleanTitle}\n\n${markdownBody.trim()}\n`;

  const lines = trimmedEnd.split('\n');
  for (let count = 1; count <= Math.min(lines.length, 6); count++) {
    const quote = lines.slice(-count).join('\n').trim();
    if (!quote) continue;
    const idx = trimmedEnd.lastIndexOf(quote);
    const prefix = idx > 0 ? trimmedEnd.slice(Math.max(0, idx - 120), idx) : '';
    const candidate: SettingMdAction = {
      op: 'insert_after',
      anchor: prefix ? { quote, prefix } : { quote },
      insertion,
    };
    if (applySettingMdActions(existingText, [candidate]).ok) {
      return candidate;
    }
  }

  const fullAction: SettingMdAction = {
    op: 'insert_after',
    anchor: { quote: trimmedEnd },
    insertion,
  };
  return applySettingMdActions(existingText, [fullAction]).ok ? fullAction : null;
}

function buildSettingMdApplyTarget(
  projectRoot: string,
  candidate: StoredApplyPlanCandidate,
): { ok: true; target: AuthorApplyTarget } | { ok: false; error: string } {
  const slug =
    candidate.targetRelPath !== undefined
      ? normalizeSettingMdTargetSlug(candidate.targetRelPath)
      : slugifySettingDoc(candidate.title || candidate.candidateId);
  if (!slug) {
    return {
      ok: false,
      error: `设定目标路径无效或存在越界风险：${candidate.targetRelPath ?? candidate.candidateId}`,
    };
  }
  const relPath = `settings/${slug}.md`;
  const fullAbs = path.join(projectRoot, relPath);
  assertWithinProject(projectRoot, fullAbs);

  const exists = existsSync(fullAbs);
  const rawBytes = exists ? readFileSync(fullAbs) : undefined;
  const beforeText = rawBytes ? decodeFileToUtf8(rawBytes) : '';
  const isCreate = !exists || beforeText.trim().length === 0;

  let action: SettingMdAction | null;
  if (isCreate) {
    action = {
      op: 'create_file',
      title: candidate.title.replace(/\r?\n/g, ' ').trim() || slug,
      content: candidate.markdownBody.trim(),
      type: 'world-setting',
      tags: ['deep-inquiry'],
    };
  } else {
    action = buildUniqueSettingInsertAfterAction(
      beforeText,
      candidate.title,
      candidate.markdownBody,
    );
    if (!action) {
      return {
        ok: false,
        error: `设定文档 ${relPath} 无法定位唯一追加锚点（anchor-not-unique）`,
      };
    }
  }

  const schemaCheck = settingMdActionSchema.safeParse(action);
  if (!schemaCheck.success) {
    return {
      ok: false,
      error: `setting-md 动作校验失败：${schemaCheck.error.issues[0]?.message ?? 'invalid-action'}`,
    };
  }

  const appliedPreview = applySettingMdActions(exists ? beforeText : undefined, [action], {
    settingId: slug,
  });
  if (!appliedPreview.ok) {
    return {
      ok: false,
      error: `setting-md 预演校验失败：${appliedPreview.reason}`,
    };
  }

  const normalizedBefore = normalizeSettingMdContent(exists ? beforeText : '') ?? '';
  return {
    ok: true,
    target: {
      targetKind: 'setting-md',
      targetId: relPath,
      ops: [action],
      preview: {
        before: normalizedBefore,
        after: appliedPreview.content,
        created: isCreate,
      },
      baseline: exists
        ? {
            absent: false,
            fileSha256: sha256Hex(beforeText),
            byteSha256: sha256Hex(rawBytes!),
          }
        : { absent: true },
    },
  };
}

function buildAssetCardsApplyTarget(
  candidate: StoredApplyPlanCandidate,
  doc: Record<string, unknown> | null,
  requireProjectBaseline: boolean,
): { ok: true; target: AuthorApplyTarget } | { ok: false; error: string } {
  if (requireProjectBaseline && !doc) {
    return { ok: false, error: 'asset_cards 提案需要有效 project.yaml 以生成精确基线' };
  }
  const currentRaw = (doc?.asset_cards as unknown) ?? [];
  const currentParse = assetCardsSchema.safeParse(currentRaw);
  if (!currentParse.success) {
    return { ok: false, error: `现有 asset_cards 校验失败：${currentParse.error.message}` };
  }
  const currentCards: AssetCard[] = currentParse.data;
  const payload = candidate.structuredPayload as
    | Record<string, unknown>
    | AssetCard
    | AssetCard[]
    | undefined;

  let ops: AssetCardAction[] = [];
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const cardParse = assetCardSchema.safeParse(item);
      if (!cardParse.success) {
        return {
          ok: false,
          error: `asset_cards 卡片结构无效：${cardParse.error.issues[0]?.message ?? cardParse.error.message}`,
        };
      }
      const card = cardParse.data;
      ops.push(
        currentCards.some((c) => c.id === card.id)
          ? { op: 'update_card', cardId: card.id, patch: { ...card } }
          : { op: 'add_card', card },
      );
    }
  } else if (
    payload &&
    typeof payload === 'object' &&
    Array.isArray((payload as { ops?: unknown }).ops)
  ) {
    for (const rawOp of (payload as { ops: unknown[] }).ops) {
      const opParse = assetCardActionSchema.safeParse(rawOp);
      if (!opParse.success) {
        return {
          ok: false,
          error: `asset_cards 操作无效：${opParse.error.issues[0]?.message ?? opParse.error.message}`,
        };
      }
      ops.push(opParse.data);
    }
  } else if (
    payload &&
    typeof payload === 'object' &&
    Array.isArray((payload as { cards?: unknown }).cards)
  ) {
    for (const rawCard of (payload as { cards: unknown[] }).cards) {
      const cardParse = assetCardSchema.safeParse(rawCard);
      if (!cardParse.success) {
        return {
          ok: false,
          error: `asset_cards 卡片结构无效：${cardParse.error.issues[0]?.message ?? cardParse.error.message}`,
        };
      }
      const card = cardParse.data;
      ops.push(
        currentCards.some((c) => c.id === card.id)
          ? { op: 'update_card', cardId: card.id, patch: { ...card } }
          : { op: 'add_card', card },
      );
    }
  } else if (payload && typeof payload === 'object') {
    const rawCard = 'card' in payload ? (payload as { card: unknown }).card : payload;
    const cardParse = assetCardSchema.safeParse(rawCard);
    if (!cardParse.success) {
      return {
        ok: false,
        error: `asset_cards 卡片结构无效：${cardParse.error.issues[0]?.message ?? cardParse.error.message}`,
      };
    }
    const card = cardParse.data;
    ops = [
      currentCards.some((c) => c.id === card.id)
        ? { op: 'update_card', cardId: card.id, patch: { ...card } }
        : { op: 'add_card', card },
    ];
  } else {
    const fallbackCard = assetCardSchema.safeParse({
      id: `inq-card-${sanitizeDiskName(candidate.candidateId).slice(0, 24)}`,
      type: 'lore',
      name: candidate.title.slice(0, 48) || candidate.candidateId,
      summary: (candidate.summary || candidate.markdownBody).slice(0, 240),
      tags: ['deep-inquiry'],
      relationships: [],
      sourceRefs: candidate.sourceCardIds,
      status: 'draft',
    });
    if (!fallbackCard.success) {
      return { ok: false, error: `asset_cards 默认卡片生成无效：${fallbackCard.error.message}` };
    }
    ops = [
      currentCards.some((c) => c.id === fallbackCard.data.id)
        ? {
            op: 'update_card',
            cardId: fallbackCard.data.id,
            patch: { summary: fallbackCard.data.summary },
          }
        : { op: 'add_card', card: fallbackCard.data },
    ];
  }

  if (ops.length === 0) {
    return { ok: false, error: 'asset_cards 提案未包含有效操作' };
  }

  const projected = applyAssetCardActions(currentCards, ops);
  const projectedParse = assetCardsSchema.safeParse(projected);
  if (!projectedParse.success) {
    return {
      ok: false,
      error: `asset_cards 投影校验失败：${projectedParse.error.issues[0]?.message ?? projectedParse.error.message}`,
    };
  }

  const observed = doc ? observeCreativeFieldBaseline(doc, 'asset_cards') : undefined;
  const baseline = observed ?? {
    fieldVersion: 0,
    valueSha256: canonicalJsonHash((currentRaw ?? null) as Json),
    locked: false,
  };
  return {
    ok: true,
    target: {
      targetKind: 'asset-cards',
      targetId: 'asset_cards',
      ops,
      outputFieldVersion: baseline.fieldVersion + 1,
      baseline,
    },
  };
}

export function buildCreativeFieldApplyTarget(
  candidate: StoredApplyPlanCandidate,
  summary: DeepInquiryRunSummary,
  doc: Record<string, unknown> | null,
  requireProjectBaseline: boolean,
): { ok: true; target: AuthorApplyTarget } | { ok: false; error: string } {
  const fieldKey = normalizeCreativeFieldTargetKey(candidate.creativeField);
  if (!fieldKey) {
    return {
      ok: false,
      error: `不支持或缺失 creativeField 类型：${String(candidate.creativeField)}`,
    };
  }
  if (requireProjectBaseline && !doc) {
    return { ok: false, error: `${fieldKey} 提案需要有效 project.yaml 以生成精确基线` };
  }

  const docKey = CREATIVE_FIELD_DOC_KEY[fieldKey];
  const currentValue = doc ? (doc[docKey] ?? undefined) : undefined;
  const payload = candidate.structuredPayload;
  let nextData: unknown;

  if (fieldKey === 'outline') {
    const baseOutline = (
      currentValue && typeof currentValue === 'object' ? currentValue : {}
    ) as Record<string, unknown>;
    const patch = (payload && typeof payload === 'object' ? payload : {}) as Record<
      string,
      unknown
    >;
    const existingNotes =
      typeof baseOutline.arc_design_notes === 'string' ? baseOutline.arc_design_notes.trim() : '';
    const incomingNotes =
      typeof patch.arc_design_notes === 'string'
        ? patch.arc_design_notes.trim()
        : candidate.markdownBody.trim();
    const mergedNotes =
      existingNotes && incomingNotes && !existingNotes.includes(incomingNotes)
        ? `${existingNotes}\n\n${incomingNotes}`
        : incomingNotes || existingNotes || undefined;
    const existingConstraints = Array.isArray(baseOutline.constraints)
      ? baseOutline.constraints.filter((c): c is string => typeof c === 'string')
      : [];
    const incomingConstraints = Array.isArray(patch.constraints)
      ? patch.constraints.filter((c): c is string => typeof c === 'string')
      : [];
    const mergedConstraints = [...new Set([...existingConstraints, ...incomingConstraints])];

    const existingPhases = Array.isArray(baseOutline.phases) ? [...baseOutline.phases] : [];
    const mergedPhases = (() => {
      if (!Array.isArray(patch.phases))
        return patch.phases !== undefined ? patch.phases : existingPhases;
      const byId = new Map<string, Record<string, unknown>>();
      const out: unknown[] = [];
      for (const item of existingPhases) {
        if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
          const rec = { ...(item as Record<string, unknown>) };
          byId.set(String(rec.id), rec);
          out.push(rec);
        } else {
          out.push(item);
        }
      }
      for (const item of patch.phases) {
        if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
          const rec = item as Record<string, unknown>;
          const id = String(rec.id);
          const existing = byId.get(id);
          if (existing) {
            Object.assign(existing, rec);
          } else {
            const copy = { ...rec };
            byId.set(id, copy);
            out.push(copy);
          }
        } else {
          out.push(item);
        }
      }
      return out;
    })();

    const existingTurning = Array.isArray(baseOutline.major_turning_points)
      ? [...baseOutline.major_turning_points]
      : [];
    const mergedTurning = (() => {
      if (!Array.isArray(patch.major_turning_points)) {
        return patch.major_turning_points !== undefined
          ? patch.major_turning_points
          : existingTurning;
      }
      const seenLabels = new Set(
        existingTurning
          .map((tp) =>
            tp && typeof tp === 'object' ? String((tp as { label?: unknown }).label ?? '') : '',
          )
          .filter(Boolean),
      );
      const out = [...existingTurning];
      for (const tp of patch.major_turning_points) {
        const label =
          tp && typeof tp === 'object' ? String((tp as { label?: unknown }).label ?? '') : '';
        if (label && seenLabels.has(label)) continue;
        if (label) seenLabels.add(label);
        out.push(tp);
      }
      return out;
    })();

    const { main_goal_fallback, central_conflict_fallback, ...restPatch } = patch;
    const resolvedMainGoal =
      typeof restPatch.main_goal === 'string' && restPatch.main_goal.trim()
        ? restPatch.main_goal
        : typeof baseOutline.main_goal === 'string' && baseOutline.main_goal.trim()
          ? baseOutline.main_goal
          : typeof main_goal_fallback === 'string' && main_goal_fallback.trim()
            ? main_goal_fallback
            : baseOutline.main_goal;
    const resolvedCentralConflict =
      typeof restPatch.central_conflict === 'string' && restPatch.central_conflict.trim()
        ? restPatch.central_conflict
        : typeof baseOutline.central_conflict === 'string' && baseOutline.central_conflict.trim()
          ? baseOutline.central_conflict
          : typeof central_conflict_fallback === 'string' && central_conflict_fallback.trim()
            ? central_conflict_fallback
            : baseOutline.central_conflict;

    const merged = {
      ...baseOutline,
      ...restPatch,
      ...(resolvedMainGoal !== undefined ? { main_goal: resolvedMainGoal } : {}),
      ...(resolvedCentralConflict !== undefined
        ? { central_conflict: resolvedCentralConflict }
        : {}),
      ...(mergedPhases !== undefined ? { phases: mergedPhases } : {}),
      ...(mergedTurning !== undefined ? { major_turning_points: mergedTurning } : {}),
      ...(mergedNotes !== undefined ? { arc_design_notes: mergedNotes } : {}),
      constraints: mergedConstraints,
    };
    const parsed = outlineV2Schema.safeParse(merged);
    if (!parsed.success) {
      return {
        ok: false,
        error: `outline_v2 结构校验失败：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      };
    }
    nextData = parsed.data;
  } else if (fieldKey === 'episode_outlines') {
    let existingEpisodes: EpisodeOutline[] = [];
    if (currentValue !== undefined && currentValue !== null) {
      if (!Array.isArray(currentValue)) {
        return { ok: false, error: 'existing-episode-outlines-invalid' };
      }
      const existingParse = episodeOutlinesSchema.safeParse(currentValue);
      if (!existingParse.success) {
        return { ok: false, error: 'existing-episode-outlines-invalid' };
      }
      existingEpisodes = existingParse.data;
    }
    if (Array.isArray(payload)) {
      const parsed = episodeOutlinesSchema.safeParse(payload);
      if (!parsed.success) {
        return {
          ok: false,
          error: `episode_outlines 校验失败：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
        };
      }
      const acts: EpisodeAction[] = parsed.data.map((ep) =>
        existingEpisodes.some((x) => x.id === ep.id)
          ? { op: 'update_episode', episodeId: ep.id, patch: ep }
          : { op: 'add_episode', episode: ep },
      );
      nextData = applyEpisodeActions(existingEpisodes, acts);
    } else if (
      payload &&
      typeof payload === 'object' &&
      Array.isArray((payload as { actions?: unknown }).actions)
    ) {
      const actions: EpisodeAction[] = [];
      for (const rawAct of (payload as { actions: unknown[] }).actions) {
        const parsedAct = episodeActionSchema.safeParse(rawAct);
        if (!parsedAct.success) {
          return {
            ok: false,
            error: `episode_outlines action 校验失败：${parsedAct.error.issues[0]?.message ?? parsedAct.error.message}`,
          };
        }
        actions.push(parsedAct.data);
      }
      nextData = applyEpisodeActions(existingEpisodes, actions);
    } else if (
      payload &&
      typeof payload === 'object' &&
      Array.isArray((payload as { episodes?: unknown }).episodes)
    ) {
      const actions: EpisodeAction[] = [];
      let nextIndex = existingEpisodes.length;
      const seenIds = new Set(existingEpisodes.map((e) => e.id));
      for (const rawEp of (payload as { episodes: unknown[] }).episodes) {
        if (!rawEp || typeof rawEp !== 'object') {
          return { ok: false, error: 'episode_outlines episodes 条目无效' };
        }
        const epRec = rawEp as Record<string, unknown>;
        const targetEpId =
          typeof epRec.episodeId === 'string' && epRec.episodeId.trim()
            ? epRec.episodeId.trim()
            : typeof epRec.id === 'string' && epRec.id.trim()
              ? epRec.id.trim()
              : `ep-inq-${summary.runId.slice(0, 8)}-${nextIndex + 1}`;
        const {
          episodeId: _ignoredEpId,
          sort_order,
          episodeRefs: _ignoredRefs,
          ...patchFields
        } = epRec;
        const resolvedIndex =
          typeof epRec.index === 'number'
            ? epRec.index
            : typeof sort_order === 'number'
              ? sort_order
              : nextIndex;
        if (seenIds.has(targetEpId)) {
          const actParse = episodeActionSchema.safeParse({
            op: 'update_episode',
            episodeId: targetEpId,
            patch: {
              ...patchFields,
              ...(typeof sort_order === 'number' ? { index: sort_order } : {}),
            },
          });
          if (!actParse.success) {
            return {
              ok: false,
              error: `episode_outlines 集纲构建失败：${actParse.error.issues[0]?.message ?? actParse.error.message}`,
            };
          }
          actions.push(actParse.data);
        } else {
          seenIds.add(targetEpId);
          const actParse = episodeActionSchema.safeParse({
            op: 'add_episode',
            episode: {
              id: targetEpId,
              index: resolvedIndex,
              title:
                typeof epRec.title === 'string' && epRec.title.trim()
                  ? epRec.title
                  : candidate.title,
              ...patchFields,
            },
          });
          if (!actParse.success) {
            return {
              ok: false,
              error: `episode_outlines 集纲构建失败：${actParse.error.issues[0]?.message ?? actParse.error.message}`,
            };
          }
          actions.push(actParse.data);
          nextIndex += 1;
        }
      }
      nextData = applyEpisodeActions(existingEpisodes, actions);
    } else if (payload && typeof payload === 'object') {
      const rec = payload as { episodeId?: unknown; patch?: unknown };
      const targetEpId =
        typeof rec.episodeId === 'string' && rec.episodeId.trim()
          ? rec.episodeId.trim()
          : `ep-inq-${summary.runId.slice(0, 8)}`;
      const patchObj = (rec.patch && typeof rec.patch === 'object' ? rec.patch : payload) as Record<
        string,
        unknown
      >;
      const existsInList = existingEpisodes.some((e) => e.id === targetEpId);
      const actionResult = existsInList
        ? episodeActionSchema.safeParse({
            op: 'update_episode',
            episodeId: targetEpId,
            patch: patchObj,
          })
        : episodeActionSchema.safeParse({
            op: 'add_episode',
            episode: {
              id: targetEpId,
              index: existingEpisodes.length,
              title:
                typeof patchObj.title === 'string' && patchObj.title.trim()
                  ? patchObj.title
                  : candidate.title,
              ...patchObj,
            },
          });
      if (!actionResult.success) {
        return {
          ok: false,
          error: `episode_outlines 集纲构建失败：${actionResult.error.issues[0]?.message ?? actionResult.error.message}`,
        };
      }
      nextData = applyEpisodeActions(existingEpisodes, [actionResult.data]);
    } else {
      const epParse = episodeOutlineSchema.safeParse({
        id: `ep-inq-${summary.runId.slice(0, 8)}`,
        index: existingEpisodes.length,
        title: candidate.title,
        summary: candidate.summary || candidate.markdownBody,
      });
      if (!epParse.success) {
        return { ok: false, error: `episode_outlines 校验失败：${epParse.error.message}` };
      }
      nextData = applyEpisodeActions(existingEpisodes, [
        { op: 'add_episode', episode: epParse.data },
      ]);
    }
    const finalParse = episodeOutlinesSchema.safeParse(nextData);
    if (!finalParse.success) {
      return {
        ok: false,
        error: `episode_outlines 全量校验失败：${finalParse.error.issues[0]?.message ?? finalParse.error.message}`,
      };
    }
    nextData = [...finalParse.data].sort((a, b) => a.index - b.index);
  } else if (fieldKey === 'scene_graph') {
    const baseGraphParse = sceneGraphSchema.safeParse(currentValue ?? {});
    if (!baseGraphParse.success) {
      return { ok: false, error: `现有 scene_graph 状态无效：${baseGraphParse.error.message}` };
    }
    const baseGraph: SceneGraph = baseGraphParse.data;
    if (
      payload &&
      typeof payload === 'object' &&
      Array.isArray((payload as { actions?: unknown }).actions)
    ) {
      const actions: SceneGraphAction[] = [];
      for (const rawAct of (payload as { actions: unknown[] }).actions) {
        const actParse = sceneGraphActionSchema.safeParse(rawAct);
        if (!actParse.success) {
          return {
            ok: false,
            error: `scene_graph action 校验失败：${actParse.error.issues[0]?.message ?? actParse.error.message}`,
          };
        }
        const act = actParse.data;
        if (act.op === 'add_scene') {
          const dup = baseGraph.nodes.some((n) => n.id === act.scene.id);
          if (dup) {
            actions.push({ op: 'update_scene', scene: act.scene });
            continue;
          }
          const lineId =
            Array.isArray(act.scene.lineTags) &&
            typeof act.scene.lineTags[0] === 'string' &&
            act.scene.lineTags[0].trim()
              ? act.scene.lineTags[0].trim()
              : 'main';
          if (
            !baseGraph.lines.some((l) => l.id === lineId) &&
            !actions.some((a) => a.op === 'add_line' && a.line.id === lineId)
          ) {
            actions.push({
              op: 'add_line',
              line: {
                id: lineId,
                name: lineId === 'main' ? '主线' : lineId,
                is_main_thread: lineId === 'main',
              },
            });
          }
        }
        actions.push(act);
      }
      nextData = applySceneGraphActions(baseGraph, actions);
    } else if (payload && typeof payload === 'object') {
      const parsed = sceneGraphSchema.safeParse({ ...baseGraph, ...payload });
      if (!parsed.success) {
        return {
          ok: false,
          error: `scene_graph 结构校验失败：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
        };
      }
      nextData = parsed.data;
    } else {
      return { ok: false, error: 'scene_graph 提案缺少结构化载荷' };
    }
    const finalGraph = sceneGraphSchema.safeParse(nextData);
    if (!finalGraph.success) {
      return {
        ok: false,
        error: `scene_graph 投影校验失败：${finalGraph.error.issues[0]?.message ?? finalGraph.error.message}`,
      };
    }
    nextData = finalGraph.data;
  } else if (fieldKey === 'promise_registry') {
    const basePromiseParse = promiseRegistrySchema.safeParse(currentValue ?? {});
    if (!basePromiseParse.success) {
      return {
        ok: false,
        error: `现有 promise_registry 状态无效：${basePromiseParse.error.message}`,
      };
    }
    const rawActions =
      payload &&
      typeof payload === 'object' &&
      Array.isArray((payload as { actions?: unknown }).actions)
        ? (payload as { actions: unknown[] }).actions
        : [];
    if (rawActions.length === 0) {
      return { ok: false, error: 'promise_registry 提案缺少 actions 载荷' };
    }
    const actions: PromiseAction[] = [];
    for (const rawAct of rawActions) {
      const parsedAct = promiseActionSchema.safeParse(rawAct);
      if (!parsedAct.success) {
        return {
          ok: false,
          error: `promise_registry action 校验失败：${parsedAct.error.issues[0]?.message ?? parsedAct.error.message}`,
        };
      }
      actions.push(parsedAct.data);
    }
    const applied = applyPromiseActions(basePromiseParse.data, actions);
    const finalParse = promiseRegistrySchema.safeParse(applied);
    if (!finalParse.success) {
      return {
        ok: false,
        error: `promise_registry 投影校验失败：${finalParse.error.issues[0]?.message ?? finalParse.error.message}`,
      };
    }
    nextData = finalParse.data;
  } else if (fieldKey === 'relationship_graph') {
    const baseRelParse = relationshipGraphSchema.safeParse(currentValue ?? {});
    if (!baseRelParse.success) {
      return {
        ok: false,
        error: `现有 relationship_graph 状态无效：${baseRelParse.error.message}`,
      };
    }
    const rec = (payload && typeof payload === 'object' ? payload : {}) as {
      nodes?: unknown[];
      edges?: unknown[];
    };
    const nodeById = new Map<string, unknown>();
    const unkeyedNodes: unknown[] = [];
    for (const node of [
      ...baseRelParse.data.nodes,
      ...(Array.isArray(rec.nodes) ? rec.nodes : []),
    ]) {
      if (
        node &&
        typeof node === 'object' &&
        typeof (node as { id?: unknown }).id === 'string' &&
        (node as { id: string }).id.trim()
      ) {
        nodeById.set((node as { id: string }).id, node);
      } else {
        unkeyedNodes.push(node);
      }
    }
    const edgeById = new Map<string, unknown>();
    const unkeyedEdges: unknown[] = [];
    for (const edge of [
      ...baseRelParse.data.edges,
      ...(Array.isArray(rec.edges) ? rec.edges : []),
    ]) {
      if (
        edge &&
        typeof edge === 'object' &&
        typeof (edge as { id?: unknown }).id === 'string' &&
        (edge as { id: string }).id.trim()
      ) {
        edgeById.set((edge as { id: string }).id, edge);
      } else {
        unkeyedEdges.push(edge);
      }
    }
    const mergedGraph = relationshipGraphSchema.safeParse({
      ...baseRelParse.data,
      nodes: [...nodeById.values(), ...unkeyedNodes],
      edges: [...edgeById.values(), ...unkeyedEdges],
    });
    if (!mergedGraph.success) {
      return {
        ok: false,
        error: `relationship_graph 校验失败：${mergedGraph.error.issues[0]?.message ?? mergedGraph.error.message}`,
      };
    }
    nextData = mergedGraph.data;
  } else {
    // creative_brief + chapterBrief note
    const rec = (payload && typeof payload === 'object' ? payload : {}) as {
      note?: unknown;
      episodeId?: unknown;
      chapterBriefPatch?: unknown;
      rawRequirement?: unknown;
      userConstraints?: unknown;
    };
    let parsedBriefPatch: ChapterBrief | undefined;
    if (rec.chapterBriefPatch !== undefined) {
      const briefParse = chapterBriefSchema.safeParse(rec.chapterBriefPatch);
      if (!briefParse.success) {
        return {
          ok: false,
          error: `chapterBrief 备注校验失败：${briefParse.error.issues[0]?.message ?? briefParse.error.message}`,
        };
      }
      parsedBriefPatch = briefParse.data;
    }
    const baseBrief = (
      currentValue && typeof currentValue === 'object' ? currentValue : {}
    ) as Record<string, unknown>;
    const existingTaboos = Array.isArray(baseBrief.taboos)
      ? baseBrief.taboos.filter((x): x is string => typeof x === 'string')
      : [];
    const existingConstraints = Array.isArray(baseBrief.userConstraints)
      ? baseBrief.userConstraints.filter((x): x is string => typeof x === 'string')
      : [];
    const incomingConstraints = Array.isArray(rec.userConstraints)
      ? rec.userConstraints.filter((x): x is string => typeof x === 'string')
      : [];
    const noteLine =
      typeof rec.note === 'string' && rec.note.trim()
        ? rec.note.trim()
        : candidate.markdownBody.trim();
    const epTag =
      typeof rec.episodeId === 'string' && rec.episodeId.trim() ? `[${rec.episodeId.trim()}] ` : '';
    const taggedNote = noteLine ? `${epTag}${noteLine}` : '';
    const patchConstraints: string[] = [];
    const patchTaboos: string[] = [];
    if (parsedBriefPatch) {
      if (parsedBriefPatch.goal?.trim())
        patchConstraints.push(`${epTag}章节目标：${parsedBriefPatch.goal.trim()}`);
      if (parsedBriefPatch.nextHook?.trim())
        patchConstraints.push(`${epTag}章节钩子：${parsedBriefPatch.nextHook.trim()}`);
      if (parsedBriefPatch.mustHide?.trim())
        patchConstraints.push(`${epTag}隐瞒边界：${parsedBriefPatch.mustHide.trim()}`);
      if (parsedBriefPatch.hintOnly?.trim())
        patchConstraints.push(`${epTag}仅暗示边界：${parsedBriefPatch.hintOnly.trim()}`);
      if (parsedBriefPatch.doNotWrite?.trim())
        patchTaboos.push(`${epTag}${parsedBriefPatch.doNotWrite.trim()}`);
    }
    const mergedTaboos = [...new Set([...existingTaboos, ...patchTaboos])];
    const mergedConstraints = [
      ...new Set([
        ...existingConstraints,
        ...incomingConstraints,
        ...patchConstraints,
        ...(taggedNote ? [taggedNote] : []),
      ]),
    ];
    const mergedBrief = {
      ...baseBrief,
      rawRequirement:
        typeof baseBrief.rawRequirement === 'string' && baseBrief.rawRequirement.trim()
          ? baseBrief.rawRequirement
          : typeof rec.rawRequirement === 'string' && rec.rawRequirement.trim()
            ? rec.rawRequirement
            : summary.rootQuestion,
      ...(mergedTaboos.length > 0 ? { taboos: mergedTaboos } : {}),
      userConstraints: mergedConstraints,
    };
    const parsedBrief = creativeBriefSchema.safeParse(mergedBrief);
    if (!parsedBrief.success) {
      return {
        ok: false,
        error: `creative_brief 结构校验失败：${parsedBrief.error.issues[0]?.message ?? parsedBrief.error.message}`,
      };
    }
    nextData = parsedBrief.data;
  }

  const observed = doc ? observeCreativeFieldBaseline(doc, fieldKey) : undefined;
  const baseline = observed ?? {
    fieldVersion: 0,
    valueSha256: canonicalJsonHash((currentValue ?? null) as Json),
    locked: false,
  };
  return {
    ok: true,
    target: {
      targetKind: 'creative-field',
      targetId: fieldKey,
      ops: [{ action: 'set', data: nextData }],
      outputFieldVersion: baseline.fieldVersion + 1,
      baseline: {
        ...baseline,
        schemaVersion: 1,
      },
    },
  };
}

function buildStoryDecisionApplyTarget(
  candidate: StoredApplyPlanCandidate,
  summary: DeepInquiryRunSummary,
  doc: Record<string, unknown> | null,
  requireProjectBaseline: boolean,
): { ok: true; target: AuthorApplyTarget } | { ok: false; error: string } {
  if (requireProjectBaseline && !doc) {
    return { ok: false, error: 'story_decisions 提案需要有效 project.yaml 以生成精确基线' };
  }
  const payload = candidate.structuredPayload as
    | { actions?: unknown; decision?: unknown }
    | undefined;
  const actions: StoryDecisionAction[] = [];

  if (payload && Array.isArray(payload.actions)) {
    for (const rawAct of payload.actions) {
      const parsed = storyDecisionActionSchema.safeParse(rawAct);
      if (!parsed.success) {
        return {
          ok: false,
          error: `story-decision action 校验失败：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
        };
      }
      actions.push(parsed.data);
    }
  } else if (payload && payload.decision) {
    const parsed = storyDecisionDraftSchema.safeParse(payload.decision);
    if (!parsed.success) {
      return {
        ok: false,
        error: `story-decision 校验失败：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      };
    }
    actions.push({ op: 'register', decision: parsed.data });
  } else {
    const draftParse = storyDecisionDraftSchema.safeParse({
      id: `inq-dec-${sanitizeDiskName(candidate.candidateId).slice(0, 24)}`,
      summary: candidate.title,
      reason: candidate.summary || summary.rootQuestion,
      alternatives: [],
      risk: '需核实与既有设定及伏笔一致性',
      status: 'decided',
      source: 'workbench',
      landingState: '待章节正文落地',
    });
    if (!draftParse.success) {
      return { ok: false, error: `story-decision 默认记录无效：${draftParse.error.message}` };
    }
    actions.push({ op: 'register', decision: draftParse.data });
  }

  if (actions.length === 0) {
    return { ok: false, error: 'story-decision 提案未包含有效操作' };
  }

  const metaVersion =
    typeof (doc?.meta as { version?: unknown } | undefined)?.version === 'number'
      ? (doc!.meta as { version: number }).version
      : 0;
  const decisions =
    (doc?.novel as { story_decisions?: unknown } | undefined)?.story_decisions ?? null;
  const decisionsSha256 = canonicalJsonHash(decisions as Json);

  return {
    ok: true,
    target: {
      targetKind: 'story-decision',
      targetId: 'story_decisions',
      ops: actions,
      baseline: {
        yamlMetaVersion: metaVersion,
        decisionsSha256,
      },
    },
  };
}

function buildAuthorTargetForCandidate(
  projectRoot: string,
  candidate: StoredApplyPlanCandidate,
  summary: DeepInquiryRunSummary,
  doc: Record<string, unknown> | null,
  requireProjectBaseline: boolean,
): { ok: true; target: AuthorApplyTarget } | { ok: false; error: string } {
  try {
    switch (candidate.targetKind) {
      case 'setting-md':
        return buildSettingMdApplyTarget(projectRoot, candidate);
      case 'asset-cards':
        return buildAssetCardsApplyTarget(candidate, doc, requireProjectBaseline);
      case 'creative-field':
        return buildCreativeFieldApplyTarget(candidate, summary, doc, requireProjectBaseline);
      case 'story-decision':
        return buildStoryDecisionApplyTarget(candidate, summary, doc, requireProjectBaseline);
      default: {
        const targetKind = candidate.targetKind as DeepInquiryApplyPlanCandidateView['targetKind'];
        if (targetKind === 'world-undercurrent-plan') {
          return {
            ok: false,
            error:
              'world-undercurrent-plan 仅通过 deepInquiry:adoptSandboxToUndercurrent 经安全锚点写入暗流层，不进入正文或设定文件暂存',
          };
        }
        return {
          ok: false,
          error: `暂不支持的 DeepInquiry 落盘目标类型：${candidate.targetKind}`,
        };
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Stages selected `APPLY_PLAN.json` candidates into `ClosureAuthorApplicationLane`
 * when the project's author-application host lane is active, or persists a verified
 * staging bundle under `.closure/inquiry/staged-applications/`.
 * Never swallows validation/lane/disk errors with a fake `{ ok: true }`.
 */
export async function stageInquiryApplyPlan(
  input: DeepInquiryStageApplyInput,
): Promise<ExtendedDeepInquiryStageApplyResult> {
  const projectRoot = path.resolve(input.projectPath);
  const store = getDeepInquiryStore(projectRoot);
  const summary = store.getRunSummary(input.runId);
  if (!summary) {
    const msg = `未找到推演运行：${input.runId}`;
    return { ok: false, stagedCount: 0, error: msg, applied: [], staged: [], errors: [msg] };
  }

  const { narrativeReportMarkdown, applyPlanCandidates } = store.getRunReports(input.runId);
  const selectedSet =
    input.selectedCandidateIds && input.selectedCandidateIds.length > 0
      ? new Set(input.selectedCandidateIds)
      : null;
  const chosen = applyPlanCandidates.filter((c) => !selectedSet || selectedSet.has(c.candidateId));
  if (chosen.length === 0) {
    const msg = '没有可暂存的落盘提案候选';
    return { ok: false, stagedCount: 0, error: msg, applied: [], staged: [], errors: [msg] };
  }

  const lane = authorApplicationLaneFor(projectRoot);
  const requireProjectBaseline = lane !== undefined;
  let doc: Record<string, unknown> | null = null;
  try {
    doc = loadProject(projectRoot) as Record<string, unknown> | null;
  } catch {
    doc = null;
  }

  const builtTargets: AuthorApplyTarget[] = [];
  const stagedItems: InquiryStageOutcomeItem[] = [];
  const errors: string[] = [];

  for (const candidate of chosen) {
    const built = buildAuthorTargetForCandidate(
      projectRoot,
      candidate,
      summary,
      doc,
      requireProjectBaseline,
    );
    if (!built.ok) {
      errors.push(`${candidate.candidateId}: ${built.error}`);
      continue;
    }
    builtTargets.push(built.target);
    stagedItems.push({
      candidateId: candidate.candidateId,
      targetKind: candidate.targetKind,
      targetId: built.target.targetId,
      ...(candidate.creativeField ? { creativeField: candidate.creativeField } : {}),
    });
  }

  if (errors.length > 0 || builtTargets.length === 0) {
    return {
      ok: false,
      stagedCount: 0,
      error: errors.join('；'),
      applied: [],
      staged: [],
      errors,
    };
  }

  const reportSha = sha256Hex(narrativeReportMarkdown ?? summary.rootQuestion);

  if (lane) {
    const payload: AuthorProposalPayload = {
      proposalKind: 'deep-inquiry.apply-plan',
      activityId: summary.runId,
      sourceRefs: [
        {
          kind: 'domain-artifact',
          activityId: summary.runId,
          artifactKey: `report:${summary.runId}`,
          sha256: reportSha,
        },
      ],
      targets: builtTargets,
      summaryText: `深度推演《${summary.title}》的 ${chosen.length} 项设定/大纲落盘提案`,
      generatedBy: 'deep-inquiry-v20',
    };
    try {
      const staged = await lane.stage({
        projectPath: projectRoot,
        payload,
      });
      if (staged.status !== 'accepted') {
        const msg = `authorApplicationLane 拒绝暂存：${staged.reason}`;
        return { ok: false, stagedCount: 0, error: msg, applied: [], staged: [], errors: [msg] };
      }
      return {
        ok: true,
        stagedCount: builtTargets.length,
        applicationId: `${staged.proposalId}@v${staged.version}`,
        applied: [],
        staged: stagedItems,
        errors: [],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        stagedCount: 0,
        error: `authorApplicationLane 暂存失败：${msg}`,
        applied: [],
        staged: [],
        errors: [`authorApplicationLane 暂存失败：${msg}`],
      };
    }
  }

  const applicationId = `inq-stage-${randomUUID().slice(0, 10)}`;
  const stageDir = path.join(
    projectRoot,
    WORKSPACE_DIRECTORY_NAME,
    'inquiry',
    'staged-applications',
  );
  try {
    mkdirSync(stageDir, { recursive: true });
    const stageFile = path.join(stageDir, `${applicationId}.json`);
    assertWithinProject(projectRoot, stageFile);

    const bundle = {
      applicationId,
      runId: summary.runId,
      projectPath: projectRoot,
      reportSha256: reportSha,
      stagedAtMs: Date.now(),
      candidates: chosen,
      targets: builtTargets,
    };
    atomicWriteFileSync(stageFile, JSON.stringify(bundle, null, 2), 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      stagedCount: 0,
      error: `写入暂存清单失败：${msg}`,
      applied: [],
      staged: [],
      errors: [`写入暂存清单失败：${msg}`],
    };
  }

  return {
    ok: false,
    error: 'author-application-lane-unavailable',
    stagedCount: builtTargets.length,
    applicationId,
    applied: [],
    staged: stagedItems,
    errors: ['author-application-lane-unavailable'],
  };
}
