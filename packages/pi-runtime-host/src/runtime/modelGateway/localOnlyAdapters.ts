import type {
  GenerateFallbackEntry,
  GenerateTextPayload,
  ModelConfig,
  ModelRef,
  ResolvedModel,
} from '@closure/shared-contracts';
import { isCliProtocol } from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveEnhancedSafetyFallbackModelRef } from '../piDurable/nativeEnhancedSafetyFallback';
import {
  createTavernRefusalInterceptedErrorViaPort,
  type L3TavernSecondaryFallbackContext as TavernSecondaryFallbackContext,
} from '@closure/shell-core/core/l3RuntimePorts';
import {
  resolveTaskSlotWithFallbacks,
  type UnifiedSlotOneShotParams,
} from '../piDurable/slotOneShotSupport';
import {
  LocalOnlyModelBlockedError,
  assertRefLocalForProject,
  filterLocalFallbacks,
  isProjectLocalOnly,
  resolveModelForProject,
  scopeConfigForLocalOnly,
} from './localOnlyPolicy';
import {
  ModelResolutionError,
  resolveDefaultNativeModelRef,
  resolveModel,
} from './modelResolution';

export { isProjectLocalOnly };

const isSentinelModelRef = (ref: ModelRef): boolean =>
  !ref.keyId || ref.keyId === 'default' || !ref.modelId || ref.modelId === 'default';

/** Under local-only, missing or sentinel refs become a concrete local `{ keyId, modelId }`. */
export function resolveNativeModelRefForProject(
  ref: ModelRef | undefined,
  projectPath?: string,
): ModelRef {
  if (isProjectLocalOnly(projectPath)) {
    if (ref && !isSentinelModelRef(ref)) return ref;
    const resolved = resolveModelForProject(ref ?? { keyId: 'default', modelId: 'default' }, {
      projectPath,
      slot: 'auto',
    });
    return { keyId: resolved.keyId, modelId: resolved.modelId };
  }
  if (ref) return ref;
  const resolved = resolveModel(resolveDefaultNativeModelRef());
  return { keyId: resolved.keyId, modelId: resolved.modelId };
}

export function prepareLocalOnlyTextPayload(
  projectPath: string | undefined,
  payload: GenerateTextPayload,
): GenerateTextPayload {
  if (!isProjectLocalOnly(projectPath)) return payload;
  const config = readModelConfigFromDisk();
  assertRefLocalForProject(projectPath, config, payload.ref, 'generate');
  if (!payload.fallbacks?.length) return payload;
  return { ...payload, fallbacks: filterLocalFallbacks(projectPath, config, payload.fallbacks) };
}

/** Local-only text payload for routed one-shots: concrete local primary, cloud fallbacks dropped. */
export function scopeLocalOnlyTextPayload(
  payload: GenerateTextPayload,
  projectPath: string | undefined,
  config?: ModelConfig,
): GenerateTextPayload {
  if (!isProjectLocalOnly(projectPath)) return payload;
  const cfg = config ?? readModelConfigFromDisk();
  const resolved = resolveModelForProject(payload.ref, {
    projectPath,
    config: cfg,
    slot: 'generate',
  });
  const ref = { keyId: resolved.keyId, modelId: resolved.modelId };
  const fallbacks = filterLocalFallbacks(projectPath, cfg, payload.fallbacks);
  const { fallbacks: _dropped, ...rest } = payload;
  return {
    ...rest,
    ref,
    request: { ...payload.request, model: ref.modelId },
    ...(fallbacks.length > 0 ? { fallbacks } : {}),
  };
}

/** Tavern secondary fallback target: local-only scoped and limited to direct-HTTP carriers. */
export function tavernSecondaryFallbackModel(
  fallbackKind: string,
  ctx: TavernSecondaryFallbackContext,
  track: Parameters<typeof resolveEnhancedSafetyFallbackModelRef>[2],
  projectPath: string | undefined,
): ResolvedModel {
  const unavailable = (detail: string) =>
    createTavernRefusalInterceptedErrorViaPort(
      `Tavern-compat secondary fallback "${fallbackKind}" unavailable (${detail}).`,
      ctx.decision,
      ctx.failedError,
    );
  const ref = resolveEnhancedSafetyFallbackModelRef(
    { keyId: ctx.resolved.keyId, modelId: ctx.resolved.modelId },
    undefined,
    track,
    { localOnly: isProjectLocalOnly(projectPath) },
  );
  if (!ref) throw unavailable('no-candidate');
  let resolved: ResolvedModel;
  try {
    resolved = safetyFallbackModelFor(ref, projectPath);
  } catch (err) {
    if (err instanceof LocalOnlyModelBlockedError) throw unavailable('local-only');
    throw err;
  }
  if (isCliProtocol(resolved.protocol) || resolved.protocol === 'openai-chatgpt')
    throw unavailable(`unsupported-carrier:${resolved.protocol}`);
  return resolved;
}

/** Optional local-only lookups: a policy block means "not available", other errors propagate. */
export function unlessLocalOnlyBlocked<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch (err) {
    if (err instanceof LocalOnlyModelBlockedError) return undefined;
    throw err;
  }
}

export function nativeInputForProject<
  T extends {
    projectPath: string;
    modelRef?: ModelRef;
    fallbacks?: readonly GenerateFallbackEntry[];
  },
>(input: T, slot: string): T {
  if (!isProjectLocalOnly(input.projectPath)) return input;
  const config = readModelConfigFromDisk();
  let scoped = input;
  if (input.modelRef !== undefined) {
    if (isSentinelModelRef(input.modelRef)) {
      const resolved = resolveModelForProject(input.modelRef, {
        projectPath: input.projectPath,
        config,
        slot,
      });
      scoped = { ...scoped, modelRef: { keyId: resolved.keyId, modelId: resolved.modelId } };
    } else {
      assertRefLocalForProject(input.projectPath, config, input.modelRef, slot);
    }
  }
  if (!input.fallbacks?.length) return scoped;
  return { ...scoped, fallbacks: filterLocalFallbacks(input.projectPath, config, input.fallbacks) };
}

export function assertLocalOnlyPrimary(
  projectPath: string | undefined,
  ref: ModelRef | undefined,
  slot: string,
  config?: ModelConfig,
): void {
  if (!isProjectLocalOnly(projectPath)) return;
  // An unknown primary identity cannot be proven local.
  if (!ref) throw new LocalOnlyModelBlockedError([], { slot, noLocalModel: true });
  assertRefLocalForProject(projectPath, config ?? readModelConfigFromDisk(), ref, slot);
}

export function projectSafetyFallback(
  currentRef: ModelRef | undefined,
  config: ModelConfig | undefined,
  track: Parameters<typeof resolveEnhancedSafetyFallbackModelRef>[2],
  projectPath: string | undefined,
): ModelRef | undefined {
  return resolveEnhancedSafetyFallbackModelRef(currentRef, config, track, {
    localOnly: isProjectLocalOnly(projectPath),
  });
}

export function projectPathOf(input: unknown): string | undefined {
  const value = (input as { projectPath?: unknown } | null)?.projectPath;
  return typeof value === 'string' ? value : undefined;
}

export function visionModelFor(
  projectPath: string | undefined,
  config: ModelConfig,
  resolve: typeof resolveModel = resolveModel,
): ResolvedModel {
  return resolveModelForProject(config.visionModel!, {
    projectPath,
    config,
    slot: 'vision',
    resolve,
  });
}

export function roleModelFor(
  assignment: { keyId: string; modelId: string } | undefined,
  projectPath: string | undefined,
  config: ModelConfig | undefined,
  slot: string,
  resolve: typeof resolveModel = resolveModel,
): ResolvedModel {
  return resolveModelForProject(assignment ?? { keyId: 'default', modelId: 'default' }, {
    projectPath,
    ...(config ? { config } : {}),
    slot,
    resolve,
  });
}

export function roleFallbacksFor<T extends { ref: ModelRef }>(
  entries: readonly T[],
  projectPath: string | undefined,
  config: ModelConfig | undefined,
  slot: string,
  resolve: typeof resolveModel = resolveModel,
): T[] {
  return entries.flatMap((entry) => {
    try {
      const fallback = resolveModelForProject(entry.ref, {
        projectPath,
        ...(config ? { config } : {}),
        slot,
        resolve,
      });
      return [{ ...entry, ref: { keyId: fallback.keyId, modelId: fallback.modelId } } as T];
    } catch (err) {
      if (err instanceof LocalOnlyModelBlockedError) return [];
      throw err;
    }
  });
}

export function localFallbacksForProject(
  projectPath: string | undefined,
  fallbacks: readonly GenerateFallbackEntry[] | undefined,
): readonly GenerateFallbackEntry[] | undefined {
  if (!isProjectLocalOnly(projectPath) || !fallbacks?.length) return fallbacks;
  return filterLocalFallbacks(projectPath, readModelConfigFromDisk(), fallbacks);
}

export function oneShotModelFor(
  modelRef: ModelRef,
  projectPath: string,
  resolve: typeof resolveModel = resolveModel,
): ResolvedModel {
  return resolveModelForProject(modelRef, { projectPath, slot: 'native-oneshot', resolve });
}

export function fallbackModelFor(
  ref: ModelRef,
  projectPath: string | undefined,
  config: ModelConfig,
  index: number,
  resolve: typeof resolveModel = resolveModel,
): ResolvedModel {
  return resolveModelForProject(ref, { projectPath, config, slot: `fallback[${index}]`, resolve });
}

export function resolveUnifiedLocalOnlyTarget(
  params: UnifiedSlotOneShotParams,
  config: ModelConfig,
  taskSlots: Parameters<typeof resolveTaskSlotWithFallbacks>[0]['taskSlots'],
  resolve: typeof resolveModel = resolveModel,
): { target: ReturnType<typeof resolveTaskSlotWithFallbacks>; localOnly: boolean } {
  const localOnly = isProjectLocalOnly(params.projectPath);
  const scopedConfig = localOnly ? scopeConfigForLocalOnly(params.projectPath, config) : config;
  if (localOnly && params.explicitRef)
    assertRefLocalForProject(params.projectPath, config, params.explicitRef, 'unified-oneshot');
  try {
    const target = resolveTaskSlotWithFallbacks({
      config: scopedConfig,
      taskSlots,
      slotPriority: params.slotPriority,
      explicitRef: params.explicitRef,
      extraFallbacks: params.fallbacks,
      fallbackToSlotOnExplicitError: params.fallbackToSlotOnExplicitError,
      resolveModelFn: (ref, cfg) =>
        localOnly
          ? resolveModelForProject(ref, {
              projectPath: params.projectPath,
              config: ref.keyId === 'default' || !ref.keyId ? cfg : config,
              slot: 'unified-oneshot',
              resolve,
            })
          : resolve(ref, cfg),
    });
    return { target, localOnly };
  } catch (err) {
    if (localOnly && err instanceof ModelResolutionError) {
      throw new LocalOnlyModelBlockedError([], { slot: 'unified-oneshot', noLocalModel: true });
    }
    throw err;
  }
}

export function safetyFallbackFor(
  currentRef: ModelRef,
  projectPath: string | undefined,
  config: ModelConfig,
  localOnly: boolean,
  track: Parameters<typeof resolveEnhancedSafetyFallbackModelRef>[2],
): { ref: ModelRef; resolved: ResolvedModel } | undefined {
  const ref = resolveEnhancedSafetyFallbackModelRef(currentRef, config, track, { localOnly });
  if (!ref) return undefined;
  try {
    const resolved = resolveModelForProject(ref, { projectPath, config, slot: 'safety-fallback' });
    return { ref, resolved };
  } catch (err) {
    if (err instanceof LocalOnlyModelBlockedError) return undefined;
    throw err;
  }
}

export function safetyFallbackModelFor(
  ref: ModelRef,
  projectPath: string | undefined,
  resolve: typeof resolveModel = resolveModel,
): ResolvedModel {
  return resolveModelForProject(ref, { projectPath, slot: 'safety-fallback', resolve });
}

export function loopModelFor(
  ref: ModelRef,
  projectPath: string | undefined,
  index: number,
): ResolvedModel {
  return resolveModelForProject(ref, {
    projectPath,
    slot: index === 0 ? 'generate' : `fallback[${index - 1}]`,
  });
}

export function fallbackErrorReason(err: unknown): string {
  return err instanceof LocalOnlyModelBlockedError
    ? `local-only-skipped: ${err.reason}`
    : `config: ${err instanceof Error ? err.message : String(err)}`;
}

export function textProjectPath(
  options?: { projectPath?: string },
  tavern?: { projectPath?: string },
  native?: { preparation?: { projectPath?: string } },
): string | undefined {
  return options?.projectPath ?? tavern?.projectPath ?? native?.preparation?.projectPath;
}
