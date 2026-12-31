import { addMessage, truncateSessionFromMessage } from '../../agent/session';
import {
  buildSlashIntentAugmentation,
  parseDeepInquirySlashIntent,
} from '../../inquiry/proposalDetector';
import type { SessionMessage, SessionState } from '../../types';
import { isRealUserTurnBoundary } from '../activeSkillState';
import { extractLeadingSteeringPrefix } from './eventsAndGuards';
import { createUserMessage, renderAttachmentsIntoContent } from './messagesAndAttachments';
import type { StreamMessageInput } from './types/sessionInputTypes';

export interface ResolvedDialogueUserTurn {
  readonly baseInputContent: string;
  readonly isRetryOfFailedTurn: boolean;
  readonly isMidTurnRetryContinuation: boolean;
  readonly hasSkillPreloadAfterLastUser: boolean;
  readonly activeTargetUserIndex: number;
  readonly activeTargetUserMsg: SessionMessage | undefined;
  readonly effectiveTurnStartIndex: number;
  readonly userMsg: SessionMessage;
  readonly effectiveBaseUserContent: string;
  readonly effectiveUserImages: SessionMessage['images'];
  readonly turnAnchorMessageId: string | undefined;
}

export function resolveDialogueTurnRetryAndUserMessage(
  session: SessionState,
  input: StreamMessageInput,
): ResolvedDialogueUserTurn {
  if (input.resumeTurn?.mode === 'rerun') {
    let rerunTargetIdx = -1;
    if (input.resumeTurn.targetUserMessageId) {
      for (let i = session.messages.length - 1; i >= 0; i -= 1) {
        const m = session.messages[i]!;
        if (isRealUserTurnBoundary(m) && m.id === input.resumeTurn.targetUserMessageId) {
          rerunTargetIdx = i;
          break;
        }
      }
    }
    if (rerunTargetIdx < 0) {
      for (let i = session.messages.length - 1; i >= 0; i -= 1) {
        const m = session.messages[i]!;
        if (isRealUserTurnBoundary(m)) {
          rerunTargetIdx = i;
          break;
        }
      }
    }
    if (rerunTargetIdx >= 0 && rerunTargetIdx < session.messages.length - 1) {
      const tailAfterTarget = session.messages.slice(rerunTargetIdx + 1);
      const hasToolSideEffects = tailAfterTarget.some(
        (m) =>
          m.role === 'tool' ||
          (m.toolCalls && m.toolCalls.length > 0) ||
          (m.toolResults && m.toolResults.length > 0),
      );
      if (!hasToolSideEffects) {
        truncateSessionFromMessage(input.sessionId, tailAfterTarget[0]!.id);
      }
    }
  }

  const turnStartIndex = session.messages.length;
  const previous = session.messages.at(-1);
  const { steeringPrefix, remainder: baseInputContent } = extractLeadingSteeringPrefix(
    input.content,
  );
  const withSteeringPrefix = (text: string): string =>
    steeringPrefix ? (text ? `${steeringPrefix}\n\n${text}` : steeringPrefix) : text;
  const reuseAuthorMessage =
    input.recoveredAuthorQuestion !== undefined &&
    previous?.role === 'user' &&
    (previous.content === input.content ||
      (steeringPrefix !== undefined && previous.content === baseInputContent)) &&
    previous.nativeRecovery !== undefined &&
    JSON.stringify(previous.nativeRecovery.reference) ===
      JSON.stringify(input.recoveredAuthorQuestion);
  const renderedInputContent = renderAttachmentsIntoContent(input.content, input.attachments);
  const renderedBaseInputContent =
    steeringPrefix !== undefined
      ? renderAttachmentsIntoContent(baseInputContent, input.attachments)
      : renderedInputContent;

  let explicitTargetUserIndex = -1;
  if (input.resumeTurn?.targetUserMessageId) {
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const m = session.messages[i]!;
      if (isRealUserTurnBoundary(m) && m.id === input.resumeTurn.targetUserMessageId) {
        explicitTargetUserIndex = i;
        break;
      }
    }
  }
  let lastRealUserIndex = -1;
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const m = session.messages[i]!;
    if (isRealUserTurnBoundary(m)) {
      lastRealUserIndex = i;
      break;
    }
  }
  const lastRealUserMsg = lastRealUserIndex >= 0 ? session.messages[lastRealUserIndex] : undefined;
  const activeTargetUserIndex =
    explicitTargetUserIndex >= 0 ? explicitTargetUserIndex : lastRealUserIndex;
  const activeTargetUserMsg =
    activeTargetUserIndex >= 0 ? session.messages[activeTargetUserIndex] : undefined;

  const isExplicitContinue =
    input.resumeTurn?.mode === 'continue' &&
    !reuseAuthorMessage &&
    activeTargetUserMsg !== undefined &&
    (session.status === 'error' ||
      session.status === 'interrupted' ||
      session.status === 'aborted' ||
      activeTargetUserIndex === session.messages.length - 1);
  const isExplicitRerun =
    input.resumeTurn?.mode === 'rerun' && !reuseAuthorMessage && activeTargetUserMsg !== undefined;
  const isHeuristicRetry =
    input.resumeTurn === undefined &&
    !reuseAuthorMessage &&
    input.messageKind === undefined &&
    input.recoveredAuthorQuestion === undefined &&
    input.childRoundTarget === undefined &&
    lastRealUserMsg !== undefined &&
    (lastRealUserMsg.content === renderedInputContent ||
      lastRealUserMsg.content === input.content ||
      (steeringPrefix !== undefined &&
        (lastRealUserMsg.content === renderedBaseInputContent ||
          lastRealUserMsg.content === baseInputContent))) &&
    (session.status === 'error' ||
      session.status === 'interrupted' ||
      lastRealUserIndex === session.messages.length - 1);

  const isRetryOfFailedTurn = isExplicitContinue || isExplicitRerun || isHeuristicRetry;
  const afterLastUser =
    (isExplicitContinue || isHeuristicRetry) && activeTargetUserIndex >= 0
      ? session.messages.slice(activeTargetUserIndex + 1)
      : [];
  const hasSkillPreloadAfterLastUser = afterLastUser.some(
    (m) => m.role === 'tool' && m.toolResults?.some((tr) => tr.toolName === 'load_skill'),
  );
  const committedNativeAfterLastUser = afterLastUser.filter(
    (m) =>
      (m.role === 'assistant' || m.role === 'tool') &&
      m.kind !== 'aborted_partial' &&
      m.nativeEntryId !== undefined,
  );
  const lastAbortedPartialMsg = isExplicitContinue
    ? [...afterLastUser]
        .reverse()
        .find(
          (m) =>
            m.role === 'assistant' && m.kind === 'aborted_partial' && m.content.trim().length > 0,
        )
    : undefined;
  const isMidTurnRetryContinuation =
    (isExplicitContinue || isHeuristicRetry) && committedNativeAfterLastUser.length > 0;
  let lastAskAuthorOutput: string | undefined;
  if (isMidTurnRetryContinuation) {
    for (let i = committedNativeAfterLastUser.length - 1; i >= 0; i -= 1) {
      const m = committedNativeAfterLastUser[i]!;
      if (m.role === 'tool') {
        const askRes = m.toolResults?.find(
          (tr) =>
            tr.toolName === 'ask_author' &&
            typeof tr.output === 'string' &&
            tr.output.trim().length > 0,
        );
        if (askRes) {
          lastAskAuthorOutput = askRes.output.trim();
          break;
        }
      }
    }
  }
  const partialTailInstruction = lastAbortedPartialMsg
    ? `\n\n<aborted_partial_output>\n${lastAbortedPartialMsg.content}\n</aborted_partial_output>\n上一轮回复在输出上述半截内容时被暂停或中断；请直接衔接上述已输出内容继续完成回复或执行下一步工具调用，不要从头重复已输出段落。`
    : '';
  const retryContinuationBase =
    (lastAskAuthorOutput
      ? `Continue from where you left off. 上一轮在作者回答 ask_author（${lastAskAuthorOutput}）后因错误中断；请直接基于该回答继续推进，不要重头复述初始问题或重复已经问过的 ask_author。`
      : 'Continue from where you left off. Execute the next step using the appropriate tool.') +
    partialTailInstruction;
  const effectiveTurnStartIndex = isRetryOfFailedTurn
    ? Math.max(0, turnStartIndex - 1)
    : turnStartIndex;
  const userMsg = reuseAuthorMessage
    ? previous
    : createUserMessage(input.content, input.attachments, input.messageKind, session.projectPath);
  const slashInquiry =
    !reuseAuthorMessage && !isRetryOfFailedTurn && input.messageKind === undefined
      ? parseDeepInquirySlashIntent(baseInputContent)
      : undefined;
  const effectiveBaseUserContent = (() => {
    if (reuseAuthorMessage) return withSteeringPrefix(previous.content);
    if (isMidTurnRetryContinuation) return withSteeringPrefix(retryContinuationBase);
    if (isExplicitContinue && activeTargetUserMsg) {
      return withSteeringPrefix(
        lastAbortedPartialMsg
          ? `${activeTargetUserMsg.content}${partialTailInstruction}`
          : activeTargetUserMsg.content,
      );
    }
    if (isExplicitRerun && activeTargetUserMsg) {
      return baseInputContent.trim().length > 0
        ? withSteeringPrefix(renderedBaseInputContent)
        : withSteeringPrefix(activeTargetUserMsg.content);
    }
    if (isHeuristicRetry && activeTargetUserMsg)
      return withSteeringPrefix(activeTargetUserMsg.content);
    return slashInquiry
      ? `${userMsg.content}${buildSlashIntentAugmentation(slashInquiry)}`
      : userMsg.content;
  })();
  const effectiveUserImages = isMidTurnRetryContinuation
    ? undefined
    : (userMsg.images ?? (isRetryOfFailedTurn ? activeTargetUserMsg?.images : undefined));
  if (!reuseAuthorMessage && !isRetryOfFailedTurn) addMessage(input.sessionId, userMsg);
  const turnAnchorMessageId: string | undefined = isRetryOfFailedTurn
    ? session.messages.at(-1)?.id
    : userMsg.id;

  return {
    baseInputContent,
    isRetryOfFailedTurn,
    isMidTurnRetryContinuation,
    hasSkillPreloadAfterLastUser,
    activeTargetUserIndex,
    activeTargetUserMsg,
    effectiveTurnStartIndex,
    userMsg,
    effectiveBaseUserContent,
    effectiveUserImages,
    turnAnchorMessageId,
  };
}
