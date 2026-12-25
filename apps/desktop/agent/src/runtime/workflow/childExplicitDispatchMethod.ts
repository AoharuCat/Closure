import { RESEARCHER_ALLOWED_TOOLS, RESEARCHER_ROLE } from '../../tool/dispatch-researcher';
import { resolveCouncilMemberAllowedTools, COUNCIL_MEMBER_ROLE } from '../../tool/dispatch-council';
import { SEARCH_BOOST_ROLES } from '../../tool/searchBoostParallel';
import { logger } from '../../logger';
import type {
  PiNativeAtlasSyncReviewRequest,
  PiNativeChildInput,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import {
  CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS,
  CHAIN_COUNCIL_MEMBER_ROLE,
  CHAIN_RESEARCHER_ALLOWED_TOOLS,
  CHAIN_RESEARCHER_ROLE,
  currentChainConsultationContext,
  sanitizeConsultationChildTools,
} from '../../tool/chain-consultation-tools';
import type { ExplicitChildExecution, ExplicitChildTerminal } from '../../types';
import { isAbortError, throwIfAborted } from './eventsAndGuards';
import { buildExplicitChildRetryKeySalt, isAdjudicatorRole } from './childReadonlyGuards';
import type { createRunChildAgentWithExplicitSystem } from './childExplicitSystemRunner';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type {
  ResearchReportRole,
  WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';

export function createRunAgentWithExplicitSystemMethod(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<
    NativeDialogueBridge,
    'solverScopeFor' | 'solverOriginFor' | 'requireNativeDialogue'
  >,
  runChildAgentWithExplicitSystem: ReturnType<typeof createRunChildAgentWithExplicitSystem>,
): Pick<WorkflowRuntime, 'runAgentWithExplicitSystem'> {
  const { chapterOperations, researchReportAttempt, runtime } = ctx;
  const { solverScopeFor, solverOriginFor, requireNativeDialogue } = bridge;

  return {
    async runAgentWithExplicitSystem(parentSessionId, role, vars, options) {
      const solverScope = solverScopeFor(parentSessionId);
      if (solverScope) solverOriginFor(parentSessionId);
      const report = researchReportAttempt.getStore();
      const reportRole: ResearchReportRole | undefined =
        role === SEARCH_BOOST_ROLES.searcher || role === SEARCH_BOOST_ROLES.summarizer
          ? role
          : undefined;
      const reportMember =
        report && reportRole && report.owner.sessionId === parentSessionId ? report : undefined;
      if (reportMember) {
        reportMember.owner.assertCurrent();
        if (!reportMember.active || solverScope || options?.researchDispatch)
          throw new Error('native-research-report-member-scope-mismatch');
      }
      if (
        options?.researchDispatch &&
        (role !== RESEARCHER_ROLE ||
          !options.researchDispatch.original.sessionId ||
          !options.researchDispatch.original.originalRequestId ||
          options.researchDispatch.original.toolOccurrence?.toolName !== 'dispatch_researcher')
      )
        throw new Error('native-research-dispatch-original-required');
      if ((role === 'atlas-sync-review-agent') !== !!options?.atlasSyncReview)
        throw new Error('atlas-sync-review-exact-original-required');
      const hasDiscussionMember = Boolean(options?.discussionMember);
      const hasChainConsultMember = Boolean(options?.chainConsultationMember);
      if (hasDiscussionMember && hasChainConsultMember) {
        throw new Error('workbench-discussion-exact-plan-required');
      }
      const isAllowedCouncilMember =
        hasDiscussionMember ||
        (hasChainConsultMember && currentChainConsultationContext() !== undefined);
      if ((role === 'council-member-agent') !== isAllowedCouncilMember) {
        throw new Error('workbench-discussion-exact-plan-required');
      }
      const abort = options?.abort ?? new AbortController().signal;
      let terminal: ExplicitChildTerminal | undefined;
      const execution: ExplicitChildExecution = {};
      try {
        throwIfAborted(abort);
        if (
          options?.maxRounds !== undefined &&
          (!Number.isInteger(options.maxRounds) || options.maxRounds <= 0)
        ) {
          throw new Error('maxRounds must be a positive finite integer');
        }
        const spawnDepth = (options?.spawnDepth ?? 0) + 1;
        const emitChildEvent = options?.emitChildEvent;
        const allowedTools = options?.allowedTools;
        const modelOverride = options?.modelOverride;
        const sceneTag = options?.sceneTag;
        const retryKeySalt = buildExplicitChildRetryKeySalt({
          role,
          vars,
          allowedTools,
          modelOverride,
          sceneTag,
          discussionMemberId: options?.discussionMember?.memberId,
          discussionPlanId: options?.discussionMember?.plan.id,
          researchRequestId: options?.researchDispatch?.original.originalRequestId,
        });
        const dispatched = await runtime.dispatchSubagent({
          parentSessionId,
          role,
          prompt: '',
          retryKeySalt,
          complete: async ({
            session: childSession,
            prompt: dispatchedPrompt,
            role: childRole,
          }) => {
            let discussionClaim: PiNativeChildInput['discussionClaim'];
            let discussionVars = vars;
            let discussionModel = modelOverride;
            let discussionTools = allowedTools;
            if (!options?.discussionMember) {
              execution.childSessionId = childSession.id;
              execution.childRequestId = `child:${childSession.id}`;
            }
            if (options?.discussionMember) {
              const member = options.discussionMember;
              const original = member.original;
              if (
                original.sessionId !== parentSessionId ||
                !original.toolOccurrence ||
                original.toolOccurrence.toolName !== 'dispatch_council_member' ||
                member.plan.sessionId !== parentSessionId
              )
                throw new Error('workbench-discussion-original-required');
              const ports = await requireNativeDialogue(childSession.projectPath, []);
              if (!ports.claimNativeDiscussionMember || !ports.readNativeDiscussionPlan)
                throw new Error('workbench-discussion-port-unavailable');
              const plan = await ports.readNativeDiscussionPlan({
                projectPath: childSession.projectPath,
                sessionId: parentSessionId,
                id: member.plan.id,
              });
              const selected = plan.members.find((item) => item.id === member.memberId);
              if (!selected) throw new Error('workbench-discussion-member-unavailable');
              discussionClaim = await ports.claimNativeDiscussionMember({
                operation: {
                  projectPath: childSession.projectPath,
                  sessionId: parentSessionId,
                  originalRequestId: original.originalRequestId,
                },
                toolOccurrence: original.toolOccurrence,
                params: { plan: member.plan, memberId: member.memberId },
                childSessionId: childSession.id,
                childRequestId: `child:${childSession.id}`,
              });
              execution.childSessionId = childSession.id;
              execution.childRequestId = `child:${childSession.id}`;
              execution.perspective = selected.perspective;
              execution.resolvedModelRef = { ...selected.modelRef };
              discussionVars = {
                topic: plan.topic,
                perspective: selected.perspective,
                instruction: `目标：${plan.objective}\n方法：${plan.method}\n${selected.instruction}`,
                round: '1',
                othersOutput: '第一轮；没有其他成员输出。',
              };
              discussionModel = `${selected.modelRef.keyId}::${selected.modelRef.modelId}`;
              const effectiveAllowed = allowedTools
                ? Array.from(new Set([...allowedTools, ...resolveCouncilMemberAllowedTools()]))
                : undefined;
              discussionTools = [...(plan.readTools ?? resolveCouncilMemberAllowedTools())].filter(
                (id) => !effectiveAllowed || effectiveAllowed.includes(id),
              );
            }
            const chapterOperation = chapterOperations.get(parentSessionId);
            const activeConsult = currentChainConsultationContext();
            const consultationOperationRole =
              activeConsult?.activeConsultationRole === CHAIN_RESEARCHER_ROLE &&
              childRole === RESEARCHER_ROLE
                ? CHAIN_RESEARCHER_ROLE
                : activeConsult?.activeConsultationRole === CHAIN_COUNCIL_MEMBER_ROLE &&
                    childRole === COUNCIL_MEMBER_ROLE
                  ? CHAIN_COUNCIL_MEMBER_ROLE
                  : undefined;
            const operationRole =
              consultationOperationRole ??
              (isAdjudicatorRole(childRole)
                ? 'adjudicator-agent'
                : childRole === 'director-agent'
                  ? 'director'
                  : childRole === 'revision-optimizer-agent'
                    ? 'dispatch'
                    : childRole === 'arc-audit-agent'
                      ? 'review-judge'
                      : childRole === 'ripple-diagnosis-agent'
                        ? 'ripple-diagnosis-agent'
                        : childRole === 'world-amender-agent'
                          ? 'world-amender-agent'
                          : undefined);
            let operation: NonNullable<PiNativeChildInput['operation']> | undefined;
            let atlasSyncRequest: PiNativeAtlasSyncReviewRequest | undefined;
            if (reportMember && reportRole) {
              reportMember.owner.assertCurrent();
              if (!reportMember.active || childRole !== reportRole)
                throw new Error('native-research-report-member-scope-mismatch');
              operation = {
                ref: reportMember.owner.operation,
                role: reportRole,
                source: 'research-report-member',
                invocationKey: `${reportMember.owner.toolOccurrence.callId}:${childSession.id}`,
                attempt: ++reportMember.owner.memberAttempts[reportRole],
                localRoot: true,
                toolOccurrence: reportMember.owner.toolOccurrence,
                enhancedAttempt: reportMember.attempts[reportRole],
                onOperationBound(actual) {
                  reportMember.owner.assertCurrent();
                  if (!reportMember.active)
                    throw new Error('native-research-report-member-scope-mismatch');
                  reportMember.lastOperation = Object.freeze({ ...actual });
                },
              };
            } else if (options?.researchDispatch && !solverScope) {
              const original = options.researchDispatch.original;
              const occurrence = original.toolOccurrence;
              if (!original.sessionId || !occurrence || childRole !== RESEARCHER_ROLE)
                throw new Error('native-research-dispatch-original-required');
              operation = {
                ref: {
                  projectPath: childSession.projectPath,
                  sessionId: original.sessionId,
                  originalRequestId: original.originalRequestId,
                },
                role: RESEARCHER_ROLE,
                source: 'research-dispatch',
                invocationKey: occurrence.callId,
                attempt: 1,
                localRoot: true,
                toolOccurrence: occurrence,
              };
            } else if (options?.atlasSyncReview) {
              const request = options.atlasSyncReview,
                original = request.original;
              if (
                childRole !== 'atlas-sync-review-agent' ||
                original.sessionId !== parentSessionId ||
                original.toolOccurrence?.toolName !== 'atlas_sync_review'
              )
                throw new Error('atlas-sync-native-review-original-required');
              const ports = await requireNativeDialogue(childSession.projectPath, []);
              const prepared = await ports.prepareNativeAtlasSyncReviewChild({
                operation: {
                  projectPath: childSession.projectPath,
                  sessionId: original.sessionId,
                  originalRequestId: original.originalRequestId,
                },
                toolOccurrence: original.toolOccurrence,
                selection: request.selection,
                childSessionId: childSession.id,
                childRequestId: `child:${childSession.id}`,
                signal: abort,
              });
              operation = prepared.operation;
              atlasSyncRequest = prepared.request;
              discussionVars = prepared.promptVars;
            } else
              operation =
                chapterOperation && operationRole
                  ? await chapterOperation.dispatchedChild(operationRole, childSession.id)
                  : undefined;
            let toolCandidates: readonly PiNativeToolSpec[] | undefined;
            if (operation) {
              const ports = await requireNativeDialogue(childSession.projectPath, []);
              if (!ports.readNativeOperationRoleToolCandidates)
                throw new Error('native-child-role-candidates-unavailable');
              toolCandidates = await ports.readNativeOperationRoleToolCandidates({
                operation: operation.ref,
                role: operation.role,
                ...(operation.toolOccurrence === undefined
                  ? {}
                  : { toolOccurrence: operation.toolOccurrence }),
              });
              if (reportMember || options?.researchDispatch) {
                const capturedIds = new Set(toolCandidates.map((tool) => tool.id));
                discussionTools = (
                  allowedTools ?? (reportMember ? [] : [...RESEARCHER_ALLOWED_TOOLS])
                ).filter((id) => capturedIds.has(id));
              } else if (
                operationRole === CHAIN_RESEARCHER_ROLE ||
                operationRole === CHAIN_COUNCIL_MEMBER_ROLE
              ) {
                const capturedIds = new Set(toolCandidates.map((tool) => tool.id));
                const baseAllowed =
                  operationRole === CHAIN_RESEARCHER_ROLE
                    ? CHAIN_RESEARCHER_ALLOWED_TOOLS
                    : CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS;
                discussionTools = sanitizeConsultationChildTools(
                  (allowedTools ?? baseAllowed).filter((id) => capturedIds.has(id)),
                );
              }
            }
            const adjudicatorChild = isAdjudicatorRole(childRole);
            const effectiveChildAllowedTools = adjudicatorChild ? [] : discussionTools;
            const effectiveChildMaxRounds = adjudicatorChild ? 1 : options?.maxRounds;
            return runChildAgentWithExplicitSystem(childSession, childRole, discussionVars, {
              abort,
              spawnDepth,
              ...(emitChildEvent ? { emitChildEvent } : {}),
              ...(effectiveChildAllowedTools ? { allowedTools: effectiveChildAllowedTools } : {}),
              ...(discussionModel !== undefined ? { modelOverride: discussionModel } : {}),
              ...(discussionClaim ? { discussionClaim } : {}),
              ...(sceneTag !== undefined ? { sceneTag } : {}),
              ...(effectiveChildMaxRounds === undefined
                ? {}
                : { maxRounds: effectiveChildMaxRounds }),
              ...(options?.researchTools === undefined
                ? {}
                : { researchTools: options.researchTools }),
              ...(options?.arcAudit ? { arcAudit: options.arcAudit } : {}),
              ...(atlasSyncRequest ? { atlasSyncReview: atlasSyncRequest } : {}),
              onTerminal: (value) => {
                terminal = value;
              },
              onModelSelected: (modelRef) => {
                execution.resolvedModelRef = modelRef;
              },
              source: 'subagent',
              ...(dispatchedPrompt.trim().length > 0
                ? { recoveredPromptSuffix: dispatchedPrompt }
                : {}),
              ...(operation ? { operation } : {}),
              ...(toolCandidates === undefined ? {} : { toolCandidates }),
            });
          },
        });
        return {
          content: dispatched.result.content,
          ...execution,
          ...(terminal === undefined ? {} : { terminal }),
          ...(terminal?.nativeArcLocator ? { nativeArcLocator: terminal.nativeArcLocator } : {}),
          ...(terminal?.nativeAtlasSyncReviewLocator
            ? { nativeAtlasSyncReviewLocator: terminal.nativeAtlasSyncReviewLocator }
            : {}),
        };
      } catch (error) {
        terminal ??= {
          status: abort.aborted || isAbortError(error) ? 'aborted' : 'error',
          content: '',
          committedRounds: 0,
          error: error instanceof Error ? error.message : String(error),
        };
        throw error;
      } finally {
        if (terminal && options?.onTerminal) {
          try {
            options.onTerminal({ ...terminal }, { ...execution });
          } catch (error) {
            logger.warn(
              { err: error instanceof Error ? error.message : String(error) },
              'explicit child terminal observer failed',
            );
          }
        }
      }
    },
  };
}
