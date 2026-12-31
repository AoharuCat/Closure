import { ATLAS_READ_TOOL_IDS } from '../../tool/atlas-tools';
import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  WORKBENCH_DISCUSSION_READ_TOOLS,
  type WorkbenchDiscussionRequest,
} from '@closure/shared-contracts';
import { getSession } from '../../agent/session';
import { registry } from '../../tool/registry';
import {
  assignmentModelRef,
  listModelPools,
  pickFromPool,
  resolveDispatchModelOverride,
  resolveTaskModelForAgent,
} from '../taskModelRouting';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChapterAtlasAndDiscussionOps(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<NativeDialogueBridge, 'requireNativeDialogue'>,
): Pick<
  WorkflowRuntime,
  | 'publishReadContextQuestion'
  | 'planWorkbenchDiscussion'
  | 'readWorkbenchDiscussion'
  | 'atlasSyncPropose'
  | 'atlasSyncReview'
  | 'atlasSyncApply'
> {
  const { projectToolSpecForNative, runtime } = ctx;
  const { requireNativeDialogue } = bridge;

  return {
    async publishReadContextQuestion(sessionId, params, choices, questionId, original) {
      const session = getSession(sessionId);
      if (!session || original.sessionId !== sessionId || !original.toolOccurrence)
        throw new Error('read-context-original-required');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.publishNativeReadContextQuestion) throw new Error('read-context-port-unavailable');
      return ports.publishNativeReadContextQuestion({
        operation: {
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: original.originalRequestId,
        },
        toolOccurrence: original.toolOccurrence,
        params,
        questionId,
        choices,
      });
    },

    async planWorkbenchDiscussion(sessionId, params: WorkbenchDiscussionRequest, original) {
      const session = getSession(sessionId);
      if (
        !session ||
        original.sessionId !== sessionId ||
        !original.toolOccurrence ||
        original.toolOccurrence.toolName !== 'workbench_plan_discussion'
      )
        throw new Error('workbench-discussion-original-required');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.createNativeDiscussionPlan)
        throw new Error('workbench-discussion-port-unavailable');
      const configuredPools = listModelPools();
      const singlePoolRefs =
        configuredPools && Object.keys(configuredPools).length === 1
          ? Object.values(configuredPools)[0]
          : undefined;
      const resolvedModels = params.members.map((member) => {
        const ref =
          member.modelOverride === undefined
            ? ((singlePoolRefs ? pickFromPool(singlePoolRefs) : undefined) ??
              assignmentModelRef(resolveTaskModelForAgent('council-member-agent')) ?? {
                keyId: 'default',
                modelId: 'default',
              })
            : resolveDispatchModelOverride(member.modelOverride);
        if (!ref) throw new Error('workbench-discussion-model-selection-unavailable');
        return ref;
      });
      return ports.createNativeDiscussionPlan({
        operation: {
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: original.originalRequestId,
        },
        toolOccurrence: original.toolOccurrence,
        params,
        resolvedModels,
        tools: registry
          .all()
          .filter((tool) =>
            (WORKBENCH_DISCUSSION_READ_TOOLS as readonly string[]).includes(tool.id),
          )
          .map(projectToolSpecForNative),
      });
    },

    async readWorkbenchDiscussion(sessionId, id) {
      const session = getSession(sessionId);
      if (!session) throw new Error('workbench-discussion-owner-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.readNativeDiscussionPlan) throw new Error('workbench-discussion-port-unavailable');
      return ports.readNativeDiscussionPlan({ projectPath: session.projectPath, sessionId, id });
    },

    async atlasSyncPropose(sessionId, params, original, signal) {
      const session = getSession(sessionId);
      if (!session) throw new Error('atlas-sync-session-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (
        original.sessionId !== sessionId ||
        original.toolOccurrence?.toolName !== 'atlas_sync_propose'
      )
        throw new Error('atlas-sync-native-proposal-original-required');
      return (
        await ports.proposeNativeAtlasSync({
          operation: {
            projectPath: session.projectPath,
            sessionId,
            originalRequestId: original.originalRequestId,
          },
          toolOccurrence: original.toolOccurrence,
          params,
          signal,
        })
      ).result;
    },

    async atlasSyncReview(sessionId, selection, original, options) {
      const session = getSession(sessionId);
      if (!session) throw new Error('atlas-sync-session-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (
        original.sessionId !== sessionId ||
        original.toolOccurrence?.toolName !== 'atlas_sync_review'
      )
        throw new Error('atlas-sync-native-review-original-required');
      const child = await runtime.runAgentWithExplicitSystem(
        sessionId,
        'atlas-sync-review-agent',
        {},
        {
          ...options,
          allowedTools: ['chapter_read', ...UNIFIED_RETRIEVAL_TOOL_IDS, ...ATLAS_READ_TOOL_IDS],
          atlasSyncReview: { original, selection },
        },
      );
      if (
        !child.nativeAtlasSyncReviewLocator ||
        !['completed', 'stopped'].includes(child.terminal?.status ?? '')
      )
        throw new Error('atlas-sync-natural-review-locator-required');
      return ports.completeNativeAtlasSyncReview({
        operation: {
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: original.originalRequestId,
        },
        toolOccurrence: original.toolOccurrence,
        selection,
        child: child.nativeAtlasSyncReviewLocator,
        signal: options.abort ?? new AbortController().signal,
      });
    },

    async atlasSyncApply(sessionId, params, original, signal) {
      const session = getSession(sessionId);
      if (!session) throw new Error('atlas-sync-session-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (
        original.sessionId !== sessionId ||
        original.toolOccurrence?.toolName !== 'atlas_sync_apply'
      )
        throw new Error('atlas-sync-native-apply-original-required');
      return ports.applyNativeAtlasSync({
        operation: {
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: original.originalRequestId,
        },
        toolOccurrence: original.toolOccurrence,
        selection: params.proposal,
        review: params.review,
        signal,
      });
    },
  };
}
