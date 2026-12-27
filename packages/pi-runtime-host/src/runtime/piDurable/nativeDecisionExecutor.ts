import {
  billableUsageSchema,
  decisionRequestSchema,
  type BillableUsage,
  type DecisionRequest,
  type DecisionResult,
  type ModelConfig,
} from '@closure/shared-contracts';
import {
  prepareDecisionRequest,
  parseDecisionResponse,
  parseDecisionUsage,
  dispatchGenerationCallRecord,
  type DecisionParseOptions,
  type DecisionPrepareOptions,
  type PreparedDecisionRequest,
  type SemifJobOutput,
} from '@closure/model-protocols';
import type { Usage } from '@earendil-works/pi-ai';
import type { PiGatewayServices, ModelAttemptSettlement } from './gatewayServices';
import type { FrozenDecisionSelection } from './nativeEnhancedCapture';
import type {
  NativeEnhancedDecisionAdmissionInput,
  NativeEnhancedDecisionContext,
} from './nativeEnhancedDecisionAdmission';
import { nativeDecisionIdentity as nativeSourceHash } from './nativeDecisionIdentity';
import {
  nativeDecisionBudgetActual,
  nativeDecisionBillingReceipt,
  type NativeDecisionUsageBound,
  type NativeDecisionBillingFacts,
} from './nativeDecisionBudget';
import { prepareNativeModelBudget, prepareNativeModelPriceSettlement } from './nativeModelBudget';
import {
  dispatchNativeDecisionHttp,
  NativeDecisionExecutionError,
  nativeDecisionTransportLimits,
  validateNativeDecisionLimits,
  type NativeDecisionTransportLimits,
} from './nativeDecisionHttp';
import {
  createNativeDecisionWorkspace,
  dispatchNativeDecisionSemif,
  type NativeDecisionWorkspace,
} from './nativeDecisionSemif';
import type {
  LocalLlamaDecisionBinding,
  LocalLlamaDecisionRuntime,
} from '../../model/localLlama/owner';

export interface NativeDecisionQualification {
  /** A host registration receipt, not a model-generated confidence claim. */
  readonly provenance: string;
  readonly rubricVersion: string;
  readonly adapterVersion: string;
  readonly modelRevision?: string;
  readonly prepareOptions?: Omit<DecisionPrepareOptions, 'semif'>;
  readonly parseOptions?: DecisionParseOptions;
  readonly usageUpperBound?: NativeDecisionUsageBound;
  readonly registeredFacts?: NativeDecisionBillingFacts;
  readonly semif?: Omit<
    NonNullable<DecisionPrepareOptions['semif']>,
    'inputPath' | 'outputPath'
  > & { readonly prefixArgs?: readonly string[] };
}
export interface NativeDecisionExecutorOptions {
  readonly services: Pick<
    PiGatewayServices,
    'markAttemptDispatchingQueued' | 'settleBudgetAttemptQueued'
  >;
  readonly selection: FrozenDecisionSelection;
  readonly qualification: NativeDecisionQualification;
  /** Existing private config reader. No resolveModel/chat adapter is involved. */
  readonly readModelConfig: () => Pick<ModelConfig, 'keys'> | Promise<Pick<ModelConfig, 'keys'>>;
  readonly admit: (input: NativeEnhancedDecisionAdmissionInput) => Promise<{ attemptId: string }>;
  readonly assertCurrent: (
    request: DecisionRequest,
    context: NativeEnhancedDecisionContext,
  ) => void;
  readonly revalidate: (
    request: DecisionRequest,
    context: NativeEnhancedDecisionContext,
  ) => Promise<void>;
  readonly privateRoot?: string;
  readonly projectId?: string;
  readonly limits?: Partial<NativeDecisionTransportLimits>;
  /** Original Main-owned runtime and existing LocalResources, never an arbitrary loopback server. */
  readonly localRuntime?: LocalLlamaDecisionRuntime;
}
export type NativeDecisionExecutor = (
  request: DecisionRequest,
  context: NativeEnhancedDecisionContext,
) => Promise<DecisionResult>;

function errorCode(error: unknown): string {
  return error instanceof NativeDecisionExecutionError ? error.code : 'judgment-failed';
}
function observedUsage(usage: BillableUsage | undefined, tokens?: number): Usage | undefined {
  if (!usage || usage.measurement !== 'actual') return undefined;
  return {
    ...(usage.inputTokens === undefined ? {} : { input: usage.inputTokens }),
    ...(usage.outputTokens === undefined ? {} : { output: usage.outputTokens }),
    ...(usage.thinkingTokens === undefined ? {} : { reasoning: usage.thinkingTokens }),
    ...(usage.cacheReadTokens === undefined ? {} : { cacheRead: usage.cacheReadTokens }),
    ...(tokens === undefined ? {} : { totalTokens: tokens }),
  } as Usage;
}

function semifUsage(
  prepared: Extract<PreparedDecisionRequest, { transport: 'semif-cli' }>,
  output: SemifJobOutput,
): BillableUsage | undefined {
  if (output.exitCode !== 0 || output.cancelled || output.timedOut || !output.outputJsonl.trim())
    return undefined;
  try {
    const rows: unknown[] = output.outputJsonl
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    if (rows.length !== prepared.request.questions.length) return undefined;
    const ids = new Set<string>();
    let inputTokens = 0;
    for (const value of rows) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      const row = value as {
        id?: unknown;
        input_tokens?: unknown;
        model?: { source?: unknown; revision?: unknown };
      };
      if (
        typeof row.id !== 'string' ||
        ids.has(row.id) ||
        !prepared.request.questions.some((q) => q.id === row.id) ||
        typeof row.input_tokens !== 'number' ||
        !Number.isSafeInteger(row.input_tokens) ||
        row.input_tokens < 1 ||
        row.input_tokens > prepared.maxTokens ||
        row.model?.source !== prepared.modelPath ||
        row.model.revision !== prepared.request.modelRevision
      )
        return undefined;
      ids.add(row.id);
      inputTokens += row.input_tokens;
    }
    return billableUsageSchema.parse({ measurement: 'actual', inputTokens });
  } catch {
    return undefined;
  } // Malformed billing evidence retains its full hold; answer parser reports the defect.
}

/** Host binds one frozen qualified selection. Each invocation gets an original
 * native admission and one physical attempt; there is no cache, retry, or queue. */
export function createNativeDecisionExecutor(
  options: NativeDecisionExecutorOptions,
): NativeDecisionExecutor {
  const selection = structuredClone(options.selection);
  const selectionIdentity = nativeSourceHash(selection);
  const { parseOptions, ...serializable } = options.qualification;
  const qualification = structuredClone(serializable);
  const policies: DecisionParseOptions = { ...parseOptions };
  const limits = { ...nativeDecisionTransportLimits, ...options.limits };
  validateNativeDecisionLimits(limits);
  async function credential() {
    const config = await options.readModelConfig();
    const key = config.keys.find((candidate) => candidate.id === selection.modelRef.keyId);
    const model = key?.models.find(
      (candidate) => candidate.id === selection.modelRef.modelId && candidate.enabled,
    );
    const current = {
      modelRef: selection.modelRef,
      connection: key?.decision,
      ...(model?.pricing === undefined ? {} : { pricing: model.pricing }),
    };
    if (
      !key ||
      !model ||
      model.capability !== 'decision' ||
      key.protocol !== 'openai-compatible' ||
      nativeSourceHash(current) !== selectionIdentity
    )
      throw new NativeDecisionExecutionError('frozen-selection-changed');
    return {
      id: key.id,
      protocol: key.protocol,
      decision: structuredClone(key.decision),
      ...(key.apiKey === undefined ? {} : { apiKey: key.apiKey }),
    };
  }
  return async (input, originalContext) => {
    const parsedRequest = decisionRequestSchema.parse(input);
    const request =
      parsedRequest.backend === 'llama-systemone' &&
      parsedRequest.modelRevision === undefined &&
      qualification.modelRevision !== undefined
        ? { ...parsedRequest, modelRevision: qualification.modelRevision }
        : parsedRequest;
    const context: NativeEnhancedDecisionContext = { ...originalContext };
    if (
      request.model.keyId !== selection.modelRef.keyId ||
      request.model.modelId !== selection.modelRef.modelId ||
      request.backend !== selection.connection.backend ||
      request.rubricVersion !== qualification.rubricVersion ||
      request.adapterVersion !== qualification.adapterVersion ||
      request.modelRevision !== qualification.modelRevision
    )
      throw new NativeDecisionExecutionError('request-selection-binding');
    if (request.questions.some((q) => q.type === 'noul') && !policies.resolveNoul)
      throw new NativeDecisionExecutionError('qualified-noul-policy-required');
    if (
      request.backend === 'semif' &&
      request.questions.some((q) => q.type === 'choice') &&
      !policies.selectSemifChoice
    )
      throw new NativeDecisionExecutionError('qualified-semif-choice-policy-required');
    if (
      qualification.registeredFacts?.zeroOutputTokens &&
      (request.backend === 'typesafe-systemone' || !qualification.registeredFacts.provenance.trim())
    ) {
      throw new NativeDecisionExecutionError('registered-zero-output-conflict');
    }
    let localBinding: LocalLlamaDecisionBinding | undefined;
    if (selection.connection.backend === 'llama-systemone') {
      if (!options.localRuntime || !qualification.prepareOptions?.llama)
        throw new NativeDecisionExecutionError('owned-local-runtime-required');
      localBinding = {
        endpoint: selection.connection.endpoint,
        modelRevision: request.modelRevision,
        llama: qualification.prepareOptions.llama,
      };
      options.localRuntime.assertSelection(localBinding);
    }
    await options.revalidate(request, context);
    options.assertCurrent(request, context);
    context.signal.throwIfAborted();
    const key = await credential();
    let workspace: NativeDecisionWorkspace | undefined;
    let cleanupConfirmed = true;
    let failed: unknown;
    let hasFailed = false;
    let parsedResult: ReturnType<typeof parseDecisionResponse>['result'] | undefined;
    let cleanupError: AggregateError | undefined;
    let attemptId: string | undefined;
    let dispatchStartedAt: number | undefined;
    let dispatchEndedAt: number | undefined;
    let billableUsage: BillableUsage | undefined;
    let success = false;
    const onDispatch = () => {
      dispatchStartedAt = Date.now();
    };
    try {
      if (request.backend === 'semif') {
        if (!options.privateRoot || !qualification.semif)
          throw new NativeDecisionExecutionError('qualified-semif-runtime-required');
        workspace = await createNativeDecisionWorkspace(options.privateRoot);
      }
      const prepared = prepareDecisionRequest(request, key, {
        ...qualification.prepareOptions,
        ...(workspace
          ? {
              semif: {
                ...qualification.semif!,
                inputPath: workspace.inputPath,
                outputPath: workspace.outputPath,
              },
            }
          : {}),
      });
      const billingReceipt = nativeDecisionBillingReceipt(
        prepared,
        selection,
        qualification.provenance,
        qualification.usageUpperBound,
        qualification.registeredFacts,
      );
      const envelope = prepareNativeModelBudget(billingReceipt.snapshot, billingReceipt.facts);
      const admitted = await options.admit({
        request,
        context,
        payloadSha256: nativeSourceHash(request),
        envelope,
        selectionIdentity,
        billingReceipt,
      });
      attemptId = admitted.attemptId;
      let claimed = false,
        settlementStarted = false;
      try {
        await options.services.markAttemptDispatchingQueued(admitted.attemptId);
        claimed = true;
        await options.revalidate(request, context);
        options.assertCurrent(request, context);
        context.signal.throwIfAborted();
        const currentKey = await credential();
        if (currentKey.apiKey !== key.apiKey)
          throw new NativeDecisionExecutionError('credential-changed');
        context.signal.throwIfAborted();
        const dispatch = () => {
          if (prepared.transport !== 'http')
            return dispatchNativeDecisionSemif(
              prepared,
              workspace!,
              context.signal,
              limits,
              onDispatch,
              qualification.semif?.prefixArgs,
            );
          if (localBinding) {
            const binding = localBinding;
            return options.localRuntime!.runDecision(
              binding,
              context.signal,
              async (owned, privateHeaders, liveEndpoint) => {
                // The shared physical slot can wait after the original claim.
                // Recheck original source/selection immediately before actual I/O.
                await options.revalidate(request, context);
                options.assertCurrent(request, context);
                const latest = await credential();
                if (latest.apiKey !== key.apiKey)
                  throw new NativeDecisionExecutionError('credential-changed');
                options.localRuntime!.assertSelection(binding);
                owned.throwIfAborted();
                const effectiveUrl =
                  liveEndpoint ??
                  options.localRuntime!.getRegistration?.()?.endpoint ??
                  prepared.url;
                return dispatchNativeDecisionHttp(
                  {
                    ...prepared,
                    url: effectiveUrl,
                    headers: { ...prepared.headers, ...privateHeaders },
                  },
                  owned,
                  limits,
                  onDispatch,
                );
              },
            );
          }
          return dispatchNativeDecisionHttp(prepared, context.signal, limits, onDispatch);
        };
        const response = await dispatch().finally(() => {
          dispatchEndedAt = Date.now();
        });
        const usage = (billableUsage =
          prepared.transport === 'http'
            ? parseDecisionUsage(
                request.backend as Exclude<DecisionRequest['backend'], 'semif'>,
                (response as { body: unknown }).body,
              )
            : semifUsage(prepared, response as SemifJobOutput));
        const actual = nativeDecisionBudgetActual(usage, qualification.registeredFacts);
        const priceCalculated = prepareNativeModelPriceSettlement(
          billingReceipt.snapshot,
          usage,
          billingReceipt.facts,
        );
        const observed = observedUsage(usage, actual?.tokens);
        settlementStarted = true;
        const settlement: ModelAttemptSettlement = {
          status: actual ? 'settled' : 'unknown',
          ...(actual ? { budgetActual: actual } : {}),
          ...(observed ? { usage: observed } : {}),
          ...(priceCalculated ? { priceCalculated } : {}),
          usageFinal: actual?.tokens !== undefined,
          reason: actual ? 'decision-reported-units' : 'usage-unknown:decision',
        };
        await options.services.settleBudgetAttemptQueued(admitted.attemptId, settlement);
        // Physical facts settle even when this response is late or semantically invalid.
        options.assertCurrent(request, context);
        context.signal.throwIfAborted();
        if (prepared.transport === 'http') {
          const http = response as { status: number; body: unknown };
          if (http.status < 200 || http.status >= 300)
            throw new NativeDecisionExecutionError(`http-status-${http.status}`);
          parsedResult = parseDecisionResponse(prepared, http.body, policies).result;
          success = true;
        } else {
          parsedResult = parseDecisionResponse(prepared, response, policies).result;
          success = true;
        }
      } catch (error) {
        if (error instanceof NativeDecisionExecutionError && error.code.includes('cleanup'))
          cleanupConfirmed = false;
        if (!settlementStarted && claimed) {
          settlementStarted = true;
          try {
            await options.services.settleBudgetAttemptQueued(admitted.attemptId, {
              status: dispatchStartedAt === undefined ? 'aborted' : 'unknown',
              reason: `decision:${errorCode(error)}`,
            });
          } catch (settlement) {
            throw new AggregateError(
              [error, settlement],
              'native-decision:execution-and-settlement-failed',
            );
          }
        }
        throw error;
      }
    } catch (error) {
      hasFailed = true;
      failed = error;
      if (error instanceof NativeDecisionExecutionError && error.code.includes('cleanup'))
        cleanupConfirmed = false;
    }
    try {
      if (workspace && cleanupConfirmed) await workspace.dispose();
    } catch (cleanup) {
      const primary = failed;
      success = false;
      failed = new NativeDecisionExecutionError('private-cleanup-failed');
      cleanupError = new AggregateError(
        primary === undefined ? [cleanup] : [primary, cleanup],
        'native-decision:private-cleanup-failed',
      );
    } finally {
      // Observation follows settlement (including rejected settlement attempts).
      // callId correlates the logical request; only the persisted attempt ID
      // identifies a physical dispatch for the unique global usage sink.
      if (dispatchStartedAt !== undefined)
        dispatchGenerationCallRecord({
          ts: dispatchStartedAt,
          protocol: key.protocol,
          keyId: selection.modelRef.keyId,
          modelId: selection.modelRef.modelId,
          taskType: `enhanced-decision:${request.purpose}`,
          callId: request.requestId,
          budgetAttemptId: attemptId,
          ...(options.projectId?.trim() ? { projectId: options.projectId.trim() } : {}),
          stream: false,
          success,
          latencyMs: dispatchEndedAt! - dispatchStartedAt,
          ...(billableUsage === undefined
            ? {}
            : {
                billableUsage,
                ...(billableUsage.inputTokens === undefined
                  ? {}
                  : { inputTokens: billableUsage.inputTokens }),
                ...(billableUsage.outputTokens === undefined
                  ? {}
                  : { outputTokens: billableUsage.outputTokens }),
                ...(billableUsage.thinkingTokens === undefined
                  ? {}
                  : { thinkingTokens: billableUsage.thinkingTokens }),
                ...(billableUsage.cacheReadTokens === undefined
                  ? {}
                  : { cacheReadTokens: billableUsage.cacheReadTokens }),
              }),
          ...(success
            ? {}
            : { errorKind: errorCode(failed), errorMessage: 'Native decision attempt failed.' }),
        });
    }
    if (cleanupError) throw cleanupError;
    if (hasFailed) throw failed;
    return parsedResult!;
  };
}
