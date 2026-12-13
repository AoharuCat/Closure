import { AsyncLocalStorage } from 'node:async_hooks';
import type { EffectiveRatingTrack } from '@closure/shared-contracts';
import type { SceneGateContext } from '../tavernCompat/compiler';

export interface OneShotRoutingHints {
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly sceneContext?: Partial<SceneGateContext>;
  readonly roleId?: string;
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

export function extractOneShotRoutingHints(input: unknown): OneShotRoutingHints | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const r = input as Record<string, unknown>;
  const targetChapterId =
    typeof r.targetChapterId === 'string' && r.targetChapterId.trim()
      ? r.targetChapterId.trim()
      : undefined;
  const effectiveRatingTrack =
    typeof r.effectiveRatingTrack === 'string'
      ? (r.effectiveRatingTrack as EffectiveRatingTrack)
      : undefined;
  const roleId = typeof r.roleId === 'string' && r.roleId.trim() ? r.roleId.trim() : undefined;
  const sceneContext =
    r.sceneContext && typeof r.sceneContext === 'object'
      ? (r.sceneContext as Partial<SceneGateContext>)
      : undefined;
  const tavernBypass = r.tavernBypass === true ? true : undefined;
  if (!targetChapterId && !effectiveRatingTrack && !roleId && !sceneContext && !tavernBypass) {
    return undefined;
  }
  return {
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(effectiveRatingTrack ? { effectiveRatingTrack } : {}),
    ...(roleId ? { roleId } : {}),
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
        readonly sceneContext?: Partial<SceneGateContext>;
        readonly tavernBypass?: boolean;
      }
    | undefined,
): OneShotRoutingHints {
  const active = currentOneShotRoutingHints();
  const targetChapterId = prep?.targetChapterId ?? active?.targetChapterId;
  const effectiveRatingTrack = prep?.effectiveRatingTrack ?? active?.effectiveRatingTrack;
  const roleId = prep?.roleId ?? active?.roleId;
  const sceneContext = prep?.sceneContext ?? active?.sceneContext;
  const tavernBypass = prep?.tavernBypass ?? active?.tavernBypass;
  return {
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(effectiveRatingTrack ? { effectiveRatingTrack } : {}),
    ...(roleId ? { roleId } : {}),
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
      }
    | undefined,
  prep:
    | {
        readonly projectPath?: string;
        readonly targetChapterId?: string;
        readonly effectiveRatingTrack?: EffectiveRatingTrack;
        readonly sceneContext?: Partial<SceneGateContext>;
        readonly roleId?: string;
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
  const sceneContext = tavern?.sceneContext ?? prep?.sceneContext ?? active?.sceneContext;
  return {
    ...(projectPath ? { projectPath } : {}),
    ...(bypass !== undefined ? { bypass } : {}),
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(effectiveRatingTrack ? { effectiveRatingTrack } : {}),
    ...(roleId ? { roleId } : {}),
    ...(sceneContext ? { sceneContext } : {}),
  };
}
