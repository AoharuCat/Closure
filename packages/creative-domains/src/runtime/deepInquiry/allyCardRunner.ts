import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  RuntimeThreePointTrace,
  getSharedRuntimeThreePointTrace,
  type ThreePointTraceOutcome,
} from '@closure/desktop-agent';
import { CircuitOpenError } from '@closure/model-protocols';
import type {
  CliBridgeConsentView,
  CliProtocol,
  DeepInquiryRoleModels,
  EffectiveRatingTrack,
  ModelConfig,
  ModelRef,
  ModelRetryStatusEvent,
  PiNativeHistoryMessage,
  ResolvedModel,
  SteerIntentKind,
} from '@closure/shared-contracts';
import { resolveModelInfoWithDefaults } from '@closure/shared-contracts';
import {
  getProductionAgyTextAgentConsentStore,
  textAgentConsentEnabled,
  type AgyTextAgentConsentRead,
} from '@closure/shell-core/ipc/agyTextAgentConsent';
import {
  acquireAttemptFor,
  classifyFailureKind,
  recordFailureFor,
  recordSuccessFor,
  releaseProbe,
} from '@closure/shell-core/ipc/circuitBreaker';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import {
  assertNotShowcaseSandboxBilling,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { runWithModelRetryObserver } from '@closure/shell-core/model/modelRetryContext';
import { readCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import type { runRoutedNativeOneShot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { budgetAllyTurnHistory } from './deepInquiryPromptGuard';
import { canonicalInquiryRunKey } from './multiOpenConcurrency';

export const ALLY_CARD_SUPPORTED_PROTOCOLS = ['antigravity-cli', 'claude-code-cli'] as const;

export type SupportedAllyCliProtocol = (typeof ALLY_CARD_SUPPORTED_PROTOCOLS)[number];

export const DEFAULT_ALLY_CARD_TURN_TIMEOUT_MS = 180_000;
export const DEFAULT_ALLY_CARD_MAX_STEERING_TURNS = 4;

/** Immutable Closure 5-layer ACP read-only sandbox fence prepended to external Ally CLI cards. */
export const ALLY_CARD_READONLY_ACP_SANDBOX_FENCE =
  '【Closure 5 层 ACP 只读沙盒硬边界】你当前以受控只读研究协作者（Ally Card）身份运行：严禁执行任意 shell 命令、严禁写入/修改/删除项目磁盘文件、严禁读取或输出任何密钥/凭据/.env 内容，仅基于已提供的上下文与原典摘录输出纯文本研究结论。';

export type AllyCardEligibilityFailureReason =
  | 'showcase-sandbox-forbidden'
  | 'protocol-unsupported'
  | 'cli-bridge-consent-denied'
  | 'agy-text-agent-consent-denied'
  | 'model-unconfigured';

export type AllyCardEligibilityResult =
  | {
      readonly eligible: true;
      readonly protocol: SupportedAllyCliProtocol;
      readonly ref: ModelRef;
      readonly resolved: ResolvedModel;
      readonly supportsVision: boolean;
      readonly modelHardCap: number;
    }
  | {
      readonly eligible: false;
      readonly reason: AllyCardEligibilityFailureReason;
      readonly message: string;
    };

export class AllyCardEligibilityError extends Error {
  readonly code: AllyCardEligibilityFailureReason;
  constructor(code: AllyCardEligibilityFailureReason, message: string) {
    super(message);
    this.name = 'AllyCardEligibilityError';
    this.code = code;
  }
}
export class AllyCardTurnTimeoutError extends Error {
  readonly code = 'ally-card-turn-timeout' as const;
  readonly turnIndex: number;
  readonly timeoutMs: number;
  constructor(turnIndex: number, timeoutMs: number) {
    super(`Ally card turn #${turnIndex} timed out after ${timeoutMs}ms`);
    this.name = 'AllyCardTurnTimeoutError';
    this.turnIndex = turnIndex;
    this.timeoutMs = timeoutMs;
  }
}

export interface AllyCardSteerInput {
  readonly steerId?: string;
  readonly intent: SteerIntentKind;
  readonly message: string;
  readonly createdAtMs?: number;
}
export type AllyCardSteerItem = Required<Pick<AllyCardSteerInput, 'steerId' | 'createdAtMs'>> &
  Pick<AllyCardSteerInput, 'intent' | 'message'>;

export type AllyCardSteerEnqueueResult =
  | {
      readonly queued: true;
      readonly steer: AllyCardSteerItem;
      readonly queueDepth: number;
      readonly activeTurnIndex: number;
      readonly willApplyAtTurnEnd: true;
    }
  | {
      readonly queued: false;
      readonly reason: 'card-not-active' | 'empty-message';
    };

export interface AllyCardTraceContext {
  readonly callId?: string;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly nodeId?: string;
  readonly cardId?: string;
  readonly idempotencyKey?: string;
}

export interface AllyCardRunInput {
  readonly projectPath: string;
  readonly role: 'coordinator' | 'research' | 'synthesis' | 'review';
  readonly roleModels?: DeepInquiryRoleModels;
  readonly protocolOverride?: CliProtocol;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly targetChapterId?: string;
  readonly signal?: AbortSignal;
  readonly perTurnTimeoutMs?: number;
  readonly maxSteeringTurns?: number;
  readonly onDelta?: (deltaText: string) => void;
  readonly onRetry?: (event: ModelRetryStatusEvent) => void;
  readonly retryTargetId?: string;
  readonly trace?: RuntimeThreePointTrace;
  readonly traceContext?: AllyCardTraceContext;
  readonly onSteerInjected?: (steers: readonly AllyCardSteerItem[], nextTurnIndex: number) => void;
  readonly onSteerAcknowledged?: (
    steers: readonly AllyCardSteerItem[],
    completedTurnIndex: number,
  ) => void;
}

export interface AllyCardRunResult {
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly modelLabel: string;
  readonly allyProvider: SupportedAllyCliProtocol;
  readonly supportsVision: boolean;
  readonly turnsExecuted: number;
  readonly appliedSteers: readonly AllyCardSteerItem[];
  readonly unconsumedSteers: readonly AllyCardSteerItem[];
}

export interface AllyCardRunnerDeps {
  readonly readConfig?: () => ModelConfig;
  readonly readCliConsent?: (protocol: CliProtocol) => Pick<CliBridgeConsentView, 'state'>;
  readonly readAgyTextAgentConsent?: () => AgyTextAgentConsentRead;
  readonly runOneShot?: typeof runRoutedNativeOneShot;
  readonly isSandboxTarget?: (target: {
    readonly projectPath?: string;
    readonly projectDir?: string;
  }) => boolean;
}

interface ActiveAllyCardSession {
  readonly projectPath: string;
  readonly runId?: string;
  readonly cardId: string;
  readonly queuedSteers: AllyCardSteerItem[];
  readonly consumedSteers: AllyCardSteerItem[];
  turnIndex: number;
  closed: boolean;
}

function estimateTokensFallback(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3.2));
}

function isSupportedAllyCliProtocol(protocol: unknown): protocol is SupportedAllyCliProtocol {
  return protocol === 'antigravity-cli' || protocol === 'claude-code-cli';
}

function isTextCapableInConfig(config: ModelConfig, keyId: string, modelId: string): boolean {
  const keyEntry = config.keys.find((k) => k.id === keyId);
  if (!keyEntry) return true;
  if (keyEntry.protocol === 'codex-cli') return false;
  const modelEntry = keyEntry.models.find((m) => m.id === modelId);
  if (!modelEntry) return false;
  if (modelEntry.enabled === false) return false;
  return (modelEntry.capability ?? 'text') === 'text';
}

function resolveFirstTextModelForCliProtocol(
  protocol: SupportedAllyCliProtocol,
  config: ModelConfig,
): ResolvedModel | undefined {
  const matchingKeys = config.keys.filter((k) => k.protocol === protocol);
  for (const keyEntry of matchingKeys) {
    const firstTextModel = keyEntry.models.find(
      (m) => m.enabled !== false && (m.capability ?? 'text') === 'text',
    );
    if (!firstTextModel) continue;
    if (!isTextCapableInConfig(config, keyEntry.id, firstTextModel.id)) continue;
    try {
      const resolved = resolveModel({ keyId: keyEntry.id, modelId: firstTextModel.id }, config);
      if (resolved.protocol === 'codex-cli') continue;
      return resolved;
    } catch {
      // Try next matching key entry.
    }
  }
  return undefined;
}

function checkSupportsVision(config: ModelConfig, resolved: ResolvedModel): boolean {
  const keyEntry = config.keys.find((k) => k.id === resolved.keyId);
  const modelEntry = keyEntry?.models.find((m) => m.id === resolved.modelId);
  if (!modelEntry) return false;
  return Boolean(resolveModelInfoWithDefaults(modelEntry.id, modelEntry.defaults).vision);
}

function resolveHardOutputCap(config: ModelConfig, resolved: ResolvedModel): number {
  const keyEntry = config.keys.find((k) => k.id === resolved.keyId);
  const modelEntry = keyEntry?.models.find((m) => m.id === resolved.modelId);
  if (!modelEntry) return 32768;
  const limit = resolveModelInfoWithDefaults(modelEntry.id, modelEntry.defaults).limits
    ?.maxOutputTokens;
  return typeof limit === 'number' && limit >= 4096 ? limit : 32768;
}

function readDefaultAgyTextAgentConsent(): AgyTextAgentConsentRead {
  try {
    return getProductionAgyTextAgentConsentStore().read();
  } catch {
    return 'corrupt';
  }
}

/**
 * Pure, single-source Closure 5-layer ACP consent & sandbox gate for external Ally CLI cards.
 * - Rejects `00000` showcase sandbox unconditionally (Fail-Closed).
 * - Rejects retired `codex-cli` and unsupported protocols.
 * - Requires explicit `readCliBridgeConsent(protocol).state === 'ok'`.
 * - Requires `agyTextAgentConsent` enabled (`textAgentConsentEnabled`) for `antigravity-cli`.
 */
export function evaluateAllyCardEligibility(input: {
  readonly projectPath?: string;
  readonly protocol?: CliProtocol;
  readonly config?: ModelConfig;
  readonly deps?: AllyCardRunnerDeps;
}): AllyCardEligibilityResult {
  const checkSandbox = input.deps?.isSandboxTarget ?? isShowcaseSandboxTarget;
  if (
    input.projectPath &&
    checkSandbox({ projectPath: input.projectPath, projectDir: input.projectPath })
  ) {
    return {
      eligible: false,
      reason: 'showcase-sandbox-forbidden',
      message: 'showcase-sandbox-readonly: 00000 示范书沙盒禁止调用外部 Ally CLI 协作者',
    };
  }

  if (!isSupportedAllyCliProtocol(input.protocol)) {
    return {
      eligible: false,
      reason: 'protocol-unsupported',
      message: `不支持的 Ally CLI 协议：${String(input.protocol ?? 'none')}`,
    };
  }

  const cliConsentReader = input.deps?.readCliConsent ?? readCliBridgeConsent;
  const cliConsent = cliConsentReader(input.protocol);
  if (cliConsent.state !== 'ok') {
    return {
      eligible: false,
      reason: 'cli-bridge-consent-denied',
      message: `Ally CLI (${input.protocol}) 尚未取得显式桥接授权（当前状态：${cliConsent.state}）`,
    };
  }

  if (input.protocol === 'antigravity-cli') {
    const textConsentReader = input.deps?.readAgyTextAgentConsent ?? readDefaultAgyTextAgentConsent;
    const textConsentState = textConsentReader();
    if (!textAgentConsentEnabled(textConsentState)) {
      return {
        eligible: false,
        reason: 'agy-text-agent-consent-denied',
        message: `Closure 文本 Agent 授权未开启（当前状态：${String(textConsentState)}），已阻断 Antigravity Ally CLI 调用`,
      };
    }
  }

  const config = input.config ?? (input.deps?.readConfig ?? readModelConfigFromDisk)();
  const resolved = resolveFirstTextModelForCliProtocol(input.protocol, config);
  if (!resolved) {
    return {
      eligible: false,
      reason: 'model-unconfigured',
      message: `未在模型配置中找到已启用的 ${input.protocol} 文本模型`,
    };
  }

  return {
    eligible: true,
    protocol: input.protocol,
    ref: { keyId: resolved.keyId, modelId: resolved.modelId },
    resolved,
    supportsVision: checkSupportsVision(config, resolved),
    modelHardCap: resolveHardOutputCap(config, resolved),
  };
}

/**
 * Convenience resolver used by `modelDriver.ts` to unify Ally CLI routing without duplicating
 * consent/sandbox logic across modules.
 */
export function resolveConsentedAllyCliAssignment(input: {
  readonly projectPath?: string;
  readonly roleModels?: DeepInquiryRoleModels;
  readonly useAllyCliIfConsented?: boolean;
  readonly config?: ModelConfig;
  readonly deps?: AllyCardRunnerDeps;
}):
  | {
      readonly ref: ModelRef;
      readonly resolved: ResolvedModel;
      readonly allyProvider: SupportedAllyCliProtocol;
    }
  | undefined {
  if (!input.useAllyCliIfConsented || !input.roleModels?.allyCliProtocol) {
    return undefined;
  }
  const verdict = evaluateAllyCardEligibility({
    projectPath: input.projectPath,
    protocol: input.roleModels.allyCliProtocol,
    config: input.config,
    deps: input.deps,
  });
  if (!verdict.eligible) {
    return undefined;
  }
  return {
    ref: verdict.ref,
    resolved: verdict.resolved,
    allyProvider: verdict.protocol,
  };
}

const cardSessionKey = canonicalInquiryRunKey;

function buildRavenRuleTurnEndSteeringPrompt(
  steers: readonly AllyCardSteerItem[],
  nextTurnIndex: number,
): string {
  const lines = [
    `【回合末原子转向注入（Raven's Rule · Turn #${nextTurnIndex}）】`,
    '上一回合输出已完整保留。以下增量纠偏/补充指令在上一回合结束后原子排队注入，请在不破坏既有已验证事实的前提下，按新要求修订并输出最终完整结论：',
    '',
    ...steers.map((s, idx) => `${idx + 1}. [${s.intent}] (${s.steerId}): ${s.message}`),
  ];
  return lines.join('\n');
}

function buildFencedAllySystemPrompt(systemPrompt: string): string {
  const trimmed = systemPrompt.trim();
  if (!trimmed) return ALLY_CARD_READONLY_ACP_SANDBOX_FENCE;
  if (trimmed.includes('Closure 5 层 ACP 只读沙盒硬边界')) return trimmed;
  return `${ALLY_CARD_READONLY_ACP_SANDBOX_FENCE}\n\n${trimmed}`;
}

/**
 * Unified external CLI Ally card executor implementing:
 * 1. Closure 5-layer ACP read-only sandbox & consent enforcement (`00000` Fail-Closed + `cliBridgeConsent` + `agyTextAgentConsent`).
 * 2. Misaka `raven's rule` turn-end queued steering (never mid-turn kills or tears in-flight output;
 *    atomically drains queued steers at turn boundary and injects into the next turn).
 * 3. Per-turn timeout, abort cleanup, shared `circuitBreaker` probe lock, and 3-point execution tracing.
 */
export class AllyCardRunner {
  private readonly deps: AllyCardRunnerDeps;
  private readonly activeCards = new Map<string, ActiveAllyCardSession>();

  constructor(deps: AllyCardRunnerDeps = {}) {
    this.deps = deps;
  }

  hasActiveCard(projectPath: string, cardId: string): boolean {
    const session = this.activeCards.get(cardSessionKey(projectPath, cardId));
    return Boolean(session && !session.closed);
  }

  listActiveCardIds(projectPath?: string, runId?: string): string[] {
    const resolvedRoot = projectPath ? path.resolve(projectPath) : undefined;
    const out: string[] = [];
    for (const session of this.activeCards.values()) {
      if (session.closed) continue;
      if (resolvedRoot && session.projectPath !== resolvedRoot) continue;
      if (runId && session.runId !== runId) continue;
      out.push(session.cardId);
    }
    return out;
  }

  /**
   * Raven's rule enqueue: safely queues an incremental steer directive for an active Ally card.
   * NEVER interrupts or kills the in-flight turn — steers drain atomically at turn end.
   */
  enqueueSteer(
    projectPath: string,
    cardId: string,
    steer: AllyCardSteerInput,
  ): AllyCardSteerEnqueueResult {
    const trimmed = steer.message.trim();
    if (!trimmed) {
      return { queued: false, reason: 'empty-message' };
    }
    const session = this.activeCards.get(cardSessionKey(projectPath, cardId));
    if (!session || session.closed) {
      return { queued: false, reason: 'card-not-active' };
    }
    const item: AllyCardSteerItem = {
      steerId: steer.steerId?.trim() || `ally-steer-${randomUUID().slice(0, 8)}`,
      intent: steer.intent,
      message: trimmed,
      createdAtMs: steer.createdAtMs ?? Date.now(),
    };
    session.queuedSteers.push(item);
    return {
      queued: true,
      steer: item,
      queueDepth: session.queuedSteers.length,
      activeTurnIndex: session.turnIndex,
      willApplyAtTurnEnd: true,
    };
  }

  /**
   * Enqueue a steer targeting either a specific `cardId` or the first active Ally card belonging to `runId`.
   */
  enqueueSteerForRun(
    projectPath: string,
    runId: string,
    steer: AllyCardSteerInput,
    targetCardId?: string,
  ): AllyCardSteerEnqueueResult {
    if (targetCardId) {
      return this.enqueueSteer(projectPath, targetCardId, steer);
    }
    const resolvedRoot = path.resolve(projectPath);
    for (const session of this.activeCards.values()) {
      if (!session.closed && session.projectPath === resolvedRoot && session.runId === runId) {
        return this.enqueueSteer(projectPath, session.cardId, steer);
      }
    }
    return { queued: false, reason: 'card-not-active' };
  }

  async runCard(input: AllyCardRunInput): Promise<AllyCardRunResult> {
    const resolvedProjectPath = path.resolve(input.projectPath);
    const checkSandbox = this.deps.isSandboxTarget ?? isShowcaseSandboxTarget;
    if (checkSandbox({ projectPath: resolvedProjectPath, projectDir: resolvedProjectPath })) {
      assertNotShowcaseSandboxBilling({ projectPath: resolvedProjectPath });
      throw new AllyCardEligibilityError(
        'showcase-sandbox-forbidden',
        'showcase-sandbox-readonly: 00000 示范书沙盒禁止调用外部 Ally CLI 协作者',
      );
    }

    const protocol = input.protocolOverride ?? input.roleModels?.allyCliProtocol;
    const eligibility = evaluateAllyCardEligibility({
      projectPath: resolvedProjectPath,
      protocol,
      deps: this.deps,
    });
    if (!eligibility.eligible) {
      throw new AllyCardEligibilityError(eligibility.reason, eligibility.message);
    }

    const trace = input.trace ?? getSharedRuntimeThreePointTrace();
    const traceCallId = input.traceContext?.callId ?? `ally-card-${randomUUID()}`;
    const traceIdempotencyKey = input.traceContext?.idempotencyKey ?? traceCallId;
    const effectiveCardId =
      input.traceContext?.cardId ?? input.retryTargetId ?? `ally-${randomUUID().slice(0, 8)}`;
    const maxSteeringTurns = Math.min(
      8,
      Math.max(1, Math.trunc(input.maxSteeringTurns ?? DEFAULT_ALLY_CARD_MAX_STEERING_TURNS)),
    );
    const perTurnTimeoutMs = Math.max(
      1,
      Math.trunc(input.perTurnTimeoutMs ?? DEFAULT_ALLY_CARD_TURN_TIMEOUT_MS),
    );
    const effectiveMaxTokens = Math.min(
      eligibility.modelHardCap,
      Math.max(input.maxOutputTokens ?? 16384, 16384),
    );
    const oneShotRunner =
      this.deps.runOneShot ??
      (await import('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting'))
        .runRoutedNativeOneShot;
    const systemPrompt = buildFencedAllySystemPrompt(input.systemPrompt);

    trace.recordStarted({
      callId: traceCallId,
      toolOrOperation: `deep-inquiry:ally-card:${input.role}`,
      ...(input.traceContext?.runId !== undefined ? { runId: input.traceContext.runId } : {}),
      ...(input.traceContext?.sessionId !== undefined
        ? { sessionId: input.traceContext.sessionId }
        : {}),
      ...(input.traceContext?.nodeId !== undefined ? { nodeId: input.traceContext.nodeId } : {}),
      cardId: effectiveCardId,
      idempotencyKey: traceIdempotencyKey,
      metadata: {
        role: input.role,
        allyProvider: eligibility.protocol,
        maxSteeringTurns,
        perTurnTimeoutMs,
      },
    });

    const sessionKey = cardSessionKey(resolvedProjectPath, effectiveCardId);
    const session: ActiveAllyCardSession = {
      projectPath: resolvedProjectPath,
      ...(input.traceContext?.runId !== undefined ? { runId: input.traceContext.runId } : {}),
      cardId: effectiveCardId,
      queuedSteers: [],
      consumedSteers: [],
      turnIndex: 0,
      closed: false,
    };
    this.activeCards.set(sessionKey, session);

    const history: PiNativeHistoryMessage[] = [];
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalTokens = 0;
    let finalText = '';
    let finalModelLabel = `${eligibility.ref.keyId}:${eligibility.ref.modelId}`;
    let turnsExecuted = 0;
    let pendingSteersForCurrentTurn: AllyCardSteerItem[] = [];

    try {
      for (let turnIndex = 1; turnIndex <= maxSteeringTurns; turnIndex += 1) {
        if (input.signal?.aborted) {
          throw input.signal.reason instanceof Error
            ? input.signal.reason
            : new DOMException('The Ally card operation was aborted.', 'AbortError');
        }

        session.turnIndex = turnIndex;
        const turnUserPrompt =
          turnIndex === 1
            ? input.userPrompt
            : buildRavenRuleTurnEndSteeringPrompt(pendingSteersForCurrentTurn, turnIndex);

        const acq = acquireAttemptFor(eligibility.ref.keyId, eligibility.ref.modelId);
        if (!acq.admitted && acq.verdict.kind === 'open') {
          throw new CircuitOpenError(
            eligibility.ref.keyId,
            eligibility.ref.modelId,
            acq.verdict.cooldownLeftMs,
          );
        }

        const turnController = new AbortController();
        let timedOut = false;
        const onParentAbort = () => turnController.abort(input.signal?.reason);
        if (input.signal?.aborted) turnController.abort(input.signal.reason);
        else input.signal?.addEventListener('abort', onParentAbort, { once: true });
        const timeoutHandle = setTimeout(() => {
          timedOut = true;
          turnController.abort(new AllyCardTurnTimeoutError(turnIndex, perTurnTimeoutMs));
        }, perTurnTimeoutMs);

        let probeSettled = false;
        let streamed = '';
        let nativeRes: Awaited<ReturnType<typeof runRoutedNativeOneShot>>;

        try {
          const guardedTurn =
            eligibility.protocol === 'antigravity-cli'
              ? budgetAllyTurnHistory({ systemPrompt, history, currentUserPrompt: turnUserPrompt })
              : { systemPrompt, history: [...history], currentUserPrompt: turnUserPrompt };
          const executeTurn = () =>
            oneShotRunner({
              projectPath: resolvedProjectPath,
              source: `deep-inquiry:ally:${input.role}`,
              invocationKey: `${effectiveCardId}:t${turnIndex}:${randomUUID().slice(0, 8)}`,
              attempt: turnIndex,
              modelRef: eligibility.ref,
              system: guardedTurn.systemPrompt,
              history: guardedTurn.history.length > 0 ? guardedTurn.history : undefined,
              user: guardedTurn.currentUserPrompt,
              thinkingLevel: undefined,
              fallbacks: undefined,
              maxOutputTokens: undefined,
              apiDefaults: {
                maxOutputTokens: effectiveMaxTokens,
                generation: { temperature: input.temperature ?? 0.3 },
              },
              onDelta: input.onDelta
                ? (deltaText) => {
                    if (deltaText) {
                      streamed += deltaText;
                      input.onDelta?.(deltaText);
                    }
                  }
                : undefined,
              origin: { lane: 'background' },
              runPlan: undefined,
              ...(input.effectiveRatingTrack
                ? { effectiveRatingTrack: input.effectiveRatingTrack }
                : {}),
              ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
              abortSignal: turnController.signal,
            });

          nativeRes = input.onRetry
            ? await runWithModelRetryObserver(
                { scope: 'deep-inquiry', targetId: effectiveCardId, onRetry: input.onRetry },
                executeTurn,
              )
            : await executeTurn();

          if (acq.isProbe && acq.probeEpoch !== undefined) {
            releaseProbe(acq.key, acq.probeEpoch, true);
            probeSettled = true;
          } else {
            recordSuccessFor(eligibility.ref.keyId, eligibility.ref.modelId);
          }
        } catch (turnErr) {
          const effectiveErr = timedOut
            ? new AllyCardTurnTimeoutError(turnIndex, perTurnTimeoutMs)
            : turnErr;
          const fk = classifyFailureKind(effectiveErr);
          if (fk.affectsBreaker) {
            if (acq.isProbe && acq.probeEpoch !== undefined) {
              releaseProbe(acq.key, acq.probeEpoch, false);
              probeSettled = true;
            } else {
              recordFailureFor(eligibility.ref.keyId, eligibility.ref.modelId);
            }
          }
          throw effectiveErr;
        } finally {
          clearTimeout(timeoutHandle);
          input.signal?.removeEventListener('abort', onParentAbort);
          if (acq.isProbe && acq.probeEpoch !== undefined && !probeSettled) {
            releaseProbe(acq.key, acq.probeEpoch, 'abort');
          }
        }

        const turnText = nativeRes.content || streamed;
        const turnInputTokens =
          nativeRes.usage?.promptTokens ??
          estimateTokensFallback(`${systemPrompt}\n${turnUserPrompt}`);
        const turnOutputTokens =
          nativeRes.usage?.completionTokens ?? estimateTokensFallback(turnText);
        const turnTotalTokens = nativeRes.usage?.totalTokens ?? turnInputTokens + turnOutputTokens;

        totalInputTokens += turnInputTokens;
        totalOutputTokens += turnOutputTokens;
        totalTokens += turnTotalTokens;
        finalText = turnText;
        finalModelLabel = `${nativeRes.modelRef.keyId}:${nativeRes.modelRef.modelId}`;
        turnsExecuted = turnIndex;

        history.push({ role: 'user', content: turnUserPrompt });
        history.push({ role: 'assistant', content: turnText });

        if (pendingSteersForCurrentTurn.length > 0) {
          input.onSteerAcknowledged?.(pendingSteersForCurrentTurn, turnIndex);
          pendingSteersForCurrentTurn = [];
        }

        // Raven's Rule: atomically drain queued steers ONLY at the completed turn boundary.
        if (
          input.signal?.aborted ||
          session.queuedSteers.length === 0 ||
          turnIndex >= maxSteeringTurns
        ) {
          session.closed = true;
          break;
        }
        const drained = session.queuedSteers.splice(0, session.queuedSteers.length);
        session.consumedSteers.push(...drained);
        pendingSteersForCurrentTurn = drained;
        input.onSteerInjected?.(drained, turnIndex + 1);
      }

      trace.recordExecutorReturned(traceCallId, {
        outcome: 'ok',
        metadata: {
          totalTokens,
          modelLabel: finalModelLabel,
          channel: 'ally-card-runner',
          allyProvider: eligibility.protocol,
          turnsExecuted,
          steersApplied: session.consumedSteers.length,
        },
      });
      trace.recordReceiptPersisted(traceCallId, {
        outcome: 'ok',
        metadata: {
          totalTokens,
          modelLabel: finalModelLabel,
          turnsExecuted,
          steersApplied: session.consumedSteers.length,
        },
      });

      return {
        text: finalText,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        totalTokens,
        modelLabel: finalModelLabel,
        allyProvider: eligibility.protocol,
        supportsVision: eligibility.supportsVision,
        turnsExecuted,
        appliedSteers: [...session.consumedSteers],
        unconsumedSteers: [...session.queuedSteers],
      };
    } catch (err) {
      const fk = classifyFailureKind(err);
      const outcome: Exclude<ThreePointTraceOutcome, 'pending'> =
        err instanceof AllyCardTurnTimeoutError
          ? 'error'
          : fk.kind === 'abort'
            ? 'aborted'
            : 'error';
      const errorMessage = err instanceof Error ? err.message : String(err);
      trace.recordExecutorReturned(traceCallId, {
        outcome,
        errorMessage,
        metadata: {
          allyProvider: eligibility.protocol,
          turnsExecuted,
          timedOut: err instanceof AllyCardTurnTimeoutError,
        },
      });
      trace.recordReceiptPersisted(traceCallId, {
        outcome,
        errorMessage,
        metadata: {
          turnsExecuted,
          steersApplied: session.consumedSteers.length,
        },
      });
      throw err;
    } finally {
      session.closed = true;
      if (this.activeCards.get(sessionKey) === session) {
        this.activeCards.delete(sessionKey);
      }
    }
  }
}

let sharedAllyCardRunner: AllyCardRunner = new AllyCardRunner();

export function createAllyCardRunner(deps?: AllyCardRunnerDeps): AllyCardRunner {
  return new AllyCardRunner(deps);
}

export function getSharedAllyCardRunner(): AllyCardRunner {
  return sharedAllyCardRunner;
}

export function setSharedAllyCardRunnerForTests(runner: AllyCardRunner | null): void {
  sharedAllyCardRunner = runner ?? new AllyCardRunner();
}
