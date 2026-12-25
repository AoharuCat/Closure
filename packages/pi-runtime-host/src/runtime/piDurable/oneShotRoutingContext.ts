import { AsyncLocalStorage } from 'node:async_hooks';
import type { EffectiveRatingTrack } from '@closure/shared-contracts';
import type { L3SceneGateContext as SceneGateContext } from '@closure/shell-core/core/l3RuntimePorts';

export interface OneShotRoutingHints {
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly sceneContext?: Partial<SceneGateContext>;
  readonly roleId?: string;
  readonly operationSource?: string;
  readonly tavernBypass?: boolean;
}

const oneShotRoutingStorage = new AsyncLocalStorage<OneShotRoutingHints | undefined>();

export function runWithOneShotRoutingHints<T>(
  hints: OneShotRoutingHints | undefined,
  fn: () => T,
): T {
  if (!hints || Object.keys(hints).length === 0) return fn();
  return oneShotRoutingStorage.run(hints, fn);
}

export function currentOneShotRoutingHints(): OneShotRoutingHints | undefined {
  return oneShotRoutingStorage.getStore();
}

export function extractOneShotRoutingHints(
  input: unknown,
  operation?: { readonly role?: unknown; readonly snapshot?: { readonly rootSource?: unknown } },
): OneShotRoutingHints | undefined {
  if ((!input || typeof input !== 'object') && !operation) return undefined;
  const r = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const targetChapterId =
    typeof r.targetChapterId === 'string' && r.targetChapterId.trim()
      ? r.targetChapterId.trim()
      : undefined;
  const effectiveRatingTrack =
    typeof r.effectiveRatingTrack === 'string'
      ? (r.effectiveRatingTrack as EffectiveRatingTrack)
      : undefined;
  const roleId =
    typeof operation?.role === 'string' && operation.role.trim()
      ? operation.role.trim()
      : typeof r.roleId === 'string' && r.roleId.trim()
        ? r.roleId.trim()
        : typeof r.role === 'string' && r.role.trim()
          ? r.role.trim()
          : undefined;
  const operationSource =
    typeof operation?.snapshot?.rootSource === 'string' && operation.snapshot.rootSource.trim()
      ? operation.snapshot.rootSource.trim()
      : typeof r.operationSource === 'string' && r.operationSource.trim()
        ? r.operationSource.trim()
        : typeof r.source === 'string' && r.source.trim()
          ? r.source.trim()
          : undefined;
  const sceneContext =
    r.sceneContext && typeof r.sceneContext === 'object'
      ? (r.sceneContext as Partial<SceneGateContext>)
      : undefined;
  const tavernBypass = r.tavernBypass === true ? true : undefined;
  if (
    !targetChapterId &&
    !effectiveRatingTrack &&
    !roleId &&
    !operationSource &&
    !sceneContext &&
    !tavernBypass
  ) {
    return undefined;
  }
  return {
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(effectiveRatingTrack ? { effectiveRatingTrack } : {}),
    ...(roleId ? { roleId } : {}),
    ...(operationSource ? { operationSource } : {}),
    ...(sceneContext ? { sceneContext } : {}),
    ...(tavernBypass ? { tavernBypass } : {}),
  };
}

export function pickCliTavernPrepHints(
  prep:
    | {
        readonly targetChapterId?: string;
        readonly effectiveRatingTrack?: EffectiveRatingTrack;
        readonly roleId?: string;
        readonly operationSource?: string;
        readonly sceneContext?: Partial<SceneGateContext>;
        readonly tavernBypass?: boolean;
      }
    | undefined,
): OneShotRoutingHints {
  const active = currentOneShotRoutingHints();
  const targetChapterId = prep?.targetChapterId ?? active?.targetChapterId;
  const effectiveRatingTrack = prep?.effectiveRatingTrack ?? active?.effectiveRatingTrack;
  const roleId = prep?.roleId ?? active?.roleId;
  const operationSource = prep?.operationSource ?? active?.operationSource;
  const sceneContext = prep?.sceneContext ?? active?.sceneContext;
  const tavernBypass = prep?.tavernBypass ?? active?.tavernBypass;
  return {
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(effectiveRatingTrack ? { effectiveRatingTrack } : {}),
    ...(roleId ? { roleId } : {}),
    ...(operationSource ? { operationSource } : {}),
    ...(sceneContext ? { sceneContext } : {}),
    ...(tavernBypass ? { tavernBypass } : {}),
  };
}

export function resolveTavernCarrierHints(
  tavern:
    | {
        readonly projectPath?: string;
        readonly bypass?: boolean;
        readonly targetChapterId?: string;
        readonly effectiveRatingTrack?: EffectiveRatingTrack;
        readonly sceneContext?: Partial<SceneGateContext>;
        readonly roleId?: string;
        readonly operationSource?: string;
      }
    | undefined,
  prep:
    | {
        readonly projectPath?: string;
        readonly targetChapterId?: string;
        readonly effectiveRatingTrack?: EffectiveRatingTrack;
        readonly sceneContext?: Partial<SceneGateContext>;
        readonly roleId?: string;
        readonly operationSource?: string;
        readonly tavernBypass?: boolean;
      }
    | undefined,
): {
  readonly projectPath?: string;
  readonly bypass?: boolean;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly sceneContext?: Partial<SceneGateContext>;
  readonly roleId?: string;
  readonly operationSource?: string;
} {
  const active = currentOneShotRoutingHints();
  const projectPath = tavern?.projectPath ?? prep?.projectPath;
  const bypass =
    tavern?.bypass !== undefined ? tavern.bypass : (prep?.tavernBypass ?? active?.tavernBypass);
  const targetChapterId =
    tavern?.targetChapterId ?? prep?.targetChapterId ?? active?.targetChapterId;
  const effectiveRatingTrack =
    tavern?.effectiveRatingTrack ?? prep?.effectiveRatingTrack ?? active?.effectiveRatingTrack;
  const roleId = tavern?.roleId ?? prep?.roleId ?? active?.roleId;
  const operationSource =
    tavern?.operationSource ?? prep?.operationSource ?? active?.operationSource;
  const sceneContext = tavern?.sceneContext ?? prep?.sceneContext ?? active?.sceneContext;
  return {
    ...(projectPath ? { projectPath } : {}),
    ...(bypass !== undefined ? { bypass } : {}),
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(effectiveRatingTrack ? { effectiveRatingTrack } : {}),
    ...(roleId ? { roleId } : {}),
    ...(operationSource ? { operationSource } : {}),
    ...(sceneContext ? { sceneContext } : {}),
  };
}
