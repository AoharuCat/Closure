/**
 * Tier-0 DI port registry & structural contracts inverting Layer 3 (`@closure/pi-runtime-host`)
 * upward references to Layer 4 / Layer 5 / Layer 6 (`ipc/*`, `db/*`, `runtime/tavernCompat/*`,
 * `narrativeTime/*`, `research/*`, `core/nativeProjectAuthority`).
 *
 * ZERO Electron imports. Security/authority-critical ports (`readPackageBOrdinalDomainRegistrations`,
 * native `resolveImageParts`) fail closed when unregistered.
 */

import os from 'node:os';
import type {
  ClientIdentitySetting,
  CliTurnCompletion,
  CliTurnInput,
  EffectiveRatingTrack,
  EnhancedPolicyTrack,
  GenerateTextPayload,
  GoalVerdict,
  ModelFallbackSwitchEvent,
  ModelRef,
  NativeDialoguePorts,
  PiNativeOperationCapture,
  PiNativeOperationRoleConfig,
  PiNativePreparationWitness,
  ReadOrdinalDomainOptions,
  ReadOrdinalDomainRef,
  ResolvedModel,
  TavernActivationPolicy,
  TavernEscalationFallback,
  TavernRoleArchetype,
  TavernSceneKey,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { BridgeSessionOpenInput, GenerationDelta } from '@closure/model-protocols';
import { getHostPlatformAdapter } from '../platform/adapter';
import type { HostOpenDialogOptions } from '../platform/adapter/types';
import { resolveHostPathsPort } from './hostPathsPort';

/** Key separator shared with L4 `research/documentParseNativeStore.ts` (`'\n'`). */
export const DOCUMENT_PARSE_KEY_SEPARATOR = '\n';

/** Tool IDs whose native mutations emit chapter source receipts (mirrors `nativeChapterSourceReceipt.ts`). */
export const NATIVE_CHAPTER_SOURCE_TOOL_IDS: readonly string[] = [
  'chapter_write',
  'chapter_update',
  'chapter_create',
  'chapter_delete',
  'chapter_reorder',
  'emotion_curve_update',
  'accept_chapter_candidate',
  'rewrite_passage',
  'outline_update',
  'scene_graph_update',
  'genre_contract_update',
  'asset_cards_update',
  'creative_brief_update',
  'creative_preferences_update',
  'growth_curve_update',
  'pacing_curve_update',
  'episode_outlines_update',
  'overview_update',
  'story_decisions_update',
  'setting_md_update',
  'relationship_graph_update',
  'relationship_graph_apply',
  'relationship_graph_undo',
  'relationship_graph_layout',
];

/** Read-only chapter source tools (mirrors `nativeChapterSourceReceipt.ts`). */
export const NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS: readonly string[] = [
  'chapter_read',
  'read_chapters',
];

export interface NativeChapterSourceOccurrenceRowLike {
  readonly occurrence_key: string;
  readonly tool_id: string;
  readonly origin: string;
  readonly session_id: string;
  readonly params_hash: string;
  readonly manifest_revision: string;
  readonly status: string;
  readonly authority_json: string | null;
  readonly evidence_json: string | null;
  readonly result_json: string | null;
}

/** Structural mirror of L6 `core/nativeProjectAuthority.ts#CapturedNativeProjectAuthorization`. */
export interface L3CapturedNativeProjectAuthorization {
  readonly projectPath: string;
  assertCurrent(): void;
}

/** Structural mirror of L6 `runtime/piDurable/nativeEnhancedMedia.ts#NativeEnhancedInputMediaRating`. */
export interface L3NativeEnhancedInputMediaRating {
  readonly id: string;
  readonly bindingSha256: string;
  readonly sex: 'S0' | 'S1' | 'S2' | 'S3' | 'S4';
  readonly violence: 'V0' | 'V1' | 'V2' | 'V3';
}

/** Structural mirror of L6 `db/vectorIntegration.ts#VectorEmbeddingResult`. */
export interface L3VectorEmbeddingResult {
  projectId: string;
  requestId: string;
  indexGeneration: string;
  selectionRevision: string;
  recipe: { readonly id: string };
  vectors: number[][];
}

/** Structural mirror of L6 `db/vectorIntegration.ts#VectorEmbeddingProvider`. */
export interface L3VectorEmbeddingProvider<
  TContext = unknown,
  TInput = unknown,
  TSession = unknown,
  TDescriptor = unknown,
> {
  readonly descriptor: TDescriptor;
  embed(
    context: TContext,
    inputs: readonly TInput[],
    session?: TSession,
  ): Promise<L3VectorEmbeddingResult>;
}

export interface L3BridgeCallRecord {
  id: number;
  toolId: string;
  arguments?: unknown;
  ok: boolean;
  output?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  gate?: 'face' | 'policy' | 'self-review';
  at: number;
}

/** Structural mirror of L6 `ipc/agyBridge.ts#BridgeSessionRecord`. */
export interface L3BridgeSessionRecord {
  transport?: 'pipe' | 'http';
  nativeOnly?: boolean;
  nativeDispatch?: (
    id: string,
    toolId: string,
    args: unknown,
  ) => Promise<
    | {
        ok: true;
        output: string;
        metadata?: Record<string, unknown>;
        content?: readonly { type: 'image'; data: string; mimeType: string }[];
      }
    | { ok: false; error: string }
  >;
  sessionId: string;
  projectDir: string;
  permissionMode: unknown;
  face: unknown[];
  faceNames: ReadonlySet<string>;
  pipeName: string;
  token: string;
  abortController: AbortController;
  callRecords: L3BridgeCallRecord[];
  callListener?: (record: L3BridgeCallRecord) => void;
  callOwner?: string;
  presentResult: { called: boolean; awaiting: boolean | undefined; summary?: string; at?: number };
  createdAt: number;
  lastActivityAt: number;
  inFlightCalls: number;
}

/** Structural mirror of L6 `ipc/agyBridge.ts#AgyBridgeRegistry`. */
export interface L3AgyBridgeRegistry {
  openSession(input: BridgeSessionOpenInput & Record<string, unknown>): {
    pipeName: string;
    token: string;
  };
  getSession(sessionId: string): L3BridgeSessionRecord | undefined;
  getByToken(token: string): L3BridgeSessionRecord | undefined;
  activeSessions(): L3BridgeSessionRecord[];
  recordPresentResult(sessionId: string, awaiting: boolean, summary?: string): void;
  revokeSession(sessionId: string): boolean;
  disposeAll(): void;
}

/** Structural mirror of L5 `runtime/tavernCompat/compiler#SceneGateContext`. */
export interface L3SceneGateContext {
  readonly sceneOutline?: string;
  readonly userInput?: string;
  readonly recentContext?: string;
  readonly ratingTrack?: EnhancedPolicyTrack;
  readonly isRefusalEscalation?: boolean;
  readonly isRoleplayScene?: boolean;
}

/** Structural mirror of L5 `runtime/tavernCompat/l1#ClippedParamDiagnostic`. */
export interface L3ClippedParamDiagnostic {
  param: string;
  originalValue: unknown;
  reason: string;
  protocol: 'openai' | 'openai-chatgpt' | 'google' | 'anthropic' | 'cli';
  modelId?: string;
}

export type L3RefusalRetryStage = 'l1-same-model' | 'l2-tavern' | 'l3-fallback';

export interface L3RefusalRetryBudget {
  readonly sameModelMax: number;
  sameModelUsed: number;
  readonly tavernEscalationMax: 1;
  tavernEscalationUsed: number;
  readonly secondaryFallbackMax: 1;
  secondaryFallbackUsed: number;
  readonly totalCap: number;
  totalUsed: number;
}

export type L3RefusalDetectedVia =
  | 'none'
  | 'protocol_fast_path'
  | 'multilingual_fast_path'
  | 'semantic_goal_verdict'
  | 'heuristic_soft_refusal';

export interface L3TavernBridgeDiagnostics {
  readonly protocol: 'openai' | 'google' | 'anthropic';
  readonly virtualUrl: string;
  readonly lanesTraversed: readonly string[];
  readonly tamperedHostIgnored: boolean;
  readonly tamperedHeadersDropped: readonly string[];
  readonly upstreamStatus: number;
  readonly l2PromptReadyApplied: boolean;
  readonly elapsedMs: number;
}

export interface L3TavernStreamReplacedNotice {
  readonly reason: string;
  readonly detectedVia: L3RefusalDetectedVia;
  readonly streamedChunkCount: number;
  readonly escalatingTo: 'same-model' | 'tavern-compat' | 'tagged-direct' | 'tvd';
  readonly stage?: L3RefusalRetryStage;
  readonly attempt?: number;
  readonly maxAttempts?: number;
}

export interface L3TavernCarrierExecutionMetadata {
  readonly armed: boolean;
  readonly protocolMode: 'bypass' | 'http_full' | 'l1_only';
  readonly activationPolicy?: TavernActivationPolicy;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly scene?: TavernSceneKey;
  readonly role?: TavernRoleArchetype;
  readonly l1ActivePromptCount: number;
  readonly conditionalInjectedIds: readonly string[];
  readonly replacedSlots: readonly string[];
  readonly relaxedAuditDimensions: readonly string[];
  readonly clippedParams: readonly L3ClippedParamDiagnostic[];
  readonly bridgeDiagnostics?: L3TavernBridgeDiagnostics;
  readonly escalatedToTavernCompat: boolean;
  readonly sameModelRetriesUsed?: number;
  readonly backgroundBreakOnlyRescueUsed?: boolean;
  readonly secondaryFallbackUsed?: Exclude<TavernEscalationFallback, 'none'>;
  readonly requiresStreamReplacedNotice: boolean;
  readonly interceptedDraftDiscarded: boolean;
}

export interface L3RefusalEscalationDecision {
  readonly verdict: GoalVerdict;
  readonly detectedVia: L3RefusalDetectedVia;
  readonly interceptAndDiscardFromHistory: boolean;
  readonly shouldEscalateToTavernCompat: boolean;
  readonly secondaryFallback: TavernEscalationFallback;
  readonly reason: string;
  readonly requiresStreamReplacedNotice: boolean;
}

export interface L3TavernSecondaryFallbackContext {
  readonly originalRequest: TextGenerationRequest;
  readonly resolved: ResolvedModel;
  readonly policyTrack: EnhancedPolicyTrack;
  readonly decision: L3RefusalEscalationDecision;
  readonly failedResponse?: TextGenerationResponse;
  readonly failedError?: unknown;
}

export interface L3TavernCarrierCallOptions {
  readonly bypass?: boolean;
  readonly projectPath?: string;
  readonly projectId?: string;
  readonly targetChapterId?: string;
  readonly scene?: TavernSceneKey;
  readonly roleId?: string;
  readonly operationSource?: string;
  readonly sceneContext?: Partial<L3SceneGateContext>;
  readonly tavernEscalationFallback?: TavernEscalationFallback;
  readonly deferUnarmedSecondaryFallbackToCaller?: boolean;
  readonly refusalSameModelRetries?: number;
  readonly refusalRetryBudget?: L3RefusalRetryBudget;
  readonly onStreamReplacedNotice?: (notice: L3TavernStreamReplacedNotice) => void;
  readonly onExecutionMetadata?: (meta: L3TavernCarrierExecutionMetadata) => void;
  readonly runSecondaryFallback?: (
    fallback: Exclude<TavernEscalationFallback, 'none'>,
    context: L3TavernSecondaryFallbackContext,
  ) => Promise<TextGenerationResponse>;
  readonly deps?: {
    readonly onCommitAssistantMessage?: (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      message: any,
      response: TextGenerationResponse,
    ) => void;
  };
}

export interface L3TavernCarrierDirectRunOverrides {
  readonly resolved?: ResolvedModel;
  readonly fetch?: typeof globalThis.fetch;
  readonly wrapFetch?: (baseFetch: typeof globalThis.fetch) => typeof globalThis.fetch;
  readonly onDelta?: (delta: GenerationDelta) => void;
  readonly responseMode?: 'json' | 'stream';
  readonly suppressNativeMessageCommit?: boolean;
  readonly onCapturedTerminalMessage?: (message: unknown) => void;
  readonly onProviderEvent?: (event: unknown) => void;
  readonly messagesRewritten?: boolean;
  readonly tavernParams?: {
    readonly params: Record<string, unknown>;
    readonly thinkingParams: Record<string, unknown>;
    readonly assistantPrefill: string | null;
    readonly clippedParams: readonly L3ClippedParamDiagnostic[];
    readonly deleteBodyKeys?: readonly string[];
    readonly [key: string]: unknown;
  };
  readonly applyPayloadOverlay?: (
    body: Record<string, unknown>,
    request: TextGenerationRequest,
    isGoogle: boolean,
  ) => void;
  readonly independentAttempt?: boolean;
}

export class L3TavernRefusalInterceptedError extends Error {
  readonly code = 'tavern-refusal-intercepted' as const;
  readonly decision: L3TavernSecondaryFallbackContext['decision'];
  readonly requiresStreamReplacedNotice: boolean;
  readonly secondaryFallback: TavernEscalationFallback;

  constructor(
    message: string,
    decision: L3TavernSecondaryFallbackContext['decision'],
    cause?: unknown,
  ) {
    const normalized = message.includes('tavern-refusal-intercepted')
      ? message
      : `tavern-refusal-intercepted: ${message}`;
    super(normalized, cause !== undefined ? { cause } : undefined);
    this.name = 'TavernRefusalInterceptedError';
    this.decision = decision;
    this.requiresStreamReplacedNotice = decision.requiresStreamReplacedNotice;
    this.secondaryFallback = decision.secondaryFallback;
  }
}

export interface L3PackageBOrdinalDomainRegistrations {
  readonly metadata: ReadOrdinalDomainOptions;
  readonly registrations: readonly ReadOrdinalDomainRef[];
  readonly source: unknown;
  assertSourcesCurrent(): void;
}

export interface L3ImagePartsPort {
  assertImageTargetKnown?: (
    model: Pick<ResolvedModel, 'keyId' | 'modelId' | 'vision'>,
    directVisionModel?: ModelRef,
  ) => void;
  resolveImageParts?: (
    messages: unknown[],
    resolvedModel: ResolvedModel,
    deps?: {
      listProjectDirs?: () => Promise<string[]> | string[];
      signal?: AbortSignal;
      onRelayProgress?: (progress: { current: number; total: number }) => void;
      preparation?: unknown;
      onSourceCheck?: (check: () => void) => void;
    },
  ) => Promise<unknown[]>;
}

export interface L3TavernCompatPort {
  executeWithTavernCompatIfArmed?: (
    input: L3TavernCarrierCallOptions & {
      readonly resolved: ResolvedModel;
      readonly request: TextGenerationRequest;
      readonly runDirect: (
        request: TextGenerationRequest,
        overrides?: L3TavernCarrierDirectRunOverrides,
      ) => Promise<TextGenerationResponse>;
      readonly onDelta?: (delta: GenerationDelta) => void;
      readonly responseMode?: 'json' | 'stream';
      readonly signal?: AbortSignal;
      readonly upstreamFetch?: typeof globalThis.fetch;
      readonly taskType?: string;
      readonly lane?: string;
    },
  ) => Promise<TextGenerationResponse>;
  executeManagedCliTurnWithTavern?: (params: {
    readonly baseInput: CliTurnInput & Record<string, unknown>;
    readonly prepContext?: unknown;
    readonly adapter: {
      runTurn(input: CliTurnInput, callbacks?: unknown): Promise<CliTurnCompletion>;
      [key: string]: unknown;
    };
    readonly buildCallbacks: () => unknown;
    readonly [key: string]: unknown;
  }) => Promise<CliTurnCompletion>;
  createRefusalInterceptedError?: (
    message: string,
    decision: L3TavernSecondaryFallbackContext['decision'],
    cause?: unknown,
  ) => Error;
}

export interface L3PiDurableHttpInputObserversPort {
  recordArcHttpInputInTx?: (
    tx: unknown,
    witness: PiNativePreparationWitness,
    protocol: string,
    body: string,
    prepared: unknown,
  ) => void;
  recordAtlasSyncHttpInputInTx?: (
    tx: unknown,
    witness: PiNativePreparationWitness,
    protocol: string,
    body: string,
    prepared: unknown,
  ) => void;
}

export interface L3RuntimePorts {
  computeClientUserAgent?: (identity: ClientIdentitySetting) => string;
  imageParts?: L3ImagePartsPort;
  tavernCompat?: L3TavernCompatPort;
  readPackageBOrdinalDomainRegistrations?: (
    projectPath: string,
    signal?: AbortSignal,
  ) => L3PackageBOrdinalDomainRegistrations;
  piDurableHttpInputObservers?: L3PiDurableHttpInputObserversPort;
  publishedVectorIntegrationDescriptor?: () =>
    | { readonly mode?: string; readonly modelRef?: { readonly keyId: string } }
    | undefined;
  nativeDialoguePorts?: NativeDialoguePorts;
  captureNativeOperationForAuthor?: (input: {
    readonly projectPath: string;
    readonly roles: Readonly<Record<string, PiNativeOperationRoleConfig>>;
    readonly runPlan?: { readonly planId: string };
    readonly authorIntake?: true;
  }) => PiNativeOperationCapture;
  handleGenerateText?: (
    payload: GenerateTextPayload,
    signal?: AbortSignal,
    onFallback?: (event: ModelFallbackSwitchEvent) => void,
    unused?: undefined,
    tavern?: L3TavernCarrierCallOptions,
    options?: { readonly projectPath?: string },
  ) => Promise<TextGenerationResponse>;
  openExternalUrl?: (url: string) => Promise<void>;
  showOpenDialog?: (
    parentWindow: unknown,
    options: HostOpenDialogOptions,
  ) => Promise<string[] | null>;
}

const SYM = Symbol.for('closure.l3RuntimePorts');

function getStore(): L3RuntimePorts {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SYM] as L3RuntimePorts | undefined;
  if (!store) {
    store = {};
    g[SYM] = store;
  }
  return store;
}

export function registerL3RuntimePorts(partial: Partial<L3RuntimePorts>): void {
  const store = getStore();
  if (partial.computeClientUserAgent !== undefined) {
    store.computeClientUserAgent = partial.computeClientUserAgent;
  }
  if (partial.imageParts !== undefined) {
    store.imageParts = { ...store.imageParts, ...partial.imageParts };
  }
  if (partial.tavernCompat !== undefined) {
    store.tavernCompat = { ...store.tavernCompat, ...partial.tavernCompat };
  }
  if (partial.readPackageBOrdinalDomainRegistrations !== undefined) {
    store.readPackageBOrdinalDomainRegistrations = partial.readPackageBOrdinalDomainRegistrations;
  }
  if (partial.piDurableHttpInputObservers !== undefined) {
    store.piDurableHttpInputObservers = {
      ...store.piDurableHttpInputObservers,
      ...partial.piDurableHttpInputObservers,
    };
  }
  if (partial.publishedVectorIntegrationDescriptor !== undefined) {
    store.publishedVectorIntegrationDescriptor = partial.publishedVectorIntegrationDescriptor;
  }
  if (partial.nativeDialoguePorts !== undefined) {
    store.nativeDialoguePorts = partial.nativeDialoguePorts;
  }
  if (partial.captureNativeOperationForAuthor !== undefined) {
    store.captureNativeOperationForAuthor = partial.captureNativeOperationForAuthor;
  }
  if (partial.handleGenerateText !== undefined) {
    store.handleGenerateText = partial.handleGenerateText;
  }
  if (partial.openExternalUrl !== undefined) {
    store.openExternalUrl = partial.openExternalUrl;
  }
  if (partial.showOpenDialog !== undefined) {
    store.showOpenDialog = partial.showOpenDialog;
  }
}

export function getL3RuntimePorts(): Readonly<L3RuntimePorts> {
  return getStore();
}

export function resetL3RuntimePortsForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}

export function computeClientUserAgentViaPort(identity: ClientIdentitySetting): string {
  const fn = getStore().computeClientUserAgent;
  if (typeof fn === 'function') {
    return fn(identity);
  }
  if (identity === 'closure') {
    const appVersion = resolveHostPathsPort().getAppVersion?.() ?? 'dev';
    return `Closure/${appVersion} (Pi AI/unknown; ${os.platform()} ${os.release()}; ${os.arch()})`;
  }
  return `pi (${os.platform()} ${os.release()}; ${os.arch()})`;
}

export function createTavernRefusalInterceptedErrorViaPort(
  message: string,
  decision: L3TavernSecondaryFallbackContext['decision'],
  cause?: unknown,
): Error {
  const factory = getStore().tavernCompat?.createRefusalInterceptedError;
  if (typeof factory === 'function') {
    return factory(message, decision, cause);
  }
  return new L3TavernRefusalInterceptedError(message, decision, cause);
}

/** Fail-Closed lookup for Package B ordinal domain registrations. */
export function readPackageBOrdinalDomainRegistrationsViaL3Port(
  projectPath: string,
  signal?: AbortSignal,
): L3PackageBOrdinalDomainRegistrations {
  const fn = getStore().readPackageBOrdinalDomainRegistrations;
  if (typeof fn !== 'function') {
    throw new Error('core-port-unregistered:l3RuntimePorts.readPackageBOrdinalDomainRegistrations');
  }
  return fn(projectPath, signal);
}

/** Opens an external URL via registered L6 hook or `HostPlatformAdapter.desktopOpen`. */
export async function openExternalUrlViaPort(url: string): Promise<void> {
  const custom = getStore().openExternalUrl;
  if (typeof custom === 'function') {
    await custom(url);
    return;
  }
  const desktopOpen = getHostPlatformAdapter().desktopOpen;
  if (!desktopOpen) {
    throw new Error('Desktop external URL opener is unavailable in headless mode.');
  }
  const res = await desktopOpen.openExternalUrl(url);
  if (!res.ok) {
    throw new Error(res.error || res.hint || `Failed to open external URL: ${url}`);
  }
}

/** Shows a native open-file dialog via registered L6 hook or `HostPlatformAdapter.windowChrome`. */
export async function showOpenDialogViaPort(
  parentWindow: unknown,
  options: HostOpenDialogOptions,
): Promise<string[] | null> {
  const custom = getStore().showOpenDialog;
  if (typeof custom === 'function') {
    return custom(parentWindow, options);
  }
  const chrome = getHostPlatformAdapter().windowChrome;
  if (!chrome) {
    return null;
  }
  return chrome.showOpenDialog(null, options);
}
