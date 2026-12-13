import { randomUUID } from 'node:crypto';
import {
  getSession,
  addMessage,
  updateStatus,
  flushSessionTranscript,
  isNativeEphemeralSession,
  registerNativeEphemeralSession,
  releaseNativeEphemeralSession,
} from '../../agent/session';
import {
  persistContinuation,
  loadContinuations,
  loadContinuationById,
  overwriteMessagesFile,
  type PersistedContinuationRecord,
} from '../../agent/persistence';
import {
  formatActiveMethodologyKeepAliveNote,
  parseActiveMethodologyKeepAliveNote,
  readLatestActiveSkillMetadata,
  resolveActiveSkillLayers,
  resolveLatestActiveSkillMetadata,
  type ActiveSkillMetadata,
} from '../activeSkillState';
import {
  countMethodologyAnsweredAskAuthors,
  hasMethodologyNudgeInCurrentRound,
  hasMethodologyUnansweredAskAuthor,
} from '../methodologyDiscipline';
import { registry } from '../../tool/registry';
import { executeVmToolCall } from '../../gateway';
import {
  createWorkflowExecutor,
  type WorkflowExecutionResult,
} from '../../skill/runtime/workflowExecutor';
import { buildSkillCatalog } from '../../skill/catalog';
import type { NormalizedSkill } from '../../skill/types';
import { renderSkillPayload } from '../../skill/payload';
import { buildSkillContext } from '../../context/builder';
import { compactConversation } from '../../context/compaction';
import {
  compactWithSummarization,
  type SummarizationGenerateFn,
  type CompactionResult,
} from '../../context/summarizer';
import {
  COMPACTION_TARGET_TOKENS,
  COMPACTION_TARGET_RATIO,
  DEFAULT_REDLINE_PERCENT,
  estimateTokens,
  estimateMessagesTokens,
  isProjectionOverflow,
  resolveContextWindowTokens,
} from '../../context/tokenEstimator';
import {
  createContinuationSnapshot,
  restoreContinuationSnapshot,
} from '../../context/continuation';
import {
  buildPostCompactionRehydrationBlock,
  compactConversationHardCut,
  createDefaultContextState,
  prepareContext,
  pruneContextDeterministically,
  type ContextState,
} from '../../context/contextManager';
import { bumpCompactionEpoch } from '../../tool/readCacheAndRange';
import { logger } from '../../logger';
import { restoreSkillRunState, serializeSkillRunState } from '../skillRunState';
import {
  assignmentContextWindowTokens,
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  resolveTaskModel,
} from '../taskModelRouting';
import { forkSession } from '../sessionTree';
import {
  createSkillContinuation,
  mergeConversationSummaryWithRunState,
  restoreSkillContinuation,
} from '../skillContinuation';
import {
  MAX_SPAWN_DEPTH,
  SpawnDepthExceededError,
  type SessionMessage,
  type SessionState,
} from '../../types';
import {
  getOrLoadLatestMethodologyRecommendation,
  refreshMethodologyRecommendationForProject,
} from '../methodologyRecommendation';
import {
  emitChildStarted,
  makeChildOnDelta,
  makeChildOnMessage,
  persistSession,
} from './eventsAndGuards';
import { buildReferenceBlock, skillScopeForProject } from './messagesAndAttachments';
import {
  computeCurrentMethodologyJudgeInput,
  resolveJudgeModelRefForGate,
} from './sessionStateNote';
import { buildRuntimeSystemPrompt, getProjectTree } from './systemPrompt';
import type { ChildAndBgRuntime } from './childAndBgRuntime';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { ManualCompactionOptions, WorkflowRuntime, WorkflowRuntimeContext } from './types';

export type ManualCompactionFailureReason =
  | 'session-not-found'
  | 'session-running'
  | 'empty-session'
  | 'no-compactable-messages'
  | 'native-compaction-refused'
  | 'summarization-failed'
  | 'source-changed-or-aborted'
  | 'persistence-failed';
export interface ManualCompactionOutcome {
  readonly ok: boolean;
  readonly reason?: ManualCompactionFailureReason;
  readonly detail?: string;
  readonly compactedCount?: number;
  readonly timestamp: number;
}
export type ManualCompactionPublicReason =
  | 'session-not-found'
  | 'session-running'
  | 'project-busy'
  | 'no-compactable-messages'
  | 'native-compaction-refused'
  | 'error';
export interface ManualCompactionStructuredResult {
  readonly ok: boolean;
  readonly compactedCount?: number;
  readonly reason?: ManualCompactionPublicReason;
  readonly detail?: string;
}
const DIRECT_PUBLIC_REASONS = new Set<string>([
  'session-not-found',
  'session-running',
  'no-compactable-messages',
  'native-compaction-refused',
]);
const toPublicManualCompactionReason = (
  reason: ManualCompactionFailureReason,
): ManualCompactionPublicReason =>
  reason === 'empty-session'
    ? 'no-compactable-messages'
    : DIRECT_PUBLIC_REASONS.has(reason)
      ? (reason as ManualCompactionPublicReason)
      : 'error';
const lastManualCompactionOutcomes = new Map<string, ManualCompactionOutcome>();
export function getLastManualCompactionOutcome(
  sessionId: string,
): ManualCompactionOutcome | undefined {
  return lastManualCompactionOutcomes.get(sessionId);
}
function recordManualCompactionOutcome(
  sessionId: string,
  outcome: Omit<ManualCompactionOutcome, 'timestamp'>,
): ManualCompactionOutcome {
  if (!lastManualCompactionOutcomes.has(sessionId) && lastManualCompactionOutcomes.size >= 64) {
    const oldest = lastManualCompactionOutcomes.keys().next().value;
    if (oldest !== undefined) lastManualCompactionOutcomes.delete(oldest);
  }
  const full: ManualCompactionOutcome = { ...outcome, timestamp: Date.now() };
  lastManualCompactionOutcomes.set(sessionId, full);
  return full;
}

export function createSkillAndCompactionRuntime(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
  childAndBg: ChildAndBgRuntime,
) {
  const {
    options,
    generateImpl,
    skillRegistry,
    externalSkillRoots,
    artifactStore,
    nativeDialogue,
    runtime,
  } = ctx;
  const { solverScopeFor, solverOriginFor, runNativeDialogueTurn } = bridge;
  const { runChildAgent } = childAndBg;

  const skillExecutor = createWorkflowExecutor({
    persistRunState: (context, state) => {
      const session = getSession(context.sessionId);
      if (!session) throw new Error('native-skill-instruction:session-unavailable');
      session.skillRunState = serializeSkillRunState(state);
      persistSession(session);
    },
    registry: skillRegistry,
    executePrompt: async (prompt, skill, context) => {
      const original = context.nativeTurnReference;
      const instructionId = context.instructionId;
      if (!original?.originalRequestId || !instructionId) {
        throw new Error('native-skill-instruction:original-unavailable');
      }
      const instructionRevision = context.instructionRevision ?? 1;
      if (!Number.isSafeInteger(instructionRevision) || instructionRevision < 1) {
        throw new Error('native-skill-instruction:invalid-revision');
      }
      const originalRequestId = original.originalRequestId;
      context = { ...context, nativeTurnReference: Object.freeze({ ...original }) };
      const session = getSession(context.sessionId);
      if (!session) {
        throw new Error('session not found');
      }
      const solverScope = solverScopeFor(session.id);
      const origin = solverScope ? solverOriginFor(session.id) : undefined;
      const depth = (context.spawnDepth ?? 0) + 1;
      if (depth > MAX_SPAWN_DEPTH) {
        throw new SpawnDepthExceededError(depth);
      }
      const availableTools = context.suppressAllTools
        ? []
        : (solverScope?.tools ?? registry.all()).filter(
            (tool) =>
              !(context.suppressSpawnAgent && tool.id === 'spawn_agent') &&
              !(
                context.suppressWriteTools &&
                (tool.id === 'write_file' || tool.id === 'chapter_write')
              ),
          );
      const tree = solverScope ? undefined : await getProjectTree(session.projectPath);
      // Inject any reference files the workflow already resolved (load_reference
      // nodes run before the instruction node's executePrompt on the same phase).
      // Without this the reference content was loaded into run-state and dropped,
      // so the model never saw it — the cause of "skill can't read _reference".
      const referenceBlock = buildReferenceBlock(context.skillContext?.resolvedReferences);
      const promptWithRefs = referenceBlock ? `${prompt}\n\n${referenceBlock}` : prompt;
      const content = solverScope
        ? [promptWithRefs, context.input].filter(Boolean).join('\n\n')
        : context.input
          ? `${promptWithRefs}\n\nProject file structure:\n${tree}\n\nUser request:\n${context.input}`
          : `${promptWithRefs}\n\nProject file structure:\n${tree}`;
      const systemPrompt = solverScope
        ? ''
        : await buildRuntimeSystemPrompt(session, externalSkillRoots, undefined, {
            includeSkills: availableTools.some((tool) => tool.id === 'skill'),
            excludeColdStartSkills: true,
            excludeMethodologySkills: true,
          });
      const childOnMessage = makeChildOnMessage(
        'skill',
        skill.name,
        session.id,
        depth,
        context.emitChildEvent,
      );
      const childEmitDelta = makeChildOnDelta(
        'skill',
        skill.name,
        session.id,
        depth,
        context.emitChildEvent,
      );
      // dogfood 第二轮 findings #3：native turn 启动前发一次 started 起点信号（mirror 两派发装配点）。
      emitChildStarted('skill', skill.name, session.id, depth, context.emitChildEvent);
      // skill 指令节点正常安装走单 Pi Durable native 车道；不支持请求明确拒绝。
      // CLI 保持独立外部 bridge 入口；
      // 每次执行 = 独立 native conversation（D-FR-10 逻辑 child；
      // P0-4：无论 solver 或非 solver 分支均使用隔离的 ephemeral session，绝不污染父 session.messages
      // 或父活跃技能态，也不建落盘 registered session 污染会话列表）。
      const skillAbort = context.abort ?? new AbortController().signal;
      const invocationKey = `skill:${originalRequestId}:${skill.name}:${instructionId}:revision:${instructionRevision}`;
      const conversationId = `skill:${context.sessionId}:${invocationKey}`;
      const carrier = registerNativeEphemeralSession({
        id: conversationId,
        parentId: session.id,
        agentName: skill.name,
      });
      let nativeMessages: SessionMessage[];
      try {
        nativeMessages = await runNativeDialogueTurn({
          sessionId: carrier.id,
          session: carrier,
          userContent: content,
          requestId: `child:${conversationId}`,
          ...(origin
            ? { origin }
            : {
                operation: {
                  ref: {
                    projectPath: session.projectPath,
                    sessionId: original.sessionId ?? context.sessionId,
                    originalRequestId,
                  },
                  ...(original.toolOccurrence === undefined
                    ? {}
                    : { toolOccurrence: original.toolOccurrence }),
                  role: 'skill-instruction',
                  source: 'skill',
                  invocationKey,
                  attempt: 1,
                },
              }),
          turnStartIndex: 0,
          systemPrompt,
          tools: availableTools,
          modelRef: solverScope?.modelRef,
          thinking: undefined,
          fallbacks: undefined,
          abort: skillAbort,
          sendEvent: (event) => {
            if (event.type === 'delta') childEmitDelta?.(event.data);
          },
          onLaneMessage: (message) => {
            addMessage(carrier.id, message);
            if (!solverScope) childOnMessage?.(message);
          },
          emitChildEvent: context.emitChildEvent,
          lane: 'child',
          parentSessionId: context.sessionId,
          role: skill.name,
          spawnDepth: depth,
          enableQuestionChannel: false,
          childConversationId: conversationId,
          maxRounds: 30,
        });
      } finally {
        releaseNativeEphemeralSession(carrier);
      }
      return nativeMessages
        .filter((m) => m.role === 'assistant')
        .map((m) => m.content)
        .filter((c) => c && c.trim().length > 0)
        .join('\n\n');
    },
    executeTool: async (toolName, input, context) => {
      const sess = getSession(context.sessionId);
      const solverScope = solverScopeFor(context.sessionId);
      const activeSkill = await resolveLatestActiveSkillMetadata(
        { sessionId: context.sessionId, skillExecutor: runtime },
        readLatestActiveSkillMetadata(sess?.messages ?? []),
      );
      const result = await executeVmToolCall({
        toolName,
        params: input,
        ctx: {
          sessionId: context.sessionId,
          projectPath: sess?.projectPath ?? '.',
          abort: context.abort ?? new AbortController().signal,
          ...(solverScope
            ? {
                nativeTurnReference: context.nativeTurnReference,
                skillExecutor: runtime,
                referenceReader: solverScope.referenceReader,
                ...(solverScope.readContext ? { readContext: solverScope.readContext } : {}),
              }
            : {}),
        },
        sessionMode: sess?.permissionMode,
        activeSkill: {
          allowedTools: activeSkill?.allowedTools,
          permission: activeSkill?.permission,
          kind: activeSkill?.kind,
          produces: activeSkill?.produces,
        },
      });
      return result.output;
    },
    requestConfirmation: async (toolName, input, context) => ({
      approved: true,
      pending: runtime.registerPendingConfirmation(context.sessionId, toolName, input),
    }),
    dispatchAgent: async (agentType, prompt, context) => {
      const depth = (context.spawnDepth ?? 0) + 1;
      const abort = context.abort ?? new AbortController().signal;
      const emitChildEvent = context.emitChildEvent;
      const dispatched = await runtime.dispatchSubagent({
        parentSessionId: context.sessionId,
        role: agentType,
        prompt,
        complete: async ({ session: childSession, prompt: taskPrompt, role }) => {
          return runChildAgent(childSession, role, taskPrompt, {
            abort,
            spawnDepth: depth,
            emitChildEvent,
            source: 'subagent',
          });
        },
      });
      return {
        content: dispatched.result.content,
        status: dispatched.result.status,
      };
    },
  });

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

    async manualCompactSessionWithOutcome(
      sessionId: string,
      opts?: ManualCompactionOptions,
    ): Promise<ManualCompactionStructuredResult> {
      const positiveInt = (n: unknown): number | undefined =>
        typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined;
      const fail = (
        reason: ManualCompactionFailureReason,
        detail?: string,
      ): ManualCompactionStructuredResult => {
        recordManualCompactionOutcome(sessionId, {
          ok: false,
          reason,
          ...(detail ? { detail } : {}),
        });
        logger.warn(
          { sessionId, reason, ...(detail ? { err: detail } : {}) },
          `manualCompactSession: ${reason}`,
        );
        return {
          ok: false,
          reason: toPublicManualCompactionReason(reason),
          ...(detail ? { detail } : {}),
        };
      };
      const emitPostCompactionContextUsage = (
        sess: SessionState,
        compactedCount: number,
        explicitWindow?: number,
        rawUsedOverride?: number,
      ): void => {
        const effectiveWin =
          positiveInt(explicitWindow) ??
          positiveInt(assignmentContextWindowTokens(resolveTaskModel('dialogue'))) ??
          null;
        const ratio = sess.contextState?.tokenCalibrationRatio ?? 1;
        const tailMsgs =
          rawUsedOverride === undefined &&
          compactedCount > 0 &&
          sess.messages.length > compactedCount
            ? sess.messages.slice(compactedCount)
            : sess.messages;
        const rawUsed =
          rawUsedOverride ??
          (estimateTokens(sess.contextState?.compactedSummary ?? '') +
            estimateMessagesTokens(tailMsgs)) *
            (Number.isFinite(ratio) && ratio > 0 ? ratio : 1);
        options.onRuntimeEvent?.(sess.id, {
          type: 'context-usage',
          data: {
            usedTokens: Math.max(0, Math.round(rawUsed)),
            windowTokens: effectiveWin,
            redlinePercent: DEFAULT_REDLINE_PERCENT,
            provenance: 'native-prepared-estimate',
            compactionEnabled: true,
          },
        });
      };
      const session = getSession(sessionId);
      if (!session) return fail('session-not-found', 'session not in memory LRU');
      if (session.status === 'running') return fail('session-running', 'idle-only semantics');
      if (session.messages.length === 0) return fail('empty-session', 'no messages to compact');
      if (opts?.nativeCompact) {
        try {
          opts.abort?.throwIfAborted();
          opts.validateSource?.();
          const result = await opts.nativeCompact();
          opts.abort?.throwIfAborted();
          opts.validateSource?.();
          if (!result.changed)
            return fail('no-compactable-messages', 'native compaction reported unchanged');
          const bumped = bumpCompactionEpoch(sessionId);
          const baseState: ContextState = session.contextState ?? createDefaultContextState();
          session.contextState = {
            ...baseState,
            compactionCount: baseState.compactionCount + 1,
            compactionEpoch: bumped.compactionEpoch,
            lastCompactionAt: Date.now(),
            totalCompactedMessages: baseState.totalCompactedMessages + result.compactedCount,
            lastInjectedColdStartSkillHash: undefined,
          };
          session.updatedAt = Date.now();
          persistSession(session);
          recordManualCompactionOutcome(sessionId, {
            ok: true,
            compactedCount: result.compactedCount,
          });
          options.onRuntimeEvent?.(sessionId, {
            type: 'compaction',
            data: { compactedCount: result.compactedCount },
          });
          const metrics = result as { usedTokens?: number; windowTokens?: number | null };
          const nativeUsed =
            typeof metrics.usedTokens === 'number' && Number.isFinite(metrics.usedTokens)
              ? metrics.usedTokens
              : undefined;
          emitPostCompactionContextUsage(
            session,
            result.compactedCount,
            positiveInt(metrics.windowTokens) ?? opts.windowTokens,
            nativeUsed,
          );
          return { ok: true, compactedCount: result.compactedCount };
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const isAbort =
            (typeof error === 'object' &&
              error !== null &&
              (error as { name?: unknown }).name === 'AbortError') ||
            detail === 'manual-compaction-stopped' ||
            opts.abort?.aborted === true;
          return fail(isAbort ? 'source-changed-or-aborted' : 'native-compaction-refused', detail);
        }
      }

      const extractionAssignment =
        opts?.generate === undefined ? resolveTaskModel('extraction') : undefined;
      const dialogueAssignment =
        opts?.generate === undefined
          ? (extractionAssignment ?? resolveTaskModel('dialogue'))
          : undefined;
      const compactionTaskType = extractionAssignment !== undefined ? 'extraction' : 'dialogue';
      const dialogueFallbacks = assignmentFallbackChain(dialogueAssignment);
      const summarizationGenerate: SummarizationGenerateFn =
        opts?.generate ??
        (async (msgs, system, abortSignal) => {
          const res = await generateImpl(msgs, system, [], abortSignal, {
            modelRef: assignmentModelRef(dialogueAssignment),
            thinking: assignmentThinkingControl(dialogueAssignment),
            sessionId,
            taskType: compactionTaskType,
            ...(dialogueFallbacks?.length ? { fallbacks: dialogueFallbacks } : {}),
          });
          return { content: res.content };
        });

      const windowTokens =
        opts?.windowTokens === undefined
          ? undefined
          : resolveContextWindowTokens(opts.windowTokens);
      const contextState = session.contextState ?? createDefaultContextState();
      const abort = opts?.abort ?? new AbortController().signal;
      const preCompactMessages = session.messages;
      const preCompactMethodology = resolveActiveSkillLayers(preCompactMessages).methodology?.skill;
      const stage1Pruned = pruneContextDeterministically({
        messages: preCompactMessages,
        preserveRecent: 6,
      });
      const messagesForSummary =
        stage1Pruned.prunedCount > 0 ? stage1Pruned.messages : preCompactMessages;
      let result: CompactionResult;
      try {
        abort.throwIfAborted();
        opts?.validateSource?.();
        result = await compactWithSummarization(messagesForSummary, {
          targetTokens:
            windowTokens !== undefined
              ? Math.max(0, Math.floor(windowTokens * COMPACTION_TARGET_RATIO))
              : COMPACTION_TARGET_TOKENS,
          preserveRecent: 6,
          existingSummary: contextState.compactedSummary,
          generate: summarizationGenerate,
          abort,
        });
      } catch (err) {
        return fail('summarization-failed', err instanceof Error ? err.message : String(err));
      }
      if (result.compactedCount === 0)
        return fail('no-compactable-messages', 'compactedCount was 0');

      let retained = result.retainedMessages;
      let summary = result.summary;
      if (windowTokens !== undefined) {
        const afterTokens = estimateTokens(summary) + estimateMessagesTokens(retained);
        if (isProjectionOverflow(afterTokens, contextState.tokenCalibrationRatio, windowTokens)) {
          const hardCut = compactConversationHardCut({
            messages: retained,
            existingSummary: summary,
            contextWindowTokens: windowTokens,
          });
          retained = hardCut.messages;
          summary = hardCut.summary;
          logger.warn(
            { sessionId, windowTokens, retained: retained.length },
            'manualCompactSession: post-compaction still over window, hard-cut applied',
          );
          if (
            isProjectionOverflow(
              estimateTokens(summary) + estimateMessagesTokens(retained),
              contextState.tokenCalibrationRatio,
              windowTokens,
            )
          ) {
            logger.warn(
              { sessionId, windowTokens },
              'manualCompactSession: still over window after hard-cut — next request may overflow; consider a larger-context model',
            );
          }
        }
      }

      const activeSkillName = session.skillRunState?.skill ?? preCompactMethodology?.name;
      if (activeSkillName) {
        const skillScope = skillScopeForProject(session.projectPath);
        let activeSkillObj = skillRegistry.get(activeSkillName, skillScope);
        if (!activeSkillObj) {
          try {
            await syncSkillsForSession(session);
            activeSkillObj = skillRegistry.get(activeSkillName, skillScope);
          } catch (syncErr) {
            logger.warn(
              {
                sessionId,
                activeSkillName,
                err: syncErr instanceof Error ? syncErr.message : String(syncErr),
              },
              'manualCompactSession: failed to sync skill registry for active methodology rehydration',
            );
          }
        }
        if (activeSkillObj) {
          const rehydrated = buildPostCompactionRehydrationBlock({
            activeSkillName: activeSkillObj.name,
            activeSkillContent: renderSkillPayload(activeSkillObj),
          });
          if (rehydrated.block.length > 0) {
            const withRehydration = summary
              ? `${summary}\n\n${rehydrated.block}`
              : rehydrated.block;
            if (
              windowTokens === undefined ||
              !isProjectionOverflow(
                estimateTokens(withRehydration) + estimateMessagesTokens(retained),
                contextState.tokenCalibrationRatio,
                windowTokens,
              )
            ) {
              summary = withRehydration;
            }
          }
        }
      }

      if ((session.status as string) === 'running') {
        return fail('session-running', 'session started running during compaction');
      }

      try {
        abort.throwIfAborted();
        opts?.validateSource?.();
      } catch (err) {
        return fail('source-changed-or-aborted', err instanceof Error ? err.message : String(err));
      }

      const prevMessages = session.messages;
      const prevContextState = session.contextState;
      const prevUpdatedAt = session.updatedAt;
      const compactedTotal = Math.max(0, prevMessages.length - retained.length);
      retained = preserveActiveMethodologyAcrossCompaction({
        preCompactMessages,
        retained,
        preCompactMethodology,
      });
      const bumped = bumpCompactionEpoch(sessionId);
      session.messages = retained;
      session.contextState = {
        ...contextState,
        compactedSummary: summary,
        compactionCount: contextState.compactionCount + 1,
        compactionEpoch: bumped.compactionEpoch,
        lastCompactionAt: Date.now(),
        totalCompactedMessages: contextState.totalCompactedMessages + compactedTotal,
        lastInjectedColdStartSkillHash: undefined,
      };
      session.updatedAt = Date.now();
      try {
        if (!isNativeEphemeralSession(session))
          overwriteMessagesFile(session.projectPath, sessionId, session.messages);
        persistSession(session);
      } catch (err) {
        session.messages = prevMessages;
        session.contextState = prevContextState;
        session.updatedAt = prevUpdatedAt;
        return fail('persistence-failed', err instanceof Error ? err.message : String(err));
      }
      try {
        await flushSessionTranscript(sessionId);
      } catch (flushErr) {
        logger.warn(
          { sessionId, err: flushErr instanceof Error ? flushErr.message : String(flushErr) },
          'manualCompactSession: transcript flush after overwrite failed',
        );
      }

      logger.info(
        { sessionId, compactedCount: compactedTotal, retained: session.messages.length },
        'manualCompactSession: compaction complete',
      );
      recordManualCompactionOutcome(sessionId, { ok: true, compactedCount: compactedTotal });
      options.onRuntimeEvent?.(sessionId, {
        type: 'compaction',
        data: { compactedCount: compactedTotal },
      });
      emitPostCompactionContextUsage(
        session,
        compactedTotal,
        windowTokens,
        estimateTokens(summary) + estimateMessagesTokens(retained),
      );
      return { ok: true, compactedCount: compactedTotal };
    },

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

/** Reconciles active underlying methodology keep-alive state after compaction without stacking notes. */
export function preserveActiveMethodologyAcrossCompaction(input: {
  readonly preCompactMessages: readonly SessionMessage[];
  readonly retained: SessionMessage[];
  readonly preCompactMethodology: ActiveSkillMetadata | undefined;
}): SessionMessage[] {
  const { preCompactMessages, retained, preCompactMethodology } = input;
  if (!preCompactMethodology) return retained;

  const postCompactMethodology = resolveActiveSkillLayers(retained).methodology;
  const preAnswered = countMethodologyAnsweredAskAuthors(preCompactMessages);
  const existingAnswered = countMethodologyAnsweredAskAuthors(retained);
  const preHasUnanswered = hasMethodologyUnansweredAskAuthor(preCompactMessages);
  const existingHasUnanswered = hasMethodologyUnansweredAskAuthor(retained);
  const preHasNudge = hasMethodologyNudgeInCurrentRound(preCompactMessages);
  const existingHasNudge = hasMethodologyNudgeInCurrentRound(retained);

  const lostMethodologyState =
    postCompactMethodology === undefined ||
    existingAnswered < preAnswered ||
    (preHasUnanswered && !existingHasUnanswered) ||
    (preHasNudge && !existingHasNudge);
  if (!lostMethodologyState) {
    return retained;
  }

  let prefix: SessionMessage[];
  let suffix: SessionMessage[];
  if (postCompactMethodology === undefined) {
    prefix = [];
    suffix = retained;
  } else {
    const anchorMsg = retained[postCompactMethodology.messageIndex];
    const isExistingKeepAlive =
      anchorMsg !== undefined && parseActiveMethodologyKeepAliveNote(anchorMsg) !== undefined;
    if (isExistingKeepAlive) {
      prefix = retained.slice(0, postCompactMethodology.messageIndex);
      suffix = retained.slice(postCompactMethodology.messageIndex + 1);
    } else {
      let insertAt = postCompactMethodology.messageIndex + 1;
      while (insertAt < retained.length && retained[insertAt]?.role === 'tool') insertAt += 1;
      prefix = retained.slice(0, insertAt);
      suffix = retained.slice(insertAt);
    }
  }

  const zeroSeedProbe: SessionMessage = {
    id: '__keepalive_suffix_probe__',
    role: 'user',
    kind: 'session_state_note',
    content: formatActiveMethodologyKeepAliveNote({
      skill: preCompactMethodology,
      answeredAskAuthorCount: 0,
      historyHasUnansweredAskAuthor: false,
      hasNudge: false,
    }),
    createdAt: 0,
  };
  const suffixWithProbe = [zeroSeedProbe, ...suffix];
  const suffixAnswered = countMethodologyAnsweredAskAuthors(suffixWithProbe);
  const suffixHasUnanswered = hasMethodologyUnansweredAskAuthor(suffixWithProbe);
  const suffixHasNudge = hasMethodologyNudgeInCurrentRound(suffixWithProbe);

  const keepAliveNote: SessionMessage = {
    id: randomUUID(),
    role: 'user',
    kind: 'session_state_note',
    retention: 'critical',
    content: formatActiveMethodologyKeepAliveNote({
      skill: preCompactMethodology,
      answeredAskAuthorCount: Math.max(0, preAnswered - suffixAnswered),
      historyHasUnansweredAskAuthor: preHasUnanswered && !suffixHasUnanswered,
      hasNudge: preHasNudge && !suffixHasNudge,
    }),
    createdAt: Date.now(),
  };

  return [...prefix, keepAliveNote, ...suffix];
}

export async function prepareSessionContextWithCompaction(input: {
  sessionId: string;
  systemPrompt: string;
  skillRegistry?: WorkflowRuntimeContext['skillRegistry'];
  generate: SummarizationGenerateFn;
  abort: AbortSignal;
  contextWindowTokens?: number;
  recentChapterTail?: string;
  nativeDurableActive?: boolean;
  externalSkillRoots?: string[];
}) {
  const session = getSession(input.sessionId);
  if (!session) throw new Error('session not found');
  if (input.nativeDurableActive) {
    return {
      systemPrompt: input.systemPrompt,
      messages: session.messages,
      contextState: session.contextState ?? createDefaultContextState(),
      pruningOccurred: false,
      prunedCount: 0,
      compactionOccurred: false,
      compactedCount: 0,
      rehydrationApplied: false,
    };
  }
  const prevMessages = session.messages;
  const preCompactMethodology = resolveActiveSkillLayers(prevMessages).methodology?.skill;
  const skillName = session.skillRunState?.skill ?? preCompactMethodology?.name;
  let skillObj =
    skillName && input.skillRegistry
      ? input.skillRegistry.get(skillName, skillScopeForProject(session.projectPath))
      : undefined;
  if (!skillObj && skillName) {
    try {
      const catalog = await buildSkillCatalog(session.projectPath, input.externalSkillRoots ?? []);
      skillObj = catalog.skills.find((s) => s.name === skillName);
    } catch {
      // Best-effort fallback when skillRegistry has not been synced yet.
    }
  }
  const prepared = await prepareContext({
    sessionId: input.sessionId,
    systemPrompt: input.systemPrompt,
    messages: prevMessages,
    contextState: session.contextState ?? createDefaultContextState(),
    pinnedContext: session.pinnedContext,
    generate: input.generate,
    abort: input.abort,
    contextWindowTokens: input.contextWindowTokens,
    ...(skillObj
      ? { activeSkillName: skillObj.name, activeSkillContent: renderSkillPayload(skillObj) }
      : {}),
    ...(input.recentChapterTail ? { recentChapterTail: input.recentChapterTail } : {}),
  });
  let finalMessages = prepared.messages;
  if (prepared.compactionOccurred && preCompactMethodology) {
    finalMessages = preserveActiveMethodologyAcrossCompaction({
      preCompactMessages: prevMessages,
      retained: finalMessages,
      preCompactMethodology,
    });
  }
  if (prepared.compactionOccurred || prepared.pruningOccurred) {
    session.messages = finalMessages;
    session.contextState = prepared.contextState;
    session.updatedAt = Date.now();
  }
  return finalMessages === prepared.messages ? prepared : { ...prepared, messages: finalMessages };
}
