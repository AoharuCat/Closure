import { describe, expect, it } from 'vitest';
import type {
  GoogleConnection,
  ModelCapability,
  ModelProtocol,
  ResolvedModel,
} from '@closure/shared-contracts';
import {
  isGeminiDeveloperNativeModel,
  isGoogleNativeModel,
  isPiTextCarrierProtocol,
  resolvePiTextCarrierApi,
} from '../src/runtime/nativeModelCarrier';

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
  capability: ModelCapability = 'text',
): ResolvedModel {
  return {
    keyId: `synthetic-${protocol}`,
    modelId,
    protocol,
    ...(google ? { google } : {}),
    baseUrl: 'https://fixture.invalid/v1beta',
    apiKey: 'synthetic-key',
    capability,
  };
}

describe('isGoogleNativeModel', () => {
  it.each([
    ['google-generative-ai', developer, 'gemini-4-neon'],
    ['google-generative-ai', developer, 'gemini-4-Hydrogen-Pro'],
    ['google-vertex', vertex, 'gemini-4-neon'],
    ['google-vertex', vertex, 'gemini-4-carbon-flash'],
    ['google-studio', studio, 'gemini-4-hydrogen'],
  ] as const)('admits matching %s + %s channel for %s', (protocol, google, modelId) => {
    expect(isGoogleNativeModel(resolved(protocol, modelId, google))).toBe(true);
    expect(isGoogleNativeModel({ protocol, google })).toBe(true);
  });

  it.each([
    ['google-generative-ai', vertex],
    ['google-generative-ai', studio],
    ['google-generative-ai', undefined],
    ['google-vertex', developer],
    ['google-vertex', studio],
    ['google-vertex', undefined],
    ['google-studio', developer],
    ['google-studio', vertex],
    ['google-studio', undefined],
    ['openai-compatible', developer],
    ['anthropic-compatible', undefined],
    ['openai-chatgpt', undefined],
    ['antigravity-cli', undefined],
    ['codex-cli', undefined],
    ['claude-code-cli', undefined],
  ] as const)('rejects mismatched protocol=%s with channel=%s', (protocol, google) => {
    expect(isGoogleNativeModel(resolved(protocol, 'gemini-4-neon', google))).toBe(false);
  });

  it.each(['embedding', 'rerank', 'image', 'video', 'decision'] as const)(
    'rejects non-text Google capability=%s across all Google channels',
    (capability) => {
      expect(
        isGoogleNativeModel(
          resolved('google-generative-ai', 'gemini-embed', developer, capability),
        ),
      ).toBe(false);
      expect(isGoogleNativeModel(resolved('google-vertex', 'imagen-4', vertex, capability))).toBe(
        false,
      );
      expect(
        isGoogleNativeModel(resolved('google-studio', 'gemini-embed', studio, capability)),
      ).toBe(false);
    },
  );

  it('refuses unknown or malformed channel values without model-id heuristics', () => {
    const malformed = {
      ...resolved('google-generative-ai', 'gemini-4-neon', developer),
      google: { ...developer, channel: 'gemini-enterprise' },
    } as unknown as ResolvedModel;
    expect(isGoogleNativeModel(malformed)).toBe(false);
  });
});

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
    ['openai-compatible', developer],
    ['anthropic-compatible', undefined],
    ['openai-chatgpt', undefined],
    ['antigravity-cli', undefined],
  ] as const)('rejects non-developer protocol=%s with channel=%s', (protocol, google) => {
    expect(isGeminiDeveloperNativeModel(resolved(protocol, 'gemini-4-neon', google))).toBe(false);
  });
});

describe('isPiTextCarrierProtocol & resolvePiTextCarrierApi', () => {
  it('admits OpenAI, Anthropic, and all three Google protocols for Pi text carrier', () => {
    for (const protocol of [
      'openai-compatible',
      'anthropic-compatible',
      'google-generative-ai',
      'google-vertex',
      'google-studio',
    ] as const) {
      expect(isPiTextCarrierProtocol(protocol), protocol).toBe(true);
    }
    for (const protocol of [
      'openai-chatgpt',
      'antigravity-cli',
      'codex-cli',
      'claude-code-cli',
    ] as const) {
      expect(isPiTextCarrierProtocol(protocol), protocol).toBe(false);
    }
  });

  it('maps Pi text carrier protocols to their partial API identifiers', () => {
    expect(resolvePiTextCarrierApi('anthropic-compatible')).toBe('anthropic-messages');
    expect(resolvePiTextCarrierApi('google-vertex')).toBe('google-vertex');
    expect(resolvePiTextCarrierApi('google-generative-ai')).toBe('google-generative-ai');
    expect(resolvePiTextCarrierApi('google-studio')).toBe('google-generative-ai');
    expect(resolvePiTextCarrierApi('openai-compatible')).toBe('openai-completions');
  });
});
