import type { ResolvedModel } from '@closure/shared-contracts';

export type NativeModelCarrierCandidate = Pick<ResolvedModel, 'protocol' | 'google'>;

/**
 * Only the official Gemini Developer channel rides the native Google carrier under
 * the google-generative-ai protocol. Vertex and Studio webpage connections keep
 * their own qualification and stay outside this admission predicate.
 */
export function isGeminiDeveloperNativeModel(model: NativeModelCarrierCandidate): boolean {
  return model.protocol === 'google-generative-ai' && model.google?.channel === 'gemini-developer';
}
