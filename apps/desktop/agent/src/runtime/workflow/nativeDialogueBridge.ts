import { bindAtlasChildConsumer } from '../../tool/atlas-operation';
import { SEARCH_BOOST_ROLES } from '../../tool/searchBoostParallel';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  getSession,
  addMessage,
  isNativeEphemeralSession,
  registerNativeEphemeralSession,
  releaseNativeEphemeralSession,
} from '../../agent/session';
import { overwriteMessagesFile } from '../../agent/persistence';
import {
  buildActiveSkillPinnedToolIds,
  clearActiveSkill,
  readActiveSkillMetadata,
  resolveActiveSkillLayers,
  resolveLatestActiveSkillMetadata,
  type ActiveSkillMetadata,
} from '../activeSkillState';
import { registry } from '../../tool/registry';
import { buildEndMethodologyToolResult } from '../../tool/end-methodology';
import { listSkillResourcePaths } from '../../skill/payload';
import { resolveNativeRegisteredSkillResource } from '../../tool/skill_resource';
import { InMemoryArtifactStore } from '../../artifact/store';
import { renderPinnedContext } from '../../context/pinnedContext';
import { type InChainReadonlyLoopRunner } from '../../nodes/revision-optimizer-node';
import { logger } from '../../logger';
import { currentChainNodeScope } from '../chainNodeScope';
import {
  currentNativeChapterOperation,
  currentNativeChapterEnhancedAttempt,
  type NativeChapterOperation,
  type NativeChapterWriterToolBridge,
  type NativeChapterWriterToolScope,
} from '../../nodes/native-chapter-operation';
import { WRITER_READONLY_TOOL_IDS } from '../../nodes/writer-node';
import {
  WORKSPACE_DIRECTORY_NAME,
  foldPathForDenyOrKey,
  piNativeImageReferenceSchema,
  sanitizeProtocolPlaceholderChunk,
  stripProtocolPlaceholderTags,
  type ModelRef,
  type NativeDialoguePorts,
  type PiNativeOperationRef,
  type PiNativeThinkingOverride,
  type PiNativeToolCall,
  type PiNativeToolExecutionResult,
  type PiNativeToolSpec,
  type PiNativeTurnEvent,
} from '@closure/shared-contracts';
import { executeModelToolCall } from '../../gateway/pipeline';
import { resolveGatewayProgressiveTools } from '../../gateway/dispatch';
import { brandLiveNativeToolContext } from '../../gateway/liveFacadeBrand';
import {
  ARCHIVE_QUERY_TOOLS,
  UNIFIED_FACADE_TOOLS,
  linkResearchArchiveDispatchResult,
} from '../../nodes/research-archive-dependencies';
import { filterToolsForPolicy } from '../toolPolicy';
import {
  CHAIN_COUNCIL_MEMBER_ROLE,
  CHAIN_RESEARCHER_ROLE,
  currentChainConsultationContext,
  withChainConsultationContext,
} from '../../tool/chain-consultation-tools';
import {
  NativeAgentLoopUnavailableError,
  type CreateNativeAgentLoopSession,
  type NativeAgentLoopSession,
} from '../../nodes/native-agent-loop';
import {
  type ExplicitChildTerminal,
  type SessionMessage,
  type SessionState,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '../../types';
import {
  countAnsweredAskAuthors,
  countMethodologyAnsweredAskAuthors,
  hasMethodologyUnansweredAskAuthor,
  hasUnansweredAskAuthor,
  isActiveSkillEndMetadata,
} from '../methodologyDiscipline';
import { createAgentPathologyGuards } from '../agentPathologyGuards';
import { clearColdStartSkillDedupOnCompaction } from './coldStartRouting';
import {
  getSharedRuntimeThreePointTrace,
  isAbortError,
  mapNativeThinkingLevel,
  persistSession,
  resolveChildAncestorGate,
  throwIfAborted,
} from './eventsAndGuards';
import type {
  NativeDialogueToolBridgeArgs,
  NativeDialogueTurnArgs,
  NativeSolverTools,
  ResearchReportOwner,
  ResearchReportRunner,
  SolverChildOrigin,
  SolverToolScope,
  WorkflowRuntimeContext,
} from './types';
const READ_CONTEXT_GATE_REASON_RE =
  /^(?:read-context-unavailable(?::|$)|read-context-pov-restricted$|read-context-original-required$|read-context-source-changed$)/i;
const EXECUTION_GRANT_GATE_REASON_RE =
  /^(?:workbench-execution-required$|author-approval-required$)/i;
const READ_CONTEXT_GATE_OUTPUT_RE =
  /read-context-unavailable|本次阅读范围尚未确定|当前阅读范围不可用|请通过作者问题选择目标章|请通过\s*ask_author/i;
const EXECUTION_GRANT_GATE_OUTPUT_RE =
  /workbench-execution-required|author-approval-required|请先向作者申请执行授权|请先调用\s*workbench_request_execution/i;
const READ_CONTEXT_GATE_GUIDANCE =
  '（前置阅读范围门控：请先调用 ask_author 传 readContextChoices 向作者确认阅读范围，切勿继续盲目并行调用其他读工具。）';
const EXECUTION_GRANT_GATE_GUIDANCE =
  '（前置执行授权门控：当前处于讨论/只读态，请先调用 workbench_request_execution 向作者申请执行授权，获得授权后再执行写入操作，切勿重复调用写工具。）';
/** 单轮/单桥允许豁免防死循环熔断计数的最大门控轮次数（防模型忽视引导后空转至 50 轮）。 */
const MAX_EXEMPT_GATE_HOLD_ROUNDS = 2;
export type AuthorScopeGateHoldKind = 'read-context' | 'execution-grant';
/** 分类判断工具返回是否属于 read-context / execution-grant 前置门控（冷启动无章严禁触发 read-context 门控）。 */
export function classifyAuthorScopeGateHold(
  output: string | undefined,
  metadata?: Record<string, unknown>,
  explicitFailure = false,
): AuthorScopeGateHoldKind | null {
  const isColdStartNoChapters = metadata?.coldStartNoChapters === true;
  if (metadata && typeof metadata === 'object') {
    if (
      !isColdStartNoChapters &&
      (metadata.type === 'read-context-unavailable' ||
        metadata.readContextStatus === 'unavailable' ||
        metadata.readContextStatus === 'restricted' ||
        metadata.actionRequired === 'ask_author_read_context')
    ) {
      return 'read-context';
    }
    if (metadata.actionRequired === 'workbench_request_execution') {
      return 'execution-grant';
    }
    if (typeof metadata.reason === 'string') {
      const reason = metadata.reason.trim();
      if (!isColdStartNoChapters && READ_CONTEXT_GATE_REASON_RE.test(reason)) return 'read-context';
      if (EXECUTION_GRANT_GATE_REASON_RE.test(reason)) return 'execution-grant';
    }
  }
  const isFailure =
    explicitFailure ||
    metadata?.ok === false ||
    (typeof output === 'string' && /^Error:/i.test(output.trimStart()));
  if (isFailure && typeof output === 'string') {
    if (!isColdStartNoChapters && READ_CONTEXT_GATE_OUTPUT_RE.test(output)) return 'read-context';
    if (EXECUTION_GRANT_GATE_OUTPUT_RE.test(output)) return 'execution-grant';
  }
  return null;
}
export const isAuthorScopeGateHold = (
  output: string | undefined,
  metadata?: Record<string, unknown>,
  explicitFailure = false,
): boolean => classifyAuthorScopeGateHold(output, metadata, explicitFailure) !== null;
export function createNativeDialogueBridge(ctx: WorkflowRuntimeContext) {
  const {
    nativeDialogue,
    questionChannel,
    solverToolScopes,
    solverDispatch,
    researchReportDispatch,
    researchReportAttempt,
    projectToolSpecForNative,
    runtime,
  } = ctx;
  const solverScopeFor = (sessionId: string): SolverToolScope | undefined => {
    let current = getSession(sessionId);
    while (current && isNativeEphemeralSession(current)) {
      const scope = solverToolScopes.get(current.id);
      if (scope) return scope;
      current = current.parentId ? getSession(current.parentId) : undefined;
    }
    return undefined;
  };
  const solverOriginFor = (sessionId: string): SolverChildOrigin => {
    const current = solverDispatch.getStore();
    if (
      !current ||
      current.sessionId !== sessionId ||
      !current.origin.toolOccurrence ||
      !solverScopeFor(sessionId)
    )
      throw new Error('native-enhanced-solver-descendant-live-origin-required');
    return current.origin;
  };
  const supportsExternalForProject = (
    ports: NativeDialoguePorts,
    ref: ModelRef | undefined,
    projectPath: string,
  ) => {
    const projectAware = (
      ports as NativeDialoguePorts & {
        supportsExternalModelForProject?: (
          ref: ModelRef | undefined,
          projectPath?: string,
        ) => Promise<boolean>;
      }
    ).supportsExternalModelForProject;
    return projectAware ? projectAware(ref, projectPath) : ports.supportsExternalModel?.(ref);
  };
  const requireNativeDialogue = async (
    projectPath: string,
    modelRefs: readonly (ModelRef | undefined)[],
  ): Promise<NativeDialoguePorts> => {
    if (!nativeDialogue) throw new NativeAgentLoopUnavailableError('ports-unavailable');
    if (!(await nativeDialogue.isProjectNativeActive(projectPath))) {
      throw new NativeAgentLoopUnavailableError('project-unavailable', projectPath);
    }
    const unique = new Map(
      modelRefs.map((ref) => [ref ? `${ref.keyId}:${ref.modelId}` : 'default', ref]),
    );
    for (const ref of unique.values()) {
      if (
        !(await supportsExternalForProject(nativeDialogue, ref, projectPath)) &&
        !(await nativeDialogue.supportsNativeModel(ref))
      ) {
        throw new NativeAgentLoopUnavailableError(
          'model-unsupported',
          ref ? `${ref.keyId}:${ref.modelId}` : 'default',
        );
      }
    }
    return nativeDialogue;
  };
  const prepareNativeSolverTools = async (
    parent: Pick<NativeDialogueToolBridgeArgs, 'session' | 'readContext' | 'spawnDepth'> & {
      readonly candidateDefinitions: readonly ToolDefinition[];
      readonly workbenchParentSessionId: string;
    },
    input: Parameters<NativeSolverTools>[0],
  ): ReturnType<NativeSolverTools> => {
    input.abort.throwIfAborted();
    if (
      input.operation.projectPath !== parent.session.projectPath ||
      input.ref.operation.projectPath !== parent.session.projectPath
    )
      throw new Error('native-enhanced-solver-project-conflict');
    const ports = await requireNativeDialogue(parent.session.projectPath, []);
    // Definitions come from the original bridge or the qualified chapter role.
    // The supplied manifest is only a bound subset, never a registry grant.
    const tools = input.toolCandidates.map((spec) => {
      const definition = parent.candidateDefinitions.find((tool) => tool.id === spec.id);
      if (
        !definition ||
        JSON.stringify(projectToolSpecForNative(definition)) !== JSON.stringify(spec)
      )
        throw new Error('native-enhanced-solver-tool-manifest-mismatch');
      return definition;
    });
    await runtime.refreshWorkbenchAuthority(parent.session.id);
    input.abort.throwIfAborted();
    const carrier = registerNativeEphemeralSession({
      id: input.operation.sessionId,
      parentId: parent.session.id,
      agentName: 'enhanced-tvd',
    });
    const scope: SolverToolScope = {
      operation: Object.freeze({ ...input.operation }),
      modelRef: Object.freeze({ ...input.modelRef }),
      toolCandidates: structuredClone(input.toolCandidates),
      ...(parent.readContext ? { readContext: parent.readContext } : {}),
      continuations: new Map(),
      tools,
      artifacts: new InMemoryArtifactStore(),
      referenceReader: async (request) => {
        input.abort.throwIfAborted();
        const current = solverDispatch.getStore();
        if (!current?.origin.toolOccurrence || solverScopeFor(current.sessionId) !== scope)
          throw new Error('native-enhanced-solver-reference-live-origin-required');
        const skill = await runtime.loadSkill(current.sessionId, request.skillName);
        const samePath = (left: string, right: string) =>
          foldPathForDenyOrKey(left) === foldPathForDenyOrKey(right);
        if (!skill || !samePath(path.resolve(skill.location), path.resolve(request.skillDir)))
          throw new Error('native-enhanced-skill-reference-catalog-changed');
        if (path.isAbsolute(request.referencePath))
          throw new Error('native-enhanced-skill-reference-absolute-path');
        const normalized = path.normalize(request.referencePath.replace(/\\/g, path.sep));
        const registered = listSkillResourcePaths(skill).some((resource) =>
          samePath(path.normalize(resource.replace(/\\/g, path.sep)), normalized),
        );
        if (!registered) {
          const content = await input.readProjectReference({
            operation: {
              projectPath: input.operation.projectPath,
              sessionId: current.origin.sessionId,
              originalRequestId: current.origin.originalRequestId,
            },
            path: request.referencePath,
            toolOccurrence: current.origin.toolOccurrence,
          });
          input.abort.throwIfAborted();
          return content;
        }
        const target = await resolveNativeRegisteredSkillResource(skill, request.referencePath);
        input.abort.throwIfAborted();
        const content = await readFile(target, 'utf-8');
        input.abort.throwIfAborted();
        if ((await resolveNativeRegisteredSkillResource(skill, request.referencePath)) !== target)
          throw new Error('native-enhanced-skill-resource-changed');
        input.abort.throwIfAborted();
        return content;
      },
    };
    solverToolScopes.set(carrier.id, scope);
    const dispose = () => {
      input.abort.removeEventListener('abort', dispose);
      solverToolScopes.delete(carrier.id);
      scope.continuations.clear();
      releaseNativeEphemeralSession(carrier);
    };
    input.abort.addEventListener('abort', dispose, { once: true });
    try {
      // No normal messages, prompt, role variables or active skill state are
      // copied. Only the host executes the adapter boot protocol and view.
      const solverBridge = await createNativeDialogueToolBridge(
        {
          sessionId: carrier.id,
          session: carrier,
          requestId: input.operation.originalRequestId,
          lane: 'child',
          childConversationId: input.operation.sessionId,
          parentSessionId: parent.session.id,
          nativeParentSessionId: parent.workbenchParentSessionId,
          tools,
          toolCandidates: input.toolCandidates,
          modelRef: input.modelRef,
          abort: input.abort,
          spawnDepth: (parent.spawnDepth ?? 0) + 1,
          enableQuestionChannel: false,
          ...(parent.readContext ? { readContext: parent.readContext } : {}),
        },
        (sourceMessageId) => {
          if (!ports.readNativeOperationAssistantText)
            throw new Error('native-tool-source-reader-unavailable');
          return ports.readNativeOperationAssistantText({
            operation: input.operation,
            sourceMessageId,
          });
        },
      );
      input.abort.throwIfAborted();
      return {
        executeTool: solverBridge.executeTool,
        initialTools: solverBridge.resolveVisibleTools().map(projectToolSpecForNative),
        resolveTools: solverBridge.resolveTools,
        dispose,
      };
    } catch (error) {
      dispose();
      throw error;
    }
  };
  const createResearchReportRunner = (
    owner: ResearchReportOwner,
    tools: Omit<ResearchReportRunner, 'normal'>,
    runNormal: () => Promise<ToolResult>,
  ): ResearchReportRunner => ({
    async normal({ attempts }) {
      owner.assertCurrent();
      const attempt: NonNullable<ReturnType<typeof researchReportAttempt.getStore>> = {
        owner,
        attempts,
        active: true,
      };
      try {
        const result = await researchReportAttempt.run(attempt, runNormal);
        owner.assertCurrent();
        return result.output.trim()
          ? {
              kind: 'candidate',
              data: { content: result.output },
              ...(attempt.lastOperation ? { operation: attempt.lastOperation } : {}),
            }
          : { kind: 'failed' };
      } finally {
        attempt.active = false;
      }
    },
    executeTool: tools.executeTool,
    async resolveTools() {
      owner.assertCurrent();
      const ports = await requireNativeDialogue(owner.operation.projectPath, []);
      if (!ports.readNativeOperationRoleToolCandidates)
        throw new Error('native-research-report-role-candidates-unavailable');
      const frozen = await ports.readNativeOperationRoleToolCandidates({
        operation: owner.operation,
        role: 'research-report',
        toolOccurrence: owner.toolOccurrence,
      });
      const byId = new Map(frozen.map((spec) => [spec.id, spec]));
      const visible = await tools.resolveTools();
      owner.assertCurrent();
      return visible.filter((spec) => {
        const captured = byId.get(spec.id);
        if (!captured) return false;
        if (JSON.stringify(spec) !== JSON.stringify(captured))
          throw new Error('native-research-report-manifest-mismatch');
        return true;
      });
    },
    ...(tools.prepareSolverTools ? { prepareSolverTools: tools.prepareSolverTools } : {}),
  });
  // Hot turns and cold dialogue/research continuations use this same dispatch
  // pipeline and its live authority, skill, ancestor and occurrence guards.
  const createNativeDialogueToolBridge = async <T extends NativeDialogueToolBridgeArgs>(
    args: T,
    readSourceAssistant: (
      sourceMessageId: string,
    ) => string | undefined | Promise<string | undefined>,
  ) => {
    if (args.arcAudit) {
      // The Arc child uses the original frozen review-role candidate order.
      const order = new Map<string, number>(
        WRITER_READONLY_TOOL_IDS.map((id, index) => [id, index]),
      );
      args = {
        ...args,
        tools: [...args.tools].sort(
          (a, b) =>
            (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
            (order.get(b.id) ?? Number.MAX_SAFE_INTEGER),
        ),
      };
    }
    const nativeTurnReference = Object.freeze({
      sessionId:
        args.lane === 'child' ? (args.childConversationId ?? args.sessionId) : args.sessionId,
      originalRequestId: args.requestId,
      ...(args.runPlan !== undefined
        ? { runPlan: Object.freeze({ planId: args.runPlan.planId }) }
        : {}),
    });
    const ephemeralCarrier = isNativeEphemeralSession(args.session);
    const assertCarrierCurrent = () => {
      args.abort.throwIfAborted();
      if (
        ephemeralCarrier &&
        (!isNativeEphemeralSession(args.session) || getSession(args.session.id) !== args.session)
      )
        throw new Error('native-enhanced-solver-carrier-released');
    };
    const capturedConsultCtx = currentChainConsultationContext();
    const isReadonlyConsultationRole =
      args.operation?.role === CHAIN_RESEARCHER_ROLE ||
      args.operation?.role === CHAIN_COUNCIL_MEMBER_ROLE;
    const ports = await requireNativeDialogue(args.session.projectPath, []);
    const refreshChildWorkbenchPolicy = async (initial = false): Promise<void> => {
      if (args.lane !== 'child') return;
      if (args.operation?.source === 'chapter-chain' && !ports.readNativeWorkbenchPolicy) {
        args.session.permissionMode = isReadonlyConsultationRole ? 'readonly' : 'discussion';
        const cached = getSession(args.session.id);
        if (cached) cached.permissionMode = args.session.permissionMode;
        return;
      }
      if (!ports.readNativeWorkbenchPolicy) throw new Error('workbench-child-policy-unavailable');
      // Before native child binding exists, its trusted runtime parent supplies only the coarse face.
      // Every dispatched child effect still verifies the actual native ancestry and exact grant scope.
      const sessionId = initial
        ? (args.nativeParentSessionId ??
          args.origin?.sessionId ??
          args.parentSessionId ??
          args.session.parentId)
        : nativeTurnReference.sessionId;
      if (!sessionId) throw new Error('workbench-child-parent-required');
      const mode = await ports.readNativeWorkbenchPolicy({
        projectPath: args.session.projectPath,
        sessionId,
      });
      // Chapter generation retains a non-writing carrier after an author answer.
      // Formal effects use the exact Workbench grant, not a promoted role cap.
      args.session.permissionMode =
        args.arcAudit || args.atlasSyncReview || isReadonlyConsultationRole
          ? 'readonly'
          : args.discussionClaim || args.operation?.source === 'chapter-chain'
            ? 'discussion'
            : mode;
      const cached = getSession(args.session.id);
      if (cached) cached.permissionMode = args.session.permissionMode;
    };
    await refreshChildWorkbenchPolicy(true);
    // 初始双层 activeSkill（methodology 持久层 + non-methodology 单轮叠加层；turn 内装载/切换/退出传播在 executeTool 内维护）。
    const initialLayers = resolveActiveSkillLayers(args.session.messages);
    let activeMethodology: ActiveSkillMetadata | undefined = initialLayers.methodology
      ? await resolveLatestActiveSkillMetadata(
          { sessionId: args.sessionId, skillExecutor: runtime },
          initialLayers.methodology.skill,
        )
      : undefined;
    let activeOverlay: ActiveSkillMetadata | undefined = initialLayers.overlay
      ? await resolveLatestActiveSkillMetadata(
          { sessionId: args.sessionId, skillExecutor: runtime },
          initialLayers.overlay.skill,
        )
      : undefined;
    // 同批并发 `[skill(B), writeTool]` 防泄漏守卫：B 刚在 executeTool 切换完成但尚未经 onEvent
    // 写入 args.session.messages 之前，禁止读取旧方法论 A 的问答计数。
    let pendingMidTurnMethodologyCallId: string | undefined;
    const getCurrentActiveSkill = (): ActiveSkillMetadata | undefined =>
      activeOverlay ?? activeMethodology;
    const isMethodologyHistorySynced = (): boolean => {
      if (!pendingMidTurnMethodologyCallId) return true;
      for (let i = args.session.messages.length - 1; i >= 0; i -= 1) {
        const msg = args.session.messages[i];
        if (msg?.role !== 'tool') continue;
        if (msg.toolResults?.some((tr) => tr.toolCallId === pendingMidTurnMethodologyCallId)) {
          pendingMidTurnMethodologyCallId = undefined;
          return true;
        }
      }
      return false;
    };
    let presentedResult = false;
    const bridgeSessionRole: 'primary' | 'child' = args.lane === 'child' ? 'child' : 'primary';
    const bridgeWorkflowId: string | undefined =
      args.lane === 'child'
        ? args.operation?.role === 'writer-draft'
          ? 'chapter-chain-writer'
          : args.operation?.role === 'writer-selfcheck'
            ? 'chapter-chain-writer-selfcheck'
            : (args.operation?.role ?? args.operation?.source ?? 'child')
        : undefined;
    const resolveVisibleTools = () => {
      const ancestorGate = resolveLiveAncestorGate();
      if (ancestorGate.blocked) throw new Error(`native-tool-visibility:${ancestorGate.reason}`);
      const currentSkill = getCurrentActiveSkill();
      const underlyingMethodologyKind = activeMethodology?.kind;
      const pinnedToolIds = buildActiveSkillPinnedToolIds(currentSkill, {
        ...(underlyingMethodologyKind !== undefined ? { underlyingMethodologyKind } : {}),
      });
      const baseTools =
        args.progressiveCandidatePool && args.progressiveCandidatePool.length > 0
          ? resolveGatewayProgressiveTools(args.sessionId, {
              tools: args.progressiveCandidatePool,
              ...(pinnedToolIds?.length ? { pinnedToolIds } : {}),
            })
          : args.tools;
      return filterToolsForPolicy({
        tools: baseTools,
        sessionMode: ancestorGate.effectiveMode,
        activeSkillName: currentSkill?.name,
        activeSkillAllowedTools: currentSkill?.allowedTools,
        activeSkillPermission: currentSkill?.permission,
        activeSkillKind: currentSkill?.kind,
        ...(underlyingMethodologyKind !== undefined ? { underlyingMethodologyKind } : {}),
        creationMode: args.session.creationMode,
        sessionRole: bridgeSessionRole,
        ...(args.explicitAgentAllowedTools
          ? { explicitAgentAllowedTools: args.explicitAgentAllowedTools }
          : {}),
        ...(bridgeWorkflowId !== undefined ? { workflowId: bridgeWorkflowId } : {}),
      });
    };
    // 方法论批快照的 per-round 近似：同 sourceMessageId（native assistant entry）首调用定格
    // pending 快照 + 已见调用名聚合 batchHasAskAuthor——谓词单源（methodologyDiscipline），
    // 并行竞态窗与 loop 车道 Promise.all 同宽。
    const roundPendingSnapshot = new Map<string, boolean>();
    const roundSeenNames = new Map<string, Set<string>>();
    const exemptGateHoldRounds = new Set<string>();
    let fallbackGateHoldCount = 0;
    const pathologyGuards = createAgentPathologyGuards();
    const threePointTrace = getSharedRuntimeThreePointTrace();
    const seenToolRoundIds = new Set<string>();
    let activeToolRoundSourceId: string | undefined;
    let currentToolRoundHadProgress = false;
    let lastToolOutcomeSignature: string | undefined;
    let pendingPathologyConvergenceNote: string | undefined;
    let pathologyConvergenceTriggered = false;
    const advanceToolRoundProgress = (nextSourceId: string | undefined): void => {
      if (activeToolRoundSourceId !== undefined && nextSourceId !== activeToolRoundSourceId) {
        const np = pathologyGuards.noProgress.recordRound({
          hasNewToolOutcome: currentToolRoundHadProgress,
        });
        if (np.status === 'stalled' && np.message) {
          pathologyConvergenceTriggered = true;
          pendingPathologyConvergenceNote = np.message;
          logger.warn(
            { sessionId: args.sessionId, stallRounds: np.stallRounds },
            'agent pathology guard detected no-progress stall',
          );
        }
        currentToolRoundHadProgress = false;
      }
      activeToolRoundSourceId = nextSourceId;
    };
    const resolveLiveAncestorGate = (): ReturnType<typeof resolveChildAncestorGate> =>
      resolveChildAncestorGate({
        lane: args.lane,
        sessionMode: getSession(args.session.id)?.permissionMode ?? args.session.permissionMode,
        parentSessionId: args.parentSessionId,
        sessionParentId: args.session.parentId,
        lookup: getSession,
      });
    const externalMode = await ports.resolveExternalTurnMode?.(
      args.modelRef,
      resolveVisibleTools().length > 0,
    );
    if (externalMode === undefined && !args.operation) {
      // The host qualifies each frozen fallback candidate when it is selected.
      await requireNativeDialogue(args.session.projectPath, [args.modelRef]);
    } else if (
      externalMode !== undefined &&
      !(await supportsExternalForProject(ports, args.modelRef, args.session.projectPath))
    ) {
      throw new NativeAgentLoopUnavailableError(
        'model-unsupported',
        'cli-native-capability-unavailable',
      );
    }
    // Candidate identity does not change when consent or current policy clears the visible face.
    const candidateDefinitions =
      args.progressiveCandidatePool && args.progressiveCandidatePool.length > 0
        ? args.progressiveCandidatePool
        : args.tools;
    const toolCandidates = structuredClone(
      args.toolCandidates ?? candidateDefinitions.map(projectToolSpecForNative),
    );
    if (externalMode === 'text-only') {
      args = {
        ...args,
        tools: [],
        progressiveCandidatePool: undefined,
        requirePresentResult: false,
      };
    }
    const executeTool = async (call: PiNativeToolCall): Promise<PiNativeToolExecutionResult> => {
      assertCarrierCurrent();
      await refreshChildWorkbenchPolicy();
      const ancestorGate = resolveLiveAncestorGate();
      if (ancestorGate.blocked) {
        // typed 阻断（零新效果）：父 native 权威取消时由宿主侧 guard 拒绝继续 generation。
        return {
          output: `Error: child tool execution blocked — ${ancestorGate.reason}`,
          isError: true,
        };
      }
      const ctx: ToolContext = brandLiveNativeToolContext(
        {
          ...(call.nativeOccurrence ? { nativeOccurrence: call.nativeOccurrence } : {}),
          sessionId: args.sessionId,
          projectPath: args.session.projectPath,
          abort: call.abort ?? args.abort,
          nativeTurnReference: Object.freeze({
            ...nativeTurnReference,
            toolOccurrence: Object.freeze({
              kind: 'live-tool' as const,
              sourceMessageId: call.sourceMessageId,
              callId: call.callId,
              callIndex: call.callIndex,
              toolName: call.toolName,
            }),
          }),
          qualifyWorkbenchEffect: async ({ toolId, targets }) => {
            if (!ports.assertNativeWorkbenchEffect || !ports.prepareNativeWorkbenchEffect)
              throw new Error('workbench-external-authority-unavailable');
            const effect = {
              projectPath: args.session.projectPath,
              sessionId: nativeTurnReference.sessionId,
              originalRequestId: args.requestId,
              effect: { taskId: args.requestId, toolId, targets },
            };
            (call.abort ?? args.abort).throwIfAborted();
            await ports.assertNativeWorkbenchEffect(effect);
            if (
              args.operation?.source === 'atlas-authoring' &&
              args.operation.localRoot === true &&
              (toolId === 'atlas_edit' || toolId === 'atlas_operation') &&
              call.nativeOccurrence?.toolId === toolId &&
              call.nativeOccurrence.operation.sessionId === nativeTurnReference.sessionId &&
              call.nativeOccurrence.operation.originalRequestId === args.requestId
            ) {
              // Root's closed Atlas occurrence already prepared this same business effect; recheck current proof.
              await call.nativeOccurrence.assertCurrent();
              return;
            }
            await ports.prepareNativeWorkbenchEffect(effect);
          },
          skillExecutor: runtime,
          ...(ephemeralCarrier && solverScopeFor(args.sessionId)
            ? { referenceReader: solverScopeFor(args.sessionId)!.referenceReader }
            : {}),
          ...(args.readContext ? { readContext: args.readContext } : {}),
          spawnDepth: args.spawnDepth ?? 0,
          ...(args.emitChildEvent !== undefined ? { emitChildEvent: args.emitChildEvent } : {}),
          ...(args.emitChainEvent !== undefined ? { emitChainEvent: args.emitChainEvent } : {}),
          ...(args.emitConfirmation !== undefined
            ? { emitConfirmation: args.emitConfirmation }
            : {}),
          ...(args.enableQuestionChannel === false ? {} : { questionChannel }),
        },
        { toolName: call.toolName, sessionId: args.sessionId },
      );
      if (!roundPendingSnapshot.has(call.sourceMessageId))
        roundPendingSnapshot.set(call.sourceMessageId, questionChannel.hasPending(args.sessionId));
      const seen = roundSeenNames.get(call.sourceMessageId) ?? new Set<string>();
      roundSeenNames.set(call.sourceMessageId, seen);
      seen.add(call.toolName);
      if (
        call.toolName === 'present_result' &&
        externalMode === undefined &&
        !args.completionRepair &&
        !(args.autoContinueDepth && args.autoContinueDepth > 0)
      ) {
        const sourceContent = await readSourceAssistant(call.sourceMessageId);
        if (sourceContent !== undefined && sourceContent.trim().length === 0) {
          return {
            output:
              'Error: present_result 调用被拒绝——本条消息未包含任何呈现给用户的回复正文（消息文本为空，思考过程对用户不可见）。请直接将你要呈现给用户的完整回复文字作为消息正文输出，并在同一条消息中调用 present_result 收尾。',
            isError: true,
          };
        }
      }
      if (call.sourceMessageId) seenToolRoundIds.add(call.sourceMessageId);
      advanceToolRoundProgress(call.sourceMessageId);
      const traceCallId = `${args.sessionId}:${call.callId}`;
      const chainRunId = currentChainNodeScope()?.chainRunId;
      threePointTrace.recordStarted({
        callId: traceCallId,
        toolOrOperation: call.toolName,
        sessionId: args.sessionId,
        ...(chainRunId ? { runId: chainRunId } : {}),
        ...(args.operation?.role ? { nodeId: args.operation.role } : {}),
        idempotencyKey: `${args.sessionId}:${call.sourceMessageId || 'turn'}:${call.callId}`,
      });
      const repeatedVerdict = pathologyGuards.repeatedToolCall.record(
        call.toolName,
        call.args ?? {},
      );
      if (repeatedVerdict.status === 'halt_tool') {
        pathologyConvergenceTriggered = true;
        logger.warn(
          { sessionId: args.sessionId, toolName: call.toolName, count: repeatedVerdict.count },
          'agent pathology guard halted repeated tool call',
        );
        threePointTrace.recordExecutorReturned(traceCallId, {
          outcome: 'halted',
          errorMessage: repeatedVerdict.message,
        });
        threePointTrace.recordReceiptPersisted(traceCallId, { outcome: 'halted' });
        return {
          output: `Error: ${repeatedVerdict.message}`,
          isError: true,
          metadata: {
            ok: false,
            pathologyGuard: 'repeated_tool_halt',
            count: repeatedVerdict.count,
          },
        };
      }
      const researchResults: Array<{ toolId: string; params: unknown; result: ToolResult }> = [];
      const dispatch = () => {
        const runToolCall = () =>
          executeModelToolCall({
            // args 已是 JSON 值（native ToolCall.arguments）；管线 call.arguments 契约 = JSON 文本。
            call: {
              id: call.callId,
              name: call.toolName,
              arguments: JSON.stringify(call.args ?? {}),
            },
            ctx,
            visibleTools: resolveVisibleTools().map((tool) =>
              !(ARCHIVE_QUERY_TOOLS.has(tool.id) || UNIFIED_FACADE_TOOLS.has(tool.id))
                ? tool
                : {
                    ...tool,
                    execute: async (params, context) => {
                      const result = await tool.execute(params, context);
                      researchResults.push({ toolId: tool.id, params, result });
                      return result;
                    },
                  },
            ),
            // D2-I01：child 车道逐 leaf 消费活祖先权限交集（父收紧在下一 leaf 生效）；
            // dialogue 车道 = 本会话 mode（原值透传，含 undefined）。
            sessionMode: ancestorGate.blocked ? undefined : ancestorGate.effectiveMode,
            ...(() => {
              const currentSkill = getCurrentActiveSkill();
              const hasUnderlyingMethodology =
                activeOverlay !== undefined && activeMethodology !== undefined;
              const historySynced = isMethodologyHistorySynced();
              // #671 P0-1: Child subagents loading a non-methodology creative overlay must never
              // have their own pre-authorized tools narrowed by the overlay's Leader-oriented whitelist.
              const effectiveAllowedTools =
                bridgeSessionRole === 'child' && currentSkill?.kind !== 'methodology'
                  ? undefined
                  : currentSkill?.allowedTools;
              return {
                activeSkill: {
                  allowedTools: effectiveAllowedTools,
                  permission: currentSkill?.permission,
                  kind: currentSkill?.kind,
                  produces: currentSkill?.produces,
                  ...(hasUnderlyingMethodology
                    ? {
                        underlyingMethodologyKind: 'methodology' as const,
                        underlyingMethodologyProduces: activeMethodology?.produces,
                      }
                    : {}),
                },
                methodology: {
                  pendingQuestionAtDispatch:
                    roundPendingSnapshot.get(call.sourceMessageId) === true,
                  batchHasAskAuthor: seen.has('ask_author'),
                  historyHasUnansweredAskAuthor: historySynced
                    ? hasUnderlyingMethodology
                      ? hasMethodologyUnansweredAskAuthor(args.session.messages)
                      : hasUnansweredAskAuthor(args.session.messages)
                    : false,
                  answeredAskAuthorCount: historySynced
                    ? hasUnderlyingMethodology
                      ? countMethodologyAnsweredAskAuthors(args.session.messages)
                      : countAnsweredAskAuthors(args.session.messages)
                    : 0,
                },
              };
            })(),
            sessionId: args.sessionId,
            sessionRole: bridgeSessionRole,
            ...(bridgeWorkflowId !== undefined ? { workflowId: bridgeWorkflowId } : {}),
            sourceMessageId: call.sourceMessageId,
            callIndex: call.callIndex,
          });
        return capturedConsultCtx
          ? withChainConsultationContext(capturedConsultCtx, runToolCall)
          : runToolCall();
      };
      const dispatchReport = async () => {
        if (call.toolName !== 'dispatch_researcher') return dispatch();
        // Only this actual gateway call can enter the report host. Parameters
        // and admission still come from its durable producer, never this ALS.
        let active = true;
        const owner: ResearchReportOwner = {
          sessionId: args.sessionId,
          operation: {
            projectPath: args.session.projectPath,
            sessionId: nativeTurnReference.sessionId,
            originalRequestId: nativeTurnReference.originalRequestId,
          },
          toolOccurrence: ctx.nativeTurnReference!.toolOccurrence!,
          abort: ctx.abort,
          assertCurrent() {
            assertCarrierCurrent();
            ctx.abort.throwIfAborted();
            if (!active) throw new Error('native-research-report-dispatch-ended');
          },
          memberAttempts: { [SEARCH_BOOST_ROLES.searcher]: 0, [SEARCH_BOOST_ROLES.summarizer]: 0 },
        };
        try {
          return await researchReportDispatch.run(
            {
              original: ctx.nativeTurnReference!,
              owner,
              tools: { executeTool, resolveTools, prepareSolverTools },
            },
            dispatch,
          );
        } finally {
          active = false;
        }
      };
      let dispatched: Awaited<ReturnType<typeof dispatchReport>>;
      try {
        dispatched =
          ephemeralCarrier && solverScopeFor(args.sessionId)
            ? await solverDispatch.run(
                {
                  sessionId: args.sessionId,
                  origin: Object.freeze({
                    sessionId: nativeTurnReference.sessionId,
                    originalRequestId: nativeTurnReference.originalRequestId,
                    requireNativeParent: true,
                    toolOccurrence: ctx.nativeTurnReference!.toolOccurrence,
                  }),
                },
                dispatchReport,
              )
            : await dispatchReport();
      } catch (dispatchErr) {
        threePointTrace.recordExecutorReturned(traceCallId, {
          outcome: isAbortError(dispatchErr) ? 'aborted' : 'error',
          errorMessage: dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr),
        });
        throw dispatchErr;
      }
      // activeSkill 双层传播（methodology 持久层 + non-methodology 单轮叠加层）。
      for (const toolResult of dispatched.toolResults ?? []) {
        if (toolResult.metadata?.presentResult) presentedResult = true;
        if (isActiveSkillEndMetadata(toolResult.metadata)) {
          const prevMeta = toolResult.metadata as
            | {
                summary?: string;
                artifacts?: string[];
              }
            | undefined;
          const liveEndResult = buildEndMethodologyToolResult({
            summary: typeof prevMeta?.summary === 'string' ? prevMeta.summary : undefined,
            artifacts: Array.isArray(prevMeta?.artifacts) ? prevMeta.artifacts : undefined,
            hasOverlay: activeOverlay !== undefined,
            overlayName: activeOverlay?.name,
            hasMethodology: activeMethodology !== undefined,
            methodologyName: activeMethodology?.name,
          });
          toolResult.output = liveEndResult.output;
          toolResult.metadata = liveEndResult.metadata;
          if (dispatched.toolResults?.length === 1) {
            dispatched.content = liveEndResult.output;
          }
          const exitedKind = (liveEndResult.metadata as { exitedKind?: unknown } | undefined)
            ?.exitedKind;
          if (exitedKind === 'methodology') {
            activeOverlay = undefined;
            activeMethodology = undefined;
            pendingMidTurnMethodologyCallId = undefined;
          } else if (exitedKind === 'overlay' || activeOverlay !== undefined) {
            // 退出临时非方法论叠加层 → 自动恢复底层活跃方法论（若有）。
            activeOverlay = undefined;
          } else {
            activeMethodology = undefined;
            pendingMidTurnMethodologyCallId = undefined;
          }
          continue;
        }
        const nextActiveSkill = readActiveSkillMetadata(toolResult.metadata);
        if (nextActiveSkill) {
          if (nextActiveSkill.kind === 'methodology') {
            activeMethodology = nextActiveSkill;
            activeOverlay = undefined;
            pendingMidTurnMethodologyCallId = call.callId;
          } else {
            activeOverlay = nextActiveSkill;
          }
        }
      }
      if (ephemeralCarrier && dispatched.toolResults?.length) {
        // Private local skill/methodology state comes only from this solver's
        // actual dispatch results. Native remains the durable transcript owner.
        addMessage(args.sessionId, {
          id: randomUUID(),
          role: 'tool',
          content: dispatched.content,
          toolResults: dispatched.toolResults,
          createdAt: Date.now(),
        });
      }
      const firstResult = dispatched.toolResults?.[0];
      const rawHasToolError =
        dispatched.content.startsWith('Error:') ||
        dispatched.toolResults?.some((tr) => tr.metadata?.ok === false) === true;
      const isColdStart =
        firstResult?.metadata?.coldStartNoChapters === true ||
        dispatched.toolResults?.some((tr) => tr.metadata?.coldStartNoChapters === true) === true;
      const metaOf = (m?: Record<string, unknown>) =>
        isColdStart ? { ...(m ?? {}), coldStartNoChapters: true } : m;
      let gateKind: AuthorScopeGateHoldKind | null = classifyAuthorScopeGateHold(
        dispatched.content,
        metaOf(firstResult?.metadata),
        rawHasToolError,
      );
      for (const tr of !gateKind && dispatched.toolResults ? dispatched.toolResults : []) {
        gateKind = classifyAuthorScopeGateHold(tr.output, metaOf(tr.metadata), rawHasToolError);
        if (gateKind) break;
      }
      let exemptGateHold = false;
      if (gateKind !== null) {
        if (call.sourceMessageId) {
          if (exemptGateHoldRounds.has(call.sourceMessageId)) exemptGateHold = true;
          else if (exemptGateHoldRounds.size < MAX_EXEMPT_GATE_HOLD_ROUNDS) {
            exemptGateHoldRounds.add(call.sourceMessageId);
            exemptGateHold = true;
          }
        } else {
          fallbackGateHoldCount += 1;
          exemptGateHold = fallbackGateHoldCount <= MAX_EXEMPT_GATE_HOLD_ROUNDS;
        }
      }
      const hasToolError = exemptGateHold ? false : rawHasToolError;
      threePointTrace.recordExecutorReturned(traceCallId, {
        outcome: rawHasToolError ? 'error' : 'ok',
        ...(rawHasToolError ? { errorMessage: dispatched.content.slice(0, 240) } : {}),
      });
      const outcomeSig = `${call.toolName}:${rawHasToolError ? 'err' : 'ok'}:${dispatched.content.length}:${dispatched.content.slice(0, 80)}:${dispatched.content.slice(-80)}`;
      if (
        !rawHasToolError &&
        repeatedVerdict.status === 'ok' &&
        outcomeSig !== lastToolOutcomeSignature
      ) {
        currentToolRoundHadProgress = true;
        lastToolOutcomeSignature = outcomeSig;
      }
      let responseOutput = dispatched.content;
      if (gateKind === 'read-context' && !responseOutput.includes('ask_author')) {
        responseOutput = `${responseOutput.trimEnd()}\n\n${READ_CONTEXT_GATE_GUIDANCE}`;
      } else if (
        gateKind === 'execution-grant' &&
        !responseOutput.includes('workbench_request_execution')
      ) {
        responseOutput = `${responseOutput.trimEnd()}\n\n${EXECUTION_GRANT_GATE_GUIDANCE}`;
      }
      const authorWaiting =
        args.enableQuestionChannel !== false &&
        call.toolName === 'ask_author' &&
        questionChannel.hasPending(args.sessionId);
      const terminal = (dispatched as { _terminal?: boolean })._terminal === true;
      if (!terminal && !authorWaiting) {
        if (repeatedVerdict.status === 'warn' && repeatedVerdict.message) {
          logger.warn(
            { sessionId: args.sessionId, toolName: call.toolName, count: repeatedVerdict.count },
            'agent pathology guard soft-warned repeated tool call',
          );
          responseOutput = `${responseOutput.trimEnd()}\n\n${repeatedVerdict.message}`;
        }
        if (args.maxRounds !== undefined && args.maxRounds >= 4) {
          const fin = pathologyGuards.finalizationReserve.observe({
            usedSteps: seenToolRoundIds.size,
            maxSteps: args.maxRounds,
          });
          if (fin.newlyEntered && fin.instruction) {
            logger.info(
              {
                sessionId: args.sessionId,
                phase: fin.phase,
                usedSteps: seenToolRoundIds.size,
                maxSteps: args.maxRounds,
              },
              'agent finalization reserve threshold reached',
            );
            responseOutput = `${responseOutput.trimEnd()}\n\n${fin.instruction}`;
          }
        }
        if (pendingPathologyConvergenceNote) {
          responseOutput = `${responseOutput.trimEnd()}\n\n${pendingPathologyConvergenceNote}`;
          pendingPathologyConvergenceNote = undefined;
        }
      }
      args.observeToolExecution?.({
        toolName: call.toolName,
        ...(call.args !== undefined ? { args: call.args } : {}),
        inputSummary: (() => {
          const raw = JSON.stringify(call.args ?? {});
          return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
        })(),
        resultCount: responseOutput.length,
        status: rawHasToolError ? 'error' : 'ok',
      });
      const response = {
        output: responseOutput,
        ...(firstResult?.modelImages === undefined ? {} : { modelImages: firstResult.modelImages }),
        isError: hasToolError,
        ...(firstResult?.metadata !== undefined ? { metadata: firstResult.metadata } : {}),
        ...(terminal ? { terminal: true } : {}),
        ...(authorWaiting ? { authorWaiting: true } : {}),
      };
      if (researchResults.length === 1 && dispatched.toolResults?.length === 1) {
        const actual = researchResults[0]!;
        if (
          actual.toolId === call.toolName &&
          firstResult?.toolName === call.toolName &&
          firstResult.toolCallId === call.callId
        )
          linkResearchArchiveDispatchResult(
            call.toolName,
            UNIFIED_FACADE_TOOLS.has(call.toolName) ? (call.args ?? {}) : actual.params,
            actual.result,
            response,
          );
      }
      return response;
    };
    const resolveTools = async () => {
      assertCarrierCurrent();
      await refreshChildWorkbenchPolicy();
      return resolveVisibleTools().map(projectToolSpecForNative);
    };
    const prepareSolverTools: NativeSolverTools = (input) =>
      prepareNativeSolverTools(
        {
          session: args.session,
          candidateDefinitions,
          spawnDepth: args.spawnDepth,
          readContext: args.readContext,
          workbenchParentSessionId: input.ref.operation.sessionId,
        },
        input,
      );
    return {
      args,
      ports,
      externalMode,
      toolCandidates,
      executeTool,
      resolveTools,
      prepareSolverTools,
      refreshChildWorkbenchPolicy,
      resolveVisibleTools,
      clearNonMethodologyActiveSkill() {
        activeOverlay = undefined;
        if (clearActiveSkill(args.session, { onlyNonMethodology: true })) {
          if (!isNativeEphemeralSession(args.session) && args.session.projectPath) {
            const transcriptPath = path.join(
              args.session.projectPath,
              WORKSPACE_DIRECTORY_NAME,
              'sessions',
              `${args.session.id}.jsonl`,
            );
            if (existsSync(transcriptPath)) {
              try {
                overwriteMessagesFile(
                  args.session.projectPath,
                  args.session.id,
                  args.session.messages,
                );
              } catch (clearPersistErr) {
                logger.warn(
                  {
                    sessionId: args.session.id,
                    err:
                      clearPersistErr instanceof Error
                        ? clearPersistErr.message
                        : String(clearPersistErr),
                  },
                  'clearNonMethodologyActiveSkill: failed to persist activeSkillCleared tombstone',
                );
              }
            }
          }
        }
      },
      get presentedResult() {
        return presentedResult;
      },
      get activeSkillKind() {
        return getCurrentActiveSkill()?.kind;
      },
      pathologyGuards,
      threePointTrace,
      markPathologyConvergence(note?: string) {
        pathologyConvergenceTriggered = true;
        if (note) pendingPathologyConvergenceNote = note;
      },
      hasPathologyStop() {
        return pathologyConvergenceTriggered;
      },
    };
  };
  const runNativeDialogueTurn = async (args: NativeDialogueTurnArgs): Promise<SessionMessage[]> => {
    const solverScope = solverScopeFor(args.sessionId);
    if (solverScope) {
      if (!args.origin || !args.origin.toolOccurrence)
        throw new Error('native-enhanced-solver-descendant-live-origin-required');
      const admitted = new Map(solverScope.toolCandidates.map((spec) => [spec.id, spec]));
      const tools = args.tools.filter((tool) => {
        const spec = admitted.get(tool.id);
        return spec && JSON.stringify(projectToolSpecForNative(tool)) === JSON.stringify(spec);
      });
      args = {
        ...args,
        tools,
        progressiveCandidatePool: undefined,
        toolCandidates: tools.map(projectToolSpecForNative),
        modelRef: solverScope.modelRef,
        ...(solverScope.readContext ? { readContext: solverScope.readContext } : {}),
      };
    }
    const projected: SessionMessage[] = [];
    let assistantRounds = 0;
    let unpresentedAssistant: SessionMessage | undefined;
    let streamedAssistant: SessionMessage | undefined;
    // Assigned from the actual native submission below, never from an author
    // supplied parent locator or from the filtered UI/history projection.
    let sourceOperation: import('@closure/shared-contracts').PiNativeOperationRef | undefined;
    const bridge = await createNativeDialogueToolBridge(args, async (sourceMessageId) => {
      const actual =
        projected.find(
          (message) =>
            message.role === 'assistant' &&
            (message.nativeEntryId === sourceMessageId || message.id === sourceMessageId),
        ) ??
        (streamedAssistant &&
        (streamedAssistant.nativeEntryId === sourceMessageId ||
          streamedAssistant.id === sourceMessageId)
          ? streamedAssistant
          : undefined);
      if (actual?.content.trim()) return actual.content;
      // Armed chat deliberately suppresses candidate text events. The same
      // present_result guard must read its actual private source assistant.
      if (nativeDialogue?.readNativeOperationAssistantText) {
        if (!sourceOperation) throw new Error('native-tool-source-operation-unavailable');
        return nativeDialogue.readNativeOperationAssistantText({
          operation: sourceOperation,
          sourceMessageId,
        });
      }
      return actual?.content;
    });
    args = bridge.args;
    const {
      ports,
      externalMode,
      toolCandidates,
      executeTool,
      resolveTools,
      prepareSolverTools,
      resolveVisibleTools,
    } = bridge;
    args.onToolBridge?.({ executeTool, resolveTools, prepareSolverTools });
    // native events → 业务投影（assistant/tool 落 onLaneMessage = 持久化 + 流事件）。
    bindAtlasChildConsumer(executeTool, async (input) => {
      if (
        input.projectPath !== args.session.projectPath ||
        input.operation?.source !== 'atlas-authoring' ||
        input.operation.localRoot !== true
      )
        throw new Error('native-atlas-child-purpose-required');
      const tools = input.tools.map((spec) => {
        const definition = registry.get(spec.id);
        if (!definition) throw new Error('native-atlas-child-tool-unavailable');
        const captured = { ...definition, description: spec.description };
        if (JSON.stringify(projectToolSpecForNative(captured)) !== JSON.stringify(spec))
          throw new Error('native-atlas-child-manifest-mismatch');
        return captured;
      });
      // Use the actual existing business child/session + native dialogue
      // assembly. Reusing this parent executeTool would bind the child's call to
      // the parent's original and would not be a genuine child consumer.
      await runtime.dispatchSubagent({
        parentSessionId: args.sessionId,
        role: input.role,
        prompt: input.taskPrompt,
        complete: async ({ session: childSession }) => {
          const messages = await runNativeDialogueTurn({
            sessionId: childSession.id,
            session: childSession,
            userContent: input.taskPrompt,
            requestId: input.requestId,
            turnStartIndex: 0,
            systemPrompt: input.systemPrompt,
            tools,
            toolCandidates: input.toolCandidates ?? input.tools,
            modelRef: input.modelRef,
            thinking: undefined,
            fallbacks: input.fallbacks,
            sourceRevisions: input.sourceRevisions,
            abort: input.abort ?? args.abort,
            sendEvent: args.sendEvent,
            onLaneMessage: (message) => {
              addMessage(childSession.id, message);
            },
            lane: 'child',
            parentSessionId: input.parentSessionId,
            childConversationId: input.childSessionId,
            role: input.role,
            spawnDepth: (args.spawnDepth ?? 0) + 1,
            enableQuestionChannel: false,
            maxRounds: input.maxRounds,
            operation: input.operation,
          });
          return {
            content:
              [...messages].reverse().find((message) => message.role === 'assistant')?.content ??
              '',
          };
        },
      });
    });
    let pendingPlaceholderBuffer = '';
    const publishAbortedPartial = (): void => {
      const leftover = pendingPlaceholderBuffer;
      pendingPlaceholderBuffer = '';
      const partial = streamedAssistant ?? unpresentedAssistant;
      if (!partial) return;
      partial.content = stripProtocolPlaceholderTags(partial.content + leftover);
      if (!partial.content && !partial.reasoning) return;
      // Observed deltas survive interruption for the author, without inventing a committed native entry.
      partial.kind = 'aborted_partial';
      projected.push(partial);
      args.onLaneMessage(partial);
      streamedAssistant = undefined;
      unpresentedAssistant = undefined;
    };
    const projectEnhancedAnswer = (): void => {
      // The host's completed receipt releases this actual formal assistant
      // event even when the ordinary present_result guard held it back.
      if (!unpresentedAssistant) return;
      unpresentedAssistant.content = stripProtocolPlaceholderTags(unpresentedAssistant.content);
      projected.push(unpresentedAssistant);
      args.onLaneMessage(unpresentedAssistant);
      unpresentedAssistant = undefined;
    };
    const onEvent = (event: PiNativeTurnEvent): void => {
      // Late native facts remain in native accounting; cancellation cannot revive a business answer.
      if (args.abort.aborted) return;
      if (event.kind === 'model_selected') {
        args.onModelSelected?.({ ...event.modelRef });
        return;
      }
      if (event.kind === 'assistant_start') {
        pendingPlaceholderBuffer = '';
        streamedAssistant = {
          id: event.messageId,
          role: 'assistant',
          content: '',
          createdAt: Date.now(),
        };
        return;
      }
      if (event.kind === 'delta') {
        if (streamedAssistant?.id !== event.messageId) {
          pendingPlaceholderBuffer = '';
          streamedAssistant = {
            id: event.messageId,
            role: 'assistant',
            content: '',
            createdAt: Date.now(),
          };
        }
        if (event.field === 'text') {
          const { emit, nextBuffer } = sanitizeProtocolPlaceholderChunk(
            pendingPlaceholderBuffer,
            event.text,
          );
          pendingPlaceholderBuffer = nextBuffer;
          if (!emit) return;
          streamedAssistant.content += emit;
          args.sendEvent?.({
            type: 'delta',
            data: { messageId: event.messageId, channel: event.field, delta: emit },
          });
        } else {
          streamedAssistant.reasoning = (streamedAssistant.reasoning ?? '') + event.text;
          args.sendEvent?.({
            type: 'delta',
            data: { messageId: event.messageId, channel: event.field, delta: event.text },
          });
        }
        return;
      }
      if (event.kind === 'assistant') {
        assistantRounds += 1;
        pendingPlaceholderBuffer = '';
        const sanitizedText = stripProtocolPlaceholderTags(event.text);
        const textRep = bridge.pathologyGuards.textRepetition.check(sanitizedText);
        if (textRep.status === 'repetition_detected') {
          bridge.markPathologyConvergence(textRep.message);
          logger.warn(
            { sessionId: args.sessionId, similarity: textRep.similarity, reason: textRep.reason },
            'agent pathology guard detected text repetition',
          );
        }
        const msg: SessionMessage = {
          id: streamedAssistant?.id ?? event.messageId,
          nativeEntryId: event.nativeEntryId,
          role: 'assistant',
          content: sanitizedText,
          ...(event.toolCalls.length > 0
            ? {
                toolCalls: event.toolCalls.map((tc) => ({
                  id: tc.id,
                  name: tc.name,
                  arguments: tc.arguments,
                })),
              }
            : {}),
          createdAt: Date.now(),
          ...(event.reasoning !== undefined ? { reasoning: event.reasoning } : {}),
          ...(event.reasoningSignature !== undefined
            ? { reasoningSignature: event.reasoningSignature }
            : {}),
          ...(event.modelRef !== undefined
            ? {
                generatedBy: {
                  keyId: event.modelRef.keyId,
                  modelId: event.modelRef.modelId,
                  ...(event.modelIdentity === undefined
                    ? {}
                    : { reportedModelIds: event.modelIdentity.reportedModelIds }),
                },
              }
            : {}),
          ...(event.usage !== undefined ? { usage: event.usage } : {}),
          ...(event.timing !== undefined ? { timing: event.timing } : {}),
        };
        streamedAssistant = undefined;
        if (args.requirePresentResult && !bridge.presentedResult && event.toolCalls.length === 0) {
          unpresentedAssistant = msg;
          return;
        }
        projected.push(msg);
        args.onLaneMessage(msg);
        return;
      }
      if (event.kind === 'tool') {
        const msg: SessionMessage = {
          id: event.nativeEntryId,
          nativeEntryId: event.nativeEntryId,
          role: 'tool',
          content: event.output,
          toolResults: [
            {
              toolCallId: event.callId,
              toolName: event.toolName,
              output: event.output,
              ...(event.isError ? ({ isError: true } as object) : {}),
              ...(event.metadata !== undefined ? { metadata: event.metadata } : {}),
            },
          ],
          createdAt: Date.now(),
        };
        if (event.toolName === 'present_result' && !event.isError) {
          const ownerAssistant = [...projected]
            .reverse()
            .find(
              (m) => m.role === 'assistant' && m.toolCalls?.some((tc) => tc.id === event.callId),
            );
          if (ownerAssistant && ownerAssistant.content.trim().length === 0) {
            const metaSummary = (event.metadata?.presentResult as { summary?: unknown } | undefined)
              ?.summary;
            let fallbackSummary =
              typeof metaSummary === 'string' && metaSummary.trim().length > 0
                ? metaSummary.trim()
                : undefined;
            if (!fallbackSummary) {
              const rawArgs = ownerAssistant.toolCalls?.find(
                (tc) => tc.id === event.callId,
              )?.arguments;
              if (typeof rawArgs === 'string') {
                try {
                  const parsed = JSON.parse(rawArgs) as { summary?: unknown };
                  if (typeof parsed?.summary === 'string' && parsed.summary.trim().length > 0) {
                    fallbackSummary = parsed.summary.trim();
                  }
                } catch {
                  // Malformed JSON arguments cannot supply a summary.
                }
              }
            }
            if (fallbackSummary) {
              ownerAssistant.content = fallbackSummary;
              persistSession(args.session);
              args.sendEvent?.({
                type: 'assistant',
                data: {
                  id: ownerAssistant.id,
                  content: ownerAssistant.content,
                  toolCalls: ownerAssistant.toolCalls,
                  ...(ownerAssistant.nativeEntryId !== undefined
                    ? { nativeEntryId: ownerAssistant.nativeEntryId }
                    : {}),
                  ...(ownerAssistant.generatedBy !== undefined
                    ? { generatedBy: ownerAssistant.generatedBy }
                    : {}),
                  ...(ownerAssistant.kind ? { kind: ownerAssistant.kind } : {}),
                  ...(ownerAssistant.reasoning !== undefined
                    ? { reasoning: ownerAssistant.reasoning }
                    : {}),
                  ...(ownerAssistant.batchId !== undefined
                    ? { batchId: ownerAssistant.batchId }
                    : {}),
                  ...(ownerAssistant.batchKind !== undefined
                    ? { batchKind: ownerAssistant.batchKind }
                    : {}),
                  ...(ownerAssistant.usage !== undefined ? { usage: ownerAssistant.usage } : {}),
                  ...(ownerAssistant.timing !== undefined ? { timing: ownerAssistant.timing } : {}),
                },
              });
            }
          }
        }
        projected.push(msg);
        args.onLaneMessage(msg);
        bridge.threePointTrace.recordReceiptPersisted(`${args.sessionId}:${event.callId}`, {
          outcome: event.isError ? 'error' : 'ok',
        });
        return;
      }
      if (event.kind === 'model_fallback') {
        const { from, to, reason, attempt } = event;
        args.sendEvent?.({ type: 'model-fallback', data: { from, to, reason, attempt } });
      } else if (event.kind === 'compaction') {
        if (event.compactedCount > 0 && clearColdStartSkillDedupOnCompaction(args.session))
          persistSession(args.session);
        args.sendEvent?.({ type: 'compaction', data: { compactedCount: event.compactedCount } });
      } else if (event.kind === 'context_usage') {
        const { kind: _kind, ...data } = event;
        args.sendEvent?.({ type: 'context-usage', data });
      } else if (event.kind === 'run_phase')
        args.sendEvent?.({ type: 'run_phase', data: event.phase });
      // Billing usage remains native accounting; it is not prepared-context telemetry.
    };
    const thinkingLevel = mapNativeThinkingLevel(args.thinking);
    const thinkingOverride: PiNativeThinkingOverride | undefined = args.thinking
      ? {
          level: args.thinking.level,
          ...(args.thinking.custom !== undefined ? { custom: args.thinking.custom } : {}),
        }
      : undefined;
    const pinnedContent = renderPinnedContext(args.session.pinnedContext ?? []);
    const childRoundIntent = args.childRoundTarget
      ? `\n<current-author-child-round-action>\n${JSON.stringify(args.childRoundTarget)}\nThe genuine author requests one readonly new child round for exactly this completed native cutoff with the current message. Use workbench_plan_discussion with one member.continueFrom equal to this target and basis {kind:"current-author-child-round-action"}; freeze the plan, preserve bounds, then dispatch its exact member. No sibling substitution or other council members.\n</current-author-child-round-action>`
      : '';
    const baseSystemPrompt = pinnedContent
      ? `${args.systemPrompt}\n\n<pinned_context>\n${pinnedContent}\n</pinned_context>`
      : args.systemPrompt;
    const systemPrompt = childRoundIntent
      ? `${baseSystemPrompt ?? ''}${childRoundIntent}`
      : baseSystemPrompt;
    if (args.lane === 'child') {
      // child 车道：独立 native conversation（同项目 Harness/Storage；requestId 绑定本派发，D-PORT-02）。
      const partialContent = () =>
        streamedAssistant?.content ||
        unpresentedAssistant?.content ||
        [...projected]
          .reverse()
          .find((message) => message.role === 'assistant' && message.content.trim())?.content ||
        '';
      let childResult: Awaited<ReturnType<NativeDialoguePorts['runNativeChild']>>;
      try {
        throwIfAborted(args.abort);
        const childInput: Parameters<NativeDialoguePorts['runNativeChild']>[0] = {
          ...(externalMode === undefined ? {} : { externalMode }),
          childSessionId: args.childConversationId ?? args.sessionId,
          parentSessionId: args.origin?.sessionId ?? args.parentSessionId ?? args.sessionId,
          ...(args.arcAudit ? { arcAudit: args.arcAudit } : {}),
          ...(args.atlasSyncReview ? { atlasSyncReview: args.atlasSyncReview } : {}),
          ...(args.operation ? { operation: args.operation } : {}),
          ...(args.origin ? { origin: args.origin } : {}),
          ...(args.discussionClaim ? { discussionClaim: args.discussionClaim } : {}),
          ...(args.contextContinuation ? { contextContinuation: args.contextContinuation } : {}),
          projectPath: args.session.projectPath,
          role: args.role ?? 'subagent',
          systemPrompt,
          taskPrompt: args.userContent,
          requestId: args.requestId,
          tools: resolveVisibleTools().map(projectToolSpecForNative),
          toolCandidates,
          resolveTools,
          prepareSolverTools,
          ...(args.modelRef !== undefined ? { modelRef: args.modelRef } : {}),
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          ...(thinkingOverride !== undefined ? { thinkingOverride } : {}),
          permissionMode: args.session.permissionMode ?? 'discussion',
          ...(args.sourceRevisions !== undefined ? { sourceRevisions: args.sourceRevisions } : {}),
          ...(args.fallbacks !== undefined && args.fallbacks.length > 0
            ? { fallbacks: args.fallbacks }
            : {}),
          ...(args.stopMarkers !== undefined && args.stopMarkers.length > 0
            ? { stopMarkers: args.stopMarkers }
            : {}),
          ...(args.maxRounds !== undefined ? { maxRounds: args.maxRounds } : {}),
          toolErrorPolicy: 'three-consecutive-all-error-rounds',
          abort: args.abort,
          onEvent,
        };
        const completeInputReport = currentNativeChapterOperation()?.reportChildInput(childInput);
        sourceOperation = {
          projectPath: childInput.projectPath,
          sessionId: childInput.childSessionId,
          originalRequestId: childInput.requestId,
        };
        const pending = ports.runNativeChild(childInput, executeTool);
        childResult = await new Promise<Awaited<typeof pending>>((resolve, reject) => {
          let settled = false;
          const finish = (complete: () => void) => {
            if (settled) return;
            settled = true;
            args.abort.removeEventListener('abort', cancelled);
            complete();
          };
          const cancelled = () =>
            finish(() => {
              // Exact existing child mapping/authority cancellation, not a new
              // grant or a claim that remote usage/held effects have settled.
              void Promise.resolve()
                .then(() =>
                  ports.cancelNativeRun({
                    projectPath: args.session.projectPath,
                    sessionId: args.childConversationId ?? args.sessionId,
                    reason: 'explicit child cancelled',
                  }),
                )
                .catch(() =>
                  logger.warn(
                    { sessionId: args.sessionId },
                    'native child cancellation request failed',
                  ),
                );
              reject(new DOMException('native child run aborted', 'AbortError'));
            });
          void pending.then(
            (value) => finish(() => resolve(value)),
            (error) => finish(() => reject(error)),
          );
          if (args.abort.aborted) cancelled();
          else args.abort.addEventListener('abort', cancelled, { once: true });
        });
        completeInputReport?.(childResult);
      } catch (error) {
        args.onChildTerminal?.({
          status: args.abort.aborted || isAbortError(error) ? 'aborted' : 'error',
          content: partialContent(),
          committedRounds: assistantRounds,
          error: error instanceof Error ? error.message : String(error),
        });
        if (args.abort.aborted || isAbortError(error)) publishAbortedPartial();
        throw error;
      }
      if (childResult.status === 'aborted' || args.abort.aborted) {
        args.onChildTerminal?.({
          status: 'aborted',
          content: partialContent(),
          committedRounds: assistantRounds,
        });
        publishAbortedPartial();
        throw new DOMException('native child run aborted', 'AbortError');
      }
      if (childResult.status === 'error') {
        if (
          childResult.error ===
          'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds'
        ) {
          args.onChildTerminal?.({
            status: 'stopped',
            reason: 'tool-error-limit',
            content: partialContent(),
            committedRounds: assistantRounds,
            error: childResult.error,
          });
          args.onToolErrorStop?.();
          return projected;
        }
        // Historical terminals remain readable without replaying their claim.
        if (
          childResult.error.includes('turn-round-budget-exceeded:maxRounds=') ||
          childResult.error.includes('cli-native-visible-round-limit-exceeded')
        ) {
          args.onChildTerminal?.({
            status: 'stopped',
            reason: 'max-rounds',
            content: partialContent(),
            committedRounds: assistantRounds,
            error: childResult.error,
          });
          return projected;
        }
        args.onChildTerminal?.({
          status: 'error',
          content: partialContent(),
          committedRounds: assistantRounds,
          error: childResult.error,
        });
        throw new Error(childResult.error);
      }
      if (childResult.enhancedGoal) projectEnhancedAnswer();
      const providerStopReason = childResult.stopReason;
      const outputLimited =
        providerStopReason !== undefined &&
        ['length', 'max_tokens', 'incomplete'].includes(providerStopReason);
      const providerStopped =
        providerStopReason !== undefined &&
        !['stop', 'end_turn', 'toolUse'].includes(providerStopReason);
      args.onChildTerminal?.({
        status: outputLimited || providerStopped ? 'stopped' : 'completed',
        ...(outputLimited
          ? { reason: 'output-limit' as const }
          : providerStopped
            ? { reason: 'provider-stop' as const }
            : {}),
        content: childResult.content,
        committedRounds: childResult.committedRounds ?? assistantRounds,
        ...(childResult.arcAuditLocator ? { nativeArcLocator: childResult.arcAuditLocator } : {}),
        ...(childResult.atlasSyncReviewLocator
          ? { nativeAtlasSyncReviewLocator: childResult.atlasSyncReviewLocator }
          : {}),
        ...(providerStopReason === undefined ? {} : { providerStopReason }),
      });
      return projected;
    }
    sourceOperation = {
      projectPath: args.session.projectPath,
      sessionId: args.sessionId,
      originalRequestId: args.requestId,
    };
    const shouldFinalizeNonMethodologySkill =
      !args.completionRepair && !(args.autoContinueDepth && args.autoContinueDepth > 0);
    try {
      const result = await ports.runNativeTurn(
        {
          ...(externalMode === undefined ? {} : { externalMode }),
          sessionId: args.sessionId,
          projectPath: args.session.projectPath,
          userContent: args.userImages?.length
            ? [
                { type: 'text', text: args.userContent },
                ...args.userImages.map((image) =>
                  piNativeImageReferenceSchema.parse({
                    type: 'image-reference',
                    path: image.path,
                    sha256: image.b64hash,
                  }),
                ),
              ]
            : args.userContent,
          requestId: args.requestId,
          ...(args.followUpOfRequestId !== undefined
            ? { followUpOfRequestId: args.followUpOfRequestId }
            : {}),
          ...(args.recoveredAuthorQuestion === undefined
            ? {}
            : { recoveredAuthorQuestion: args.recoveredAuthorQuestion }),
          systemPrompt,
          tools: resolveVisibleTools().map(projectToolSpecForNative),
          toolCandidates,
          resolveTools,
          prepareSolverTools,
          ...(args.modelRef !== undefined ? { modelRef: args.modelRef } : {}),
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          ...(thinkingOverride !== undefined ? { thinkingOverride } : {}),
          // 会话缺省档位兜底（session 现值优先——与既有装配点 'suggest' 缺省一致）。
          permissionMode: args.session.permissionMode ?? 'discussion',
          ...(args.sourceRevisions !== undefined ? { sourceRevisions: args.sourceRevisions } : {}),
          ...(args.fallbacks !== undefined && args.fallbacks.length > 0
            ? { fallbacks: args.fallbacks }
            : {}),
          ...(args.stopMarkers !== undefined && args.stopMarkers.length > 0
            ? { stopMarkers: args.stopMarkers }
            : {}),
          ...(args.maxRounds !== undefined ? { maxRounds: args.maxRounds } : {}),
          toolErrorPolicy: 'three-consecutive-all-error-rounds',
          // §5e.4：ordinary originating parent 的 plan 引用（dialogue 轮）透传。
          ...(args.runPlan !== undefined ? { runPlan: args.runPlan } : {}),
          ...(args.operationCapture ? { operationCapture: args.operationCapture } : {}),
          ...(args.childRoundTarget
            ? {
                childRoundTarget: args.childRoundTarget,
                childRoundActionId: args.childRoundActionId,
              }
            : {}),
          abort: args.abort,
          onEvent,
        },
        executeTool,
      );
      if (result.status === 'aborted') {
        publishAbortedPartial();
        throw new DOMException('native dialogue turn aborted', 'AbortError');
      }
      if (result.status === 'error') {
        if (
          result.error === 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds'
        ) {
          if (args.requirePresentResult && !bridge.presentedResult)
            throw new Error('native-dialogue:present-result-required');
          if (!args.onToolErrorStop) {
            const stopMsg: SessionMessage = {
              id: randomUUID(),
              role: 'assistant',
              content:
                '⚠️ 本轮连续 3 次工具调用未通过宿主校验，已自动中止以防死循环。你可以直接发送下一条消息继续，或换一种方式描述你的意图。',
              createdAt: Date.now(),
            };
            projected.push(stopMsg);
            args.onLaneMessage(stopMsg);
          }
          args.onToolErrorStop?.();
          return projected;
        }
        throw new Error(result.error);
      }
      if (result.enhancedGoal) {
        throwIfAborted(args.abort);
        projectEnhancedAnswer();
        return projected;
      }
      if (args.requirePresentResult && !bridge.presentedResult) {
        if (args.abort.aborted) publishAbortedPartial();
        throwIfAborted(args.abort);
        if (args.completionRepair) {
          throw new Error('native-dialogue:present-result-required');
        }
        // A single domain repair stays attached to the exact original native run.
        const repair = await runNativeDialogueTurn({
          ...args,
          userContent:
            '你停下来向用户呈现结果前，必须先调用 present_result 工具声明这次停是否在等用户确认意图（awaiting_intent_confirmation 参数）。若你刚才原本准备调用其他工具（如 ask_author 或 workbench_plan_discussion）但漏发了工具调用，请立即发出该工具调用；若已完成呈现，请重新呈现并用 present_result 收尾。',
          userImages: undefined,
          requestId: `${args.requestId}:present-result`,
          followUpOfRequestId: args.followUpOfRequestId ?? args.requestId,
          runPlan: undefined,
          turnStartIndex: args.session.messages.length,
          completionRepair: true,
        });
        return [...projected, ...repair];
      }
      if (
        !args.requirePresentResult &&
        !bridge.presentedResult &&
        externalMode === undefined &&
        !args.abort.aborted
      ) {
        const lastMsg = projected.at(-1);
        const depth = args.autoContinueDepth ?? 0;
        const hadToolExecutionInThisTurn = projected.some((m) => m.role === 'tool');
        if (
          lastMsg?.role === 'assistant' &&
          (!lastMsg.toolCalls || lastMsg.toolCalls.length === 0) &&
          (depth === 0 || (depth < 4 && hadToolExecutionInThisTurn))
        ) {
          const visibleIds = new Set(resolveVisibleTools().map((t) => t.id));
          const hasInteractiveOrFinishTools =
            visibleIds.has('present_result') ||
            visibleIds.has('ask_author') ||
            visibleIds.has('workbench_plan_discussion');
          const hadAnsweredAskAuthorInThisTurn = projected.some(
            (m) =>
              m.role === 'tool' &&
              (m.toolResults ?? []).some(
                (tr) =>
                  tr.toolName === 'ask_author' &&
                  (tr.metadata as { authorAnswer?: { kind?: unknown } } | undefined)?.authorAnswer
                    ?.kind !== 'aborted',
              ),
          );
          const reasoningText = lastMsg.reasoning ?? '';
          const contentText = lastMsg.content.trim();
          const allowTrailingColonAutoContinue =
            args.session.behaviorMode === 'plan' || args.session.behaviorMode === 'discuss';
          const danglingToolIntent =
            /(?:ask_author|workbench_plan_discussion|dispatch_council_member|workbench_save_draft|给[二三四五2345]个候选|候选[：:\s0123ABC]|问这个|下一刀)/i.test(
              reasoningText,
            ) ||
            /(?:下一刀[：:]?|接下来[：:]?|第一个问题[：:]?|第二个问题[：:]?|第三个问题[：:]?|先问[：:]?|现在把计划钉死[：:]?|不过有一件事卡在前面[：:]?|这部书分几卷[\s\S]{0,90})$/u.test(
              contentText,
            ) ||
            (allowTrailingColonAutoContinue && /[：:]$/u.test(contentText));
          const shouldAutoContinue =
            !bridge.hasPathologyStop() &&
            hasInteractiveOrFinishTools &&
            (hadAnsweredAskAuthorInThisTurn ||
              danglingToolIntent ||
              (args.session.creationMode === true && hadToolExecutionInThisTurn) ||
              (bridge.activeSkillKind === 'methodology' && hadToolExecutionInThisTurn));
          if (shouldAutoContinue) {
            const nextDepth = depth + 1;
            const repair = await runNativeDialogueTurn({
              ...args,
              userContent:
                '你在上一条消息中尚未完成本回合动作（既未发出原本准备调用的工具如 ask_author / workbench_plan_discussion / dispatch_council_member，也未调用 present_result 声明回合结束）。若你刚才写完铺垫准备向作者提问或调用工具，请立即直接发出对应的工具调用（无需重复上一条消息已输出的铺垫段落）；若本回合确实已全部呈现完毕，请调用 present_result 收尾。',
              userImages: undefined,
              requestId: `${args.requestId}:auto-continue:${nextDepth}`,
              followUpOfRequestId: args.followUpOfRequestId ?? args.requestId,
              runPlan: undefined,
              turnStartIndex: args.session.messages.length,
              autoContinueDepth: nextDepth,
            });
            return [...projected, ...repair];
          }
        }
      }
      return projected;
    } finally {
      if (shouldFinalizeNonMethodologySkill) {
        bridge.clearNonMethodologyActiveSkill();
      }
    }
  };
  const makeChainNativeLoopFactory = (
    chainSession: SessionState,
    operation: NativeChapterOperation,
  ): CreateNativeAgentLoopSession => {
    return async (args) => {
      const ports = await requireNativeDialogue(chainSession.projectPath, []);
      const laneRole = args.lane === 'writer' ? 'draft-writer-agent' : 'retrieval-agent';
      const observeNodeId = 'draft-writer-agent';
      const childOperation = await operation.child(
        args.lane === 'writer' ? 'writer-draft' : 'writer-selfcheck',
      );
      const { enhancedAttempt: _taggedSelection, ...untaggedChildOperation } = childOperation;
      const conversationId = `chain:${childOperation.ref.sessionId}:${childOperation.invocationKey}`;
      const abortSignal = args.signal ?? new AbortController().signal;
      let seeded = args.continuation !== undefined;
      let turnSeq = args.continuation?.turnSequence ?? 0;
      let predecessor = args.continuation?.predecessor;
      const {
        localRoot: _localRoot,
        toolOccurrence: _toolOccurrence,
        sourceRevisions: _sourceRevisions,
        onOperationBound: _onOperationBound,
        enhancedAttempt: _enhancedAttempt,
        ...memberOperation
      } = childOperation;
      const session: NativeAgentLoopSession = {
        loop: (loopArgs) => async (input) => {
          const isFirst = !seeded;
          seeded = true;
          turnSeq += 1;
          const turnConversationId = `${conversationId}:turn:${turnSeq}`;
          const turnRequestId = `child:${turnConversationId}`;
          // 首轮传任务卡/设定前缀；后续相位由 host fork 明确前驱 request 的 committed cutoff。
          // priorMessages 不成为历史或授权，已完成的 original assignment 不被后续相位覆写。
          const userContent = isFirst
            ? `${loopArgs.stablePrefix.map((m) => m.content).join('\n\n')}\n\n${input.userPrompt}`
            : input.userPrompt;
          const selectionRole = loopArgs.role ?? childOperation.role;
          const selectionPhase =
            loopArgs.phase ?? (args.lane === 'verify' ? 'verification' : undefined);
          let consecutiveToolErrors = false;
          let terminal: ExplicitChildTerminal | undefined;
          let writerBridge: NativeChapterWriterToolBridge | undefined;
          const turnOperation = {
            ...(isFirst
              ? untaggedChildOperation
              : { ...memberOperation, ref: operation.operation ?? childOperation.ref }),
            role: selectionRole,
            invocationKey: `${childOperation.invocationKey}:turn:${turnSeq}`,
            ...(currentNativeChapterEnhancedAttempt(selectionRole)
              ? { enhancedAttempt: currentNativeChapterEnhancedAttempt(selectionRole) }
              : {}),
          };
          let effectiveTools: ToolDefinition[] = [...loopArgs.tools];
          let capturedCandidates: readonly PiNativeToolSpec[] | undefined;
          if (ports.readNativeOperationRoleToolCandidates) {
            const frozen = await ports.readNativeOperationRoleToolCandidates({
              operation: turnOperation.ref,
              role: selectionRole,
              ...(turnOperation.toolOccurrence === undefined
                ? {}
                : { toolOccurrence: turnOperation.toolOccurrence }),
            });
            const byId = new Map(frozen.map((spec) => [spec.id, spec]));
            effectiveTools = [];
            for (const tool of loopArgs.tools) {
              const spec = byId.get(tool.id);
              if (!spec) continue;
              const aligned = { ...tool, description: spec.description };
              if (JSON.stringify(projectToolSpecForNative(aligned)) === JSON.stringify(spec)) {
                effectiveTools.push(aligned);
              }
            }
            capturedCandidates = frozen;
          }
          const messages = await runNativeDialogueTurn({
            sessionId: chainSession.id,
            session: chainSession,
            userContent,
            requestId: turnRequestId,
            operation: turnOperation,
            ...(operation.readContext ? { readContext: operation.readContext } : {}),
            ...(selectionRole === 'writer-draft'
              ? {
                  onToolBridge: (bridge: NativeChapterWriterToolBridge) => {
                    writerBridge = bridge;
                  },
                }
              : {}),
            ...(predecessor ? { contextContinuation: predecessor } : {}),
            turnStartIndex: 0,
            onModelSelected: (modelRef) =>
              operation.recordModelSelection(selectionRole, modelRef, selectionPhase),
            systemPrompt: loopArgs.systemPrompt,
            tools: effectiveTools,
            ...(capturedCandidates === undefined ? {} : { toolCandidates: capturedCandidates }),
            modelRef: loopArgs.modelRef,
            thinking: loopArgs.thinking,
            fallbacks: loopArgs.fallbacks,
            abort: abortSignal,
            sendEvent: (event) => {
              if (event.type === 'delta') {
                // text/reasoning 双通道透传（tool 通道滤除——legacy agent-loop onDelta 包装同款）；
                // 相位 text 政策在 caller（writer makePhaseOnDelta）不变。
                const { messageId, channel, delta } = event.data;
                if (channel === 'text' || channel === 'reasoning') {
                  loopArgs.onDelta?.({ messageId, channel, delta });
                }
                return;
              }
              if (event.type === 'model-fallback') {
                const fact = operation.recordModelFallback(
                  selectionRole,
                  event.data,
                  selectionPhase,
                );
                loopArgs.onFallback?.(fact);
                operation.recordModelSelection(selectionRole, event.data.to, selectionPhase);
                return;
              }
            },
            // 链段节点消息不落业务会话史（legacy native conversation 无 session 语义同义；native
            // entries 是运行原文，返回值 projected 供相位编排消费）。
            onLaneMessage: () => {},
            onChildTerminal: (result) => {
              terminal = result;
            },
            lane: 'child',
            parentSessionId: chainSession.parentId,
            role: laneRole,
            enableQuestionChannel: false,
            childConversationId: turnConversationId,
            stopMarkers: [loopArgs.stopMarker],
            // The original phase estimate remains observable across retries.
            maxRounds: loopArgs.budget,
            onToolErrorStop: () => {
              consecutiveToolErrors = true;
              if (args.lane === 'writer')
                operation.markReadonlyToolFailure({
                  projectPath: chainSession.projectPath,
                  sessionId: turnConversationId,
                  originalRequestId: turnRequestId,
                });
            },
            ...(loopArgs.onToolCall !== undefined
              ? {
                  observeToolExecution: (d) =>
                    loopArgs.onToolCall!({
                      ...d,
                      nodeId: observeNodeId,
                      ...(currentChainNodeScope()?.chainRunId
                        ? { runId: currentChainNodeScope()!.chainRunId }
                        : {}),
                      ...(selectionPhase ? { phase: selectionPhase } : {}),
                    }),
                }
              : {}),
          }).catch((error) => {
            operation.recordNativeFailure(error);
            throw error;
          });
          if (selectionRole === 'writer-draft') {
            const scope: NativeChapterWriterToolScope = {
              sessionId: chainSession.id,
              ...(chainSession.parentId ? { parentSessionId: chainSession.parentId } : {}),
              childConversationId: turnConversationId,
              requestId: turnRequestId,
              operation: {
                ref: turnOperation.ref,
                source: turnOperation.source,
                role: turnOperation.role,
                invocationKey: turnOperation.invocationKey,
                attempt: turnOperation.attempt,
              },
            };
            operation.recordWriterOperation(
              {
                projectPath: chainSession.projectPath,
                sessionId: turnConversationId,
                originalRequestId: turnRequestId,
              },
              { kind: 'child', scope, bridge: writerBridge! },
            );
          }
          predecessor = { sessionId: turnConversationId, requestId: turnRequestId };
          const assistants = messages.filter((m) => m.role === 'assistant');
          const rounds = terminal?.committedRounds ?? assistants.length;
          const lastAssistant = assistants[assistants.length - 1];
          const content = terminal?.content ?? lastAssistant?.content ?? '';
          return {
            status: consecutiveToolErrors
              ? 'consecutive_errors'
              : loopArgs.stopMarker.length > 0 && content.includes(loopArgs.stopMarker)
                ? 'stopped'
                : 'turn_end',
            content,
            messages: [
              { id: randomUUID(), role: 'user', content: input.userPrompt, createdAt: Date.now() },
              ...messages,
            ],
            rounds,
            ...(terminal ? { terminal } : {}),
            continuation: { turnSequence: turnSeq, predecessor },
          };
        },
      };
      return session;
    };
  };
  const makeInChainReadonlyLoopRunner = (
    chainSession: SessionState,
    operation: NativeChapterOperation,
  ): InChainReadonlyLoopRunner => {
    return async (req) => {
      const ports = await requireNativeDialogue(chainSession.projectPath, []);
      const childOp = await operation.child(req.childRole);
      const { enhancedAttempt: _tagged, ...untaggedChildOp } = childOp;
      let effectiveTools: ToolDefinition[] = [...req.tools];
      let capturedCandidates: readonly PiNativeToolSpec[] | undefined;
      if (ports.readNativeOperationRoleToolCandidates) {
        const frozen = await ports.readNativeOperationRoleToolCandidates({
          operation: childOp.ref,
          role: req.childRole,
          ...(childOp.toolOccurrence === undefined
            ? {}
            : { toolOccurrence: childOp.toolOccurrence }),
        });
        const byId = new Map(frozen.map((spec) => [spec.id, spec]));
        effectiveTools = [];
        for (const tool of req.tools) {
          const spec = byId.get(tool.id);
          if (!spec) continue;
          const aligned = { ...tool, description: spec.description };
          if (JSON.stringify(projectToolSpecForNative(aligned)) === JSON.stringify(spec)) {
            effectiveTools.push(aligned);
          }
        }
        capturedCandidates = frozen;
      }
      const turnConversationId = `chain:${childOp.ref.sessionId}:${childOp.invocationKey}:turn:1`;
      const turnRequestId = `child:${turnConversationId}`;
      const userContent = req.messages
        .map((m) => m.content)
        .filter(Boolean)
        .join('\n\n');
      const turnOperation = {
        ...untaggedChildOp,
        role: req.childRole,
        invocationKey: `${childOp.invocationKey}:turn:1`,
        ...(currentNativeChapterEnhancedAttempt(req.childRole)
          ? { enhancedAttempt: currentNativeChapterEnhancedAttempt(req.childRole) }
          : {}),
      };
      let terminal: ExplicitChildTerminal | undefined;
      const messages = await runNativeDialogueTurn({
        sessionId: chainSession.id,
        session: chainSession,
        userContent,
        requestId: turnRequestId,
        operation: turnOperation,
        ...(operation.readContext ? { readContext: operation.readContext } : {}),
        turnStartIndex: 0,
        onModelSelected: (modelRef) => operation.recordModelSelection(req.childRole, modelRef),
        systemPrompt: req.systemPrompt,
        tools: effectiveTools,
        ...(capturedCandidates !== undefined ? { toolCandidates: capturedCandidates } : {}),
        modelRef: req.modelRef,
        thinking: req.thinking,
        fallbacks: req.fallbacks,
        abort: req.abortSignal,
        sendEvent: (event) => {
          if (event.type === 'delta') {
            const { messageId, channel, delta } = event.data;
            if (channel === 'text' || channel === 'reasoning') {
              req.onDelta?.({ messageId, channel, delta });
            }
            return;
          }
          if (event.type === 'model-fallback') {
            operation.recordModelFallback(req.childRole, event.data);
            operation.recordModelSelection(req.childRole, event.data.to);
          }
        },
        onLaneMessage: () => {},
        onChildTerminal: (res) => {
          terminal = res;
        },
        lane: 'child',
        parentSessionId: chainSession.parentId,
        role: req.childRole,
        enableQuestionChannel: false,
        childConversationId: turnConversationId,
        maxRounds: req.maxRounds ?? 6,
      }).catch((error) => {
        operation.recordNativeFailure(error);
        throw error;
      });
      const assistants = messages.filter((m) => m.role === 'assistant');
      const lastAssistant = assistants[assistants.length - 1];
      return { content: terminal?.content ?? lastAssistant?.content ?? '' };
    };
  };

  return {
    solverScopeFor,
    solverOriginFor,
    requireNativeDialogue,
    prepareNativeSolverTools,
    createResearchReportRunner,
    createNativeDialogueToolBridge,
    runNativeDialogueTurn,
    makeChainNativeLoopFactory,
    makeInChainReadonlyLoopRunner,
  };
}

export type NativeDialogueBridge = ReturnType<typeof createNativeDialogueBridge>;
