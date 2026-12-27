import {
  createAssistantMessageEventStream,
  validateToolArguments,
  type AnyModel,
  type AssistantMessage,
  type AssistantMessageDiagnostic,
  type AssistantMessageEventStream,
  type Message,
  type ModelsSimpleStreamOptions,
  type Tool,
  type ToolCall,
  type Usage,
} from '@earendil-works/pi-ai';
import {
  classifyGenerationFailure,
  dispatchGenerationCallRecord,
  FallbackChainExhaustedError,
  ProtocolCapabilityError,
  resolveGenerationUsageProjectId,
  truncateForLedger,
  usageToLedgerTokenFields,
} from '@closure/model-protocols';
import { resolvePiTextCarrierApi } from '@closure/desktop-agent';
import {
  cliModelIdentitySchema,
  generationUsageSchema,
  type CliAssistantBatch,
  type CliCapabilities,
  type CliGenerationMessage,
  type CliModelIdentity,
  type CliPreparedTurn,
  type CliProviderAdapter,
  type CliToolReply,
  type CliTurnCallbacks,
  type CliTurnCompletion,
  type CliTurnInput,
  type GenerateFallbackEntry,
  type GenerationUsage,
  type Json,
  type ModelRef,
  type PiInvocationCarrier,
  type PiNativeGenerationControls,
  type PiNativeToolCall,
  type PiNativeToolExecutionResult,
  type PiNativeToolSpec,
  type ResolvedModel,
  type ThinkingControl,
} from '@closure/shared-contracts';
import { coerceToolArgumentsByJsonSchema } from '@closure/shared-contracts/agent-tools';
import type { PiGatewayServices } from '../piDurable/gatewayServices';
import type { CliProviderCompletionWrite } from '../piDurable/cliProviderCompletion';
import type {
  ExternalInvocationTarget,
  ExternalFallbackFailure,
} from '../piDurable/externalInvocationFacts';
import {
  PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE,
  PI_FALLBACK_DIAGNOSTIC_TYPE,
  mapTranscriptToWire,
  createEmitter,
} from '../piDurable/modelsGatewayTypes';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
const sameArguments = (left: unknown, right: unknown) =>
  canonicalJsonHash(left as Json) === canonicalJsonHash(right as Json);
import {
  createNativePhysicalCallAccounting,
  currentNativePreparationContext,
  runWithNativePreparationContext,
  type NativePhysicalCallAccounting,
} from '../piDurable/nativePreparationWitness';
import { nativeModelBillableUsage } from '../piDurable/nativeModelBudget';
import { imageContentToGenerationPart } from '../piDurable/nativeGenerationTransport';
import { getL3RuntimePorts } from '@closure/shell-core/core/l3RuntimePorts';
import { assertCliExecutionFiles, isCliConfigurationCheckFailure } from './providerRegistry';
import {
  currentNativeReleasePhase,
  isNativeReleaseConsent,
  registerNativeReleaseValidation,
  type NativeReleasePhase,
} from './nativeReleaseGuard';
import {
  captureRuntimeObservers,
  wireExternalTurnRuntimeCallbacks,
  type CapturedRuntimeObservers,
} from './acpPriorityContext';
import {
  AntigravityAcpContextResetError,
  AntigravityAcpInputTransferError,
  runAcpTerminalParkClose,
  waitForAcpTerminalParkCompletion,
} from './antigravityAcpTurn';
import {
  ACP_SUPPLEMENT_RETIRE_REASON,
  buildNativeInterruptedPartial,
  discardNativeConsumerDraft,
  freezeHttpFact,
  providerFailureText,
} from './antigravityAcpAdapterHelpers';
import {
  assertCliInvocationCapabilities,
  assertOrRetireNativeRelease,
  assertSummaryAnchorOrDegrade,
  buildNormalCloseAbortReason,
  collectSealedSummaryAdmissions,
  createTerminalRetireAbortProxy,
  findLatestFinalSummaryAdmission,
  isTerminalCompletionRetireFailure,
  mapGenerationUsageToPiUsage,
  mergeMonotonicGenerationUsage,
  splitProjectedSystemAndHistory,
  sumGenerationUsages,
} from './nativeExternalTurnLifecycleHelpers';
export { assertCliInvocationCapabilities };
import { canAdmitCompactionSummaryAttempt } from './antigravityAcpHangGuards';
import { getPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
const isReadonlyToolCall = (toolId: string, params?: unknown): boolean =>
  getPiDurableHostPorts().isReadonlyToolCall?.(toolId, params) ?? false;
export type {
  NativeExternalContextBoundary,
  NativeExternalPartial,
  NativeSupplementBoundary,
} from './nativeExternalTurnTypes';
import type {
  NativeExternalContextBoundary,
  NativeExternalPartial,
  NativeSupplementBoundary,
} from './nativeExternalTurnTypes';
export const EXTERNAL_USAGE = 'closure.external-usage';
export class NativeExternalFallbackConfigurationError extends Error {}
export interface NativeExternalCliFallbackCandidate {
  readonly adapter: CliProviderAdapter;
  readonly resolved: ResolvedModel;
  readonly ref: ModelRef;
  readonly mode: CliTurnInput['mode'];
  readonly tools: CliTurnInput['tools'];
  readonly capabilities: CliCapabilities;
  readonly executionSource?: import('@closure/shared-contracts').CliExecutionSource;
  readonly prepared?: CliPreparedTurn;
  readonly thinking?: ThinkingControl;
  readonly generation?: PiNativeGenerationControls;
  readonly maxOutputTokens?: number;
  readonly qualifyConsent: () => void | Promise<void>;
}
export interface NativeExternalHttpFallbackCandidate {
  readonly kind: 'http';
  readonly resolved: ResolvedModel;
  readonly ref: ModelRef;
  readonly hardLimits: NonNullable<PiInvocationCarrier['modelHardLimits']>;
  readonly qualifyConsent: () => void | Promise<void>;
  readonly dispatch: (
    messages: readonly Message[],
    options: ModelsSimpleStreamOptions | undefined,
    onDelta: (delta: import('@closure/model-protocols').GenerationDelta) => void,
    onUsage: (usage: GenerationUsage) => void,
  ) => Promise<{ message: AssistantMessage; usage?: GenerationUsage }>;
}
export type NativeExternalFallbackCandidate =
  NativeExternalCliFallbackCandidate | NativeExternalHttpFallbackCandidate;
export interface NativeExternalFallbacks {
  readonly entries: readonly GenerateFallbackEntry[];
  readonly qualify: (
    entry: GenerateFallbackEntry,
    index: number,
    physicalSessionId: string,
  ) => Promise<NativeExternalFallbackCandidate>;
  readonly onSelected?: (candidate: NativeExternalFallbackCandidate) => void;
}
type NativeExternalTurnInput = Omit<CliTurnInput, 'nativeReference' | 'protocol'> & {
  readonly protocol: ExternalInvocationTarget['protocol'];
};
export interface NativeExternalPhysicalSelection {
  readonly adapter: CliProviderAdapter;
  readonly input: NativeExternalTurnInput;
  readonly capabilities: CliCapabilities;
  readonly mediaModel: ResolvedModel;
  readonly qualifyConsent: () => void | Promise<void>;
  readonly boundary: NativeSupplementBoundary;
}
export interface NativeExternalPhysicalPreparation {
  readonly sessionId: string;
  readonly prepared?: CliPreparedTurn;
  readonly assertSource: (signal: AbortSignal) => Promise<void>;
}
export type NativeExternalPhysicalFactory = (
  carrier: PiInvocationCarrier,
  signal: AbortSignal,
  anchor: CliPreparedTurn,
  selection?: NativeExternalPhysicalSelection,
) => Promise<NativeExternalPhysicalPreparation>;
interface NativeExternalStreamPreparation {
  readonly tools?: readonly Tool[];
  readonly rollingChunk?: { readonly index: number; readonly total: number };
  readonly prepareSummary: (
    carrier: PiInvocationCarrier,
    attemptId: string,
  ) => Promise<() => Promise<void>>;
}
type SourceOptions = { readonly allowLiveDispatchingNativeOperationTools?: boolean };
const INGRESS_LIVE_OPTS: SourceOptions = { allowLiveDispatchingNativeOperationTools: true };
interface PhysicalScope {
  readonly isCurrentOwner: () => boolean;
  readonly beforeDispatch?: (carrier: PiInvocationCarrier, attemptId: string) => Promise<void>;
  readonly assertCurrent: (options?: SourceOptions) => Promise<void>;
  readonly assertAvailable: (phase?: NativeReleasePhase) => void;
  readonly round: (id: string) => void;
  readonly usage: (usage: GenerationUsage | undefined) => void;
  readonly invalidate: (error: unknown) => void;
}
interface PriorInvocation {
  readonly id: string;
  readonly carrier: PiInvocationCarrier;
  readonly target: ExternalInvocationTarget;
  usage?: GenerationUsage;
  readonly usageComplete: boolean;
  readonly identityEvents: Map<string, string>;
  readonly reportedModelIds: Set<string>;
}
interface PendingBatch {
  batch: CliAssistantBatch;
  assistant?: AssistantMessage;
  expected?: NativeToolSourceExpectation;
  sources: Map<string, NativeToolSourceFact>;
  replies: Map<string, CliToolReply>;
  resolve: (replies: readonly CliToolReply[]) => void;
  reject: (error: unknown) => void;
}

// Minted after settling a successful HTTP response.
export interface NativeHttpBoundaryReceipt {
  readonly kind: 'tool-batch' | 'final';
  readonly carrier: PiInvocationCarrier;
  readonly attemptId: string;
  readonly target: ExternalInvocationTarget;
  readonly assistant: AssistantMessage;
  readonly usage?: Usage;
  readonly usageComplete: boolean;
}
// Read from executing native ToolApi, never from provider arguments.
export interface NativeToolSourceFact {
  readonly toolTaskId: string;
  readonly assistantEntryId: string;
  readonly generationTaskId: string;
}
export interface NativeToolResultReceipt {
  readonly fact: NativeToolSourceFact;
  readonly message: Extract<Message, { role: 'toolResult' }>;
}
export interface NativeToolSourceExpectation {
  readonly kind: 'cli' | 'http';
  readonly carrier: PiInvocationCarrier;
  readonly originalCarrier: PiInvocationCarrier;
  readonly attemptId: string;
  readonly batchId: string;
  readonly assistant: AssistantMessage;
  readonly target: ExternalInvocationTarget;
  readonly originalRequestId: string;
}
export interface NativeExternalOwnerValidation {
  readonly assertSupplementSuccessor?: (
    owner: NativeExternalTurn,
    boundary: NativeSupplementBoundary,
    carrier: PiInvocationCarrier,
    messages: readonly Message[],
  ) => Promise<void>;
  readonly isCurrentOwner: (owner: NativeExternalTurn) => boolean;
  readonly assertSource?: (owner: NativeExternalTurn, options?: SourceOptions) => Promise<void>;
  readonly assertHttpSuccessor: (
    owner: NativeExternalTurn,
    receipt: NativeHttpBoundaryReceipt,
    carrier: PiInvocationCarrier,
    messages: readonly Message[],
  ) => Promise<void>;
  readonly assertToolSource: (
    owner: NativeExternalTurn,
    fact: NativeToolSourceFact,
    expected: NativeToolSourceExpectation,
    call: PiNativeToolCall,
  ) => Promise<void>;
  readonly readToolResults: (
    owner: NativeExternalTurn,
    expected: NativeToolSourceExpectation,
  ) => Promise<readonly NativeToolResultReceipt[]>;
}

function extractProjectedSystemAndHistory(
  messages: readonly Message[],
  fallbackSystem: string,
): { system: string; history: CliGenerationMessage[] } {
  return splitProjectedSystemAndHistory(
    mapTranscriptToWire(messages, { preserveToolFacts: true }).wireMessages,
    fallbackSystem,
  );
}

/** One physical CLI invocation. Ordinary tool generations reuse its attempt; an exact accepted supplement may start a separately qualified physical successor. */
class NativeExternalInvocation {
  private attemptId?: string;
  private originalCarrier?: PiInvocationCarrier;
  private latestCarrier?: PiInvocationCarrier;
  private interruption?: Promise<void>;
  private services?: PiGatewayServices;
  private consumer?: {
    model: AnyModel;
    stream: AssistantMessageEventStream;
    emitter: ReturnType<typeof createEmitter>;
  };
  private pending?: PendingBatch;
  private httpBoundary?: NativeHttpBoundaryReceipt;
  private completion?: CliTurnCompletion;
  private lastAssistant?: AssistantMessage;
  private retiredForSupplement = false;
  private retiredForCompletion = false;
  private retiringForCompletion?: Promise<void>;
  private completionUsageKnown = false;
  private failure?: unknown;
  private contextError?: AntigravityAcpContextResetError | AntigravityAcpInputTransferError;
  private contextBoundary?: NativeExternalContextBoundary;
  private firstFailure?: { kind: 'error' | 'aborted'; message: string };
  private started = false;
  private closed = false;
  private settlement?: Promise<void>;
  private physicalAccounting?: NativePhysicalCallAccounting;
  private cliPhysicalStarted = false;
  private closing?: Promise<void>;
  private observedUsage?: GenerationUsage;
  private usageEvents = new Map<string, string>();
  private modelIdentityEvents = new Map<string, string>();
  private reportedModelIds = new Set<string>();
  private identityWrites: Promise<void> = Promise.resolve();
  private usageWrites: Promise<void> = Promise.resolve();
  private visibleRounds = 0;
  private visibleRoundIds = new Set<string>();
  private nativeCompleted = false;
  private nativeBoundaryStop?: string;
  private terminalCommitted = false;
  private terminalStopping = false;
  private terminalParked = false;
  private interruptIssued = false;
  private imageSourceChecks = new Set<() => void>();
  private seen = new Set<string>();
  private hasMutatingToolCall = false;
  private controller = new AbortController();
  private running?: Promise<void>;
  private rootInput: NativeExternalTurnInput;
  private invocationIndex = 0;
  private producedDelta = false;
  private releasedNativeOutput = false;
  private cliStarted = false;
  private configurationFailure = false;
  private readonly toolEffects = new Set<string>();
  private readonly toolSources = new Map<string, string>();
  private priorInvocations: PriorInvocation[] = [];
  private httpCandidate?: NativeExternalHttpFallbackCandidate;
  private nativeMessages: readonly Message[] = [];
  private nativeOptions?: ModelsSimpleStreamOptions;
  private detachNativeSignal?: () => void;
  private retiredPredecessorAttemptId?: string;
  private fallbackDiagnosticCursor = 0;
  private fallbackTrace: { keyId: string; modelId: string; reason: string }[] = [];
  private attemptStartedAtMs = Date.now();
  private firstDeltaAtMs?: number;

  constructor(
    private adapter: CliProviderAdapter | undefined,
    private input: NativeExternalTurnInput,
    private qualifyConsent: () => void | Promise<void> = () => undefined,
    private readonly onInterrupt: (
      reason: string,
      partial?: NativeExternalPartial,
    ) => void | Promise<void> = () => undefined,
    private capabilities = adapter?.capabilities,
    private mediaModel?: ResolvedModel,
    private readonly fallbacks?: NativeExternalFallbacks,
    initialHttp?: NativeExternalHttpFallbackCandidate,
    private prepared?: CliPreparedTurn,
    private readonly physical?: PhysicalScope,
    private readonly assertHttpSuccessor?: (
      receipt: NativeHttpBoundaryReceipt,
      carrier: PiInvocationCarrier,
      messages: readonly Message[],
    ) => Promise<void>,
    private readonly assertToolSource?: (
      fact: NativeToolSourceFact,
      expected: NativeToolSourceExpectation,
      call: PiNativeToolCall,
    ) => Promise<void>,
    private readonly readToolResults?: (
      expected: NativeToolSourceExpectation,
    ) => Promise<readonly NativeToolResultReceipt[]>,
    private readonly supplementSelection?: NativeExternalPhysicalSelection,
    private readonly runtimeObservers: CapturedRuntimeObservers = captureRuntimeObservers(),
  ) {
    this.rootInput = input;
    this.httpCandidate = initialHttp;
    this.cliStarted = initialHttp === undefined;
    if (supplementSelection) {
      this.invocationIndex = supplementSelection.boundary.target.fallbackIndex;
      this.retiredPredecessorAttemptId =
        this.invocationIndex > 0 ? supplementSelection.boundary.attemptId : undefined;
    }
  }
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  failureOutcome() {
    return this.firstFailure === undefined ? undefined : { ...this.firstFailure };
  }
  private failureKind(error?: unknown): 'aborted' | 'error' {
    // Waiter owns its own listener; retired streams must not kill live turns.
    if (this.input.signal.aborted) return 'aborted';
    // Retired tool-bearing stream signal is not a caller Stop.
    return (
      this.firstFailure?.kind ??
      (this.controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
        ? 'aborted'
        : 'error')
    );
  }
  private failureSettlementStatus(): 'aborted' | 'unknown' {
    return this.failureKind(this.failure) === 'aborted' ? 'aborted' : 'unknown';
  }
  async markNativeCompleted(): Promise<void> {
    if (!this.httpCandidate && this.attemptId && this.services)
      await this.services.markExternalNativeCompletedQueued(this.attemptId);
    this.nativeCompleted = true;
  }
  isNativeCompleted(): boolean {
    return this.nativeCompleted;
  }
  retireForCompletion(): Promise<void> {
    if (this.retiredForCompletion) return Promise.resolve();
    return (this.retiringForCompletion ??= this.finishClose().then(() => {
      this.retiredForCompletion = true;
    }));
  }
  markNativeTerminalCommitted(): void {
    this.terminalCommitted = true;
  }
  markNativeBoundaryStopped(reason: string): void {
    this.nativeBoundaryStop = reason;
  }
  markNativeCompactionCompleted(): void {
    this.nativeCompleted = true;
  }
  hasCommittedSummary(): boolean {
    return this.completion !== undefined || this.nativeCompleted;
  }
  accountingFacts() {
    return {
      admission: this.originalAdmission(),
      visibleRounds: this.visibleRounds,
      usage: this.aggregateUsage(),
      usageComplete:
        this.priorInvocations.every((attempt) => attempt.usageComplete) && this.finalUsageKnown(),
    };
  }
  originalAdmission(): { taskId: string; attemptId: string } | undefined {
    return this.originalCarrier && this.attemptId
      ? { taskId: this.originalCarrier.task, attemptId: this.attemptId }
      : undefined;
  }
  preparedAnchor(): CliPreparedTurn | undefined {
    return this.firstFailure === undefined ? this.prepared : undefined;
  }
  failureError(): unknown {
    return this.failure;
  }
  supportsHttpSupplementResume(): boolean {
    // This outcome qualifies only the HTTP primary before any CLI fallback was used.
    return (
      this.httpCandidate !== undefined &&
      this.invocationIndex === 0 &&
      !this.cliStarted &&
      this.assertHttpSuccessor !== undefined
    );
  }
  async supplementBoundary(
    messages: readonly Message[],
  ): Promise<NativeSupplementBoundary | undefined> {
    if (this.supportsHttpSupplementResume()) {
      const receipt = this.httpBoundary;
      if (!receipt || this.firstFailure || this.closed) return undefined;
      let last = messages.length - 1;
      while (last >= 0 && messages[last].role !== 'assistant') last--;
      if (
        last < 0 ||
        !sameArguments(messages[last], receipt.assistant) ||
        !messages.slice(last + 1).some((message) => message.role === 'user')
      )
        return undefined;
      return {
        carrier: receipt.carrier,
        originalCarrier: receipt.carrier,
        attemptId: receipt.attemptId,
        target: receipt.target,
        assistant: receipt.assistant,
        pendingTools: receipt.kind === 'tool-batch',
      };
    }
    if (
      !this.lastAssistant ||
      !this.latestCarrier ||
      !this.originalCarrier ||
      !this.attemptId ||
      this.firstFailure ||
      this.closed
    )
      return undefined;
    let last = messages.length - 1;
    while (last >= 0 && messages[last].role !== 'assistant') last--;
    if (
      last < 0 ||
      !sameArguments(messages[last], this.lastAssistant) ||
      !messages.slice(last + 1).some((message) => message.role === 'user')
    )
      return undefined;
    if (this.pending) await this.committedBatchReplies(messages, this.pending);
    else if (!this.completion) throw new Error('cli-native-supplement-boundary-incomplete');
    return {
      carrier: this.latestCarrier,
      originalCarrier: this.originalCarrier,
      attemptId: this.attemptId,
      target: this.target(),
      assistant: this.lastAssistant,
      pendingTools: this.pending !== undefined,
    };
  }
  async retireForSupplement(): Promise<void> {
    if (this.retiredForSupplement) return;
    this.markNativeBoundaryStopped(ACP_SUPPLEMENT_RETIRE_REASON);
    // Retain the qualified source lease until outer cleanup.
    await this.finishClose();
    this.retiredForSupplement = true;
  }
  supportsSupplementReconstruction(): boolean {
    return (
      !this.httpCandidate &&
      !!this.adapter &&
      !!this.prepared &&
      !!this.input.executionSource &&
      !!this.capabilities &&
      !!this.mediaModel
    );
  }
  physicalSelection(boundary: NativeSupplementBoundary): NativeExternalPhysicalSelection {
    if (!this.supportsSupplementReconstruction())
      throw new Error('cli-native-supplement-qualified-resume-unavailable');
    return {
      adapter: this.adapter!,
      input: this.input,
      capabilities: this.capabilities!,
      mediaModel: this.mediaModel!,
      qualifyConsent: this.qualifyConsent,
      boundary,
    };
  }
  canContinueGeneration(): boolean {
    return (
      (this.pending !== undefined ||
        this.httpBoundary !== undefined ||
        (this.contextError !== undefined && this.contextBoundary === undefined)) &&
      this.firstFailure === undefined &&
      !this.closed &&
      !this.input.signal.aborted &&
      !this.controller.signal.aborted
    );
  }
  nativeCompactionBoundary(): NativeExternalContextBoundary | undefined {
    return this.contextBoundary;
  }
  async retireForNativeCompaction(): Promise<void> {
    if (!this.contextBoundary) throw new Error('cli-native-compaction-boundary-unavailable');
    await this.finishClose(); // Physical session already closed; source anchor remains until outer close.
  }
  canCloseNormally(): boolean {
    return (
      (this.nativeCompleted || this.nativeBoundaryStop !== undefined) &&
      this.firstFailure === undefined &&
      this.failure === undefined &&
      !this.configurationFailure &&
      !this.input.signal.aborted &&
      !this.controller.signal.aborted &&
      this.physical?.isCurrentOwner() === true
    );
  }
  stop(reason: string): void {
    if (!this.completion && !this.nativeCompleted) this.interrupt(reason, true);
  }
  async assertToolConsent(
    call: PiNativeToolCall,
    spec: PiNativeToolSpec,
    source?: NativeToolSourceFact,
  ): Promise<void> {
    try {
      await this.proveToolConsent(call, spec, source);
    } catch (error) {
      // Refused source/claim cannot downgrade to a recoverable tool error.
      if (!this.input.signal.aborted && !this.controller.signal.aborted) {
        this.firstFailure ??= {
          kind: this.failureKind(error),
          message: providerFailureText(error),
        };
        this.physical?.invalidate(error);
      }
      throw error;
    }
  }
  private async proveToolConsent(
    call: PiNativeToolCall,
    spec: PiNativeToolSpec,
    source?: NativeToolSourceFact,
  ): Promise<void> {
    if (
      this.input.mode === 'text-only' ||
      this.input.signal.aborted ||
      this.controller.signal.aborted
    )
      throw new Error('cli-native-tool-not-admitted');
    const calls = this.httpCandidate
      ? this.httpBoundary?.assistant.content.filter(
          (part): part is ToolCall => part.type === 'toolCall',
        )
      : this.pending?.batch.toolCalls;
    const index = calls?.findIndex((entry) => entry.id === call.callId) ?? -1;
    const declared = calls?.[index];
    const batchId = this.httpCandidate ? this.httpBoundary?.attemptId : this.pending?.batch.id;
    const accepted = this.httpCandidate ? this.httpBoundary : this.pending;
    const carrier = this.latestCarrier,
      originalCarrier = this.originalCarrier,
      attemptId = this.attemptId;
    const assistant = this.httpCandidate ? this.httpBoundary?.assistant : this.pending?.assistant;
    const effectId = `${batchId}:${call.callId}`;
    if (
      !declared ||
      !batchId ||
      call.callIndex !== index ||
      !call.sourceMessageId ||
      declared.name !== call.toolName ||
      spec.id !== call.toolName
    )
      throw new Error('cli-native-tool-occurrence-mismatch');
    if (this.toolSources.has(batchId) && this.toolSources.get(batchId) !== call.sourceMessageId)
      throw new Error('cli-native-tool-occurrence-mismatch:source');
    if (this.toolEffects.has(effectId))
      throw new Error('cli-native-tool-occurrence-mismatch:duplicate');
    const normalized: unknown = validateToolArguments(
      {
        name: spec.id,
        description: spec.description,
        parameters: spec.parametersJson as Tool['parameters'],
      },
      {
        type: 'toolCall',
        id: declared.id,
        name: declared.name,
        arguments: structuredClone(declared.arguments) as ToolCall['arguments'],
      },
    );
    if (!sameArguments(normalized, call.args))
      throw new Error('cli-native-tool-occurrence-mismatch');
    // Reserve native effect before async source/consent checks.
    this.toolEffects.add(effectId);
    this.toolSources.set(batchId, call.sourceMessageId);
    if (
      !source ||
      !carrier ||
      !originalCarrier ||
      !attemptId ||
      !assistant ||
      !this.assertToolSource
    )
      throw new Error('cli-native-tool-source-unavailable');
    const expected = this.httpCandidate
      ? freezeHttpFact(
          structuredClone({
            kind: 'http' as const,
            carrier,
            originalCarrier,
            attemptId,
            batchId,
            assistant,
            target: this.target(),
            originalRequestId: this.rootInput.requestId,
          }),
        )
      : this.pending!.expected;
    if (!expected) throw new Error('cli-native-tool-source-unavailable');
    const assertBatch = () => {
      call.abort?.throwIfAborted();
      if (
        this.closed ||
        this.firstFailure ||
        this.input.signal.aborted ||
        this.controller.signal.aborted ||
        (this.httpCandidate ? this.httpBoundary : this.pending) !== accepted ||
        this.latestCarrier !== carrier ||
        this.originalCarrier !== originalCarrier ||
        this.attemptId !== attemptId
      )
        throw new Error('cli-native-tool-not-admitted');
    };
    assertBatch();
    await this.assertToolSource(source, expected, call);
    await this.qualifyConsent();
    await this.assertPreparedCurrent();
    assertBatch();
    await this.assertToolSource(source, expected, call);
    assertBatch();
    if (this.pending && this.pending === accepted)
      this.pending.sources.set(call.callId, Object.freeze({ ...source }));
  }
  private async assertPreparedCurrent(options?: SourceOptions): Promise<void> {
    try {
      await this.physical?.assertCurrent(options);
      if (this.httpCandidate) return;
      if (this.adapter?.resolveExecutable && !this.prepared)
        throw new Error('cli-native-configuration-witness-unavailable');
      await this.prepared?.assertCurrent(this.controller.signal);
    } catch (error) {
      if (!this.controller.signal.aborted && !this.input.signal.aborted) {
        this.configurationFailure = true;
        if (
          !(
            error instanceof Error &&
            (error.name === 'AbortError' || error.name === 'TimeoutError')
          )
        ) {
          this.firstFailure ??= {
            kind: this.failureKind(error),
            message: providerFailureText(error),
          };
        }
        this.physical?.invalidate(error);
      }
      throw error;
    }
  }

  private assertMediaReleaseAvailable(
    attemptId: string,
    phase: NativeReleasePhase = 'continuation',
    mediaAccess = true,
  ): void {
    assertOrRetireNativeRelease({
      attemptMismatch: this.attemptId !== attemptId,
      nativeCompleted: this.nativeCompleted,
      closed: this.closed,
      inputAborted: this.input.signal.aborted,
      controllerAborted: this.controller.signal.aborted,
      controllerAbortReason: this.controller.signal.reason,
      hasFailure: this.firstFailure !== undefined || this.failure !== undefined,
      mediaAccess,
      releasePhase: phase,
    });
    this.physical?.assertAvailable(phase);
  }

  private async validateComposedRelease(
    attemptId: string,
    prepared: CliPreparedTurn,
    phase: NativeReleasePhase,
  ): Promise<void> {
    this.assertMediaReleaseAvailable(attemptId, phase, false);
    if (this.prepared !== prepared || !isNativeReleaseConsent(this.qualifyConsent))
      throw new Error('cli-native-release-owner-mismatch');
    const opts = phase === 'ingress-in-flight' ? INGRESS_LIVE_OPTS : undefined;
    const { latestCarrier, originalCarrier, services } = this;
    await services!.assertExternalContinuation(latestCarrier!, originalCarrier!, attemptId, opts);
    this.qualifyConsent();
    for (const check of this.imageSourceChecks) check();
    if (this.capabilities?.dynamicTools === 'rebuild' && this.input.executionSource)
      await assertCliExecutionFiles(this.input.executionSource, this.controller.signal);
    await this.assertPreparedCurrent(opts);
    if (this.prepared !== prepared || !isNativeReleaseConsent(this.qualifyConsent))
      throw new Error('cli-native-release-owner-mismatch');
    this.qualifyConsent();
    for (const check of this.imageSourceChecks) check();
    this.assertMediaReleaseAvailable(attemptId, phase, false);
  }

  stream(
    model: AnyModel,
    messages: readonly Message[],
    options: ModelsSimpleStreamOptions | undefined,
    carrier: PiInvocationCarrier,
    services: PiGatewayServices,
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    if (this.consumer || this.closed) throw new Error('cli-native-owner-unavailable');
    this.consumer = { model, stream, emitter: createEmitter(stream, model) };
    this.updatePartialTarget();
    this.latestCarrier = carrier;
    this.nativeMessages = messages;
    this.nativeOptions = options;
    this.services = services;
    // Per-task abort listener owned strictly by the current stream.
    this.detachNativeSignal?.();
    if (options?.signal && options.signal !== this.input.signal) {
      const signal = options.signal;
      const abort = () => {
        if (this.consumer?.stream === stream) this.abortFromSignal(signal);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.detachNativeSignal = () => {
        signal.removeEventListener('abort', abort);
        this.detachNativeSignal = undefined;
      };
      if (signal.aborted) abort();
    }
    if (this.controller.signal.aborted) return stream;
    void this.advance(messages, options, carrier).catch((error) => this.fail(error));
    return stream;
  }

  private async advance(
    _messages: readonly Message[],
    options: ModelsSimpleStreamOptions | undefined,
    carrier: PiInvocationCarrier,
  ): Promise<void> {
    if (this.input.signal.aborted || options?.signal?.aborted)
      throw new DOMException('CLI turn aborted', 'AbortError');
    if (this.contextError) {
      if (this.pending) {
        await this.committedBatchReplies(_messages, this.pending);
        this.pending.reject(this.contextError);
        this.pending = undefined;
      }
      this.emitContextOverflow();
      return;
    }
    if (!this.started) {
      this.started = true;
      const projected = extractProjectedSystemAndHistory(_messages, this.input.system);
      const system = projected.system;
      let history: CliGenerationMessage[] = projected.history;
      carrier = this.httpCandidate
        ? { ...carrier, modelHardLimits: this.httpCandidate.hardLimits }
        : { ...carrier, cliBudget: this.input.budget };
      this.originalCarrier = carrier;
      await this.assertPreparedCurrent();
      this.physical?.assertAvailable();
      const admission = await this.services!.beginModelAttemptQueued(
        carrier,
        this.target(),
        this.supplementSelection &&
          this.target().previousAttemptId === this.supplementSelection.boundary.attemptId
          ? { boundary: this.supplementSelection.boundary, messages: this.nativeMessages }
          : undefined,
      );
      this.attemptId = admission.attemptId;
      if (this.httpCandidate)
        this.physicalAccounting = createNativePhysicalCallAccounting(
          this.attemptId,
          await this.services!.nativeModelBudgetReceipt(this.attemptId),
        );
      this.attemptStartedAtMs = Date.now();
      this.firstDeltaAtMs = undefined;
      await this.services!.markAttemptDispatchingQueued(this.attemptId);
      await this.physical?.beforeDispatch?.(carrier, this.attemptId);
      // Cancellation stops the self-owned provider and every pending result waiter.
      this.input.signal.addEventListener('abort', this.onAbort, { once: true });
      if (this.input.signal.aborted) {
        this.onAbort();
        throw this.controller.signal.reason;
      }
      if (!this.httpCandidate) history = await this.prepareCliHistory(history, carrier);
      if (this.controller.signal.aborted) throw this.controller.signal.reason;
      this.running = this.runInvocation(system, history, carrier)
        .then((completion) => this.finishInvocation(completion))
        .catch((error) => this.finishFailedInvocation(error));
    } else if (this.httpCandidate) {
      // Reserve response before async verification to prevent replay races.
      const receipt = this.httpBoundary;
      this.httpBoundary = undefined;
      if (!receipt || !this.assertHttpSuccessor)
        throw new Error('native-http-successor-receipt-unavailable');
      if (this.input.signal.aborted || this.controller.signal.aborted)
        throw this.controller.signal.reason ?? this.input.signal.reason;
      await this.assertHttpSuccessor(receipt, carrier, _messages);
      if (
        this.closed ||
        this.firstFailure ||
        this.input.signal.aborted ||
        this.controller.signal.aborted ||
        options?.signal?.aborted
      )
        throw new Error('native-http-successor-owner-unavailable');
      await this.qualifyConsent();
      await this.assertPreparedCurrent();
      if (
        this.closed ||
        this.input.signal.aborted ||
        this.controller.signal.aborted ||
        options?.signal?.aborted
      )
        throw new Error('native-http-successor-owner-unavailable');
      this.retainInvocation();
      this.resetInvocation();
      await this.admitSelectedInvocation(carrier);
      const { system, history } = extractProjectedSystemAndHistory(_messages, '');
      this.running = this.runInvocation(system, history, carrier)
        .then((completion) => this.finishInvocation(completion))
        .catch(async (error) => {
          this.failure ??= error;
          try {
            await this.settle(this.failureSettlementStatus());
          } catch (saveError) {
            if (error instanceof Error) Object.assign(error, { accountingFailure: saveError });
          } finally {
            this.fail(error);
          }
        });
    } else {
      // Coordination boundary: requalify before releasing any withheld result.
      await this.services!.assertExternalContinuation(
        carrier,
        this.originalCarrier!,
        this.attemptId!,
      );
      await this.qualifyConsent();
      for (const check of this.imageSourceChecks) check();
      if (this.pending) {
        if (this.input.signal.aborted || this.controller.signal.aborted)
          throw new DOMException('CLI turn aborted', 'AbortError');
        const pending = this.pending;
        let replies = await this.committedBatchReplies(_messages, pending);
        if (replies.some((reply) => reply.parts?.some((part) => part.type === 'image'))) {
          const prepared = await this.prepareCliHistory(
            replies.map((reply) => ({
              role: 'tool',
              toolCallId: reply.id,
              content: reply.output,
              parts: reply.parts,
              isError: reply.isError,
            })),
            carrier,
            true,
          );
          replies = replies.map((reply, index) => ({
            ...reply,
            parts: prepared[index].parts,
            output: prepared[index]
              .parts!.filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join(''),
          }));
        }
        if (this.capabilities?.dynamicTools === 'rebuild' && this.input.executionSource) {
          await assertCliExecutionFiles(this.input.executionSource, this.controller.signal);
        }
        await this.assertPreparedCurrent();
        this.physical?.assertAvailable();
        for (const check of this.imageSourceChecks) check();
        this.input.signal.throwIfAborted();
        this.controller.signal.throwIfAborted();
        this.pending = undefined;
        pending.resolve(replies);
      } else if (this.completion) this.emitCompletion();
      else if (this.failure) throw this.failure;
    }
  }

  private async finishFailedInvocation(error: unknown): Promise<void> {
    if (
      this.terminalStopping ||
      isTerminalCompletionRetireFailure({
        nativeCompleted: this.nativeCompleted,
        inputAborted: this.input.signal.aborted,
        hasFirstFailure: this.firstFailure !== undefined,
        error,
      })
    ) {
      this.terminalStopping = true;
      await this.settle('unknown');
      return;
    }
    this.failure ??= error;
    try {
      await this.usageWrites;
      await this.settle(this.failureSettlementStatus());
    } catch (saveError) {
      if (error instanceof Error) Object.assign(error, { accountingFailure: saveError });
      this.fail(error);
      return;
    }
    if (
      (error instanceof AntigravityAcpContextResetError ||
        error instanceof AntigravityAcpInputTransferError) &&
      !('cleanupFailure' in error) &&
      this.originalCarrier?.phase === 'generation' &&
      !this.input.signal.aborted &&
      !this.controller.signal.aborted &&
      !this.firstFailure
    ) {
      try {
        await this.adapter?.cancel?.(this.input.sessionId, 'native-context-compaction');
        this.input.signal.throwIfAborted();
        this.controller.signal.throwIfAborted();
        this.contextError = error;
        this.detachNativeSignal?.();
        this.emitContextOverflow();
        return;
      } catch (cleanup) {
        if (error instanceof Error) Object.assign(error, { cleanupFailure: cleanup });
      }
    }
    this.fail(error);
  }

  private emitContextOverflow(): void {
    if (
      !this.consumer ||
      !this.contextError ||
      !this.latestCarrier ||
      !this.originalCarrier ||
      !this.attemptId
    )
      return;
    this.contextBoundary = {
      carrier: this.latestCarrier,
      originalCarrier: this.originalCarrier,
      attemptId: this.attemptId,
      target: this.target(),
    };
    this.detachNativeSignal?.();
    const message = this.message({
      id: 'context-overflow',
      text: '',
      toolCalls: [],
      boundary: 'completed',
      usage: this.observedUsage,
    });
    // Audit assistant only; never retain uncommitted provider text/summary.
    message.content = [];
    message.stopReason = 'error';
    message.errorMessage = `request_too_large: ${this.contextError.code}; native compaction required`;
    this.consumer.stream.push({ type: 'error', reason: 'error', error: message });
    this.consumer.stream.end();
    this.consumer = undefined;
  }

  private async finishInvocation(completion: CliTurnCompletion | undefined): Promise<void> {
    if (completion === undefined) return;
    if (this.terminalStopping) {
      this.terminalParked = true;
      if (completion.usage) this.observeUsage(completion.usage, 'shutdown-completion');
      await this.settle('unknown');
      return;
    }
    if (
      this.input.signal.aborted ||
      this.controller.signal.aborted ||
      this.firstFailure ||
      this.failure
    ) {
      // Late return usage stays in ledger; never final settlement.
      if (completion.usage) this.observeUsage(completion.usage, 'interrupted-completion');
      throw (
        this.input.signal.reason ??
        this.controller.signal.reason ??
        this.failure ??
        new Error('cli-provider-completion-not-current')
      );
    }
    // Returned snapshot is provisional; never releases original hold.
    const usageKnown =
      completion.usageComplete === true && completion.usage?.totalTokens !== undefined;
    this.completionUsageKnown = false;
    if (completion.usage && !this.observeUsage(completion.usage, 'completion')) {
      throw new Error('cli-observed-completion-usage-invalid');
    }
    await this.usageWrites;
    if (completion.reportedModelIds !== undefined) {
      if (!completion.reportedModelIds.length)
        throw new Error('cli-observed-model-identity-invalid');
      for (const id of completion.reportedModelIds)
        this.observeModelIdentity(
          { requestedModelId: this.input.modelId, reportedModelId: id },
          `completion-model:${id}`,
        );
    }
    const attemptId = this.attemptId,
      originalCarrier = this.originalCarrier;
    const assertLive = () => {
      this.input.signal.throwIfAborted();
      this.controller.signal.throwIfAborted();
      this.nativeOptions?.signal?.throwIfAborted();
      if (
        this.firstFailure !== undefined ||
        this.failure !== undefined ||
        this.terminalStopping ||
        this.closed ||
        this.nativeBoundaryStop !== undefined ||
        this.terminalCommitted ||
        this.pending !== undefined ||
        attemptId === undefined ||
        originalCarrier === undefined ||
        this.attemptId !== attemptId ||
        this.originalCarrier !== originalCarrier ||
        (this.physical !== undefined && !this.physical.isCurrentOwner())
      )
        throw new Error('cli-provider-completion-not-current');
    };
    assertLive();
    // Drain writes before final audit; assertLive is re-checked in SQL tx.
    await this.identityWrites;
    await this.assertPreparedCurrent();
    assertLive();
    await this.settle(
      'settled',
      this.httpCandidate
        ? undefined
        : {
            carrier: this.originalCarrier!,
            target: this.target(),
            originalRequestId: this.rootInput.requestId,
            text: completion.text,
            ...(completion.reasoning ? { reasoning: completion.reasoning } : {}),
            assertLive,
          },
      usageKnown,
    );
    this.completionUsageKnown = usageKnown;
    assertLive();
    this.completion = completion.usage ? { ...completion, usage: this.observedUsage } : completion;
    const oc = this.originalCarrier!;
    const keep = oc.phase === 'compaction-summary' ? oc.task : undefined;
    this.services!.clearUnknownPresent(oc.conversationId, keep);
    this.emitCompletion();
  }

  private async committedBatchReplies(
    messages: readonly Message[],
    pending: PendingBatch,
  ): Promise<readonly CliToolReply[]> {
    let assistantIndex = messages.length - 1;
    while (assistantIndex >= 0 && messages[assistantIndex].role !== 'assistant') --assistantIndex;
    const assistant = messages[assistantIndex];
    if (assistant?.role !== 'assistant') throw new Error('cli-native-tool-batch-incomplete');
    const diagnostic = assistant.diagnostics?.find((entry) => entry.type === EXTERNAL_USAGE);
    const details = diagnostic?.details;
    if (
      details === null ||
      typeof details !== 'object' ||
      Array.isArray(details) ||
      details.invocationAttemptId !== this.attemptId ||
      details.assistantBatchId !== pending.batch.id
    ) {
      throw new Error('cli-native-tool-occurrence-mismatch');
    }
    const calls = assistant.content.filter((part) => part.type === 'toolCall');
    if (
      calls.length !== pending.batch.toolCalls.length ||
      calls.some((call, index) => {
        const declared = pending.batch.toolCalls[index];
        return (
          call.id !== declared.id ||
          call.name !== declared.name ||
          !sameArguments(call.arguments, declared.arguments)
        );
      })
    )
      throw new Error('cli-native-tool-occurrence-mismatch');
    if (!pending.expected || !this.readToolResults)
      throw new Error('cli-native-tool-result-verifier-unavailable');
    const finalized = await this.readToolResults(pending.expected);
    this.controller.signal.throwIfAborted();
    this.input.signal.throwIfAborted();
    if (this.pending !== pending || this.closed)
      throw new Error('cli-native-tool-result-owner-unavailable');
    if (
      finalized.length !== calls.length ||
      new Set(finalized.map((receipt) => receipt.message.toolCallId)).size !== calls.length
    ) {
      throw new Error('cli-native-tool-result-receipt-mismatch');
    }
    const replies = new Map<string, CliToolReply>();
    for (const message of messages.slice(assistantIndex + 1)) {
      if (message.role !== 'toolResult') continue;
      const declared = pending.batch.toolCalls.find((call) => call.id === message.toolCallId);
      if (!declared || declared.name !== message.toolName)
        throw new Error('cli-native-tool-occurrence-mismatch');
      if (replies.has(message.toolCallId)) throw new Error('cli-native-tool-result-duplicate');
      const reply = {
        id: message.toolCallId,
        output: message.content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
        isError: message.isError === true,
        ...(message.content.some((part) => part.type === 'image')
          ? { parts: message.content.map((part) => ({ ...part })) }
          : {}),
        ...(message.details !== null &&
        typeof message.details === 'object' &&
        !Array.isArray(message.details)
          ? { metadata: message.details as Record<string, unknown> }
          : {}),
      };
      const execution = pending.replies.get(message.toolCallId);
      const receipt = finalized.find((value) => value.message.toolCallId === message.toolCallId);
      // Validate tool receipt against the native finalized result.
      if (
        !receipt ||
        !sameArguments(message, receipt.message) ||
        (execution === undefined
          ? !reply.isError
          : !sameArguments(pending.sources.get(message.toolCallId), receipt.fact))
      ) {
        throw new Error('cli-native-tool-occurrence-mismatch');
      }
      replies.set(message.toolCallId, reply);
    }
    if (replies.size !== pending.batch.toolCalls.length)
      throw new Error('cli-native-tool-batch-incomplete');
    return pending.batch.toolCalls.map((call) => replies.get(call.id)!);
  }

  async acceptToolResult(
    call: PiNativeToolCall,
    result: PiNativeToolExecutionResult,
    spec: PiNativeToolSpec,
  ): Promise<void> {
    if (this.httpCandidate) return; // The stock native tool result is the HTTP successor input.
    const pending = this.pending;
    const declared = pending?.batch.toolCalls.find((entry) => entry.id === call.callId);
    if (!pending || !declared || declared.name !== call.toolName || spec.id !== call.toolName)
      throw new Error('cli-native-tool-occurrence-mismatch');
    // Native validation coerces primitives and strips optional nulls.
    const prepared: unknown = validateToolArguments(
      {
        name: spec.id,
        description: spec.description,
        parameters: spec.parametersJson as import('@earendil-works/pi-ai').Tool['parameters'],
      },
      {
        type: 'toolCall',
        id: declared.id,
        name: declared.name,
        arguments: structuredClone(declared.arguments) as ToolCall['arguments'],
      },
    );
    if (!sameArguments(prepared, call.args)) throw new Error('cli-native-tool-occurrence-mismatch');
    if (pending.replies.has(call.callId)) throw new Error('cli-native-tool-result-duplicate');
    pending.replies.set(call.callId, {
      id: call.callId,
      output: result.output,
      isError: result.isError === true,
      ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
    });
  }
  async refreshTools(tools: CliTurnInput['tools']): Promise<void> {
    const nextTools = structuredClone(tools);
    this.input = { ...this.input, tools: nextTools };
    this.rootInput = { ...this.rootInput, tools: nextTools };
    if (!this.terminalCommitted && !this.httpCandidate)
      await this.adapter?.refreshTools?.(this.input.sessionId, nextTools);
  }

  private target(): ExternalInvocationTarget {
    return {
      protocol: this.httpCandidate
        ? (this.httpCandidate.resolved.protocol as ExternalInvocationTarget['protocol'])
        : this.input.protocol,
      ...(this.httpCandidate
        ? { hardLimits: this.httpCandidate.hardLimits }
        : this.input.executionSource
          ? { executionSource: this.input.executionSource }
          : {}),
      modelRef: { keyId: this.input.keyId, modelId: this.input.modelId },
      fallbackIndex: this.invocationIndex,
      ...(this.retiredPredecessorAttemptId
        ? { previousAttemptId: this.retiredPredecessorAttemptId }
        : {}),
    };
  }
  private aggregateUsage(): GenerationUsage | undefined {
    return sumGenerationUsages([
      ...this.priorInvocations.map((attempt) => attempt.usage),
      this.observedUsage,
    ]);
  }
  private async runInvocation(
    system: string,
    history: CliGenerationMessage[],
    carrier: PiInvocationCarrier,
  ): Promise<CliTurnCompletion | undefined> {
    for (;;) {
      const attemptId = this.attemptId!;
      const index = this.invocationIndex;
      try {
        if (this.httpCandidate) {
          await this.dispatchHttpRound(this.originalCarrier!);
          return undefined;
        }
        if (!this.adapter || this.input.protocol !== this.adapter.protocol)
          throw new NativeExternalFallbackConfigurationError('CLI adapter selection unavailable');
        if (this.input.executionSource)
          await assertCliExecutionFiles(this.input.executionSource, this.controller.signal);
        await this.qualifyConsent();
        await this.assertPreparedCurrent();
        this.physical?.assertAvailable();
        this.cliPhysicalStarted = true;
        this.attemptStartedAtMs = Date.now();
        const managedCliTurnInput = {
          baseInput: {
            ...this.input,
            protocol: this.adapter.protocol,
            system,
            messages: history,
            signal: this.controller.signal,
            budget: this.rootInput.budget,
            nativeReference: {
              conversationId: String(carrier.conversationId),
              taskId: String(carrier.task),
              attemptId,
              originalRequestId: this.rootInput.requestId,
              ...(carrier.cutoff === undefined ? {} : { entryId: String(carrier.cutoff) }),
            },
          },
          prepContext: currentNativePreparationContext(),
          adapter: this.adapter,
          getPrepared: () => this.prepared,
          setPrepared: (next: typeof this.prepared) => {
            this.prepared = next;
          },
          assertPreparedCurrent: () => this.assertPreparedCurrent(),
          modelVision: this.mediaModel?.vision,
          buildCallbacks: () =>
            wireExternalTurnRuntimeCallbacks(
              {
                onModelIdentity: (identity, id) =>
                  this.attemptId !== attemptId
                    ? this.observeRetiredIdentity(attemptId, identity, id)
                    : this.observeModelIdentity(identity, id),
                onDelta: (field, text) =>
                  this.attemptId !== attemptId
                    ? this.fail(new Error('cli-native-retired-provider-output'))
                    : this.emitDelta(field, text),
                onAttemptDiscarded: () =>
                  void discardNativeConsumerDraft(
                    this.consumer,
                    this.attemptId === attemptId &&
                      !this.contextError &&
                      !this.releasedNativeOutput &&
                      !this.seen.size &&
                      !this.pending,
                    createEmitter,
                    () => this.updatePartialTarget(),
                  ),
                onUsage: (usage, id) =>
                  this.attemptId !== attemptId
                    ? this.observeRetiredUsage(attemptId, usage)
                    : this.observeUsage(usage, id),
                onVisibleRound: (id) => this.observeVisibleRound(`${index}:${id}`),
                onInputMediaAccess: async () => {
                  const phase = currentNativeReleasePhase();
                  this.assertMediaReleaseAvailable(attemptId, phase);
                  await this.services!.assertExternalContinuation(
                    this.latestCarrier!,
                    this.originalCarrier!,
                    attemptId,
                  );
                  if (this.capabilities?.dynamicTools === 'rebuild' && this.input.executionSource)
                    await assertCliExecutionFiles(
                      this.input.executionSource,
                      this.controller.signal,
                    );
                  await this.assertPreparedCurrent();
                  await this.qualifyConsent();
                  for (const check of this.imageSourceChecks) check();
                  this.assertMediaReleaseAvailable(attemptId, phase);
                },
                onAssistant: (batch) =>
                  this.attemptId === attemptId
                    ? this.receiveBatch(batch)
                    : Promise.reject(new Error('cli-native-retired-provider-tool-refused')),
              },
              String(carrier.conversationId),
              this.runtimeObservers,
            ),
          registerReleaseValidation: (
            prepared: NonNullable<typeof this.prepared>,
            inp: CliTurnInput,
            cbs: ReturnType<typeof wireExternalTurnRuntimeCallbacks>,
          ) =>
            isNativeReleaseConsent(this.qualifyConsent)
              ? registerNativeReleaseValidation(prepared, inp, cbs, (phase) =>
                  this.validateComposedRelease(attemptId, prepared, phase),
                )
              : undefined,
          hasToolSideEffects: () => this.hasMutatingToolCall,
          options: {
            onStreamReplacedNotice: (
              n: import('@closure/shell-core/core/l3RuntimePorts').L3TavernStreamReplacedNotice,
            ) => {
              if (
                this.attemptId === attemptId &&
                !this.contextError &&
                !this.releasedNativeOutput &&
                !this.pending
              )
                this.consumer?.emitter.resetForStreamReplacement(n);
            },
          },
          isAborted: () => this.controller.signal.aborted || this.rootInput.signal.aborted,
        };
        const executeManagedCliTurn =
          getL3RuntimePorts().tavernCompat?.executeManagedCliTurnWithTavern;
        if (typeof executeManagedCliTurn === 'function') {
          return await executeManagedCliTurn(managedCliTurnInput as never);
        }
        const callbacks = managedCliTurnInput.buildCallbacks();
        const disposeValidation = this.prepared
          ? managedCliTurnInput.registerReleaseValidation(
              this.prepared,
              managedCliTurnInput.baseInput,
              callbacks,
            )
          : undefined;
        try {
          return await this.adapter.runTurn(managedCliTurnInput.baseInput, callbacks);
        } finally {
          disposeValidation?.();
        }
      } catch (error) {
        if (
          error instanceof AntigravityAcpContextResetError ||
          error instanceof AntigravityAcpInputTransferError
        )
          throw error;
        const classified = classifyGenerationFailure(error);
        if (
          !classified.eligible ||
          this.configurationFailure ||
          isCliConfigurationCheckFailure(error) ||
          this.releasedNativeOutput ||
          this.producedDelta ||
          this.seen.size ||
          this.pending ||
          this.rootInput.signal.aborted ||
          this.controller.signal.aborted ||
          !this.fallbacks?.entries.length
        )
          throw error;
        this.failure = error;
        await this.settle('unknown');
        if (!this.httpCandidate)
          await this.adapter?.cancel?.(this.input.sessionId, 'native-fallback-retired');
        try {
          await this.prepared?.close();
        } catch {
          if (error instanceof Error) Object.assign(error, { configurationCleanupFailed: true });
          throw error;
        }
        this.prepared = undefined;
        await this.services!.retireExternalFallbackQueued(
          attemptId,
          classified as ExternalFallbackFailure,
        );
        this.fallbackTrace.push({
          keyId: this.input.keyId,
          modelId: this.input.modelId,
          reason: classified.reason,
        });
        this.retainInvocation();
        this.retiredPredecessorAttemptId = attemptId;
        this.failure = undefined;
        let candidate: NativeExternalFallbackCandidate | undefined;
        while (++this.invocationIndex <= this.fallbacks.entries.length) {
          if (this.rootInput.signal.aborted || this.controller.signal.aborted)
            throw this.controller.signal.reason ?? this.rootInput.signal.reason;
          try {
            candidate = await this.fallbacks.qualify(
              this.fallbacks.entries[this.invocationIndex - 1],
              this.invocationIndex,
              this.input.sessionId,
            );
            break;
          } catch (configuration) {
            if (!(configuration instanceof NativeExternalFallbackConfigurationError))
              throw configuration;
            const ref = this.fallbacks.entries[this.invocationIndex - 1].ref;
            this.fallbackTrace.push({ ...ref, reason: `config: ${configuration.message}` });
          }
        }
        if (!candidate) throw new FallbackChainExhaustedError(this.fallbackTrace);
        this.httpCandidate = 'kind' in candidate ? candidate : undefined;
        if (this.httpCandidate) {
          this.input = {
            ...this.rootInput,
            keyId: candidate.ref.keyId,
            modelId: candidate.ref.modelId,
          };
          this.qualifyConsent = candidate.qualifyConsent;
        } else {
          const cli = candidate as NativeExternalCliFallbackCandidate;
          this.input = {
            ...this.rootInput,
            keyId: cli.ref.keyId,
            modelId: cli.ref.modelId,
            protocol: cli.resolved.protocol as CliTurnInput['protocol'],
            executable: cli.resolved.cliExecutable!,
            executionSource: cli.executionSource,
            configRef: cli.resolved.cliConfigRef,
            thinking: cli.thinking,
            generation: cli.generation,
            maxOutputTokens: cli.maxOutputTokens,
            mode: cli.mode,
            tools: cli.tools,
          };
          this.adapter = cli.adapter;
          this.prepared = cli.prepared;
          this.capabilities = cli.capabilities;
          this.qualifyConsent = cli.qualifyConsent;
          this.mediaModel = {
            ...cli.resolved,
            ...cli.ref,
            vision:
              cli.resolved.vision ??
              (cli.capabilities.nativeImageInput === 'unsupported'
                ? false
                : cli.capabilities.vision),
          };
        }
        this.resetInvocation();
        await this.admitSelectedInvocation(carrier);
        if (!this.httpCandidate) {
          const fallbackProjected = extractProjectedSystemAndHistory(
            this.nativeMessages,
            this.input.system,
          );
          system = fallbackProjected.system;
          history = await this.prepareCliHistory(fallbackProjected.history, this.originalCarrier!);
        }
        this.fallbacks.onSelected?.(candidate);
      }
    }
  }
  private async prepareCliHistory(
    history: CliGenerationMessage[],
    carrier: PiInvocationCarrier,
    continuation = false,
  ): Promise<CliGenerationMessage[]> {
    const attemptId = this.attemptId;
    if (!attemptId) throw new Error('cli-native-image-attempt-unavailable');
    const containsImages = history.some(
      (message) =>
        (Array.isArray(message.content) && message.content.some((part) => part.type === 'image')) ||
        message.parts?.some((part) => part.type === 'image'),
    );
    if (containsImages && this.capabilities?.nativeImageInput === 'unverified') {
      throw new ProtocolCapabilityError('cli-native-original-image-input-unverified');
    }
    if (containsImages && !this.mediaModel) throw new Error('cli-native-history-media-unqualified');
    if (
      containsImages &&
      ((this.capabilities?.nativeImageInput === 'supported' && !this.capabilities.vision) ||
        (this.capabilities?.nativeImageInput === 'unsupported' &&
          (this.capabilities.vision || this.mediaModel?.vision === true)))
    ) {
      throw new ProtocolCapabilityError('cli-native-original-image-capability-conflict');
    }
    const flags = containsImages ? await this.services!.nativePreparationFlags(carrier) : undefined;
    if (this.mediaModel && containsImages) {
      if (flags === undefined) throw new Error('cli-native-image-preparation-unavailable');
      // Validate tool-result part images alongside messages while keeping original bytes and order.
      const validationHistory = history.map((message) =>
        message.role === 'tool' && message.parts
          ? {
              ...message,
              content: message.parts.map((part) =>
                part.type === 'image' ? imageContentToGenerationPart(part) : part,
              ),
            }
          : message,
      );
      if (
        flags?.directVisionModel?.keyId === this.mediaModel.keyId &&
        flags.directVisionModel?.modelId === this.mediaModel.modelId &&
        this.capabilities?.nativeImageInput === 'unsupported'
      ) {
        throw new ProtocolCapabilityError('cli-native-original-image-capability-conflict');
      }
      history = await runWithNativePreparationContext(
        {
          projectPath: this.input.projectPath,
          carrier,
          attemptId,
          ...flags,
          assertCurrent: (witness) =>
            continuation
              ? this.services!.assertExternalContinuation(carrier, this.originalCarrier!, attemptId)
              : this.services!.assertModelPreparationCurrent(witness),
        },
        async () => {
          const preparation = currentNativePreparationContext();
          if (preparation === undefined)
            throw new Error('cli-native-image-preparation-unavailable');
          const resolveImagePartsFn = getL3RuntimePorts().imageParts?.resolveImageParts;
          if (typeof resolveImagePartsFn !== 'function')
            throw new Error('cli-native-image-preparation-unavailable');
          const prepared = await resolveImagePartsFn(validationHistory, this.mediaModel!, {
            signal: this.controller.signal,
            preparation,
            onSourceCheck: (check) => this.imageSourceChecks.add(check),
          });
          await preparation?.assertCurrent();
          for (const check of this.imageSourceChecks) check();
          return prepared.map((message, index) => {
            const original = history[index];
            if (original.role !== 'tool' || !original.parts) return message;
            const content = (
              message as { content: import('@closure/shared-contracts').GenerationPart[] }
            ).content;
            return {
              ...original,
              parts: content.map((part) =>
                part.type === 'image'
                  ? {
                      type: 'image' as const,
                      data: part.image.b64Json,
                      mimeType: part.image.mimeType,
                    }
                  : part,
              ),
            };
          }) as CliGenerationMessage[];
        },
      );
    }
    if (
      !this.capabilities?.vision &&
      history.some(
        (message) =>
          (Array.isArray(message.content) &&
            message.content.some((part) => part.type === 'image')) ||
          message.parts?.some((part) => part.type === 'image'),
      )
    )
      throw new Error('cli-native-history-media-unqualified');
    return history;
  }
  private retainInvocation(): void {
    if (this.attemptId && !this.priorInvocations.some((row) => row.id === this.attemptId)) {
      this.priorInvocations.push({
        id: this.attemptId,
        carrier: this.originalCarrier!,
        target: this.target(),
        usage: this.observedUsage,
        usageComplete: this.finalUsageKnown(),
        identityEvents: new Map(this.modelIdentityEvents),
        reportedModelIds: new Set(this.reportedModelIds),
      });
    }
  }
  private resetInvocation(): void {
    this.httpBoundary = undefined;
    this.attemptId = undefined;
    this.failure = undefined;
    this.settlement = undefined;
    this.observedUsage = undefined;
    this.physicalAccounting = undefined;
    this.cliPhysicalStarted = false;
    this.completion = undefined;
    this.completionUsageKnown = false;
    this.producedDelta = false;
    this.firstDeltaAtMs = undefined;
    this.usageEvents.clear();
    this.modelIdentityEvents.clear();
    this.reportedModelIds.clear();
    this.seen.clear();
    this.hasMutatingToolCall = false;
    this.toolEffects.clear();
    this.toolSources.clear();
  }
  private async admitSelectedInvocation(nativeCarrier: PiInvocationCarrier): Promise<void> {
    if (this.input.signal.aborted || this.controller.signal.aborted)
      throw this.input.signal.reason ?? this.controller.signal.reason;
    await this.qualifyConsent();
    if (!this.httpCandidate) this.cliStarted = true;
    await this.assertPreparedCurrent();
    this.physical?.assertAvailable();
    const { cliBudget: _policy, ...base } = nativeCarrier;
    const carrier = this.httpCandidate
      ? { ...base, modelHardLimits: this.httpCandidate.hardLimits }
      : { ...base, cliBudget: this.rootInput.budget };
    const admitted = await this.services!.beginModelAttemptQueued(carrier, this.target());
    this.attemptId = admitted.attemptId;
    this.originalCarrier = carrier;
    if (this.httpCandidate)
      this.physicalAccounting = createNativePhysicalCallAccounting(
        this.attemptId,
        await this.services!.nativeModelBudgetReceipt(this.attemptId),
      );
    this.attemptStartedAtMs = Date.now();
    this.firstDeltaAtMs = undefined;
    this.updatePartialTarget();
    await this.services!.markAttemptDispatchingQueued(this.attemptId);
  }
  private async dispatchHttpRound(carrier: PiInvocationCarrier): Promise<void> {
    const candidate = this.httpCandidate!;
    const attemptId = this.attemptId!;
    let usageSequence = 0;
    this.observeVisibleRound(`http:${this.attemptId}`);
    if (this.controller.signal.aborted) throw this.controller.signal.reason;
    const flags = await this.services!.nativePreparationFlags(carrier);
    const response = await runWithNativePreparationContext(
      {
        projectPath: this.input.projectPath,
        carrier,
        attemptId: this.attemptId!,
        ...flags,
        physicalAccounting: this.physicalAccounting,
        assertCurrent: async (witness) => {
          await this.qualifyConsent();
          await this.services!.assertModelPreparationCurrent(witness, candidate.hardLimits);
          await this.qualifyConsent();
        },
      },
      () =>
        candidate.dispatch(
          this.nativeMessages,
          { ...this.nativeOptions, signal: this.controller.signal, reasoning: undefined },
          (delta) => {
            if (delta.type === 'text') this.emitDelta('text', delta.delta);
            else if (delta.type === 'reasoning') this.emitDelta('reasoning', delta.delta);
            else this.producedDelta = true;
          },
          (usage) => {
            if (this.attemptId !== attemptId) {
              this.observeRetiredUsage(attemptId, usage);
              return;
            }
            this.observeUsage(usage, `http-observation:${attemptId}:${++usageSequence}`);
          },
        ),
    );
    if (response.usage) {
      this.completionUsageKnown =
        response.usage.promptTokens !== undefined &&
        response.usage.completionTokens !== undefined &&
        response.usage.totalTokens !== undefined;
      if (!this.observeUsage(response.usage, `http:${this.attemptId}`))
        throw new Error('native-http-fallback-usage-invalid');
    }
    await this.settle('settled');
    const message = response.message;
    if (this.fallbackTrace.length)
      message.diagnostics = [...(message.diagnostics ?? []), ...this.fallbackDiagnostics()];
    if (!this.consumer) throw new Error('native-http-fallback-consumer-unavailable');
    if (
      this.closed ||
      this.firstFailure ||
      this.input.signal.aborted ||
      this.controller.signal.aborted ||
      this.nativeOptions?.signal?.aborted
    )
      throw new Error('native-http-response-owner-unavailable');
    const calls = message.content.filter((part): part is ToolCall => part.type === 'toolCall');
    const boundaryEligible =
      calls.length &&
      !['error', 'aborted', 'deferred'].includes(message.stopReason) &&
      calls.every((call) => call.id && call.name) &&
      new Set(calls.map((call) => call.id)).size === calls.length;
    this.releasedNativeOutput = true;
    this.consumer.emitter.finish(message);
    this.consumer.stream.end();
    this.consumer = undefined;
    // Freeze after finish/end with thinkingLevel so canonical hash matches the stored entry.
    if (
      boundaryEligible ||
      (this.supportsHttpSupplementResume() && !calls.length && message.stopReason === 'stop')
    ) {
      const persistedAssistant: AssistantMessage =
        message.thinkingLevel !== undefined
          ? message
          : { ...message, thinkingLevel: this.nativeOptions?.reasoning ?? 'off' };
      this.httpBoundary = freezeHttpFact(
        structuredClone({
          kind: calls.length ? ('tool-batch' as const) : ('final' as const),
          carrier,
          attemptId,
          target: this.target(),
          assistant: persistedAssistant,
          ...(this.observedUsage === undefined
            ? {}
            : { usage: this.attemptUsage(this.observedUsage) }),
          usageComplete: this.finalUsageKnown(),
        }),
      );
    }
    this.services!.clearUnknownPresent(carrier.conversationId);
  }
  private fallbackDiagnostics(): AssistantMessageDiagnostic[] {
    const begin = this.fallbackDiagnosticCursor;
    this.fallbackDiagnosticCursor = this.fallbackTrace.length;
    return this.fallbackTrace.slice(begin).map((from, offset) => {
      const index = begin + offset;
      return {
        type: PI_FALLBACK_DIAGNOSTIC_TYPE,
        timestamp: Date.now(),
        details: {
          from: { keyId: from.keyId, modelId: from.modelId },
          to:
            index + 1 < this.fallbackTrace.length
              ? this.fallbackTrace[index + 1]
              : { keyId: this.input.keyId, modelId: this.input.modelId },
          reason: from.reason,
          attempt: index + 1,
        },
      };
    });
  }
  private updatePartialTarget(): void {
    if (!this.consumer) return;
    const partial = this.consumer.emitter.partial;
    partial.provider = this.input.keyId;
    partial.model = this.input.modelId;
    if (this.httpCandidate)
      partial.api = resolvePiTextCarrierApi(this.httpCandidate.resolved.protocol);
    delete partial.responseModel;
  }
  private observeRetiredIdentity(attemptId: string, identity: CliModelIdentity, id: string): void {
    const prior = this.priorInvocations.find((attempt) => attempt.id === attemptId);
    const parsed = cliModelIdentitySchema.safeParse(identity);
    if (
      !prior ||
      !parsed.success ||
      !id ||
      prior.identityEvents.size >= 10_000 ||
      parsed.data.requestedModelId !== prior.target.modelRef.modelId
    ) {
      this.interrupt('cli-observed-retired-identity-invalid');
      return;
    }
    const encoded = JSON.stringify(parsed.data),
      previous = prior.identityEvents.get(id);
    if (previous !== undefined) {
      if (previous !== encoded) this.interrupt('cli-observed-retired-identity-conflict');
      return;
    }
    prior.identityEvents.set(id, encoded);
    prior.reportedModelIds.add(parsed.data.reportedModelId);
    const facts = {
      requestedModelId: prior.target.modelRef.modelId,
      reportedModelIds: [...prior.reportedModelIds],
    };
    this.identityWrites = this.identityWrites.then(() =>
      this.services!.updateExternalModelIdentityQueued(attemptId, facts),
    );
  }
  private observeRetiredUsage(attemptId: string, usage: GenerationUsage): void {
    const prior = this.priorInvocations.find((attempt) => attempt.id === attemptId);
    const parsed = generationUsageSchema.safeParse(usage);
    if (
      !prior ||
      !parsed.success ||
      Object.values(parsed.data).some(
        (value) => value !== undefined && !Number.isSafeInteger(value),
      )
    ) {
      this.interrupt('cli-observed-retired-usage-invalid');
      return;
    }
    const next = mergeMonotonicGenerationUsage(prior.usage, parsed.data);
    if (!next) {
      this.interrupt('cli-observed-retired-usage-regressed');
      return;
    }
    prior.usage = next;
    this.physical?.usage(this.aggregateUsage());
    const actual = this.attemptUsage(next);
    if (actual)
      this.usageWrites = this.usageWrites.then(() =>
        this.services!.updateExternalUsageQueued(attemptId, actual, false),
      );
  }

  private async receiveBatch(batch: CliAssistantBatch): Promise<readonly CliToolReply[]> {
    await this.usageWrites;
    if (this.closed || this.completion || this.contextError || this.controller.signal.aborted)
      return Promise.reject(new DOMException('CLI turn aborted', 'AbortError'));
    await this.assertPreparedCurrent();
    if (this.pending || !this.consumer || !batch.id || this.seen.has(batch.id))
      return Promise.reject(new Error('cli-native-assistant-batch-conflict'));
    const ids = new Set(batch.toolCalls.map((call) => call.id));
    if (
      !ids.size ||
      ids.size !== batch.toolCalls.length ||
      batch.toolCalls.some(
        (call) =>
          typeof call.id !== 'string' ||
          !call.id ||
          typeof call.name !== 'string' ||
          !call.name ||
          call.arguments === null ||
          typeof call.arguments !== 'object' ||
          Array.isArray(call.arguments),
      )
    )
      return Promise.reject(new Error('cli-native-tool-batch-invalid'));
    if (this.input.mode === 'text-only')
      return Promise.reject(new Error('cli-native-text-tool-refused'));
    batch = structuredClone(batch);
    if (this.input.tools?.length) {
      const schemaByTool = new Map(this.input.tools.map((spec) => [spec.id, spec.parametersJson]));
      batch = {
        ...batch,
        toolCalls: batch.toolCalls.map((call) => {
          const schema = schemaByTool.get(call.name);
          return schema === undefined
            ? call
            : { ...call, arguments: coerceToolArgumentsByJsonSchema(call.arguments, schema) };
        }),
      };
    }
    this.seen.add(batch.id);
    if (batch.toolCalls.some((c) => !isReadonlyToolCall(c.name, c.arguments)))
      this.hasMutatingToolCall = true;
    if (batch.boundary === 'assistant-round')
      this.observeVisibleRound(`${this.invocationIndex}:${batch.id}`);
    if (this.controller.signal.aborted) throw this.controller.signal.reason;
    const waiting = new Promise<readonly CliToolReply[]>((resolve, reject) => {
      this.pending = { batch, sources: new Map(), replies: new Map(), resolve, reject };
    });
    this.finishBatch(batch);
    return waiting;
  }

  private message(batch: CliAssistantBatch): AssistantMessage {
    const model = this.consumer!.model;
    return {
      role: 'assistant',
      api: model.api,
      provider: this.input.keyId,
      model: this.input.modelId,
      ...(this.reportedModelIds.size === 1 ? { responseModel: [...this.reportedModelIds][0] } : {}),
      content: [
        ...(batch.reasoning ? [{ type: 'thinking' as const, thinking: batch.reasoning }] : []),
        ...(batch.text ? [{ type: 'text' as const, text: batch.text }] : []),
        ...batch.toolCalls.map((call) => ({
          type: 'toolCall' as const,
          id: call.id,
          name: call.name,
          arguments: structuredClone(call.arguments) as ToolCall['arguments'],
        })),
      ],
      // Pi requires these display fields. Diagnostics retain unknownness, and the
      // native projection/accounting read the actual optional counters below.
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      diagnostics: [
        ...this.fallbackDiagnostics(),
        {
          type: EXTERNAL_USAGE,
          timestamp: Date.now(),
          details: JSON.parse(
            JSON.stringify({
              usage: batch.usage,
              usageComplete: batch.boundary === 'completed' && this.finalUsageKnown(),
              boundary: batch.boundary,
              reference: batch.reference,
              invocationAttemptId: this.attemptId,
              assistantBatchId: batch.id,
              ...(this.reportedModelIds.size
                ? {
                    modelIdentity: {
                      requestedModelId: this.input.modelId,
                      reportedModelIds: [...this.reportedModelIds],
                    },
                  }
                : {}),
            }),
          ),
        },
        ...(batch.boundary !== 'completed' || !this.finalUsageKnown()
          ? [
              {
                type: PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE,
                timestamp: Date.now(),
                details: { reason: 'external-provider-did-not-report-usage' },
              } satisfies AssistantMessageDiagnostic,
            ]
          : []),
      ],
      stopReason: batch.toolCalls.length ? 'toolUse' : 'stop',
      timestamp: Date.now(),
    };
  }
  private finishBatch(batch: CliAssistantBatch): void {
    this.detachNativeSignal?.();
    const consumer = this.consumer!;
    const message = this.message(batch);
    this.releasedNativeOutput = true;
    consumer.emitter.finish(message);
    consumer.stream.end();
    this.consumer = undefined;
    // Match DB entry canonical hash (thinkingLevel/durationMs stamped at finish/classify).
    const persistedMessage: AssistantMessage =
      message.thinkingLevel !== undefined
        ? message
        : { ...message, thinkingLevel: this.nativeOptions?.reasoning ?? 'off' };
    this.lastAssistant = freezeHttpFact(structuredClone(persistedMessage));
    if (this.pending?.batch === batch) {
      this.pending.assistant = this.lastAssistant;
      this.pending.expected = freezeHttpFact(
        structuredClone({
          kind: 'cli' as const,
          carrier: this.latestCarrier!,
          originalCarrier: this.originalCarrier!,
          attemptId: this.attemptId!,
          batchId: batch.id,
          assistant: this.lastAssistant,
          target: this.target(),
          originalRequestId: this.rootInput.requestId,
        }),
      );
    }
  }
  private emitCompletion(): void {
    if (!this.consumer || !this.completion) return;
    this.finishBatch({
      id: 'completed',
      text: this.completion.text,
      ...(this.completion.reasoning ? { reasoning: this.completion.reasoning } : {}),
      toolCalls: [],
      boundary: 'completed',
      ...(this.completion.usage === undefined ? {} : { usage: this.completion.usage }),
      ...(this.completion.reference === undefined ? {} : { reference: this.completion.reference }),
    });
  }
  private emitDelta(field: 'text' | 'reasoning', text: string): void {
    // Provider deltas belong to the currently open native segment. Final batch
    // contents are authoritative; the emitter below preserves append semantics.
    if (!text || !this.consumer || this.contextError) return;
    this.producedDelta = true;
    this.firstDeltaAtMs ??= Date.now();
    if (field === 'text') this.consumer.emitter.emitTextDelta(text);
    else this.consumer.emitter.emitThinkingDelta(text);
  }
  private fail(error: unknown): void {
    this.httpBoundary = undefined;
    this.detachNativeSignal?.();
    this.failure ??= error;
    const reason = this.failureKind(error);
    this.firstFailure ??= { kind: reason, message: providerFailureText(this.failure) };
    if (!this.controller.signal.aborted) this.controller.abort(error);
    void Promise.resolve()
      .then(() => this.adapter?.cancel?.(this.input.sessionId, 'native-external-failure'))
      .catch((cancelError) => {
        this.failure = cancelError;
      });
    if (this.attemptId !== undefined && !this.nativeCompleted && !this.interruptIssued) {
      this.interruptIssued = true;
      const partial = buildNativeInterruptedPartial({
        content: this.consumer?.emitter.partial.content ?? [],
        taskId: this.latestCarrier?.task,
        attemptId: this.attemptId,
        keyId: this.input.keyId,
        modelId: this.input.modelId,
        usage: this.observedUsage,
        stopReason: reason,
        reportedModelIds: this.reportedModelIds,
      });
      this.interruption = Promise.resolve().then(() =>
        this.onInterrupt(providerFailureText(error), partial),
      );
      void this.interruption.catch((saveError) => {
        this.failure = saveError;
      });
    }
    void this.settle(reason === 'aborted' ? 'aborted' : 'unknown').catch((saveError) => {
      this.failure = saveError;
    });
    this.pending?.reject(error);
    this.pending = undefined;
    if (!this.consumer) return;
    const message = this.message({
      id: 'error',
      text: '',
      toolCalls: [],
      boundary: 'completed',
      usage: this.observedUsage,
    });
    message.content = structuredClone(this.consumer.emitter.partial.content).filter(
      (part) => part.type !== 'toolCall',
    );
    message.stopReason = reason;
    message.errorMessage = providerFailureText(error);
    this.consumer.stream.push({ type: 'error', reason: message.stopReason, error: message });
    this.consumer.stream.end();
    this.consumer = undefined;
  }
  private abortFromSignal(signal: AbortSignal): void {
    if (this.controller.signal.aborted || this.closed) return;
    this.controller.abort(signal.reason ?? new DOMException('CLI turn aborted', 'AbortError'));
    this.fail(this.controller.signal.reason);
    void Promise.resolve()
      .then(() => this.adapter?.cancel?.(this.input.sessionId, 'native-abort'))
      .catch((cancelError) => {
        this.failure = cancelError;
      });
  }
  private onAbort = (): void => this.abortFromSignal(this.input.signal);
  private interrupt(reason: string, asAbort = false): void {
    if (this.controller.signal.aborted || this.closed) return;
    if (!asAbort && !this.input.signal.aborted) return this.fail(new Error(reason));
    this.controller.abort(
      (this.input.signal.aborted ? this.input.signal.reason : undefined) ??
        new DOMException(reason, 'AbortError'),
    );
    this.fail(this.controller.signal.reason);
  }
  private attemptUsage(usage: GenerationUsage | undefined): Usage | undefined {
    return mapGenerationUsageToPiUsage(usage);
  }
  private observeModelIdentity(identity: CliModelIdentity, id: string): void {
    const parsed = cliModelIdentitySchema.safeParse(identity);
    const reject = (reason: string): never => {
      const error = new Error(reason);
      this.fail(error);
      throw error;
    };
    if (!parsed.success || !id || this.modelIdentityEvents.size >= 10_000)
      return reject('cli-observed-model-identity-invalid');
    if (parsed.data.requestedModelId !== this.input.modelId)
      return reject('cli-observed-model-identity-request-mismatch');
    const encoded = JSON.stringify(parsed.data);
    const previous = this.modelIdentityEvents.get(id);
    if (previous !== undefined) {
      if (previous !== encoded) return reject('cli-observed-model-identity-event-conflict');
      return;
    }
    this.modelIdentityEvents.set(id, encoded);
    if (this.reportedModelIds.has(parsed.data.reportedModelId)) return;
    this.reportedModelIds.add(parsed.data.reportedModelId);
    if (this.attemptId && this.services) {
      const facts = {
        requestedModelId: this.input.modelId,
        reportedModelIds: [...this.reportedModelIds],
      };
      const attemptId = this.attemptId;
      this.identityWrites = this.identityWrites.then(() =>
        this.services!.updateExternalModelIdentityQueued(attemptId, facts),
      );
    }
  }
  private observeVisibleRound(id: string): void {
    if (!id || this.visibleRoundIds.size >= 10_000) {
      this.interrupt('cli-observed-visible-round-invalid');
      return;
    }
    if (this.visibleRoundIds.has(id)) return;
    this.visibleRoundIds.add(id);
    this.physical?.round(id);
    this.visibleRounds++;
  }
  private observeUsage(usage: GenerationUsage, eventId: string): boolean {
    const parsed = generationUsageSchema.safeParse(usage);
    if (
      !parsed.success ||
      Object.values(parsed.data).some(
        (value) => value !== undefined && !Number.isSafeInteger(value),
      ) ||
      !eventId ||
      this.usageEvents.size >= 10_000
    ) {
      this.interrupt('cli-observed-usage-invalid');
      return false;
    }
    const encoded = JSON.stringify(parsed.data);
    const previous = this.usageEvents.get(eventId);
    if (previous !== undefined) {
      if (previous !== encoded) {
        this.interrupt('cli-observed-usage-event-conflict');
        return false;
      }
      return true;
    }
    this.usageEvents.set(eventId, encoded);
    const next = mergeMonotonicGenerationUsage(this.observedUsage, parsed.data);
    if (!next) {
      this.interrupt('cli-observed-usage-regressed');
      return false;
    }
    this.observedUsage = Object.keys(next).length ? next : undefined;
    this.physical?.usage(this.aggregateUsage());
    const actual = this.attemptUsage(this.observedUsage);
    if (actual && this.attemptId && this.services) {
      const final = this.finalUsageKnown();
      const attemptId = this.attemptId;
      this.usageWrites = this.usageWrites.then(() =>
        this.services!.updateExternalUsageQueued(attemptId, actual, final),
      );
    }
    return true;
  }
  private finalUsageKnown(): boolean {
    return this.completionUsageKnown && this.observedUsage?.totalTokens !== undefined;
  }
  private async settle(
    status: 'settled' | 'unknown' | 'aborted',
    providerCompletion?: CliProviderCompletionWrite,
    finalUsage?: boolean,
  ): Promise<void> {
    if (!this.attemptId || !this.services) return;
    await this.usageWrites;
    await this.identityWrites;
    const actual = this.attemptUsage(this.observedUsage);
    if (this.settlement) {
      await this.settlement;
      if (this.completion?.usage && actual)
        await this.services.updateExternalUsageQueued(
          this.attemptId,
          actual,
          this.finalUsageKnown(),
        );
      return;
    }
    const failure = this.failure === undefined ? undefined : providerFailureText(this.failure);
    const usageFinal = finalUsage ?? this.finalUsageKnown();
    const pending = this.services.settleModelAttemptQueued(
      this.attemptId,
      {
        status: status === 'settled' && !usageFinal ? 'unknown' : status,
        usageFinal,
        ...(actual === undefined ? {} : { usage: actual }),
        ...this.physicalAccounting?.settlementFields(),
        reason: `${this.httpCandidate ? 'native-http-fallback physical-request' : 'cli-observed external-invocation'}; ${actual === undefined ? 'usage-unknown' : this.httpCandidate ? 'provider-reported-usage' : 'internal-requests-unobserved'}${failure === undefined ? '' : `; ${failure}`}`,
      },
      providerCompletion,
    );
    this.settlement = pending;
    try {
      await pending;
      if (!this.httpCandidate) {
        const cliSuccess =
          (status === 'settled' ||
            this.terminalStopping ||
            this.nativeCompleted ||
            this.nativeBoundaryStop !== undefined) &&
          this.failure === undefined &&
          this.firstFailure === undefined;
        if (
          this.cliPhysicalStarted &&
          (cliSuccess || status !== 'aborted' || this.observedUsage !== undefined)
        ) {
          const finishedAtMs = Date.now(),
            billableUsage = nativeModelBillableUsage({}, this.observedUsage);
          const projectId = resolveGenerationUsageProjectId(this.input.projectPath);
          const chapterId = currentNativePreparationContext()?.targetChapterId?.trim() || undefined;
          dispatchGenerationCallRecord({
            ts: this.attemptStartedAtMs,
            protocol: this.input.protocol,
            keyId: this.input.keyId,
            modelId: this.input.modelId,
            callId: this.attemptId,
            budgetAttemptId: this.attemptId,
            sessionId: this.input.sessionId,
            ...(projectId ? { projectId } : {}),
            ...(chapterId ? { chapterId } : {}),
            stream: true,
            success: cliSuccess,
            ...usageToLedgerTokenFields(this.observedUsage),
            ...(billableUsage ? { billableUsage } : {}),
            latencyMs: Math.max(0, finishedAtMs - this.attemptStartedAtMs),
            ...(this.firstDeltaAtMs !== undefined
              ? { firstDeltaMs: Math.max(0, this.firstDeltaAtMs - this.attemptStartedAtMs) }
              : {}),
            ...(cliSuccess
              ? {}
              : {
                  errorKind:
                    this.failure !== undefined
                      ? classifyGenerationFailure(this.failure).kind
                      : 'program',
                  errorMessage: truncateForLedger(
                    failure ?? this.firstFailure?.message ?? 'cli-attempt-not-completed',
                  ),
                }),
          });
        }
      }
    } catch (error) {
      // Allow nonfinal failure accounting on fenced tx failure without downgrading committed rows.
      if (providerCompletion && this.settlement === pending) {
        try {
          const row = this.services.readAttempt(this.attemptId);
          const outcome: unknown = JSON.parse(row?.outcome_json ?? 'null');
          if (
            row?.status === 'dispatching' &&
            outcome !== null &&
            typeof outcome === 'object' &&
            !Array.isArray(outcome)
          ) {
            const facts = outcome as Record<string, unknown>,
              hold = facts.runBudget;
            if (
              facts.cliProviderCompletion === undefined &&
              facts.cliUsageComplete !== true &&
              (hold === undefined ||
                (hold !== null &&
                  typeof hold === 'object' &&
                  !Array.isArray(hold) &&
                  (hold as Record<string, unknown>).settledTokens === undefined))
            )
              this.settlement = undefined;
          }
        } catch (secondary) {
          if (error instanceof Error)
            Object.assign(error, { settlementReadbackFailure: secondary });
        }
      }
      throw error;
    } finally {
      this.physicalAccounting?.flush();
    }
  }
  close(): Promise<void> {
    return (this.closing ??= this.closeOnce());
  }
  private async closeOnce(): Promise<void> {
    let failed = false,
      failure: unknown;
    try {
      if (!this.retiredForSupplement && !this.retiredForCompletion)
        await (this.retiringForCompletion ?? this.finishClose());
    } catch (error) {
      [failed, failure] = [true, error];
    }
    try {
      await this.prepared?.close();
    } catch (error) {
      if (!failed) [failed, failure] = [true, error];
    }
    if (failed) throw failure;
  }
  private async finishClose(): Promise<void> {
    if (this.contextError) {
      this.closed = true;
      this.detachNativeSignal?.();
      this.input.signal.removeEventListener('abort', this.onAbort);
      this.pending?.reject(this.contextError);
      this.pending = undefined;
      await this.running;
      await this.interruption;
      await this.settle('unknown');
      return;
    }
    const normal = this.canCloseNormally();
    const pendingPark = this.pending;
    const parkedClose = await runAcpTerminalParkClose({
      eligible:
        normal &&
        this.terminalCommitted &&
        !this.completion &&
        !this.httpCandidate &&
        !this.input.signal.aborted &&
        !this.controller.signal.aborted,
      adapter: this.adapter,
      sessionId: this.input.sessionId,
      pending: pendingPark,
      readReceipts:
        pendingPark?.expected && this.readToolResults
          ? () => this.readToolResults!(pendingPark.expected!)
          : undefined,
      canStillArm: () =>
        this.pending === pendingPark &&
        !this.input.signal.aborted &&
        !this.controller.signal.aborted,
      markClosing: () => {
        this.closed = true;
        this.httpBoundary = undefined;
        this.detachNativeSignal?.();
        this.input.signal.removeEventListener('abort', this.onAbort);
      },
      onArmed: () => {
        this.terminalStopping = true;
        this.pending = undefined;
      },
      running: this.running,
      inputSignal: this.input.signal,
      isParked: () => this.terminalParked,
      abortController: createTerminalRetireAbortProxy(this.controller),
    });
    if (!parkedClose && !this.completion && !(this.httpCandidate && this.nativeCompleted)) {
      if (normal && !this.input.signal.aborted && !this.controller.signal.aborted) {
        this.terminalStopping = true;
        const reason = buildNormalCloseAbortReason(this.nativeBoundaryStop, this.nativeCompleted);
        this.controller.abort(reason);
        this.pending?.reject(reason);
        this.pending = undefined;
        await this.adapter?.cancel?.(
          this.input.sessionId,
          this.nativeCompleted ? 'native-terminal-committed' : 'native-boundary-ended',
        );
      } else {
        this.controller.abort(new DOMException('native external turn ended', 'AbortError'));
        this.fail(this.controller.signal.reason);
        await this.adapter?.cancel?.(this.input.sessionId, 'native-turn-ended');
      }
    }
    await this.interruption;
    await this.settle(
      this.completion || (this.httpCandidate && this.nativeCompleted)
        ? 'settled'
        : this.terminalStopping
          ? 'unknown'
          : this.failureSettlementStatus(),
    );
    // The adapter must resolve after bounded cancellation; do not wait on user-owned processes.
    await waitForAcpTerminalParkCompletion(this.running, undefined, 5_000);
  }
}

interface PhysicalRecord {
  readonly carrier: PiInvocationCarrier;
  readonly invocation: NativeExternalInvocation;
  readonly preparation?: NativeExternalPhysicalPreparation;
  readonly intermediateRollingChunk?: boolean;
}

/** One outer author turn owns distinct stock tasks, not a second model loop. */
export class NativeExternalTurn {
  private readonly records = new Map<string, Promise<PhysicalRecord>>();
  private readonly summaryStreams = new Set<Promise<void>>();
  private readonly ready = new Map<string, PhysicalRecord>();
  private currentGenerationKey?: string;
  private currentTools: CliTurnInput['tools'];
  private readonly rounds = new Set<string>();
  private readonly observations = new Map<string, GenerationUsage>();
  private readonly unused = new Set<CliPreparedTurn>();
  private readonly controller = new AbortController();
  private readonly ownerSignal: AbortSignal;
  private initialTaken = false;
  private closed = false;
  private summaryAdmissionsSealed = false;
  private readonly admittedRollingSummaryTasks = new Set<string>();
  private closing?: Promise<void>;
  private stoppedFailure?: { kind: 'error' | 'aborted'; message: string };
  private generationFailure?: { kind: 'error' | 'aborted'; message: string };
  private summaryFailure?: { kind: 'error' | 'aborted'; message: string };
  private readonly runtimeObservers = captureRuntimeObservers();

  constructor(
    private readonly adapter: CliProviderAdapter | undefined,
    private readonly input: NativeExternalTurnInput,
    private readonly qualifyConsent: () => void | Promise<void> = () => undefined,
    private readonly onInterrupt: (
      reason: string,
      partial?: NativeExternalPartial,
    ) => void | Promise<void> = () => undefined,
    private readonly capabilities = adapter?.capabilities,
    private readonly mediaModel?: ResolvedModel,
    private readonly fallbacks?: NativeExternalFallbacks,
    private readonly initialHttp?: NativeExternalHttpFallbackCandidate,
    private readonly prepared?: CliPreparedTurn,
    private readonly factory?: NativeExternalPhysicalFactory,
    private readonly summaryOutputTokens?: number,
    private readonly ownerValidation?: NativeExternalOwnerValidation,
    _originalDeadlineMs?: number,
  ) {
    this.currentTools = structuredClone(input.tools);
    this.ownerSignal = AbortSignal.any([input.signal, this.controller.signal]);
    input.signal.addEventListener('abort', this.onAbort, { once: true });
    if (input.signal.aborted) this.onAbort();
  }
  get protocol(): ExternalInvocationTarget['protocol'] {
    return this.input.protocol;
  }
  private generation(): PhysicalRecord | undefined {
    return this.currentGenerationKey ? this.ready.get(this.currentGenerationKey) : undefined;
  }
  private isGenerationNativeCompleted(): boolean {
    return this.generation()?.invocation.isNativeCompleted() === true;
  }
  get signal(): AbortSignal {
    return this.ownerSignal;
  }
  get supportsSupplementResume(): boolean {
    return (
      (this.ownerValidation?.assertHttpSuccessor !== undefined &&
        this.generation()?.invocation.supportsHttpSupplementResume() === true) ||
      (this.factory !== undefined &&
        this.ownerValidation?.assertSupplementSuccessor !== undefined &&
        this.generation()?.invocation.supportsSupplementReconstruction() === true)
    );
  }
  async isSupplementSuccessor(messages: readonly Message[]): Promise<boolean> {
    return (await this.generation()?.invocation.supplementBoundary(messages)) !== undefined;
  }
  get supportsSummaryCarrier(): boolean {
    return this.adapter !== undefined;
  }
  failureOutcome() {
    const latestSummary = [...this.ready.values()]
      .reverse()
      .find((record) => record.carrier.phase === 'compaction-summary');
    const summaryFailure =
      this.generation() === undefined && !latestSummary?.invocation.hasCommittedSummary()
        ? (this.summaryFailure ?? latestSummary?.invocation.failureOutcome())
        : undefined;
    return (
      this.stoppedFailure ??
      this.generationFailure ??
      this.generation()?.invocation.failureOutcome() ??
      summaryFailure
    );
  }
  originalAdmission() {
    return this.generation()?.invocation.originalAdmission();
  }
  admissionFor(carrier: PiInvocationCarrier) {
    return this.ready.get(this.key(carrier))?.invocation.originalAdmission();
  }
  get completionSignal(): AbortSignal {
    return this.ownerSignal;
  }
  async sealSummaryAdmissions() {
    this.summaryAdmissionsSealed = true;
    await Promise.allSettled(this.summaryStreams);
    await Promise.allSettled(this.records.values());
    await this.assertCompletionCurrent();
    return collectSealedSummaryAdmissions(this.ready.values(), this.input.requestId);
  }
  latestSummaryAdmissionForTask(taskId: string) {
    return findLatestFinalSummaryAdmission(this.ready.values(), taskId, this.input.requestId);
  }
  finishSealedRollingTask(taskId: string): void {
    this.admittedRollingSummaryTasks.delete(taskId);
  }
  async assertCompletionCurrent(): Promise<void> {
    this.assertLive();
    await this.ownerValidation?.assertSource?.(this);
    const signal = this.completionSignal;
    const genCompleted = this.isGenerationNativeCompleted();
    for (const record of this.ready.values()) {
      if (record.invocation.failureOutcome()) continue;
      const check = async () => {
        await record.invocation.preparedAnchor()?.assertCurrent(signal);
        await record.preparation?.assertSource(signal);
      };
      if (genCompleted && record.carrier.phase === 'compaction-summary')
        await assertSummaryAnchorOrDegrade({
          taskId: record.carrier.task,
          inputAborted: this.input.signal.aborted,
          controllerAborted: this.controller.signal.aborted,
          check,
        });
      else await check();
    }
    this.assertLive();
  }
  async markNativeCompleted(): Promise<void> {
    await this.generation()?.invocation.markNativeCompleted();
  }
  async retireCompletedGeneration(): Promise<void> {
    await this.generation()?.invocation.retireForCompletion();
  }
  markNativeTerminalCommitted(): void {
    this.generation()?.invocation.markNativeTerminalCommitted();
  }
  markNativeBoundaryStopped(reason: string): void {
    if (this.closed || this.input.signal.aborted || this.controller.signal.aborted) return;
    if (this.ownerValidation?.isCurrentOwner(this) !== true) return;
    const gen = this.generation();
    if (gen) gen.invocation.markNativeBoundaryStopped(reason);
    else for (const r of this.ready.values()) r.invocation.markNativeBoundaryStopped(reason);
  }
  markNativeCompactionCompleted(): void {
    for (const record of this.ready.values())
      if (record.carrier.phase === 'compaction-summary' && !record.invocation.failureOutcome())
        record.invocation.markNativeCompactionCompleted();
  }
  accountingFacts() {
    const facts = [...this.ready.values()].map((record) => record.invocation.accountingFacts());
    return {
      admission: this.originalAdmission(),
      visibleRounds: this.rounds.size,
      usage: this.aggregateUsage(),
      usageComplete: facts.length > 0 && facts.every((record) => record.usageComplete),
    };
  }
  async assertToolConsent(
    call: PiNativeToolCall,
    spec: PiNativeToolSpec,
    source?: NativeToolSourceFact,
  ): Promise<void> {
    const record = this.generation();
    if (!record) {
      this.stop('cli-native-tool-not-admitted');
      throw new Error('cli-native-tool-not-admitted');
    }
    await record.invocation.assertToolConsent(call, spec, source);
  }
  async acceptToolResult(
    ...args: Parameters<NativeExternalInvocation['acceptToolResult']>
  ): Promise<void> {
    const record = this.generation();
    if (!record) throw new Error('cli-native-tool-not-admitted');
    await record.invocation.acceptToolResult(...args);
  }
  async refreshTools(tools: CliTurnInput['tools']): Promise<void> {
    const nextTools = structuredClone(tools);
    this.currentTools = nextTools;
    await this.generation()?.invocation.refreshTools(nextTools);
  }
  private key(carrier: PiInvocationCarrier): string {
    if (carrier.phase !== 'generation' && carrier.phase !== 'compaction-summary')
      throw new Error('cli-native-physical-phase-unavailable');
    return `${carrier.phase}:${carrier.task}${carrier.phase === 'compaction-summary' ? `:${carrier.attempt}` : ''}`;
  }
  private assertLive(): void {
    this.input.signal.throwIfAborted();
    this.controller.signal.throwIfAborted();
    if (this.closed) throw new Error('cli-native-owner-unavailable');
    if (this.ownerValidation && !this.ownerValidation.isCurrentOwner(this))
      throw new Error('cli-native-owner-unavailable');
  }
  private assertAvailable(_phase?: NativeReleasePhase): void {
    this.assertLive();
  }
  private aggregateUsage(): GenerationUsage | undefined {
    return sumGenerationUsages(this.observations.values());
  }
  private stop(reason: string): void {
    // A later stock generation can try to select this already-invalidated
    // owner. Its unavailable/cleanup abort must not replace the shared source
    // or budget refusal that actually stopped the preceding summary.
    this.stoppedFailure ??= {
      kind: this.input.signal.aborted ? 'aborted' : 'error',
      message: reason,
    };
    if (!this.controller.signal.aborted)
      this.controller.abort(new DOMException(reason, 'AbortError'));
    for (const record of this.ready.values()) record.invocation.stop(reason);
  }
  private onAbort = (): void => this.stop(providerFailureText(this.input.signal.reason));
  private async select(
    carrier: PiInvocationCarrier,
    services: PiGatewayServices,
    preparation?: NativeExternalStreamPreparation,
    signal?: AbortSignal,
    messages?: readonly Message[],
  ): Promise<PhysicalRecord> {
    if (this.closed || this.input.signal.aborted || this.controller.signal.aborted)
      throw new Error('cli-native-owner-unavailable');
    if (
      carrier.phase === 'compaction-summary' &&
      this.summaryAdmissionsSealed &&
      !(preparation?.rollingChunk && this.admittedRollingSummaryTasks.has(carrier.task))
    )
      throw new Error('cli-native-summary-owner-finalizing');
    const key = this.key(carrier);
    const prior = carrier.phase === 'generation' ? this.generation() : undefined;
    const compactedBoundary = prior?.invocation.nativeCompactionBoundary();
    if (prior && compactedBoundary) {
      const successorKey = `${key}:compacted:${carrier.cutoff}`;
      if (this.records.has(successorKey)) return this.records.get(successorKey)!;
      if (this.records.size >= 128) throw new Error('cli-native-physical-record-limit-exceeded');
      const rebuilding = (async () => {
        this.assertAvailable();
        await services.assertExternalCompactionSuccessor(compactedBoundary, carrier);
        this.assertAvailable();
        await prior.invocation.retireForNativeCompaction();
        const next = await this.prepareRecord(successorKey, carrier, preparation, signal);
        this.assertAvailable();
        this.currentGenerationKey = successorKey;
        return next;
      })();
      this.records.set(successorKey, rebuilding);
      return rebuilding;
    }
    const guardRecord = () => {
      if (this.records.has(key)) {
        if (carrier.phase === 'compaction-summary')
          throw new Error('cli-native-summary-invocation-consumed');
        return this.records.get(key)!;
      }
      if (this.records.size >= 128) throw new Error('cli-native-physical-record-limit-exceeded');
    };
    const hit = guardRecord();
    if (hit) return hit;
    const generation = carrier.phase === 'generation' ? this.generation() : undefined;
    if (generation && generation.carrier.task !== carrier.task) {
      const boundary = messages && (await generation.invocation.supplementBoundary(messages));
      if (boundary) {
        // HTTP consumes its settled response receipt in stream(), then admits a fresh
        // native physical attempt. It has no CLI lease to reconstruct or retire.
        if (generation.invocation.supportsHttpSupplementResume()) return generation;
        if (
          !this.factory ||
          !this.ownerValidation?.assertSupplementSuccessor ||
          !generation.invocation.supportsSupplementReconstruction()
        )
          throw new Error('cli-native-supplement-qualified-resume-unavailable');
        const raced = guardRecord();
        if (raced) return raced;
        const reconstruct = (async () => {
          this.assertAvailable();
          await this.ownerValidation!.assertSupplementSuccessor!(
            this,
            boundary,
            carrier,
            messages!,
          );
          const next = await this.prepareRecord(
            key,
            carrier,
            preparation,
            signal,
            generation.invocation.physicalSelection(boundary),
          );
          try {
            await this.ownerValidation!.assertSupplementSuccessor!(
              this,
              boundary,
              carrier,
              messages!,
            );
            await generation.invocation.retireForSupplement();
            this.currentGenerationKey = key;
            return next;
          } catch (error) {
            await next.invocation.close().catch(() => {});
            throw error;
          }
        })();
        this.records.set(key, reconstruct);
        return reconstruct;
      }
      if (!generation.invocation.canContinueGeneration())
        throw new Error('cli-native-generation-owner-mismatch');
      return generation;
    }
    const after = guardRecord();
    if (after) return after;
    if (carrier.phase === 'compaction-summary') {
      const prior = [...this.ready.values()]
        .filter((r) => r.carrier.task === carrier.task)
        .map((r) => ({
          phase: r.carrier.phase,
          failed: r.invocation.failureOutcome() !== undefined,
          committedSummary: r.invocation.hasCommittedSummary(),
        }));
      if (
        !preparation ||
        preparation.tools?.length ||
        !canAdmitCompactionSummaryAttempt(carrier.attempt, prior, preparation.rollingChunk)
      )
        throw new Error('cli-native-summary-context-unqualified');
      const rc = preparation.rollingChunk;
      if (rc && rc.index < rc.total - 1) this.admittedRollingSummaryTasks.add(carrier.task);
    }
    const work = this.prepareRecord(key, carrier, preparation, signal);
    this.records.set(key, work);
    return work;
  }
  private async prepareRecord(
    key: string,
    carrier: PiInvocationCarrier,
    preparation?: NativeExternalStreamPreparation,
    signal?: AbortSignal,
    selection?: NativeExternalPhysicalSelection,
  ): Promise<PhysicalRecord> {
    this.assertAvailable();
    const first = !this.initialTaken;
    this.initialTaken = true;
    let selected: NativeExternalPhysicalPreparation | undefined;
    if (!first) {
      const anchor = selection
        ? this.generation()?.invocation.preparedAnchor()
        : [...this.ready.values()].map((r) => r.invocation.preparedAnchor()).find(Boolean);
      if (
        carrier.phase === 'compaction-summary' &&
        !selection &&
        preparation?.rollingChunk &&
        !(anchor || this.prepared || this.factory) &&
        Boolean(this.adapter && !this.adapter.prepareTurn && !this.adapter.resolveExecutable)
      ) {
        selected = {
          sessionId: `${this.input.sessionId}:summary:${carrier.task}:${carrier.attempt}`,
          assertSource: async (sig) => {
            sig.throwIfAborted();
            await this.qualifyConsent();
          },
        };
      } else {
        if (!this.factory || !anchor)
          throw (
            [...this.ready.values()].map((r) => r.invocation.failureError()).find(Boolean) ??
            new Error('cli-native-physical-source-anchor-unavailable')
          );
        const startup = new AbortController();
        const abortStartup = () => startup.abort(signal?.reason);
        signal?.addEventListener('abort', abortStartup, { once: true });
        if (signal?.aborted) abortStartup();
        try {
          selected = await this.factory(
            carrier,
            AbortSignal.any([this.input.signal, this.controller.signal, startup.signal]),
            anchor,
            selection,
          );
          if (selected.prepared) this.unused.add(selected.prepared);
        } catch (error) {
          if (
            !signal?.aborted &&
            !this.input.signal.aborted &&
            !(carrier.phase === 'compaction-summary' && this.isGenerationNativeCompleted())
          ) {
            this.stop(providerFailureText(error));
          }
          throw error;
        } finally {
          signal?.removeEventListener('abort', abortStartup);
        }
      }
    }
    this.assertAvailable();
    let assertSummary: (() => Promise<void>) | undefined;
    const summary = carrier.phase === 'compaction-summary';
    const physicalInput: NativeExternalTurnInput = {
      ...(selection?.input ?? this.input),
      sessionId: selected?.sessionId ?? this.input.sessionId,
      signal: this.input.signal,
      ...(summary
        ? {
            mode: 'text-only',
            tools: [],
            generation: undefined,
            jsonCompletionAllowance: undefined,
            markdownOutputAllocation: undefined,
            maxOutputTokens: this.summaryOutputTokens,
          }
        : { tools: structuredClone(this.currentTools) }),
    };
    const requireOwner = (err: string) => {
      if (!this.ownerValidation) throw new Error(err);
      return this.ownerValidation;
    };
    const invocation = new NativeExternalInvocation(
      selection?.adapter ?? this.adapter,
      physicalInput,
      selection?.qualifyConsent ?? this.qualifyConsent,
      summary ? () => undefined : this.onInterrupt,
      selection?.capabilities ?? this.capabilities,
      selection?.mediaModel ?? this.mediaModel,
      summary ? undefined : this.fallbacks,
      summary ? undefined : this.initialHttp,
      selected?.prepared ?? (first ? this.prepared : undefined),
      {
        isCurrentOwner: () =>
          !this.controller.signal.aborted && this.ownerValidation?.isCurrentOwner(this) === true,
        assertCurrent: async (options) => {
          this.assertLive();
          await this.ownerValidation?.assertSource?.(this, options);
          await selected?.assertSource(invocation.signal);
          await assertSummary?.();
          this.assertLive();
        },
        assertAvailable: (phase) => this.assertAvailable(phase),
        beforeDispatch: summary
          ? async (admittedCarrier, attemptId) => {
              assertSummary = await preparation!.prepareSummary(admittedCarrier, attemptId);
              await assertSummary();
            }
          : undefined,
        round: (id) => void this.rounds.add(`${key}:${id}`),
        usage: (usage) => void (usage && this.observations.set(key, usage)),
        invalidate: (error) => {
          const failure = invocation.failureOutcome();
          if (failure) {
            if (summary) this.summaryFailure ??= failure;
            else this.generationFailure ??= failure;
          }
          if (summary && this.isGenerationNativeCompleted() && !this.input.signal.aborted) {
            this.summaryFailure ??= { kind: 'error', message: providerFailureText(error) };
            return;
          }
          if (failure) this.stoppedFailure ??= failure;
          this.stop(providerFailureText(error));
        },
      },
      (r, s, m) =>
        requireOwner('native-http-successor-verifier-unavailable').assertHttpSuccessor(
          this,
          r,
          s,
          m,
        ),
      (f, e, c) =>
        requireOwner('cli-native-tool-source-verifier-unavailable').assertToolSource(this, f, e, c),
      (e) => requireOwner('cli-native-tool-result-verifier-unavailable').readToolResults(this, e),
      selection,
      this.runtimeObservers,
    );
    const rc = preparation?.rollingChunk;
    const record: PhysicalRecord = {
      carrier,
      invocation,
      ...(selected ? { preparation: selected } : {}),
      ...(rc && rc.index < rc.total - 1 ? { intermediateRollingChunk: true } : {}),
    };
    this.ready.set(key, record);
    if (carrier.phase === 'generation' && this.currentGenerationKey === undefined)
      this.currentGenerationKey = key;
    if (selected?.prepared) this.unused.delete(selected.prepared);
    return record;
  }
  stream(
    model: AnyModel,
    messages: readonly Message[],
    options: ModelsSimpleStreamOptions | undefined,
    carrier: PiInvocationCarrier,
    services: PiGatewayServices,
    preparation?: NativeExternalStreamPreparation,
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const running = this.select(carrier, services, preparation, options?.signal, messages)
      .then(async (record) => {
        for await (const event of record.invocation.stream(
          model,
          messages,
          options,
          carrier,
          services,
        ))
          stream.push(event);
        stream.end();
      })
      .catch((error) => {
        const reason =
          this.input.signal.aborted ||
          options?.signal?.aborted ||
          (!this.closed && this.controller.signal.aborted)
            ? 'aborted'
            : 'error';
        const message = providerFailureText(error);
        if (carrier.phase === 'generation') this.generationFailure ??= { kind: reason, message };
        else this.summaryFailure ??= { kind: reason, message };
        const emitter = createEmitter(stream, model);
        stream.push({
          type: 'error',
          reason,
          error: { ...emitter.partial, stopReason: reason, errorMessage: message },
        });
        stream.end();
      });
    if (carrier.phase === 'compaction-summary' && !this.summaryAdmissionsSealed)
      this.summaryStreams.add(running);
    return stream;
  }
  close(): Promise<void> {
    return (this.closing ??= this.closeOnce());
  }
  private async closeOnce(): Promise<void> {
    const initial = new Set(this.ready.values());
    const normal = new Set([...initial].filter((r) => r.invocation.canCloseNormally()));
    this.closed = true;
    this.input.signal.removeEventListener('abort', this.onAbort);
    for (const r of this.ready.values())
      if (!normal.has(r)) r.invocation.stop('native outer owner ended');
    const tag = (p: Promise<unknown>, summary: boolean) =>
      p.then(
        () => undefined,
        (reason: unknown) => ({ summary, reason }),
      );
    const closeRec = (r: PhysicalRecord) =>
      tag(r.invocation.close(), r.carrier.phase === 'compaction-summary');
    const closing = Promise.all([...initial].map(closeRec));
    if (!this.controller.signal.aborted)
      this.controller.abort(new DOMException('native outer owner ended', 'AbortError'));
    const preps = await Promise.all(
      [...this.records.entries()].map(([k, p]) => tag(p, k.startsWith('compaction-summary:'))),
    );
    const closedInitial = await closing;
    const late = await Promise.all([
      ...[...this.ready.values()].filter((r) => !initial.has(r)).map(closeRec),
      ...[...this.unused].map((lease) => tag(lease.close(), false)),
      tag(
        Promise.resolve().then(() => this.prepared?.close()),
        false,
      ),
    ]);
    const failed = [...preps, ...closedInitial, ...late].filter((x) => x !== undefined);
    const fg = failed.find((x) => !x.summary);
    if (
      fg &&
      !this.generationFailure &&
      (!this.summaryFailure || this.isGenerationNativeCompleted())
    )
      throw fg.reason;
    const sum = failed.find((x) => x.summary);
    if (sum && !this.generationFailure && !this.summaryFailure) throw sum.reason;
  }
}
