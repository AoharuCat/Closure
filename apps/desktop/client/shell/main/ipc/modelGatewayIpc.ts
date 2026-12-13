import {
  isAnyTavernTrackEnabled,
  isCliProtocol,
  isGoogleProtocol,
  resolveTavernBindingForTrack,
} from '@closure/shared-contracts';
import { randomUUID } from 'node:crypto';
import { registerGuardedIpc } from '../security/guardedIpc';
import type {
  GenerateEmbeddingPayload,
  GenerateImagePayload,
  GenerateTextPayload,
  GenerateFallbackEntry,
  EmbeddingResponse,
  ImageGenerationResponse,
  GenerationLane,
  GenerationMessage,
  ModelConfig,
  ModelFallbackSwitchEvent,
  ModelRef,
  ResolvedModel,
  RerankPayload,
  RerankResponse,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { generateTextPayloadSchema, generationLaneSchema } from '@closure/shared-contracts';
import { rerankPayloadSchema } from '@closure/shared-contracts/server';
import {
  ProtocolNotImplementedError,
  ProtocolCapabilityError,
  generateImage,
  generateEmbeddings,
  rerank,
  ProtocolTimeoutError,
  CircuitOpenError,
  FallbackChainExhaustedError,
} from '@closure/model-protocols';
import type { FallbackAttemptRecord, GenerationDelta } from '@closure/model-protocols';
import { notifyModelRetryEvent, runDirectGatewayRetry } from '../model/modelRetryContext';
export { _setGatewayRetryPolicyForTest } from '../model/modelRetryContext';
import type {
  TavernCarrierCallOptions,
  TavernStreamReplacedNotice,
} from '../runtime/tavernCompat/carrier';
import type { TavernDecisionRunner } from '../runtime/tavernCompat/compiler';
import {
  createDefaultTavernDecisionRunner,
  deriveSafeTavernProjectId,
  readProjectTavernBinding,
} from '../runtime/tavernCompat/store';
import { broadcastTavernEventToWindows } from '../runtime/tavernCompat/store/runtimeSupport';
import { getActiveTavernCompatRuntime } from './tavernCompatIpc';
import { readModelConfigFromDisk } from './configIpc';
import { resolveImageParts } from './agentImageParts';
import {
  acquireAttemptFor,
  releaseProbe,
  recordFailureFor,
  recordSuccessFor,
  BREAKER_COOLDOWN_MS,
  BREAKER_THRESHOLD,
  BREAKER_WINDOW_MS,
  type BreakerAttemptAcquisition,
  type BreakerFailureTransition,
} from './circuitBreaker';
import { getLogger } from '../logger';
import { runRoutedHostContextOneShot } from '../runtime/piDurable/nativeOneShotRouting';
import {
  isEnhancedSafetyRefusalSignal,
  resolveEnhancedSafetyFallbackModelRef,
} from '../runtime/piDurable/nativeEnhancedSafetyFallback';
import {
  classifyPiTextFailure as classifyGenerationFailure,
  generatePiTextAttempt,
  type PiTextCarrierContext,
} from '../runtime/piDurable/piTextCarrier';
import {
  assertNotShowcaseSandboxBilling,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
} from './showcaseExecutionPolicy';
import { createSsrfGuardedSystemFetch, resolveSystemFetch, systemFetch } from '../net/systemFetch';
import { detectActiveSystemProxyRoute } from '../tools/verifiedArtifactDownloader';
import {
  ModelResolutionError,
  enrichSlotAssignment,
  resolveDefaultNativeModelRef,
  resolveEmbeddingModel,
  resolveModel,
  resolveRerankModel,
  resolveSummaryModel,
} from '../runtime/modelGateway/modelResolution';

const logger = getLogger();

export {
  ModelResolutionError,
  enrichSlotAssignment,
  resolveDefaultNativeModelRef,
  resolveEmbeddingModel,
  resolveModel,
  resolveRerankModel,
  resolveSummaryModel,
};

export { isEnhancedSafetyRefusalSignal, resolveEnhancedSafetyFallbackModelRef };

/** Inline AI edit safety-refusal fallback hook (retries once on enhanced low-moderation model only). */
export async function runModelGenerateTextWithEnhancedFallback(
  parsed: GenerateTextPayload,
  senderId?: number,
  deps?: {
    readonly runOneShot?: typeof runRoutedHostContextOneShot;
    readonly readConfig?: () => Pick<ModelConfig, 'keys' | 'enhancedGeneration'>;
  },
): Promise<TextGenerationResponse> {
  const runOneShot = deps?.runOneShot ?? runRoutedHostContextOneShot;
  const resolveFallback = () => {
    const dir = resolveSenderWatchedProjectDirSafe(senderId);
    const ch = parsed.targetChapterId?.trim() || undefined;
    const track = dir
      ? resolveProjectEffectiveRatingTrack(dir, ch ? { targetChapterId: ch } : undefined).track
      : undefined;
    return resolveEnhancedSafetyFallbackModelRef(parsed.ref, deps?.readConfig?.(), track);
  };
  const runFallbackOnce = async (fallbackRef: ModelRef): Promise<TextGenerationResponse> => {
    const fallbackResponse = await runOneShot(
      {
        ...parsed,
        ref: fallbackRef,
        request: { ...parsed.request, model: fallbackRef.modelId },
      },
      senderId,
    );
    return {
      ...fallbackResponse,
      model: fallbackResponse.model || fallbackRef.modelId,
      modelRef: fallbackResponse.modelRef ?? {
        keyId: fallbackRef.keyId,
        modelId: fallbackRef.modelId,
      },
      keyId: fallbackRef.keyId,
      safetyFallbackUsed: true,
    };
  };
  try {
    const primary = await runOneShot(parsed, senderId);
    if (!isEnhancedSafetyRefusalSignal(primary)) return primary;
    const fallbackRef = resolveFallback();
    if (!fallbackRef) return primary;
    return await runFallbackOnce(fallbackRef);
  } catch (err) {
    if (!isEnhancedSafetyRefusalSignal(err)) throw err;
    const fallbackRef = resolveFallback();
    if (!fallbackRef) throw err;
    return await runFallbackOnce(fallbackRef);
  }
}

export function registerModelGatewayIpc() {
  // Validate renderer-supplied payloads at the IPC boundary. The shared
  // handleGenerate* fns below are also called by the agent with a trusted
  // shape, so validation lives here rather than in the handlers.
  // Text generation uses the trusted sender/project native route; only explicit
  // model safety refusals fall back when enhancedGeneration.safetyRefusalFallback is enabled.
  registerGuardedIpc('model:generate-text', {
    frame: 'main',
    handler: async (event, payload: GenerateTextPayload) => {
      assertNotShowcaseSandboxBilling({ event });
      const parsed = generateTextPayloadSchema.parse(payload);
      const senderId = event.sender?.id;
      return runModelGenerateTextWithEnhancedFallback(parsed, senderId);
    },
  });
  registerGuardedIpc('model:rerank', {
    frame: 'main',
    handler: async (event, payload: RerankPayload) => {
      assertNotShowcaseSandboxBilling({ event });
      return handleRerank(rerankPayloadSchema.parse(payload));
    },
  });
}

/**
 * dogfood R2 CR-34（#50 关严）：非流式 background 车道的硬总时长上限（ms）。流式路径
 * 自己的回落已有界（model-protocols 的 BACKGROUND_FALLBACK_TOTAL_TIMEOUT_MS），但无
 * onDelta 的 background 调用走 generateText——该路径除 maxTokens 护栏外没有任何时长
 * 界，死端点上会无限挂。同额 600s 在 IPC 缝镜像；model-protocols 那侧若动，此处同步。
 */
const BACKGROUND_NONSTREAM_CEILING_MS = 600_000;

/**
 * Compose `outer` with a hard `ms` ceiling（CR-34）——model-protocols 私有
 * signalWithTimeout 的镜像。刻意用手工 controller + setTimeout（而非 AbortSignal.timeout
 * + AbortSignal.any）：测试可用 fake timers 驱动上限；timer unref 保证不挂事件循环。
 * 调用方取消原样穿透（adopt outer.reason）；上限到点以 TimeoutError DOMException 中止。
 */
function signalWithCeiling(outer: AbortSignal | undefined, ms: number): AbortSignal {
  const controller = new AbortController();
  const fire = () => {
    controller.abort(
      new DOMException(
        'background non-streaming generation exceeded its total ceiling',
        'TimeoutError',
      ),
    );
  };
  const timer = setTimeout(fire, ms);
  (timer as { unref?: () => void }).unref?.();
  if (outer === undefined) return controller.signal;
  if (outer.aborted) {
    clearTimeout(timer);
    controller.abort(outer.reason);
    return controller.signal;
  }
  outer.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      controller.abort(outer.reason);
    },
    { once: true },
  );
  return controller.signal;
}

/**
 * dogfood R2 CR-35：`request.lane` 穿 IPC 信任边界（agent 缝以 `as any` 直通渲染端/
 * agent 侧 body），运行时会到枚举外值（陈旧/typo）。原实现里枚举外值会静默落 interactive
 * 语义（60s 首事件窗硬杀本应后台跑的任务）——这里 safeParse 归一：合法值直通、缺席保持
 * 缺席（= interactive 默认）、其余回落 undefined 并一次性 warn（可查但不刷屏）。
 */
let invalidLaneWarned = false;

function normalizeRequestLane(raw: unknown): GenerationLane | undefined {
  const parsed = generationLaneSchema.optional().safeParse(raw);
  if (parsed.success) return parsed.data;
  if (!invalidLaneWarned) {
    invalidLaneWarned = true;
    console.warn(
      `[model-gateway] request.lane=${JSON.stringify(raw) ?? String(raw)} is not a valid GenerationLane — treating as interactive (dialogue) lane`,
    );
  }
  return undefined;
}

/** 测试缝：重置 CR-35 的 warn-once 门（用例间独立断言日志次数）。 */
export function _resetLaneWarnForTest(): void {
  invalidLaneWarned = false;
}

// ── C3.2 W1：网关层熔断（per-(keyId, modelId)，design §1）──
//
// 状态机与进程内态归 circuitBreaker.ts（纯函数族 + 薄 Map 层）；本文件只做三件事：
// 回退环条目前置门（open → 跳条目）、直通快径前置门（open → 快败 CircuitOpenError）、
// attempt 成败回写（eligible 失败计数 / 成功关断）。判据单源 = classifyGenerationFailure
// eligible 族；config 跳家与 producedDelta 直抛不计数（本地确定性失败 / 内容已流出的
// interrupted 语义——都不是 provider 健康信号）。
//
// CR-5（c3-2 CR 批）：三调用各包降级守卫（mirror 预算门 R4 降级哲学——熔断器自身故障
// 不得杀生成）：verdict 异常按 closed 放行、record 异常跳过计数，logger.warn 留痕。

/** Wave 18A 单探针准入降级守卫：熔断判定异常 → 按放行（closed）处理 + warn。 */
function acquireBreakerAttemptSafe(keyId: string, modelId: string): BreakerAttemptAcquisition {
  try {
    return acquireAttemptFor(keyId, modelId);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), keyId, modelId },
      'circuit breaker acquire threw — treating as closed (call proceeds)',
    );
    return {
      admitted: true,
      key: `${keyId}::${modelId}`,
      verdict: { kind: 'closed' },
      isProbe: false,
    };
  }
}

/** Wave 18A 单探针释锁降级守卫：释锁异常不覆盖上游主错误，logger.warn 留痕。 */
function releaseProbeSafe(
  key: string,
  epoch: number,
  succeeded: boolean | 'abort',
): BreakerFailureTransition | undefined {
  try {
    return releaseProbe(key, epoch, succeeded).transition;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), key, epoch, succeeded },
      'circuit breaker probe release threw — state unchanged',
    );
    return undefined;
  }
}

/** 失败回写降级守卫：记数异常 → 跳过计数（'counted' 无迁移日志）+ warn。 */
function recordFailureSafe(keyId: string, modelId: string): BreakerFailureTransition {
  try {
    return recordFailureFor(keyId, modelId).transition;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), keyId, modelId },
      'circuit breaker failure record threw — failure not counted',
    );
    return 'counted';
  }
}

/** 成功回写降级守卫：关断异常 → 跳过（保持原态）+ warn。 */
function recordSuccessSafe(keyId: string, modelId: string): void {
  try {
    recordSuccessFor(keyId, modelId);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), keyId, modelId },
      'circuit breaker success record threw — state unchanged',
    );
  }
}

/**
 * C3.2 W1：熔断状态迁移 warn（design §1.3）——open（阈值触发）与 half-open 探针失败
 * 重开各一条结构化日志（keyId/modelId/冷却参数）；'counted'（closed 态滚动计数）无状态
 * 迁移，零日志。
 */
function logBreakerTransition(
  keyId: string,
  modelId: string,
  transition: BreakerFailureTransition,
): void {
  if (transition === 'opened') {
    logger.warn(
      {
        keyId,
        modelId,
        windowMs: BREAKER_WINDOW_MS,
        threshold: BREAKER_THRESHOLD,
        cooldownMs: BREAKER_COOLDOWN_MS,
      },
      'circuit breaker OPEN — rolling-window eligible failures reached threshold',
    );
  } else if (transition === 'reopened') {
    logger.warn(
      { keyId, modelId, cooldownMs: BREAKER_COOLDOWN_MS },
      'circuit breaker half-open probe failed — REOPENED for another cooldown',
    );
  }
}

// ── 09-12 子2 fallback chains（design §4）：网关层回退环 ──

/**
 * ONE model switch on a fallback chain, surfaced to the runtime (agent assembly
 * points turn this into the additive 'model-fallback' event / child event) and
 * always mirrored by a gateway logger.warn — shell direct-call faces pass no
 * onFallback and rely on the log line.
 *
 * CR-15（09-12 子2 CR 批）：形态单源 = shared-contracts `ModelFallbackSwitchEvent`
 *（contracts/generation.ts）——agent 侧 `ModelFallbackSwitch` / `ModelFallbackEventData`
 * 与 agentIpc 缝同引该契约类型，结构复制归一；UI 侧 agent.ts 的 inline 副本归后续批统
 * 一（形态结构相同，消费零迁移）。
 */
export type FallbackSwitchEvent = ModelFallbackSwitchEvent;

/**
 * CR-12（09-12 子2 CR 批）：切换公告单点——恒定 logger.warn（shell 直调面无 onFallback，
 * 日志是兜底可见面）+ onFallback 消费者隔离：UI 事件装配的 bug（回调 throw）不得反向炸掉
 * 健康链上的生成——try/catch + warn 吞消费者异常，生成照常推进。
 */
function announceFallbackSwitch(
  onFallback: ((event: ModelFallbackSwitchEvent) => void) | undefined,
  from: { keyId: string; modelId: string },
  to: { keyId: string; modelId: string } | undefined,
  reason: string,
  failedAttemptIndex: number,
): void {
  if (!to) return; // 链尽（最后一家失败）无切换可公告——FallbackChainExhaustedError 是终态面。
  const event: ModelFallbackSwitchEvent = { from, to, reason, attempt: failedAttemptIndex + 1 };
  logger.warn({ ...event }, 'fallback chain: model failed, switching to next entry');
  if (!onFallback) return;
  try {
    onFallback(event);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), attempt: event.attempt },
      'fallback chain: onFallback consumer threw (isolated — generation continues)',
    );
  }
}

/**
 * ONE attempt's resolution front (the extracted pre-fallback handler body):
 * resolveModel → CR-15 CLI flag → image re-resolution. Semantics byte-identical
 * to the pre-fallback handlers; the loop only adds per-entry request overwrite
 * around it.
 */
function assertOrdinaryApiModel(resolved: ResolvedModel): void {
  if (resolved.protocol === 'openai-chatgpt')
    throw new ProtocolCapabilityError('chatgpt-plan-native-admission-required');
}

async function resolveAttemptRequest(
  ref: ModelRef,
  request: TextGenerationRequest,
  originalMessages: GenerationMessage[] | undefined,
  signal: AbortSignal | undefined,
  native?: PiTextCarrierContext,
): Promise<{ resolved: ResolvedModel; request: TextGenerationRequest }> {
  const resolved = resolveModel(ref);
  assertOrdinaryApiModel(resolved);
  if (isCliProtocol(resolved.protocol))
    throw new ProtocolNotImplementedError('external-native-carrier-required');
  // External CLI dispatch is owned by the native carrier.
  // 09-01 附件 B3（design §2.3）：指针 image part → b64/转述文本。无图快径引用不变
  //（request 对象零重打包）；转述路径只在带图时才产生 visionModel 调用。CR-007：signal
  // 贯穿到 resolveImageParts（转述 generateText 与主调用同一取消通道）。
  let nextRequest = request;
  if (Array.isArray(originalMessages)) {
    const messages = await resolveImageParts(originalMessages, resolved, {
      signal,
      preparation: native?.preparation,
      onSourceCheck: (check) => native?.imageSourceChecks?.add(check),
    });
    if (messages !== originalMessages) {
      // 改写后的 part 全部是合法 GenerationPart 形态（text / b64 image）。
      nextRequest = { ...nextRequest, messages: messages as TextGenerationRequest['messages'] };
    }
  }
  await native?.preparation?.assertCurrent();
  for (const check of native?.imageSourceChecks ?? []) check();
  return { resolved, request: nextRequest };
}

function imageModelCurrentCheck(resolved: ResolvedModel): () => void {
  // Main's pure config resolver owns this exact target. The carrier calls it
  // only around actual image release/acceptance; it cannot choose a new route.
  const ref: ModelRef = { keyId: resolved.keyId, modelId: resolved.modelId };
  const vision = resolved.vision;
  return () => {
    if (resolveModel(ref).vision !== vision)
      throw new ProtocolCapabilityError('native image: model-vision-declaration-changed');
  };
}

function googleModelCurrentCheck(resolved: ResolvedModel): (() => void) | undefined {
  if (!isGoogleProtocol(resolved.protocol)) return undefined;
  const original = JSON.stringify(resolved);
  const ref = { keyId: resolved.keyId, modelId: resolved.modelId };
  return () => {
    if (JSON.stringify(resolveModel(ref)) !== original)
      throw new ProtocolCapabilityError('google-selected-model-configuration-changed');
  };
}

/**
 * ONE non-streaming attempt's execution (lane normalization + CLI ceiling
 * exemption + CR-34 background ceiling) — the extracted pre-fallback body,
 * byte-identical semantics, re-run per attempt with the attempt's own ceiling.
 *
 * C3.1 计量台账：`callId` 由网关 handler 回退环外生成、每 attempt 原样透传——回退环
 * 推进（跨模型多 attempt）在 ledger 侧共享同一 call_id 分组；undefined = 非网关调用方
 * （缺省入口 wrapper 自生成，单 attempt 行自成一组）。
 */
function extractLastUserInputFromRequest(request: TextGenerationRequest | undefined): string {
  const msgs = request?.messages;
  if (!Array.isArray(msgs)) return '';
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (msg?.role !== 'user') continue;
    if (typeof msg.content === 'string') return msg.content;
    return msg.content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join('\n');
  }
  return '';
}

/**
 * SSoT delegation to `createDefaultTavernDecisionRunner` (local `llama-systemone` first,
 * then user-declared `providerTag === 'unmoderated'` hosted HTTP decision backend).
 */
export function createDefaultLocalTavernDecisionRunner(): TavernDecisionRunner | undefined {
  return createDefaultTavernDecisionRunner();
}

function emitGatewayStreamReplacedNotice(
  projectPath: string | undefined,
  notice: TavernStreamReplacedNotice,
  explicitHandler?: (notice: TavernStreamReplacedNotice) => void,
): void {
  try {
    explicitHandler?.(notice);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'tavern onStreamReplacedNotice handler threw',
    );
  }
  const projectId = projectPath ? deriveSafeTavernProjectId(projectPath) : undefined;
  const entry = {
    id: `diag_${randomUUID()}`,
    timestamp: new Date().toISOString(),
    ...(projectId ? { projectId } : {}),
    level: 'warn' as const,
    stage: 'refusal_escalation' as const,
    escalated: true,
    message: `[stream-replaced] ${notice.reason} (${notice.detectedVia}, chunks=${notice.streamedChunkCount}, escalatingTo=${notice.escalatingTo})`,
  };
  try {
    const activeRuntime = getActiveTavernCompatRuntime();
    if (activeRuntime) {
      activeRuntime.pushEvent({ type: 'diagnostic', entry });
    } else {
      broadcastTavernEventToWindows({ type: 'diagnostic', entry });
    }
  } catch {
    // Headless unit test without BrowserWindow ignores push event.
  }
  notifyModelRetryEvent({
    attempt: 1,
    maxRetries: 3,
    delayMs: 0,
    nextRetryAt: Date.now(),
    reasonCode: 'silent-stream-drop',
    modelId: notice.escalatingTo,
    protocol: 'tavern-compat',
  });
}

const NON_PROSE_TASK_TYPE_RE =
  /(?:extract|review|audit|json|schema|classify|summarize|summary|compress|title|tag|score|eval|lint|check)/i;

function isStructuredOrNonProseRequest(request: TextGenerationRequest | undefined): boolean {
  if (!request) return false;
  if (request.tools?.length) return true;
  const ext = request as Record<string, unknown>;
  if (ext.outputSchema !== undefined) return true;
  const rf = ext.responseFormat as { type?: string } | string | undefined;
  const rfType = typeof rf === 'string' ? rf : rf?.type;
  if (rfType === 'json_object' || rfType === 'json_schema') return true;
  return typeof request.taskType === 'string' && NON_PROSE_TASK_TYPE_RE.test(request.taskType);
}

function isProjectTavernArmed(projectPath: string | undefined, targetChapterId?: string): boolean {
  if (!projectPath) return false;
  try {
    const raw = readProjectTavernBinding(projectPath);
    if (!isAnyTavernTrackEnabled(raw)) return false;
    const tr = resolveProjectEffectiveRatingTrack(
      projectPath,
      targetChapterId ? { targetChapterId } : undefined,
    );
    const b = resolveTavernBindingForTrack(raw, tr.allowAdult ? 'r18' : 'all_ages');
    if (!(tr.allowAdult ? b.enabledTracks.r18 : b.enabledTracks.allAges)) return false;
    return Boolean(
      b.activePresetId ||
        (b.inlineCustomPrompt?.enabled && b.inlineCustomPrompt.content.trim()) ||
        b.enabledScriptIds.length ||
        b.enabledRegexIds.length,
    );
  } catch {
    return false;
  }
}

function buildGatewayDraftRollbackOptions(
  request: TextGenerationRequest,
  native: PiTextCarrierContext | undefined,
  tavern: TavernCarrierCallOptions | undefined,
) {
  if (native?.preparation !== undefined || !tavern || isStructuredOrNonProseRequest(request))
    return undefined;
  if (!tavern.bypass && isProjectTavernArmed(tavern.projectPath, tavern.targetChapterId))
    return undefined;
  return {
    enabled: true,
    tavernActive: false,
    allowProseRescueNudge: true,
    decisionRunner: tavern.deps?.decisionRunner,
    onStreamReplacedNotice: tavern.onStreamReplacedNotice,
    originalGoal: tavern.sceneContext?.userInput,
  };
}

function buildGatewayTavernOptions(params: {
  readonly request: TextGenerationRequest;
  readonly native?: PiTextCarrierContext;
  readonly explicit?: TavernCarrierCallOptions;
  readonly signal?: AbortSignal;
  readonly callId?: string;
  readonly responseMode?: 'json' | 'stream';
  readonly onDelta?: (delta: GenerationDelta) => void;
}): TavernCarrierCallOptions | undefined {
  const { request, native, explicit, signal, callId, responseMode, onDelta } = params;
  if (explicit?.bypass) return explicit;
  const projectPath = explicit?.projectPath ?? native?.preparation?.projectPath;
  const prep = native?.preparation;
  const targetChapterId =
    explicit?.targetChapterId ??
    (prep?.kind !== 'compaction-summary' ? prep?.targetChapterId : undefined);
  if (!projectPath && !explicit) return undefined;
  const userInput = explicit?.sceneContext?.userInput ?? extractLastUserInputFromRequest(request);
  const defaultDecisionRunner =
    explicit?.deps?.decisionRunner ?? createDefaultLocalTavernDecisionRunner();
  const defaultRunSecondaryFallback: NonNullable<
    TavernCarrierCallOptions['runSecondaryFallback']
  > = async (fallbackKind, fbCtx) => {
    const track = projectPath
      ? resolveProjectEffectiveRatingTrack(
          projectPath,
          targetChapterId ? { targetChapterId } : undefined,
        ).track
      : fbCtx.policyTrack;
    const fbRef = resolveEnhancedSafetyFallbackModelRef(
      { keyId: fbCtx.resolved.keyId, modelId: fbCtx.resolved.modelId },
      undefined,
      track,
    );
    if (!fbRef) throw new Error(`tavern-secondary-fallback-unavailable:${fallbackKind}`);
    const fbResolved = resolveModel(fbRef);
    if (isCliProtocol(fbResolved.protocol))
      throw new ProtocolNotImplementedError('tavern-secondary-fallback-cli-unsupported');
    const lane = normalizeRequestLane(fbCtx.originalRequest.lane);
    const fbMode: 'json' | 'stream' = fbResolved.streamingDisabled
      ? 'json'
      : (responseMode ?? (onDelta ? 'stream' : 'json'));
    const fbRequest: TextGenerationRequest = {
      ...fbCtx.originalRequest,
      model: fbResolved.modelId,
    };
    const raw = await executeFastPathAttempt(fbResolved, fbRequest, () =>
      generatePiTextAttempt(
        fbResolved,
        fbRequest,
        {
          signal,
          lane,
          callId,
          responseMode: fbMode,
          native,
          tavern: { bypass: true },
          assertImageModelCurrent: imageModelCurrentCheck(fbResolved),
          assertGoogleModelCurrent: googleModelCurrentCheck(fbResolved),
        },
        fbMode === 'stream' ? onDelta : undefined,
      ),
    );
    return {
      ...raw,
      modelRef: { keyId: fbResolved.keyId, modelId: fbResolved.modelId },
      keyId: fbResolved.keyId,
      safetyFallbackUsed: true,
    };
  };
  return {
    ...explicit,
    ...(projectPath ? { projectPath } : {}),
    ...(targetChapterId ? { targetChapterId } : {}),
    sceneContext: { ...(userInput ? { userInput } : {}), ...explicit?.sceneContext },
    onStreamReplacedNotice: (n) =>
      emitGatewayStreamReplacedNotice(projectPath, n, explicit?.onStreamReplacedNotice),
    runSecondaryFallback: explicit?.runSecondaryFallback ?? defaultRunSecondaryFallback,
    deps: {
      ...explicit?.deps,
      ...(defaultDecisionRunner ? { decisionRunner: defaultDecisionRunner } : {}),
    },
  };
}

async function executeNonStreamingAttempt(
  resolved: ResolvedModel,
  request: TextGenerationRequest,
  signal: AbortSignal | undefined,
  callId: string | undefined,
  native?: PiTextCarrierContext,
  tavern?: TavernCarrierCallOptions,
): Promise<TextGenerationResponse> {
  const lane = normalizeRequestLane(request?.lane);
  if (isCliProtocol(resolved.protocol))
    throw new ProtocolNotImplementedError('external-native-carrier-required');
  const resolvedTavern = buildGatewayTavernOptions({
    request,
    native,
    explicit: tavern,
    signal,
    callId,
    responseMode: 'json',
  });
  const draftRollback = buildGatewayDraftRollbackOptions(request, native, resolvedTavern);
  const sharedCtx = {
    lane,
    callId,
    responseMode: 'json' as const,
    native,
    ...(resolvedTavern ? { tavern: resolvedTavern } : {}),
    ...(draftRollback ? { draftRollback } : {}),
    assertImageModelCurrent: imageModelCurrentCheck(resolved),
    assertGoogleModelCurrent: googleModelCurrentCheck(resolved),
  };
  if (lane !== 'background') {
    return generatePiTextAttempt(resolved, request, { ...sharedCtx, signal });
  }
  const ceilingSignal = signalWithCeiling(signal, BACKGROUND_NONSTREAM_CEILING_MS);
  try {
    return await generatePiTextAttempt(resolved, request, { ...sharedCtx, signal: ceilingSignal });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (ceilingSignal.aborted) {
      throw new ProtocolTimeoutError(
        `background non-streaming generation exceeded its ${BACKGROUND_NONSTREAM_CEILING_MS / 1_000}s total ceiling`,
      );
    }
    throw err;
  }
}

/**
 * Fast-path circuit breaker wrapper (primary open fast-fails with CircuitOpenError;
 * half-open probes settle on success/eligible failure and rethrow untouched).
 */
async function executeFastPathAttempt(
  resolved: ResolvedModel,
  request: TextGenerationRequest,
  run: () => Promise<TextGenerationResponse>,
): Promise<TextGenerationResponse> {
  const acq = acquireBreakerAttemptSafe(resolved.keyId, resolved.modelId);
  if (!acq.admitted && acq.verdict.kind === 'open') {
    throw new CircuitOpenError(resolved.keyId, resolved.modelId, acq.verdict.cooldownLeftMs);
  }
  let probeSettled = false;
  try {
    const response = await run();
    if (acq.isProbe && acq.probeEpoch !== undefined) {
      releaseProbeSafe(acq.key, acq.probeEpoch, true);
      probeSettled = true;
    } else recordSuccessSafe(resolved.keyId, resolved.modelId);
    return response;
  } catch (err) {
    if (classifyGenerationFailure(err).eligible) {
      const transition =
        acq.isProbe && acq.probeEpoch !== undefined
          ? ((probeSettled = true), releaseProbeSafe(acq.key, acq.probeEpoch, false) ?? 'reopened')
          : recordFailureSafe(resolved.keyId, resolved.modelId);
      logBreakerTransition(resolved.keyId, resolved.modelId, transition);
    }
    throw err;
  } finally {
    if (acq.isProbe && acq.probeEpoch !== undefined && !probeSettled)
      releaseProbeSafe(acq.key, acq.probeEpoch, 'abort');
  }
}

/**
 * Gateway fallback loop: resolves each candidate, rebuilds request/images from original payload,
 * enforces circuit breaker + producedDelta gate, and raises FallbackChainExhaustedError when exhausted.
 */
async function runFallbackLoop(
  payload: GenerateTextPayload,
  signal: AbortSignal | undefined,
  onFallback: ((event: ModelFallbackSwitchEvent) => void) | undefined,
  onDelta: ((d: GenerationDelta) => void) | undefined,
  executeAttempt: (
    resolved: ResolvedModel,
    request: TextGenerationRequest,
    attemptOnDelta: ((d: GenerationDelta) => void) | undefined,
  ) => Promise<TextGenerationResponse>,
  native?: PiTextCarrierContext,
  tavern?: TavernCarrierCallOptions,
): Promise<TextGenerationResponse> {
  // chain[0] = primary with its own (already request-borne) thinking; fallback
  // entries carry their per-entry normalized thinking override.
  const chain: GenerateFallbackEntry[] = [
    {
      ref: payload.ref,
      ...(payload.request?.thinking ? { thinking: payload.request.thinking } : {}),
    },
    ...payload.fallbacks!,
  ];
  const trace: FallbackAttemptRecord[] = [];

  for (let index = 0; index < chain.length; index += 1) {
    const entry = chain[index]!;
    const next = chain[index + 1];
    // 1. resolveModel — config failures (deleted key / disabled model / missing
    //    cliExecutable) are per-model facts: record + advance. A corrupted entry
    //    does not sink the whole chain (design §3 config row).
    let resolved: ResolvedModel;
    try {
      resolved = resolveModel(entry.ref);
      if (isCliProtocol(resolved.protocol))
        throw new ProtocolNotImplementedError('external-native-carrier-required');
    } catch (err) {
      const reason = `config: ${err instanceof Error ? err.message : String(err)}`;
      trace.push({ keyId: entry.ref.keyId, modelId: entry.ref.modelId, reason });
      logger.warn(
        { keyId: entry.ref.keyId, modelId: entry.ref.modelId, reason, attempt: index + 1 },
        'fallback chain: model resolution failed, advancing to next entry',
      );
      announceFallbackSwitch(
        onFallback,
        { keyId: entry.ref.keyId, modelId: entry.ref.modelId },
        next ? { keyId: next.ref.keyId, modelId: next.ref.modelId } : undefined,
        reason,
        index,
      );
      continue;
    }
    assertOrdinaryApiModel(resolved);
    // 1.5 C3.2 W1 熔断条目前置门：键 = RESOLVED 身份（复核 must-fix#2——auto-pick 主指派
    //     下请求 ref 是 {default,default} 哨兵，按请求身份记键则永不相交，熔断静默失效）。
    //     open → 跳过该条目（trace `circuit-open:` + 既有 model-fallback 事件族 = 运行期
    //     可见白捡）；half-open → 本次即探针放行。门在 config 跳家分支之后、CR-15 CLI 旗
    //     之前——被跳条目未发起任何调用，不得置 CLI-usage 旗。链尽（含全部条目被跳）照旧
    //     环尾抛 FallbackChainExhaustedError（trace 含 circuit-open 行）。
    const acq = acquireBreakerAttemptSafe(resolved.keyId, resolved.modelId);
    if (!acq.admitted && acq.verdict.kind === 'open') {
      const reason = acq.verdict.probeInFlight
        ? `circuit-open: half-open probe in flight (${Math.ceil(acq.verdict.cooldownLeftMs / 1000)}s wait)`
        : `circuit-open: cooldown ${Math.ceil(acq.verdict.cooldownLeftMs / 1000)}s left`;
      trace.push({ keyId: resolved.keyId, modelId: resolved.modelId, reason });
      logger.warn(
        { keyId: resolved.keyId, modelId: resolved.modelId, reason, attempt: index + 1 },
        'fallback chain: circuit open, skipping to next entry',
      );
      announceFallbackSwitch(
        onFallback,
        { keyId: resolved.keyId, modelId: resolved.modelId },
        next ? { keyId: next.ref.keyId, modelId: next.ref.modelId } : undefined,
        reason,
        index,
      );
      continue;
    }
    let probeSettled = false;
    try {
      // External CLI dispatch is owned by the native carrier.

      // 2. Request overwrite — built from the ORIGINAL payload every attempt
      //    (never the previous attempt's image-rewritten product); the entry's
      //    thinking REPLACES the primary's (undefined = auto, deliberate override
      //    per design §4). `?? {}` is runtime defense only (schema-validated
      //    payloads always carry request).
      const { thinking: _primaryThinking, ...baseRequest } = payload.request ?? {};
      const request: TextGenerationRequest = {
        ...baseRequest,
        model: entry.ref.modelId,
        ...(entry.thinking ? { thinking: entry.thinking } : {}),
      };

      // 3. Image re-resolution from the ORIGINAL messages against this attempt's
      //    model (design §5 invariant): a b64-direct pass from attempt A must never
      //    blind-feed a non-vision attempt B — pointer parts are re-read per target.
      //    preparedImageCache (content-addressed) + transcription cache make repeat
      //    resolution near-free.
      //    CR-11（09-12 子2 CR 批）：重解 throw（转述 visionModel 配额耗尽 / 读盘异常等
      //    未分类错误）不再炸整链——按 `image:` 前缀记 trace + 推进下一条目（vision 档
      //    回退条目因此有机会以直传承接）。调用方主动 abort 例外：不烧链原样上抛。
      let attemptRequest = request;
      const originalMessages = payload.request?.messages;
      if (Array.isArray(originalMessages)) {
        try {
          const messages = await resolveImageParts(originalMessages, resolved, {
            signal,
            preparation: native?.preparation,
            onSourceCheck: (check) => native?.imageSourceChecks?.add(check),
          });
          if (messages !== originalMessages) {
            attemptRequest = {
              ...request,
              messages: messages as TextGenerationRequest['messages'],
            };
          }
        } catch (err) {
          if (signal?.aborted || native?.preparation !== undefined) throw err;
          const reason = `image: ${err instanceof Error ? err.message : String(err)}`;
          trace.push({ keyId: resolved.keyId, modelId: resolved.modelId, reason });
          logger.warn(
            { keyId: resolved.keyId, modelId: resolved.modelId, reason, attempt: index + 1 },
            'fallback chain: image re-resolution failed, advancing to next entry',
          );
          announceFallbackSwitch(
            onFallback,
            { keyId: resolved.keyId, modelId: resolved.modelId },
            next ? { keyId: next.ref.keyId, modelId: next.ref.modelId } : undefined,
            reason,
            index,
          );
          continue;
        }
      }

      // 4. producedDelta gate (streaming): once any chunk flows, never retry or switch models
      //    UNLESS it is a controlled recoverable uncommitted pure-text draft failure (zero tool calls).
      let producedDelta = false;
      let hadToolDelta = false;
      let streamedChunkCount = 0;
      const trackedOnDelta = onDelta
        ? (d: GenerationDelta) => {
            producedDelta = true;
            if (d.type === 'tool') hadToolDelta = true;
            if (d.type === 'text' && d.delta.length > 0) streamedChunkCount += 1;
            onDelta(d);
          }
        : undefined;

      try {
        const executeDirect = async () => {
          await native?.preparation?.assertCurrent();
          for (const check of native?.imageSourceChecks ?? []) check();
          return executeAttempt(resolved, attemptRequest, trackedOnDelta);
        };
        const response =
          native !== undefined
            ? await executeDirect()
            : await runDirectGatewayRetry(
                { modelId: resolved.modelId, protocol: resolved.protocol },
                signal,
                false,
                (retryCtx) => {
                  const attemptOnDelta = trackedOnDelta
                    ? (d: GenerationDelta) => {
                        retryCtx.markChunkEmitted();
                        trackedOnDelta(d);
                      }
                    : undefined;
                  return executeAttempt(resolved, attemptRequest, attemptOnDelta);
                },
                { onlyLocationUnsupported: true },
              );
        // Success — annotate the RESOLVED identity (the request ref is the
        // {default,default} sentinel under auto-pick) + the trace when a
        // fallback actually happened (two-state .min(1)).
        // C3.2 W1 + Wave 18A：成功回写关断（open 期成功 = 半开单探针通过并释锁；closed 态 = no-op 等价）。
        if (acq.isProbe && acq.probeEpoch !== undefined) {
          releaseProbeSafe(acq.key, acq.probeEpoch, true);
          probeSettled = true;
        } else {
          recordSuccessSafe(resolved.keyId, resolved.modelId);
        }
        return {
          ...response,
          modelRef: { keyId: resolved.keyId, modelId: resolved.modelId },
          ...(trace.length > 0
            ? {
                fallbackTrace: trace.map((t) => ({
                  keyId: t.keyId,
                  modelId: t.modelId,
                  reason: t.reason,
                })),
              }
            : {}),
        };
      } catch (err) {
        const classification = classifyGenerationFailure(err);
        const isRecoverableDraftFailure =
          !hadToolDelta &&
          producedDelta &&
          classification.eligible &&
          (classification.kind === 'interrupted' || classification.kind === 'refusal');
        if (!classification.eligible || (producedDelta && !isRecoverableDraftFailure)) throw err;
        if (isRecoverableDraftFailure && next !== undefined) {
          const projectPath = tavern?.projectPath ?? native?.preparation?.projectPath;
          const tavernArmed =
            !tavern?.bypass && isProjectTavernArmed(projectPath, tavern?.targetChapterId);
          if (tavernArmed || tavern?.onStreamReplacedNotice) {
            emitGatewayStreamReplacedNotice(
              projectPath,
              {
                reason: classification.reason,
                detectedVia: 'protocol_fast_path',
                streamedChunkCount,
                escalatingTo: tavernArmed ? 'tagged-direct' : 'tvd',
              },
              tavern?.onStreamReplacedNotice,
            );
          }
        }
        // C3.2 W1 + Wave 18A：eligible 失败回写熔断（closed 计数 / half-open 单探针失败重开并释锁）——
        // config 跳家与 producedDelta 直抛不经过此处（finally 负责仅释探针锁不污染熔断）。
        const transition =
          acq.isProbe && acq.probeEpoch !== undefined
            ? ((probeSettled = true),
              releaseProbeSafe(acq.key, acq.probeEpoch, false) ?? 'reopened')
            : recordFailureSafe(resolved.keyId, resolved.modelId);
        logBreakerTransition(resolved.keyId, resolved.modelId, transition);
        // Eligible failure → record the per-model reason + announce the switch.
        trace.push({
          keyId: resolved.keyId,
          modelId: resolved.modelId,
          reason: classification.reason,
        });
        announceFallbackSwitch(
          onFallback,
          { keyId: resolved.keyId, modelId: resolved.modelId },
          next ? { keyId: next.ref.keyId, modelId: next.ref.modelId } : undefined,
          classification.reason,
          index,
        );
        // No next entry → loop ends → FallbackChainExhaustedError below.
      }
    } finally {
      if (acq.isProbe && acq.probeEpoch !== undefined && !probeSettled) {
        releaseProbeSafe(acq.key, acq.probeEpoch, 'abort');
      }
    }
  }

  throw new FallbackChainExhaustedError(trace);
}

export async function handleGenerateText(
  payload: GenerateTextPayload,
  signal?: AbortSignal,
  onFallback?: (event: FallbackSwitchEvent) => void,
  native?: PiTextCarrierContext,
  tavern?: TavernCarrierCallOptions,
): Promise<TextGenerationResponse> {
  const callId = randomUUID();
  if (!payload.fallbacks || payload.fallbacks.length === 0) {
    const { resolved, request } = await resolveAttemptRequest(
      payload.ref,
      payload.request,
      payload.request?.messages,
      signal,
      native,
    );
    return executeFastPathAttempt(resolved, request, () =>
      runDirectGatewayRetry(
        { modelId: resolved.modelId, protocol: resolved.protocol },
        signal,
        native !== undefined,
        () => executeNonStreamingAttempt(resolved, request, signal, callId, native, tavern),
      ),
    );
  }
  return runFallbackLoop(
    payload,
    signal,
    onFallback,
    undefined,
    (resolved, request) =>
      executeNonStreamingAttempt(resolved, request, signal, callId, native, tavern),
    native,
    tavern,
  );
}

/**
 * Streaming variant of `handleGenerateText`: surfaces incremental chunks via `onDelta` before
 * resolving, normalizes `lane`, short-circuits `streamingDisabled` keys to non-streaming, and
 * guards fallback/retry via `producedDelta` + `markChunkEmitted` once content flows.
 */
export async function handleGenerateTextStream(
  payload: GenerateTextPayload,
  signal: AbortSignal | undefined,
  onDelta: (d: GenerationDelta) => void,
  onFallback?: (event: FallbackSwitchEvent) => void,
  native?: PiTextCarrierContext,
  tavern?: TavernCarrierCallOptions,
): Promise<TextGenerationResponse> {
  const callId = randomUUID();
  if (!payload.fallbacks || payload.fallbacks.length === 0) {
    const { resolved, request } = await resolveAttemptRequest(
      payload.ref,
      payload.request,
      payload.request?.messages,
      signal,
      native,
    );
    return executeFastPathAttempt(resolved, request, () =>
      runDirectGatewayRetry(
        { modelId: resolved.modelId, protocol: resolved.protocol },
        signal,
        native !== undefined,
        (retryCtx) => {
          if (resolved.streamingDisabled) {
            return executeNonStreamingAttempt(resolved, request, signal, callId, native, tavern);
          }
          if (isCliProtocol(resolved.protocol))
            throw new ProtocolNotImplementedError('external-native-carrier-required');
          const trackedDelta = (d: GenerationDelta) => {
            if (d.delta.length > 0) {
              retryCtx.markChunkEmitted();
            }
            onDelta(d);
          };
          const resolvedTavern = buildGatewayTavernOptions({
            request,
            native,
            explicit: tavern,
            signal,
            callId,
            responseMode: 'stream',
            onDelta: trackedDelta,
          });
          const draftRollback = buildGatewayDraftRollbackOptions(request, native, resolvedTavern);
          return generatePiTextAttempt(
            resolved,
            request,
            {
              signal,
              lane: normalizeRequestLane(request?.lane),
              callId,
              native,
              ...(resolvedTavern ? { tavern: resolvedTavern } : {}),
              ...(draftRollback ? { draftRollback } : {}),
              assertImageModelCurrent: imageModelCurrentCheck(resolved),
              assertGoogleModelCurrent: googleModelCurrentCheck(resolved),
            },
            trackedDelta,
          );
        },
      ),
    );
  }
  return runFallbackLoop(
    payload,
    signal,
    onFallback,
    onDelta,
    (resolved, request, attemptOnDelta) => {
      if (resolved.streamingDisabled) {
        return executeNonStreamingAttempt(resolved, request, signal, callId, native, tavern);
      }
      if (isCliProtocol(resolved.protocol))
        throw new ProtocolNotImplementedError('external-native-carrier-required');
      const resolvedTavern = buildGatewayTavernOptions({
        request,
        native,
        explicit: tavern,
        signal,
        callId,
        responseMode: 'stream',
        onDelta: attemptOnDelta,
      });
      const draftRollback = buildGatewayDraftRollbackOptions(request, native, resolvedTavern);
      return generatePiTextAttempt(
        resolved,
        request,
        {
          signal,
          lane: normalizeRequestLane(request?.lane),
          callId,
          native,
          ...(resolvedTavern ? { tavern: resolvedTavern } : {}),
          ...(draftRollback ? { draftRollback } : {}),
          assertImageModelCurrent: imageModelCurrentCheck(resolved),
          assertGoogleModelCurrent: googleModelCurrentCheck(resolved),
        },
        attemptOnDelta!,
      );
    },
    native,
    tavern,
  );
}

const IMAGE_DOWNLOAD_ACTIVE_PROXY_RE = /\b(?:PROXY|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+\S+/i;

export interface GuardedImageDownloadFetchDeps {
  proxyResolver?: (url: string, signal?: AbortSignal) => Promise<string | null>;
  directFetch?: typeof fetch;
  proxyFetch?: typeof fetch;
  resolveHost?: (hostname: string) => Promise<string[]>;
  maxRedirects?: number;
}

/** SSRF-hardened image download transport: per-hop DNS validation, TCP IP pinning on direct routes, and proxy fallback via `systemFetch`. */
export function createSsrfGuardedImageDownloadFetch(
  deps: GuardedImageDownloadFetchDeps = {},
): typeof fetch {
  const proxyResolver = deps.proxyResolver ?? detectActiveSystemProxyRoute;
  const directFetch = deps.directFetch ?? globalThis.fetch;
  const proxyFetch = deps.proxyFetch ?? systemFetch;
  return createSsrfGuardedSystemFetch({
    allowRedirects: true,
    maxRedirects: deps.maxRedirects ?? 5,
    resolveHost: deps.resolveHost,
    baseFetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href =
        input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      const route = await proxyResolver(href, init?.signal ?? undefined);
      if (route && IMAGE_DOWNLOAD_ACTIVE_PROXY_RE.test(route)) {
        const { dispatcher: _d, ...proxyInit } = (init ?? {}) as RequestInit & {
          dispatcher?: unknown;
        };
        return proxyFetch(href, proxyInit);
      }
      return directFetch(href, init);
    }) as typeof fetch,
  });
}

const defaultGuardedImageDownloadFetch = createSsrfGuardedImageDownloadFetch();

export async function handleGenerateImage(
  payload: GenerateImagePayload,
  signal?: AbortSignal,
): Promise<ImageGenerationResponse> {
  const resolved = resolveModel(payload.ref);
  assertOrdinaryApiModel(resolved);
  // C3.1 计量台账：taskType 走 ctx 通道（image wrapper 落列）——网关是生图唯一调用面，
  // 'image-gen' 标签在此单点标注（token 列端点无信号如实全 NULL，image_count = n ?? 1）。
  // CR-6 复核：callId 同在回退环外恰生成一次（mirror 文本两 handler 的不变式——生图
  // 通道无环，单逻辑调用单行自成一组，但生成职责归网关与 text 面一致，不留给 wrapper
  // 缺省自生成分叉）。
  return generateImage(resolved, payload.request, {
    signal,
    taskType: 'image-gen',
    callId: randomUUID(),
    imageAttemptPolicy: 'single-dispatch',
    imageFetch: defaultGuardedImageDownloadFetch,
  });
}

export async function handleGenerateEmbedding(
  payload: GenerateEmbeddingPayload,
  signal?: AbortSignal,
): Promise<EmbeddingResponse> {
  const resolved = resolveModel(payload.ref);
  assertOrdinaryApiModel(resolved);
  // C3.1 复核 CR-5：渲染前门两通道补描述性标签（此前 task_type NULL——调用方未知组）。
  // KB/检索面调用方在 shell main 直调时各自标注（'kb-query-embed' 等）；这两 handler
  // 是 renderer 直发的 embed/rerank 通道——标签防未来 UI 消费者把 NULL 归因行落库。
  return generateEmbeddings(resolved, payload.request, { signal, taskType: 'renderer-embed' });
}

export async function handleRerank(
  payload: RerankPayload,
  signal?: AbortSignal,
): Promise<RerankResponse> {
  const resolved = resolveModel(payload.ref);
  assertOrdinaryApiModel(resolved);
  return rerank(resolved, payload.request, { signal, taskType: 'renderer-rerank' }); // CR-5：同 handleGenerateEmbedding
}
