import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  screenSafetyRefusalFast,
  type GenerationUsage,
  type ResolvedModel,
  type TextGenerationRequest,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import { StreamInterruptedError, type GenerationDelta } from '@closure/model-protocols';
import {
  DEFAULT_AUTO_CONTINUATION_MAX_ROUNDS,
  DEFAULT_AUTO_CONTINUATION_MIN_CLEAN_CHARS,
  buildContinuationMessages,
  extractContinuationSuffix,
  sumGenerationUsage,
  type PiAutoContinuationOptions,
} from './piTextCarrierResilience';

export async function runPiAutoContinuationLoop(params: {
  readonly resolved: ResolvedModel;
  readonly request: TextGenerationRequest;
  readonly autoContinuation?: PiAutoContinuationOptions;
  readonly signal?: AbortSignal;
  readonly hasPreparation: boolean;
  readonly suppressNativeMessageCommit: boolean;
  readonly nativeOnMessage?: (message: AssistantMessage) => void;
  readonly onDelta?: (delta: GenerationDelta) => void;
  readonly classifyFailureKind: (error: unknown) => string;
  readonly notifyMessage: (
    observer: ((msg: AssistantMessage) => void) | undefined,
    msg: AssistantMessage,
  ) => void;
  readonly notifyDelta: (
    observer: ((delta: GenerationDelta) => void) | undefined,
    delta: GenerationDelta,
  ) => void;
  readonly executeBasePass: (
    onMessageOverride?: (msg: AssistantMessage) => void,
  ) => Promise<TextGenerationResponse>;
  readonly executeContinuationRound: (
    contRequest: TextGenerationRequest,
  ) => Promise<TextGenerationResponse>;
}): Promise<TextGenerationResponse> {
  const {
    resolved,
    request,
    autoContinuation,
    signal,
    hasPreparation,
    suppressNativeMessageCommit,
    nativeOnMessage,
    onDelta,
    classifyFailureKind,
    notifyMessage,
    notifyDelta,
    executeBasePass,
    executeContinuationRound,
  } = params;

  const continuationEnabled =
    autoContinuation?.enabled ??
    (!hasPreparation && (!request.tools || request.tools.length === 0));
  const rawMaxCont = autoContinuation?.maxRounds;
  const maxContinuationRounds = Math.max(
    0,
    Math.min(
      4,
      typeof rawMaxCont === 'number' && Number.isFinite(rawMaxCont)
        ? Math.trunc(rawMaxCont)
        : DEFAULT_AUTO_CONTINUATION_MAX_ROUNDS,
    ),
  );
  const rawMinClean = autoContinuation?.minCleanChars;
  const minCleanChars =
    typeof rawMinClean === 'number' && Number.isFinite(rawMinClean) && rawMinClean >= 0
      ? Math.trunc(rawMinClean)
      : DEFAULT_AUTO_CONTINUATION_MIN_CLEAN_CHARS;

  if (!continuationEnabled || maxContinuationRounds === 0) return executeBasePass();

  let capturedBaseTerminal: AssistantMessage | undefined;
  const deferBaseNativeCommit = Boolean(nativeOnMessage && !suppressNativeMessageCommit);
  let baseResponse: TextGenerationResponse | undefined;
  let accumulatedText = '';
  let accumulatedReasoning = '';
  let accumulatedUsage: GenerationUsage | undefined;
  let needContinuation = false;

  try {
    baseResponse = await executeBasePass(
      deferBaseNativeCommit
        ? (msg) => {
            capturedBaseTerminal = msg;
          }
        : undefined,
    );
    accumulatedText = baseResponse.text;
    accumulatedReasoning = baseResponse.reasoning ?? '';
    accumulatedUsage = baseResponse.usage;
    needContinuation =
      baseResponse.finishReason === 'length' &&
      !baseResponse.toolCalls?.length &&
      accumulatedText.trim().length > 0 &&
      !screenSafetyRefusalFast({ outputText: accumulatedText }).matched;
  } catch (error) {
    if (
      !signal?.aborted &&
      error instanceof StreamInterruptedError &&
      !error.hadToolCalls &&
      error.accumulatedText.trim().length >= minCleanChars &&
      !screenSafetyRefusalFast({ outputText: error.accumulatedText }).matched
    ) {
      accumulatedText = error.accumulatedText;
      accumulatedReasoning = error.accumulatedReasoning ?? '';
      needContinuation = true;
    } else {
      if (deferBaseNativeCommit && capturedBaseTerminal)
        notifyMessage(nativeOnMessage, capturedBaseTerminal);
      throw error;
    }
  }

  if (!needContinuation) {
    if (deferBaseNativeCommit && capturedBaseTerminal)
      notifyMessage(nativeOnMessage, capturedBaseTerminal);
    return baseResponse!;
  }

  let finalFinishReason: TextGenerationResponse['finishReason'] =
    baseResponse?.finishReason ?? 'length';
  let finalModel = baseResponse?.model ?? resolved.modelId;

  for (let round = 0; round < maxContinuationRounds && needContinuation; round += 1) {
    if (signal?.aborted) break;
    const contRequest: TextGenerationRequest = {
      ...request,
      messages: buildContinuationMessages(request.messages, accumulatedText),
    };
    try {
      const next = await executeContinuationRound(contRequest);
      if (screenSafetyRefusalFast({ outputText: next.text }).matched) {
        needContinuation = false;
        break;
      }
      const novelSuffix = extractContinuationSuffix(accumulatedText, next.text);
      accumulatedText += novelSuffix;
      if (onDelta) {
        if (next.reasoning) notifyDelta(onDelta, { type: 'reasoning', delta: next.reasoning });
        if (novelSuffix) notifyDelta(onDelta, { type: 'text', delta: novelSuffix });
      }
      if (next.reasoning) {
        accumulatedReasoning = accumulatedReasoning
          ? `${accumulatedReasoning}\n${next.reasoning}`
          : next.reasoning;
      }
      accumulatedUsage = sumGenerationUsage(accumulatedUsage, next.usage);
      finalModel = next.model || finalModel;
      finalFinishReason = next.finishReason ?? 'stop';
      needContinuation = next.finishReason === 'length' && novelSuffix.trim().length > 0;
    } catch (contErr) {
      if (signal?.aborted || classifyFailureKind(contErr) === 'program') throw contErr;
      if (
        contErr instanceof StreamInterruptedError &&
        !contErr.hadToolCalls &&
        contErr.accumulatedText.trim().length > 0 &&
        !screenSafetyRefusalFast({ outputText: contErr.accumulatedText }).matched
      ) {
        const novelSuffix = extractContinuationSuffix(accumulatedText, contErr.accumulatedText);
        accumulatedText += novelSuffix;
        if (onDelta && novelSuffix) notifyDelta(onDelta, { type: 'text', delta: novelSuffix });
        if (contErr.accumulatedReasoning) {
          accumulatedReasoning = accumulatedReasoning
            ? `${accumulatedReasoning}\n${contErr.accumulatedReasoning}`
            : contErr.accumulatedReasoning;
        }
        finalFinishReason = 'length';
        needContinuation = round + 1 < maxContinuationRounds && novelSuffix.trim().length > 0;
      } else {
        break;
      }
    }
  }

  if (deferBaseNativeCommit && capturedBaseTerminal) {
    const mergedContent = [
      ...(accumulatedReasoning
        ? [{ type: 'thinking' as const, thinking: accumulatedReasoning }]
        : []),
      { type: 'text' as const, text: accumulatedText },
    ];
    notifyMessage(nativeOnMessage, {
      ...capturedBaseTerminal,
      content: mergedContent,
      stopReason: finalFinishReason === 'length' ? 'length' : 'stop',
    });
  }

  return {
    ...(baseResponse ?? {}),
    model: finalModel,
    text: accumulatedText,
    ...(accumulatedReasoning ? { reasoning: accumulatedReasoning } : {}),
    finishReason: finalFinishReason,
    ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
  };
}
