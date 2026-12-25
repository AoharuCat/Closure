import { randomUUID } from 'node:crypto';
import { addMessage } from '../../agent/session';
import {
  isStrictOneshotRole,
  isZeroToolIsolatedRole,
  loadAgentDefinition,
} from '../../agent/agentDefinitions';
import { registry } from '../../tool/registry';
import { filterToolsForPolicy } from '../toolPolicy';
import {
  MAX_SPAWN_DEPTH,
  SpawnDepthExceededError,
  type ChildStreamEvent,
  type SessionMessage,
  type SessionState,
} from '../../types';
import { emitChildStarted, makeChildOnDelta, makeChildOnMessage } from './eventsAndGuards';
import { buildRuntimeSystemPrompt } from './systemPrompt';
import { buildSpecialistRoleToolGuide } from './roleToolGuides';
import {
  buildBoundedBgResumeTranscript,
  isAdjudicatorRole,
  shouldIncludeSkillsForChild,
  syncChildSharedStoryContext,
} from './childReadonlyGuards';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createRunPlainChildAgent(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<
    NativeDialogueBridge,
    'solverScopeFor' | 'solverOriginFor' | 'runNativeDialogueTurn'
  >,
) {
  const { externalSkillRoots } = ctx;
  const { solverScopeFor, solverOriginFor, runNativeDialogueTurn } = bridge;

  return async function runChildAgent(
    childSession: SessionState,
    role: string,
    taskPrompt: string,
    childOptions: {
      abort: AbortSignal;
      spawnDepth: number;
      emitChildEvent?: (event: ChildStreamEvent) => void;
      source: 'subagent' | 'skill';
      persistChildMessages?: boolean;
      resume?: boolean;
      additionalPrompt?: string;
    },
  ): Promise<{ content: string }> {
    if (childOptions.spawnDepth > MAX_SPAWN_DEPTH) {
      throw new SpawnDepthExceededError(childOptions.spawnDepth);
    }
    const solverScope = solverScopeFor(childSession.id);
    const origin = solverScope ? solverOriginFor(childSession.parentId ?? '') : undefined;
    const agentDefinition = await loadAgentDefinition({
      projectPath: childSession.projectPath,
      role,
      extraRoots: externalSkillRoots,
    });
    if (!solverScope) {
      await syncChildSharedStoryContext(childSession, role);
    }
    const rawChildTools =
      isZeroToolIsolatedRole(role) || isStrictOneshotRole(role)
        ? []
        : agentDefinition?.allowedTools?.length
          ? (solverScope?.tools ?? registry.all()).filter((t) =>
              agentDefinition.allowedTools!.includes(t.id),
            )
          : [...(solverScope?.tools ?? registry.all())];
    const policyVisibleChildTools = filterToolsForPolicy({
      tools: rawChildTools,
      sessionMode: childSession.permissionMode ?? 'discussion',
      creationMode: childSession.creationMode,
      sessionRole: 'child',
      workflowId: role,
      ...(agentDefinition?.allowedTools?.length
        ? { explicitAgentAllowedTools: agentDefinition.allowedTools }
        : {}),
    });
    const childToolGuide = buildSpecialistRoleToolGuide({
      role,
      availableToolIds: policyVisibleChildTools.map((t) => t.id),
    });
    const includeSkills = shouldIncludeSkillsForChild({
      isZeroOrOneshot: isZeroToolIsolatedRole(role) || isStrictOneshotRole(role),
      effectiveAllowedToolIds: agentDefinition?.allowedTools?.length
        ? agentDefinition.allowedTools
        : undefined,
      policyVisibleToolIds: policyVisibleChildTools.map((t) => t.id),
      hasRegisteredCandidates: rawChildTools.length > 0,
    });
    const baseSystemPrompt = solverScope
      ? ''
      : await buildRuntimeSystemPrompt(childSession, externalSkillRoots, undefined, {
          includeSkills,
          excludeColdStartSkills: true,
          excludeMethodologySkills: true,
          neutralSpecialistBase: true,
        });
    const baseWithAgent = agentDefinition?.systemPrompt
      ? `${agentDefinition.systemPrompt}\n\n---\n${baseSystemPrompt}`
      : baseSystemPrompt;
    const systemPrompt = childToolGuide
      ? baseWithAgent
        ? `${baseWithAgent}\n\n---\n${childToolGuide}`
        : childToolGuide
      : baseWithAgent;
    const roleHeader = agentDefinition
      ? `You are the **${role}** agent.${agentDefinition.description ? ` ${agentDefinition.description}` : ''}`
      : `You are acting as the **${role}** subagent. Complete the task focused, then return your final answer.`;
    const enrichedPrompt = `${roleHeader}\n\n${taskPrompt}`;
    const initialUserMessage: SessionMessage = {
      id: randomUUID(),
      role: 'user',
      content: enrichedPrompt,
      createdAt: Date.now(),
    };
    if (childOptions.persistChildMessages && !childOptions.resume) {
      addMessage(childSession.id, initialUserMessage);
    }
    let effectiveChildPrompt = enrichedPrompt;
    let effectiveChildRequestId = `child:${childSession.id}`;
    if (childOptions.resume) {
      effectiveChildRequestId = `child:${childSession.id}:resume:${randomUUID().slice(0, 8)}`;
      const existingMessages = childSession.messages;
      const hasCommittedNativeEntries = existingMessages.some(
        (m) =>
          (m.role === 'assistant' || m.role === 'tool') &&
          m.kind !== 'aborted_partial' &&
          m.nativeEntryId !== undefined,
      );
      const lastPartial = [...existingMessages]
        .reverse()
        .find(
          (m) =>
            m.role === 'assistant' && m.kind === 'aborted_partial' && m.content.trim().length > 0,
        );
      const extraInstruction = childOptions.additionalPrompt?.trim()
        ? `\n\n补充指令：${childOptions.additionalPrompt.trim()}`
        : '';
      if (hasCommittedNativeEntries) {
        const partialBlock = lastPartial
          ? `\n\n<interrupted_partial_output>\n${lastPartial.content}\n</interrupted_partial_output>`
          : '';
        effectiveChildPrompt = `Continue from where you left off. Previous tool calls and intermediate progress in this session are preserved; finish the remaining steps without repeating completed work.${partialBlock}${extraInstruction}`;
      } else {
        const boundedTranscript = buildBoundedBgResumeTranscript(existingMessages);
        const historyBlock =
          boundedTranscript.length > 0
            ? `\n\n<resumed_child_session_history>\n以下是中断前该子会话已落盘的步骤与工具回执，请直接在此基础上继续完成剩余任务，切勿重复已完成步骤：\n${boundedTranscript}\n</resumed_child_session_history>`
            : '';
        effectiveChildPrompt = `${enrichedPrompt}${historyBlock}${extraInstruction}`;
      }
    }
    const childOnMessage = makeChildOnMessage(
      childOptions.source,
      role,
      childSession.id,
      childOptions.spawnDepth,
      childOptions.emitChildEvent,
      childOptions.persistChildMessages,
    );
    const childEmitDelta = makeChildOnDelta(
      childOptions.source,
      role,
      childSession.id,
      childOptions.spawnDepth,
      childOptions.emitChildEvent,
    );
    emitChildStarted(
      childOptions.source,
      role,
      childSession.id,
      childOptions.spawnDepth,
      childOptions.emitChildEvent,
    );

    const messages = await runNativeDialogueTurn({
      sessionId: childSession.id,
      session: childSession,
      ...(origin ? { origin } : {}),
      userContent: effectiveChildPrompt,
      requestId: effectiveChildRequestId,
      turnStartIndex: 0,
      systemPrompt,
      tools: rawChildTools,
      modelRef: solverScope?.modelRef,
      thinking: undefined,
      fallbacks: undefined,
      abort: childOptions.abort,
      sendEvent: (event) => {
        if (event.type === 'delta') {
          childEmitDelta?.(event.data);
        }
      },
      onLaneMessage: solverScope
        ? (message) => addMessage(childSession.id, message)
        : (childOnMessage ?? ((): void => {})),
      emitChildEvent: childOptions.emitChildEvent,
      lane: 'child',
      parentSessionId: childSession.parentId,
      role,
      spawnDepth: childOptions.spawnDepth,
      enableQuestionChannel: false,
      maxRounds: isAdjudicatorRole(role) ? 1 : 30,
    });
    const content = messages
      .filter((m) => m.role === 'assistant')
      .map((m) => m.content)
      .filter((c) => c && c.trim().length > 0)
      .join('\n\n');
    return { content };
  };
}
