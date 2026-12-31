import {
  chapterReadEligibility,
  doesEffectiveRatingTrackAllowAdult,
  narrowReadContext,
  nativeReadContextSchema,
  shouldExcludeChapterFromTrack,
  type ChapterReadEligibility,
  type ChapterTrackMetadata,
  type EffectiveRatingTrackDecision,
  type NativeReadContext,
  type NativeReadContextResolution,
} from '@closure/shared-contracts';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
  type ExecutionPolicy,
  type ResolveMainProjectRatingTrackOptions,
  type ShowcaseTargetInput,
} from '../core/showcaseExecutionPolicy';

/**
 * Fixed immutable execution order of the Closure 0.5.0 security & scope onion pipeline:
 *   1. `sandbox`     — `00000` Showcase Sandbox readonly / zero-billing master gate
 *   2. `permission`  — 5-state `SessionPermissionMode` (`execution` === `auto` for writes)
 *   3. `readContext` — `NativeReadContext` spoiler-horizon & narrowing gate
 *   4. `ratingTrack` — `EffectiveRatingTrack` All-Ages / R18 main-process Fail-Closed gate
 *   5. `handler`     — Business handler execution
 */
export const SECURITY_MIDDLEWARE_STAGE_ORDER = Object.freeze([
  'sandbox',
  'permission',
  'readContext',
  'ratingTrack',
  'handler',
] as const);

export type SecurityMiddlewareStage = (typeof SECURITY_MIDDLEWARE_STAGE_ORDER)[number];

export type SessionPermissionMode = 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';

export type SecurityOperationKind = 'read' | 'diff' | 'write' | 'billing' | 'dangerous';

export type SecurityMiddlewareErrorCode =
  | 'permission-denied'
  | 'read-context-unavailable'
  | 'read-context-invalid'
  | 'spoiler-horizon-blocked'
  | 'read-context-widened'
  | 'rating-track-blocked';

export class SecurityMiddlewareError extends Error {
  readonly code: SecurityMiddlewareErrorCode;
  readonly stage: Exclude<SecurityMiddlewareStage, 'handler'>;
  readonly reason?: string;

  constructor(
    code: SecurityMiddlewareErrorCode,
    stage: Exclude<SecurityMiddlewareStage, 'handler'>,
    message: string,
    reason?: string,
  ) {
    super(message);
    this.name = 'SecurityMiddlewareError';
    this.code = code;
    this.stage = stage;
    if (reason !== undefined) this.reason = reason;
  }
}

const PERMISSION_MODE_RANK: Readonly<Record<SessionPermissionMode, number>> = Object.freeze({
  readonly: 0,
  discussion: 0,
  suggest: 1,
  execution: 2,
  auto: 2,
});

/**
 * Single-source parity invariant (creation-loop-and-tools-contract §2.2):
 * `execution` and `auto` carry identical authorized direct-write permission semantics.
 */
export function isAuthorizedDirectWriteMode(mode: SessionPermissionMode | undefined): boolean {
  return mode === 'execution' || mode === 'auto';
}

/** Monotonic non-escalating permission intersection (child/skill can only tighten, never widen). */
export function stricterPermissionMode(
  sessionMode: SessionPermissionMode | undefined,
  skillOrParentMode?: SessionPermissionMode,
): SessionPermissionMode {
  const base: SessionPermissionMode = sessionMode ?? 'discussion';
  if (!skillOrParentMode) return base;
  return PERMISSION_MODE_RANK[skillOrParentMode] < PERMISSION_MODE_RANK[base]
    ? skillOrParentMode
    : base;
}

export interface SecurityMiddlewareTraceEvent {
  readonly stage: SecurityMiddlewareStage;
  readonly outcome: 'pass' | 'deny';
  readonly detail?: string;
}

export interface SecurityAndScopeRequest<TInput = unknown> {
  readonly input: TInput;
  readonly operationName: string;
  readonly operationKind: SecurityOperationKind;
  /** Target project/path/sender for `00000` sandbox gate and rating-track resolution. */
  readonly sandboxTarget?: ShowcaseTargetInput;
  /** Resolved project directory on disk (used by main-process rating track resolver). */
  readonly projectDir?: string | null;
  /** Current session permission mode (defaults fail-closed to `'discussion'` for non-read ops). */
  readonly sessionMode?: SessionPermissionMode;
  /** Optional tightening permission mode from active skill or ancestor scope. */
  readonly activeSkillPermission?: SessionPermissionMode;
  /** For `'diff'` operations: whether `'suggest'` mode may produce PatchReview diffs (default: true). */
  readonly allowSuggestDiff?: boolean;
  /** When true, a valid qualified `NativeReadContext` is strictly required (Fail-Closed). */
  readonly requireReadContext?: boolean;
  /** Qualified or unavailable `NativeReadContext` resolution. */
  readonly readContextResolution?: NativeReadContextResolution | null;
  /** Optional parent `NativeReadContext` to enforce monotonic narrowing (no widening). */
  readonly parentReadContext?: NativeReadContext | null;
  /** Optional candidate episode ordinal to check against `readContext.h` spoiler horizon. */
  readonly candidateOrdinal?: number;
  /** Optional target chapter/episode IDs for main-process `EffectiveRatingTrack` resolution. */
  readonly targetChapterId?: string | null;
  readonly targetEpisodeId?: string | null;
  /** Optional candidate chapter metadata to enforce dual-track exclusion on non-adult tracks. */
  readonly candidateChapterTrack?: ChapterTrackMetadata | null;
  /** When true, operation strictly requires an adult-permitted effective track (Fail-Closed). */
  readonly requireAdultTrack?: boolean;
  /** Global explicit adult browse flag (ONLY honored outside project context; ignored inside projects). */
  readonly globalExplicitAllowAdult?: boolean;
  /** Optional trace observer for verifying gate order and auditing denials. */
  readonly onStageEvent?: (event: SecurityMiddlewareTraceEvent) => void;
}

export interface ResolvedSecurityScope {
  readonly operationName: string;
  readonly operationKind: SecurityOperationKind;
  readonly executionPolicy: ExecutionPolicy;
  readonly effectivePermissionMode: SessionPermissionMode;
  readonly directWriteAuthorized: boolean;
  readonly readContext?: NativeReadContext;
  readonly readEligibility?: ChapterReadEligibility;
  readonly ratingTrack: EffectiveRatingTrackDecision;
}

export type MainRatingTrackResolver = (
  projectDir?: string | null,
  options?: ResolveMainProjectRatingTrackOptions,
) => EffectiveRatingTrackDecision;

export interface SecurityMiddlewarePipelineOptions {
  /** Injectable rating-track resolver for offline unit tests (defaults to main-process single source). */
  readonly resolveRatingTrack?: MainRatingTrackResolver;
}

export type ScopedHandler<TInput, TOutput> = (
  input: TInput,
  scope: ResolvedSecurityScope,
) => Promise<TOutput> | TOutput;

function resolveProjectDirFromSandboxTarget(
  projectDir: string | null | undefined,
  sandboxTarget: ShowcaseTargetInput | undefined,
): string | null | undefined {
  if (typeof projectDir === 'string' && projectDir.trim().length > 0) {
    return projectDir;
  }
  if (sandboxTarget && typeof sandboxTarget === 'object') {
    for (const candidate of [
      sandboxTarget.projectDir,
      sandboxTarget.projectPath,
      sandboxTarget.dir,
    ]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate;
      }
    }
  }
  return projectDir;
}

function enforceSandboxGate(req: SecurityAndScopeRequest<unknown>): ExecutionPolicy {
  const target: ShowcaseTargetInput =
    req.sandboxTarget ?? (req.projectDir ? { projectDir: req.projectDir } : undefined);
  const policy = resolveExecutionPolicy(target);

  if (req.operationKind === 'billing') {
    assertNotShowcaseSandboxBilling(target);
  } else if (
    req.operationKind === 'write' ||
    req.operationKind === 'diff' ||
    req.operationKind === 'dangerous'
  ) {
    assertNotShowcaseSandboxWrite(target);
  }

  return policy;
}

function enforcePermissionGate(req: SecurityAndScopeRequest<unknown>): {
  readonly effectivePermissionMode: SessionPermissionMode;
  readonly directWriteAuthorized: boolean;
} {
  const effectivePermissionMode = stricterPermissionMode(
    req.sessionMode,
    req.activeSkillPermission,
  );
  const directWriteAuthorized = isAuthorizedDirectWriteMode(effectivePermissionMode);

  if (req.operationKind === 'read') {
    return { effectivePermissionMode, directWriteAuthorized };
  }

  if (req.operationKind === 'diff') {
    if (directWriteAuthorized) {
      return { effectivePermissionMode, directWriteAuthorized: true };
    }
    if (effectivePermissionMode === 'suggest' && req.allowSuggestDiff !== false) {
      return { effectivePermissionMode, directWriteAuthorized: false };
    }
    throw new SecurityMiddlewareError(
      'permission-denied',
      'permission',
      `Operation "${req.operationName}" (diff) denied in permission mode "${effectivePermissionMode}"`,
      `mode:${effectivePermissionMode}`,
    );
  }

  // `write`, `billing`, `dangerous` all strictly require execution/auto parity authorization.
  if (!directWriteAuthorized) {
    throw new SecurityMiddlewareError(
      'permission-denied',
      'permission',
      `Operation "${req.operationName}" (${req.operationKind}) requires authorized execution/auto permission mode (got "${effectivePermissionMode}")`,
      `mode:${effectivePermissionMode}`,
    );
  }

  return { effectivePermissionMode, directWriteAuthorized: true };
}

function enforceReadContextGate(req: SecurityAndScopeRequest<unknown>): {
  readonly readContext?: NativeReadContext;
  readonly readEligibility?: ChapterReadEligibility;
} {
  const needsContext =
    req.requireReadContext === true ||
    req.candidateOrdinal !== undefined ||
    req.parentReadContext != null;
  const resolution = req.readContextResolution;

  if (!resolution) {
    if (!needsContext) return {};
    throw new SecurityMiddlewareError(
      'read-context-unavailable',
      'readContext',
      `Operation "${req.operationName}" requires a qualified NativeReadContext`,
      'missing-read-context',
    );
  }

  if (resolution.status === 'unavailable') {
    if (!needsContext) return {};
    throw new SecurityMiddlewareError(
      'read-context-unavailable',
      'readContext',
      `Operation "${req.operationName}" blocked: read context unavailable (${resolution.reason})`,
      resolution.reason,
    );
  }

  const parsed = nativeReadContextSchema.safeParse(resolution.context);
  if (!parsed.success) {
    throw new SecurityMiddlewareError(
      'read-context-invalid',
      'readContext',
      `Operation "${req.operationName}" rejected malformed NativeReadContext`,
      'schema-invalid',
    );
  }
  const readContext = parsed.data;

  if (req.parentReadContext) {
    const narrowed = narrowReadContext(req.parentReadContext, readContext);
    if (!narrowed.ok) {
      throw new SecurityMiddlewareError(
        'read-context-widened',
        'readContext',
        `Operation "${req.operationName}" attempted to widen parent NativeReadContext (${narrowed.reason})`,
        narrowed.reason,
      );
    }
  }

  let readEligibility: ChapterReadEligibility | undefined;
  if (req.candidateOrdinal !== undefined) {
    readEligibility = chapterReadEligibility(readContext.h, req.candidateOrdinal);
    if (!readEligibility.eligible) {
      throw new SecurityMiddlewareError(
        'spoiler-horizon-blocked',
        'readContext',
        `Operation "${req.operationName}" blocked by spoiler horizon at ordinal ${req.candidateOrdinal} (${readEligibility.reason ?? 'ineligible'})`,
        readEligibility.reason ?? 'ineligible',
      );
    }
  }

  return { readContext, readEligibility };
}

function enforceRatingTrackGate(
  req: SecurityAndScopeRequest<unknown>,
  readContext: NativeReadContext | undefined,
  resolveTrack: MainRatingTrackResolver,
): EffectiveRatingTrackDecision {
  const effectiveProjectDir = resolveProjectDirFromSandboxTarget(req.projectDir, req.sandboxTarget);
  const decision = resolveTrack(effectiveProjectDir, {
    targetChapterId: req.targetChapterId,
    targetEpisodeId: req.targetEpisodeId,
    readContext,
    globalExplicitAllowAdult: req.globalExplicitAllowAdult === true,
  });

  if (req.requireAdultTrack === true && !doesEffectiveRatingTrackAllowAdult(decision.track)) {
    throw new SecurityMiddlewareError(
      'rating-track-blocked',
      'ratingTrack',
      `Operation "${req.operationName}" requires adult rating track, but effective track is "${decision.track}" (${decision.reason ?? 'fail-closed'})`,
      decision.reason ?? decision.track,
    );
  }

  if (
    req.candidateChapterTrack &&
    shouldExcludeChapterFromTrack(req.candidateChapterTrack, decision.track)
  ) {
    throw new SecurityMiddlewareError(
      'rating-track-blocked',
      'ratingTrack',
      `Operation "${req.operationName}" excluded adult/isolated chapter content under effective track "${decision.track}"`,
      `excluded-under-${decision.track}`,
    );
  }

  return decision;
}

/**
 * Executes a handler wrapped inside the fixed 4-gate declarative onion middleware:
 * `00000 Sandbox Gate -> SessionPermissionMode -> NativeReadContext Horizon -> EffectiveRatingTrack -> Handler`.
 */
export async function runWithSecurityAndScopeMiddleware<TInput, TOutput>(
  req: SecurityAndScopeRequest<TInput>,
  handler: ScopedHandler<TInput, TOutput>,
  options: SecurityMiddlewarePipelineOptions = {},
): Promise<TOutput> {
  const resolveTrack = options.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack;
  const emit = (stage: SecurityMiddlewareStage, outcome: 'pass' | 'deny', detail?: string) => {
    req.onStageEvent?.({ stage, outcome, ...(detail !== undefined ? { detail } : {}) });
  };

  // Gate 1: 00000 Showcase Sandbox master gate
  let executionPolicy: ExecutionPolicy;
  try {
    executionPolicy = enforceSandboxGate(req);
    emit('sandbox', 'pass', executionPolicy.mode);
  } catch (err) {
    emit('sandbox', 'deny', err instanceof Error ? err.message : String(err));
    throw err;
  }

  // Gate 2: 5-state SessionPermissionMode (execution === auto parity)
  let permission: {
    readonly effectivePermissionMode: SessionPermissionMode;
    readonly directWriteAuthorized: boolean;
  };
  try {
    permission = enforcePermissionGate(req);
    emit('permission', 'pass', permission.effectivePermissionMode);
  } catch (err) {
    emit('permission', 'deny', err instanceof Error ? err.message : String(err));
    throw err;
  }

  // Gate 3: NativeReadContext spoiler horizon & narrowing gate
  let readGate: {
    readonly readContext?: NativeReadContext;
    readonly readEligibility?: ChapterReadEligibility;
  };
  try {
    readGate = enforceReadContextGate(req);
    emit(
      'readContext',
      'pass',
      readGate.readContext ? readGate.readContext.h.kind : 'not-required',
    );
  } catch (err) {
    emit('readContext', 'deny', err instanceof Error ? err.message : String(err));
    throw err;
  }

  // Gate 4: Main-process single-source EffectiveRatingTrack Fail-Closed gate
  let ratingTrack: EffectiveRatingTrackDecision;
  try {
    ratingTrack = enforceRatingTrackGate(req, readGate.readContext, resolveTrack);
    emit('ratingTrack', 'pass', ratingTrack.track);
  } catch (err) {
    emit('ratingTrack', 'deny', err instanceof Error ? err.message : String(err));
    throw err;
  }

  // Gate 5: Business handler
  const scope: ResolvedSecurityScope = Object.freeze({
    operationName: req.operationName,
    operationKind: req.operationKind,
    executionPolicy,
    effectivePermissionMode: permission.effectivePermissionMode,
    directWriteAuthorized: permission.directWriteAuthorized,
    ...(readGate.readContext ? { readContext: readGate.readContext } : {}),
    ...(readGate.readEligibility ? { readEligibility: readGate.readEligibility } : {}),
    ratingTrack,
  });

  emit('handler', 'pass', req.operationName);
  return await handler(req.input, scope);
}

/**
 * Declarative factory for W2B/W3 IPC and tool handlers to wrap once at registration time
 * without duplicating hand-written sandbox/permission/horizon/rating checks.
 */
export function createSecurityAndScopeMiddleware(
  pipelineOptions: SecurityMiddlewarePipelineOptions = {},
) {
  return {
    stageOrder: SECURITY_MIDDLEWARE_STAGE_ORDER,
    execute<TInput, TOutput>(
      req: SecurityAndScopeRequest<TInput>,
      handler: ScopedHandler<TInput, TOutput>,
    ): Promise<TOutput> {
      return runWithSecurityAndScopeMiddleware(req, handler, pipelineOptions);
    },
    wrap<TInput, TOutput>(
      buildRequest: (input: TInput) => Omit<SecurityAndScopeRequest<TInput>, 'input'>,
      handler: ScopedHandler<TInput, TOutput>,
    ): (input: TInput) => Promise<TOutput> {
      return (input: TInput) =>
        runWithSecurityAndScopeMiddleware(
          { ...buildRequest(input), input },
          handler,
          pipelineOptions,
        );
    },
  };
}
