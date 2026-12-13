import { describe, expect, it } from 'vitest';
import {
  checkModelSwitchSessionCompatibility,
  protocolSupportsThinking,
  resolveGeminiThinkingSupport,
  slotThinkingInfo,
} from '../src/features/model-settings/rolesModel';

describe('rolesModel Gemini thinking unlock and ChatGPT Plan switch guard', () => {
  it('enables Gemini thinking across Google/Vertex/OpenAI-compatible protocols', () => {
    expect(protocolSupportsThinking('gemini', 'google-generative-ai')).toBe(true);
    expect(protocolSupportsThinking('gemini', 'google-vertex')).toBe(true);
    expect(protocolSupportsThinking('gemini', 'openai-compatible')).toBe(true);
    expect(protocolSupportsThinking('gemini', 'anthropic-compatible')).toBe(false);
  });

  it('reuses Wave A3 single-source classification for gemini-2.5-pro, future Gemini IDs, and legacy exclusions', () => {
    const pro25 = slotThinkingInfo(
      { keyId: 'g', modelId: 'gemini-2.5-pro' },
      'google-generative-ai',
    );
    expect(pro25).toMatchObject({
      kind: 'gemini',
      offLegal: true,
      levels: ['off', 'low', 'medium', 'high', 'max'],
      customHint: 'numeric',
      protocolSupported: true,
    });

    for (const futureId of [
      'gemini-4-pro',
      'gemini-4-neon-xhigh',
      'gemini-5-flash',
      'gemini-pro-latest',
      'gemini-exp-202611',
      'gemma-4-27b',
      'google/gemini-5-ultra',
    ]) {
      const info = slotThinkingInfo({ keyId: 'g', modelId: futureId }, 'google-generative-ai');
      expect(info, futureId).toMatchObject({
        kind: 'gemini',
        offLegal: true,
        levels: ['off', 'low', 'medium', 'high', 'max'],
        protocolSupported: true,
      });
    }

    for (const legacyId of [
      'gemini-1.5-pro',
      'gemini-1.0-pro',
      'gemini-2.0-flash',
      'models/gemini-2.0-pro-exp',
    ]) {
      expect(resolveGeminiThinkingSupport(legacyId).supported, legacyId).toBe(false);
      expect(
        slotThinkingInfo({ keyId: 'g', modelId: legacyId }, 'google-generative-ai'),
        legacyId,
      ).toBeNull();
    }
  });

  it('flags ChatGPT Plan session history incompatibilities cleanly without weakening native provenance', () => {
    expect(
      checkModelSwitchSessionCompatibility({
        hasAssistantHistory: false,
        previousProtocol: 'openai-compatible',
        nextProtocol: 'openai-chatgpt',
      }),
    ).toEqual({ compatible: true, requiresNewSession: false });

    expect(
      checkModelSwitchSessionCompatibility({
        hasAssistantHistory: true,
        previousProtocol: 'openai-compatible',
        nextProtocol: 'openai-chatgpt',
      }),
    ).toEqual({
      compatible: false,
      requiresNewSession: true,
      reason: 'chatgpt-plan-into-existing-history',
    });

    expect(
      checkModelSwitchSessionCompatibility({
        hasAssistantHistory: true,
        previousProtocol: 'openai-chatgpt',
        previousRef: { keyId: 'plan-a', modelId: 'gpt-6.1-sol' },
        nextProtocol: 'openai-chatgpt',
        nextRef: { keyId: 'plan-b', modelId: 'gpt-6.1-sol' },
      }),
    ).toEqual({
      compatible: false,
      requiresNewSession: true,
      reason: 'chatgpt-plan-binding-switch',
    });

    expect(
      checkModelSwitchSessionCompatibility({
        hasAssistantHistory: true,
        previousProtocol: 'openai-chatgpt',
        previousRef: { keyId: 'plan-a', modelId: 'gpt-6.1-sol' },
        nextProtocol: 'openai-chatgpt',
        nextRef: { keyId: 'plan-a', modelId: 'gpt-6.1-sol' },
      }),
    ).toEqual({ compatible: true, requiresNewSession: false });
  });
});
