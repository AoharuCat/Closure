import type { CliModelAttribution } from '@closure/shared-contracts';

export const PI_BACKGROUND_PROVIDER_SUFFIX = '::bg';
export function realKeyIdOf(providerId: string): string {
  let id = providerId;
  for (;;) {
    const generationMatch = /^(.*)::gen[0-9a-f]{16}$/.exec(id);
    if (generationMatch !== null) {
      id = generationMatch[1];
      continue;
    }
    const capMatch = /^(.*)::cap[0-9a-f]{8}$/.exec(id);
    if (capMatch !== null) {
      id = capMatch[1];
      continue;
    }
    const fbMatch = /^(.*)::fb[0-9a-f]{8}$/.exec(id);
    if (fbMatch !== null) {
      id = fbMatch[1];
      continue;
    }
    if (id.endsWith(PI_BACKGROUND_PROVIDER_SUFFIX)) {
      id = id.slice(0, -PI_BACKGROUND_PROVIDER_SUFFIX.length);
      continue;
    }
    return id;
  }
}

export function reportedModelIdentityOf(message: {
  model?: unknown;
  diagnostics?: unknown;
}): CliModelAttribution | undefined {
  if (!Array.isArray(message.diagnostics)) return undefined;
  const diagnostic = message.diagnostics.find((item) => item?.type === 'closure.external-usage');
  const identity = diagnostic?.details?.modelIdentity;
  if (
    !identity ||
    identity.requestedModelId !== message.model ||
    !Array.isArray(identity.reportedModelIds) ||
    !identity.reportedModelIds.length ||
    identity.reportedModelIds.some(
      (id: unknown) => typeof id !== 'string' || !id.trim() || id.length > 256,
    )
  )
    return undefined;
  return {
    requestedModelId: identity.requestedModelId,
    reportedModelIds: [...identity.reportedModelIds],
  };
}
