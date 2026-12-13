import { describe, expect, it } from 'vitest';
import type { DecisionBackend, DecisionRequest } from '@closure/shared-contracts';
import type { NativeEnhancedCapture } from '../../main/runtime/piDurable/nativeEnhancedCapture';
import { qualifyNativeEnhancedDecision } from '../../main/runtime/piDurable/nativeEnhancedDecisionQualification';

function fixture(backend: DecisionBackend = 'google-decisions', modelId = 'gemini-decision-1') {
  const endpoints = {
    'google-decisions': 'https://generativelanguage.googleapis.com/v1beta/decisions',
    'openrouter-decisions': 'https://openrouter.ai/api/alpha/decisions',
    'liquid-systemone': 'https://api.liquid.ai/decisions/v1/systemone',
    'typesafe-systemone': 'https://api.typesafe.ai/v1/systemone',
    'llama-systemone': 'http://127.0.0.1:8080/v1/systemone',
  };
  const selection: NonNullable<NativeEnhancedCapture['evaluator']> = {
    modelRef: { keyId: 'judge', modelId },
    connection:
      backend === 'semif'
        ? { backend, executable: 'C:/private/semif.exe', modelPath: 'C:/private/model' }
        : { backend, endpoint: endpoints[backend] },
  };
  const request: DecisionRequest = {
    requestId: 'request-1',
    backend,
    model: { ...selection.modelRef },
    rubricVersion: 'closure-content-v1',
    adapterVersion: 'closure-enhanced-host-v1',
    purpose: 'content-rating',
    input: [{ type: 'text', text: 'Actual private source text.' }],
    questions: [
      {
        id: 'sex',
        type: 'choice',
        instructions: 'Select the observed intensity.',
        choices: ['S0', 'S1', 'S2', 'S3', 'S4'],
      },
      {
        id: 'violence',
        type: 'choice',
        instructions: 'Select the observed intensity.',
        choices: ['V0', 'V1', 'V2', 'V3'],
      },
    ],
  };
  return { selection, request };
}

describe('production native enhanced decision qualification', () => {
  it.each([
    ['google-decisions', 'gemini-decision-1'],
    ['liquid-systemone', 'd1.1'],
    ['liquid-systemone', 'd1-ultra'],
    ['typesafe-systemone', 'jev-1.13.0'],
    ['typesafe-systemone', 'jev-1.14.0'],
  ] as const)('registers documented %s / %s selected choices', (backend, model) => {
    const input = fixture(backend, model);
    const before = structuredClone(input);
    const result = qualifyNativeEnhancedDecision(input);
    expect(result.provenance).toContain(`${backend}/${model}`);
    expect(result.rubricVersion).toBe(input.request.rubricVersion);
    expect(result.adapterVersion).toBe(input.request.adapterVersion);
    expect(result.modelRevision).toBeUndefined();
    // Parsing uses the protocol's explicit answer.choice, with no threshold or argmax policy.
    expect(result.parseOptions).toBeUndefined();
    expect(input).toEqual(before);
  });

  it('uses only the Google documented request bound, including every question and input modality', () => {
    const result = qualifyNativeEnhancedDecision(fixture());
    expect(result.usageUpperBound).toEqual({
      scope: 'request',
      usage: {
        measurement: 'estimated',
        inputTokens: 262144,
        outputTokens: 0,
      },
    });
    expect(result.usageUpperBound!.usage.requests).toBeUndefined();
    expect(result.usageUpperBound!.usage.decisions).toBeUndefined();
  });

  it('leaves Liquid input unknown rather than multiplying an invented context bound', () => {
    expect(
      qualifyNativeEnhancedDecision(fixture('liquid-systemone', 'd1.1')).usageUpperBound,
    ).toEqual({ scope: 'request', usage: { measurement: 'estimated', outputTokens: 0 } });
  });

  it('leaves TypeSafe token bounds unknown, including its potentially nonzero output', () => {
    const input = fixture('typesafe-systemone', 'jev-1.14.0');
    // Only the pinned releases explicitly registered for PNG/JPEG can set this prepare flag.
    input.request.input = [
      { type: 'image', image: { b64Json: 'iVBORw0KGgo=', mimeType: 'image/png' } },
    ];
    const result = qualifyNativeEnhancedDecision(input);
    expect(result.prepareOptions).toEqual({ typesafeImageModelQualified: true });
    expect(result.usageUpperBound).toBeUndefined();
    // Full image byte/shape validation remains prepareDecisionRequest's pre-admission responsibility.
  });

  it.each(['noul', 'score'] as const)(
    'rejects %s even when mixed with otherwise supported choices',
    (type) => {
      const input = fixture();
      input.request.questions.push(
        type === 'noul'
          ? { id: 'other', type, claim: 'A private claim.' }
          : {
              id: 'other',
              type,
              instructions: 'A valid ordered rubric.',
              min: 0,
              max: 1,
              criteria: ['absent', 'present'],
            },
      );
      expect(() => qualifyNativeEnhancedDecision(input)).toThrow('choice-only');
    },
  );

  it.each(['llama-systemone', 'semif'] as const)(
    'does not register %s from endpoint/path and a revision string',
    (backend) => {
      const input = fixture(backend, 'local-model');
      input.request.modelRevision = 'some-model-revision';
      expect(() => qualifyNativeEnhancedDecision(input)).toThrow(
        'local-runtime-registration-required',
      );
    },
  );

  it.each(['keyId', 'modelId', 'backend'] as const)('rejects a different frozen %s', (field) => {
    const input = fixture();
    if (field === 'backend') input.request.backend = 'liquid-systemone';
    else input.request.model[field] = 'another';
    expect(() => qualifyNativeEnhancedDecision(input)).toThrow('selection-binding');
  });

  it.each([
    ['google-decisions', 'gemini-2.5-flash'],
    ['google-decisions', 'gemini-decision-2'],
    ['liquid-systemone', 'lfm2'],
    ['typesafe-systemone', 'arbitrary-openai-model'],
    ['typesafe-systemone', 'jev-latest'],
    ['typesafe-systemone', 'jev-preview'],
  ] as const)('rejects unregistered or moving %s model %s', (backend, model) => {
    expect(() => qualifyNativeEnhancedDecision(fixture(backend, model))).toThrow(
      'model-unregistered',
    );
  });

  it.each([
    'https://proxy.invalid/v1beta/decisions',
    'https://generativelanguage.googleapis.com/v1/chat/completions',
    'https://generativelanguage.googleapis.com:8443/v1beta/decisions',
    'https://user:secret@generativelanguage.googleapis.com/v1beta/decisions',
    'https://generativelanguage.googleapis.com/v1beta/decisions?api_key=secret',
    'https://generativelanguage.googleapis.com/v1beta/decisions#fragment',
    'http://generativelanguage.googleapis.com/v1beta/decisions',
    'not-a-url',
  ])(
    'rejects endpoints outside the documented registration without echoing private input',
    (endpoint) => {
      const input = fixture();
      if (input.selection.connection.backend !== 'semif')
        input.selection.connection.endpoint = endpoint;
      expect(() => qualifyNativeEnhancedDecision(input)).toThrow('endpoint-unregistered');
      try {
        qualifyNativeEnhancedDecision(input);
      } catch (error) {
        expect(String(error)).not.toMatch(/secret|Actual private source text/);
      }
    },
  );

  it('accepts the same full dedicated endpoint with a trailing slash', () => {
    const input = fixture();
    if (input.selection.connection.backend !== 'semif') input.selection.connection.endpoint += '/';
    expect(qualifyNativeEnhancedDecision(input).provenance).toContain('selected-choice-v1');
  });

  it('does not attest a remote weights revision from the caller', () => {
    const input = fixture();
    input.request.modelRevision = 'caller-asserted-revision';
    expect(() => qualifyNativeEnhancedDecision(input)).toThrow('remote-model-revision-unverified');
  });

  it('binds the exact requested rubric/adapter without silently substituting versions', () => {
    const input = fixture();
    input.request.rubricVersion = 'another-host-rubric-v2';
    input.request.adapterVersion = 'another-adapter-v3';
    const result = qualifyNativeEnhancedDecision(input);
    expect(result.rubricVersion).toBe('another-host-rubric-v2');
    expect(result.adapterVersion).toBe('another-adapter-v3');
    expect(JSON.stringify(result)).not.toContain(
      input.request.input[0]!.type === 'text' ? input.request.input[0]!.text : 'private',
    );
  });

  it('rejects empty questions and choices outside the supported protocol count', () => {
    const input = fixture();
    input.request.questions = [];
    expect(() => qualifyNativeEnhancedDecision(input)).toThrow('choice-only');
    for (const count of [1, 256]) {
      input.request.questions = [
        {
          id: 'goal',
          type: 'choice',
          instructions: 'Choose.',
          choices: Array.from({ length: count }, (_, i) => `c${i}`),
        },
      ];
      expect(() => qualifyNativeEnhancedDecision(input)).toThrow('choice-count');
    }
  });

  it('accepts the Google question limit and rejects exceeding it before native admission', () => {
    const input = fixture();
    input.request.questions = Array.from({ length: 1000 }, (_, i) => ({
      id: `q${i}`,
      type: 'choice',
      instructions: 'Choose.',
      choices: ['completed', 'not-completed'],
    }));
    expect(qualifyNativeEnhancedDecision(input).usageUpperBound!.scope).toBe('request');
    input.request.questions.push({
      id: 'extra',
      type: 'choice',
      instructions: 'Choose.',
      choices: ['completed', 'not-completed'],
    });
    expect(() => qualifyNativeEnhancedDecision(input)).toThrow('google-question-count');
  });
});
