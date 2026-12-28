import { randomUUID } from 'node:crypto';
import { addMessage, getSession, getSessionCapabilityMode } from '../../agent/session';
import {
  M2_CORE_READONLY_TOOL_IDS,
  M2_SPECIALIST_LOOP_ROLES,
  isStrictOneshotRole,
  isZeroToolIsolatedRole,
} from '../../agent/agentDefinitions';
import { loadAgentPrompt } from '../../prompt/agentPrompt';
import { renderTemplate } from '../../prompt/template';
import { registry } from '../../tool/registry';
import { logger } from '../../logger';
import type {
  ModelRef,
  PiNativeAtlasSyncReviewRequest,
  PiNativeChildInput,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import { researchToolPolicy } from '@closure/shared-contracts/server';
import { filterToolsForPolicy } from '../toolPolicy';
import {
  CHAIN_COUNCIL_MEMBER_ROLE,
  CHAIN_RESEARCHER_ROLE,
  currentChainConsultationContext,
} from '../../tool/chain-consultation-tools';
import {
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  resolveDispatchModelOverride,
  resolveTaskModelForAgent,
} from '../taskModelRouting';
import {
  MAX_SPAWN_DEPTH,
  SpawnDepthExceededError,
  type ChildStreamEvent,
  type ExplicitChildInvokeOptions,
  type ExplicitChildTerminal,
  type SessionMessage,
  type SessionState,
  type ToolContext,
} from '../../types';
import {
  emitChildStarted,
  makeChildOnDelta,
  makeChildOnMessage,
  mapNativeThinkingLevel,
} from './eventsAndGuards';
import { buildRuntimeSystemPrompt } from './systemPrompt';
import { buildSpecialistRoleToolGuide } from './roleToolGuides';
import { isShowcaseSandboxProjectPath } from './sessionAutoTitleHelper';
import {
  DEFAULT_READONLY_SUBAGENT_MAX_ROUNDS,
  buildReadonlyEvidenceFallback,
  createReadonlyConvergenceGuard,
  isAdjudicatorRole,
  isNonRecoverableControlError,
  isReadonlyConvergenceEligible,
  isReadonlyRoundLimitFailure,
  shouldIncludeSkillsForChild,
  syncChildSharedStoryContext,
} from './childReadonlyGuards';
import { runDirectNativeChildOneShot } from './childDirectOneShotRunner';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createRunChildAgentWithExplicitSystem(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<
    NativeDialogueBridge,
    'solverScopeFor' | 'solverOriginFor' | 'runNativeDialogueTurn'
  >,
) {
  const { externalSkillRoots, nativeDialogue } = ctx;
  const { solverScopeFor, solverOriginFor, runNativeDialogueTurn } = bridge;

  return async function runChildAgentWithExplicitSystem(
    childSession: SessionState,
    role: string,
    vars: Record<string, string>,
    options: {
      abort: AbortSignal;
      spawnDepth: number;
      emitChildEvent?: (event: ChildStreamEvent) => void;
      allowedTools?: string[];
      modelOverride?: string;
      sceneTag?: string;
      source: 'subagent' | 'skill';
      discussionClaim?: PiNativeChildInput['discussionClaim'];
      operation?: NonNullable<PiNativeChildInput['operation']>;
      toolCandidates?: readonly PiNativeToolSpec[];
      maxRounds?: number;
      onTerminal?: (terminal: ExplicitChildTerminal) => void;
      onModelSelected?: (modelRef: ModelRef) => void;
      researchTools?: ExplicitChildInvokeOptions['researchTools'];
      atlasSyncReview?: PiNativeAtlasSyncReviewRequest;
      recoveredPromptSuffix?: string;
    },
  ): Promise<{ content: string; resolvedModelRef?: ModelRef }> {
    if (options.spawnDepth > MAX_SPAWN_DEPTH) {
      throw new SpawnDepthExceededError(options.spawnDepth);
    }
    const solverScope = solverScopeFor(childSession.id);
    const origin = solverScope ? solverOriginFor(childSession.parentId ?? '') : undefined;
    if (origin && options.operation)
      throw new Error('native-enhanced-solver-descendant-operation-conflict');
    const { system: yamlSystem, userTemplate } = await loadAgentPrompt(role);
    const userPrompt = renderTemplate(userTemplate, vars);
    if (!solverScope) {
      await syncChildSharedStoryContext(childSession, role);
    }
    const activeConsult = currentChainConsultationContext();
    const isChainConsultationChild =
      options.operation?.role === CHAIN_RESEARCHER_ROLE ||
      options.operation?.role === CHAIN_COUNCIL_MEMBER_ROLE ||
      activeConsult?.activeConsultationRole === CHAIN_RESEARCHER_ROLE ||
      activeConsult?.activeConsultationRole === CHAIN_COUNCIL_MEMBER_ROLE;
    const isZeroOrOneshot = isZeroToolIsolatedRole(role) || isStrictOneshotRole(role);
    const isSpecialistLoopRole =
      !options.discussionClaim &&
      !isChainConsultationChild &&
      (M2_SPECIALIST_LOOP_ROLES as readonly string[]).includes(role);
    const frozenCandidateSet = options.toolCandidates
      ? new Set(options.toolCandidates.map((c) => c.id))
      : undefined;
    const effectiveAllowedToolIds = isZeroOrOneshot
      ? []
      : isSpecialistLoopRole
        ? Array.from(
            new Set([
              ...(options.allowedTools ?? []),
              ...M2_CORE_READONLY_TOOL_IDS.filter(
                (id) => !frozenCandidateSet || frozenCandidateSet.has(id),
              ),
            ]),
          )
        : options.allowedTools;
    const candidateTools =
      effectiveAllowedToolIds !== undefined
        ? (solverScope?.tools ?? registry.all()).filter((t) =>
            effectiveAllowedToolIds.includes(t.id),
          )
        : [...(solverScope?.tools ?? registry.all())];
    const isSandbox = isShowcaseSandboxProjectPath(childSession.projectPath);
    const isLockedRo =
      childSession.permissionMode === 'readonly' ||
      childSession.capabilityMode === 'readonly' ||
      getSessionCapabilityMode(childSession.id) === 'readonly';
    const fixedMode =
      options.atlasSyncReview || isChainConsultationChild || isLockedRo
        ? 'readonly'
        : options.discussionClaim || options.operation?.source === 'chapter-chain'
          ? 'discussion'
          : undefined;
    let effectiveChildMode = fixedMode ?? childSession.permissionMode ?? 'discussion';
    const policySid =
      origin?.sessionId ?? options.operation?.ref.sessionId ?? childSession.parentId;
    if (!fixedMode && !isSandbox && policySid && nativeDialogue?.readNativeWorkbenchPolicy) {
      try {
        const p = await nativeDialogue.readNativeWorkbenchPolicy({
          projectPath: childSession.projectPath,
          sessionId: policySid,
        });
        if (p === 'execution' || p === 'discussion') {
          effectiveChildMode = childSession.permissionMode = p;
          const cached = getSession(childSession.id);
          if (cached) cached.permissionMode = p;
        }
      } catch {
        // Keep in-memory fallback; nativeToolExecutionBridge remains fail-closed.
      }
    }
    if (!fixedMode && isSandbox && effectiveChildMode === 'execution')
      effectiveChildMode = 'discussion';
    const policyVisibleTools = filterToolsForPolicy({
      tools: candidateTools,
      sessionMode: effectiveChildMode,
      creationMode: childSession.creationMode,
      sessionRole: 'child',
      workflowId: isChainConsultationChild
        ? (options.operation?.role ?? activeConsult?.activeConsultationRole ?? 'chain-consultation')
        : (options.operation?.role ?? role),
    });
    const includeSkills = shouldIncludeSkillsForChild({
      isZeroOrOneshot,
      effectiveAllowedToolIds,
      policyVisibleToolIds: policyVisibleTools.map((t) => t.id),
      hasRegisteredCandidates: candidateTools.length > 0,
    });
    const baseSystemPrompt = solverScope
      ? ''
      : await buildRuntimeSystemPrompt(childSession, externalSkillRoots, undefined, {
          includeSkills,
          excludeColdStartSkills: true,
          excludeMethodologySkills: true,
          neutralSpecialistBase: true,
        });
    const withheldToolIds = candidateTools
      .filter((t) => !policyVisibleTools.some((v) => v.id === t.id))
      .map((t) => t.id);
    const guideRole = isChainConsultationChild
      ? (options.operation?.role ?? activeConsult?.activeConsultationRole ?? role)
      : role;
    const specialistToolGuide = buildSpecialistRoleToolGuide({
      role: guideRole,
      availableToolIds: policyVisibleTools.map((t) => t.id),
    });
    const specialistGuideBlock = specialistToolGuide ? `\n\n---\n${specialistToolGuide}` : '';
    const isZeroVisibleYamlChild =
      Boolean(yamlSystem) && options.allowedTools !== undefined && policyVisibleTools.length === 0;
    const isScopedVisibleYamlChild =
      Boolean(yamlSystem) && options.allowedTools !== undefined && policyVisibleTools.length > 0;
    const systemPrompt = yamlSystem
      ? isZeroVisibleYamlChild
        ? `${yamlSystem}\n\n---\n当前子代理未挂载任何工具${withheldToolIds.length ? `（当前处于「${effectiveChildMode}」模式，写工具 [${withheldToolIds.join(', ')}] 暂不挂载）` : '（纯产出模式）'}。请忽略上方指令中「调用某工具输出」的动作要求，严禁尝试调用任何工具，严禁输出 \`<｜DSML｜\`、\`<|DSML|>\` 或 \`<function_calls>\` 等伪工具标记；请直接在回复正文中完整输出结构化草案内容！`
        : `${yamlSystem}\n\n---\n${baseSystemPrompt}${specialistGuideBlock}${isScopedVisibleYamlChild ? `\n\n注意：当前子代理仅挂载以下工具：[${policyVisibleTools.map((t) => t.id).join(', ')}]${withheldToolIds.length ? `；写工具 [${withheldToolIds.join(', ')}] 因当前处于「${effectiveChildMode}」模式暂未挂载，请勿调用它们，改为直接在最终回复正文中完整输出结构化草案` : ''}。严禁尝试调用未挂载的工具，严禁在正文中输出 \`<｜DSML｜\`、\`<|DSML|>\` 或 XML 伪工具调用标记。` : ''}`
      : specialistToolGuide
        ? baseSystemPrompt
          ? `${baseSystemPrompt}\n\n---\n${specialistToolGuide}`
          : specialistToolGuide
        : baseSystemPrompt;
    const roleHeader = `You are the **${role}** agent.`;
    const canInjectRecoveredReceipts =
      !solverScope &&
      Boolean(options.recoveredPromptSuffix?.trim()) &&
      !options.atlasSyncReview &&
      !options.discussionClaim &&
      !options.operation;
    const enrichedPrompt = canInjectRecoveredReceipts
      ? `${roleHeader}\n\n${userPrompt}\n\n${options.recoveredPromptSuffix!.trim()}`
      : `${roleHeader}\n\n${userPrompt}`;
    const overrideRef = solverScope
      ? solverScope.modelRef
      : options.modelOverride !== undefined
        ? resolveDispatchModelOverride(options.modelOverride)
        : undefined;
    if (overrideRef) options.onModelSelected?.(overrideRef);
    if (options.modelOverride !== undefined && overrideRef === undefined) {
      logger.warn(
        { role, modelOverride: options.modelOverride },
        'yaml dispatch modelOverride unresolvable (pool missing/empty or malformed ref) → falling back to slot routing',
      );
    }
    const cleanPerspective =
      role === 'council-member-agent' && typeof vars.perspective === 'string'
        ? vars.perspective
            .replace(/[\]:·\r\n]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 42)
        : '';
    const eventRole = cleanPerspective
      ? `${role}·${overrideRef?.modelId ?? 'default'}·${cleanPerspective}`
      : overrideRef !== undefined
        ? `${role}·${overrideRef.modelId}`
        : role;
    const emitChild = (event: ChildStreamEvent['event']): void => {
      options.emitChildEvent?.({
        source: options.source,
        role: eventRole,
        sessionId: childSession.id,
        depth: options.spawnDepth,
        event,
      });
    };
    if (overrideRef !== undefined && options.emitChildEvent) {
      emitChild({
        type: 'model-selected',
        data: {
          keyId: overrideRef.keyId,
          modelId: overrideRef.modelId,
          ...(options.sceneTag !== undefined ? { sceneTag: options.sceneTag } : {}),
        },
      });
    }
    const baseArgs = [
      options.source,
      eventRole,
      childSession.id,
      options.spawnDepth,
      options.emitChildEvent,
    ] as const;
    const childOnMessage = makeChildOnMessage(...baseArgs, true);
    const childEmitDelta = makeChildOnDelta(...baseArgs);
    emitChildStarted(...baseArgs);
    let terminal: ExplicitChildTerminal | undefined;
    let nativeMessages: SessionMessage[] = [];
    let caughtError: unknown;
    let childDoneStatus: 'completed' | 'aborted' | 'error' = 'error';
    let childDoneError: string | undefined;
    try {
      if (options.discussionClaim) {
        childSession.permissionMode = 'discussion';
        if (!overrideRef) throw new Error('workbench-discussion-model-unavailable');
      }
      const dispatchAssignment = solverScope ? undefined : resolveTaskModelForAgent(role);
      const dispatchFallbacks =
        overrideRef === undefined ? assignmentFallbackChain(dispatchAssignment) : undefined;
      const adjudicatorForced = isAdjudicatorRole(role);
      const effectiveWireMaxRounds = adjudicatorForced ? 1 : options.maxRounds;
      const readonlyConvergenceEligible =
        !adjudicatorForced &&
        isReadonlyConvergenceEligible({
          role,
          operationRole: options.operation?.role,
          isChainConsultationChild,
          hasDiscussionClaim: Boolean(options.discussionClaim),
          candidateTools,
          hasCustomResearchTools: Boolean(options.researchTools),
        });
      const convergenceBudget =
        effectiveWireMaxRounds ??
        (readonlyConvergenceEligible ? DEFAULT_READONLY_SUBAGENT_MAX_ROUNDS : undefined);
      const convergenceGuard =
        readonlyConvergenceEligible && convergenceBudget !== undefined && convergenceBudget >= 3
          ? createReadonlyConvergenceGuard({
              role,
              maxRounds: convergenceBudget,
              tools: candidateTools,
            })
          : undefined;
      const effectiveTools = convergenceGuard
        ? convergenceGuard.wrappedTools
        : candidateTools.map((tool) => {
            if (
              !options.researchTools ||
              (tool.id !== 'web_search' && tool.id !== 'web_fetch' && !researchToolPolicy(tool.id))
            )
              return tool;
            const toolId = tool.id as Parameters<
              NonNullable<ExplicitChildInvokeOptions['researchTools']>['beforeExecute']
            >[0];
            const hooks = options.researchTools;
            return {
              ...tool,
              async execute(params: unknown, toolCtx: ToolContext) {
                hooks.beforeExecute(toolId, toolCtx);
                const result = await tool.execute(params, toolCtx);
                return hooks.onResult(toolId, result, toolCtx) ?? result;
              },
            };
          });
      const canUseDirectNativeOneShot =
        isStrictOneshotRole(role) &&
        !options.operation &&
        !options.discussionClaim &&
        !options.atlasSyncReview &&
        !solverScope &&
        effectiveTools.length === 0 &&
        typeof nativeDialogue?.runNativeOneShot === 'function';
      const preferDirectNativeOneShot =
        canUseDirectNativeOneShot && (role === 'reader-audit' || role === 'reader-audit-agent');
      const runDirectOneShot = async (): Promise<void> => {
        const resolvedModelRef = overrideRef ??
          assignmentModelRef(dispatchAssignment) ?? { keyId: 'default', modelId: 'default' };
        const resolvedThinking =
          overrideRef === undefined ? assignmentThinkingControl(dispatchAssignment) : undefined;
        const res = await runDirectNativeChildOneShot({
          nativeDialogue: nativeDialogue!,
          childSession,
          role,
          eventRole,
          source: options.source,
          spawnDepth: options.spawnDepth,
          systemPrompt,
          userContent: enrichedPrompt,
          modelRef: resolvedModelRef,
          thinkingLevel: mapNativeThinkingLevel(resolvedThinking),
          fallbacks: dispatchFallbacks,
          abort: options.abort,
          emitChildEvent: options.emitChildEvent,
          childEmitDelta,
          childOnMessage,
          onModelSelected: options.onModelSelected,
          onTerminal: options.onTerminal,
        });
        terminal = res.terminal;
        nativeMessages = res.messages;
      };
      try {
        if (preferDirectNativeOneShot) {
          await runDirectOneShot();
        } else {
          try {
            nativeMessages = await runNativeDialogueTurn({
              sessionId: childSession.id,
              session: childSession,
              userContent: enrichedPrompt,
              ...(origin ? { origin } : {}),
              ...(options.operation ? { operation: options.operation } : {}),
              ...(options.discussionClaim ? { discussionClaim: options.discussionClaim } : {}),
              ...(options.toolCandidates === undefined
                ? {}
                : { toolCandidates: options.toolCandidates }),
              requestId: `child:${childSession.id}`,
              turnStartIndex: 0,
              systemPrompt,
              tools: effectiveTools,
              modelRef: overrideRef ?? assignmentModelRef(dispatchAssignment),
              thinking:
                overrideRef === undefined
                  ? assignmentThinkingControl(dispatchAssignment)
                  : undefined,
              fallbacks: dispatchFallbacks?.length ? dispatchFallbacks : undefined,
              abort: options.abort,
              sendEvent: (event) => {
                if (event.type === 'delta') childEmitDelta?.(event.data);
                else if (event.type === 'model-fallback') emitChild(event);
              },
              onLaneMessage: solverScope
                ? (message) => addMessage(childSession.id, message)
                : (childOnMessage ?? (() => {})),
              emitChildEvent: options.emitChildEvent,
              lane: 'child',
              parentSessionId: childSession.parentId,
              role,
              spawnDepth: options.spawnDepth,
              enableQuestionChannel: false,
              ...(effectiveWireMaxRounds === undefined
                ? {}
                : { maxRounds: effectiveWireMaxRounds }),
              ...(convergenceGuard
                ? { shouldStripToolsForFinalRound: () => convergenceGuard.isFinalRoundDisabled() }
                : {}),
              onChildTerminal: (value) => {
                terminal = value;
                options.onTerminal?.(value);
              },
              ...(options.atlasSyncReview ? { atlasSyncReview: options.atlasSyncReview } : {}),
            });
          } catch (childErr) {
            const msg = childErr instanceof Error ? childErr.message : String(childErr);
            if (canUseDirectNativeOneShot && msg.includes('native-child-oneshot-role-required')) {
              await runDirectOneShot();
            } else {
              throw childErr;
            }
          }
        }
      } catch (error) {
        if (isNonRecoverableControlError(error, options.abort)) throw error;
        caughtError = error;
      }

      let nativeContent =
        terminal?.content ??
        [...nativeMessages].reverse().find((message) => message.role === 'assistant')?.content ??
        '';
      const collectedEvidence = convergenceGuard?.getEvidence() ?? [];
      if (
        convergenceGuard &&
        convergenceBudget !== undefined &&
        !nativeContent.trim() &&
        collectedEvidence.length > 0 &&
        isReadonlyRoundLimitFailure(terminal, caughtError)
      ) {
        nativeContent = buildReadonlyEvidenceFallback(role, collectedEvidence, convergenceBudget);
        terminal = {
          status: 'completed',
          content: nativeContent,
          committedRounds: terminal?.committedRounds ?? convergenceGuard.getObservedRounds(),
        };
        options.onTerminal?.(terminal);
        logger.warn(
          {
            role,
            sessionId: childSession.id,
            maxRounds: convergenceBudget,
            evidenceCount: collectedEvidence.length,
          },
          'readonly subagent hit round limit → synthesized grounded empirical evidence fallback',
        );
        caughtError = undefined;
      }
      if (caughtError !== undefined) throw caughtError;
      if (terminal?.status === 'aborted' || options.abort.aborted) {
        [childDoneStatus, childDoneError] = ['aborted', terminal?.error];
      } else if (terminal?.status === 'error' || terminal?.status === 'stopped') {
        [childDoneStatus, childDoneError] = ['error', terminal.error ?? terminal.reason];
      } else if (!nativeContent.trim()) {
        [childDoneStatus, childDoneError] = ['error', terminal?.error ?? 'empty-output'];
      } else {
        childDoneStatus = 'completed';
      }
      return { content: nativeContent, ...(overrideRef ? { resolvedModelRef: overrideRef } : {}) };
    } catch (err) {
      const abortLike =
        options.abort.aborted || (err instanceof Error && err.name === 'AbortError');
      childDoneStatus = abortLike ? 'aborted' : 'error';
      childDoneError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      emitChild({
        type: 'child-done',
        data: { status: childDoneStatus, ...(childDoneError ? { error: childDoneError } : {}) },
      });
    }
  };
}
