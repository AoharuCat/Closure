import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ALL_AGES_TRACK_POLICY,
  DEFAULT_R18_TRACK_POLICY,
  enhancedGenerationConfigSchema,
  type ModelConfig,
} from '@closure/shared-contracts';
import {
  assertNativeEnhancedModelsCurrent,
  assertNativeEnhancedDecisionModelsCurrent,
  nativeEnhancedGeneratorAvailable,
  captureNativeEnhancedGeneration,
  isEnhancedGenerationCapturedOrArmed,
  selectNativeTvdAssignment,
} from '../../main/runtime/piDurable/nativeEnhancedCapture';

function configuration(): Pick<ModelConfig, 'keys' | 'enhancedGeneration'> {
  return {
    keys: [
      {
        id: 'writer',
        name: 'Writer',
        protocol: 'openai-compatible',
        baseUrl: 'https://writer.invalid/v1',
        apiKey: 'writer-secret',
        providerTag: 'low-moderation',
        models: [{ id: 'draft', alias: 'Draft', capability: 'text', enabled: true }],
      },
      {
        id: 'judge',
        name: 'Judge',
        protocol: 'openai-compatible',
        apiKey: 'judge-secret',
        decision: {
          backend: 'google-decisions',
          endpoint: 'https://judge.invalid/v1beta/decisions',
        },
        models: [
          {
            id: 'decision',
            alias: 'Decision',
            capability: 'decision',
            enabled: true,
            pricing: { currency: 'USD', components: [{ unit: 'decisions', per: 1, amount: 0.01 }] },
          },
        ],
      },
    ],
    enhancedGeneration: enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      evaluator: { keyId: 'judge', modelId: 'decision' },
      taggedRetry: { enabled: true, models: [{ keyId: 'writer', modelId: 'draft' }] },
      tvdModel: { mode: 'tagged', models: [{ keyId: 'writer', modelId: 'draft' }] },
    }),
  };
}

describe('native enhancement admission', () => {
  it('leaves old and fully disabled configurations outside enhancement', () => {
    expect(captureNativeEnhancedGeneration({ keys: [] })).toBeUndefined();
    expect(
      captureNativeEnhancedGeneration({
        keys: [],
        enhancedGeneration: enhancedGenerationConfigSchema.parse({}),
      }),
    ).toBeUndefined();
  });

  it('captures independent judges and generators without credentials or later configuration changes', () => {
    const config = configuration();
    const capture = captureNativeEnhancedGeneration(config)!;
    config.enhancedGeneration!.manualEnabled = false;
    config.keys[1]!.decision = {
      backend: 'typesafe-systemone',
      endpoint: 'https://another.invalid/v1/systemone',
    };
    expect(capture.config.manualEnabled).toBe(true);
    expect(capture.evaluator?.modelRef).toEqual({ keyId: 'judge', modelId: 'decision' });
    expect(capture.generators).toHaveLength(1);
    expect(JSON.stringify(capture)).not.toContain('secret');
    expect(() => assertNativeEnhancedModelsCurrent(capture, config)).toThrow(
      'decision-registration-changed',
    );
  });

  it('requires a classifier when an automatic rule is armed before the first hit', () => {
    const config = configuration();
    config.enhancedGeneration!.manualEnabled = false;
    config.enhancedGeneration!.sexAuto.enabled = true;
    expect(() => captureNativeEnhancedGeneration(config)).toThrow('classifier: required');
  });

  it('cannot dispatch a disabled or retagged generator from an old capture', () => {
    const config = configuration();
    const capture = captureNativeEnhancedGeneration(config)!;
    config.keys[0]!.models[0]!.enabled = false;
    expect(() => assertNativeEnhancedModelsCurrent(capture, config)).toThrow(
      'generator-registration-changed',
    );
    config.keys[0]!.models[0]!.enabled = true;
    config.keys[0]!.providerTag = 'unmoderated';
    expect(() => assertNativeEnhancedModelsCurrent(capture, config)).toThrow(
      'generator-registration-changed',
    );
  });

  it('does not replace a frozen price with a new price during the same goal', () => {
    const config = configuration();
    const capture = captureNativeEnhancedGeneration(config)!;
    config.keys[1]!.models[0]!.pricing!.components![0]!.amount = 2;
    expect(() => assertNativeEnhancedModelsCurrent(capture, config)).toThrow(
      'decision-registration-changed',
    );
  });

  it('keeps the last complete tagged candidate even when the separate TVD list differs', () => {
    const config = configuration().enhancedGeneration!;
    const original = { keyId: 'original', modelId: 'original-model' };
    expect(selectNativeTvdAssignment(config, original)).toEqual({
      keyId: 'writer',
      modelId: 'draft',
    });
    config.tvdModel = { mode: 'tagged', models: [{ keyId: 'separate', modelId: 'other' }] };
    expect(
      selectNativeTvdAssignment(config, original, { keyId: 'writer', modelId: 'draft' }),
    ).toEqual({ keyId: 'writer', modelId: 'draft' });
    expect(() =>
      selectNativeTvdAssignment(config, original, { keyId: 'unlisted', modelId: 'other' }),
    ).toThrow('last-complete-tagged-model-unavailable');
    config.tvdModel = { mode: 'original' };
    expect(selectNativeTvdAssignment(config, original)).toEqual(original);
  });
  it('does not make an unused disabled candidate invalidate the current judge', () => {
    const config = configuration(),
      capture = captureNativeEnhancedGeneration(config)!;
    config.keys[0]!.models[0]!.enabled = false;
    expect(() => assertNativeEnhancedDecisionModelsCurrent(capture, config)).not.toThrow();
    expect(
      nativeEnhancedGeneratorAvailable(capture, { keyId: 'writer', modelId: 'draft' }, config),
    ).toBe(false);
  });

  it('allows runtime deterministic fallback in tvd mode when taggedRetry or tvdModel exist without evaluator, while rejecting armed tvd with no evaluator and no fallback targets', () => {
    const withTaggedOnly = configuration();
    withTaggedOnly.enhancedGeneration!.executionMode = 'tvd';
    withTaggedOnly.enhancedGeneration!.evaluator = undefined;
    expect(() => captureNativeEnhancedGeneration(withTaggedOnly)).not.toThrow();
    expect(captureNativeEnhancedGeneration(withTaggedOnly)?.evaluator).toBeUndefined();

    const noTargets = configuration();
    noTargets.enhancedGeneration!.executionMode = 'tvd';
    noTargets.enhancedGeneration!.evaluator = undefined;
    noTargets.enhancedGeneration!.taggedRetry = { enabled: false };
    noTargets.enhancedGeneration!.tvdModel = { mode: 'original' };
    expect(() => captureNativeEnhancedGeneration(noTargets)).toThrow('evaluator: required');
  });

  it('captures distinct effective executionMode and postGenerationTagging per project rating track (all_ages vs r18 vs dual_track_hybrid)', () => {
    const base = configuration();
    const dualConfig: Pick<ModelConfig, 'keys' | 'enhancedGeneration'> = {
      keys: base.keys,
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        evaluator: { keyId: 'judge', modelId: 'decision' },
        directModel: { keyId: 'writer', modelId: 'draft' },
        tracks: {
          allAges: {
            ...DEFAULT_ALL_AGES_TRACK_POLICY,
            executionMode: 'tvd',
            postGenerationTagging: false,
            safetyRefusalFallback: true,
          },
          r18: {
            ...DEFAULT_R18_TRACK_POLICY,
            executionMode: 'tagged-direct',
            r18TagDirectTrigger: true,
            postGenerationTagging: true,
            safetyRefusalFallback: true,
          },
        },
      }),
    };

    const allAgesCapture = captureNativeEnhancedGeneration(dualConfig, { track: 'all_ages' })!;
    expect(allAgesCapture.config.executionMode).toBe('tvd');
    expect(allAgesCapture.config.r18TagDirectTrigger).toBe(false);
    expect(allAgesCapture.config.postGenerationTagging).toBe(false);
    expect(allAgesCapture.config.safetyRefusalFallback).toBe(true);
    expect(allAgesCapture.config.tracks).toBeUndefined();

    const r18Capture = captureNativeEnhancedGeneration(dualConfig, { track: 'adult_only' })!;
    expect(r18Capture.config.executionMode).toBe('tagged-direct');
    expect(r18Capture.config.r18TagDirectTrigger).toBe(true);
    expect(r18Capture.config.postGenerationTagging).toBe(true);
    expect(r18Capture.config.tracks).toBeUndefined();

    // Dual-track hybrid books default fail-closed to all_ages on top level while retaining tracks for internal_unlocked chapters.
    const dualPublicCapture = captureNativeEnhancedGeneration(dualConfig, {
      track: 'dual_track_public',
    })!;
    expect(dualPublicCapture.config.executionMode).toBe('tvd');
    expect(dualPublicCapture.config.r18TagDirectTrigger).toBe(false);
    expect(dualPublicCapture.config.postGenerationTagging).toBe(false);
    expect(dualPublicCapture.config.tracks?.r18?.executionMode).toBe('tagged-direct');

    // Disabling safetyRefusalFallback on all_ages drops all_ages capture while keeping R18 capturable!
    const allAgesOffOnly: Pick<ModelConfig, 'keys' | 'enhancedGeneration'> = {
      keys: base.keys,
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        directModel: { keyId: 'writer', modelId: 'draft' },
        tracks: {
          allAges: { ...DEFAULT_ALL_AGES_TRACK_POLICY, safetyRefusalFallback: false },
          r18: { ...DEFAULT_R18_TRACK_POLICY, executionMode: 'tagged-direct' },
        },
      }),
    };
    expect(captureNativeEnhancedGeneration(allAgesOffOnly, { track: 'all_ages' })).toBeUndefined();
    expect(isEnhancedGenerationCapturedOrArmed(allAgesOffOnly, { track: 'all_ages' })).toBe(false);
    expect(isEnhancedGenerationCapturedOrArmed(allAgesOffOnly, { track: 'adult_only' })).toBe(true);
    expect(isEnhancedGenerationCapturedOrArmed(allAgesOffOnly)).toBe(true);
    expect(
      captureNativeEnhancedGeneration(allAgesOffOnly, { track: 'adult_only' })?.config
        .executionMode,
    ).toBe('tagged-direct');
  });
});
