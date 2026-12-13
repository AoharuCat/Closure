import { createHash } from 'node:crypto';
import {
  createResearchArchiveDependencyCapture,
  archiveReadHash,
  ARCHIVE_QUERY_TOOLS,
  type ResearchArchiveDependency,
  type ResearchArchivePhase,
} from './research-archive-dependencies';
import { AsyncLocalStorage } from 'node:async_hooks';
import { toolInputJsonSchema } from '../tool/jsonSchema';
import type {
  NativeDialoguePorts,
  PiNativeChildInput,
  PiNativeEnhancedAttempt,
  PiNativeHistoryMessage,
  PiNativeOperationCapture,
  PiNativeOperationRef,
  PiNativeChapterSourceBasis,
  PiNativeChapterSourceValidator,
  PiNativeResearchManifestCapture,
  PiNativeResearchManifestLocator,
  PiNativeResearchManifestProjection,
  PiNativeResearchPreparedOperands,
  PiNativeToolExecute,
  PiNativeTurnInput,
} from '@closure/shared-contracts';
import type { GenerateFn } from './llm-node';
import type { NativeTurnReference } from '../types';
import {
  narrowReadContext,
  chainModelSelectedSchema,
  chainModelFallbackSchema,
  type ChainModelSelected,
  type ChainModelFallback,
  type ModelRef,
  type ModelFallbackSwitchEvent,
} from '@closure/shared-contracts';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import { createReadContextReport } from './read-context-report';
import { researchBriefSchema, verificationVerdictSchema } from '@closure/shared-contracts';
import { extractJson } from './extract-json';
import { mapVerdictToOutcome } from './research-verifier';

export const NATIVE_CHAPTER_OPERATION = 'native_chapter_operation';
export const NATIVE_CHAPTER_SOURCE_REVISION = 'native_chapter_source_revision';
export const NATIVE_CHAPTER_SOURCE_BASIS = 'native_chapter_source_basis';
const enhancedAttemptScope = new AsyncLocalStorage<{
  role: string;
  attempt: PiNativeEnhancedAttempt;
}>();
/** Only the candidate-producing role uses its opaque host selection. Other original chapter roles retain their own selection. */
export function currentNativeChapterEnhancedAttempt(
  role: string,
): PiNativeEnhancedAttempt | undefined {
  const current = enhancedAttemptScope.getStore();
  return current?.role === role ? current.attempt : undefined;
}
export function runWithNativeChapterEnhancedAttempt<T>(
  role: string,
  attempt: PiNativeEnhancedAttempt | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return attempt ? enhancedAttemptScope.run({ role, attempt }, run) : run();
}
export function nativeChapterSourceRevision(
  input: Record<string, unknown>,
  episodeId: string,
): string {
  const meta = input.meta as { theme?: unknown } | undefined;
  const novel = input.novel as { story_decisions?: unknown } | undefined;
  const outline = input.outline as { phases?: unknown } | undefined;
  const fields = [
    'creative_brief',
    'world_setting',
    'asset_cards',
    'scene_graph',
    'info_release_map',
    'emotion_curve',
    'growth_curve',
    'episode_outlines',
  ] as const;
  const values = Object.fromEntries(
    fields.map((field) => [
      field,
      { present: Object.hasOwn(input, field), value: input[field] ?? null },
    ]),
  );
  const snapshot = {
    episodeId,
    values,
    promiseRegistry: input.promise_registry ?? input.foreshadow_registry ?? null,
    theme: input.project_theme ?? meta?.theme ?? null,
    outlinePhases: input.outlinePhases ?? outline?.phases ?? null,
    storyDecisions: input.story_decisions ?? novel?.story_decisions ?? null,
    style: input.native_chapter_style_source ?? { state: 'not-captured' },
  };
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, canonical(item)]),
      );
    return value;
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(snapshot)))
    .digest('hex');
}

/** A checkpoint locator is a projection. Every use still reads native authority. */
export interface NativeChapterOperationState {
  source: 'chapter-chain';
  invocationKey: string;
  attempt: 1;
  operation?: PiNativeOperationRef;
  local?: boolean;
  modelSelections?: ChainModelSelected[];
  modelFallbacks?: ChainModelFallback[];
  writerOperation?: PiNativeOperationRef;
  /** Recorded by the actual invocation; an older absent kind is not inferred. */
  writerKind?: 'oneShot' | 'child';
  writerToolScope?: NativeChapterWriterToolScope;
}

/** Only locators from an actually issued writer turn are checkpointed. Host
 * readers must requalify its original model/manifest; this is not a grant. */
export interface NativeChapterWriterToolScope {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly childConversationId: string;
  readonly requestId: string;
  readonly operation: Pick<
    NonNullable<PiNativeChildInput['operation']>,
    'ref' | 'role' | 'source' | 'invocationKey' | 'attempt'
  >;
}
export interface NativeChapterWriterToolBridge {
  readonly executeTool: PiNativeToolExecute;
  readonly resolveTools: NonNullable<PiNativeTurnInput['resolveTools']>;
  readonly prepareSolverTools?: PiNativeTurnInput['prepareSolverTools'];
}

export interface NativeChapterOperationInput {
  readContext?: import('@closure/shared-contracts').NativeReadContext;
  abort?: AbortSignal;
  manual?: import('@closure/shared-contracts').PiNativeManualChapterAuthorRef;
  capture?: PiNativeOperationCapture;
  original?: NativeTurnReference;
  validateSource?: () => void | Promise<void>;
  sourceRevisions?: Record<string, string>;
  basis?: PiNativeChapterSourceBasis;
}

export function createNativeChapterOperation(input: {
  ports: NativeDialoguePorts;
  projectPath: string;
  parentSessionId: string;
  control?: NativeChapterOperationInput;
  artifacts: Record<string, unknown>;
  resuming: boolean;
  onModelSelected?: (fact: ChainModelSelected) => void;
}) {
  const { ports, projectPath, parentSessionId, artifacts, control } = input;
  if (input.resuming) {
    const previous = (
      artifacts.read_context as
        | { context?: import('@closure/shared-contracts').NativeReadContext }
        | undefined
    )?.context;
    const current = control?.readContext;
    // Saved artifacts were prepared under this exact scope. Narrower scopes must
    // prepare fresh artifacts rather than reuse a broader model input on resume.
    if (
      current &&
      (!previous ||
        !narrowReadContext(previous, current).ok ||
        !narrowReadContext(current, previous).ok ||
        previous.binding?.sourceWitnessSha256 !== current.binding?.sourceWitnessSha256)
    )
      throw new Error('read-context-checkpoint-scope-changed');
  }

  const saved = artifacts[NATIVE_CHAPTER_OPERATION] as NativeChapterOperationState | undefined;
  const hadSavedOperation = Boolean(saved?.operation);
  const parentKey = `chapter:${parentSessionId}`;
  const occurrence = !input.resuming ? control?.original?.toolOccurrence : undefined;
  const intakeKey = occurrence
    ? `${parentKey}:leaf:${occurrence.sourceMessageId}:${occurrence.callIndex}:${occurrence.callId}`
    : parentKey;
  const locator = {
    projectPath,
    source: 'chapter-chain' as const,
    invocationKey: saved?.invocationKey ?? intakeKey,
    attempt: 1 as const,
  };
  if (!input.resuming && artifacts[NATIVE_CHAPTER_SOURCE_REVISION] === undefined) {
    const briefInput = artifacts.chapter_brief_input as { episodeId?: string } | undefined;
    artifacts[NATIVE_CHAPTER_SOURCE_REVISION] = nativeChapterSourceRevision(
      artifacts,
      briefInput?.episodeId ?? '',
    );
  }
  if (
    saved &&
    (saved.source !== locator.source ||
      (saved.invocationKey !== parentKey &&
        !saved.invocationKey.startsWith(`${parentKey}:leaf:`)) ||
      saved.attempt !== 1 ||
      (saved.operation && saved.operation.projectPath !== projectPath) ||
      (saved.writerKind !== undefined &&
        saved.writerKind !== 'oneShot' &&
        saved.writerKind !== 'child'))
  ) {
    throw new Error('native-chapter-operation:checkpoint-conflict');
  }
  let operation =
    saved?.operation ??
    (!input.resuming && control?.manual ? control.manual.operation : undefined) ??
    (!input.resuming && control?.original
      ? {
          projectPath,
          sessionId: control.original.sessionId ?? parentSessionId,
          originalRequestId: control.original.originalRequestId,
        }
      : undefined);
  let local = saved?.local ?? (!input.resuming && Boolean(control?.capture || control?.manual));
  const basisInput =
    (artifacts[NATIVE_CHAPTER_SOURCE_BASIS] as PiNativeChapterSourceBasis | undefined) ??
    control?.basis;
  const basis = basisInput ? structuredClone(basisInput) : undefined;
  if (basis) artifacts[NATIVE_CHAPTER_SOURCE_BASIS] = basis;
  const frozenReadContext =
    control?.readContext ??
    (
      artifacts.read_context as
        | { context?: import('@closure/shared-contracts').NativeReadContext }
        | undefined
    )?.context;
  const readContextReport = createReadContextReport(artifacts, frozenReadContext, basis);
  const qualifyReadContext = async (): Promise<void> => {
    if (!frozenReadContext) {
      if (input.resuming) throw new Error('read-context-checkpoint-scope-unavailable');
      return;
    }
    if (!operation || !ports.readNativeReadContext)
      throw new Error('read-context-chain-authority-unavailable');
    const actual = await ports.readNativeReadContext({
      source: 'ordinary',
      projectPath: frozenReadContext.projectPath,
      sessionId: frozenReadContext.sessionId,
      originalRequestId: frozenReadContext.originalRequestId,
      episodeId: frozenReadContext.target.episodeId,
      expectedContextSha256: frozenReadContext.contextSha256,
    });
    if (
      actual.status !== 'qualified' ||
      !narrowReadContext(frozenReadContext, actual.context).ok ||
      !narrowReadContext(actual.context, frozenReadContext).ok ||
      actual.context.binding?.sourceWitnessSha256 !== frozenReadContext.binding?.sourceWitnessSha256
    )
      throw new Error('read-context-checkpoint-scope-changed', { cause: actual });
  };
  let sourceValidator: PiNativeChapterSourceValidator | undefined;
  let preparing: Promise<void> | undefined;
  const prepareSource = (): Promise<void> =>
    (preparing ??= (async () => {
      await qualifyReadContext();
      if (!ports.createNativeChapterSourceValidator)
        throw new Error('native-chapter-operation:source-validator-unavailable');
      if (basis)
        sourceValidator = await ports.createNativeChapterSourceValidator({ projectPath, basis });
      else {
        if (!input.resuming || !operation || !local)
          throw new Error('native-chapter-operation:source-basis-unavailable');
        sourceValidator = await ports.createNativeChapterSourceValidator({
          projectPath,
          operation,
        });
      }
      if (operation && local) await sourceValidator.bindOperation(operation);
    })());
  const state: NativeChapterOperationState = {
    source: locator.source,
    invocationKey: locator.invocationKey,
    attempt: 1,
    local,
    ...(operation ? { operation } : {}),
  };
  const historyFacts = readNativeChapterModelFacts(artifacts);
  state.modelSelections = historyFacts.modelSelections;
  state.modelFallbacks = historyFacts.modelFallbacks;
  if (saved?.writerOperation) state.writerOperation = structuredClone(saved.writerOperation);
  if (saved?.writerKind) state.writerKind = saved.writerKind;
  if (saved?.writerToolScope) state.writerToolScope = structuredClone(saved.writerToolScope);
  artifacts[NATIVE_CHAPTER_OPERATION] = state;
  const calls = new Map<string, number>();
  const factories = new Map<string, number>();
  const toolCalls = new Map<string, number>();
  let consultationSeq = 0;
  let cancelled = false;
  let nativeInvocationEntered = false;
  let continuationAbort: AbortSignal | undefined = control?.abort;
  let reusedArchiveGuard: (() => void) | undefined;
  let readonlyToolFailure: PiNativeOperationRef | undefined;
  const validateCurrentSource = async (): Promise<void> => {
    continuationAbort?.throwIfAborted();
    await qualifyReadContext();
    await control?.validateSource?.();
    await sourceValidator?.validateSource();
    continuationAbort?.throwIfAborted();
    reusedArchiveGuard?.();
  };

  function nodeKey(): string {
    const scope = currentChainNodeScope();
    if (
      !scope?.nativeExecution ||
      scope.projectPath !== projectPath ||
      scope.parentSessionId !== parentSessionId ||
      scope.nativeExecution.nodeId !== scope.chainNodeId ||
      scope.nativeExecution.runId !== locator.invocationKey ||
      !Number.isSafeInteger(scope.nativeExecution.attempt) ||
      scope.nativeExecution.attempt < 1
    ) {
      throw new Error('native-chapter-operation:node-identity-unavailable');
    }
    const { runId, nodeId, attempt } = scope.nativeExecution;
    return `chain:${runId}:node:${nodeId}:revision:${attempt}`;
  }

  function recordModelSelection(role: string, modelRef: ModelRef, phase?: string): void {
    const scope = currentChainNodeScope();
    if (
      !scope?.chainRunId ||
      scope.projectPath !== projectPath ||
      scope.parentSessionId !== parentSessionId
    )
      return;
    const fact = chainModelSelectedSchema.parse({
      runId: scope.chainRunId,
      nodeId: scope.chainNodeId,
      role,
      ...(phase === undefined ? {} : { phase }),
      modelRef: { ...modelRef },
      source: 'native-frozen-selection',
    });
    const previous = state.modelSelections!.at(-1);
    if (previous && JSON.stringify(previous) === JSON.stringify(fact)) return;
    state.modelSelections!.push(structuredClone(fact));
    input.onModelSelected?.(structuredClone(fact));
  }
  function recordModelFallback(
    role: string,
    event: ModelFallbackSwitchEvent,
    phase?: string,
  ): ModelFallbackSwitchEvent | ChainModelFallback {
    const scope = currentChainNodeScope();
    if (
      !scope?.chainRunId ||
      scope.projectPath !== projectPath ||
      scope.parentSessionId !== parentSessionId
    )
      return event;
    const fact = chainModelFallbackSchema.parse({
      ...event,
      runId: scope.chainRunId,
      nodeId: scope.chainNodeId,
      role,
      ...(phase === undefined ? {} : { phase }),
    });
    if (!state.modelFallbacks!.some((prior) => JSON.stringify(prior) === JSON.stringify(fact)))
      state.modelFallbacks!.push(structuredClone(fact));
    return fact;
  }

  async function recover(forCancellation = false): Promise<PiNativeOperationRef | undefined> {
    if (!ports.readNativeOperation) throw new Error('native-chapter-operation:ports-unavailable');
    if (operation) return operation;
    operation = await ports.readNativeOperation({
      ...locator,
      ...(forCancellation ? { forCancellation: true as const } : {}),
    });
    if (!operation && !forCancellation && (input.resuming || !control?.capture))
      throw new Error('native-chapter-operation:original-unavailable');
    if (operation) {
      local = true;
      state.operation = operation;
      state.local = true;
      if (sourceValidator) await sourceValidator.bindOperation(operation);
    }
    return operation;
  }

  async function bindLocalOperation(bound: PiNativeOperationRef): Promise<void> {
    operation = bound;
    local = true;
    state.operation = bound;
    state.local = true;
    if (readonlyToolFailure && sourceValidator) {
      // A qualified successor gets its own original validator. Retain the failed
      // readonly producer's source checks; never rebind or replace its baseline.
      const previous = sourceValidator;
      const next = await ports.createNativeChapterSourceValidator!({
        projectPath,
        operation: bound,
      });
      sourceValidator = {
        ...next,
        validateSource: async () => {
          await previous.validateSource();
          await next.validateSource();
        },
      };
    } else await sourceValidator?.bindOperation(bound);
    if (cancelled) {
      if (!ports.cancelNativeOperation)
        throw new Error('native-chapter-operation:cancel-unavailable');
      await ports.cancelNativeOperation({
        operation: bound,
        reason: 'author cancelled chapter before admission',
      });
      throw new DOMException('chapter operation aborted', 'AbortError');
    }
  }

  const generate: GenerateFn = async (messages, systemPrompt, tools, abort, opts = {}) => {
    try {
      nativeFailure = undefined;
      if (tools.length > 0) throw new Error('native-chapter-operation:one-shot-tools');
      if (cancelled || abort.aborted)
        throw new DOMException('chapter operation aborted', 'AbortError');
      const base = nodeKey();
      const seq = (calls.get(base) ?? 0) + 1;
      calls.set(base, seq);
      const invocationKey = opts.invocation
        ? `${base}:${opts.invocation.key}`
        : `${base}:call:${seq}`;
      const attempt = opts.invocation?.attempt ?? 1;
      const role = opts.taskType;
      if (
        opts.nativeJsonCompletion !== undefined &&
        (opts.nativeJsonCompletion.source !== 'reader-audit-json-repair' ||
          currentChainNodeScope()?.nativeExecution?.nodeId !== 'multi-review-agent' ||
          role !== 'multi-review')
      )
        throw new Error('native-chapter-operation:json-caller-unqualified');
      if (!role) throw new Error('native-chapter-operation:role-unavailable');
      const user = messages.at(-1);
      if (
        user?.role !== 'user' ||
        messages.some(
          (m) => m.role === 'tool' || (m.images?.length ?? 0) > 0 || (m.toolCalls?.length ?? 0) > 0,
        )
      ) {
        throw new Error('native-chapter-operation:one-shot-shape');
      }
      const history: PiNativeHistoryMessage[] = messages.slice(0, -1).flatMap((m) => {
        if (m.role !== 'user' && m.role !== 'assistant') return [];
        return [
          {
            role: m.role,
            content: m.content,
            ...(m.reasoning ? { reasoning: m.reasoning } : {}),
            ...(m.reasoningSignature ? { reasoningSignature: m.reasoningSignature } : {}),
          },
        ];
      });
      const request = {
        source: locator.source,
        invocationKey,
        attempt,
        role,
        systemPrompt,
        userContent: user.content,
        history,
        abort,
        ...(currentNativeChapterEnhancedAttempt(role)
          ? { enhancedAttempt: currentNativeChapterEnhancedAttempt(role) }
          : {}),
        ...(opts.nativeJsonCompletion === undefined
          ? {}
          : { jsonCompletionAllowance: structuredClone(opts.nativeJsonCompletion) }),
        ...(opts.maxTokens !== undefined ? { maxOutputTokens: opts.maxTokens } : {}),
        ...(opts.onDelta ? { onGenerationDelta: opts.onDelta } : {}),
        onModelSelected: (modelRef: ModelRef) => recordModelSelection(role, modelRef),
        onFallback: (event: ModelFallbackSwitchEvent) => {
          const fact = recordModelFallback(role, event);
          opts.onFallback?.(fact);
          recordModelSelection(role, event.to);
        },
      };
      const original = await recover();
      await prepareSource();
      const validateSource = validateCurrentSource;
      const fallback = readonlyToolFailure;
      if (
        fallback &&
        (role !== 'writer-draft' || currentChainNodeScope()?.chainNodeId !== 'draft-writer-agent')
      )
        throw new Error('native-chapter-operation:readonly-fallback-caller-unqualified');
      const sourceRevisions = {
        ...(sourceValidator?.sourceRevisions ?? control?.sourceRevisions),
        ...(fallback
          ? {
              native_writer_readonly_fallback: JSON.stringify({
                version: 1,
                sessionId: fallback.sessionId,
                originalRequestId: fallback.originalRequestId,
              }),
            }
          : {}),
      };
      if (cancelled || abort.aborted)
        throw new DOMException('chapter operation aborted', 'AbortError');
      const inputReport = readContextReport?.beginOneShot(request, sourceRevisions);
      let result;
      if (original) {
        if (!ports.runNativeOperationOneShot)
          throw new Error('native-chapter-operation:ports-unavailable');
        nativeInvocationEntered = true;
        result = await ports.runNativeOperationOneShot({
          ...request,
          operation: fallback ?? original,
          ...(!local && control?.original?.toolOccurrence
            ? { toolOccurrence: control.original.toolOccurrence }
            : {}),
          validateSource,
          ...((!local || fallback) && sourceRevisions
            ? { sourceRevisions, onOperationBound: bindLocalOperation }
            : {}),
        });
        if (fallback) {
          if (!result.operation)
            throw new Error('native-chapter-operation:readonly-fallback-original-unavailable');
          if (
            operation?.sessionId !== result.operation.sessionId ||
            operation.originalRequestId !== result.operation.originalRequestId
          )
            await bindLocalOperation(result.operation);
          readonlyToolFailure = undefined;
        }
        if (!local && basis) {
          if (!result.operation)
            throw new Error('native-chapter-operation:local-original-unavailable');
          operation = result.operation;
          local = true;
        }
      } else {
        if (!ports.runNativeOperationRoot || !control?.capture)
          throw new Error('native-chapter-operation:intake-unavailable');
        nativeInvocationEntered = true;
        result = await ports.runNativeOperationRoot({
          ...request,
          ...locator,
          capture: control.capture,
          rootCallKey: `${invocationKey}#${attempt}`,
          ...(sourceRevisions ? { sourceRevisions, onOperationBound: bindLocalOperation } : {}),
          validateSource,
        });
        operation = result.operation;
        local = true;
      }
      if (inputReport) readContextReport?.completeOneShot(inputReport, result);
      if (operation && local) await sourceValidator?.bindOperation(operation);
      state.operation = operation;
      state.local = local;
      if (opts.taskType === 'writer-draft' && (result.operation ?? operation))
        recordWriterOperation((result.operation ?? operation)!, { kind: 'oneShot' });
      return { ...result, finishReason: result.finishReason ?? 'stop' };
    } catch (error) {
      nativeFailure = error;
      throw error;
    }
  };

  let nativeFailure: unknown;
  let writerToolBridge: NativeChapterWriterToolBridge | undefined;
  function recordWriterOperation(
    ref: PiNativeOperationRef,
    call:
      | { kind: 'oneShot' }
      | {
          kind: 'child';
          scope: NativeChapterWriterToolScope;
          bridge: NativeChapterWriterToolBridge;
        },
  ): void {
    const scope = call.kind === 'child' ? call.scope : undefined;
    if (
      ref.projectPath !== projectPath ||
      (call.kind === 'child' && !call.bridge) ||
      (scope &&
        ((scope.sessionId !== parentSessionId && scope.parentSessionId !== parentSessionId) ||
          scope.childConversationId !== ref.sessionId ||
          scope.requestId !== ref.originalRequestId ||
          scope.operation.ref.projectPath !== projectPath ||
          scope.operation.role !== 'writer-draft' ||
          scope.operation.source !== 'chapter-chain'))
    )
      throw new Error('native-chapter-operation:writer-scope-conflict');
    state.writerOperation = structuredClone(ref);
    state.writerKind = call.kind;
    if (scope) state.writerToolScope = structuredClone(scope);
    else delete state.writerToolScope;
    writerToolBridge = call.kind === 'child' ? call.bridge : undefined;
  }

  const archiveDependencies = createResearchArchiveDependencyCapture(frozenReadContext);
  let researchManifest: PiNativeResearchManifestCapture | undefined;
  let researchManifestLocator: PiNativeResearchManifestLocator | undefined;
  let researchOnlyLocator: PiNativeResearchManifestLocator | undefined;
  let researchManifestFailure: unknown;
  let preparingArchiveAmmo = false;
  let archiveModelPreparations: PiNativeResearchPreparedOperands[] = [];
  const assertArchiveActive = () => {
    if (cancelled) throw new DOMException('chapter operation aborted', 'AbortError');
    continuationAbort?.throwIfAborted();
  };
  return {
    projectPath,
    get writerOperation() {
      return state.writerOperation && structuredClone(state.writerOperation);
    },
    get writerKind() {
      return state.writerKind;
    },
    get writerToolScope() {
      return state.writerToolScope && structuredClone(state.writerToolScope);
    },
    get writerToolBridge() {
      return writerToolBridge;
    },
    get readContext() {
      return frozenReadContext;
    },
    recordWriterOperation,
    restoreWriterToolBridge(ref: PiNativeOperationRef, bridge: NativeChapterWriterToolBridge) {
      if (
        !state.writerOperation ||
        state.writerOperation.projectPath !== ref.projectPath ||
        state.writerOperation.sessionId !== ref.sessionId ||
        state.writerOperation.originalRequestId !== ref.originalRequestId
      )
        throw new Error('native-chapter-operation:writer-scope-conflict');
      writerToolBridge = bridge;
    },
    recordNativeFailure(error: unknown) {
      nativeFailure = error;
    },
    peekNativeFailure() {
      return nativeFailure;
    },
    clearNativeFailure() {
      nativeFailure = undefined;
    },
    assertNoNativeFailure() {
      if (nativeFailure !== undefined) throw nativeFailure;
    },
    beginResearchArchiveCapture() {
      assertArchiveActive();
      reusedArchiveGuard = undefined;
      archiveDependencies.begin();
      researchManifest?.reset();
      researchManifestLocator = undefined;
      researchOnlyLocator = undefined;
      researchManifestFailure = undefined;
      archiveModelPreparations = [];
    },
    async runResearchArchive<T>(execute: () => Promise<T>): Promise<T> {
      assertArchiveActive();
      if (
        !researchManifest &&
        ports.captureNativeResearchManifest &&
        operation &&
        local &&
        frozenReadContext &&
        control?.original?.toolOccurrence?.toolName === 'write_chapter'
      ) {
        await prepareSource();
        await validateCurrentSource();
        researchManifest = await ports.captureNativeResearchManifest({
          operation: { ...operation },
          expectedContextSha256: frozenReadContext.contextSha256,
        });
        assertArchiveActive();
      }
      return researchManifest ? researchManifest.run(execute) : execute();
    },
    async resumeResearchArchive(proof: PiNativeResearchManifestProjection) {
      if (proof.disposition.coverage !== 'research-only')
        throw new Error('research-archive-brief-only-required');
      proof.assertCurrent();
      await this.runResearchArchive(async () => {
        if (!researchManifest) throw new Error('research-archive-native-manifest-unavailable');
        researchManifest.resumeResearch(proof.locator, archiveModelPreparations);
        researchOnlyLocator = proof.locator;
        researchManifestLocator = proof.locator;
      });
      assertArchiveActive();
      proof.assertCurrent();
      for (const prepared of archiveModelPreparations) prepared.assertCurrent();
    },
    recordResearchArchiveRead(
      read: ResearchArchiveDependency,
      assertCurrent: () => void,
      response: import('../types').ToolResult,
    ) {
      assertArchiveActive();
      archiveDependencies.produce(read, assertCurrent, response);
    },
    beginResearchArchiveResearch(input: unknown) {
      assertArchiveActive();
      archiveDependencies.beginPhase('research', input);
    },
    async completeResearchArchiveResearch(
      brief: import('@closure/shared-contracts').ResearchBrief,
    ) {
      assertArchiveActive();
      archiveDependencies.completePhase(brief);
      if (!researchManifest) return;
      try {
        researchOnlyLocator = await researchManifest.sealResearch(brief);
        researchManifestLocator = researchOnlyLocator;
        researchManifestFailure = undefined;
      } catch (error) {
        assertArchiveActive();
        researchManifestFailure = error;
        researchManifestLocator = undefined;
      }
      assertArchiveActive();
    },
    beginResearchArchiveVerification(input: unknown) {
      assertArchiveActive();
      archiveDependencies.beginPhase('verification', input);
    },
    async completeResearchArchiveVerification(
      outcome: import('./writer-node').WriterVerificationOutcome,
    ) {
      assertArchiveActive();
      archiveDependencies.completePhase(outcome);
      if (!researchManifest) return;
      try {
        const completed = archiveDependencies.domainCompletion('verification');
        if (
          outcome.kind === 'failed' ||
          !completed?.preparedAmmo ||
          completed.preparedAmmo.result.degradedReasons.length
        ) {
          researchManifestLocator = researchOnlyLocator;
          return;
        }
        researchManifestLocator = await researchManifest.sealVerification(outcome);
        researchManifestFailure = undefined;
      } catch (error) {
        assertArchiveActive();
        researchManifestFailure = error;
        researchManifestLocator = researchOnlyLocator;
      }
      assertArchiveActive();
    },
    async prepareResearchArchiveAmmo<T extends import('./research-verifier').VerifierAmmo>(
      input: unknown,
      execute: () => Promise<T>,
    ): Promise<T> {
      assertArchiveActive();
      const complete = archiveDependencies.beginPreparedAmmo(input);
      preparingArchiveAmmo = true;
      try {
        const result = researchManifest
          ? await researchManifest.prepare(input, execute)
          : await execute();
        assertArchiveActive();
        complete?.(result);
        return result;
      } finally {
        preparingArchiveAmmo = false;
      }
    },
    bindResearchArchivePreparedPrefix(ammo: object, prefix: readonly { content: string }[]) {
      assertArchiveActive();
      researchManifest?.bindPreparedPrefix(ammo, prefix);
    },
    async runResearchArchivePreparedRead<T extends import('../types').ToolResult>(
      toolId: string,
      params: Record<string, unknown>,
      execute: () => Promise<T>,
    ): Promise<T> {
      assertArchiveActive();
      const complete = archiveDependencies.beginPreparedRead(toolId, params);
      const result =
        researchManifest && preparingArchiveAmmo
          ? await researchManifest.query(toolId, params, execute)
          : await execute();
      assertArchiveActive();
      complete?.(result);
      return result;
    },
    beginResearchArchiveAmmo(input: unknown) {
      assertArchiveActive();
      const complete = archiveDependencies.beginPreparedAmmo(input);
      return complete
        ? (result: import('./research-verifier').VerifierAmmo) => {
            assertArchiveActive();
            complete(result);
          }
        : undefined;
    },
    beginResearchArchivePreparedRead(toolId: string, params: Record<string, unknown>) {
      assertArchiveActive();
      const complete = archiveDependencies.beginPreparedRead(toolId, params);
      return complete
        ? (result: import('../types').ToolResult) => {
            assertArchiveActive();
            complete(result);
          }
        : undefined;
    },
    researchArchiveDomainCompletion(phase: ResearchArchivePhase) {
      assertArchiveActive();
      return archiveDependencies.domainCompletion(phase);
    },
    recordUnqualifiedResearchArchiveInput() {
      archiveDependencies.unqualifiedInput();
    },
    observeResearchArchiveTool(toolId: string, params?: unknown) {
      archiveDependencies.observe(toolId, params);
    },
    recordResearchArchiveMessages(messages: readonly import('../types').SessionMessage[]) {
      archiveDependencies.record(messages);
    },
    async captureResearchArchiveSource(preparedInput: unknown) {
      assertArchiveActive();
      await prepareSource();
      await validateCurrentSource();
      if (!operation || !frozenReadContext?.binding || !ports.readNativeOperationSourceReceipts)
        return undefined;
      if (!researchManifestLocator || !ports.readNativeResearchManifest) {
        if (researchManifestFailure !== undefined) throw researchManifestFailure;
        throw new Error('research-archive-native-manifest-unavailable');
      }
      const manifest = await ports.readNativeResearchManifest(researchManifestLocator);
      assertArchiveActive();
      manifest.assertCurrent();
      const receipts = await ports.readNativeOperationSourceReceipts({
        operation: manifest.locator.operation,
      });
      assertArchiveActive();
      manifest.assertCurrent();
      await validateCurrentSource();
      manifest.assertCurrent();
      if (!manifest.context.binding) throw new Error('research-archive-native-context-unavailable');
      return {
        version: 3 as const,
        dependencies: manifest.dependencies,
        manifest: manifest.locator,
        disposition: manifest.disposition,
        preparedInputSha256: archiveReadHash(preparedInput),
        operation: { ...manifest.locator.operation },
        contextSha256: manifest.context.contextSha256,
        sourceWitnessSha256: manifest.context.binding.sourceWitnessSha256,
        receiptsSha256: createHash('sha256').update(JSON.stringify(receipts)).digest('hex'),
      };
    },
    async qualifyResearchArchiveSource(
      source: {
        version: 3;
        manifest?: PiNativeResearchManifestLocator;
        dependencies: ResearchArchiveDependency[];
        preparedInputSha256: string;
        operation: PiNativeOperationRef;
        contextSha256: string;
        sourceWitnessSha256: string;
        receiptsSha256: string;
      },
      execute: (toolId: string, params: unknown) => Promise<import('../types').ToolResult>,
      preparedInput: Omit<import('./writer-node').WriterVerifyInput, 'brief'>,
      researchInput: import('./writer-node').WriterArchivePhaseInput,
      prepareVerification?: import('./writer-node').WriterVerifier['prepareArchiveReuse'],
    ): Promise<PiNativeResearchManifestProjection> {
      assertArchiveActive();
      await qualifyReadContext();
      if (!source.manifest || !ports.readNativeResearchManifest)
        throw new Error('research-archive-native-manifest-unavailable');
      const retainedManifest = await ports.readNativeResearchManifest(source.manifest);
      assertArchiveActive();
      retainedManifest.assertCurrent();
      if (archiveReadHash(source.dependencies) !== archiveReadHash(retainedManifest.dependencies))
        throw new Error('research-archive-native-dependencies-mismatch');
      // Historical A supplies readonly native evidence. B retains its own
      // live original/source/cancellation; no A execution validator is revived.
      if (
        !operation ||
        !frozenReadContext?.binding ||
        source.version !== 3 ||
        source.operation.projectPath !== projectPath ||
        archiveReadHash(source.operation) !== archiveReadHash(retainedManifest.locator.operation) ||
        !narrowReadContext(retainedManifest.context, frozenReadContext).ok ||
        !narrowReadContext(frozenReadContext, retainedManifest.context).ok ||
        archiveReadHash(retainedManifest.context.target) !==
          archiveReadHash(frozenReadContext.target)
      )
        throw new Error('research-archive-original-scope-changed');
      for (const dependency of retainedManifest.dependencies) {
        if (!ARCHIVE_QUERY_TOOLS.has(dependency.toolId))
          throw new Error('research-archive-dependency-tool-unavailable');
        const result = await execute(dependency.toolId, dependency.params);
        assertArchiveActive();
        retainedManifest.assertCurrent();
        archiveDependencies.result(dependency.toolId, dependency.params, result);
      }
      // These are genuine current preparations made by THIS Main capture.
      // Native attempt evidence supplies A's physical facts; aliases and stored
      // archive hashes never fill missing/null old operands.
      const preparations: PiNativeResearchPreparedOperands[] = [];
      const phaseRecords = (purpose: 'research' | 'verification') => {
        const records = retainedManifest.modelInputs.filter((record) => record.purpose === purpose);
        if (!records.length || records.some((record) => !record.physicalOperands?.length))
          throw new Error('research-archive-model-operands-unavailable');
        return records;
      };
      const assertSemanticInput = (
        purpose: 'research' | 'verification',
        expected: import('./writer-node').WriterArchivePhaseInput,
      ) => {
        for (const record of phaseRecords(purpose)) {
          const system = record.systems.length === 1 ? record.systems[0] : undefined;
          const sections =
            system && typeof system === 'object' && !Array.isArray(system)
              ? system.sections
              : undefined;
          const instructions =
            sections && typeof sections === 'object' && !Array.isArray(sections)
              ? sections.instructions
              : undefined;
          const index = retainedManifest.modelInputs.indexOf(record);
          const expectedUser = record.attempt
            ? expected.reconstructPrompt?.(record, retainedManifest.modelInputs[index - 1])
            : phaseRecords(purpose).length === 1
              ? expected.userContent
              : undefined;
          if (
            expectedUser === undefined ||
            instructions !== '<instructions>\n' + expected.systemPrompt + '\n</instructions>' ||
            archiveReadHash(record.userContent) !== archiveReadHash(expectedUser)
          )
            throw new Error('research-archive-model-input-changed');
        }
      };
      await this.runResearchArchive(async () => {
        if (!researchManifest) throw new Error('research-archive-native-manifest-unavailable');
        const prepareModel = async (
          purpose: 'research' | 'verification',
          tools: readonly import('../types').ToolDefinition[],
        ) => {
          const records = phaseRecords(purpose);
          const current = await researchManifest!.prepareModelOperands(
            tools.map((tool) => ({
              id: tool.id,
              description: tool.description,
              parametersJson: toolInputJsonSchema(tool.parameters),
            })),
          );
          assertArchiveActive();
          retainedManifest.assertCurrent();
          current.assertCurrent();
          if (
            records.some((record) =>
              record.physicalOperands!.some(
                (operands) => archiveReadHash(operands) !== archiveReadHash(current.operands),
              ),
            )
          )
            throw new Error('research-archive-model-operands-changed');
          preparations.push(current);
        };
        assertSemanticInput('research', researchInput);
        await prepareModel('research', researchInput.tools);
        if (retainedManifest.disposition.coverage === 'verified') {
          if (!prepareVerification || !retainedManifest.prepared.length)
            throw new Error('research-archive-default-verifier-preparation-unavailable');
          let verificationPrepared = false;
          const checkedVerification = new Set<
            import('@closure/shared-contracts').PiNativeResearchModelInput
          >();
          for (const retained of retainedManifest.prepared) {
            const researchRecord =
              retained.research &&
              retainedManifest.modelInputs.find(
                (record) =>
                  archiveReadHash(record.phaseOperation) ===
                  archiveReadHash(retained.research!.phaseOperation),
              );
            if (
              retainedManifest.prepared.length > 1 &&
              (!researchRecord ||
                researchRecord.purpose !== 'research' ||
                researchRecord.answerText === undefined)
            )
              throw new Error('research-archive-prepared-research-unavailable');
            const brief =
              researchRecord?.answerText !== undefined
                ? researchBriefSchema.parse(JSON.parse(extractJson(researchRecord.answerText)))
                : retainedManifest.brief;
            const input = { ...preparedInput, brief };
            archiveDependencies.beginPhase('verification', input);
            const prepared = await prepareVerification(
              input,
              async (phase) => {
                if (!verificationPrepared) {
                  await prepareModel('verification', phase.tools);
                  verificationPrepared = true;
                }
                researchManifest!.resumeResearch(
                  retained.research ?? retainedManifest.locator,
                  preparations,
                );
              },
              retained.input,
            );
            assertArchiveActive();
            retainedManifest.assertCurrent();
            for (const current of preparations) current.assertCurrent();
            const group = retainedManifest.modelInputs.filter(
              (record) => record.purpose === 'verification',
            );
            const first = group.findIndex(
              (record) => record.inputEntryId === retained.inputEntryId,
            );
            if (first < 0) throw new Error('research-archive-prepared-delivery-unavailable');
            const records = [group[first]!];
            for (
              let index = first + 1;
              index < group.length && group[index].attempt?.parseAttempt === 2;
              index++
            )
              records.push(group[index]);
            for (const record of records) {
              const index = retainedManifest.modelInputs.indexOf(record),
                system = record.systems.length === 1 ? record.systems[0] : undefined;
              const sections =
                system && typeof system === 'object' && !Array.isArray(system)
                  ? system.sections
                  : undefined;
              const instructions =
                sections && typeof sections === 'object' && !Array.isArray(sections)
                  ? sections.instructions
                  : undefined;
              const user = record.attempt
                ? prepared.reconstructPrompt?.(record, retainedManifest.modelInputs[index - 1])
                : records.length === 1
                  ? prepared.userContent
                  : undefined;
              if (
                user === undefined ||
                instructions !== '<instructions>\n' + prepared.systemPrompt + '\n</instructions>' ||
                archiveReadHash(user) !== archiveReadHash(record.userContent)
              )
                throw new Error('research-archive-model-input-changed');
              checkedVerification.add(record);
            }
            if (archiveReadHash(retained.result) !== archiveReadHash(prepared.preparedResult))
              throw new Error('research-archive-prepared-input-changed');
            const answer = records.at(-1)!.answerText;
            if (answer === undefined)
              throw new Error('research-archive-verification-answer-unavailable');
            archiveDependencies.completePhase(
              mapVerdictToOutcome(
                brief,
                verificationVerdictSchema.parse(JSON.parse(extractJson(answer))),
                input.approvedDeviations,
              ),
            );
          }
          if (phaseRecords('verification').some((record) => !checkedVerification.has(record)))
            throw new Error('research-archive-prepared-delivery-unavailable');
        } else researchManifest.resumeResearch(retainedManifest.locator, preparations);
      });
      assertArchiveActive();
      retainedManifest.assertCurrent();
      for (const current of preparations) current.assertCurrent();
      archiveModelPreparations = preparations;
      researchManifestLocator = retainedManifest.locator;
      if (retainedManifest.disposition.coverage === 'research-only')
        researchOnlyLocator = retainedManifest.locator;
      const current = archiveDependencies.snapshot();
      const comparable = (reads: readonly ResearchArchiveDependency[]) =>
        reads.map((read) =>
          read.proof.recipe === 'qualified-story-evidence:v2'
            ? // This producer's complete basis includes the actual accepted excerpt,
              // selection and rendered evidence. Expansion context is request-local.
              {
                ...read,
                proof: {
                  version: read.proof.version,
                  toolId: read.proof.toolId,
                  recipe: read.proof.recipe,
                  paramsSha256: read.proof.paramsSha256,
                  basisSha256: read.proof.basisSha256,
                },
              }
            : read,
        );
      if (
        archiveReadHash(comparable(current)) !==
        archiveReadHash(comparable(retainedManifest.dependencies))
      )
        throw new Error('research-archive-dependency-changed');
      await prepareSource();
      await validateCurrentSource();
      archiveDependencies.assertCurrent();
      retainedManifest.assertCurrent();
      for (const current of preparations) current.assertCurrent();
      reusedArchiveGuard = () => {
        assertArchiveActive();
        retainedManifest.assertCurrent();
        archiveDependencies.assertCurrent();
        for (const current of preparations) current.assertCurrent();
      };
      assertArchiveActive();
      return retainedManifest;
    },
    reportChildInput(input: PiNativeChildInput) {
      return readContextReport?.beginChild(input);
    },
    readToolContext(): Pick<
      import('../types').ToolContext,
      'sessionId' | 'projectPath' | 'abort' | 'readContext' | 'nativeTurnReference'
    > {
      if (!continuationAbort) throw new Error('read-context-chain-cancellation-unavailable');
      continuationAbort.throwIfAborted();
      const saved = artifacts['read_context'] as
        | { context?: import('@closure/shared-contracts').NativeReadContext }
        | undefined;
      const readContext = control?.readContext ?? saved?.context;
      if (!readContext) throw new Error('read-context-chain-unavailable');
      const original =
        control?.original ?? (control?.manual ? { ...control.manual.operation } : operation);
      if (!original) throw new Error('read-context-chain-original-unavailable');
      return {
        sessionId: parentSessionId,
        projectPath,
        abort: continuationAbort,
        readContext,
        nativeTurnReference: original,
      };
    },
    derivativeToolContext(): Pick<
      import('../types').ToolContext,
      'sessionId' | 'projectPath' | 'abort'
    > {
      if (!operation || !continuationAbort)
        throw new Error('native-ledger-operation-context-required');
      continuationAbort.throwIfAborted();
      return { sessionId: operation.sessionId, projectPath, abort: continuationAbort };
    },
    executionKey: locator.invocationKey,
    get operation() {
      return operation;
    },
    markReadonlyToolFailure(ref: PiNativeOperationRef): void {
      if (ref.projectPath !== projectPath || readonlyToolFailure)
        throw new Error('native-chapter-operation:readonly-fallback-conflict');
      readonlyToolFailure = { ...ref };
    },
    bindCheckpointAbort(signal: AbortSignal): void {
      continuationAbort = continuationAbort ? AbortSignal.any([continuationAbort, signal]) : signal;
    },
    async checkpointOperation(terminal = false): Promise<PiNativeOperationRef | undefined> {
      const beforeFirstNativeCall =
        !input.resuming && !hadSavedOperation && !nativeInvocationEntered;
      const ref = await recover(terminal || beforeFirstNativeCall);
      // A fresh DAG may step or stop before its first native call. This absence records
      // no checkpoint and supplies no authority. Saved/recovered originals and
      // entered dispatches (including calls that threw) cannot use this path.
      if (
        (terminal || beforeFirstNativeCall) &&
        !ref &&
        !input.resuming &&
        !hadSavedOperation &&
        !control?.original &&
        !nativeInvocationEntered
      )
        return undefined;
      // A failed or not-yet-started first dispatch has no local checkpoint source. Do not replace its
      // primary refusal with a fabricated checkpoint or import its parent as a child.
      if (
        (terminal || beforeFirstNativeCall) &&
        !input.resuming &&
        !local &&
        control?.original &&
        ref
      )
        return undefined;
      if (!ref || !local)
        throw new Error('native-chapter-operation:checkpoint-original-unavailable');
      if (!terminal) {
        await prepareSource();
        await validateCurrentSource();
      }
      return ref;
    },
    generate,
    recordModelSelection,
    recordModelFallback,
    async runTool<T>(
      args: { toolId: string; params: unknown },
      execute: (
        occurrence: import('@closure/shared-contracts').PiNativeOccurrenceContext,
      ) => Promise<T>,
    ): Promise<T> {
      if (cancelled) throw new DOMException('chapter operation aborted', 'AbortError');
      const base = nodeKey();
      const seq = (toolCalls.get(base) ?? 0) + 1;
      toolCalls.set(base, seq);
      const ref = await recover();
      await prepareSource();
      if (!ref || !ports.runNativeOperationTool)
        throw new Error('native-chapter-operation:tool-ports-unavailable');
      const validateSource = validateCurrentSource;
      nativeInvocationEntered = true;
      return ports.runNativeOperationTool(
        {
          operation: ref,
          role: 'chain-mutation',
          invocationKey: `${base}:tool:${seq}:${args.toolId}`,
          toolId: args.toolId,
          params: args.params,
          validateSource,
        },
        execute,
      );
    },
    async child(role: string): Promise<NonNullable<PiNativeChildInput['operation']>> {
      if (cancelled) throw new DOMException('chapter operation aborted', 'AbortError');
      const base = nodeKey();
      const count = (factories.get(base) ?? 0) + 1;
      factories.set(base, count);
      const ref = await recover();
      await prepareSource();
      if (cancelled) throw new DOMException('chapter operation aborted', 'AbortError');
      if (!ref) throw new Error('native-chapter-operation:root-work-required');
      const validateSource = validateCurrentSource;
      nativeInvocationEntered = true;
      return {
        ref,
        role,
        source: locator.source,
        invocationKey: `${base}:${role}:child:${count}`,
        attempt: 1,
        validateSource,
        ...(currentNativeChapterEnhancedAttempt(role)
          ? { enhancedAttempt: currentNativeChapterEnhancedAttempt(role) }
          : {}),
        ...(!local && sourceValidator ? { sourceRevisions: sourceValidator.sourceRevisions } : {}),
        ...(!local && control?.original?.toolOccurrence
          ? { toolOccurrence: control.original.toolOccurrence }
          : {}),
        ...(!local ? { localRoot: true as const, onOperationBound: bindLocalOperation } : {}),
      };
    },
    async dispatchedChild(
      role: string,
      dispatchId: string,
    ): Promise<NonNullable<PiNativeChildInput['operation']>> {
      if (cancelled) throw new DOMException('chapter operation aborted', 'AbortError');
      const ref = await recover();
      await prepareSource();
      if (!ref) throw new Error('native-chapter-operation:root-work-required');
      const validateSource = validateCurrentSource;
      nativeInvocationEntered = true;
      const isConsultationRole = role === 'chain-researcher' || role === 'chain-council-member';
      const invocationKey = isConsultationRole
        ? `chain:${locator.invocationKey}:consultation:${role}:${++consultationSeq}`
        : !local && role === 'director'
          ? locator.invocationKey
          : `dispatch:${dispatchId}`;
      return {
        ref,
        role,
        source: locator.source,
        invocationKey,
        attempt: 1,
        ...(currentNativeChapterEnhancedAttempt(role)
          ? { enhancedAttempt: currentNativeChapterEnhancedAttempt(role) }
          : {}),
        validateSource,
        ...(!local && sourceValidator ? { sourceRevisions: sourceValidator.sourceRevisions } : {}),
        ...(!local && control?.original?.toolOccurrence
          ? { toolOccurrence: control.original.toolOccurrence }
          : {}),
        ...(!local ? { localRoot: true as const, onOperationBound: bindLocalOperation } : {}),
      };
    },
    async runAction<T>(
      toolId: string,
      invocationKey: string,
      params: unknown,
      execute: (
        occurrence: import('@closure/shared-contracts').PiNativeOccurrenceContext,
      ) => Promise<T>,
    ): Promise<T> {
      if (cancelled) throw new DOMException('chapter operation aborted', 'AbortError');
      const ref = await recover();
      await prepareSource();
      if (!ref || !ports.runNativeOperationTool)
        throw new Error('native-chapter-operation:tool-ports-unavailable');
      const validateSource = validateCurrentSource;
      nativeInvocationEntered = true;
      return ports.runNativeOperationTool(
        {
          operation: ref,
          role: 'chain-mutation',
          invocationKey: `action:${invocationKey}`,
          toolId,
          params,
          validateSource,
        },
        execute,
      );
    },
    async cancel(reason: string): Promise<void> {
      cancelled = true;
      const ref = await recover(true);
      if (ref && local) {
        if (!ports.cancelNativeOperation)
          throw new Error('native-chapter-operation:cancel-unavailable');
        await ports.cancelNativeOperation({ operation: ref, reason });
      }
    },
  };
}

export function readNativeChapterModelFacts(artifacts: Record<string, unknown>): {
  modelSelections: ChainModelSelected[];
  modelFallbacks: ChainModelFallback[];
} {
  const state = artifacts[NATIVE_CHAPTER_OPERATION] as
    | Partial<NativeChapterOperationState>
    | undefined;
  return {
    modelSelections: Array.isArray(state?.modelSelections)
      ? state.modelSelections.flatMap((value) => {
          const fact = chainModelSelectedSchema.safeParse(value);
          return fact.success ? [structuredClone(fact.data)] : [];
        })
      : [],
    modelFallbacks: Array.isArray(state?.modelFallbacks)
      ? state.modelFallbacks.flatMap((value) => {
          const fact = chainModelFallbackSchema.safeParse(value);
          return fact.success ? [structuredClone(fact.data)] : [];
        })
      : [],
  };
}

/** Detached presentation metadata; this projection never supplies execution authority. */
export function nativeChapterModelMetadata(
  summary: Pick<
    import('../contracts/run').RunSnapshotSummary,
    'runId' | 'modelSelections' | 'modelFallbacks'
  >,
): Record<string, unknown> {
  if (!summary.runId) return {};
  const facts = readNativeChapterModelFacts({
    [NATIVE_CHAPTER_OPERATION]: {
      modelSelections: summary.modelSelections,
      modelFallbacks: summary.modelFallbacks,
    },
  });
  return {
    chainRunId: summary.runId,
    chainModelSelections: facts.modelSelections,
    chainModelFallbacks: facts.modelFallbacks,
  };
}

export type NativeChapterOperation = ReturnType<typeof createNativeChapterOperation>;
const chapterOperationScope = new AsyncLocalStorage<NativeChapterOperation>();
export function currentNativeChapterOperation(): NativeChapterOperation | null {
  return chapterOperationScope.getStore() ?? null;
}
/** Default prepared-ammo readers preserve the actual dispatch/result boundary. */
export async function runResearchArchivePreparedRead<T extends import('../types').ToolResult>(
  toolId: string,
  params: Record<string, unknown>,
  execute: () => Promise<T>,
): Promise<T> {
  const operation = currentNativeChapterOperation();
  return operation ? operation.runResearchArchivePreparedRead(toolId, params, execute) : execute();
}

export function runWithNativeChapterOperation<T>(
  operation: NativeChapterOperation,
  run: () => Promise<T>,
): Promise<T> {
  return chapterOperationScope.run(operation, run);
}
