import {
  isGoogleProtocol,
  type ModelProtocol,
  type ResolvedModel,
} from '@closure/shared-contracts';

export type NativeModelCarrierCandidate = Pick<ResolvedModel, 'protocol' | 'google'> &
  Partial<Pick<ResolvedModel, 'capability'>>;

export function isPiTextCarrierProtocol(protocol: ModelProtocol): boolean {
  return (
    protocol === 'openai-compatible' ||
    protocol === 'anthropic-compatible' ||
    isGoogleProtocol(protocol)
  );
}

export function resolvePiTextCarrierApi(
  protocol: ModelProtocol,
): 'anthropic-messages' | 'google-vertex' | 'google-generative-ai' | 'openai-completions' {
  if (protocol === 'anthropic-compatible') return 'anthropic-messages';
  if (protocol === 'google-vertex') return 'google-vertex';
  if (protocol === 'google-generative-ai' || protocol === 'google-studio') {
    return 'google-generative-ai';
  }
  return 'openai-completions';
}

/**
 * Admits Google native text models whose protocol matches their declared Google
 * channel (`gemini-developer`, `vertex`, or `studio-web`). Per-channel credential
 * and qualification checks still run fail-closed inside `assertGoogleReady`.
 */
export function isGoogleNativeModel(model: NativeModelCarrierCandidate): boolean {
  if (!isGoogleProtocol(model.protocol)) return false;
  if (model.capability !== undefined && model.capability !== 'text') return false;
  const expectedChannel =
    model.protocol === 'google-vertex'
      ? 'vertex'
      : model.protocol === 'google-studio'
        ? 'studio-web'
        : 'gemini-developer';
  return model.google?.channel === expectedChannel;
}

export function isGeminiDeveloperNativeModel(model: NativeModelCarrierCandidate): boolean {
  return model.protocol === 'google-generative-ai' && isGoogleNativeModel(model);
}
