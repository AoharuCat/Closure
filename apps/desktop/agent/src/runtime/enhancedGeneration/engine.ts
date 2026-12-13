import type {
  EnhancedCandidate,
  EnhancedData,
  EnhancedHostGate,
  EnhancedMaterialRead,
  EnhancedMaterialSlice,
  EnhancedScope,
  EnhancedSolverAdapter,
  EnhancedStopReason,
  EnhancedValidation,
  EnhancedValidator,
} from './types';
import { createEnhancedCandidate, enhancedCopy } from './value';
import { assertEnhancedValidator } from './validator';
import { createEnhancedSolverWorkspace, EnhancedWriterBusyError } from './workspace';
import { EnhancedHostStopError } from './hostStop';
import {
  checkpointReason,
  checkpointValidation,
  readEnhancedEngineCheckpoint,
  type EnhancedEngineCheckpoint,
  type EnhancedEnginePhase,
} from './checkpoint';
export type { EnhancedEngineCheckpoint, EnhancedEnginePhase } from './checkpoint';

// Only an in-flight writer lock. Native remains the durable request/effect authority.
const requestWriters = new Set<string>();

export interface EnhancedEngineSnapshot<Receipt = unknown> {
  /** The only goal verdict. Phase/reason are execution facts, not quality categories. */
  readonly completed: boolean;
  readonly phase: EnhancedEnginePhase;
  readonly strategy: 'normal' | 'tagged' | 'tvd';
  readonly candidate?: EnhancedCandidate;
  readonly validation?: EnhancedValidation;
  readonly reason?: EnhancedStopReason;
  readonly receipt?: Receipt;
}
export interface EnhancedGenerationHost<Receipt = unknown> {
  readonly gate: EnhancedHostGate;
  /** Capture-only attempt; host must not publish an unvalidated normal draft. */
  readonly normal: (input: {
    readonly scope: EnhancedScope;
    readonly strategy: 'normal' | 'tagged';
    readonly tagIndex?: number;
  }) => Promise<
    { readonly kind: 'candidate'; readonly data: EnhancedData } | { readonly kind: 'failed' }
  >;
  /** Bind to a fresh native child/oneShot with only this adapter, not original history. */
  readonly solve: (adapter: EnhancedSolverAdapter, scope: EnhancedScope) => Promise<unknown>;
  readonly readMaterial: (input: EnhancedMaterialRead) => Promise<EnhancedMaterialSlice>;
  /** Native host retains receipt/effect reconciliation. Called at most once by this engine. */
  readonly publish: (input: {
    readonly scope: EnhancedScope;
    readonly candidate: EnhancedCandidate;
    readonly validation: EnhancedValidation;
  }) => Promise<Receipt>;
}
export interface EnhancedGenerationEngine<Receipt = unknown> {
  readonly snapshot: () => EnhancedEngineSnapshot<Receipt>;
  /** Pure JSON at a step boundary, or inside publish before its first native effect (write-ahead). */
  readonly checkpoint: () => EnhancedEngineCheckpoint;
  readonly advance: () => Promise<EnhancedEngineSnapshot<Receipt>>;
  /** Finite cooperative batch, not a scheduler or a second budget ledger. */
  readonly run: (maxSteps?: number) => Promise<EnhancedEngineSnapshot<Receipt>>;
  /** Explicit host recovery after budget addition/dependency repair. Cancellation is terminal. */
  readonly resume: (options?: { readonly additionalSolverRounds?: number }) => boolean;
}

export const DEFAULT_MAX_SOLVER_ROUNDS = 12;
export const DEFAULT_MAX_CONSECUTIVE_NO_PROGRESS_ROUNDS = 4;

export function createEnhancedGenerationEngine<Receipt = unknown>(options: {
  readonly scope: EnhancedScope;
  readonly validator: EnhancedValidator;
  readonly host: EnhancedGenerationHost<Receipt>;
  readonly taggedRetries?: number;
  readonly restore?: EnhancedEngineCheckpoint;
  /** Max total TVD solver rounds before halting with `no-progress` (default: 12). */
  readonly maxSolverRounds?: number;
  /** Max consecutive zero-edit / already-rejected solver rounds before halting with `no-progress` (default: 4). */
  readonly maxConsecutiveNoProgressRounds?: number;
}): EnhancedGenerationEngine<Receipt> {
  const { validator } = options;
  const scope = Object.freeze({
    operationId: options.scope.operationId,
    requestId: options.scope.requestId,
    signal: options.scope.signal,
  });
  const writerKey = JSON.stringify([scope.operationId, scope.requestId]);
  assertEnhancedValidator(validator);
  const host = Object.freeze({ ...options.host });
  const taggedRetries = options.taggedRetries ?? 0;
  if (!Number.isSafeInteger(taggedRetries) || taggedRetries < 0)
    throw new TypeError('taggedRetries must be a finite nonnegative integer');
  const maxSolverRounds = options.maxSolverRounds ?? DEFAULT_MAX_SOLVER_ROUNDS;
  if (!Number.isSafeInteger(maxSolverRounds) || maxSolverRounds < 1)
    throw new TypeError('maxSolverRounds must be a positive finite integer');
  let effectiveMaxSolverRounds = maxSolverRounds;
  const maxConsecutiveNoProgressRounds =
    options.maxConsecutiveNoProgressRounds ?? DEFAULT_MAX_CONSECUTIVE_NO_PROGRESS_ROUNDS;
  if (!Number.isSafeInteger(maxConsecutiveNoProgressRounds) || maxConsecutiveNoProgressRounds < 1)
    throw new TypeError('maxConsecutiveNoProgressRounds must be a positive finite integer');
  const restored =
    options.restore === undefined
      ? undefined
      : readEnhancedEngineCheckpoint(options.restore, scope, validator.binding, taggedRetries);
  const workspace = createEnhancedSolverWorkspace({
    scope,
    validator,
    gate: host.gate,
    readMaterial: host.readMaterial,
    ...(restored?.workspace ? { restore: restored.workspace.candidate } : {}),
  });
  let phase: EnhancedEnginePhase = restored?.phase ?? 'normal';
  let strategy: 'normal' | 'tagged' | 'tvd' = restored?.strategy ?? 'normal';
  let tagIndex = restored?.tagIndex ?? -1;
  let candidate: EnhancedCandidate | undefined = restored?.candidate;
  let validation: EnhancedValidation | undefined = restored?.validation as
    | EnhancedValidation
    | undefined;
  let reason: EnhancedStopReason | undefined = restored?.reason;
  let receipt: Receipt | undefined = restored?.receipt as Receipt | undefined;
  let hasReceipt = restored !== undefined && Object.hasOwn(restored, 'receipt');
  const rejectedHashes = new Set<string>(restored?.rejectedHash ? [restored.rejectedHash] : []);
  let lastRejectedHash: string | undefined = restored?.rejectedHash;
  let rejectedValidatorHash: string | undefined = restored?.rejectedValidatorHash;
  let totalSolverRounds = restored?.totalSolverRounds ?? 0;
  let consecutiveNoProgressRounds = 0;
  let resumePhase: EnhancedEnginePhase = restored?.resumePhase ?? 'normal';
  let writer = false;
  let publishInvoked = restored?.publishInvoked ?? false;
  if (publishInvoked && phase !== 'completed' && phase !== 'cancelled') {
    phase = 'blocked';
    reason = { kind: 'publication-uncertain' };
  } else if (phase === 'publish') phase = 'validate';
  const terminal = () => ['paused', 'blocked', 'cancelled', 'completed'].includes(phase);
  const snapshot = (): EnhancedEngineSnapshot<Receipt> =>
    Object.freeze({
      completed: phase === 'completed',
      phase,
      strategy,
      ...(candidate ? { candidate } : {}),
      ...(validation ? { validation } : {}),
      ...(reason ? { reason } : {}),
      ...(hasReceipt ? { receipt } : {}),
    });
  const checkpoint = (): EnhancedEngineCheckpoint => {
    // The publish callback must durably save publishInvoked before effects. Other active
    // steps may still be editing a workspace; expose only completed step boundaries there.
    if (writer && !(phase === 'publish' && publishInvoked)) throw new EnhancedWriterBusyError();
    const tvd = workspace.candidate();
    return enhancedCopy({
      version: 'closure-enhanced-engine/1' as const,
      binding: {
        ...validator.binding,
        operationId: scope.operationId,
        requestId: scope.requestId,
        taggedRetries,
      },
      phase,
      strategy,
      tagIndex,
      resumePhase,
      publishInvoked,
      ...(totalSolverRounds > 0 ? { totalSolverRounds } : {}),
      ...(candidate ? { candidate } : {}),
      ...(validation ? { validation: checkpointValidation(validation) } : {}),
      ...(lastRejectedHash ? { rejectedHash: lastRejectedHash, rejectedValidatorHash } : {}),
      ...(tvd.revision > 0 ? { workspace: { kind: 'tvd-data' as const, candidate: tvd } } : {}),
      ...(reason
        ? {
            reason:
              reason.kind === 'no-progress'
                ? { kind: 'no-progress' as const }
                : checkpointReason(reason),
          }
        : {}),
      ...(hasReceipt ? { receipt: enhancedCopy(receipt) as import('./types').EnhancedJson } : {}),
    });
  };
  function stop(why: EnhancedStopReason, recoverAt: EnhancedEnginePhase = phase): void {
    reason = why;
    resumePhase = recoverAt;
    phase =
      why.kind === 'cancelled' ? 'cancelled' : why.kind === 'budget-paused' ? 'paused' : 'blocked';
  }
  function isKnownRejected(hash: string): boolean {
    return rejectedValidatorHash === validator.hash && rejectedHashes.has(hash);
  }
  function recordRejected(hash: string, validatorHash: string): void {
    if (rejectedValidatorHash !== validatorHash) {
      rejectedHashes.clear();
      rejectedValidatorHash = validatorHash;
    }
    rejectedHashes.add(hash);
    lastRejectedHash = hash;
  }
  function nextStrategy(): void {
    if (strategy !== 'tvd' && tagIndex + 1 < taggedRetries) {
      tagIndex += 1;
      strategy = 'tagged';
      phase = 'normal';
    } else {
      strategy = 'tvd';
      phase =
        strategy === 'tvd' && workspace.candidate().revision > 0 ? 'solver' : 'initialize-tvd';
    }
  }
  async function step(): Promise<void> {
    if (scope.signal.aborted && phase !== 'completed') {
      stop({ kind: 'cancelled' });
      return;
    }
    if (terminal()) return;
    const stepName = phase;
    const gate = await host.gate({ scope, step: stepName });
    if (scope.signal.aborted) {
      stop({ kind: 'cancelled' });
      return;
    }
    if (!gate.allowed) {
      stop(gate.reason);
      return;
    }
    switch (phase) {
      case 'normal': {
        const outcome = await host.normal({
          scope,
          strategy: strategy === 'normal' ? 'normal' : 'tagged',
          ...(strategy === 'tagged' ? { tagIndex } : {}),
        });
        if (scope.signal.aborted) {
          stop({ kind: 'cancelled' });
          return;
        }
        if (outcome.kind === 'failed') {
          nextStrategy();
          return;
        }
        candidate = createEnhancedCandidate(outcome.data);
        validation = undefined;
        // Reuse only a rejection under this exact frozen validator/qualification. It is not
        // a passing verdict for this new attempt, and cannot stop the remaining route queue.
        if (isKnownRejected(candidate.hash)) {
          nextStrategy();
          return;
        }
        phase = 'validate';
        return;
      }
      case 'validate': {
        validation = await validator.validate(scope, candidate!, true);
        if (validation.fault) {
          stop(validation.fault);
          return;
        }
        if (validation.completed) {
          phase = 'publish';
          return;
        }
        recordRejected(candidate!.hash, validation.binding.validatorHash);
        if (strategy === 'tvd' && totalSolverRounds >= effectiveMaxSolverRounds) {
          stop(
            { kind: 'no-progress', reason: `max-solver-rounds-exceeded:${totalSolverRounds}` },
            'solver',
          );
          return;
        }
        nextStrategy();
        return;
      }
      case 'initialize-tvd': {
        const red = await validator.validate(scope, workspace.candidate());
        if (red.fault) {
          stop(red.fault);
          return;
        }
        if (red.completed || !red.failures.length) {
          stop({ kind: 'host-fault', step: 'initial-data-not-red' });
          return;
        }
        phase = 'solver';
        return;
      }
      case 'solver': {
        if (totalSolverRounds >= effectiveMaxSolverRounds) {
          stop(
            { kind: 'no-progress', reason: `max-solver-rounds-exceeded:${totalSolverRounds}` },
            'solver',
          );
          return;
        }
        workspace.clearFault();
        const prevRevision = workspace.candidate().revision;
        totalSolverRounds += 1;
        const session = workspace.openSolver();
        try {
          await host.solve(session.adapter, scope);
        } finally {
          await session.close();
        }
        const next = workspace.candidate();
        if (next.revision > 0) {
          candidate = next;
          validation = undefined;
        }
        if (scope.signal.aborted) {
          stop({ kind: 'cancelled' });
          return;
        }
        const workspaceFault = workspace.fault();
        if (workspaceFault) {
          stop(workspaceFault, next.revision > 0 ? 'validate' : 'solver');
          return;
        }
        const madeNoEdit = next.revision === 0 || next.revision === prevRevision;
        const repeatedRejected = next.revision > 0 && isKnownRejected(next.hash);
        if (madeNoEdit || repeatedRejected) {
          consecutiveNoProgressRounds += 1;
          if (consecutiveNoProgressRounds >= maxConsecutiveNoProgressRounds) {
            const detail =
              next.revision === 0
                ? `solver-no-edits:${consecutiveNoProgressRounds}`
                : repeatedRejected
                  ? `solver-repeated-rejected-candidate:${consecutiveNoProgressRounds}`
                  : `solver-unchanged-revision:${consecutiveNoProgressRounds}`;
            stop({ kind: 'no-progress', reason: detail }, 'solver');
            return;
          }
          if (totalSolverRounds >= effectiveMaxSolverRounds) {
            stop(
              { kind: 'no-progress', reason: `max-solver-rounds-exceeded:${totalSolverRounds}` },
              'solver',
            );
            return;
          }
          validation = undefined;
          phase = 'solver';
          return;
        }
        consecutiveNoProgressRounds = 0;
        candidate = next;
        validation = undefined;
        phase = 'validate';
        return;
      }
      case 'publish': {
        // All fields come from the same frozen candidate and original validator, never model text.
        if (
          publishInvoked ||
          !candidate ||
          !validation?.completed ||
          validation.binding.candidateId !== candidate.id ||
          validation.binding.candidateHash !== candidate.hash ||
          validation.binding.validatorHash !== validator.hash
        ) {
          stop({ kind: 'host-fault', step: 'publish-binding' });
          return;
        }
        publishInvoked = true;
        try {
          receipt = await host.publish({ scope, candidate, validation });
          hasReceipt = true;
        } catch (cause) {
          stop({ kind: 'publication-uncertain', cause });
          return;
        }
        if (scope.signal.aborted) {
          stop({ kind: 'cancelled' });
          return;
        }
        phase = 'completed';
        reason = undefined;
        return;
      }
    }
  }
  async function advanceOwned(): Promise<EnhancedEngineSnapshot<Receipt>> {
    try {
      await step();
    } catch (cause) {
      // A failed tool/evaluator may have occurred after a real Data edit. Keep that candidate.
      const next = workspace.candidate();
      const recovery = phase === 'solver' && next.revision > 0 ? 'validate' : phase;
      if (phase === 'solver' && next.revision > 0) {
        candidate = next;
        validation = undefined;
      }
      stop(
        scope.signal.aborted
          ? { kind: 'cancelled' }
          : cause instanceof EnhancedHostStopError
            ? cause.reason
            : { kind: 'host-fault', step: phase, cause },
        recovery,
      );
    }
    return snapshot();
  }
  async function run(maxSteps = 1): Promise<EnhancedEngineSnapshot<Receipt>> {
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
      throw new TypeError('maxSteps must be a positive finite integer');
    if (writer || requestWriters.has(writerKey)) throw new EnhancedWriterBusyError();
    writer = true;
    requestWriters.add(writerKey);
    try {
      if (reason?.kind === 'yield') reason = undefined;
      if (scope.signal.aborted && phase !== 'completed') stop({ kind: 'cancelled' });
      for (let i = 0; i < maxSteps && !terminal(); i += 1) await advanceOwned();
      if (!terminal()) reason = { kind: 'yield', code: 'step-limit' };
      return snapshot();
    } finally {
      writer = false;
      requestWriters.delete(writerKey);
    }
  }
  return Object.freeze({
    snapshot,
    checkpoint,
    advance: () => run(1),
    run,
    resume(resumeOptions?: { readonly additionalSolverRounds?: number }) {
      if (writer) throw new EnhancedWriterBusyError();
      if (
        !['paused', 'blocked'].includes(phase) ||
        reason?.kind === 'publication-uncertain' ||
        scope.signal.aborted
      )
        return false;
      if (resumeOptions?.additionalSolverRounds !== undefined) {
        if (
          !Number.isSafeInteger(resumeOptions.additionalSolverRounds) ||
          resumeOptions.additionalSolverRounds < 1
        ) {
          throw new TypeError('additionalSolverRounds must be a positive finite integer');
        }
        effectiveMaxSolverRounds += resumeOptions.additionalSolverRounds;
      }
      if (reason?.kind === 'no-progress') {
        // Cumulative totalSolverRounds NEVER resets on resume (M-P1-06).
        // Once the cumulative ceiling is reached, only an explicit additionalSolverRounds
        // grant (or higher maxSolverRounds on restore) may admit further solver rounds.
        if (totalSolverRounds >= effectiveMaxSolverRounds) return false;
        consecutiveNoProgressRounds = 0;
      }
      // A paused publication must refresh source/evaluator bindings before the effect callback.
      phase = resumePhase === 'publish' ? 'validate' : resumePhase;
      reason = undefined;
      return true;
    },
  });
}
