import { createHash, randomUUID } from 'node:crypto';
import { addMessage } from '../../agent/session';
import { generate } from '../../provider/ipc-provider';
import { type SkillCatalog } from '../../skill/catalog';
import { createDefaultContextState } from '../../context/contextManager';
import { compileSharedStoryContext } from '../../context/sharedStoryContext';
import { RunStateStore } from '../runState';
import type {
  AgentRunPhaseEvent,
  BatchRunState,
  CreativeFieldKey,
  ModelRef,
  NativeDialoguePorts,
  SceneGraphIssue,
  SettingCoverageGap,
  StaleChapterNoticeItem,
  StoryDecision,
  WorkbenchAuthority,
} from '@closure/shared-contracts';
import {
  episodeOutlinesSchema,
  novelSchema,
  resolveEpisodeIdForChapter,
} from '@closure/shared-contracts';
import { syncActiveBatchStamp } from '../../tool/batch-state';
import { type NativeTurnReference, type SessionState } from '../../types';
import { type MethodologyJudgeCandidate } from '../methodologyRecommendation';
import { extractSubstantiveRecentUserMessages } from '../researchRecommendation';
import { persistSession } from './eventsAndGuards';
import { loadHindsightSummaryForNote } from './sessionPreflightGuards';
import {
  loadProjectWorkStateSummaryForNote,
  resolveForeignActiveBatchForSession,
  type ProjectWorkStateSummaryProvider,
} from './projectWorkStateNote';
import {
  loadArcCoverageForLeader,
  loadBgPendingResultsForLeader,
  loadInterruptedTasksForLeader,
  loadOpenDecisionsForLeader,
  loadSettingCoverageForLeader,
  loadStaleFieldsForLeader,
  loadStructureIssuesForLeader,
  readProjectYamlOnce,
} from './leaderContextLoaders';
import {
  loadAuthorProfileForLeader,
  loadMentionSignalsForLeader,
  loadPipelineStageForLeader,
} from './leaderMentionAndProfileLoaders';
import {
  extractSessionDraftSignals,
  extractWrittenChapterCount,
  planSessionColdStartNote,
} from './coldStartRouting';
import {
  clampIncidentMarkdownBytes,
  detectProjectHasResearchOrDeepInquiry,
  extractPinnedCraftGuideIdsFromDoc,
  getHindsightOpinionsProvider,
  getLiveInquiryTreeProvider,
  getPendingInquiryBranchesProvider,
  getRuntimeIncidentsProvider,
  loadProjectSessionRadarForLeader,
  setInjectedRuntimeIncidentIds,
  type PendingInquiryBranchSummary,
  type ProjectSessionRadarSummary,
} from './sessionStateProvidersAndRadar';
import {
  buildZeroLlmCreativePhilosophyHint,
  isCreativePhilosophyConfirmed,
} from './sessionStateSettingPrefixAndJudges';
import { runSessionStatePrechecks } from './sessionStatePrechecks';
import { appendSessionStateLeadSections } from './sessionStateSnapshotLeadSections';
import { appendSessionStateTailSections } from './sessionStateSnapshotSections';
import type {
  LiveInquiryTreeBriefSummary,
  LiveReadingGraphBriefSummary,
  LiveStudioDraftBriefSummary,
} from './types/sessionInputTypes';
import type {
  ArcCoverageLeaderInfo,
  BgPendingResultInfo,
  InterruptedTaskLeaderInfo,
  MentionSignalsSegment,
  PipelineStageLeaderInfo,
  ProjectYamlReadResult,
  SessionMethodologyRecommendation,
  SessionResearchRecommendation,
} from './types/runtimeOptionsAndLeaderTypes';

/** Appends SHA-256 deduplicated dynamic `<session_state>` note at message tail (zero prefix-cache busting). */
export async function appendSessionStateNote(
  session: SessionState,
  catalog: SkillCatalog,
  generateImpl: typeof generate,
  judgeModelRef: ModelRef | undefined,
  allowMethodologyJudgment: boolean,
  precheckControl: {
    signal: AbortSignal;
    resolveExternalTurnMode?: NativeDialoguePorts['resolveExternalTurnMode'];
    runStateStore?: RunStateStore;
    preloadedProjectYaml?: ProjectYamlReadResult;
    staleChapters?: readonly StaleChapterNoticeItem[];
    liveStudioDraftSummary?: LiveStudioDraftBriefSummary | null;
    liveInquiryTreeSummary?: LiveInquiryTreeBriefSummary | null;
    pendingInquiryBranches?: readonly PendingInquiryBranchSummary[] | null;
    workbenchAuthority?: WorkbenchAuthority | null;
    nativeTurnReference?: NativeTurnReference;
    targetChapterId?: string;
    targetEpisodeId?: string;
    hindsightOpinionsBlock?: string | null;
    projectWorkStateSummary?: string | null;
    getProjectWorkStateSummary?: ProjectWorkStateSummaryProvider;
    onRunPhase?: (event: AgentRunPhaseEvent) => void;
    hindsightTimeoutMs?: number;
  },
): Promise<PipelineStageLeaderInfo | null> {
  precheckControl.signal.throwIfAborted();
  const projectYaml =
    precheckControl.preloadedProjectYaml ?? (await readProjectYamlOnce(session.projectPath));
  const chapterCount = extractWrittenChapterCount(projectYaml);
  const structureIssues = await loadStructureIssuesForLeader(session.projectPath, projectYaml);
  const staleInfo = await loadStaleFieldsForLeader(session.projectPath, projectYaml);
  const activeBatch = syncActiveBatchStamp(session.projectPath, session.id);
  const foreignActiveBatch = resolveForeignActiveBatchForSession(
    session.projectPath,
    session.id,
    activeBatch,
  );
  const settingCoverage = await loadSettingCoverageForLeader(session.projectPath, projectYaml);
  const openDecisions = await loadOpenDecisionsForLeader(session.projectPath, projectYaml);
  const arcCoverage = await loadArcCoverageForLeader(session.projectPath, projectYaml);
  const pipelineStage = await loadPipelineStageForLeader(session.projectPath, projectYaml);
  const authorProfile = await loadAuthorProfileForLeader();
  const mentionSignals = await loadMentionSignalsForLeader(session.projectPath, {
    sessionId: session.id,
    ...(precheckControl.nativeTurnReference
      ? { nativeTurnReference: precheckControl.nativeTurnReference }
      : {}),
    ...(projectYaml.kind === 'ok' ? { chapterCount } : {}),
  });
  const bgPendingResults = loadBgPendingResultsForLeader(session.id, session.projectPath);
  const interruptedTasks = loadInterruptedTasksForLeader(session, precheckControl.runStateStore);
  const projectSessionRadar = loadProjectSessionRadarForLeader(session.projectPath, session.id);
  const recentUserMessages = extractSubstantiveRecentUserMessages(session.messages);
  const draftSignals = extractSessionDraftSignals(session.messages);

  const prechecks = await runSessionStatePrechecks({
    session,
    catalog,
    generateImpl,
    judgeModelRef,
    allowMethodologyJudgment,
    pipelineStage,
    chapterCount,
    recentUserMessages,
    draftSignals,
    signal: precheckControl.signal,
    resolveExternalTurnMode: precheckControl.resolveExternalTurnMode,
    onRunPhase: precheckControl.onRunPhase,
  });

  precheckControl.signal.throwIfAborted();
  const liveInquiryProvider = getLiveInquiryTreeProvider();
  let resolvedLiveInquiryTree = precheckControl.liveInquiryTreeSummary;
  if (resolvedLiveInquiryTree === undefined && liveInquiryProvider && session.projectPath) {
    resolvedLiveInquiryTree = await Promise.resolve()
      .then(() => liveInquiryProvider(session.projectPath))
      .catch(() => null);
  }
  const pendingBranchesProvider = getPendingInquiryBranchesProvider();
  let resolvedPendingInquiryBranches = precheckControl.pendingInquiryBranches;
  if (
    resolvedPendingInquiryBranches === undefined &&
    pendingBranchesProvider &&
    session.projectPath
  ) {
    resolvedPendingInquiryBranches = await Promise.resolve()
      .then(() => pendingBranchesProvider(session.projectPath))
      .catch(() => null);
  }

  let resolvedTargetChapterId = precheckControl.targetChapterId?.trim() || undefined;
  let resolvedTargetEpisodeId = precheckControl.targetEpisodeId?.trim() || undefined;
  if (!resolvedTargetChapterId && precheckControl.workbenchAuthority?.state === 'execution') {
    const chapterTarget = precheckControl.workbenchAuthority.grant?.scope.targets.find(
      (t) => t.domain === 'chapter',
    );
    if (chapterTarget?.id?.trim()) resolvedTargetChapterId = chapterTarget.id.trim();
  }
  if (!resolvedTargetEpisodeId && resolvedTargetChapterId && projectYaml.kind === 'ok') {
    const parsedEps = episodeOutlinesSchema.safeParse(projectYaml.doc.episode_outlines);
    const parsedNov = novelSchema.safeParse(projectYaml.doc.novel);
    resolvedTargetEpisodeId = resolveEpisodeIdForChapter(
      parsedEps.success ? parsedEps.data : undefined,
      parsedNov.success ? parsedNov.data.chapters : undefined,
      resolvedTargetChapterId,
    );
  }
  const pinnedCraftGuideIds =
    projectYaml.kind === 'ok' ? extractPinnedCraftGuideIdsFromDoc(projectYaml.doc) : [];

  let resolvedHindsightBlock = precheckControl.hindsightOpinionsBlock;
  if (resolvedHindsightBlock === undefined && session.projectPath) {
    resolvedHindsightBlock = await loadHindsightSummaryForNote({
      sessionId: session.id,
      projectPath: session.projectPath,
      targetChapterId: resolvedTargetChapterId,
      signal: precheckControl.signal,
      nativeTurnReference: precheckControl.nativeTurnReference,
      provider: getHindsightOpinionsProvider(),
      timeoutMs: precheckControl.hindsightTimeoutMs,
      onRunPhase: precheckControl.onRunPhase,
    });
    precheckControl.signal.throwIfAborted();
  }

  let liveRadarBlock = '';
  let activeTargetTacticalSlice = '';
  if (projectYaml.kind === 'ok') {
    try {
      const hasActiveTarget = Boolean(resolvedTargetEpisodeId || resolvedTargetChapterId);
      const shared = await compileSharedStoryContext({
        projectPath: session.projectPath,
        projectDoc: projectYaml.doc,
        sessionId: session.id,
        ...(resolvedTargetEpisodeId ? { targetEpisodeId: resolvedTargetEpisodeId } : {}),
        ...(resolvedTargetChapterId ? { targetChapterId: resolvedTargetChapterId } : {}),
        ...(hasActiveTarget ? { includeL2: true } : {}),
      });
      liveRadarBlock = shared.formattedL1;
      if (hasActiveTarget && shared.formattedL2.trim()) {
        activeTargetTacticalSlice = shared.formattedL2.trim().slice(0, 2800);
      }
    } catch {
      liveRadarBlock = '';
      activeTargetTacticalSlice = '';
    }
  }

  const creativePhilosophyHintLine =
    pipelineStage !== null &&
    !pipelineStage.briefParseFailed &&
    !isCreativePhilosophyConfirmed(
      projectYaml.kind === 'ok' ? projectYaml.doc : undefined,
      session.messages,
    )
      ? buildZeroLlmCreativePhilosophyHint({
          rawRequirement: pipelineStage.rawRequirement,
          latestDraftSummary: draftSignals.latestDraftSummary,
          recentUserMessages,
        })
      : undefined;
  const researchCooldownCompact = detectProjectHasResearchOrDeepInquiry(
    session.projectPath,
    session.messages,
    resolvedLiveInquiryTree != null || (resolvedPendingInquiryBranches?.length ?? 0) > 0,
  );

  const incidentsProvider = getRuntimeIncidentsProvider();
  let resolvedRuntimeIncidentsBlock = '';
  let injectedIncidentIds: string[] = [];
  if (incidentsProvider && session.projectPath) {
    try {
      const incSummary = await incidentsProvider(session.projectPath, session.id);
      const block = incSummary?.markdown ? clampIncidentMarkdownBytes(incSummary.markdown) : '';
      if (block) {
        resolvedRuntimeIncidentsBlock = block;
        injectedIncidentIds = [...(incSummary?.incidentIds ?? [])].filter(Boolean);
      }
    } catch {
      /* isolate provider error */
    }
  }
  setInjectedRuntimeIncidentIds(session.id, injectedIncidentIds);

  const resolvedProjectWorkStateSummary = await loadProjectWorkStateSummaryForNote({
    projectPath: session.projectPath,
    sessionId: session.id,
    preloaded: precheckControl.projectWorkStateSummary,
    provider: precheckControl.getProjectWorkStateSummary,
  });

  const coldStartPlan = planSessionColdStartNote({ session, pipelineStage, catalog, chapterCount });
  const snapshot = buildSessionStateSnapshot({
    session,
    structureIssues: structureIssues?.top,
    structureIssuesTotal: structureIssues?.total,
    staleFields: staleInfo?.staleFields,
    staleTotal: staleInfo?.total,
    activeBatch,
    foreignActiveBatch,
    projectWorkStateSummary: resolvedProjectWorkStateSummary || undefined,
    settingCoverage: settingCoverage?.top,
    settingCoverageTotal: settingCoverage?.total,
    characterCardCount: settingCoverage?.characterCardCount,
    openDecisions: openDecisions?.top,
    openDecisionsTotal: openDecisions?.total,
    arcCoverage: arcCoverage ?? undefined,
    pipelineStage: pipelineStage ?? undefined,
    authorProfile,
    mentionSignals,
    bgPendingResults: bgPendingResults ?? undefined,
    interruptedTasks: interruptedTasks ?? undefined,
    projectSessionRadar: projectSessionRadar ?? undefined,
    staleChapters: precheckControl.staleChapters,
    liveStudioDraftSummary: precheckControl.liveStudioDraftSummary ?? undefined,
    liveInquiryTreeSummary: resolvedLiveInquiryTree ?? undefined,
    pendingInquiryBranches: resolvedPendingInquiryBranches ?? undefined,
    workbenchAuthority: precheckControl.workbenchAuthority ?? undefined,
    methodologyProposals: prechecks.methodologyProposals,
    methodologyRecommendation: prechecks.methodologyRecommendation,
    researchRecommendation: prechecks.researchRecommendation,
    hasEffectiveInspiration: prechecks.hasEffectiveInspiration,
    creativePhilosophyHintLine,
    researchCooldownCompact,
    skillCatalog: catalog,
    chapterCount,
    coldStartGuidanceCompact: coldStartPlan.compact,
    pinnedCraftGuideIds,
    hindsightOpinionsBlock: resolvedHindsightBlock ?? undefined,
    ...(activeTargetTacticalSlice ? { activeTargetTacticalSlice } : {}),
    ...(resolvedRuntimeIncidentsBlock
      ? { runtimeIncidentsBlock: resolvedRuntimeIncidentsBlock }
      : {}),
  });

  const combinedSnapshot = liveRadarBlock ? `${snapshot}\n\n${liveRadarBlock}` : snapshot;
  const guardedSnapshot = combinedSnapshot.replace(/<\/?session_state[^>]*>/g, '[filtered-tag]');
  const hash = createHash('sha256')
    .update(coldStartPlan.canonicalSnapshotForHash(guardedSnapshot))
    .digest('hex');
  const noteContent = `[session state note — system-injected status, not user input]\n<session_state readonly="true">\n${guardedSnapshot}\n</session_state>`;
  const lastNote = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
  if (
    coldStartPlan.isDuplicateNote({
      lastNoteContent: lastNote?.content,
      nextNoteContent: noteContent,
      hashMatches: session.contextState?.lastSessionStateNoteHash === hash,
    })
  ) {
    if (prechecks.methodologyRestraintDirty || prechecks.researchRestraintDirty)
      persistSession(session);
    return pipelineStage;
  }
  addMessage(session.id, {
    id: randomUUID(),
    role: 'user',
    kind: 'session_state_note',
    content: noteContent,
    createdAt: Date.now(),
  });
  if (!session.contextState) session.contextState = createDefaultContextState();
  session.contextState.lastSessionStateNoteHash = hash;
  if (coldStartPlan.staticBodyHash)
    session.contextState.lastInjectedColdStartSkillHash = coldStartPlan.staticBodyHash;
  persistSession(session);
  return pipelineStage;
}

/** Pure snapshot renderer for dynamic session state appended via user-role status note. */
export function buildSessionStateSnapshot(input: {
  session: SessionState;
  structureIssues?: readonly SceneGraphIssue[];
  structureIssuesTotal?: number;
  staleFields?: readonly CreativeFieldKey[];
  staleTotal?: number;
  activeBatch?: BatchRunState;
  foreignActiveBatch?: BatchRunState;
  projectWorkStateSummary?: string | null;
  settingCoverage?: readonly SettingCoverageGap[];
  settingCoverageTotal?: number;
  characterCardCount?: number;
  openDecisions?: readonly StoryDecision[];
  openDecisionsTotal?: number;
  arcCoverage?: ArcCoverageLeaderInfo;
  pipelineStage?: PipelineStageLeaderInfo;
  authorProfile?: { content: string } | null;
  mentionSignals?: MentionSignalsSegment;
  bgPendingResults?: { top: readonly BgPendingResultInfo[]; total: number };
  interruptedTasks?: { top: readonly InterruptedTaskLeaderInfo[]; total: number };
  projectSessionRadar?: ProjectSessionRadarSummary;
  staleChapters?: readonly StaleChapterNoticeItem[];
  liveStudioDraftSummary?: LiveStudioDraftBriefSummary | null;
  liveInquiryTreeSummary?: LiveInquiryTreeBriefSummary | null;
  pendingInquiryBranches?: readonly PendingInquiryBranchSummary[] | null;
  liveReadingGraphSummary?: LiveReadingGraphBriefSummary | null;
  workbenchAuthority?: WorkbenchAuthority | null;
  methodologyProposals?: readonly MethodologyJudgeCandidate[];
  methodologyRecommendation?: SessionMethodologyRecommendation;
  researchRecommendation?: SessionResearchRecommendation;
  hasEffectiveInspiration?: boolean;
  creativePhilosophyHintLine?: string;
  researchCooldownCompact?: boolean;
  skillCatalog?: SkillCatalog;
  chapterCount?: number;
  coldStartGuidanceCompact?: boolean;
  pinnedCraftGuideIds?: readonly string[];
  hindsightOpinionsBlock?: string | null;
  activeTargetTacticalSlice?: string | null;
  runtimeIncidentsBlock?: string | null;
}): string {
  const lines: string[] = ['## Session State (Closure 工作台)'];
  appendSessionStateLeadSections(lines, input);
  appendSessionStateTailSections(lines, input);
  return lines.join('\n');
}
