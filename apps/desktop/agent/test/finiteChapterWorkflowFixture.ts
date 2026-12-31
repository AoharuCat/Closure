import { canonicalJsonString } from '../src/gateway/canonical';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  nativeReadContextSchema,
  type NativeDialoguePorts,
  type NativeReadContext,
  type PiNativeAuthorOperationInput,
  type PiNativeChapterSourceBasis,
  type PiNativeChildInput,
  type PiNativeOperationCapture,
  type PiNativeOperationRef,
  type PiNativeOperationRootInput,
  type PiNativeToolExecute,
  type PiNativeToolSpec,
  type PiNativeChapterCheckpoint,
  type PiNativeChapterCheckpointClaim,
} from '@closure/shared-contracts';
import {
  createWorkflowRuntime,
  _setAuthorProfilePathForTest,
  type WorkflowRuntime,
} from '../src/runtime/workflow';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';
import type { SessionMessage, NativeTurnReference } from '../src/types';
import type { GenerateResult } from '../src/provider/ipc-provider';
import { registry } from '../src/tool/registry';
import { NATIVE_CHAPTER_OPERATION } from '../src/nodes/native-chapter-operation';
import { rmBestEffort } from './rmBestEffort';
import { currentChainNodeScope } from '../src/runtime/chainNodeScope';

const ROLES = new Set([
  'dispatch',
  'review-judge',
  'route-judge',
  'plan-review',
  'multi-review',
  'revision-guard',
  'extraction',
  'writer-draft',
  'writer-selfcheck',
  'chain-mutation',
  'director',
]);
const FIXTURE_MODEL = { keyId: 'finite-chapter-fixture', modelId: 'scripted-model' };
const MAX_MODEL_CALLS = 128;
const DEADLINE_MS = 240_000;

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function abortError(): Error {
  return Object.assign(new Error('finite chapter operation cancelled'), { name: 'AbortError' });
}

/** Complete non-writing responses; the business script still supplies each draft. */
export function finiteWriterPrelude(
  messages: SessionMessage[],
  system: string,
): GenerateResult | undefined {
  if (system.includes('出发核查员'))
    return {
      finishReason: 'stop',
      content: `${JSON.stringify({
        checklist: {
          entities_checked: true,
          sources_grounded: true,
          gaps_cleared: true,
          contradictions_zero: true,
        },
        pass: true,
        gaps: [],
        suggestions: [],
        archive_issues: [],
      })}\n<VERIFICATION_VERDICT_READY>`,
    };
  if (!system.includes('故事写作者')) return undefined;
  const prompt = messages.at(-1)?.content ?? '';
  if (prompt.includes('<CAST_DECLARATION_READY>'))
    return {
      finishReason: 'stop',
      content: `${JSON.stringify({
        synopsis: '主角抵达 B 城。',
        present: [{ name: '主角' }],
        mentioned: [],
      })}\n<CAST_DECLARATION_READY>`,
    };
  if (prompt.includes('<RESEARCH_BRIEF_READY>'))
    return {
      finishReason: 'stop',
      content: `${JSON.stringify({
        plan: '按任务卡抵达 B 城',
        entries: [],
        issues: [],
        execution_plan: [{ scene_ref: 's1', beat_coverage: '抵达' }],
        deviations: [],
      })}\n<RESEARCH_BRIEF_READY>`,
    };
  return undefined;
}
interface Intake {
  ownerId: string;
  basis: PiNativeChapterSourceBasis;
  captured: PiNativeAuthorOperationInput;
}
interface Operation {
  ref: PiNativeOperationRef;
  intake: Intake;
  sourceRevisions: Record<string, string>;
  deadline: number;
  modelCalls: number;
  cancelled: boolean;
  runs: Set<string>;
}
interface Conversation {
  operation: Operation;
  requestId: string;
  messages: SessionMessage[];
  completed: boolean;
}
interface CheckpointLease {
  operation: Operation;
  previous: PiNativeChapterCheckpoint;
  controller: AbortController;
  runId?: string;
  terminalHash?: string;
}

/**
 * Finite agent-layer host double, only for the chapter business suite. Captures,
 * exact roots, source snapshots, predecessor cutoffs and cancellation are checked
 * here; this is not evidence of main-host SQLite authority or provider execution.
 */
export function createFiniteChapterWorkflowFixture(options: {
  projectPath: string;
  generate: GenerateFn;
  runState?: NonNullable<Parameters<typeof createWorkflowRuntime>[0]>['runState'];
  /** Canonical unit facade may attach the same runtime instead of creating a second executor. */
  runtime?: WorkflowRuntime;
  /** Supplied by the real scripted native callback, never by a locator DTO. */
  currentAuthorOriginal?: () => NativeTurnReference | undefined;
}) {
  const { projectPath, generate } = options;
  const privateProfile = options.runtime
    ? undefined
    : mkdtempSync(path.join(tmpdir(), 'closure-finite-chapter-profile-'));
  if (privateProfile) _setAuthorProfilePathForTest(path.join(privateProfile, 'author-profile.md'));
  const sourceFile = path.join(projectPath, 'finite-chapter-source.json');
  const captures = new WeakMap<PiNativeOperationCapture, Intake>();
  const operations = new Map<string, Operation>();
  const locators = new Map<string, PiNativeOperationRef>();
  const conversations = new Map<string, Conversation>();
  // Receipts are produced by workflow's awaited persistence port, not by the
  // mutable business cache. They model only this finite host's own executions.
  const checkpoints = new Map<string, PiNativeChapterCheckpoint>();
  const readContexts = new Map<string, NativeReadContext>();
  const checkpointOperations = new Map<string, Operation>();
  const makeFixtureReadContext = (
    ownerId: string,
    originalRequestId: string,
    episodeId: string,
  ): NativeReadContext => {
    const orderedEpisodeIds = [episodeId];
    return nativeReadContextSchema.parse({
      version: 1,
      workId: 'FINITE-fixture-work',
      projectPath,
      sessionId: ownerId,
      originalRequestId,
      target: { episodeId, targetOrdinal: 0 },
      presentationOrder: {
        orderedEpisodeIds,
        witnessSha256: createHash('sha256').update(JSON.stringify(orderedEpisodeIds)).digest('hex'),
      },
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
      t: { kind: 'unknown', reason: 'FINITE-fixture-story-time-not-selected' },
      pov: { kind: 'author' },
      provenance: {
        source: 'native-question',
        questionEntryId: 'FINITE-question',
        answerEntryId: 'FINITE-answer',
      },
      contextSha256: createHash('sha256')
        .update(JSON.stringify({ projectPath, ownerId, originalRequestId, episodeId }))
        .digest('hex'),
    });
  };
  const claims = new WeakMap<PiNativeChapterCheckpointClaim, CheckpointLease>();
  const claimControllers = new Map<Operation, Set<AbortController>>();
  const consumed = new Set<string>();
  let capturingOwner: string | undefined;
  const key = (ref: PiNativeOperationRef) =>
    `${ref.projectPath}\0${ref.sessionId}\0${ref.originalRequestId}`;
  const locatorKey = (input: {
    projectPath: string;
    source: string;
    invocationKey: string;
    attempt: number;
  }) => `${input.projectPath}\0${input.source}\0${input.invocationKey}\0${input.attempt}`;
  function currentSource(): PiNativeChapterSourceBasis {
    return JSON.parse(readFileSync(sourceFile, 'utf8')) as PiNativeChapterSourceBasis;
  }
  function checkIntake(intake: Intake): void {
    const owner = runtime.getSession(intake.ownerId);
    if (
      !owner ||
      owner.projectPath !== projectPath ||
      (owner.permissionMode ?? 'suggest') !== intake.captured.permissionMode
    ) {
      throw new Error('finite-chapter:intake-stale');
    }
    if (
      intake.captured.projectPath !== projectPath ||
      hash(currentSource()) !== hash(intake.basis)
    ) {
      throw new Error('finite-chapter:source-changed:intake');
    }
  }
  function requireOperation(ref: PiNativeOperationRef): Operation {
    const operation = operations.get(key(ref));
    if (!operation || ref.projectPath !== projectPath)
      throw new Error('finite-chapter:original-unavailable');
    if (operation.cancelled) throw abortError();
    if (Date.now() >= operation.deadline) throw new Error('finite-chapter:deadline-exceeded');
    checkIntake(operation.intake);
    return operation;
  }
  function checkTools(
    operation: Operation,
    role: string,
    tools: readonly PiNativeToolSpec[],
  ): void {
    if (!ROLES.has(role)) throw new Error(`finite-chapter:role-unavailable:${role}`);
    const offered = operation.intake.captured.roleToolCandidates[role] ?? [];
    if (
      tools.some(
        (tool) =>
          !offered.some((candidate) => candidate.id === tool.id && hash(candidate) === hash(tool)),
      )
    ) {
      throw new Error('finite-chapter:tool-outside-capture');
    }
  }
  function businessChild(operation: Operation): string {
    const owner = runtime.getSession(operation.intake.ownerId)!;
    const child = [...owner.children]
      .reverse()
      .map((id) => runtime.getSession(id))
      .find((session) => session?.agentName === 'chapter-chain');
    if (!child || child.projectPath !== projectPath || child.parentId !== owner.id)
      throw new Error('finite-chapter:child-unavailable');
    return child.id;
  }
  async function model(
    operation: Operation,
    input: {
      role: string;
      system?: string;
      messages: SessionMessage[];
      tools: readonly PiNativeToolSpec[];
      sessionId?: string;
      abort: AbortSignal;
      onDelta?: (delta: { type: 'text' | 'reasoning'; delta: string }) => void;
    },
  ) {
    requireOperation(operation.ref);
    checkTools(operation, input.role, input.tools);
    if (input.abort.aborted) throw abortError();
    if (++operation.modelCalls > MAX_MODEL_CALLS)
      throw new Error('finite-chapter:model-budget-exceeded');
    const scope = currentChainNodeScope();
    if (
      !scope?.chainRunId ||
      scope.parentSessionId !== operation.intake.ownerId ||
      scope.projectPath !== projectPath
    )
      throw new Error('finite-chapter:run-owner-invalid');
    operation.runs.add(scope.chainRunId);
    const definitions = input.tools.map((tool) => registry.get(tool.id));
    if (definitions.some((tool) => !tool))
      throw new Error('finite-chapter:tool-definition-missing');
    const response = await generate(
      input.messages,
      input.system ?? '',
      definitions.filter((tool) => tool !== undefined),
      input.abort,
      {
        lane: 'background',
        sessionId: input.sessionId ?? businessChild(operation),
        taskType: input.role as NonNullable<Parameters<GenerateFn>[4]>['taskType'],
        modelRef: FIXTURE_MODEL,
        onDelta: (delta) => {
          if (delta.type === 'text' || delta.type === 'reasoning')
            input.onDelta?.({ type: delta.type, delta: delta.delta });
        },
      },
    );
    if (input.abort.aborted) throw abortError();
    requireOperation(operation.ref);
    return response;
  }
  const unavailable = async (): Promise<never> => {
    throw new Error('finite-chapter:port-not-offered');
  };
  const ports: NativeDialoguePorts = {
    proposeNativeAtlasSync: unavailable,
    prepareNativeAtlasSyncReviewChild: unavailable,
    completeNativeAtlasSyncReview: unavailable,
    readNativeAtlasSyncReview: unavailable,
    applyNativeAtlasSync: unavailable,
    isProjectNativeActive: async (candidate) => candidate === projectPath,
    supportsNativeModel: async (ref) => ref === undefined || hash(ref) === hash(FIXTURE_MODEL),
    async persistNativeChapterCheckpoint(input) {
      const operation = operations.get(key(input.operation));
      const snapshot = input.snapshot as RunSnapshot;
      const owner = runtime.getSession(input.parentSessionId);
      if (
        !operation ||
        input.projectPath !== projectPath ||
        owner?.projectPath !== projectPath ||
        operation.intake.ownerId !== owner.id ||
        snapshot.projectPath !== projectPath ||
        (runtime.getChainSnapshot(owner.id) !== snapshot &&
          !(
            operation.cancelled &&
            snapshot.status === 'aborted' &&
            canonicalJsonString(snapshot) ===
              canonicalJsonString({ ...runtime.getChainSnapshot(owner.id), status: 'aborted' })
          ))
      )
        throw new Error('finite-chapter:checkpoint-producer-required');
      const previous = checkpoints.get(owner.id);
      const claim = input.claim && claims.get(input.claim);
      if (
        input.claim &&
        (!claim ||
          claim.operation !== operation ||
          (input.claim.abort.aborted && snapshot.status !== 'aborted'))
      )
        throw new Error('finite-chapter:checkpoint-claim-untrusted');
      if (
        claim &&
        ((claim.runId !== undefined && claim.runId !== snapshot.runId) ||
          (claim.runId === undefined &&
            canonicalJsonString(previous?.ref) !== canonicalJsonString(claim.previous.ref)))
      )
        throw new Error('finite-chapter:checkpoint-claim-stale');
      const prevStatus = (previous?.snapshot as RunSnapshot | undefined)?.status;
      const matchingPreviousRun =
        previous &&
        !claim &&
        canonicalJsonString(input.previous) === canonicalJsonString(previous.ref) &&
        key(previous.operation) === key(operation.ref) &&
        (previous.snapshot as RunSnapshot).runId === snapshot.runId;
      // Mirror nativeChapterCheckpoint.ts lines 322-345: accept exact idempotent replay
      // and same-operation running -> non-running transition when claim was consumed at onCheckpoint.
      if (
        matchingPreviousRun &&
        prevStatus === snapshot.status &&
        hash(previous.snapshot) === hash(snapshot)
      )
        return { ...previous.ref };
      const runningTransition = matchingPreviousRun && prevStatus === 'running';
      if (!operation.runs.has(snapshot.runId) && !claim && !runningTransition)
        throw new Error('finite-chapter:checkpoint-run-unobserved');
      const freshAfterTerminal =
        previous &&
        !['running', 'paused'].includes((previous.snapshot as RunSnapshot).status) &&
        checkpointOperations.get(owner.id) !== operation &&
        operation.runs.has(snapshot.runId);
      if (
        previous &&
        !freshAfterTerminal &&
        (canonicalJsonString(input.previous) !== canonicalJsonString(previous.ref) ||
          key(previous.operation) !== key(operation.ref) ||
          ((previous.snapshot as RunSnapshot).runId !== snapshot.runId && !claim))
      )
        throw new Error('finite-chapter:checkpoint-conflict');
      if (!previous && (input.previous || input.claim))
        throw new Error('finite-chapter:checkpoint-conflict');
      if (snapshot.artifacts.read_context === undefined) {
        const briefInput = snapshot.artifacts.chapter_brief_input as
          | { episodeId?: unknown }
          | undefined;
        const episodeId =
          typeof briefInput?.episodeId === 'string' && briefInput.episodeId.trim()
            ? briefInput.episodeId.trim()
            : 'ep1';
        const rc = makeFixtureReadContext(
          operation.ref.sessionId,
          operation.ref.originalRequestId,
          episodeId,
        );
        readContexts.set(rc.contextSha256, rc);
        snapshot.artifacts.read_context = {
          status: 'qualified',
          context: rc,
          delivery: 'prepared',
        };
      } else {
        const existingRc = (
          snapshot.artifacts.read_context as { context?: NativeReadContext } | undefined
        )?.context;
        if (existingRc?.contextSha256)
          readContexts.set(existingRc.contextSha256, structuredClone(existingRc));
      }
      const saved = structuredClone(snapshot);
      const snapshotHash = hash(saved);
      if (claim?.terminalHash) {
        if (claim.terminalHash !== snapshotHash)
          throw new Error('finite-chapter:checkpoint-claim-retired');
        return { ...previous!.ref };
      }
      if (claim) {
        claim.runId = snapshot.runId;
        if (snapshot.status !== 'running') claim.terminalHash = snapshotHash;
      }
      const ref = {
        projectPath,
        parentSessionId: owner.id,
        runId: saved.runId,
        revision: (previous?.ref.revision ?? 0) + 1,
        snapshotHash,
      };
      checkpoints.set(owner.id, { ref, operation: { ...operation.ref }, snapshot: saved });
      checkpointOperations.set(owner.id, operation);
      return { ...ref };
    },
    async readNativeChapterCheckpoint(input) {
      const owner = runtime.getSession(input.parentSessionId);
      const original = options.currentAuthorOriginal?.();
      if (input.projectPath !== projectPath || owner?.projectPath !== projectPath)
        throw new Error('finite-chapter:checkpoint-owner-invalid');
      if (
        input.author &&
        (!original?.toolOccurrence ||
          original.sessionId !== owner.id ||
          original.toolOccurrence.toolName !== 'write_chapter' ||
          (input.author &&
            (original.originalRequestId !== input.author.originalRequestId ||
              canonicalJsonString(original.toolOccurrence) !==
                canonicalJsonString(input.author.toolOccurrence))))
      )
        throw new Error('finite-chapter:live-original-required');
      if (input.author) {
        const occurrence = original!.toolOccurrence!;
        const assistant = owner.messages.find(
          (message) => message.id === occurrence.sourceMessageId && message.role === 'assistant',
        );
        const call = assistant?.toolCalls?.[occurrence.callIndex];
        if (
          !call ||
          call.id !== occurrence.callId ||
          call.name !== 'write_chapter' ||
          canonicalJsonString(JSON.parse(call.arguments)) !==
            canonicalJsonString(input.author.params)
        )
          throw new Error('finite-chapter:live-arguments-mismatch');
      }
      const checkpoint = checkpoints.get(owner.id);
      if (checkpoint) {
        // The real later author call may start a fresh chapter after completed
        // history; it cannot normally resume or claim that completed checkpoint.
        if (input.author && (checkpoint.snapshot as RunSnapshot).status === 'completed')
          return undefined;
        if (input.expectedRunId !== undefined && input.expectedRunId !== checkpoint.ref.runId)
          throw new Error('finite-chapter:checkpoint-run-not-offered');
        if (!input.forCancellation && (checkpoint.snapshot as RunSnapshot).status !== 'paused')
          throw new Error('finite-chapter:checkpoint-not-paused');
        if (!input.forCancellation) {
          const operation = requireOperation(checkpoint.operation);
          if (checkpointOperations.get(owner.id) !== operation)
            throw new Error('finite-chapter:checkpoint-original-replaced');
        }
        return structuredClone(checkpoint);
      }
      const snapshot = runtime.getChainSnapshot(owner.id);
      if (snapshot?.status === 'paused' || snapshot?.status === 'running')
        throw new Error('finite-chapter:checkpoint-resume-not-offered');
      if (input.expectedRunId !== undefined)
        throw new Error('finite-chapter:checkpoint-run-not-offered');
      // Absence (including the cancellation probe) consumes no author authority.
      return undefined;
    },
    async consumeNativeChapterCheckpoint(input) {
      const checkpoint = checkpoints.get(input.checkpoint.parentSessionId);
      if (
        !checkpoint ||
        canonicalJsonString(checkpoint.ref) !== canonicalJsonString(input.checkpoint)
      )
        throw new Error('finite-chapter:checkpoint-claim-not-offered');
      const operation = requireOperation(checkpoint.operation);
      if (
        (checkpoint.snapshot as RunSnapshot).status !== 'paused' ||
        consumed.has(canonicalJsonString(checkpoint.ref))
      )
        throw new Error('finite-chapter:checkpoint-already-consumed');
      if (input.author) throw new Error('finite-chapter:later-author-claim-not-offered');
      const controller = new AbortController();
      const claim: PiNativeChapterCheckpointClaim = Object.freeze({
        kind: 'native-chapter-checkpoint-claim',
        abort: controller.signal,
      });
      claims.set(claim, { operation, previous: checkpoint, controller });
      const controllers = claimControllers.get(operation) ?? new Set<AbortController>();
      controllers.add(controller);
      claimControllers.set(operation, controllers);
      consumed.add(canonicalJsonString(checkpoint.ref));
      return claim;
    },
    captureNativeAuthorOperation(input) {
      if (!capturingOwner || input.projectPath !== projectPath) return undefined;
      const capture: PiNativeOperationCapture = Object.freeze({ kind: 'native-operation-capture' });
      const intake = {
        ownerId: capturingOwner,
        basis: currentSource(),
        captured: structuredClone(input),
      };
      checkIntake(intake);
      captures.set(capture, intake);
      return capture;
    },
    async createNativeChapterSourceValidator(input) {
      if (input.projectPath !== projectPath)
        throw new Error('finite-chapter:source-project-conflict');
      const basis = input.basis ?? requireOperation(input.operation!).intake.basis;
      if (hash(basis) !== hash(currentSource()))
        throw new Error('finite-chapter:source-changed:validator-create');
      const sourceRevisions = { fixtureChapterSource: hash(basis) };
      let bound: Operation | undefined;
      return {
        sourceRevisions,
        validateSource: async () => {
          if (hash(basis) !== hash(currentSource()))
            throw new Error('finite-chapter:source-changed:validator-current');
          if (bound) requireOperation(bound.ref);
        },
        bindOperation(ref) {
          bound = requireOperation(ref);
          if (hash(bound.sourceRevisions) !== hash(sourceRevisions))
            throw new Error('finite-chapter:source-binding-conflict');
        },
      };
    },
    async runNativeOperationRoot(input) {
      const intake = captures.get(input.capture);
      if (
        !intake ||
        input.projectPath !== projectPath ||
        input.source !== 'chapter-chain' ||
        input.attempt !== 1 ||
        input.invocationKey !== `chapter:${intake.ownerId}` ||
        !input.rootCallKey.startsWith('chain:') ||
        !input.rootCallKey.endsWith('#1')
      ) {
        throw new Error('finite-chapter:capture-invalid');
      }
      checkIntake(intake);
      if (
        !input.validateSource ||
        hash(input.sourceRevisions) !== hash({ fixtureChapterSource: hash(intake.basis) })
      ) {
        throw new Error('finite-chapter:source-required');
      }
      await input.validateSource();
      if (input.abort?.aborted) throw abortError();
      if (locators.has(locatorKey(input))) throw new Error('finite-chapter:root-conflict');
      const ref = {
        projectPath,
        sessionId: `finite-root:${randomUUID()}`,
        originalRequestId: `finite-intake:${randomUUID()}`,
      };
      const operation: Operation = {
        ref,
        intake,
        sourceRevisions: { ...input.sourceRevisions! },
        deadline: Date.now() + DEADLINE_MS,
        modelCalls: 0,
        cancelled: false,
        runs: new Set(),
      };
      operations.set(key(ref), operation);
      locators.set(locatorKey(input), ref);
      await input.onOperationBound?.(ref);
      const result = await ports.runNativeOperationOneShot!({ ...input, operation: ref });
      return { ...result, operation: ref };
    },
    async readNativeOperationRoleToolCandidates(input) {
      const operation = requireOperation(input.operation);
      if (!ROLES.has(input.role)) throw new Error('finite-chapter:role-unavailable');
      return structuredClone(operation.intake.captured.roleToolCandidates[input.role] ?? []);
    },
    async runNativeOperationOneShot(input) {
      const operation = requireOperation(input.operation);
      if (!input.validateSource) throw new Error('finite-chapter:source-required');
      await input.validateSource();
      if (
        input.attempt < 1 ||
        (!input.invocationKey.startsWith('chain:') &&
          input.invocationKey !== `chapter:${operation.intake.ownerId}`)
      )
        throw new Error('finite-chapter:call-key-invalid');
      const content = input.userContent;
      if (typeof content !== 'string') throw new Error('finite-chapter:unexpected-media');
      input.onModelSelected?.(FIXTURE_MODEL);
      const messages: SessionMessage[] = (input.history ?? []).map((message) => {
        if (
          (message.role !== 'user' && message.role !== 'assistant') ||
          typeof message.content !== 'string'
        )
          throw new Error('finite-chapter:one-shot-history-invalid');
        return { id: randomUUID(), role: message.role, content: message.content, createdAt: 0 };
      });
      messages.push({ id: randomUUID(), role: 'user', content, createdAt: 0 });
      const result = await model(operation, {
        role: input.role,
        messages,
        system: input.systemPrompt,
        tools: [],
        abort: input.abort ?? new AbortController().signal,
        onDelta: input.onGenerationDelta,
      });
      if (result.finishReason !== 'stop')
        throw new Error('finite-chapter:unexpected-finish-reason');
      return {
        content: result.content,
        finishReason: 'stop',
        modelRef: FIXTURE_MODEL,
        nativeEntryId: `finite-answer:${randomUUID()}`,
        replayed: false,
      };
    },
    async readNativeOperation(input) {
      const ref = locators.get(locatorKey(input));
      if (ref && !input.forCancellation) requireOperation(ref);
      return ref;
    },
    async readNativeReadContext(input) {
      const originalRequestId =
        input.source === 'ordinary'
          ? input.originalRequestId
          : input.author.operation.originalRequestId;
      const existing = input.expectedContextSha256
        ? readContexts.get(input.expectedContextSha256)
        : undefined;
      if (
        existing &&
        existing.projectPath === input.projectPath &&
        existing.sessionId === input.sessionId &&
        existing.originalRequestId === originalRequestId
      ) {
        return { status: 'qualified' as const, context: structuredClone(existing) };
      }
      const rc = makeFixtureReadContext(
        input.sessionId,
        originalRequestId,
        input.episodeId ?? 'ep1',
      );
      if (input.expectedContextSha256 && rc.contextSha256 !== input.expectedContextSha256) {
        return { status: 'unavailable' as const, reason: 'source-changed' as const };
      }
      readContexts.set(rc.contextSha256, rc);
      return { status: 'qualified' as const, context: structuredClone(rc) };
    },
    async observeNativeChapterWorldSource() {
      return { state: 'absent' as const };
    },
    async cancelNativeOperation(input) {
      const operation = operations.get(key(input.operation));
      if (!operation) throw new Error('finite-chapter:original-unavailable');
      operation.cancelled = true;
      for (const controller of claimControllers.get(operation) ?? [])
        controller.abort(abortError());
      return {
        cancelledConversations: [...conversations]
          .filter(([, value]) => value.operation === operation)
          .map(([id]) => id),
      };
    },
    async runNativeOperationTool(input, execute) {
      const operation = requireOperation(input.operation);
      if (input.role !== 'chain-mutation' || !input.validateSource)
        throw new Error('finite-chapter:effect-not-offered');
      const candidate = operation.intake.captured.roleToolCandidates[input.role]?.find(
        (tool) => tool.id === input.toolId,
      );
      if (!candidate) throw new Error('finite-chapter:effect-not-offered');
      await input.validateSource();
      const assertCurrent = async () => {
        requireOperation(input.operation);
        await input.validateSource!();
      };
      await assertCurrent();
      return execute({
        operation: input.operation,
        occurrenceKey: input.invocationKey,
        toolId: input.toolId,
        paramsHash: createHash('sha256').update(canonicalJsonString(input.params)).digest('hex'),
        manifestRevision: candidate.manifestRevision ?? 'finite-fixture-v1',
        conversationId: input.operation.sessionId,
        requestId: input.operation.originalRequestId,
        assertCurrent,
      });
    },
    async runNativeChild(input, executeTool: PiNativeToolExecute) {
      if (
        !input.operation ||
        input.projectPath !== projectPath ||
        input.operation.source !== 'chapter-chain'
      )
        throw new Error('finite-chapter:child-original-required');
      const operation = requireOperation(input.operation.ref);
      if (!input.operation.validateSource) throw new Error('finite-chapter:source-required');
      await input.operation.validateSource();
      checkTools(operation, input.operation.role, input.tools);
      const messages: SessionMessage[] = [];
      if (input.contextContinuation) {
        const predecessor = conversations.get(input.contextContinuation.sessionId);
        if (
          !predecessor?.completed ||
          predecessor.operation !== operation ||
          predecessor.requestId !== input.contextContinuation.requestId
        ) {
          throw new Error('finite-chapter:predecessor-invalid');
        }
        messages.push(...structuredClone(predecessor.messages));
      }
      if (conversations.has(input.childSessionId))
        throw new Error('finite-chapter:child-replay-conflict');
      const conversation = { operation, requestId: input.requestId, messages, completed: false };
      conversations.set(input.childSessionId, conversation);
      messages.push({ id: randomUUID(), role: 'user', content: input.taskPrompt, createdAt: 0 });
      input.onEvent?.({ kind: 'model_selected', modelRef: FIXTURE_MODEL });
      const rounds = input.maxRounds;
      if (!Number.isInteger(rounds) || rounds! < 1 || rounds! > 50)
        throw new Error('finite-chapter:round-bound-required');
      for (let round = 0; round < rounds!; round += 1) {
        const messageId = randomUUID();
        const response = await model(operation, {
          role: input.operation.role,
          messages: [...messages],
          system: input.systemPrompt,
          tools: input.tools,
          sessionId: input.childSessionId,
          abort: input.abort,
          onDelta: (delta) =>
            input.onEvent?.({ kind: 'delta', messageId, field: delta.type, text: delta.delta }),
        });
        const calls = response.toolCalls ?? [];
        if (calls.some((call) => !input.tools.some((tool) => tool.id === call.name)))
          throw new Error('finite-chapter:tool-outside-capture');
        input.onEvent?.({
          kind: 'assistant',
          messageId,
          nativeEntryId: messageId,
          text: response.content,
          toolCalls: calls,
          modelRef: FIXTURE_MODEL,
        });
        messages.push({
          id: messageId,
          role: 'assistant',
          content: response.content,
          toolCalls: calls,
          createdAt: 0,
        });
        for (const [callIndex, call] of calls.entries()) {
          const result = await executeTool({
            sourceMessageId: messageId,
            callIndex,
            callId: call.id,
            toolName: call.name,
            args: JSON.parse(call.arguments),
          });
          const id = randomUUID();
          messages.push({
            id,
            role: 'tool',
            content: result.output,
            toolResults: [{ toolCallId: call.id, toolName: call.name, output: result.output }],
            createdAt: 0,
          });
          input.onEvent?.({
            kind: 'tool',
            messageId: id,
            nativeEntryId: id,
            callId: call.id,
            toolName: call.name,
            output: result.output,
            isError: result.isError === true,
          });
        }
        if (
          !calls.length ||
          input.stopMarkers?.some((marker) => marker && response.content.includes(marker))
        ) {
          conversation.completed = true;
          return {
            status: 'completed',
            content: response.content,
            nativeConversationId: input.childSessionId,
          };
        }
      }
      return { status: 'error', error: `turn-round-budget-exceeded:maxRounds=${rounds}` };
    },
    runNativeTurn: unavailable,
    runNativeCard: unavailable,
    sealCardRun: unavailable,
    cancelCardRuns: unavailable,
    runNativeOneShot: unavailable,
    cancelNativeRun: unavailable,
    recordExternalTurn: unavailable,
  };
  const runtime =
    options.runtime ??
    createWorkflowRuntime({
      generate,
      nativeDialogue: ports,
      ...(options.runState ? { runState: options.runState } : {}),
    });
  async function admit(
    ownerId: string,
    artifacts: Record<string, unknown>,
    observedBasis?: PiNativeChapterSourceBasis,
    newAction = false,
    original?: NativeTurnReference,
  ): Promise<void> {
    const owner = runtime.getSession(ownerId);
    if (!owner || owner.projectPath !== projectPath)
      throw new Error('finite-chapter:intake-owner-invalid');
    const basis: PiNativeChapterSourceBasis = observedBasis ?? {
      version: 1,
      project: structuredClone(artifacts),
      style: { state: 'absent' },
      world: { state: 'absent' },
      priorChapters: [],
    };
    if (newAction || !operations.size) writeFileSync(sourceFile, JSON.stringify(basis));
    if (newAction)
      locators.delete(
        locatorKey({
          projectPath,
          source: 'chapter-chain',
          invocationKey: `chapter:${ownerId}`,
          attempt: 1,
        }),
      );
    if (hash(basis) !== hash(currentSource())) throw new Error('finite-chapter:source-changed');
    capturingOwner = ownerId;
    const permissionMode = owner.permissionMode ?? 'suggest';
    const roleToolCandidates = runtime.captureChapterRoleToolCandidates('execution');
    const capture = ports.captureNativeAuthorOperation!({
      projectPath,
      permissionMode,
      tools: [],
      roleToolCandidates,
    });
    capturingOwner = undefined;
    if (!capture) throw new Error('finite-chapter:capture-unavailable');
    if (original) {
      if (!original.sessionId || !original.toolOccurrence || original.sessionId !== ownerId)
        throw new Error('finite-chapter:live-original-required');
      const ref = {
        projectPath,
        sessionId: ownerId,
        originalRequestId: original.originalRequestId,
      };
      const previous = operations.get(key(ref));
      operations.set(key(ref), {
        ref,
        intake: captures.get(capture)!,
        sourceRevisions: { fixtureChapterSource: hash(basis) },
        deadline: previous?.deadline ?? Date.now() + DEADLINE_MS,
        modelCalls: previous?.modelCalls ?? 0,
        cancelled: previous?.cancelled ?? false,
        runs: previous?.runs ?? new Set(),
      });
    }
    // A fresh finite intake prepares its own view. It must not put a preview
    // operation into the caller's artifacts and mislabel them as saved state.
    // A real live original retains its shared Director/binding lifecycle.
    const ownerAbort = new AbortController();
    const control = {
      capture,
      basis,
      abort: ownerAbort.signal,
      get readContext(): NativeReadContext | undefined {
        const ref = locators.get(
          locatorKey({
            projectPath,
            source: 'chapter-chain',
            invocationKey: `chapter:${ownerId}`,
            attempt: 1,
          }),
        );
        if (!ref && !original) return undefined;
        const sessionId = ref?.sessionId ?? ownerId;
        const originalRequestId = ref?.originalRequestId ?? original!.originalRequestId;
        const briefInput = artifacts.chapter_brief_input as { episodeId?: unknown } | undefined;
        const episodeId =
          typeof briefInput?.episodeId === 'string' && briefInput.episodeId.trim()
            ? briefInput.episodeId.trim()
            : 'ep1';
        const rc = makeFixtureReadContext(sessionId, originalRequestId, episodeId);
        readContexts.set(rc.contextSha256, rc);
        return rc;
      },
      ...(original ? { original } : {}),
    };
    await runtime.prepareChapterOperation(
      ownerId,
      original ? artifacts : structuredClone(artifacts),
      control,
    );
  }
  async function seedSnapshot(ownerId: string, snapshot: RunSnapshot): Promise<RunSnapshot> {
    // The requested business shape selects a real producer stop, never a receipt.
    // Only the actual workflow's persisted result is returned to the caller.
    const initial = currentSource().project as Record<string, unknown>;
    const stage =
      snapshot.currentNodeId === 'route-agent'
        ? 'final'
        : snapshot.currentNodeId === 'brief-reviewer-node'
          ? 'brief'
          : 'draft';
    const seeded = await runtime.runChapterChain(ownerId, structuredClone(initial), {
      mode: { pauseStages: [stage], escalateMode: 'ask' },
    });
    if (seeded.status !== 'paused')
      throw new Error(`finite-chapter:seed-root-failed:${JSON.stringify(seeded)}`);
    const recorded = runtime.getChainSnapshot(ownerId);
    if (!recorded?.artifacts[NATIVE_CHAPTER_OPERATION] || !checkpoints.has(ownerId))
      throw new Error('finite-chapter:seed-root-missing');
    return structuredClone(recorded);
  }
  return {
    runtime,
    ports,
    admit,
    seedSnapshot,
    sourceFile,
    dispose: () => {
      if (privateProfile) {
        _setAuthorProfilePathForTest(null);
        rmBestEffort(privateProfile);
      }
    },
  };
}

export type FiniteChapterWorkflowFixture = ReturnType<typeof createFiniteChapterWorkflowFixture>;
export type FiniteChapterRootRequest = PiNativeOperationRootInput;
export type FiniteChapterChildRequest = PiNativeChildInput;
