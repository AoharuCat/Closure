import {
  addMessage,
  getSession,
  registerNativeEphemeralSession,
  releaseNativeEphemeralSession,
} from '../../agent/session';
import { executeVmToolCall } from '../../gateway';
import { createWorkflowExecutor } from '../../skill/runtime/workflowExecutor';
import { registry } from '../../tool/registry';
import { MAX_SPAWN_DEPTH, SpawnDepthExceededError, type SessionMessage } from '../../types';
import {
  readLatestActiveSkillMetadata,
  resolveLatestActiveSkillMetadata,
} from '../activeSkillState';
import { serializeSkillRunState } from '../skillRunState';
import type { ChildAndBgRuntime } from './childAndBgRuntime';
import {
  emitChildStarted,
  makeChildOnDelta,
  makeChildOnMessage,
  persistSession,
} from './eventsAndGuards';
import { buildReferenceBlock } from './messagesAndAttachments';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import { buildRuntimeSystemPrompt, getProjectTree } from './systemPrompt';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createWorkflowSkillExecutor(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
  childAndBg: ChildAndBgRuntime,
) {
  const { skillRegistry, externalSkillRoots, runtime } = ctx;
  const { solverScopeFor, solverOriginFor, runNativeDialogueTurn } = bridge;
  const { runChildAgent } = childAndBg;

  return createWorkflowExecutor({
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
      if (!session) throw new Error('session not found');
      const solverScope = solverScopeFor(session.id);
      const origin = solverScope ? solverOriginFor(session.id) : undefined;
      const depth = (context.spawnDepth ?? 0) + 1;
      if (depth > MAX_SPAWN_DEPTH) throw new SpawnDepthExceededError(depth);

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
      emitChildStarted('skill', skill.name, session.id, depth, context.emitChildEvent);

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
        complete: async ({ session: childSession, prompt: taskPrompt, role }) =>
          runChildAgent(childSession, role, taskPrompt, {
            abort,
            spawnDepth: depth,
            emitChildEvent,
            source: 'subagent',
          }),
      });
      return { content: dispatched.result.content, status: dispatched.result.status };
    },
  });
}
