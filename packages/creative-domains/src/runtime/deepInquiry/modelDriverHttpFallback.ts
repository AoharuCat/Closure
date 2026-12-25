import path from 'node:path';
import type {
  EffectiveRatingTrack,
  GenerateFallbackEntry,
  ModelConfig,
  ModelRef,
  ModelRetryStatusEvent,
  ResolvedModel,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type {
  L5GenerateTextFn,
  L5GenerateTextStreamFn,
} from '@closure/shell-core/core/l5CreativePorts';
import type {
  isEnhancedSafetyRefusalSignal,
  resolveEnhancedSafetyFallbackModelRef,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSafetyFallback';
import type { runWithModelRetryObserver } from '@closure/shell-core/model/modelRetryContext';
import { shouldAttachInquiryCacheControl } from '../deepInquiryKvHelpers';
import { isProjectLocalOnly } from '@closure/storage-engine/sync/projectLocalOnlyPolicy';
import { withNonAcpLlmConcurrencyLimit } from './multiOpenConcurrency';

export interface DeepInquiryHttpGatewayDeps {
  readonly handleGenerateText: L5GenerateTextFn;
  readonly handleGenerateTextStream: L5GenerateTextStreamFn;
  readonly isEnhancedSafetyRefusalSignal?: typeof isEnhancedSafetyRefusalSignal;
  readonly resolveEnhancedSafetyFallbackModelRef?: typeof resolveEnhancedSafetyFallbackModelRef;
  readonly runWithModelRetryObserver: typeof runWithModelRetryObserver;
}

const isReasoningTruncationError = (err: unknown): boolean =>
  /empty reply|cut at its length|spent on reasoning|reasoning-exhausted-max-tokens/i.test(
    err instanceof Error ? err.message : String(err),
  );

export async function runDeepInquiryHttpWithFallbacks(params: {
  readonly projectPath: string;
  readonly role: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
  readonly onDelta?: (deltaText: string) => void;
  readonly onRetry?: (event: ModelRetryStatusEvent) => void;
  readonly retryTargetId?: string;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly targetChapterId?: string;
  readonly ref: ModelRef;
  readonly resolved: ResolvedModel;
  readonly fallbacks?: readonly GenerateFallbackEntry[];
  readonly config: ModelConfig;
  readonly effectiveMaxTokens: number;
  readonly modelHardCap: number;
  readonly conciseBudgetGuard: string;
  readonly deps: DeepInquiryHttpGatewayDeps;
}): Promise<{ readonly response: TextGenerationResponse; readonly text: string }> {
  const invokeOnce = async (
    maxTokensForAttempt: number,
    addConciseGuard: boolean,
    overrideRef?: ModelRef,
  ): Promise<{ readonly response: TextGenerationResponse; readonly text: string }> => {
    const useRef = overrideRef ?? params.ref;
    const useModelId = overrideRef?.modelId || params.resolved.modelId || 'default';
    const trimmedSys = params.systemPrompt.trim();
    const systemText = addConciseGuard
      ? `${trimmedSys ? `${trimmedSys}\n\n` : ''}${params.conciseBudgetGuard}`
      : trimmedSys;
    const attemptPayload = {
      ref: useRef,
      ...(!overrideRef && params.fallbacks && params.fallbacks.length > 0
        ? { fallbacks: [...params.fallbacks] }
        : {}),
      request: {
        model: useModelId,
        messages: [
          ...(systemText ? [{ role: 'system' as const, content: systemText }] : []),
          { role: 'user' as const, content: params.userPrompt },
        ],
        maxTokens: maxTokensForAttempt,
        temperature: params.temperature ?? 0.3,
        lane: 'background' as const,
        ...(shouldAttachInquiryCacheControl(systemText) ? { cacheControl: true } : {}),
      },
    };
    const tavernOpts = params.projectPath
      ? {
          projectPath: path.resolve(params.projectPath),
          scene: 'deep_inquiry' as const,
          roleId: params.role,
          ...(params.targetChapterId ? { targetChapterId: params.targetChapterId } : {}),
          sceneContext: {
            userInput: params.userPrompt.slice(0, 2000),
            sceneOutline: params.systemPrompt.slice(0, 1500),
          },
        }
      : undefined;
    let streamed = '';
    const runGatewayCall = () =>
      params.onDelta
        ? params.deps.handleGenerateTextStream(
            attemptPayload,
            params.signal,
            (delta) => {
              if (delta.type === 'text' && delta.delta) {
                streamed += delta.delta;
                params.onDelta?.(delta.delta);
              }
            },
            undefined,
            undefined,
            tavernOpts,
          )
        : params.deps.handleGenerateText(
            attemptPayload,
            params.signal,
            undefined,
            undefined,
            tavernOpts,
          );
    const response = params.onRetry
      ? await params.deps.runWithModelRetryObserver(
          { scope: 'deep-inquiry', targetId: params.retryTargetId, onRetry: params.onRetry },
          runGatewayCall,
        )
      : await runGatewayCall();
    const text = (response.text || streamed).trim();
    if (!text) throw new Error('empty reply from upstream model gateway (spent on reasoning)');
    return { response, text };
  };

  return await withNonAcpLlmConcurrencyLimit(async () => {
    try {
      const first = await invokeOnce(params.effectiveMaxTokens, false);
      if (params.deps.isEnhancedSafetyRefusalSignal?.(first.response)) {
        const fbRef = params.deps.resolveEnhancedSafetyFallbackModelRef?.(
          params.ref,
          params.config,
          params.effectiveRatingTrack,
          { localOnly: isProjectLocalOnly(params.projectPath) },
        );
        if (fbRef) return await invokeOnce(params.effectiveMaxTokens, false, fbRef);
      }
      return first;
    } catch (err) {
      if (!params.signal?.aborted && params.deps.isEnhancedSafetyRefusalSignal?.(err)) {
        const fbRef = params.deps.resolveEnhancedSafetyFallbackModelRef?.(
          params.ref,
          params.config,
          params.effectiveRatingTrack,
          { localOnly: isProjectLocalOnly(params.projectPath) },
        );
        if (fbRef) return await invokeOnce(params.effectiveMaxTokens, false, fbRef);
        throw err;
      }
      if (params.signal?.aborted || !isReasoningTruncationError(err)) throw err;
      return await invokeOnce(
        Math.min(params.modelHardCap, Math.max(params.effectiveMaxTokens + 8192, 24576)),
        true,
      );
    }
  }, params.signal);
}
