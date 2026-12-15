import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { vi } from 'vitest';
import type {
  NativeDialoguePorts,
  PiNativeUserContent,
  PiNativeChildInput,
  PiNativeTurnInput,
  PiNativeToolExecute,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { CreateNativeAgentLoopSession } from '../src/nodes/native-agent-loop';
import { executeModelToolCall } from '../src/gateway/pipeline';
import {
  readLatestActiveSkillMetadata,
  resolveActiveSkillLayers,
  resolveLatestActiveSkillMetadata,
} from '../src/runtime/activeSkillState';
import { filterToolsForPolicy } from '../src/runtime/toolPolicy';
import {
  countAnsweredAskAuthors,
  hasUnansweredAskAuthor,
} from '../src/runtime/methodologyDiscipline';
import type { GenerateResult } from '../src/provider/ipc-provider';
import type { SessionMessage, ToolContext, ToolDefinition } from '../src/types';
import type { NativeTurnReference } from '../src/types';
import { registry } from '../src/tool/registry';
const liveOriginal = new AsyncLocalStorage<NativeTurnReference>();
export const currentScriptedNativeOriginal = () => liveOriginal.getStore();

function projectFixtureContent(
  content: PiNativeUserContent,
  projectPath: string,
): Pick<SessionMessage, 'content' | 'images'> {
  if (typeof content === 'string') return { content };
  if (content.some((part) => part.type === 'image'))
    throw new Error('fixture:inline-image-input-not-supported');
  const images = content.flatMap((part) =>
    part.type === 'image-reference'
      ? [{ path: part.path, b64hash: part.sha256, name: part.path, projectPath }]
      : [],
  );
  return {
    content: content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
    ...(images.length ? { images } : {}),
  };
}

/** Scripted native host. Production workflow still owns policy and event projection. */
export function scriptedNativePorts(
  generate: GenerateFn,
  conversations = new Map<string, SessionMessage[]>(),
): NativeDialoguePorts {
  const drive = async (
    input: PiNativeTurnInput | PiNativeChildInput,
    executeTool: PiNativeToolExecute,
  ) => {
    const sessionId = 'sessionId' in input ? input.sessionId : input.childSessionId;
    const conversationKey = `${input.projectPath}\0${sessionId}`;
    const messages = conversations.get(conversationKey) ?? [];
    if (!messages.length)
      for (const message of ('history' in input ? input.history : undefined) ?? []) {
        messages.push(
          message.role === 'tool'
            ? {
                id: randomUUID(),
                role: 'tool',
                content: message.output,
                createdAt: 0,
                toolResults: [
                  { toolCallId: message.callId, toolName: message.name, output: message.output },
                ],
              }
            : {
                id: randomUUID(),
                role: message.role,
                ...projectFixtureContent(message.content, input.projectPath),
                createdAt: 0,
                ...(message.role === 'assistant' && message.toolCalls
                  ? { toolCalls: [...message.toolCalls] }
                  : {}),
              },
        );
      }
    conversations.set(conversationKey, messages);
    const userContent = 'userContent' in input ? input.userContent : input.taskPrompt;
    messages.push({
      id: randomUUID(),
      role: 'user',
      ...projectFixtureContent(userContent, input.projectPath),
      createdAt: 0,
    });
    let answerEntryId: string;
    let content: string;
    let consecutiveErrorRounds = 0;
    for (let round = 0; ; round += 1) {
      if (input.abort.aborted) return { status: 'aborted' as const };
      const messageId = randomUUID();
      let response: GenerateResult;
      try {
        const visible = input.resolveTools ? await input.resolveTools() : input.tools;
        response = await generate(
          [...messages],
          input.systemPrompt ?? '',
          visible
            .map((spec: PiNativeToolSpec) => registry.get(spec.id))
            .filter((tool): tool is ToolDefinition => !!tool),
          input.abort,
          {
            modelRef: input.modelRef,
            fallbacks: input.fallbacks ? [...input.fallbacks] : undefined,
            sessionId,
            onDelta: (delta) => {
              if (delta.type === 'text' || delta.type === 'reasoning')
                input.onEvent?.({ kind: 'delta', messageId, field: delta.type, text: delta.delta });
            },
            onFallback: (event) => input.onEvent?.({ kind: 'model_fallback', ...event }),
          },
        );
      } catch (error) {
        if (input.abort.aborted || (error instanceof Error && error.name === 'AbortError'))
          return { status: 'aborted' as const };
        throw error;
      }
      if (input.abort.aborted) return { status: 'aborted' as const };
      answerEntryId = messageId;
      content = response.content;
      const calls = response.toolCalls ?? [];
      const stopReason = response.finishReason === 'tool_calls' ? 'toolUse' : response.finishReason;
      input.onEvent?.({
        kind: 'assistant',
        messageId,
        nativeEntryId: messageId,
        text: response.content,
        toolCalls: calls,
        ...(response.reasoning !== undefined ? { reasoning: response.reasoning } : {}),
        ...(response.reasoningSignature !== undefined
          ? { reasoningSignature: response.reasoningSignature }
          : {}),
        ...((response.modelRef ?? input.modelRef)
          ? { modelRef: response.modelRef ?? input.modelRef }
          : {}),
      });
      messages.push({
        id: messageId,
        role: 'assistant',
        content: response.content,
        toolCalls: calls,
        createdAt: 0,
      });
      if (!calls.length)
        return {
          status: 'completed' as const,
          answerEntryId,
          content,
          committedRounds: round + 1,
          stopReason,
        };
      let terminal = false;
      let allErrors = true;
      for (const [callIndex, call] of calls.entries()) {
        const original = {
          sessionId,
          originalRequestId: input.requestId,
          toolOccurrence: {
            kind: 'live-tool' as const,
            sourceMessageId: messageId,
            callId: call.id,
            callIndex,
            toolName: call.name,
          },
        };
        const result = await liveOriginal.run(original, () =>
          executeTool({
            callId: call.id,
            toolName: call.name,
            args: JSON.parse(call.arguments),
            sourceMessageId: messageId,
            callIndex,
          }),
        );
        const entryId = randomUUID();
        input.onEvent?.({
          kind: 'tool',
          messageId: entryId,
          nativeEntryId: entryId,
          callId: call.id,
          toolName: call.name,
          output: result.output,
          isError: result.isError === true,
          ...(result.metadata ? { metadata: result.metadata } : {}),
        });
        messages.push({
          id: entryId,
          role: 'tool',
          content: result.output,
          toolResults: [
            {
              toolCallId: call.id,
              toolName: call.name,
              output: result.output,
              metadata: result.metadata,
            },
          ],
          createdAt: 0,
        });
        terminal ||= result.terminal === true;
        allErrors &&= result.isError === true;
      }
      consecutiveErrorRounds = allErrors ? consecutiveErrorRounds + 1 : 0;
      if (
        input.toolErrorPolicy === 'three-consecutive-all-error-rounds' &&
        consecutiveErrorRounds >= 3
      )
        return {
          status: 'error' as const,
          error: 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds',
        };
      if (
        terminal ||
        input.stopMarkers?.some((marker) => marker && response.content.includes(marker))
      )
        return {
          status: 'completed' as const,
          answerEntryId,
          content,
          committedRounds: round + 1,
          stopReason,
        };
    }
  };
  const atlasSyncUnavailable = async (): Promise<never> => {
    throw new Error('fixture Atlas sync unavailable');
  };
  return {
    proposeNativeAtlasSync: vi.fn(atlasSyncUnavailable),
    prepareNativeAtlasSyncReviewChild: vi.fn(atlasSyncUnavailable),
    completeNativeAtlasSyncReview: vi.fn(atlasSyncUnavailable),
    readNativeAtlasSyncReview: vi.fn(atlasSyncUnavailable),
    applyNativeAtlasSync: vi.fn(atlasSyncUnavailable),
    isProjectNativeActive: vi.fn(async () => true),
    supportsNativeModel: vi.fn(async () => true),
    readNativeWorkbenchPolicy: vi.fn(async () => 'discussion' as const),
    runNativeTurn: vi.fn(drive),
    runNativeChild: vi.fn(async (input: PiNativeChildInput, executeTool: PiNativeToolExecute) => {
      const result = await drive(input, executeTool);
      return result.status === 'completed'
        ? {
            status: 'completed' as const,
            content: result.content,
            committedRounds: result.committedRounds,
            stopReason: result.stopReason,
            nativeConversationId: `fixture:${input.childSessionId}`,
          }
        : result;
    }),
    runNativeCard: vi.fn(async () => {
      throw new Error('fixture card execution unavailable');
    }),
    sealCardRun: vi.fn(async () => {
      throw new Error('fixture card sealing unavailable');
    }),
    cancelCardRuns: vi.fn(async () => {
      throw new Error('fixture card cancellation unavailable');
    }),
    runNativeOneShot: vi.fn(async () => {
      throw new Error('fixture one-shot execution unavailable');
    }),
    cancelNativeRun: vi.fn(async () => {
      throw new Error('fixture durable cancellation unavailable');
    }),
    recordExternalTurn: vi.fn(async () => ({ nativeEntryId: randomUUID() })),
  };
}

/** Node-domain fixture: scripted model output, native phase observations and callbacks. */
export function scriptedNativeLoop(
  generate: GenerateFn,
  projectPath = '.',
  signal = new AbortController().signal,
): CreateNativeAgentLoopSession {
  return async () => ({
    loop: (args) => async (input) => {
      const messages: SessionMessage[] = [
        { id: randomUUID(), role: 'user', content: input.userPrompt, createdAt: 0 },
      ];
      let consecutiveErrorRounds = 0;
      for (let rounds = 1; ; rounds += 1) {
        signal.throwIfAborted();
        const messageId = randomUUID();
        const response = await generate(
          [...args.stablePrefix, ...(input.priorMessages ?? []), ...messages],
          args.systemPrompt,
          [...args.tools],
          signal,
          {
            modelRef: args.modelRef,
            thinking: args.thinking,
            fallbacks: args.fallbacks,
            onDelta: (d) => {
              if (d.type === 'text' || d.type === 'reasoning')
                args.onDelta?.({ messageId, channel: d.type, delta: d.delta });
            },
            onFallback: args.onFallback,
          },
        );
        signal.throwIfAborted();
        const calls = response.toolCalls ?? [];
        messages.push({
          id: messageId,
          role: 'assistant',
          content: response.content,
          toolCalls: calls,
          createdAt: 0,
        });
        let allErrors = calls.length > 0;
        for (const call of calls) {
          const tool = args.tools.find((item) => item.id === call.name);
          let output: string;
          let metadata: import('../src/types').ToolResult['metadata'];
          try {
            const result = tool
              ? await tool.execute(JSON.parse(call.arguments), {
                  sessionId: 'native-node-fixture',
                  projectPath,
                  abort: signal,
                })
              : { output: `Error: tool not found: ${call.name}` };
            output = result.output;
            metadata = 'metadata' in result ? result.metadata : undefined;
          } catch (error) {
            output = `Error: ${error instanceof Error ? error.message : String(error)}`;
          }
          allErrors &&= output.startsWith('Error:');
          messages.push({
            id: randomUUID(),
            role: 'tool',
            content: output,
            toolResults: [{ toolCallId: call.id, toolName: call.name, output, metadata }],
            createdAt: 0,
          });
          args.onToolCall?.({
            nodeId: 'draft-writer-agent',
            toolName: call.name,
            inputSummary: call.arguments,
            resultCount: output.length,
            status: output.startsWith('Error:') ? 'error' : 'ok',
          });
        }
        consecutiveErrorRounds = allErrors ? consecutiveErrorRounds + 1 : 0;
        signal.throwIfAborted();
        if (consecutiveErrorRounds >= 3)
          return { status: 'consecutive_errors', content: response.content, messages, rounds };
        if (!calls.length || response.content.includes(args.stopMarker))
          return {
            status: response.content.includes(args.stopMarker) ? 'stopped' : 'turn_end',
            content: response.content,
            messages,
            rounds,
            terminal: {
              status: ['length', 'max_tokens', 'incomplete'].includes(response.finishReason)
                ? 'stopped'
                : 'completed',
              ...(['length', 'max_tokens', 'incomplete'].includes(response.finishReason)
                ? { reason: 'output-limit' as const }
                : {}),
              content: response.content,
              committedRounds: rounds,
              providerStopReason: response.finishReason,
            },
          };
      }
    },
  });
}

interface GatewayPolicyFixtureInput {
  sessionId: string;
  projectPath: string;
  messages: SessionMessage[];
  systemPrompt: string;
  tools: ToolDefinition[];
  maxSteps: number;
  generate: (
    ...args: [SessionMessage[], string, ToolDefinition[], AbortSignal, unknown?, unknown?]
  ) => Promise<GenerateResult>;
  onMessage?: (message: SessionMessage) => void;
  abort: AbortSignal;
  permissionMode?: 'readonly' | 'suggest' | 'auto';
  skillExecutor?: ToolContext['skillExecutor'];
  questionChannel?: ToolContext['questionChannel'];
  creationMode?: boolean;
  behaviorMode?: 'normal' | 'plan' | 'discuss';
}

/** Drives bounded policy examples through the shared gateway, without the retired engine. */
export async function runGatewayPolicyFixture(
  opts: GatewayPolicyFixtureInput,
): Promise<SessionMessage[]> {
  const history = [...opts.messages];
  const produced: SessionMessage[] = [];
  const emit = (message: SessionMessage) => {
    history.push(message);
    produced.push(message);
    opts.onMessage?.(message);
  };
  for (let step = 0; step < opts.maxSteps; step += 1) {
    const layers = resolveActiveSkillLayers(history);
    const skill = await resolveLatestActiveSkillMetadata(
      { sessionId: opts.sessionId, skillExecutor: opts.skillExecutor },
      readLatestActiveSkillMetadata(history),
    );
    const underlyingMethodologyKind =
      skill?.kind !== 'methodology' ? layers.methodology?.skill.kind : undefined;
    const underlyingMethodologyProduces =
      skill?.kind !== 'methodology' ? layers.methodology?.skill.produces : undefined;
    const visibleTools = filterToolsForPolicy({
      tools: opts.tools,
      sessionMode: opts.permissionMode,
      activeSkillAllowedTools: skill?.allowedTools,
      activeSkillPermission: skill?.permission,
      activeSkillKind: skill?.kind,
      underlyingMethodologyKind,
      creationMode: opts.creationMode,
    });
    const response = await opts.generate(history, opts.systemPrompt, visibleTools, opts.abort);
    const messageId = randomUUID();
    const calls = response.toolCalls ?? [];
    emit({
      id: messageId,
      role: 'assistant',
      content: response.content,
      toolCalls: calls,
      createdAt: 0,
      ...(response.modelRef ? { generatedBy: response.modelRef } : {}),
    });
    if (!calls.length) break;
    const pending = opts.questionChannel?.hasPending?.(opts.sessionId) ?? false;
    let terminal = false;
    for (const [callIndex, call] of calls.entries()) {
      const dispatched = await executeModelToolCall({
        call,
        ctx: {
          sessionId: opts.sessionId,
          projectPath: opts.projectPath,
          abort: opts.abort,
          skillExecutor: opts.skillExecutor,
          questionChannel: opts.questionChannel,
        },
        visibleTools,
        sessionMode: opts.permissionMode,
        activeSkill: {
          allowedTools: skill?.allowedTools,
          permission: skill?.permission,
          kind: skill?.kind,
          produces: skill?.produces,
          underlyingMethodologyKind,
          underlyingMethodologyProduces,
        },
        methodology: {
          pendingQuestionAtDispatch: pending,
          batchHasAskAuthor: calls.some((item) => item.name === 'ask_author'),
          historyHasUnansweredAskAuthor: hasUnansweredAskAuthor(history),
          answeredAskAuthorCount: countAnsweredAskAuthors(history),
        },
        sessionId: opts.sessionId,
        sourceMessageId: messageId,
        callIndex,
      });
      emit(dispatched);
      terminal ||= (dispatched as { _terminal?: boolean })._terminal === true;
    }
    if (opts.abort.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    if (terminal) break;
  }
  return produced;
}
