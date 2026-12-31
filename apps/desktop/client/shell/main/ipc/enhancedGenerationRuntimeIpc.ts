import type { IpcMainInvokeEvent } from 'electron';
import type { z } from 'zod';
import {
  enhancedRuntimeResolveInputSchema,
  enhancedRuntimeListInputSchema,
  enhancedRuntimeReadInputSchema,
  enhancedRuntimeContinueInputSchema,
  enhancedRuntimeCancelInputSchema,
  enhancedRuntimeGoalSchema,
  parseEnhancedRuntimeList,
  parseEnhancedRuntimeGoal,
  parseEnhancedRuntimeRatings,
  type NativeDialoguePorts,
  type PiNativeEnhancedGoalView,
  type PiNativeEnhancedContentRatingProjection,
  type EnhancedRuntimeReadInput,
} from '@closure/shared-contracts';
import { ENHANCED_GENERATION_RUNTIME_CHANNELS as channels } from '@closure/shared-contracts/contracts/channels';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import {
  captureAuthorizedNativeProject,
  type CapturedNativeProjectAuthorization,
} from '../core/nativeProjectAuthority';
import { getLogger } from '@closure/shell-core/logger';
import { captureNativeEnhancedAuthorAction } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAuthorAction';
import {
  sanitizeEnhancedProcessMeta,
  type NativeEnhancedGoalViewWithProcess,
  type SanitizedEnhancedProcessMeta,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';

type Ports = Pick<
  NativeDialoguePorts,
  | 'resolveNativeEnhancedGoals'
  | 'listNativeEnhancedGoals'
  | 'readNativeEnhancedGoal'
  | 'readNativeEnhancedContentRatings'
  | 'continueNativeEnhancedGoal'
  | 'cancelNativeEnhancedGoal'
>;
export interface EnhancedGenerationRuntimeIpcServices {
  captureProject(
    event: IpcMainInvokeEvent,
    projectPath: string,
  ): CapturedNativeProjectAuthorization;
  ports(): Ports | Promise<Ports>;
}
const defaults: EnhancedGenerationRuntimeIpcServices = {
  captureProject: captureAuthorizedNativeProject,
  async ports() {
    return (await import('../runtime/piDurable/dialogueHostRegistry')).nativeDialoguePorts;
  },
};
const unavailable = (
  reason: 'host-unavailable' | 'goal-unavailable' | 'projection-unavailable',
) => ({ status: 'unavailable' as const, reason });

/**
 * P0-1 Whitelisted structured error codes exposed across the IPC boundary.
 * Native provider/evaluator prose is NEVER serialized; only known host control
 * codes map to structured `enhanced-generation:<code >` tokens.
 */
const STRUCTURED_IPC_ERROR_MAP: ReadonlyArray<readonly [pattern: RegExp, code: string]> = [
  [/^native-enhanced-budget-addition-required\b/, 'enhanced-generation:budget-addition-required'],
  [/^native-enhanced-goal-control-stale\b/, 'enhanced-generation:control-stale'],
  [/^native-enhanced-goal-restorer-unavailable\b/, 'enhanced-generation:restorer-unavailable'],
  [
    /^native-enhanced-budget-explicit-multi-unit-required\b/,
    'enhanced-generation:explicit-multi-unit-required',
  ],
  [
    /^(?:enhanced-generation\/(?:decision-registration-changed|generator-registration-changed|selected-generator-registration-changed)|native-enhanced-goal-original-changed)\b/,
    'enhanced-generation:model-changed',
  ],
  [
    /^(?:native-source-update-(?:source|chapter|project|setting-source|world)-drift|native-source-update-source-qualification-changed|source-qualification-changed|(?:native-enhanced-(?:chapter-)?)?material-(?:bytes-changed|stale)|native-(?:chapter-source-(?:world|project|style|prior-chapter|prior-file-identity)|setting-source|source-project-document)-drift)\b/,
    'enhanced-generation:source-drifted',
  ],
  [/^native-enhanced-goal-writer-busy\b/, 'enhanced-generation:writer-busy'],
];

export function mapNativeEnhancedIpcErrorCode(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  for (const [pattern, code] of STRUCTURED_IPC_ERROR_MAP) {
    if (pattern.test(message)) return code;
  }
  return 'enhanced-generation:operation-failed';
}

const SAFE_DIAGNOSTIC_ERROR_TOKEN_RE = /^[a-z0-9][a-z0-9_.:/-]{1,95}$/i;

function sanitizeNativeEnhancedErrorForLog(
  cause: unknown,
  mappedCode: string,
): {
  mappedCode: string;
  errorName: string;
  causeCode?: string;
  causeToken?: string;
} {
  const errorName = cause instanceof Error ? cause.name : typeof cause;
  const rawCode =
    cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  const causeCode =
    typeof rawCode === 'string' && SAFE_DIAGNOSTIC_ERROR_TOKEN_RE.test(rawCode)
      ? rawCode
      : undefined;
  const rawMessage =
    cause instanceof Error ? cause.message.trim() : typeof cause === 'string' ? cause.trim() : '';
  const causeToken =
    rawMessage && SAFE_DIAGNOSTIC_ERROR_TOKEN_RE.test(rawMessage) ? rawMessage : undefined;
  return {
    mappedCode,
    errorName,
    ...(causeCode ? { causeCode } : {}),
    ...(causeToken ? { causeToken } : {}),
  };
}

function logSanitizedEnhancedRuntimeError(
  channel: string,
  mappedCode: string,
  cause: unknown,
): void {
  try {
    getLogger().warn(
      {
        component: 'enhanced-generation-runtime-ipc',
        channel,
        ...sanitizeNativeEnhancedErrorForLog(cause, mappedCode),
      },
      'enhanced generation runtime IPC invocation failed',
    );
  } catch {
    // Diagnostic logging must never mask or alter the IPC error contract.
  }
}

const schemaAllowsProcessFields = (() => {
  const shape = (enhancedRuntimeGoalSchema as unknown as { shape?: Record<string, unknown> }).shape;
  return Boolean(
    shape &&
      'executionMode' in shape &&
      'activeModelLabel' in shape &&
      'attemptOrdinal' in shape &&
      'triggerReason' in shape,
  );
})();

/**
 * Projects a native view together with sanitized, prose-free process metadata
 * (`executionMode`, `activeModelLabel`, `attemptOrdinal`, `triggerReason`).
 * Private candidate identifiers and raw evaluator/provider prose are stripped.
 */
export function projectEnhancedGoalWithSanitizedProcess(view: PiNativeEnhancedGoalView): {
  ref: PiNativeEnhancedGoalView['ref'];
  family: PiNativeEnhancedGoalView['family'];
  completed: boolean;
  stage: PiNativeEnhancedGoalView['stage'];
  publication: PiNativeEnhancedGoalView['publication'];
  revision: number;
  canContinue: boolean;
  running: boolean;
  originalWorkflowPending?: boolean;
  reasonCode?: PiNativeEnhancedGoalView['reasonCode'];
  budget?: PiNativeEnhancedGoalView['budget'];
} & SanitizedEnhancedProcessMeta {
  const withProcess = view as NativeEnhancedGoalViewWithProcess;
  const sanitizedProcess = sanitizeEnhancedProcessMeta({
    executionMode: withProcess.executionMode,
    activeModelLabel: withProcess.activeModelLabel,
    attemptOrdinal: withProcess.attemptOrdinal,
    triggerReason: withProcess.triggerReason,
  });
  return {
    ref: view.ref,
    family: view.family,
    completed: view.completed,
    stage: view.stage,
    publication: view.publication,
    revision: view.revision,
    canContinue: view.canContinue,
    running: view.running,
    ...(view.originalWorkflowPending === undefined
      ? {}
      : { originalWorkflowPending: view.originalWorkflowPending }),
    ...(view.reasonCode === undefined ? {} : { reasonCode: view.reasonCode }),
    ...(view.budget === undefined ? {} : { budget: view.budget }),
    ...sanitizedProcess,
  };
}

/** Deliberately do not spread native views: they also contain private candidate
 * identifiers and processing prose, neither of which is a renderer contract. */
function goal(view: PiNativeEnhancedGoalView) {
  const projected = projectEnhancedGoalWithSanitizedProcess(view);
  if (schemaAllowsProcessFields) return projected;
  const {
    executionMode: _executionMode,
    activeModelLabel: _activeModelLabel,
    attemptOrdinal: _attemptOrdinal,
    triggerReason: _triggerReason,
    ...strictGoal
  } = projected;
  return strictGoal;
}
function ratings(
  input: EnhancedRuntimeReadInput,
  rows: readonly PiNativeEnhancedContentRatingProjection[],
) {
  const sources = [],
    candidateSummaries = [];
  for (const row of rows) {
    const summary = { status: row.status, complete: row.complete, cache: row.cache };
    if (row.targetKind === 'candidate') candidateSummaries.push(summary);
    else if (row.targetKind === 'source') {
      // Old observations without a provable source/coverage are unavailable;
      // inventing a source or silently omitting the row would misrepresent it.
      if (!row.source || !row.coverage || !row.rubricVersion || !row.observedAt)
        return unavailable('projection-unavailable');
      sources.push({
        ...summary,
        observationId: row.observationId,
        targetKind: 'source' as const,
        source: row.source,
        coverage: row.coverage,
        rubricVersion: row.rubricVersion,
        observedAt: row.observedAt,
        ...(row.status === 'current' && row.levels !== undefined ? { levels: row.levels } : {}),
      });
    } else throw new Error('enhanced-generation:invalid-rating-kind');
  }
  return parseEnhancedRuntimeRatings(input, {
    status: 'available',
    ref: input.ref,
    sources,
    candidateSummaries,
  });
}

/** Inert registration; host creation, reads and author grants occur only after
 * capturing a genuine current main-frame watched-project association. */
export function registerEnhancedGenerationRuntimeIpc(
  services: EnhancedGenerationRuntimeIpcServices = defaults,
): void {
  const domain = defineGuardedIpcDomain({ domain: 'chapter-chain', idempotent: false });
  function register<S extends z.ZodType>(
    channel: string,
    schema: S,
    path: (input: z.output<S>) => string,
    invoke: (ports: Ports, input: z.output<S>) => Promise<unknown>,
  ) {
    domain.handle<[unknown]>(channel, {
      extractSandboxTarget(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const rec = raw as Record<string, unknown>;
        const op =
          rec.operation && typeof rec.operation === 'object'
            ? (rec.operation as Record<string, unknown>)
            : undefined;
        const ref =
          rec.ref && typeof rec.ref === 'object' ? (rec.ref as Record<string, unknown>) : undefined;
        const refOp =
          ref?.operation && typeof ref.operation === 'object'
            ? (ref.operation as Record<string, unknown>)
            : undefined;
        const projectPath = rec.projectPath ?? op?.projectPath ?? refOp?.projectPath;
        return typeof projectPath === 'string' ? { projectPath } : undefined;
      },
      handler: async (event: IpcMainInvokeEvent, raw: unknown) => {
        const input = schema.parse(raw);
        const scope = services.captureProject(event, path(input));
        scope.assertCurrent();
        let ports: Ports;
        try {
          ports = await services.ports();
        } catch (cause) {
          scope.assertCurrent();
          logSanitizedEnhancedRuntimeError(channel, 'enhanced-generation:host-failed', cause);
          throw new Error('enhanced-generation:host-failed');
        }
        scope.assertCurrent();
        let value: unknown;
        try {
          value = await invoke(ports, input);
        } catch (cause) {
          scope.assertCurrent();
          // Native errors may include evaluator/provider input. Only whitelisted
          // structured control error codes cross this boundary; everything else
          // collapses to enhanced-generation:operation-failed with zero prose.
          const mappedCode = mapNativeEnhancedIpcErrorCode(cause);
          logSanitizedEnhancedRuntimeError(channel, mappedCode, cause);
          throw new Error(mappedCode);
        }
        scope.assertCurrent();
        return value;
      },
    });
  }
  register(
    channels.resolveGoals,
    enhancedRuntimeResolveInputSchema,
    (input) => input.projectPath,
    async (ports, input) => {
      if (!ports.resolveNativeEnhancedGoals) return unavailable('host-unavailable');
      const value = await ports.resolveNativeEnhancedGoals(input);
      return parseEnhancedRuntimeList(
        input,
        value.status === 'available'
          ? { status: 'available', goals: value.goals.map(goal) }
          : value,
      );
    },
  );
  register(
    channels.listGoals,
    enhancedRuntimeListInputSchema,
    (input) => input.operation.projectPath,
    async (ports, input) => {
      if (!ports.listNativeEnhancedGoals) return unavailable('host-unavailable');
      return parseEnhancedRuntimeList(input, {
        status: 'available',
        goals: (await ports.listNativeEnhancedGoals(input)).map(goal),
      });
    },
  );
  register(
    channels.readGoal,
    enhancedRuntimeReadInputSchema,
    (input) => input.ref.operation.projectPath,
    async (ports, input) => {
      if (!ports.readNativeEnhancedGoal) return unavailable('host-unavailable');
      const value = await ports.readNativeEnhancedGoal(input);
      return value
        ? parseEnhancedRuntimeGoal(input, { status: 'available', goal: goal(value) })
        : unavailable('goal-unavailable');
    },
  );
  register(
    channels.readContentRatings,
    enhancedRuntimeReadInputSchema,
    (input) => input.ref.operation.projectPath,
    async (ports, input) => {
      if (!ports.readNativeEnhancedContentRatings) return unavailable('host-unavailable');
      return ratings(input, await ports.readNativeEnhancedContentRatings(input));
    },
  );
  register(
    channels.continueGoal,
    enhancedRuntimeContinueInputSchema,
    (input) => input.ref.operation.projectPath,
    async (ports, input) => {
      if (!ports.continueNativeEnhancedGoal) return unavailable('host-unavailable');
      const authorAction = captureNativeEnhancedAuthorAction('continue', input);
      const value = await ports.continueNativeEnhancedGoal({ ...input, authorAction });
      return parseEnhancedRuntimeGoal(input, { status: 'available', goal: goal(value) });
    },
  );
  register(
    channels.cancelGoal,
    enhancedRuntimeCancelInputSchema,
    (input) => input.ref.operation.projectPath,
    async (ports, input) => {
      if (!ports.cancelNativeEnhancedGoal) return unavailable('host-unavailable');
      const authorAction = captureNativeEnhancedAuthorAction('cancel', input);
      const value = await ports.cancelNativeEnhancedGoal({ ...input, authorAction });
      return parseEnhancedRuntimeGoal(input, { status: 'available', goal: goal(value) });
    },
  );
}
