// Native one-shot routing requires a trusted project; physical dispatch lives in modelsGateway.
import type * as SC from '@closure/shared-contracts';
import { randomUUID } from 'node:crypto';
import { ProtocolNotImplementedError } from '@closure/model-protocols';
import { generationMessageSchema, piNativeUserContentSchema } from '@closure/shared-contracts';
import { resolveModel } from '../modelGateway/modelResolution';
import * as adapters from '../modelGateway/localOnlyAdapters';
import { getSenderWatchedProjectDir } from '@closure/shell-core/core/watchedProjectRegistry';
import { resolveProjectEffectiveRatingTrack } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getL3RuntimePorts } from '@closure/shell-core/core/l3RuntimePorts';
import { getLogger } from '@closure/shell-core/logger';
import { apiDefaultsForProtocol } from './apiGenerationDefaults';
import {
  dispatchDirectChatgptPlanAttempt,
  type ChatgptPlanBindingRef,
} from './directChatgptPlanAttempt';
import {
  buildDirectChatgptRecap,
  buildUnifiedWireMessages,
  composeUnifiedSystemPrompt,
  isAbortErrorLike,
  isNativeCarrierProtocol,
  resolveTaskSlotWithFallbacks,
  stripUndef,
  type UnifiedSlotOneShotParams,
} from './slotOneShotSupport';
export {
  composeUnifiedSystemPrompt,
  dispatchDirectChatgptPlanAttempt,
  isNativeCarrierProtocol,
  resolveTaskSlotWithFallbacks,
};
export type { ChatgptPlanBindingRef, UnifiedSlotOneShotParams };
type P = SC.NativeDialoguePorts;
let portsForTest: P | undefined;
export function __setNativeRoutingPortsForTest(next: P | undefined): void {
  portsForTest = next;
}
const ports = (): P => {
  if (portsForTest) return portsForTest;
  const registered = getL3RuntimePorts().nativeDialoguePorts;
  if (!registered) {
    throw new Error('core-port-unregistered:l3RuntimePorts.nativeDialoguePorts');
  }
  return registered;
};
const captureNativeOperationForAuthor = (input: {
  readonly projectPath: string;
  readonly roles: Readonly<Record<string, SC.PiNativeOperationRoleConfig>>;
  readonly runPlan?: { readonly planId: string };
  readonly authorIntake?: true;
}): SC.PiNativeOperationCapture => {
  const fn = getL3RuntimePorts().captureNativeOperationForAuthor;
  if (typeof fn !== 'function') {
    throw new Error('core-port-unregistered:l3RuntimePorts.captureNativeOperationForAuthor');
  }
  return fn(input);
};
const requirePort = <K extends keyof P>(k: K, err: string): NonNullable<P[K]> => {
  const port = ports()[k];
  if (port === undefined) throw new Error(err);
  return port as NonNullable<P[K]>;
};
const fwd =
  <K extends keyof P>(k: K, err = 'native-operation-unavailable') =>
  (input: Parameters<NonNullable<P[K]>>[0]): ReturnType<NonNullable<P[K]>> =>
    (requirePort(k, err) as (arg: unknown) => unknown)(input) as ReturnType<NonNullable<P[K]>>;
const u = (s: string) => `native-${s}-unavailable`;

export const runRoutedNativeOperationTool: NonNullable<P['runNativeOperationTool']> = (i, exec) =>
  requirePort('runNativeOperationTool', u('operation-tool'))(i, exec);
export const readRoutedNativeOperationSourceReceipts = fwd(
  'readNativeOperationSourceReceipts',
  u('operation-source-receipts'),
);
export const readRoutedNativeOperationSourceRevisions = fwd(
  'readNativeOperationSourceRevisions',
  u('operation-source-revisions'),
);
export const captureRoutedNativeOperation: typeof captureNativeOperationForAuthor = (...args) =>
  captureNativeOperationForAuthor(...args);
export const runRoutedNativeSessionCompaction = fwd(
  'runNativeSessionCompaction',
  u('session-compaction'),
);
export const runRoutedNativeOperationRoot = fwd('runNativeOperationRoot');
export const readRoutedNativeOperationUsage = fwd('readNativeOperationUsage', u('operation-usage'));
export const readRoutedNativeOperationFamilyUsage = fwd(
  'readNativeOperationFamilyUsage',
  u('operation-usage'),
);
export const runRoutedNativeOperationOneShot = fwd('runNativeOperationOneShot');
export const readRoutedNativeOperation = fwd('readNativeOperation');
export const cancelRoutedNativeOperation = fwd('cancelNativeOperation');
export const runRoutedNativePreparationOneShot = fwd(
  'runNativePreparationOneShot',
  u('preparation'),
);
export const runRoutedNativeVisionOneShot = fwd('runNativeVisionOneShot', u('vision'));

export const mapThinkingControlToNative = (
  thinking: SC.ThinkingControl | undefined,
): SC.PiNativeThinkingLevel | undefined =>
  thinking === undefined || thinking.level === 'custom' ? undefined : thinking.level;

/** Extract an ordered tools-free request; the final user message is the current input. */
export function extractOneShotPayload(request: SC.TextGenerationRequest):
  | {
      system: string | undefined;
      history: SC.PiNativeHistoryMessage[];
      user: SC.PiNativeOneShotInput['userContent'];
    }
  | undefined {
  let system: string | undefined;
  const history: SC.PiNativeHistoryMessage[] = [];
  let lastUser: SC.PiNativeOneShotInput['userContent'] | undefined;
  const commit = (): void => {
    if (lastUser !== undefined) history.push({ role: 'user', content: lastUser });
    lastUser = undefined;
  };
  for (const candidate of request.messages as readonly SC.GenerationMessage[]) {
    if (candidate.role === 'user' && Array.isArray(candidate.content)) {
      const parts = candidate.content.map((part) => {
        const ptr = part as {
          type?: unknown;
          image?: { path?: unknown; b64hash?: unknown; expectedBytes?: unknown };
        };
        return ptr.type === 'image' && typeof ptr.image?.path === 'string'
          ? stripUndef({
              type: 'image-reference',
              path: ptr.image.path,
              sha256: ptr.image.b64hash,
              expectedBytes: ptr.image.expectedBytes,
            })
          : part;
      });
      const content = piNativeUserContentSchema.safeParse(parts);
      if (!content.success) return undefined;
      commit();
      lastUser = content.data;
      continue;
    }
    const parsed = generationMessageSchema.safeParse(candidate);
    if (!parsed.success) return undefined;
    const m = parsed.data;
    if (m.role === 'system') {
      if (system !== undefined || typeof m.content !== 'string') return undefined;
      system = m.content;
    } else if (m.role === 'user') {
      if (typeof m.content !== 'string' && !Array.isArray(m.content)) return undefined;
      commit();
      lastUser = m.content;
    } else if (m.role === 'assistant') {
      if (typeof m.content !== 'string') return undefined;
      commit();
      history.push(
        stripUndef({
          role: 'assistant' as const,
          content: m.content,
          reasoning: m.reasoning_content,
          reasoningSignature: m.reasoningSignature,
          toolCalls: m.toolCalls,
        }),
      );
    } else return undefined;
  }
  return lastUser === undefined ? undefined : { system, history, user: lastUser };
}

export const deriveOneShotRequestId = (input: {
  source: string;
  invocationKey: string;
  attempt: number;
}): string =>
  `oneshot:${input.source}:${input.invocationKey}#${Number.isInteger(input.attempt) && input.attempt >= 1 ? input.attempt : 1}`;

/** Dispatch through native only; unsupported models refuse before provider I/O. */
export async function runRoutedNativeOneShot(params: {
  projectPath: string;
  source: string;
  invocationKey: string;
  attempt: number;
  modelRef: SC.ModelRef;
  system: string | undefined;
  history: readonly SC.PiNativeHistoryMessage[] | undefined;
  user: SC.PiNativeOneShotInput['userContent'];
  thinkingLevel?: SC.PiNativeThinkingLevel | undefined;
  fallbacks?: readonly SC.GenerateFallbackEntry[] | undefined;
  maxOutputTokens?: number | undefined;
  generation?: SC.PiNativeGenerationControls;
  apiDefaults?: SC.PiNativeApiDefaults;
  onGenerationDelta?: SC.PiNativeOneShotInput['onGenerationDelta'];
  onFallback?: SC.PiNativeOneShotInput['onFallback'];
  onDelta?: ((text: string) => void) | undefined;
  origin: SC.PiNativeOneShotInput['origin'];
  priorityHint?: 'P1' | 'P2' | undefined;
  runPlan?: { readonly planId: string } | undefined;
  targetChapterId?: string | undefined;
  effectiveRatingTrack?: SC.EffectiveRatingTrack | undefined;
  roleId?: string | undefined;
  sceneContext?:
    | Partial<import('@closure/shell-core/core/l3RuntimePorts').L3SceneGateContext>
    | undefined;
  tavernBypass?: boolean | undefined;
  abortSignal?: AbortSignal | undefined;
}): Promise<SC.PiNativeOneShotResult> {
  const resolved = adapters.oneShotModelFor(params.modelRef, params.projectPath, resolveModel);
  const resolvedRef = { keyId: resolved.keyId, modelId: resolved.modelId };
  const localFallbacks = adapters.localFallbacksForProject(params.projectPath, params.fallbacks);
  const defaults = apiDefaultsForProtocol(resolved.protocol, params.apiDefaults);
  const maxOutputTokens = params.maxOutputTokens ?? defaults.maxOutputTokens;
  const generation =
    params.generation === undefined && defaults.generation === undefined
      ? undefined
      : { ...defaults.generation, ...params.generation };
  const p = ports();
  if (
    !(await p.supportsExternalModel?.(resolvedRef)) &&
    !(await p.supportsNativeModel(resolvedRef))
  )
    throw new ProtocolNotImplementedError('pi one-shot: model-unsupported');
  const { projectPath, source, invocationKey, attempt } = params;
  const result = await p.runNativeOneShot(
    stripUndef({
      projectPath,
      source,
      invocationKey,
      attempt,
      systemPrompt: params.system,
      userContent: params.user,
      history: params.history?.length ? params.history : undefined,
      modelRef: resolvedRef,
      thinkingLevel: params.thinkingLevel,
      fallbacks: localFallbacks?.length ? localFallbacks : undefined,
      maxOutputTokens,
      generation,
      onGenerationDelta: params.onGenerationDelta,
      onFallback: params.onFallback,
      onDelta: params.onDelta,
      origin: params.origin,
      priorityHint: params.priorityHint,
      runPlan: params.runPlan,
      targetChapterId: params.targetChapterId,
      effectiveRatingTrack: params.effectiveRatingTrack,
      roleId: params.roleId,
      sceneContext: params.sceneContext,
      tavernBypass: params.tavernBypass,
      abort: params.abortSignal,
    }) as SC.PiNativeOneShotInput,
  );
  if (result.replayed)
    getLogger().debug({ projectPath, source, invocationKey, attempt }, 'native one-shot replay');
  return result;
}

export const oneShotResultToTextResponse = (
  result: SC.PiNativeOneShotResult,
): SC.TextGenerationResponse =>
  stripUndef({
    model: result.modelRef.modelId,
    text: result.content,
    reasoning: result.reasoning,
    reasoningSignature: result.reasoningSignature,
    finishReason: result.finishReason,
    usage: result.usage ? stripUndef({ ...result.usage }) : undefined,
  });

/** Renderer scope comes only from its registered sender/project association. */
export async function runRoutedHostContextOneShot(
  payload: {
    ref: SC.ModelRef;
    request: SC.TextGenerationRequest;
    fallbacks?: readonly SC.GenerateFallbackEntry[] | undefined;
    targetChapterId?: string | undefined;
    tavernBypass?: boolean | undefined;
  },
  senderId: number | undefined,
): Promise<SC.TextGenerationResponse> {
  const projectPath = senderId !== undefined ? getSenderWatchedProjectDir(senderId) : undefined;
  if (projectPath === undefined) {
    getLogger().warn({ senderId }, 'renderer one-shot unrouted: missing trusted project context');
    throw new Error(
      'renderer one-shot unrouted: no trusted sender/project host context (native gate active — refusing paid legacy dispatch)',
    );
  }
  const targetChapterId = payload.targetChapterId?.trim() || undefined;
  const effectiveRatingTrack = resolveProjectEffectiveRatingTrack(
    projectPath,
    targetChapterId ? { targetChapterId } : undefined,
  ).track;
  const req = payload.request;
  const extracted = extractOneShotPayload(req);
  if (extracted === undefined || (req.tools?.length ?? 0) > 0)
    throw new ProtocolNotImplementedError('pi one-shot: request-shape-unsupported');
  const inv = req.invocation?.invocationKey.length
    ? req.invocation
    : { invocationKey: `adhoc:renderer:${randomUUID()}`, attempt: 1 };
  const apiGen = stripUndef({
    responseMode: 'json' as const,
    temperature: req.temperature,
    cacheControl: req.cacheControl,
  });
  return oneShotResultToTextResponse(
    await runRoutedNativeOneShot({
      projectPath,
      source: 'renderer-generate',
      invocationKey: inv.invocationKey,
      attempt: inv.attempt,
      modelRef: payload.ref,
      ...extracted,
      thinkingLevel: mapThinkingControlToNative(req.thinking),
      fallbacks: payload.fallbacks,
      apiDefaults: stripUndef({ maxOutputTokens: req.maxTokens, generation: apiGen }),
      generation: req.thinking !== undefined ? { thinking: req.thinking } : undefined,
      origin: stripUndef({ sessionId: req.sessionId, lane: req.lane ?? 'dialogue' }),
      priorityHint: (req.lane ?? 'dialogue') === 'dialogue' ? 'P1' : 'P2',
      targetChapterId,
      effectiveRatingTrack,
      tavernBypass: payload.tavernBypass,
    }),
  );
}

/** Single-source all-protocol one-shot gateway (HTTP + ChatGPT Plan + CLI) with slot fallback and single-layer safety refusal fallback. */
export async function runUnifiedSlotOneShot(
  params: UnifiedSlotOneShotParams,
): Promise<SC.TextGenerationResponse> {
  params.abortSignal?.throwIfAborted();
  if (params.projectPath) {
    const { assertNotShowcaseSandboxBilling } = await import(
      '@closure/shell-core/core/showcaseExecutionPolicy'
    );
    assertNotShowcaseSandboxBilling({ projectPath: params.projectPath });
  }
  const [cfgMod, taskMod, sfMod] = await Promise.all([
    import('@closure/shell-core/config/modelConfigReaders'),
    import('@closure/shell-core/config/taskModelSlots'),
    import('./nativeEnhancedSafetyFallback'),
  ]);
  const config = cfgMod.readModelConfigFromDisk();
  const taskSlots = taskMod.readTaskModelSlots?.() ?? config.taskModels;
  const { target, localOnly } = adapters.resolveUnifiedLocalOnlyTarget(
    params,
    config,
    taskSlots,
    resolveModel,
  );
  const systemPrompt = composeUnifiedSystemPrompt(params);
  const messages = buildUnifiedWireMessages(systemPrompt, params.history, params.user);
  const dispatch = async (
    ref: SC.ModelRef,
    resolved: SC.ResolvedModel,
    thinking?: SC.ThinkingControl,
    httpFbs?: readonly SC.GenerateFallbackEntry[],
    suffix = '',
  ): Promise<SC.TextGenerationResponse> => {
    const ui =
      typeof params.user === 'string'
        ? params.user
        : params.user.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
    const sc = { ...(ui ? { userInput: ui.slice(0, 2000) } : {}), ...params.sceneContext };
    const roleId = params.roleId ?? params.taskType ?? params.source;
    const tavernBypass = params.tavern?.bypass === true ? true : undefined;
    if (!isNativeCarrierProtocol(resolved.protocol)) {
      const tavern = params.projectPath
        ? stripUndef({
            projectPath: params.projectPath,
            targetChapterId: params.targetChapterId,
            roleId,
            sceneContext: sc,
            bypass: tavernBypass,
          })
        : undefined;
      const req = stripUndef({
        model: resolved.modelId,
        messages,
        temperature: params.temperature,
        maxTokens: params.maxOutputTokens,
        thinking,
        lane: params.lane,
        taskType: params.taskType,
        sessionKey: params.sessionKey,
        cacheControl: params.cacheControl,
      });
      const fbList = httpFbs?.length ? [...httpFbs] : undefined;
      const handleGenerateText = getL3RuntimePorts().handleGenerateText;
      if (typeof handleGenerateText !== 'function') {
        throw new Error('core-port-unregistered:l3RuntimePorts.handleGenerateText');
      }
      return handleGenerateText(
        stripUndef({ ref, fallbacks: fbList, request: req }),
        params.abortSignal,
        params.onFallback,
        undefined,
        tavern,
        params.projectPath ? { projectPath: params.projectPath } : undefined,
      );
    }
    if (params.projectPath) {
      const generation = stripUndef({
        temperature: params.temperature,
        cacheControl: params.cacheControl,
        thinking,
      });
      const routed = await runRoutedNativeOneShot({
        projectPath: params.projectPath,
        source: params.source,
        invocationKey: `${params.invocationKey ?? `${params.source}:${randomUUID()}`}${suffix}`,
        attempt: 1,
        modelRef: ref,
        system: systemPrompt,
        history: params.history,
        user: params.user,
        thinkingLevel: mapThinkingControlToNative(thinking),
        apiDefaults: stripUndef({ maxOutputTokens: params.maxOutputTokens, generation }),
        onDelta: params.onDelta,
        origin: { lane: params.lane ?? 'background' },
        priorityHint: params.lane === 'dialogue' ? 'P1' : 'P2',
        runPlan: params.runPlan,
        targetChapterId: params.targetChapterId,
        effectiveRatingTrack: params.effectiveRatingTrack,
        roleId,
        sceneContext: sc,
        tavernBypass,
        abortSignal: params.abortSignal,
      });
      return { ...oneShotResultToTextResponse(routed), modelRef: routed.modelRef };
    }
    if (resolved.protocol !== 'openai-chatgpt')
      throw new ProtocolNotImplementedError('unified one-shot: cli-requires-project-context');
    return dispatchDirectChatgptPlanAttempt({
      ref,
      buildContext: () => ({
        context: stripUndef({
          systemPrompt,
          messages: [
            { role: 'user' as const, content: buildDirectChatgptRecap(messages), timestamp: 0 },
          ],
        }),
      }),
      onDelta: params.onDelta,
      abortSignal: params.abortSignal,
    });
  };
  const baseThinking = params.thinking ?? target.thinking;
  const fbs = adapters.localFallbacksForProject(params.projectPath, target.fallbacks ?? []) ?? [];
  const allHttp =
    !isNativeCarrierProtocol(target.resolved.protocol) &&
    fbs.every((fb) => {
      try {
        return !isNativeCarrierProtocol(resolveModel(fb.ref, config).protocol);
      } catch {
        return true;
      }
    });
  let lastRef = target.ref;
  const safetyFb = async (cur: SC.ModelRef): Promise<SC.TextGenerationResponse | undefined> => {
    if (params.safetyRefusalFallback === false) return undefined;
    const fb = adapters.safetyFallbackFor(
      cur,
      params.projectPath,
      config,
      localOnly,
      params.effectiveRatingTrack,
    );
    if (!fb) return undefined;
    const r = await dispatch(fb.ref, fb.resolved, undefined, undefined, ':sf');
    const failedIndex = [target.ref, ...fbs.map((e) => e.ref)].findIndex(
      (e) => e.keyId === cur.keyId && e.modelId === cur.modelId,
    );
    try {
      params.onFallback?.({
        from: cur,
        to: fb.ref,
        reason: 'safety:enhanced-safety-refusal',
        attempt: (failedIndex < 0 ? fbs.length : failedIndex) + 1,
      });
    } catch (err) {
      getLogger().warn({ err }, 'safety fallback event callback failed');
    }
    return {
      ...r,
      model: r.model || fb.ref.modelId,
      modelRef: r.modelRef ?? fb.ref,
      keyId: fb.ref.keyId,
      safetyFallbackUsed: true,
    };
  };
  const runChain = async (): Promise<SC.TextGenerationResponse> => {
    if (allHttp) return dispatch(target.ref, target.resolved, baseThinking, fbs);
    let lastErr: unknown;
    for (const [i, e] of [{ ref: target.ref, thinking: baseThinking }, ...fbs].entries()) {
      lastRef = e.ref;
      try {
        const res = i
          ? adapters.fallbackModelFor(e.ref, params.projectPath, config, i - 1, resolveModel)
          : target.resolved;
        return await dispatch(
          e.ref,
          res,
          e.thinking ?? baseThinking,
          undefined,
          i ? `:fb${i}` : '',
        );
      } catch (err) {
        if (isAbortErrorLike(err, params.abortSignal) || sfMod.isEnhancedSafetyRefusalSignal(err))
          throw err;
        lastErr = err;
      }
    }
    throw lastErr;
  };
  try {
    const primary = await runChain();
    return sfMod.isEnhancedSafetyRefusalSignal(primary)
      ? ((await safetyFb(primary.modelRef ?? lastRef)) ?? primary)
      : primary;
  } catch (err) {
    if (isAbortErrorLike(err, params.abortSignal) || !sfMod.isEnhancedSafetyRefusalSignal(err))
      throw err;
    return (await safetyFb(lastRef)) ?? Promise.reject(err);
  }
}
