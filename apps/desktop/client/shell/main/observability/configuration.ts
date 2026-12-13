import { observationBuildSchema } from '@closure/shared-contracts';
import { observationEndpoint } from './transport';

export interface BakedObservationConfiguration {
  origin?: string;
  ingestKey?: string;
  buildId?: string;
}

export interface ResolvedObservationConfiguration {
  endpoint?: string;
  ingestKey?: string;
  buildId: string;
}

/**
 * Resolves endpoint, client HMAC ingest key, and buildId without any hardcoded origin in source.
 * Explicit CLOSURE_OBSERVABILITY_URL wins (including empty or invalid values that disable sending)
 * and never forwards a baked official ingestKey to a different runtime origin.
 */
export function resolveObservationConfiguration(
  isPackaged: boolean,
  env: NodeJS.ProcessEnv,
  baked?: BakedObservationConfiguration,
): ResolvedObservationConfiguration {
  const envBuildId = env.CLOSURE_BUILD_ID?.trim();
  const bakedBuildId = baked?.buildId?.trim();
  const buildId =
    envBuildId && observationBuildSchema.safeParse(envBuildId).success
      ? envBuildId
      : bakedBuildId && /^[a-f0-9]{7,40}$/.test(bakedBuildId)
        ? bakedBuildId
        : isPackaged
          ? 'unknown'
          : 'development';

  const bakedEndpoint = observationEndpoint(baked?.origin);
  const bakedKey = baked?.ingestKey?.trim() || undefined;
  const explicitKey = env.CLOSURE_OBSERVABILITY_INGEST_KEY?.trim() || undefined;

  if (env.CLOSURE_OBSERVABILITY_URL !== undefined) {
    const endpoint = observationEndpoint(env.CLOSURE_OBSERVABILITY_URL);
    if (!endpoint) return { endpoint: undefined, ingestKey: undefined, buildId };
    const ingestKey =
      explicitKey ??
      (bakedEndpoint !== undefined && endpoint === bakedEndpoint ? bakedKey : undefined);
    return { endpoint, ingestKey, buildId };
  }

  // Background window verification suppresses the baked default unless an explicit URL override is passed.
  if (env.CLOSURE_BACKGROUND_WINDOW === '1' || !bakedEndpoint) {
    return { endpoint: undefined, ingestKey: undefined, buildId };
  }

  return {
    endpoint: bakedEndpoint,
    ingestKey: explicitKey ?? bakedKey,
    buildId,
  };
}

/** @public Explicit configuration wins, including an empty or invalid value that disables sending. */
export function resolveObservationEndpoint(
  isPackaged: boolean,
  env: NodeJS.ProcessEnv,
  baked?: BakedObservationConfiguration,
): string | undefined {
  return resolveObservationConfiguration(isPackaged, env, baked).endpoint;
}
