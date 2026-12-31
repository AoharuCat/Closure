import { resolve } from 'node:path';
import type { SessionPermissionMode } from '@closure/desktop-agent';
import type {
  GenerateFallbackEntry,
  ModelRef,
  NativeAuthorToolSourceRef,
  PiNativeGenerationControls,
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
  PiNativePreparationWitness,
  PiNativeThinkingLevel,
  PiNativeToolSpec,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { NativeExternalTurn } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import {
  type ClosurePiAuthority,
  PiAdmissionAuthorityError,
} from '@closure/pi-runtime-host/runtime/piDurable/authority';
import type { captureNativeChapterContinuationWitness } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterAuthorContinuation';
import type { NativeEnhancedAttemptBinding } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import type { NativeConfiguredRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeToolManifest as captureToolManifest } from '../../nativeOperationTool';
import type { NativeOperationAttemptRow } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperationUsage';
import type { qualifyReadonlyWriterFailure } from '@closure/pi-runtime-host/runtime/piDurable/nativeWriterReadonlyFallback';
import { resolveTurnControlsToolManifest } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type {
  createWorkbenchDiscussionReadSelectors,
  DiscussionClaimOrigin,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import type { NativeTurnControls } from './internalHostState';

export function exactToolSubset(
  candidates: readonly PiNativeToolSpec[],
  selection: readonly PiNativeToolSpec[],
): readonly PiNativeToolSpec[] {
  if (!Array.isArray(selection)) throw new Error('tool-refresh-selection-invalid');
  const seen = new Set<string>();
  let previous = -1;
  return selection.map((spec) => {
    if (spec === null || typeof spec !== 'object' || typeof spec.id !== 'string')
      throw new Error('tool-refresh-selection-invalid');
    if (seen.has(spec.id)) throw new Error(`tool-refresh-duplicate: ${spec.id}`);
    seen.add(spec.id);
    const index = candidates.findIndex((candidate) => candidate.id === spec.id);
    if (index < 0) throw new Error(`tool-refresh-unknown: ${spec.id}`);
    if (JSON.stringify(spec) !== JSON.stringify(candidates[index]))
      throw new Error(`tool-refresh-definition: ${spec.id}`);
    if (index <= previous) throw new Error(`tool-refresh-order: ${spec.id}`);
    previous = index;
    return candidates[index];
  });
}

export function canonicalizeToolSubset(
  candidates: readonly PiNativeToolSpec[],
  selection: readonly PiNativeToolSpec[],
): readonly PiNativeToolSpec[] {
  if (!Array.isArray(selection)) throw new Error('tool-refresh-selection-invalid');
  const seen = new Set<string>();
  const matched: { index: number; spec: PiNativeToolSpec }[] = [];
  for (const spec of selection) {
    if (spec === null || typeof spec !== 'object' || typeof spec.id !== 'string')
      throw new Error('tool-refresh-selection-invalid');
    if (seen.has(spec.id)) throw new Error(`tool-refresh-duplicate: ${spec.id}`);
    seen.add(spec.id);
    const index = candidates.findIndex((candidate) => candidate.id === spec.id);
    if (index < 0) throw new Error(`tool-refresh-unknown: ${spec.id}`);
    if (JSON.stringify(spec) !== JSON.stringify(candidates[index]))
      throw new Error(`tool-refresh-definition: ${spec.id}`);
    matched.push({ index, spec: candidates[index] });
  }
  matched.sort((a, b) => a.index - b.index);
  return matched.map((item) => item.spec);
}

/** Stable owner identity for normal project admission and native recovery. */
export function closureDialogueOwnerId(projectPath: string): string {
  return `desktop-main:${projectPath}`;
}

export const liveNativeChapterChainChecks = new Map<
  string,
  Set<(parentSessionId: string) => boolean>
>();

export const liveNativeChapterClaimChecks = new Map<string, Set<(claimId: string) => boolean>>();

export function isNativeChapterChainLiveInProcess(
  projectPath: string,
  parentSessionId: string,
): boolean {
  if (!projectPath || !parentSessionId) return false;
  const normalized = normalizeProjectKey(resolve(projectPath));
  for (const [key, checks] of liveNativeChapterChainChecks) {
    if (key !== normalized) continue;
    for (const check of checks) {
      if (check(parentSessionId)) return true;
    }
  }
  return false;
}

export function hasLiveNativeChapterClaimInProcess(projectPath: string, claimId: string): boolean {
  if (!projectPath || !claimId) return false;
  const normalized = normalizeProjectKey(resolve(projectPath));
  for (const [key, checks] of liveNativeChapterClaimChecks) {
    if (key !== normalized) continue;
    for (const check of checks) {
      if (check(claimId)) return true;
    }
  }
  return false;
}

export const sessionRefusal = (detail: string): never => {
  throw new PiAdmissionAuthorityError('policy-denied', detail);
};

export const isNativePermissionMode = (value: string): value is SessionPermissionMode =>
  value === 'discussion' ||
  value === 'execution' ||
  value === 'readonly' ||
  value === 'suggest' ||
  value === 'auto';

export const permitsNativeMode = (permissions: readonly string[], requested: string): boolean =>
  isNativePermissionMode(requested) &&
  (permissions.includes('*') ||
    permissions.some(
      (permission) =>
        isNativePermissionMode(permission) &&
        (requested !== 'execution' || permission === 'execution'),
    ));

export const nativeId = (value: string): number => {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    return sessionRefusal('native-session-invalid-native-id');
  }
  return Number(value);
};

export type ConfiguredOrigin =
  | DiscussionClaimOrigin
  | {
      kind: 'operation';
      operation: PiNativeOperationRef;
      role: string;
      enhanced?: NativeEnhancedAttemptBinding;
      toolOccurrence?: PiNativeLiveToolOccurrence;
      readonlyFallback?: {
        version: 1;
        failed: PiNativeOperationRef;
        target: PiNativeOperationRef;
        facts: ReturnType<typeof qualifyReadonlyWriterFailure>;
      };
    }
  | { kind: 'preparation'; witness: PiNativePreparationWitness; role: 'vision' }
  | {
      kind: 'vision';
      sessionId: string;
      originalRequestId: string;
      toolOccurrence?: PiNativeLiveToolOccurrence;
      role: 'vision';
    };

export const assertConfiguredRoleControls = (
  selection: NativeConfiguredRole,
  controls: NativeTurnControls,
): void => {
  const sameJson = (left: unknown, right: unknown) =>
    canonicalJsonHash(JSON.parse(JSON.stringify(left ?? null))) ===
    canonicalJsonHash(JSON.parse(JSON.stringify(right ?? null)));
  if (
    !sameJson(controls.modelRef, selection.modelRef) ||
    !sameJson(controls.fallbacks, selection.fallbacks) ||
    controls.thinkingLevel !== selection.thinkingLevel ||
    !sameJson(controls.generation, selection.generation) ||
    (selection.maxOutputTokens !== undefined &&
      (controls.outputCapTokens === undefined ||
        controls.outputCapTokens > selection.maxOutputTokens))
  )
    return sessionRefusal('native-operation-assignment-mismatch');
  if (
    selection.permissionMode !== undefined &&
    !permitsNativeMode([selection.permissionMode], controls.permissionMode ?? 'readonly')
  )
    return sessionRefusal('native-operation-role-permission-exceeded');
  exactToolSubset(
    captureToolManifest(selection.toolCandidates ?? []),
    resolveTurnControlsToolManifest(controls),
  );
};

export type NativeOriginalOriginInput = {
  sessionId: string;
  originalRequestId: string;
  modelRef: ModelRef;
  fallbacks?: readonly GenerateFallbackEntry[];
  thinkingLevel?: PiNativeThinkingLevel;
  generation?: PiNativeGenerationControls;
  maxOutputTokens?: number;
  planId?: string;
  expectedConversationId?: string;
  toolOccurrence?: PiNativeLiveToolOccurrence;
  configuredRoleWitness?: true;
  acceptedToolSource?: NativeAuthorToolSourceRef;
  nativeAuthorParamsHash?: string;
};

export interface NativeOwnerReadContext {
  authority: Pick<ClosurePiAuthority, 'adjudicateInTx'>;
  classifyAmbiguous: (
    tx: BetterSqliteTransactionContext,
    row: NativeOperationAttemptRow,
    block: PiRunBudgetBindingBlock,
  ) => string | undefined;
  activeExternal: (
    conversationId: string,
  ) => ReturnType<NativeExternalTurn['originalAdmission']> | undefined;
  hasExternal: (conversationId: string) => boolean;
  chapterContinuation: (
    tx: BetterSqliteTransactionContext,
    sessionId: string,
    requestId: string,
  ) => ReturnType<typeof captureNativeChapterContinuationWitness> | undefined;
  summaryContinuation: (
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
  ) => boolean;
  withChapterScope: <T>(ref: PiNativeOperationRef, run: () => T) => T;
  receiptScope: (operation: PiNativeOperationRef) => PiNativeOperationRef;
  discussionHistory: ReturnType<typeof createWorkbenchDiscussionReadSelectors>['history'];
}

export type NativeReadTail<T extends readonly unknown[]> = T extends readonly [
  unknown,
  ...infer Rest,
]
  ? Rest
  : never;
