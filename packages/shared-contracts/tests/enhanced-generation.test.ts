import { describe, expect, it } from 'vitest';
import { modelConfigSchema, modelConfigSaveSchema, pricingSchema } from '../src/contracts/model';
import {
  DEFAULT_ALL_AGES_TRACK_POLICY,
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  DEFAULT_R18_TRACK_POLICY,
  enhancedGenerationConfigIssues,
  enhancedGenerationConfigSchema,
  evaluateEnhancedGenerationTrigger,
  goalVerdictSchema,
  resolveEffectiveTavernEscalationFallback,
  resolveEnhancedGenerationForTrack,
  toEnhancedPolicyTrack,
  tvdModelSelectionSchema,
} from '../src/contracts/enhancedGeneration';
import { MODEL_RETRY_REASON_CODES } from '../src/contracts/modelRetry';
import {
  contentRatingObservationSchema,
  isCurrentContentRating,
  requestedContentRatingSchema,
} from '../src/contracts/contentRating';
import {
  decisionConnectionSchema,
  decisionRequestSchema,
  parseDecisionResult,
  type DecisionRequest,
} from '../src/contracts/decision';
import { billableUsageSchema, estimateBillableUsageCost } from '../src/contracts/usage';

const model = { keyId: 'decision', modelId: 'gemini-decision-1' };
const source = {
  work: { namespace: 'project' as const, workId: 'work', registryId: '10000' },
  domain: 'chapter-file' as const,
  sourceId: 'chapter-1',
  clock: 'chapter-file-sha' as const,
  revision: 'r1',
  contentHash: 'a'.repeat(64),
};
const coverage = {
  scopeId: 'chapter-1:full',
  unit: 'characters' as const,
  totalUnits: 10,
  ranges: [{ start: 0, end: 10 }],
  modalities: ['text' as const],
  method: 'full-text-v1',
  complete: true,
  gaps: [],
};
function observation() {
  return contentRatingObservationSchema.parse({
    id: 'rating-1',
    status: 'current',
    source,
    coverage,
    rubricVersion: 'closure-content-v1',
    model,
    backend: 'google-decisions',
    adapterVersion: '1',
    observedAt: '2026-11-13T00:00:00Z',
    origin: 'automatic',
    levels: { sex: 'S4', violence: 'V0' },
    descriptors: [],
    evidence: [],
  });
}
const request: DecisionRequest = {
  requestId: 'r',
  backend: 'google-decisions',
  model,
  rubricVersion: 'v1',
  adapterVersion: '1',
  purpose: 'content-rating',
  input: [{ type: 'text', text: 'synthetic data' }],
  questions: [
    { id: 'sex', type: 'choice', instructions: 'Use the frozen sex rubric', choices: ['S0', 'S4'] },
    { id: 'complete', type: 'noul', claim: 'Every required assertion holds' },
    {
      id: 'score',
      type: 'score',
      instructions: 'Intensity',
      min: 0,
      max: 1,
      criteria: ['low', 'high'],
    },
  ],
};
function result() {
  return {
    requestId: request.requestId,
    backend: request.backend,
    model,
    rubricVersion: 'v1',
    adapterVersion: '1',
    answers: [
      {
        id: 'sex',
        type: 'choice',
        value: 'S4',
        distribution: [
          { choice: 'S0', probability: 0.1 },
          { choice: 'S4', probability: 0.9 },
        ],
      },
      { id: 'complete', type: 'noul', value: false, probability: 0.4 },
      { id: 'score', type: 'score', value: 0.8 },
    ],
    usage: { measurement: 'actual', inputTokens: 20, decisions: 3 },
  };
}

describe('enhanced generation configuration contracts', () => {
  it('keeps old model config absent and every opt-in off with legacy original selection', () => {
    expect(modelConfigSchema.parse({ keys: [] })).not.toHaveProperty('enhancedGeneration');
    const config = enhancedGenerationConfigSchema.parse({});
    expect(config).toMatchObject({
      manualEnabled: false,
      sexAuto: { enabled: false, threshold: 'S4' },
      violenceAuto: { enabled: false, threshold: 'V3' },
      taggedRetry: { enabled: false },
      tvdModel: { mode: 'original' },
    });
    expect(evaluateEnhancedGenerationTrigger(config, [])).toMatchObject({
      armed: false,
      effective: false,
      classificationPending: false,
    });
  });
  it('preserves ordered exact model assignments and rejects duplicate/missing specific refs', () => {
    const models = [
      { keyId: 'second', modelId: 'same-name', thinking: 'high' },
      { keyId: 'first', modelId: 'same-name' },
    ];
    expect(tvdModelSelectionSchema.parse({ mode: 'tagged', models })).toEqual({
      mode: 'tagged',
      models,
    });
    expect(
      tvdModelSelectionSchema.safeParse({ mode: 'tagged', models: [models[0], models[0]] }).success,
    ).toBe(false);
    expect(tvdModelSelectionSchema.safeParse({ mode: 'specific' }).success).toBe(false);
    expect(tvdModelSelectionSchema.safeParse({ mode: 'tagged', models: [] }).success).toBe(false);
  });
  it('requires an exact enabled model and a user-declared provider tag on save', () => {
    const key = {
      id: 'k',
      name: 'key',
      protocol: 'openai-compatible',
      apiKey: 'fake',
      baseUrl: 'https://example.test',
      models: [{ id: 'm', alias: 'm', capability: 'text', enabled: true }],
    };
    const enhancedGeneration = {
      tvdModel: { mode: 'tagged', models: [{ keyId: 'k', modelId: 'm' }] },
    };
    expect(modelConfigSaveSchema.safeParse({ keys: [key], enhancedGeneration }).success).toBe(
      false,
    );
    expect(
      modelConfigSaveSchema.safeParse({
        keys: [{ ...key, providerTag: 'unmoderated' }],
        enhancedGeneration,
      }).success,
    ).toBe(true);
    expect(
      modelConfigSaveSchema.safeParse({
        keys: [
          { ...key, providerTag: 'unmoderated', models: [{ ...key.models[0], enabled: false }] },
        ],
        enhancedGeneration,
      }).success,
    ).toBe(false);
  });
  it('separates armed from effective and independently applies sex/violence thresholds', () => {
    const config = enhancedGenerationConfigSchema.parse({
      sexAuto: { enabled: true, threshold: 'S4' },
    });
    expect(evaluateEnhancedGenerationTrigger(config, [])).toMatchObject({
      armed: true,
      effective: false,
      classificationPending: true,
    });
    expect(evaluateEnhancedGenerationTrigger(config, [observation()])).toMatchObject({
      effective: true,
      sexMatched: true,
      violenceMatched: false,
    });
    const violenceOnly = enhancedGenerationConfigSchema.parse({
      violenceAuto: { enabled: true, threshold: 'V3' },
    });
    expect(evaluateEnhancedGenerationTrigger(violenceOnly, [observation()])).toMatchObject({
      effective: false,
      sexMatched: false,
    });
    const partial = observation();
    partial.coverage.complete = false;
    partial.coverage.gaps = ['unread audio'];
    expect(evaluateEnhancedGenerationTrigger(config, [partial])).toMatchObject({
      effective: true,
      classificationPending: true,
    });
    const {
      levels: _,
      descriptors: _d,
      evidence: _e,
      ...binding
    } = observation() as Extract<ReturnType<typeof observation>, { status: 'current' }>;
    for (const status of ['unknown', 'stale', 'error'] as const) {
      const unknown = contentRatingObservationSchema.parse({
        ...binding,
        status,
        reason: 'not qualified',
      });
      expect(evaluateEnhancedGenerationTrigger(config, [unknown])).toMatchObject({
        armed: true,
        effective: false,
        classificationPending: true,
      });
    }
    expect(goalVerdictSchema.safeParse({ completed: 'unknown' }).success).toBe(false);
  });

  it('resolves D1 dual-track defaults (all_ages postGenerationTagging=false / r18=true) and maps EffectiveRatingTrack fail-closed', () => {
    expect(toEnhancedPolicyTrack('all_ages')).toBe('all_ages');
    expect(toEnhancedPolicyTrack('dual_track_public')).toBe('all_ages');
    expect(toEnhancedPolicyTrack(undefined)).toBe('all_ages');
    expect(toEnhancedPolicyTrack('r18')).toBe('r18');
    expect(toEnhancedPolicyTrack('adult_only')).toBe('r18');
    expect(toEnhancedPolicyTrack('dual_track_adult')).toBe('r18');

    expect(DEFAULT_ALL_AGES_TRACK_POLICY).toEqual({
      manualEnabled: false,
      sexAuto: { enabled: false, threshold: 'S4' },
      violenceAuto: { enabled: false, threshold: 'V3' },
      executionMode: 'tagged-direct',
      refusalSameModelRetries: 1,
      postGenerationTagging: false,
      safetyRefusalFallback: true,
    });
    expect(DEFAULT_R18_TRACK_POLICY).toEqual({
      r18TagDirectTrigger: true,
      manualEnabled: false,
      sexAuto: { enabled: false, threshold: 'S4' },
      violenceAuto: { enabled: false, threshold: 'V3' },
      executionMode: 'tavern-compat',
      refusalSameModelRetries: 1,
      postGenerationTagging: true,
      safetyRefusalFallback: true,
    });

    for (const input of [undefined, DEFAULT_ENHANCED_GENERATION_CONFIG]) {
      const allAges = resolveEnhancedGenerationForTrack(input, 'all_ages');
      expect(allAges).toMatchObject({
        manualEnabled: false,
        sexAuto: { enabled: false, threshold: 'S4' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        r18TagDirectTrigger: false,
        executionMode: 'tagged-direct',
        safetyRefusalFallback: true,
        postGenerationTagging: false,
      });
      const r18 = resolveEnhancedGenerationForTrack(input, 'r18');
      expect(r18).toMatchObject({
        r18TagDirectTrigger: true,
        manualEnabled: false,
        sexAuto: { enabled: false, threshold: 'S4' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        executionMode: 'tavern-compat',
        safetyRefusalFallback: true,
        postGenerationTagging: true,
      });
    }
  });

  it('supports independent per-track executionMode & flags while sharing bottom model slots and preserving legacy configs without tracks', () => {
    const dual = enhancedGenerationConfigSchema.parse({
      classifier: { keyId: 'dec', modelId: 'cls-1' },
      evaluator: { keyId: 'dec', modelId: 'eval-1' },
      directModel: { keyId: 'unc', modelId: 'hermes-3' },
      taggedRetry: { enabled: true, models: [{ keyId: 'unc', modelId: 'hermes-3' }] },
      tvdModel: { mode: 'specific', model: { keyId: 'std', modelId: 'writer-1' } },
      tracks: {
        allAges: {
          manualEnabled: false,
          sexAuto: { enabled: false, threshold: 'S4' },
          violenceAuto: { enabled: false, threshold: 'V3' },
          executionMode: 'tvd',
          postGenerationTagging: false,
          safetyRefusalFallback: true,
        },
        r18: {
          r18TagDirectTrigger: true,
          manualEnabled: false,
          sexAuto: { enabled: false, threshold: 'S4' },
          violenceAuto: { enabled: false, threshold: 'V3' },
          executionMode: 'tagged-direct',
          postGenerationTagging: true,
          safetyRefusalFallback: true,
        },
      },
    });

    const resolvedAllAges = resolveEnhancedGenerationForTrack(dual, 'all_ages');
    const resolvedR18 = resolveEnhancedGenerationForTrack(dual, 'adult_only');
    expect(resolvedAllAges.executionMode).toBe('tvd');
    expect(resolvedAllAges.r18TagDirectTrigger).toBe(false);
    expect(resolvedAllAges.postGenerationTagging).toBe(false);
    expect(resolvedR18.executionMode).toBe('tagged-direct');
    expect(resolvedR18.r18TagDirectTrigger).toBe(true);
    expect(resolvedR18.postGenerationTagging).toBe(true);
    // Shared model slots are mirrored identically onto both resolved tracks.
    expect(resolvedAllAges.directModel).toEqual({ keyId: 'unc', modelId: 'hermes-3' });
    expect(resolvedR18.directModel).toEqual({ keyId: 'unc', modelId: 'hermes-3' });
    expect(resolvedAllAges.classifier).toEqual({ keyId: 'dec', modelId: 'cls-1' });
    expect(resolvedR18.evaluator).toEqual({ keyId: 'dec', modelId: 'eval-1' });

    // Legacy config without `tracks`: inherits active rules & executionMode cleanly; all_ages never enables r18TagDirectTrigger.
    const legacyArmed = enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      sexAuto: { enabled: true, threshold: 'S3' },
      violenceAuto: { enabled: false, threshold: 'V2' },
      executionMode: 'tagged-direct',
      r18TagDirectTrigger: true,
      postGenerationTagging: true,
      safetyRefusalFallback: false,
      directModel: { keyId: 'unc', modelId: 'hermes-3' },
      classifier: { keyId: 'dec', modelId: 'cls-1' },
    });
    expect(resolveEnhancedGenerationForTrack(legacyArmed, 'all_ages')).toMatchObject({
      manualEnabled: true,
      sexAuto: { enabled: true, threshold: 'S3' },
      violenceAuto: { enabled: false, threshold: 'V2' },
      executionMode: 'tagged-direct',
      r18TagDirectTrigger: false,
      postGenerationTagging: true,
      safetyRefusalFallback: false,
    });
    expect(resolveEnhancedGenerationForTrack(legacyArmed, 'r18')).toMatchObject({
      manualEnabled: true,
      r18TagDirectTrigger: true,
      executionMode: 'tagged-direct',
      postGenerationTagging: true,
      safetyRefusalFallback: false,
    });

    // Legacy unarmed auto-bound config (e.g. H2O / OpenRouter 3-bind) keeps all_ages postGenerationTagging=false.
    const legacyAutoBound = enhancedGenerationConfigSchema.parse({
      classifier: { keyId: 'dec', modelId: 'cls-1' },
      evaluator: { keyId: 'dec', modelId: 'eval-1' },
    });
    expect(
      resolveEnhancedGenerationForTrack(legacyAutoBound, 'all_ages').postGenerationTagging,
    ).toBe(false);
    expect(resolveEnhancedGenerationForTrack(legacyAutoBound, 'r18').postGenerationTagging).toBe(
      true,
    );

    // Cross-track validation: R18 armed in tagged-direct with directModel passes without evaluator while all_ages is unarmed TVD.
    const keys = [
      {
        id: 'unc',
        providerTag: 'unmoderated' as const,
        models: [{ id: 'hermes-3', enabled: true, capability: 'text' }],
      },
      {
        id: 'dec',
        decision: { backend: 'google-decisions' },
        models: [{ id: 'cls-1', enabled: true, capability: 'decision' }],
      },
    ];
    const r18DirectArmedNoEval = enhancedGenerationConfigSchema.parse({
      directModel: { keyId: 'unc', modelId: 'hermes-3' },
      tracks: {
        allAges: { ...DEFAULT_ALL_AGES_TRACK_POLICY, executionMode: 'tvd', manualEnabled: false },
        r18: { ...DEFAULT_R18_TRACK_POLICY, executionMode: 'tagged-direct', manualEnabled: true },
      },
    });
    expect(enhancedGenerationConfigIssues(r18DirectArmedNoEval, keys)).toEqual([]);

    // Enabling all_ages TVD manual mode without evaluator must flag evaluator required.
    const allAgesTvdArmedNoEval = enhancedGenerationConfigSchema.parse({
      directModel: { keyId: 'unc', modelId: 'hermes-3' },
      tracks: {
        allAges: { ...DEFAULT_ALL_AGES_TRACK_POLICY, executionMode: 'tvd', manualEnabled: true },
        r18: { ...DEFAULT_R18_TRACK_POLICY, executionMode: 'tagged-direct', manualEnabled: true },
      },
    });
    expect(enhancedGenerationConfigIssues(allAgesTvdArmedNoEval, keys)).toContain(
      'evaluator: required while enhanced generation is armed',
    );

    // Refusal ladder contracts: refusalSameModelRetries clamping, track passthrough, and L3 SSoT default
    expect(resolveEnhancedGenerationForTrack(dual, 'all_ages').refusalSameModelRetries).toBe(1);
    const customRetries = enhancedGenerationConfigSchema.parse({
      directModel: { keyId: 'unc', modelId: 'hermes-3' },
      tracks: {
        allAges: { ...DEFAULT_ALL_AGES_TRACK_POLICY, refusalSameModelRetries: 0 },
        r18: { ...DEFAULT_R18_TRACK_POLICY, refusalSameModelRetries: 2 },
      },
    });
    expect(
      resolveEnhancedGenerationForTrack(customRetries, 'all_ages').refusalSameModelRetries,
    ).toBe(0);
    expect(resolveEnhancedGenerationForTrack(customRetries, 'r18').refusalSameModelRetries).toBe(2);
    expect(enhancedGenerationConfigSchema.safeParse({ refusalSameModelRetries: 3 }).success).toBe(
      false,
    );
    expect(
      resolveEffectiveTavernEscalationFallback(
        enhancedGenerationConfigSchema.parse({
          directModel: { keyId: 'unc', modelId: 'hermes-3' },
        }),
      ),
    ).toBe('tagged-direct');
    expect(
      resolveEffectiveTavernEscalationFallback(
        enhancedGenerationConfigSchema.parse({
          evaluator: { keyId: 'dec', modelId: 'eval-1' },
        }),
      ),
    ).toBe('none');
    expect(
      resolveEffectiveTavernEscalationFallback(
        enhancedGenerationConfigSchema.parse({
          tavernEscalationFallback: 'none',
          directModel: { keyId: 'unc', modelId: 'hermes-3' },
        }),
      ),
    ).toBe('none');
    expect(MODEL_RETRY_REASON_CODES).toContain('refusal-l1-same-model');
    expect(MODEL_RETRY_REASON_CODES).toContain('refusal-l2-tavern-preset');
    expect(MODEL_RETRY_REASON_CODES).toContain('refusal-l3-fallback-model');
    expect(MODEL_RETRY_REASON_CODES).toContain('refusal-turn-rollback');
  });
});

describe('content rating provenance contracts', () => {
  it('binds exact source identity, hash/revision, coverage, rubric and model', () => {
    const obs = observation();
    expect(isCurrentContentRating(obs, obs)).toBe(true);
    for (const changed of [
      { ...obs, source: { ...source, sourceId: 'chapter-2' } },
      { ...obs, source: { ...source, revision: 'r2' } },
      { ...obs, source: { ...source, contentHash: 'b'.repeat(64) } },
      { ...obs, model: { ...model, keyId: 'other-account' } },
      { ...obs, coverage: { ...coverage, scopeId: 'different-scope' } },
      { ...obs, rubricVersion: 'v2' },
      { ...obs, adapterVersion: '2' },
    ])
      expect(isCurrentContentRating(obs, changed)).toBe(false);
  });
  it('rejects missing provenance, fabricated full coverage and evidence outside the actual source', () => {
    const obs = observation();
    expect(
      contentRatingObservationSchema.safeParse({
        ...obs,
        source: { ...source, revision: undefined, clock: undefined },
      }).success,
    ).toBe(false);
    expect(
      contentRatingObservationSchema.safeParse({
        ...obs,
        coverage: { ...coverage, ranges: [{ start: 0, end: 5 }] },
      }).success,
    ).toBe(false);
    expect(
      contentRatingObservationSchema.safeParse({
        ...obs,
        evidence: [{ start: 9, end: 11, descriptor: 'x' }],
      }).success,
    ).toBe(false);
    const requested = requestedContentRatingSchema.parse({
      maxSex: 'S2',
      maxViolence: 'V1',
      rubricVersion: 'closure-content-v1',
      originalConstraint: 'PG-13; preserve all other requirements',
    });
    expect(requested.maxSex).toBe('S2');
    expect(observation().status === 'current' && 'levels' in observation()).toBe(true);
  });
});

describe('external decision boundary', () => {
  it('binds dedicated backends and validates a complete response without inventing usage counters', () => {
    const parsed = parseDecisionResult(result(), request);
    expect(parsed.usage).toEqual({ measurement: 'actual', inputTokens: 20, decisions: 3 });
    expect(
      decisionConnectionSchema.safeParse({
        backend: 'llama-systemone',
        endpoint: 'https://remote.test',
      }).success,
    ).toBe(false);
    expect(
      decisionConnectionSchema.safeParse({
        backend: 'google-decisions',
        endpoint: 'http://remote.test',
      }).success,
    ).toBe(false);
    expect(
      decisionConnectionSchema.safeParse({
        backend: 'semif',
        executable: 'python',
        modelPath: 'models/test',
      }).success,
    ).toBe(true);
    const key = {
      id: 'local',
      name: 'Protected local server',
      protocol: 'openai-compatible',
      apiKey: 'synthetic-local-key',
      decision: { backend: 'llama-systemone', endpoint: 'http://127.0.0.1:8099/v1/systemone' },
      models: [{ id: 'd1', alias: 'd1', capability: 'decision', enabled: true }],
    };
    expect(modelConfigSchema.safeParse({ keys: [key] }).success).toBe(true);
    expect(modelConfigSchema.safeParse({ keys: [{ ...key, decision: undefined }] }).success).toBe(
      false,
    );
    expect(
      modelConfigSchema.safeParse({
        keys: [
          { ...key, models: [{ ...key.models[0], extraBody: { backend: 'llama-systemone' } }] },
        ],
      }).success,
    ).toBe(false);
  });
  it.each([
    ['missing question', () => ({ ...result(), answers: result().answers.slice(1) })],
    [
      'duplicate ID',
      () => ({
        ...result(),
        answers: [result().answers[0], result().answers[0], result().answers[2]],
      }),
    ],
    [
      'unexpected choice',
      () => ({
        ...result(),
        answers: [{ ...result().answers[0], value: 'S9' }, ...result().answers.slice(1)],
      }),
    ],
    [
      'invalid probability',
      () => ({
        ...result(),
        answers: [
          {
            ...result().answers[0],
            distribution: [
              { choice: 'S0', probability: -1 },
              { choice: 'S4', probability: 2 },
            ],
          },
          ...result().answers.slice(1),
        ],
      }),
    ],
    [
      'incomplete distribution',
      () => ({
        ...result(),
        answers: [
          {
            ...result().answers[0],
            distribution: [
              { choice: 'S0', probability: 0.1 },
              { choice: 'S4', probability: 0.2 },
            ],
          },
          ...result().answers.slice(1),
        ],
      }),
    ],
    ['wrong account', () => ({ ...result(), model: { ...model, keyId: 'other' } })],
    ['wrong backend', () => ({ ...result(), backend: 'liquid-systemone' })],
    [
      'wrong score range',
      () => ({
        ...result(),
        answers: [...result().answers.slice(0, 2), { id: 'score', type: 'score', value: 2 }],
      }),
    ],
  ])('rejects %s', (_label, malformed) =>
    expect(() => parseDecisionResult(malformed(), request)).toThrow(),
  );
  it('rejects duplicate request questions and mismatched ordered score criteria', () => {
    expect(
      decisionRequestSchema.safeParse({
        ...request,
        questions: [request.questions[0], request.questions[0]],
      }).success,
    ).toBe(false);
    expect(
      decisionRequestSchema.safeParse({
        ...request,
        questions: [{ ...request.questions[2], criteria: ['a', 'b', 'c'] }],
      }).success,
    ).toBe(false);
  });
});

describe('mixed-unit price contract', () => {
  const pricing = {
    currency: 'USD',
    components: [
      { unit: 'input-tokens' as const, per: 1_000_000, amount: 0.1 },
      { unit: 'requests' as const, per: 1, amount: 0.02 },
      { unit: 'decisions' as const, per: 1, amount: 0.01 },
    ],
  };
  it('sums tokens, requests and decisions while keeping actual counts distinct from estimated money', () => {
    expect(pricingSchema.parse(pricing)).toEqual(pricing);
    const cost = estimateBillableUsageCost(
      { measurement: 'actual', inputTokens: 1_000_000, requests: 2, decisions: 3 },
      pricing,
    );
    expect(cost).toMatchObject({
      kind: 'estimate',
      currency: 'USD',
      usageMeasurement: 'actual',
      complete: true,
    });
    expect(cost.amount).toBeCloseTo(0.17);
  });
  it('preserves unknown counters instead of zero and rejects malformed prices/counts', () => {
    const cost = estimateBillableUsageCost({ measurement: 'estimated', requests: 2 }, pricing);
    expect(cost).toMatchObject({
      complete: false,
      knownSubtotal: 0.04,
      missingUnits: ['input-tokens', 'decisions'],
    });
    expect(cost).not.toHaveProperty('amount');
    expect(
      estimateBillableUsageCost(
        { measurement: 'actual', inputTokens: 0, requests: 0, decisions: 0 },
        pricing,
      ).amount,
    ).toBe(0);
    expect(pricingSchema.safeParse({ ...pricing, currency: undefined }).success).toBe(false);
    expect(pricingSchema.safeParse({ ...pricing, inputPerMillion: 1 }).success).toBe(false);
    expect(
      pricingSchema.safeParse({
        ...pricing,
        components: [pricing.components[0], pricing.components[0]],
      }).success,
    ).toBe(false);
    expect(billableUsageSchema.safeParse({ measurement: 'actual', requests: -1 }).success).toBe(
      false,
    );
    expect(billableUsageSchema.safeParse({ measurement: 'actual', decisions: 1.5 }).success).toBe(
      false,
    );
  });
});
