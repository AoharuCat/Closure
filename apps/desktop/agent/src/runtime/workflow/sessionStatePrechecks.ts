import { generate } from '../../provider/ipc-provider';
import { type SkillCatalog } from '../../skill/catalog';
import { logger } from '../../logger';
import type { AgentRunPhaseEvent, ModelRef, NativeDialoguePorts } from '@closure/shared-contracts';
import { type SessionState } from '../../types';
import { readLatestMethodologyActivation } from '../methodologyDiscipline';
import {
  buildMethodologyJudgeInput,
  generateJudgedRecommendation,
  lookupJudgedRecommendation,
  type MethodologyJudgeCandidate,
} from '../methodologyRecommendation';
import {
  buildResearchJudgeInput,
  fetchKaoguCoverageForExam,
  generateResearchRecommendation,
  invalidateKaoguCoverageCache,
  lookupResearchRecommendation,
} from '../researchRecommendation';
import { isProjectInColdStartPhase } from './coldStartRouting';
import { collectColdStartMethodologyCandidates } from './sessionStateSettingPrefixAndJudges';
import type {
  PipelineStageLeaderInfo,
  SessionMethodologyRecommendation,
  SessionResearchRecommendation,
} from './types/runtimeOptionsAndLeaderTypes';

export async function runSessionStatePrechecks(input: {
  session: SessionState;
  catalog: SkillCatalog;
  generateImpl: typeof generate;
  judgeModelRef: ModelRef | undefined;
  allowMethodologyJudgment: boolean;
  pipelineStage: PipelineStageLeaderInfo | null;
  chapterCount: number | undefined;
  recentUserMessages: readonly string[];
  draftSignals: { hasValidDraft: boolean; latestDraftSummary?: string };
  signal: AbortSignal;
  resolveExternalTurnMode?: NativeDialoguePorts['resolveExternalTurnMode'];
  onRunPhase?: (event: AgentRunPhaseEvent) => void;
}): Promise<{
  methodologyProposals: MethodologyJudgeCandidate[];
  methodologyRecommendation: SessionMethodologyRecommendation | undefined;
  methodologyRestraintDirty: boolean;
  researchRecommendation: SessionResearchRecommendation | undefined;
  researchRestraintDirty: boolean;
  hasEffectiveInspiration: boolean;
}> {
  const {
    session,
    catalog,
    generateImpl,
    judgeModelRef,
    allowMethodologyJudgment,
    pipelineStage,
    chapterCount,
    recentUserMessages,
    draftSignals,
    signal,
    resolveExternalTurnMode,
    onRunPhase,
  } = input;

  let methodologyProposals: MethodologyJudgeCandidate[] = [];
  try {
    methodologyProposals = collectColdStartMethodologyCandidates(catalog);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'methodology proposal candidates build failed → proposal station omitted',
    );
  }

  const hasEffectiveInspiration = Boolean(
    pipelineStage?.facts.hasInspirationRecorded ||
      draftSignals.hasValidDraft ||
      recentUserMessages.length >= 2,
  );
  const recentContextExcerpt =
    draftSignals.latestDraftSummary ||
    (!pipelineStage?.facts.hasInspirationRecorded && recentUserMessages.length >= 2)
      ? [draftSignals.latestDraftSummary, recentUserMessages.slice(-2).join(' | ')]
          .filter((s): s is string => Boolean(s && s.trim()))
          .join('\n')
      : undefined;

  const isColdStartPhase = isProjectInColdStartPhase(pipelineStage, { chapterCount });
  let methodologyRecommendation: SessionMethodologyRecommendation | undefined;
  let methodologyRestraintDirty = false;
  if (
    isColdStartPhase &&
    pipelineStage !== null &&
    hasEffectiveInspiration &&
    methodologyProposals.length > 0 &&
    readLatestMethodologyActivation(session.messages).status !== 'active-methodology'
  ) {
    const judgeInput = buildMethodologyJudgeInput({
      rawRequirement: pipelineStage.rawRequirement,
      genreTags: pipelineStage.genreTags,
      commitments: pipelineStage.commitments,
      facts: pipelineStage.facts,
      candidates: methodologyProposals,
      ...(recentContextExcerpt ? { recentContextExcerpt } : {}),
    });
    if (session.methodologyRecFingerprint !== judgeInput.fingerprint) {
      if (!allowMethodologyJudgment) {
        methodologyRecommendation = { kind: 'degraded' };
      } else {
        const cached = lookupJudgedRecommendation(judgeInput.fingerprint);
        if (cached?.kind === 'ok') {
          methodologyRecommendation = { kind: 'judged', items: cached.items };
        } else if (cached?.kind === 'failed') {
          methodologyRecommendation = { kind: 'degraded' };
        } else {
          onRunPhase?.({
            phase: 'preflight',
            detailKey: 'methodology_precheck',
            startedAtMs: Date.now(),
          });
          const items = await generateJudgedRecommendation(
            judgeInput,
            methodologyProposals.map((candidate) => candidate.name),
            {
              generate: generateImpl,
              modelRef: judgeModelRef,
              sessionId: session.id,
              projectPath: session.projectPath,
              signal,
              resolveExternalTurnMode,
            },
          );
          signal.throwIfAborted();
          methodologyRecommendation = items ? { kind: 'judged', items } : { kind: 'degraded' };
        }
      }
      if (methodologyRecommendation.kind === 'judged') {
        session.methodologyRecFingerprint = judgeInput.fingerprint;
        methodologyRestraintDirty = true;
      }
    }
  }

  let researchRecommendation: SessionResearchRecommendation | undefined;
  signal.throwIfAborted();
  let researchRestraintDirty = false;
  const hasSubstantiveCreativeMaterial =
    (pipelineStage?.rawRequirement ?? '').trim().length > 0 ||
    (pipelineStage?.assetCardSummaries?.length ?? 0) > 0 ||
    (pipelineStage?.episodeTitles?.length ?? 0) > 0 ||
    draftSignals.hasValidDraft ||
    recentUserMessages.length > 0;
  const latestUserMessage = [...session.messages]
    .reverse()
    .find((m) => m.role === 'user' && m.kind === undefined);
  const researchRefreshRequested =
    latestUserMessage !== undefined &&
    (latestUserMessage.content.includes('刷新查证推荐') ||
      latestUserMessage.content.includes('更新考据覆盖'));
  if (pipelineStage !== null && hasSubstantiveCreativeMaterial) {
    if (researchRefreshRequested) invalidateKaoguCoverageCache();
    onRunPhase?.({
      phase: 'preflight',
      detailKey: 'research_precheck',
      startedAtMs: Date.now(),
    });
    const kaoguCoverageResult = await fetchKaoguCoverageForExam(
      session.projectPath,
      pipelineStage.rawRequirement,
      undefined,
      {
        recentUserMessages,
        assetCardSummaries: pipelineStage.assetCardSummaries ?? [],
        episodeTitles: pipelineStage.episodeTitles ?? [],
        sessionId: session.id,
        signal,
      },
    );
    signal.throwIfAborted();
    const researchJudgeInput = buildResearchJudgeInput({
      rawRequirement: pipelineStage.rawRequirement,
      assetCardSummaries: pipelineStage.assetCardSummaries ?? [],
      episodeTitles: pipelineStage.episodeTitles ?? [],
      kaoguCoverage: kaoguCoverageResult.coverage,
      recentUserMessages,
    });
    const kaoguCoverageAgeMs =
      kaoguCoverageResult.fetchedAt !== undefined
        ? Date.now() - kaoguCoverageResult.fetchedAt
        : undefined;
    if (
      researchRefreshRequested ||
      session.researchRecFingerprint !== researchJudgeInput.fingerprint
    ) {
      const cachedResearch = researchRefreshRequested
        ? undefined
        : lookupResearchRecommendation(researchJudgeInput.fingerprint);
      if (cachedResearch?.kind === 'ok') {
        researchRecommendation = { kind: 'judged', items: cachedResearch.items };
      } else if (cachedResearch?.kind === 'failed') {
        researchRecommendation = { kind: 'degraded' };
      } else {
        const suggestions = await generateResearchRecommendation(researchJudgeInput, {
          generate: generateImpl,
          modelRef: judgeModelRef,
          sessionId: session.id,
          projectPath: session.projectPath,
          signal,
          resolveExternalTurnMode,
        });
        signal.throwIfAborted();
        researchRecommendation = suggestions
          ? { kind: 'judged', items: suggestions }
          : { kind: 'degraded' };
      }
      if (
        researchRecommendation.kind === 'judged' &&
        kaoguCoverageAgeMs !== undefined &&
        researchRecommendation.kaoguCoverageAgeMs === undefined
      ) {
        researchRecommendation = { ...researchRecommendation, kaoguCoverageAgeMs };
      }
      if (researchRecommendation.kind === 'judged') {
        session.researchRecFingerprint = researchJudgeInput.fingerprint;
        researchRestraintDirty = true;
      }
    }
  } else if (
    pipelineStage !== null &&
    !hasSubstantiveCreativeMaterial &&
    pipelineStage.briefParseFailed
  ) {
    logger.warn(
      { projectPath: session.projectPath },
      'research precheck: timing gate closed with briefParseFailed',
    );
  }

  return {
    methodologyProposals,
    methodologyRecommendation,
    methodologyRestraintDirty,
    researchRecommendation,
    researchRestraintDirty,
    hasEffectiveInspiration,
  };
}
