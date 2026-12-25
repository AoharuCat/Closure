import { randomUUID } from 'node:crypto';
import type {
  ModelRef,
  NativeDialoguePorts,
  PiNativeOneShotInput,
  PiNativeThinkingLevel,
} from '@closure/shared-contracts';
import { stripProtocolPlaceholderTags } from '@closure/shared-contracts';
import type {
  ChildStreamEvent,
  ExplicitChildTerminal,
  SessionMessage,
  SessionState,
} from '../../types';

export async function runDirectNativeChildOneShot(input: {
  nativeDialogue: NativeDialoguePorts;
  childSession: SessionState;
  role: string;
  eventRole: string;
  source: 'subagent' | 'skill';
  spawnDepth: number;
  systemPrompt: string;
  userContent: string;
  modelRef: ModelRef;
  thinkingLevel?: PiNativeThinkingLevel;
  fallbacks?: PiNativeOneShotInput['fallbacks'];
  abort: AbortSignal;
  emitChildEvent?: (event: ChildStreamEvent) => void;
  childEmitDelta?: (data: {
    messageId: string;
    channel: 'text' | 'reasoning' | 'tool';
    delta: string;
  }) => void;
  childOnMessage?: (msg: SessionMessage) => void;
  onModelSelected?: (modelRef: ModelRef) => void;
  onTerminal?: (terminal: ExplicitChildTerminal) => void;
}): Promise<{ terminal: ExplicitChildTerminal; messages: SessionMessage[] }> {
  const {
    nativeDialogue,
    childSession,
    role,
    eventRole,
    source,
    spawnDepth,
    systemPrompt,
    userContent,
    modelRef,
    thinkingLevel,
    fallbacks,
    abort,
    emitChildEvent,
    childEmitDelta,
    childOnMessage,
    onModelSelected,
    onTerminal,
  } = input;
  const oneShotRes = await nativeDialogue.runNativeOneShot!({
    projectPath: childSession.projectPath,
    source: role,
    invocationKey: childSession.id,
    attempt: 1,
    systemPrompt,
    userContent,
    modelRef,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(fallbacks?.length ? { fallbacks } : {}),
    ...(childSession.parentId
      ? { origin: { sessionId: childSession.parentId, lane: 'dialogue' } }
      : {}),
    abort,
    onModelSelected: (m) => onModelSelected?.(m),
    onFallback: (event) => {
      emitChildEvent?.({
        source,
        role: eventRole,
        sessionId: childSession.id,
        depth: spawnDepth,
        event: { type: 'model-fallback', data: event },
      });
    },
    onGenerationDelta: (d) => {
      childEmitDelta?.({ messageId: childSession.id, channel: d.type, delta: d.delta });
    },
  });
  const sanitizedContent = stripProtocolPlaceholderTags(oneShotRes.content);
  const terminal: ExplicitChildTerminal = {
    status: 'completed',
    content: sanitizedContent,
    committedRounds: 1,
  };
  onTerminal?.(terminal);
  const assistantMsg: SessionMessage = {
    id: oneShotRes.nativeEntryId || randomUUID(),
    nativeEntryId: oneShotRes.nativeEntryId,
    role: 'assistant',
    content: sanitizedContent,
    createdAt: Date.now(),
    ...(oneShotRes.reasoning !== undefined ? { reasoning: oneShotRes.reasoning } : {}),
  };
  (childOnMessage ?? (() => {}))(assistantMsg);
  return { terminal, messages: [assistantMsg] };
}
