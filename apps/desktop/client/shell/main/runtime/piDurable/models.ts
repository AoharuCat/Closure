import { createHash } from 'node:crypto';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type {
  AnyModel,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Models,
  ModelsDeferredFetchOptions,
  ModelsSimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { type PiInvocationCarrier, type GenerationUsage } from '@closure/shared-contracts';
import { INVOCATION_CARRIER_KEY } from '@closure/shared-contracts/server';
import {
  ModelAdmissionDeniedError,
  type AttemptUsage,
  type ModelAttemptAdmission,
  type ModelAttemptSettlement,
  type PiGatewayServices,
} from './gatewayServices';
import { SqliteQueueBusyError } from './sqliteAdapter';
import { PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE } from './modelsGateway';
import {
  createNativePhysicalCallAccounting,
  runWithNativeCompactionPreparationContext,
  runWithNativePreparationContext,
  type NativePhysicalCallAccounting,
} from './nativePreparationWitness';
import type { PiCompactionTracker } from './compaction';
import { EXTERNAL_MODELS, type NativeExternalModels } from '../cliBridge/externalModels';
import {
  createRollingSummaryPassportTracker,
  findUniqueCompactionStaging,
  parseRollingSummaryChunk,
  type CompactionRollingChunkInfo,
} from '../cliBridge/antigravityAcpHangGuards';
import { isNativeGatewayModels } from './nativeGatewayModels';
import { registeredPlanModel, validPlanBound, withPlanAccountingFacts } from './chatgptPlanNative';
import type { PlanUsage } from '../chatgptPlan';
import {
  denialErrorEventOf,
  failureReasonOf,
  hasAnyVisibleAssistantOutput,
  hasRemainingLocationRetry,
  isLocationRetryBlockedByAdmissionDenial,
  isLocationUnsupportedAdmissionFailure,
  isNonStartContentEvent,
  normalizeCarrierOf,
  readEventUsageOf,
  readUsageObjectOf,
  runWithAdmissionLocationRetry,
  summaryTextOf,
  usageUnknownReasonFor,
} from './modelsLocationRetry';

// D-PORT-01 模型请求硬准入包装：从 options.metadata 剥出 carrier、原子准入后派发（无 carrier 透传）。

const normalizeCarrier = (raw: unknown): PiInvocationCarrier =>
  normalizeCarrierOf(raw, () => new ModelAdmissionDeniedError('invocation-carrier-invalid'));

function extractCarrier(options: object | undefined): {
  carrier: PiInvocationCarrier | undefined;
  rollingChunk?: CompactionRollingChunkInfo;
  options: unknown;
} {
  const metadata = (options as { metadata?: Record<string, unknown> } | undefined)?.metadata;
  const carrier = metadata?.[INVOCATION_CARRIER_KEY];
  if (options === undefined || metadata === undefined || carrier === undefined)
    return { carrier: undefined, options };
  const { [INVOCATION_CARRIER_KEY]: _stripped, ...rest } = metadata;
  const cleaned = { ...options } as { metadata?: Record<string, unknown> };
  if (Object.keys(rest).length > 0) cleaned.metadata = rest;
  else delete cleaned.metadata;
  const normalized = normalizeCarrier(carrier);
  const rollingChunk = parseRollingSummaryChunk(
    (carrier as { summaryChunk?: unknown } | null)?.summaryChunk,
    () => new ModelAdmissionDeniedError('invocation-carrier-invalid'),
  );
  if (rollingChunk && normalized.phase !== 'compaction-summary')
    throw new ModelAdmissionDeniedError('invocation-carrier-invalid');
  return { carrier: normalized, ...(rollingChunk ? { rollingChunk } : {}), options: cleaned };
}

const readUsageObject = (holder: unknown): AttemptUsage | undefined =>
  readUsageObjectOf<AttemptUsage>(holder);

/** 仅 trusted `setModelHardLimits` / plan 写入 carrier.modelHardLimits（不采用 catalog 估计值）。 */
function withModelHardLimits(carrier: PiInvocationCarrier, model: AnyModel): PiInvocationCarrier {
  const plan = registeredPlanModel(model);
  if (plan) {
    if (
      (plan.hardLimits !== undefined && !validPlanBound(plan.hardLimits)) ||
      carrier.model.modelId !== plan.binding.modelId
    )
      throw new ModelAdmissionDeniedError('chatgpt-plan-capability-mismatch');
    return {
      ...carrier,
      plan: { ...plan.binding, protocol: 'chatgpt-plan' },
      ...(plan.hardLimits === undefined ? {} : { modelHardLimits: plan.hardLimits }),
    };
  }
  const hardLimits = (model as { closureHardLimits?: unknown }).closureHardLimits;
  if (typeof hardLimits !== 'object' || hardLimits === null || Array.isArray(hardLimits)) {
    return carrier;
  }
  const { contextWindow, maxOutputTokens, provenance, version } = hardLimits as {
    contextWindow?: unknown;
    maxOutputTokens?: unknown;
    provenance?: unknown;
    version?: unknown;
  };
  if (
    typeof contextWindow !== 'number' ||
    !Number.isInteger(contextWindow) ||
    contextWindow <= 0 ||
    typeof maxOutputTokens !== 'number' ||
    !Number.isInteger(maxOutputTokens) ||
    maxOutputTokens <= 0 ||
    typeof provenance !== 'string' ||
    provenance === '' ||
    version !== 1
  ) {
    return carrier;
  }
  return {
    ...carrier,
    modelHardLimits: { contextWindow, maxOutputTokens, provenance, version: 1 },
  };
}

const readEventUsage = (event: AssistantMessageEvent): AttemptUsage | undefined =>
  readEventUsageOf<AttemptUsage>(event);

const usageUnknownReasonOf = (message: unknown): string | undefined =>
  usageUnknownReasonFor(message, PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE);

export interface WrappedModels extends Models {
  /** 仅供诊断/测试：底层未包装实例。 */
  readonly __inner: Models;
}

/** 包装宿主 `Models`：generation / summary / deferred poll 经此走 D-PORT-01 硬准入与 attempt 账。 */
export function wrapModelsForAdmission(
  inner: Models,
  services: PiGatewayServices,
  compaction?: PiCompactionTracker,
  projectCompactionRequest?: (
    carrier: PiInvocationCarrier,
    context: Parameters<Models['completeSimple']>[1],
  ) => Promise<Parameters<Models['completeSimple']>[1]>,
): WrappedModels {
  const physicalCalls = new Map<string, NativePhysicalCallAccounting>();
  const preparePhysicalAccounting = async (attemptId: string) => {
    const receipt = await services.nativeModelBudgetReceipt(attemptId);
    if (receipt === undefined) return undefined;
    const accounting = createNativePhysicalCallAccounting(attemptId, receipt);
    physicalCalls.set(attemptId, accounting);
    return accounting;
  };
  /**
   * 准入成功后：compaction-summary carrier 绑定产摘要 attempt（no-op 于其余 phase）。
   * producer 轮：按 carrier.task（与 beforeCompact HookApi.taskId 同源——同一
   * CompactionTask 的 runtime 身份）绑定，firstKept 不再单独定位产生者。
   */
  const bindSummaryAttempt = (carrier: PiInvocationCarrier, attemptId: string): void => {
    if (
      compaction === undefined ||
      carrier.phase !== 'compaction-summary' ||
      carrier.firstKept === undefined
    )
      return;
    compaction.noteSummaryAttempt(
      carrier.conversationId,
      carrier.task,
      carrier.firstKept,
      attemptId,
    );
  };
  const failureReason = failureReasonOf;
  /** compaction-summary 产出有效摘要记 sha256，否则释放 staging 绑定供重试重新绑定。 */
  const summaryOutcome = (
    carrier: PiInvocationCarrier,
    attemptId: string,
    message: unknown,
  ): { summaryTextSha256?: string; releaseCompactionStaging?: boolean } => {
    if (
      compaction === undefined ||
      carrier.phase !== 'compaction-summary' ||
      carrier.firstKept === undefined
    ) {
      return {};
    }
    const summary = summaryTextOf(message);
    if (summary === undefined) {
      compaction.releaseAttempt(carrier.conversationId, attemptId);
      return { releaseCompactionStaging: true };
    }
    return { summaryTextSha256: createHash('sha256').update(summary).digest('hex') };
  };
  const releaseSummaryAttempt = (carrier: PiInvocationCarrier, attemptId: string): void => {
    if (
      compaction !== undefined &&
      carrier.phase === 'compaction-summary' &&
      carrier.firstKept !== undefined
    )
      compaction.releaseAttempt(carrier.conversationId, attemptId);
  };
  /** 主动 abort 结算为 `aborted`（不进 unknown 门、不阻断后续 admission）。 */
  const settleAbort = async (
    attemptId: string,
    carrier: PiInvocationCarrier,
    error: unknown,
  ): Promise<void> => {
    await settleAttempt(attemptId, { status: 'aborted', reason: failureReason(error) });
    releaseSummaryAttempt(carrier, attemptId);
  };
  const settleFailure = async (
    attemptId: string,
    carrier: PiInvocationCarrier,
    error: unknown,
  ): Promise<void> => {
    await settleAttempt(attemptId, {
      status: 'unknown',
      reason: failureReason(error),
    });
    services.markUnknownPresent(carrier.conversationId);
    releaseSummaryAttempt(carrier, attemptId);
  };
  /** 事件面/信号面的 abort 判定：gateway emitter 以 error 事件 reason 标记，原生适配器以 AbortSignal 传播。 */
  const isAbortEvent = (event: { reason?: unknown }, signal: AbortSignal | undefined): boolean =>
    event.reason === 'aborted' || signal?.aborted === true;
  // 同步生命周期短事务撞上在途 async facade 事务时经 transactionSyncQueued FIFO 串行。
  const settleAttempt = (
    attemptId: string,
    outcome: ModelAttemptSettlement,
  ): Promise<void> | undefined => {
    const accounting = physicalCalls.get(attemptId);
    const finish = () => {
      try {
        accounting?.flush();
      } finally {
        physicalCalls.delete(attemptId);
      }
    };
    const settlement = { ...outcome, ...accounting?.settlementFields() };
    try {
      withPlanAccountingFacts(() => services.settleModelAttempt(attemptId, settlement));
      finish();
      return undefined;
    } catch (error) {
      if (error instanceof SqliteQueueBusyError)
        return withPlanAccountingFacts(() =>
          services.settleModelAttemptQueued(attemptId, settlement),
        ).finally(finish);
      finish();
      throw error;
    }
  };
  const markDispatching = (attemptId: string): Promise<void> | undefined => {
    try {
      services.markAttemptDispatching(attemptId);
      return undefined;
    } catch (error) {
      if (error instanceof SqliteQueueBusyError)
        return services.markAttemptDispatchingQueued(attemptId);
      throw error;
    }
  };
  /** 异步路径准入：同步 fast-path，busy 时排队（拒绝语义同形——均为 promise rejection）。 */
  const beginAdmission = async (carrier: PiInvocationCarrier): Promise<ModelAttemptAdmission> => {
    try {
      return services.beginModelAttempt(carrier);
    } catch (error) {
      if (error instanceof SqliteQueueBusyError)
        return await services.beginModelAttemptQueued(carrier);
      throw error;
    }
  };
  /** Serialize real HTTP observations before terminal settlement; repeated snapshots are never summed. */
  const observeUsage = (attemptId: string, carrier: PiInvocationCarrier) => {
    let pending = Promise.resolve();
    let planUsage: PlanUsage | undefined;
    return {
      onPlanUsage(receipt: PlanUsage): void {
        planUsage = receipt;
      },
      planUsage: () => planUsage,
      onUsage(usage: GenerationUsage): void {
        // Pi's input excludes separately reported cache tokens; total already includes reasoning/cache.
        const observed: Partial<AttemptUsage> = {
          ...(usage.promptTokens === undefined
            ? {}
            : {
                input: Math.max(
                  0,
                  usage.promptTokens - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0),
                ),
              }),
          ...(usage.completionTokens === undefined ? {} : { output: usage.completionTokens }),
          ...(usage.cacheReadTokens === undefined ? {} : { cacheRead: usage.cacheReadTokens }),
          ...(usage.cacheWriteTokens === undefined ? {} : { cacheWrite: usage.cacheWriteTokens }),
          ...(usage.thinkingTokens === undefined ? {} : { reasoning: usage.thinkingTokens }),
          ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
        };
        pending = pending.then(() =>
          services.observeModelAttemptUsageQueued(attemptId, carrier, observed),
        );
        void pending.catch(() => {}); // The terminal/catch path below awaits and propagates persistence failure.
      },
      drain: () => pending,
    };
  };
  const denialErrorEvent = denialErrorEventOf;
  const buildPrepContext = (
    carrier: PiInvocationCarrier,
    attemptId: string,
    preparation: Awaited<ReturnType<typeof services.nativePreparationFlags>>,
    observations: ReturnType<typeof observeUsage>,
    physicalAccounting: NativePhysicalCallAccounting | undefined,
    plan: Awaited<ReturnType<typeof services.prepareChatgptPlanAttempt>>,
  ) => ({
    projectPath: services.preparationProjectPath ?? '',
    carrier,
    attemptId,
    ...preparation,
    assertCurrent: (witness: Parameters<typeof services.assertModelPreparationCurrent>[0]) =>
      services.assertModelPreparationCurrent(witness),
    onUsage: observations.onUsage,
    physicalAccounting,
    ...(plan === undefined ? {} : { plan, onPlanUsage: observations.onPlanUsage }),
    recordHttpInput: (
      witness: Parameters<typeof services.recordArcHttpInput>[0],
      protocol: Parameters<typeof services.recordArcHttpInput>[1],
      body: Parameters<typeof services.recordArcHttpInput>[2],
      prepared: Parameters<typeof services.recordArcHttpInput>[3],
    ) => services.recordArcHttpInput(witness, protocol, body, prepared),
    recordToolImageDeliveries: (
      witness: Parameters<typeof services.recordToolImageDeliveries>[0],
      deliveries: Parameters<typeof services.recordToolImageDeliveries>[1],
    ) => services.recordToolImageDeliveries(witness, deliveries),
  });

  const admittedEventStream = (
    model: AnyModel,
    carrier: PiInvocationCarrier,
    signal: AbortSignal | undefined,
    open: () => AssistantMessageEventStream,
  ): AssistantMessageEventStream => {
    let started: { attemptId: string } | { pending: Promise<ModelAttemptAdmission> } | undefined;
    try {
      const admission = services.beginModelAttempt(carrier);
      bindSummaryAttempt(carrier, admission.attemptId);
      started = { attemptId: admission.attemptId };
    } catch (error) {
      if (!(error instanceof SqliteQueueBusyError)) throw error;
      started = { pending: services.beginModelAttemptQueued(carrier) };
    }
    const out = createAssistantMessageEventStream();
    void (async () => {
      let terminal = false;
      let emittedVisibleOrTool = false;
      try {
        await runWithAdmissionLocationRetry<void>({
          modelId: model.id,
          protocol: model.provider,
          signal,
          isDeniedByBudgetOrUnknown: (e) =>
            e instanceof ModelAdmissionDeniedError && isLocationRetryBlockedByAdmissionDenial(e),
          runAttempt: async (retryIndex) => {
            let runningUsage: AttemptUsage | undefined;
            let attemptId: string | undefined;
            let observations: ReturnType<typeof observeUsage> | undefined;
            let plan: Awaited<ReturnType<typeof services.prepareChatgptPlanAttempt>> | undefined;
            let pendingStart: AssistantMessageEvent | undefined;
            try {
              if (started !== undefined) {
                if ('attemptId' in started) attemptId = started.attemptId;
                else {
                  attemptId = (await started.pending).attemptId;
                  bindSummaryAttempt(carrier, attemptId);
                }
                started = undefined;
              } else {
                const nextAdmission = await beginAdmission(carrier);
                attemptId = nextAdmission.attemptId;
                bindSummaryAttempt(carrier, attemptId);
              }
              await markDispatching(attemptId);
              const physicalAccounting = await preparePhysicalAccounting(attemptId);
              observations = observeUsage(attemptId, carrier);
              const preparation = await services.nativePreparationFlags(carrier);
              plan = await services.prepareChatgptPlanAttempt(carrier, attemptId);
              await services.assertNativeSourceCurrent(carrier);
              const stream = runWithNativePreparationContext(
                buildPrepContext(
                  carrier,
                  attemptId,
                  preparation,
                  observations,
                  physicalAccounting,
                  plan,
                ),
                open,
              );
              for await (const event of stream) {
                const seen = readEventUsage(event);
                if (seen !== undefined) runningUsage = seen;
                if (event.type === 'start') {
                  pendingStart = event;
                  continue;
                }
                if (event.type === 'done' || event.type === 'error') await observations.drain();
                if (event.type === 'done') {
                  await services.assertNativeSourceCurrent(carrier);
                  const doneMessage = (event as { message?: unknown }).message;
                  const summary = summaryOutcome(carrier, attemptId, doneMessage);
                  const usageUnknown = usageUnknownReasonOf(doneMessage);
                  await settleAttempt(attemptId, {
                    status: 'settled',
                    ...(observations.planUsage() === undefined
                      ? {}
                      : { planUsage: observations.planUsage() }),
                    ...(usageUnknown === undefined
                      ? { usage: seen ?? runningUsage }
                      : { reason: `usage-unknown: ${usageUnknown}` }),
                    ...summary,
                  });
                  services.clearUnknownPresent(carrier.conversationId);
                  if (pendingStart !== undefined) out.push(pendingStart);
                  terminal = true;
                  out.push(event);
                  return { kind: 'done', value: undefined };
                }
                if (event.type === 'error') {
                  const errPayload = (event as { error?: unknown }).error;
                  if (observations.planUsage() !== undefined) {
                    await settleAttempt(attemptId, {
                      status: 'unknown',
                      planUsage: observations.planUsage(),
                      reason: failureReason(errPayload),
                      usageFinal: false,
                    });
                    services.markUnknownPresent(carrier.conversationId);
                    releaseSummaryAttempt(carrier, attemptId);
                    if (pendingStart !== undefined) out.push(pendingStart);
                    terminal = true;
                    out.push(event);
                    return { kind: 'done', value: undefined };
                  }
                  const aborted = isAbortEvent(event as { reason?: unknown }, signal);
                  if (aborted) await settleAbort(attemptId, carrier, errPayload);
                  else await settleFailure(attemptId, carrier, errPayload);
                  if (
                    !aborted &&
                    plan === undefined &&
                    !emittedVisibleOrTool &&
                    !hasAnyVisibleAssistantOutput(errPayload) &&
                    isLocationUnsupportedAdmissionFailure(errPayload) &&
                    hasRemainingLocationRetry(retryIndex + 1)
                  ) {
                    const startEvent = pendingStart;
                    return {
                      kind: 'retry',
                      deliverFallback: () => {
                        if (startEvent !== undefined) out.push(startEvent);
                        terminal = true;
                        out.push(event);
                      },
                    };
                  }
                  if (pendingStart !== undefined) out.push(pendingStart);
                  terminal = true;
                  out.push(event);
                  return { kind: 'done', value: undefined };
                }
                if (isNonStartContentEvent(event)) emittedVisibleOrTool = true;
                if (pendingStart !== undefined) {
                  out.push(pendingStart);
                  pendingStart = undefined;
                }
                out.push(event);
              }
              return { kind: 'done', value: undefined };
            } catch (error) {
              if (terminal) return { kind: 'done', value: undefined };
              if (attemptId === undefined) throw error;
              let deliveryError = error;
              try {
                await observations?.drain();
              } catch (observationError) {
                if (observationError !== error)
                  deliveryError = new AggregateError(
                    [error, observationError],
                    `${failureReason(error)}; observed usage persistence unavailable`,
                    { cause: error },
                  );
              }
              let settledCleanly = false;
              try {
                if (observations?.planUsage() !== undefined) {
                  await settleAttempt(attemptId, {
                    status: 'unknown',
                    planUsage: observations.planUsage(),
                    reason: failureReason(deliveryError),
                    usageFinal: false,
                  });
                  releaseSummaryAttempt(carrier, attemptId);
                } else if (signal?.aborted === true)
                  await settleAbort(attemptId, carrier, deliveryError);
                else await settleFailure(attemptId, carrier, deliveryError);
                settledCleanly = true;
              } catch (settlementError) {
                deliveryError = new AggregateError(
                  [error, settlementError],
                  `${failureReason(error)}; attempt settlement unavailable`,
                  { cause: error },
                );
              }
              if (
                settledCleanly &&
                plan === undefined &&
                signal?.aborted !== true &&
                !emittedVisibleOrTool &&
                isLocationUnsupportedAdmissionFailure(deliveryError) &&
                hasRemainingLocationRetry(retryIndex + 1)
              ) {
                const startEvent = pendingStart;
                const errEvent = denialErrorEvent(model, deliveryError);
                return {
                  kind: 'retry',
                  deliverFallback: () => {
                    if (startEvent !== undefined) out.push(startEvent);
                    terminal = true;
                    out.push(errEvent);
                  },
                };
              }
              const abortedFailure =
                signal?.aborted === true ||
                (typeof deliveryError === 'object' &&
                  deliveryError !== null &&
                  (deliveryError as { name?: unknown }).name === 'AbortError');
              if (pendingStart !== undefined) out.push(pendingStart);
              terminal = true;
              out.push(denialErrorEvent(model, deliveryError, abortedFailure));
              return { kind: 'done', value: undefined };
            }
          },
        });
      } catch (outerError) {
        if (!terminal) {
          const abortedOuter =
            signal?.aborted === true ||
            (typeof outerError === 'object' &&
              outerError !== null &&
              (outerError as { name?: unknown }).name === 'AbortError');
          terminal = true;
          out.push(denialErrorEvent(model, outerError, abortedOuter));
        }
      } finally {
        out.end();
      }
    })();
    return out;
  };

  // 对象字面量直接注解为 WrappedModels：各方法签名由接口上下文定型，无需逐个手写。
  const wrapped: WrappedModels = {
    __inner: inner,
    getProviders: () => inner.getProviders(),
    getProvider: (id) => inner.getProvider(id),
    getModels: (provider) => inner.getModels(provider),
    getModel: (provider, id) => inner.getModel(provider, id),
    getModelsOfType: (type, provider) => inner.getModelsOfType(type, provider),
    getModelOfType: (type, provider, id) => inner.getModelOfType(type, provider, id),
    getAllModels: (provider) => inner.getAllModels(provider),
    refresh: (options) => inner.refresh(options),
    checkAuth: (providerId, options) => inner.checkAuth(providerId, options),
    getAvailable: (providerId, options) => inner.getAvailable(providerId, options),
    getAvailableOfType: (type, providerId, options) =>
      inner.getAvailableOfType(type, providerId, options),
    getAllAvailable: (providerId, options) => inner.getAllAvailable(providerId, options),
    // getAuth 双 overload：union 参数分支委托（窄化到各自 overload）。
    getAuth: (
      providerOrModel: string | AnyModel,
      overrides?: NonNullable<Parameters<Models['getAuth']>[1]>,
    ) =>
      typeof providerOrModel === 'string'
        ? inner.getAuth(providerOrModel, overrides)
        : inner.getAuth(providerOrModel, overrides),
    login: (providerId, type, interaction, options) =>
      inner.login(providerId, type, interaction, options),
    logout: (providerId, options) => inner.logout(providerId, options),
    stream: (model, context, options) => inner.stream(model, context, options),
    complete: (model, context, options) => inner.complete(model, context, options),
    streamSimple: (model, context, options) => {
      const extracted = extractCarrier(options);
      if (extracted.carrier === undefined) return inner.streamSimple(model, context, options);
      const external = (inner as Models & NativeExternalModels)[EXTERNAL_MODELS]?.(
        extracted.carrier,
      );
      if (external)
        return external.stream(
          model,
          context.messages,
          extracted.options as ModelsSimpleStreamOptions | undefined,
          withModelHardLimits(extracted.carrier, model),
          services,
        );
      return admittedEventStream(
        model,
        withModelHardLimits(extracted.carrier, model),
        (extracted.options as ModelsSimpleStreamOptions | undefined)?.signal,
        () =>
          inner.streamSimple(
            model,
            context,
            extracted.options as ModelsSimpleStreamOptions | undefined,
          ),
      );
    },
    completeSimple: async (model, context, options) => {
      const extracted = extractCarrier(options);
      if (extracted.carrier === undefined) return inner.completeSimple(model, context, options);
      const carrier = withModelHardLimits(extracted.carrier, model);
      const { rollingChunk } = extracted;
      const streamOptions = extracted.options as ModelsSimpleStreamOptions | undefined;
      const passport = createRollingSummaryPassportTracker(
        services,
        carrier,
        rollingChunk,
        streamOptions?.signal,
        (e) => e instanceof ModelAdmissionDeniedError,
      );
      const { isIntermediateChunk } = passport;
      const findStaging = (attemptId: string) =>
        findUniqueCompactionStaging(compaction, carrier, attemptId);
      if (carrier.phase === 'compaction-summary' && projectCompactionRequest)
        context = await projectCompactionRequest(carrier, context);
      const external = (inner as Models & NativeExternalModels)[EXTERNAL_MODELS]?.(carrier);
      if (external?.supportsSummaryCarrier) {
        const message = await external
          .stream(model, context.messages, streamOptions, carrier, services, {
            tools: context.tools,
            ...(rollingChunk ? { rollingChunk } : {}),
            prepareSummary: async (admittedCarrier, attemptId) => {
              bindSummaryAttempt(carrier, attemptId);
              return services.prepareCompactionSummary(
                admittedCarrier,
                attemptId,
                () => findStaging(attemptId),
                rollingChunk,
              );
            },
          })
          .result()
          .catch((error) => {
            passport.clearOnThrow(error);
            throw error;
          });
        const admitted = passport.assertAdmitted(
          external.admissionFor(carrier),
          message,
          (r) => new ModelAdmissionDeniedError(r),
        );
        await services.assertCompactionSourceCurrent(carrier);
        bindSummaryAttempt(carrier, admitted.attemptId);
        passport.sync(admitted.attemptId, message, true);
        if (!isIntermediateChunk) {
          const summary = summaryOutcome(carrier, admitted.attemptId, message);
          if (summary.summaryTextSha256)
            await services.recordExternalSummaryQueued(
              admitted.attemptId,
              carrier,
              summary.summaryTextSha256,
            );
          else if (summary.releaseCompactionStaging)
            await compaction?.releaseAttemptQueued?.(carrier.conversationId, admitted.attemptId);
        } else if (summaryTextOf(message) === undefined) {
          if (typeof compaction?.releaseAttemptQueued === 'function')
            await compaction.releaseAttemptQueued(carrier.conversationId, admitted.attemptId);
          else compaction?.releaseAttempt(carrier.conversationId, admitted.attemptId);
        }
        return message;
      }
      const mainSummary = carrier.phase === 'compaction-summary' && isNativeGatewayModels(inner);
      return runWithAdmissionLocationRetry<AssistantMessage>({
        modelId: model.id,
        protocol: model.provider,
        signal: streamOptions?.signal,
        isDeniedByBudgetOrUnknown: (e) =>
          e instanceof ModelAdmissionDeniedError && isLocationRetryBlockedByAdmissionDenial(e),
        runAttempt: async (retryIndex) => {
          const admission = await beginAdmission(carrier);
          bindSummaryAttempt(carrier, admission.attemptId);
          await markDispatching(admission.attemptId);
          const observations = observeUsage(admission.attemptId, carrier);
          let plan: Awaited<ReturnType<typeof services.prepareChatgptPlanAttempt>> | undefined;
          try {
            const physicalAccounting = await preparePhysicalAccounting(admission.attemptId);
            await services.assertNativeSourceCurrent(carrier);
            const complete = () => inner.completeSimple(model, context, streamOptions);
            plan = await services.prepareChatgptPlanAttempt(carrier, admission.attemptId);
            let assertSummaryCurrent: (() => Promise<void>) | undefined;
            let message: AssistantMessage;
            if (mainSummary) {
              const assertCurrent = await services.prepareCompactionSummary(
                carrier,
                admission.attemptId,
                () => findStaging(admission.attemptId),
                rollingChunk,
              );
              assertSummaryCurrent = assertCurrent;
              message = await runWithNativeCompactionPreparationContext(
                {
                  projectPath: services.preparationProjectPath!,
                  assertCurrent,
                  onUsage: observations.onUsage,
                  physicalAccounting,
                  ...(plan === undefined ? {} : { plan, onPlanUsage: observations.onPlanUsage }),
                },
                complete,
              );
            } else {
              const preparation = await services.nativePreparationFlags(carrier);
              message = await runWithNativePreparationContext(
                buildPrepContext(
                  carrier,
                  admission.attemptId,
                  preparation,
                  observations,
                  physicalAccounting,
                  plan,
                ),
                complete,
              );
            }
            await observations.drain();
            const signalAborted = streamOptions?.signal?.aborted === true;
            if (
              plan !== undefined &&
              (message.stopReason === 'error' || message.stopReason === 'aborted')
            ) {
              passport.sync(admission.attemptId, message, false);
              await settleAttempt(admission.attemptId, {
                status: 'unknown',
                planUsage: observations.planUsage(),
                reason: failureReason(message),
                usageFinal: false,
              });
              releaseSummaryAttempt(carrier, admission.attemptId);
              return { kind: 'done', value: message };
            }
            if (
              plan === undefined &&
              !signalAborted &&
              message.stopReason === 'error' &&
              !hasAnyVisibleAssistantOutput(message) &&
              isLocationUnsupportedAdmissionFailure(message)
            ) {
              await settleFailure(admission.attemptId, carrier, message);
              if (hasRemainingLocationRetry(retryIndex + 1)) {
                return {
                  kind: 'retry',
                  deliverFallback: () => {
                    passport.sync(admission.attemptId, message, false);
                    return message;
                  },
                };
              }
              passport.sync(admission.attemptId, message, false);
              return { kind: 'done', value: message };
            }
            if (
              mainSummary &&
              (message.stopReason === 'error' || message.stopReason === 'aborted' || signalAborted)
            ) {
              passport.sync(admission.attemptId, message, false);
              if (message.stopReason === 'aborted' || signalAborted)
                await settleAbort(admission.attemptId, carrier, message);
              else await settleFailure(admission.attemptId, carrier, message);
              return { kind: 'done', value: message };
            }
            await assertSummaryCurrent?.();
            if (mainSummary && signalAborted) {
              passport.clearIfRolling();
              await settleAbort(admission.attemptId, carrier, message);
              return { kind: 'done', value: { ...message, stopReason: 'aborted' as const } };
            }
            const summary =
              isIntermediateChunk && summaryTextOf(message) !== undefined
                ? {}
                : summaryOutcome(carrier, admission.attemptId, message);
            passport.sync(admission.attemptId, message, false);
            const usageUnknown = usageUnknownReasonOf(message);
            await settleAttempt(admission.attemptId, {
              status: 'settled',
              ...(observations.planUsage() === undefined
                ? {}
                : { planUsage: observations.planUsage() }),
              ...(usageUnknown === undefined
                ? { usage: readUsageObject(message) }
                : { reason: `usage-unknown: ${usageUnknown}` }),
              ...summary,
            });
            const keepTask = isIntermediateChunk ? carrier.task : undefined;
            services.clearUnknownPresent(carrier.conversationId, keepTask);
            if (!mainSummary) await services.assertCompactionSourceCurrent(carrier);
            return { kind: 'done', value: message };
          } catch (error) {
            if (mainSummary && services.readAttempt(admission.attemptId)?.status === 'settled') {
              passport.clearOnThrow(error);
              throw error;
            }
            let failure = error;
            try {
              await observations.drain();
            } catch (observationError) {
              failure = observationError;
            }
            const aborted = streamOptions?.signal?.aborted === true;
            if (aborted) await settleAbort(admission.attemptId, carrier, failure);
            else await settleFailure(admission.attemptId, carrier, failure);
            if (
              !aborted &&
              plan === undefined &&
              isLocationUnsupportedAdmissionFailure(failure) &&
              hasRemainingLocationRetry(retryIndex + 1)
            ) {
              return {
                kind: 'retry',
                deliverFallback: () => {
                  passport.clearOnThrow(failure);
                  throw failure;
                },
              };
            }
            passport.clearOnThrow(error);
            throw failure;
          }
        },
      }).catch((err) => {
        passport.clearOnThrow(err);
        throw err;
      });
    },
    streamDeferred: (model, handle, options) => inner.streamDeferred(model, handle, options),
    fetchDeferred: async (model, handle, options) => {
      const extracted = extractCarrier(options);
      if (extracted.carrier === undefined) return inner.fetchDeferred(model, handle, options);
      const carrier = withModelHardLimits(extracted.carrier, model);
      // deferred poll 的查询/轮询费用独立记账（E-D03）：每次物理 poll 一行 attempt。
      const admission = await beginAdmission(carrier);
      await markDispatching(admission.attemptId);
      try {
        await services.assertNativeSourceCurrent(carrier);
        const message = await inner.fetchDeferred(
          model,
          handle,
          extracted.options as ModelsDeferredFetchOptions | undefined,
        );
        // MR-6 R1 Contract B：同 done 路径——未知 usage 不落已知账。
        const usageUnknown = usageUnknownReasonOf(message);
        await settleAttempt(admission.attemptId, {
          status: 'settled',
          ...(usageUnknown === undefined
            ? { usage: readUsageObject(message) }
            : { reason: `usage-unknown: ${usageUnknown}` }),
        });
        // leaf 5f-B 缺陷修复：同 streamSimple done 路径——trusted settled 清会话级
        // unknown admission hold。
        services.clearUnknownPresent(carrier.conversationId);
        await services.assertCompactionSourceCurrent(carrier);
        return message;
      } catch (error) {
        if (
          (extracted.options as ModelsDeferredFetchOptions | undefined)?.signal?.aborted === true
        ) {
          await settleAbort(admission.attemptId, carrier, error);
        } else {
          await settleFailure(admission.attemptId, carrier, error);
        }
        throw error;
      }
    },
    cancelDeferred: (model, handle, options) => inner.cancelDeferred(model, handle, options),
    generateImages: (model, context, options) => inner.generateImages(model, context, options),
    classify: (model, context, options) => inner.classify(model, context, options),
  };
  return wrapped;
}
