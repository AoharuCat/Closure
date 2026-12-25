import { randomUUID } from 'node:crypto';
import {
  addMessage,
  flushSessionTranscript,
  getSession,
  isNativeEphemeralSession,
  updateStatus,
} from '../../agent/session';
import { renderSkillPayload } from '../../skill/payload';
import {
  persistContinuation,
  loadContinuations,
  loadContinuationById,
  type PersistedContinuationRecord,
} from '../../agent/persistence';
import { type WorkflowExecutionResult } from '../../skill/runtime/workflowExecutor';
import { buildSkillCatalog } from '../../skill/catalog';
import type { NormalizedSkill } from '../../skill/types';
import { buildSkillContext } from '../../context/builder';
import { compactConversation } from '../../context/compaction';
import { type SummarizationGenerateFn } from '../../context/summarizer';
import {
  createContinuationSnapshot,
  restoreContinuationSnapshot,
} from '../../context/continuation';
import { logger } from '../../logger';
import { restoreSkillRunState, serializeSkillRunState } from '../skillRunState';
import { forkSession } from '../sessionTree';
import {
  createSkillContinuation,
  mergeConversationSummaryWithRunState,
  restoreSkillContinuation,
} from '../skillContinuation';
import { type SessionMessage, type SessionState } from '../../types';
import {
  getOrLoadLatestMethodologyRecommendation,
  refreshMethodologyRecommendationForProject,
} from '../methodologyRecommendation';
import { persistSession } from './eventsAndGuards';
import { skillScopeForProject } from './messagesAndAttachments';
import {
  computeCurrentMethodologyJudgeInput,
  resolveJudgeModelRefForGate,
} from './sessionStateSettingPrefixAndJudges';
import type { ChildAndBgRuntime } from './childAndBgRuntime';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { ManualCompactionOptions } from './types/sessionInputTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import {
  prepareSessionContextWithCompaction,
  type ManualCompactionStructuredResult,
} from './skillCompactionHelpers';
import { createManualCompactMethod } from './skillManualCompactMethod';
import { createWorkflowSkillExecutor } from './skillExecutorFactory';

export function createSkillAndCompactionRuntime(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
  childAndBg: ChildAndBgRuntime,
) {
  const { skillRegistry, externalSkillRoots, artifactStore, nativeDialogue, runtime } = ctx;
  const { solverScopeFor, solverOriginFor } = bridge;

  const skillExecutor = createWorkflowSkillExecutor(ctx, bridge, childAndBg);

  const syncSkillsForSession = async (
    session: SessionState,
  ): Promise<{ scope: string; skills: NormalizedSkill[] }> => {
    const scope = skillScopeForProject(session.projectPath);
    const catalog = await buildSkillCatalog(session.projectPath, externalSkillRoots);
    skillRegistry.replaceAll(catalog.skills, scope);
    return {
      scope,
      skills: skillRegistry.list(scope),
    };
  };

  const methods: Pick<
    WorkflowRuntime,
    | 'loadSkill'
    | 'loadSkillsForSession'
    | 'listSkills'
    | 'getMethodologyRecommendation'
    | 'executeSkill'
    | 'listSkillNames'
    | 'executeSkillByName'
    | 'readNativeSessionHistory'
    | 'forkNativeSession'
    | 'listContinuations'
    | 'restoreContinuation'
    | 'buildSkillContext'
    | 'compactSession'
    | 'manualCompactSession'
    | 'createContinuationSnapshot'
    | 'restoreContinuationSnapshot'
  > & {
    manualCompactSessionWithOutcome(
      sessionId: string,
      opts?: ManualCompactionOptions,
    ): Promise<ManualCompactionStructuredResult>;
  } = {
    async loadSkill(sessionId, skillName) {
      const session = getSession(sessionId);
      if (!session) throw new Error('session not found');
      const { scope } = await syncSkillsForSession(session);
      return skillRegistry.get(skillName, scope);
    },

    async loadSkillsForSession(sessionId) {
      const session = getSession(sessionId);
      if (!session) throw new Error('session not found');
      const { skills } = await syncSkillsForSession(session);
      return [...new Set(skills.map((skill) => skill.name))].sort((a, b) => a.localeCompare(b));
    },

    async listSkills(projectPath) {
      const catalog = await buildSkillCatalog(projectPath, externalSkillRoots);
      return catalog.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        location: skill.location,
        format: skill.format,
        source: skill.source,
        capabilities: skill.capabilities ?? [],
        kind: skill.kind,
        appliesTo: skill.appliesTo,
        produces: skill.produces,
      }));
    },

    async getMethodologyRecommendation(projectPath, read) {
      const latest = getOrLoadLatestMethodologyRecommendation(projectPath);
      if (!latest) return null;
      const payload = {
        fingerprint: latest.fingerprint,
        items: latest.items.map((item) => ({ name: item.name, reason: item.reason })),
        generatedAt: latest.generatedAt,
      };
      if (!read) return payload;
      const current = await computeCurrentMethodologyJudgeInput(projectPath, externalSkillRoots);
      if (current !== undefined && current.input.fingerprint !== latest.fingerprint) {
        // 指纹陈旧：后台按 judge 槽位补算，失败保留 stale 继续服务。
        const refresh = async () => {
          const maintenance = read.begin(current.input);
          try {
            const assertInputCurrent = async () => {
              maintenance.validateSource();
              const now = await computeCurrentMethodologyJudgeInput(
                projectPath,
                externalSkillRoots,
              );
              maintenance.validateSource();
              if (now?.input.fingerprint !== current.input.fingerprint)
                throw new Error('native-methodology-maintenance-input-stale');
            };
            await assertInputCurrent();
            await refreshMethodologyRecommendationForProject(
              current.input,
              current.candidateNames,
              {
                projectPath,
                sessionId: read.sessionId,
                modelRef: maintenance.modelRef,
                signal: maintenance.signal,
                validateSource: maintenance.validateSource,
                resolveExternalTurnMode: maintenance.resolveExternalTurnMode,
                generate: async (...args) => {
                  await assertInputCurrent();
                  const result = await maintenance.generate(...args);
                  await assertInputCurrent();
                  return result;
                },
              },
            );
          } finally {
            await maintenance.finish();
          }
        };
        void refresh().catch((err) => {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), projectPath },
            'methodology recommendation background refresh failed (stale result keeps serving)',
          );
        });
      }
      return payload;
    },

    async executeSkill(skillName, context) {
      const session = getSession(context.sessionId);
      if (!session) {
        return skillExecutor.executeSkill(skillName, context);
      }
      const solverScope = solverScopeFor(session.id);
      const actualOrigin = solverScope ? solverOriginFor(session.id) : undefined;
      context = {
        ...context,
        ...(solverScope
          ? {
              referenceReader: solverScope.referenceReader,
              nativeTurnReference: Object.freeze({
                sessionId: actualOrigin!.sessionId,
                originalRequestId: actualOrigin!.originalRequestId,
                toolOccurrence: actualOrigin!.toolOccurrence,
              }),
            }
          : {}),
        skillContext:
          (!solverScope && context.skillContext) ||
          buildSkillContext({
            sessionId: session.id,
            runStatus: session.status,
            artifactStore: solverScope?.artifacts ?? artifactStore,
            skillRunState: restoreSkillRunState(
              session.skillRunState?.skill === skillName ? session.skillRunState : undefined,
            ),
          }),
      };
      const { scope } = await syncSkillsForSession(session);
      return skillExecutor.executeSkill(skillName, {
        ...context,
        skillScope: context.skillScope ?? scope,
      });
    },

    async listSkillNames(sessionId: string) {
      return runtime.loadSkillsForSession(sessionId);
    },

    async executeSkillByName(sessionId, skillName, request, options) {
      void options;
      const normalized = typeof request === 'string' ? { input: request } : (request ?? {});
      const localArtifacts = solverScopeFor(sessionId)?.artifacts ?? artifactStore;
      for (const artifactId of normalized.artifactIds ?? []) {
        localArtifacts.attachToRun(artifactId, sessionId);
      }
      for (const referenceId of normalized.referenceIds ?? []) {
        localArtifacts.attachToRun(referenceId, sessionId);
      }
      const skill = await runtime.loadSkill(sessionId, skillName);
      if (!skill) throw new Error(`skill "${skillName}" not found`);
      const session = getSession(sessionId);
      const continuation = runtime.createContinuationSnapshot(sessionId, {
        activeSkill: skill.name,
        checkpoints: [],
      });
      const continuationId = randomUUID();
      if (session) {
        const record: PersistedContinuationRecord = {
          continuationId,
          sessionId,
          createdAt: Date.now(),
          snapshot: continuation,
        };
        const solverScope = solverScopeFor(session.id);
        if (solverScope) solverScope.continuations.set(continuationId, record);
        else persistContinuation(session.projectPath, record);
      }
      const result: WorkflowExecutionResult = {
        skill: skill.name,
        status: 'completed',
        outputs: [renderSkillPayload(skill)],
        checkpoints: [],
        pendingConfirmations: [],
        nested: [],
      };
      return { ...result, continuation: { ...continuation, continuationId } };
    },

    async readNativeSessionHistory(sessionId, options = {}) {
      const session = getSession(sessionId);
      if (!session) throw new Error('session not found');
      if (!nativeDialogue?.readNativeSessionHistory)
        throw new Error('native-session-history:port-unavailable');
      return nativeDialogue.readNativeSessionHistory({
        projectPath: session.projectPath,
        sessionId,
        ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      });
    },

    async forkNativeSession(sessionId, nativeEntryId) {
      if (!nativeDialogue) throw new Error('native-session-fork:port-unavailable');
      return forkSession({ sourceSessionId: sessionId, nativeEntryId, nativeDialogue });
    },

    listContinuations(sessionId) {
      const session = getSession(sessionId);
      if (!session) throw new Error('session not found');
      const solverScope = solverScopeFor(sessionId);
      const records = solverScope
        ? [...solverScope.continuations.values()].filter((record) => record.sessionId === sessionId)
        : loadContinuations(session.projectPath, sessionId);
      return records.map((item) => ({
        continuationId: item.continuationId,
        sessionId: item.sessionId,
        createdAt: item.createdAt,
        summary: item.snapshot.compacted.summary,
        workflowState: item.snapshot.workflowState,
      }));
    },

    async restoreContinuation(sessionId, continuationId) {
      const session = getSession(sessionId);
      if (!session) throw new Error('session not found');
      if (isNativeEphemeralSession(session))
        throw new Error('native-ephemeral-session:continuation-owned-by-host');
      const record = loadContinuationById(session.projectPath, sessionId, continuationId);
      if (!record) throw new Error('continuation not found');
      if (
        !record.snapshot ||
        record.snapshot.sessionId !== sessionId ||
        typeof record.snapshot.nativeEntryId !== 'string' ||
        !record.snapshot.nativeEntryId
      ) {
        throw new Error('native-continuation:original-entry-unavailable');
      }
      if (!nativeDialogue) throw new Error('native-continuation:ports-unavailable');
      const restored = runtime.restoreContinuationSnapshot(record.snapshot);
      const fork = await forkSession({
        sourceSessionId: sessionId,
        nativeEntryId: record.snapshot.nativeEntryId,
        nativeDialogue,
      });
      // The native fork owns model history. Retain complete UI/author/media projections.
      const restoredMessages = fork.messages;
      fork.skillRunState = restored.workflowState.skillRunState;
      fork.updatedAt = Date.now();
      persistSession(fork);
      updateStatus(fork.id, 'idle');
      await flushSessionTranscript(fork.id);

      return {
        sourceSessionId: sessionId,
        continuationId,
        session: fork,
        summary: restored.summary,
        tail: restoredMessages,
        workflowState: restored.workflowState,
      };
    },

    buildSkillContext(
      sessionId,
      skillNameOrArtifactIds,
      artifactIdsOrReferenceIds,
      referenceIdsArg,
    ) {
      let skillName: string | undefined;
      let artifactIds: string[] | undefined;
      let referenceIds: string[] | undefined;

      if (Array.isArray(skillNameOrArtifactIds)) {
        artifactIds = skillNameOrArtifactIds;
        referenceIds = artifactIdsOrReferenceIds;
      } else {
        skillName = skillNameOrArtifactIds;
        artifactIds = artifactIdsOrReferenceIds;
        referenceIds = referenceIdsArg;
      }

      const state = runtime.getRunState(sessionId);
      const session = getSession(sessionId);
      const restoredSkillRunState =
        skillName && session?.skillRunState?.skill === skillName
          ? restoreSkillContinuation({ skillRunState: session.skillRunState })
          : undefined;
      return buildSkillContext({
        sessionId,
        runStatus: state?.status ?? 'idle',
        recentSummary: state?.checkpoint ? `Checkpoint: ${state.checkpoint.stage}` : '',
        requestedArtifactIds: artifactIds,
        referenceArtifactIds: referenceIds,
        artifactStore: solverScopeFor(sessionId)?.artifacts ?? artifactStore,
        resolvedReferences: restoredSkillRunState?.resolvedReferences,
        referenceCache: restoredSkillRunState?.referenceCache,
        skillRunState: restoredSkillRunState,
      });
    },

    compactSession(sessionId, preserveLast = 2, skillRunState) {
      const session = getSession(sessionId);
      if (!session) throw new Error('session not found');
      const compacted = compactConversation({
        sessionId,
        messages: session.messages,
        preserveLast,
      });
      return skillRunState
        ? { ...compacted, summary: mergeConversationSummaryWithRunState(compacted, skillRunState) }
        : compacted;
    },

    async manualCompactSession(
      sessionId: string,
      opts?: ManualCompactionOptions,
    ): Promise<boolean> {
      return (await methods.manualCompactSessionWithOutcome(sessionId, opts)).ok;
    },

    manualCompactSessionWithOutcome: (...args) => manualCompactSessionWithOutcomeImpl(...args),

    createContinuationSnapshot(sessionId, workflowState) {
      const continuationPayload = createSkillContinuation(workflowState.skillRunState);
      const session = getSession(sessionId);
      const nativeEntryId = session?.messages
        .slice()
        .reverse()
        .find((message) => message.nativeEntryId !== undefined)?.nativeEntryId;
      return createContinuationSnapshot({
        sessionId,
        ...(nativeEntryId !== undefined ? { nativeEntryId } : {}),
        compacted: runtime.compactSession(sessionId, 2, workflowState.skillRunState),
        workflowState,
        ...(continuationPayload
          ? {
              workflowState: {
                ...workflowState,
                skillRunState: continuationPayload.skillRunState,
              },
            }
          : {}),
      });
    },

    restoreContinuationSnapshot(snapshot) {
      return restoreContinuationSnapshot(snapshot);
    },
  };

  const manualCompactSessionWithOutcomeImpl = createManualCompactMethod({
    ctx,
    syncSkillsForSession: async (session) => {
      await syncSkillsForSession(session);
    },
  });

  const prepareSessionContext = async (input: {
    sessionId: string;
    systemPrompt: string;
    generate: SummarizationGenerateFn;
    abort: AbortSignal;
    contextWindowTokens?: number;
    recentChapterTail?: string;
  }) => prepareSessionContextWithCompaction({ ...input, skillRegistry, externalSkillRoots });

  return { skillExecutor, syncSkillsForSession, prepareSessionContext, methods };
}
