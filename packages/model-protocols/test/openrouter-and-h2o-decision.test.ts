import { describe, expect, it } from 'vitest';
import {
  MANAGED_LOCAL_DECISION_KEY_ID,
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  decisionPurposeSchema,
  type DecisionQuestion,
  type DecisionRequest,
} from '@closure/shared-contracts';
import {
  LLAMA_DECISION_SOURCE_REVISION,
  parseDecisionResponse,
  parseDecisionUsage,
  prepareDecisionRequest,
  type DecisionKey,
} from '../src/decision';

const PNG_PART = {
  type: 'image' as const,
  image: {
    mimeType: 'image/jpeg', // Deliberately mismatched to assert byte-sniffing to image/png
    b64Json:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ZkAAAAASUVORK5CYII=',
  },
};

const noulQuestion: DecisionQuestion = {
  id: 'grounded',
  type: 'noul',
  claim: 'The excerpt directly supports the world-state claim.',
};

const choiceQuestion: DecisionQuestion = {
  id: 'triage',
  type: 'choice',
  instructions: 'Classify retrieval relevance.',
  choices: ['relevant', 'marginal', 'irrelevant'],
};

const scoreQuestionWithInlineCriteria: DecisionQuestion = {
  id: 'sex_level',
  type: 'score',
  instructions: 'Rate adult content level.',
  min: 0,
  max: 2,
  criteria: ['S0 clean', 'S1 mild romance', 'S2 explicit'],
};

const openRouterKey: DecisionKey = {
  id: 'openrouter-decisions-oauth',
  protocol: 'openai-compatible',
  apiKey: 'sk-or-v1-test-token',
  decision: {
    backend: 'openrouter-decisions',
    endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  },
};

function makeOpenRouterRequest(
  questions: DecisionQuestion[] = [noulQuestion],
  purpose: DecisionRequest['purpose'] = 'lint-classify',
): DecisionRequest {
  return {
    requestId: 'or-req-1',
    backend: 'openrouter-decisions',
    purpose,
    model: { keyId: openRouterKey.id, modelId: 'openrouter/free' },
    rubricVersion: 'closure-content-v1',
    adapterVersion: 'adapter-1',
    input: [{ type: 'text', text: '北境的风雪在铁轨尽头骤然停歇。' }],
    questions: structuredClone(questions),
  };
}

describe('openrouter-decisions request preparation & response parsing', () => {
  it('prepares POST request with Bearer auth, OpenRouter attribution headers, text + base64 image input, and inline score criteria', () => {
    const req = makeOpenRouterRequest(
      [noulQuestion, choiceQuestion, scoreQuestionWithInlineCriteria],
      'vision-triage',
    );
    req.input.push(PNG_PART);

    const prepared = prepareDecisionRequest(req, openRouterKey);
    expect(prepared).toMatchObject({
      transport: 'http',
      method: 'POST',
      url: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sk-or-v1-test-token',
        'HTTP-Referer': 'https://closure.studio',
        'X-Title': 'Closure Studio',
      },
      body: {
        model: 'openrouter/free',
        input: [
          { type: 'text', text: '北境的风雪在铁轨尽头骤然停歇。' },
          { type: 'image', data: PNG_PART.image.b64Json, mime_type: 'image/png' },
        ],
        questions: {
          grounded: { type: 'noul', instructions: noulQuestion.claim },
          triage: {
            type: 'choice',
            instructions: choiceQuestion.instructions,
            criteria: {
              relevant: 'relevant',
              marginal: 'marginal',
              irrelevant: 'irrelevant',
            },
          },
          sex_level: {
            type: 'score',
            instructions: scoreQuestionWithInlineCriteria.instructions,
            criteria: ['S0 clean', 'S1 mild romance', 'S2 explicit'],
          },
        },
      },
      billing: {
        httpCalls: 1,
        questionCount: 3,
        inputAccounting: 'unknown',
        upperBound: { measurement: 'estimated', decisions: 3 },
      },
    });
    if (prepared.transport !== 'http') throw new Error('expected http');
    expect(prepared.body).not.toHaveProperty('state');
  });

  it('rejects chat endpoints, missing API keys, and non-HTTPS endpoints on openrouter-decisions', () => {
    expect(() =>
      prepareDecisionRequest(makeOpenRouterRequest(), {
        ...openRouterKey,
        decision: {
          backend: 'openrouter-decisions',
          endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        },
      }),
    ).toThrow('endpoint-path');

    expect(() =>
      prepareDecisionRequest(makeOpenRouterRequest(), {
        ...openRouterKey,
        apiKey: '',
      }),
    ).toThrow('api-key-required');

    expect(() =>
      prepareDecisionRequest(makeOpenRouterRequest(), {
        ...openRouterKey,
        decision: {
          backend: 'openrouter-decisions',
          endpoint: 'http://openrouter.ai/api/alpha/decisions',
        },
      }),
    ).toThrow();
  });

  it('parses answers in array form with normalized choice distributions and prompt_tokens/completion_tokens usage', () => {
    const prepared = prepareDecisionRequest(
      makeOpenRouterRequest([noulQuestion, choiceQuestion, scoreQuestionWithInlineCriteria]),
      openRouterKey,
    );

    const parsed = parseDecisionResponse(
      prepared,
      {
        model: 'qwen/qwen3-8b:free',
        answers: [
          { id: 'grounded', type: 'noul', probability: 0.82 },
          {
            id: 'triage',
            type: 'choice',
            value: 'relevant',
            // Unrounded 3-decimal weights summing to 0.999 -> normalized to sum = 1.0
            probabilities: { relevant: 0.333, marginal: 0.333, irrelevant: 0.333 },
          },
          {
            id: 'sex_level',
            type: 'score',
            value: 1.5,
            probabilities: { '0': 0.1, '1': 0.3, '2': 0.6 },
          },
        ],
        usage: {
          prompt_tokens: 240,
          completion_tokens: 18,
          total_tokens: 258,
        },
      },
      { resolveNoul: (p) => p >= 0.5 },
    );

    expect(parsed.result.answers).toHaveLength(3);
    expect(parsed.result.answers[0]).toEqual({
      id: 'grounded',
      type: 'noul',
      value: true,
      probability: 0.82,
    });
    const choiceAnswer = parsed.result.answers[1];
    expect(choiceAnswer?.type).toBe('choice');
    if (choiceAnswer?.type === 'choice') {
      expect(choiceAnswer.value).toBe('relevant');
      const sum = choiceAnswer.distribution!.reduce((acc, item) => acc + item.probability, 0);
      expect(sum).toBeCloseTo(1, 10);
    }
    expect(parsed.result.answers[2]).toEqual({
      id: 'sex_level',
      type: 'score',
      value: 1.5,
    });
    expect(parsed.result.usage).toEqual({
      measurement: 'actual',
      inputTokens: 240,
      outputTokens: 18,
    });
    expect(parsed.audit.providerModel).toBe('qwen/qwen3-8b:free');
    expect(parsed.audit.providerAnswers).toHaveProperty('grounded');
    expect(parsed.audit.providerAnswers).toHaveProperty('triage');
  });

  it('parses answers in key-value map form, distribution arrays, boolean noul fallback, and input_tokens/output_tokens settlement', () => {
    const prepared = prepareDecisionRequest(
      makeOpenRouterRequest([noulQuestion, choiceQuestion]),
      openRouterKey,
    );

    const parsed = parseDecisionResponse(prepared, {
      answers: {
        grounded: { type: 'noul', value: false, noul: 0.12 },
        triage: {
          type: 'choice',
          choice: 'marginal',
          distribution: [
            { choice: 'irrelevant', probability: 1 },
            { choice: 'marginal', probability: 2 },
            { choice: 'relevant', probability: 1 },
          ],
        },
      },
      usage: { input_tokens: 95, output_tokens: 5 },
    });

    expect(parsed.result.answers[0]).toEqual({
      id: 'grounded',
      type: 'noul',
      value: false,
      probability: 0.12,
    });
    expect(parsed.result.answers[1]).toEqual({
      id: 'triage',
      type: 'choice',
      value: 'marginal',
      distribution: [
        { choice: 'relevant', probability: 0.25 },
        { choice: 'marginal', probability: 0.5 },
        { choice: 'irrelevant', probability: 0.25 },
      ],
    });
    expect(parsed.result.usage).toEqual({
      measurement: 'actual',
      inputTokens: 95,
      outputTokens: 5,
    });

    // Settlement reads prompt_tokens/completion_tokens even when answers fail validation
    const malformedBody = {
      answers: [],
      usage: { prompt_tokens: 64, completion_tokens: 4 },
    };
    expect(() => parseDecisionResponse(prepared, malformedBody)).toThrow('question-set');
    expect(parseDecisionUsage('openrouter-decisions', malformedBody)).toEqual({
      measurement: 'actual',
      inputTokens: 64,
      outputTokens: 4,
    });
  });

  it('rejects negative/zero-sum distributions, provider errors, and conflicting token counters', () => {
    const preparedChoice = prepareDecisionRequest(
      makeOpenRouterRequest([choiceQuestion]),
      openRouterKey,
    );
    expect(() =>
      parseDecisionResponse(preparedChoice, {
        answers: [
          {
            id: 'triage',
            type: 'choice',
            choice: 'relevant',
            probabilities: { relevant: 0, marginal: 0, irrelevant: 0 },
          },
        ],
      }),
    ).toThrow('distribution-sum');
    expect(() =>
      parseDecisionResponse(preparedChoice, {
        answers: [
          {
            id: 'triage',
            type: 'choice',
            choice: 'relevant',
            probabilities: { relevant: -0.2, marginal: 0.6, irrelevant: 0.6 },
          },
        ],
      }),
    ).toThrow('probability');
    expect(() =>
      parseDecisionResponse(preparedChoice, {
        error: { message: 'upstream rate limit' },
      }),
    ).toThrow('provider-error');
    expect(() =>
      parseDecisionResponse(preparedChoice, {
        answers: [{ id: 'triage', type: 'choice', choice: 'relevant' }],
        usage: { input_tokens: 10, prompt_tokens: 12 },
      }),
    ).toThrow('usage-counter');
  });
});

describe('llama-systemone compatibility with local H2O-Lightning-4B-Q4_K_M', () => {
  it.each(decisionPurposeSchema.options)(
    'prepares and parses local H2O-Lightning-4B-Q4_K_M requests for purpose %s',
    (purpose) => {
      const localKey: DecisionKey = {
        id: MANAGED_LOCAL_DECISION_KEY_ID,
        protocol: 'openai-compatible',
        decision: {
          backend: 'llama-systemone',
          endpoint: 'http://127.0.0.1:18080/v1/systemone',
        },
      };
      const req: DecisionRequest = {
        requestId: `h2o-${purpose}`,
        backend: 'llama-systemone',
        purpose,
        model: {
          keyId: MANAGED_LOCAL_DECISION_KEY_ID,
          modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        },
        rubricVersion: 'closure-content-v1',
        adapterVersion: 'adapter-1',
        input: [{ type: 'text', text: '测试文本段落。' }],
        questions: [noulQuestion, choiceQuestion],
      };

      const prepared = prepareDecisionRequest(req, localKey, {
        llama: {
          modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
          serverRevision: LLAMA_DECISION_SOURCE_REVISION,
          questionTypes: ['noul', 'choice', 'score'],
          maxChoices: 255,
        },
      });
      expect(prepared.transport).toBe('http');
      if (prepared.transport !== 'http') throw new Error('expected http');
      expect(prepared.headers).toEqual({ 'Content-Type': 'application/json' });
      expect(prepared.body.model).toBe('H2O-Lightning-4B-Q4_K_M');

      const parsed = parseDecisionResponse(
        prepared,
        {
          model: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
          answers: {
            grounded: { type: 'noul', noul: 0.91 },
            triage: {
              type: 'choice',
              choice: 'relevant',
              probabilities: { relevant: 0.8, marginal: 0.15, irrelevant: 0.05 },
            },
          },
          usage: { input_tokens: 42, output_tokens: 0 },
        },
        { resolveNoul: (p) => p >= 0.5 },
      );
      expect(parsed.result.model.modelId).toBe(RECOMMENDED_LOCAL_DECISION_MODEL_ID);
      expect(parsed.result.answers[0]).toEqual({
        id: 'grounded',
        type: 'noul',
        value: true,
        probability: 0.91,
      });
      expect(parsed.result.usage).toEqual({
        measurement: 'actual',
        inputTokens: 42,
        outputTokens: 0,
      });
    },
  );
});
