import { describe, expect, it } from 'vitest';
import type { GoogleConnection, ModelProtocol, ResolvedModel } from '@closure/shared-contracts';
import { isGeminiDeveloperNativeModel } from '../src/runtime/nativeModelCarrier';

const developer: GoogleConnection = {
  channel: 'gemini-developer',
  identity: 'synthetic-developer@example.invalid',
};
const vertex: GoogleConnection = {
  channel: 'vertex',
  identity: 'synthetic-vertex@example.invalid',
  project: 'synthetic-project',
  location: 'global',
  credentialRef: 'google-selected:00000000-0000-0000-0000-000000000001',
};
const studio: GoogleConnection = {
  channel: 'studio-web',
  identity: 'synthetic-studio@example.invalid',
};

function resolved(
  protocol: ModelProtocol,
  modelId: string,
  google?: GoogleConnection,
): ResolvedModel {
  return {
    keyId: `synthetic-${protocol}`,
    modelId,
    protocol,
    ...(google ? { google } : {}),
    baseUrl: 'https://fixture.invalid/v1beta',
    apiKey: 'synthetic-key',
    capability: 'text',
  };
}

describe('isGeminiDeveloperNativeModel', () => {
  it.each([
    'gemini-4-neon',
    'gemini-4-hydrogen',
    'gemini-4-carbon',
    'GEMINI-4-NEON',
    'gemini-4-Hydrogen-Pro',
    'gemini-4-neon-pro',
    'gemini-4-carbon-flash',
    'gemini-4-hydrogen-flash-lite',
    'gemini-4-unlisted-preview',
  ])('admits google-generative-ai on the Gemini Developer channel for %s', (modelId) => {
    expect(isGeminiDeveloperNativeModel(resolved('google-generative-ai', modelId, developer))).toBe(
      true,
    );
  });

  it.each([
    ['google-generative-ai', vertex],
    ['google-generative-ai', studio],
    ['google-generative-ai', undefined],
    ['google-vertex', vertex],
    ['google-studio', studio],
    ['google-vertex', developer],
    ['google-studio', developer],
    ['openai-compatible', developer],
    ['openai-compatible', undefined],
    ['anthropic-compatible', undefined],
    ['openai-chatgpt', undefined],
    ['antigravity-cli', undefined],
    ['codex-cli', undefined],
    ['claude-code-cli', undefined],
  ] as const)(
    'rejects protocol=%s with channel=%s through this Google-only predicate',
    (protocol, google) => {
      expect(isGeminiDeveloperNativeModel(resolved(protocol, 'gemini-4-neon', google))).toBe(false);
    },
  );

  it('refuses unknown or malformed channel values without model-id heuristics', () => {
    const malformed = {
      ...resolved('google-generative-ai', 'gemini-4-neon', developer),
      google: { ...developer, channel: 'gemini-enterprise' },
    } as unknown as ResolvedModel;
    expect(isGeminiDeveloperNativeModel(malformed)).toBe(false);
  });
});
