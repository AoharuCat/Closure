import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DecisionBackend, DecisionQuestion, DecisionRequest } from '@closure/shared-contracts';
import {
  prepareDecisionRequest,
  parseDecisionResponse,
  parseDecisionUsage,
  LLAMA_DECISION_SOURCE_REVISION,
  SEMIF_SOURCE_REVISION,
  type DecisionKey,
  type DecisionPrepareOptions,
  type PreparedSemifJob,
} from '../src/decision';

// Wire shapes checked 2026-11-13 against these primary sources, not a mock chat API:
// https://aistudio.google.com/docs/decisions-api (REST / questions / input / usage)
// https://docs.liquid.ai/lfm/models/d1 (systemone / images / per-question accounting)
// https://docs.typesafe.ai/api/system-one (assets / capability headers / usage)
// ggml-org/llama.cpp@3ba1ce0e28d991800e1585b7d3533f77213939d6 tools/server/{README.md,server-decision.cpp}
// TheoLeeCJ/SemIf-OpenJev@23cf1f39fc9534fe81437200959b6dfc7106e45a src/semif_phase1/{cli.py,direct.py,core.py}
const endpoints = {
  'google-decisions': 'https://generativelanguage.googleapis.com/v1beta/decisions',
  'liquid-systemone': 'https://api.liquid.ai/decisions/v1/systemone',
  'typesafe-systemone': 'https://api.typesafe.ai/v1/systemone',
  'openrouter-decisions': 'https://openrouter.ai/api/alpha/decisions',
  'llama-systemone': 'http://127.0.0.1:8080/v1/systemone',
} as const;
const models = {
  'google-decisions': 'gemini-decision-1',
  'liquid-systemone': 'd1.1',
  'typesafe-systemone': 'jev-latest',
  'openrouter-decisions': 'openrouter/free',
  'llama-systemone': 'local-d1',
  semif: 'local-qwen',
};
const noul: DecisionQuestion = {
  id: 'q',
  type: 'noul',
  claim: 'Does the evidence support the claim?',
};
const choice: DecisionQuestion = {
  id: 'topic',
  type: 'choice',
  instructions: 'Classify the topic.',
  choices: ['billing', 'shipping'],
};
const score: DecisionQuestion = {
  id: 'severity',
  type: 'score',
  instructions: 'Rate severity.',
  min: 0,
  max: 2,
};
const png = {
  type: 'image' as const,
  image: {
    mimeType: 'image/png',
    b64Json:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ZkAAAAASUVORK5CYII=',
  },
};
const llama: NonNullable<DecisionPrepareOptions['llama']> = {
  modelId: 'local-d1',
  serverRevision: LLAMA_DECISION_SOURCE_REVISION,
  questionTypes: ['noul', 'choice', 'score'],
  maxChoices: 255,
};
function request(
  backend: DecisionBackend = 'google-decisions',
  questions: DecisionQuestion[] = [noul],
): DecisionRequest {
  return {
    requestId: 'request-1',
    backend,
    purpose: 'assertion-check',
    model: { keyId: 'k', modelId: models[backend] },
    rubricVersion: 'rubric-1',
    adapterVersion: 'adapter-1',
    input: [{ type: 'text', text: 'The supplied evidence.' }],
    questions: structuredClone(questions),
  };
}
const SYNTHETIC_ROOT = path.join(path.parse(process.cwd()).root, 'synthetic');
const SEMIF_EXECUTABLE = path.join(SYNTHETIC_ROOT, 'semif-score.exe');
const SEMIF_MODEL_PATH = path.join(SYNTHETIC_ROOT, 'weights');
const SEMIF_INPUT_PATH = path.join(SYNTHETIC_ROOT, 'job', 'input.jsonl');
const SEMIF_OUTPUT_PATH = path.join(SYNTHETIC_ROOT, 'job', 'output.jsonl');
const SEMIF_IN_PATH = path.join(SYNTHETIC_ROOT, 'in');
const SEMIF_OUT_PATH = path.join(SYNTHETIC_ROOT, 'out');

function key(backend: DecisionBackend = 'google-decisions'): DecisionKey {
  return {
    id: 'k',
    protocol: 'openai-compatible',
    apiKey: backend === 'llama-systemone' || backend === 'semif' ? undefined : 'synthetic-key',
    decision:
      backend === 'semif'
        ? { backend, executable: SEMIF_EXECUTABLE, modelPath: SEMIF_MODEL_PATH }
        : { backend, endpoint: endpoints[backend] },
  };
}
const policy = { resolveNoul: () => false };
function body(p = 0.99) {
  return { answers: { q: { type: 'noul', noul: p } } };
}
function http(
  backend: Exclude<DecisionBackend, 'semif'> = 'google-decisions',
  questions: DecisionQuestion[] = [noul],
  options: DecisionPrepareOptions = {},
) {
  return prepareDecisionRequest(
    request(backend, questions),
    key(backend),
    backend === 'llama-systemone' ? { llama, ...options } : options,
  );
}

describe('decision dedicated wire preparation', () => {
  it('uses Google REST input/questions and x-goog-api-key, with matching answer IDs', () => {
    const prepared = http();
    expect(prepared).toMatchObject({
      transport: 'http',
      method: 'POST',
      url: endpoints['google-decisions'],
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'synthetic-key' },
      body: {
        model: 'gemini-decision-1',
        input: [{ type: 'text', text: 'The supplied evidence.' }],
        questions: { q: { type: 'noul', instructions: noul.claim } },
      },
    });
    if (prepared.transport !== 'http') throw Error('wrong fixture');
    expect(prepared.headers).not.toHaveProperty('Authorization');
    expect(prepared.body).not.toHaveProperty('state');
  });
  it.each(['liquid-systemone', 'typesafe-systemone'] as const)(
    'uses %s Bearer and state without Google fields',
    (backend) => {
      const prepared = http(backend);
      expect(prepared).toMatchObject({
        transport: 'http',
        url: endpoints[backend],
        headers: { Authorization: 'Bearer synthetic-key' },
        body: {
          model: models[backend],
          state: 'The supplied evidence.',
          questions: { q: { type: 'noul', instructions: noul.claim } },
        },
      });
      if (prepared.transport !== 'http') throw Error('wrong fixture');
      expect(prepared.body).not.toHaveProperty('input');
      expect(prepared.headers).not.toHaveProperty('x-goog-api-key');
    },
  );
  it('encodes actual choice criteria and explicit ordinal score levels', () => {
    const prepared = http('google-decisions', [choice, score], {
      scoreCriteria: { severity: ['low', 'medium', 'high'] },
    });
    expect(prepared).toMatchObject({
      body: {
        questions: {
          topic: {
            type: 'choice',
            instructions: choice.instructions,
            criteria: { billing: 'billing', shipping: 'shipping' },
          },
          severity: { type: 'score', criteria: ['low', 'medium', 'high'] },
        },
      },
    });
  });
  it.each([undefined, ['low'], ['low', 'high'], ['low', '', 'high']])(
    'rejects absent/incomplete score rubric %j',
    (levels) => {
      expect(() =>
        http('google-decisions', [score], {
          scoreCriteria: levels ? { severity: levels } : undefined,
        }),
      ).toThrow('score-ordinal-criteria-required');
    },
  );
  it('rejects arbitrary score bounds instead of inventing an affine scale', () => {
    expect(() =>
      http('google-decisions', [{ ...score, min: 1, max: 3 }], {
        scoreCriteria: { severity: ['low', 'medium', 'high'] },
      }),
    ).toThrow('score-ordinal');
  });
  it('rejects mismatched backend, key, protocol, missing connection and chat paths', () => {
    expect(() => prepareDecisionRequest(request(), key('liquid-systemone'))).toThrow(
      'connection-binding',
    );
    expect(() => prepareDecisionRequest(request(), { ...key(), id: 'other' })).toThrow(
      'connection-binding',
    );
    expect(() =>
      prepareDecisionRequest(request(), { ...key(), protocol: 'anthropic-compatible' }),
    ).toThrow('connection-binding');
    expect(() => prepareDecisionRequest(request(), { ...key(), decision: undefined })).toThrow();
    expect(() =>
      prepareDecisionRequest(request(), {
        ...key(),
        decision: {
          backend: 'google-decisions',
          endpoint: 'https://example.test/v1/chat/completions',
        },
      }),
    ).toThrow('endpoint-path');
  });
  it('rejects invalid auth and unsupported exact hosted models', () => {
    expect(() => prepareDecisionRequest(request(), { ...key(), apiKey: '' })).toThrow(
      'api-key-required',
    );
    expect(() =>
      prepareDecisionRequest(request(), { ...key(), apiKey: 'secret\r\nheader' }),
    ).toThrow('api-key-required');
    expect(() =>
      prepareDecisionRequest(
        { ...request(), model: { keyId: 'k', modelId: 'gemini-chat' } },
        key(),
      ),
    ).toThrow('google-model-unsupported');
    expect(() =>
      prepareDecisionRequest(
        { ...request('liquid-systemone'), model: { keyId: 'k', modelId: 'd1' } },
        key('liquid-systemone'),
      ),
    ).toThrow('liquid-model-unsupported');
  });
  it('rejects duplicate IDs and unsupported request variants before preparation', () => {
    expect(() => http('google-decisions', [noul, noul])).toThrow();
    expect(() =>
      http('google-decisions', [{ id: 'box', type: 'box' } as unknown as DecisionQuestion]),
    ).toThrow();
    expect(() =>
      prepareDecisionRequest(
        {
          ...request(),
          input: [{ type: 'audio', data: 'not-sent' }],
        } as unknown as DecisionRequest,
        key(),
      ),
    ).toThrow();
  });
  it('checks Google key/choice/question limits', () => {
    expect(() => http('google-decisions', [{ ...noul, id: '含空 格' }])).toThrow(
      'google-question-id',
    );
    expect(() => http('google-decisions', [{ ...choice, choices: ['a\u00a0b', 'other'] }])).toThrow(
      'google-choice-key',
    );
    expect(() =>
      http(
        'google-decisions',
        Array.from({ length: 1001 }, (_, index) => ({ ...noul, id: `q${index}` })),
      ),
    ).toThrow('google-question-limit');
  });
  it('keeps Google shared input and Liquid repeated input billing distinct', () => {
    const google = http('google-decisions', [noul, choice]);
    const liquid = http('liquid-systemone', [noul, choice]);
    expect(google.billing).toEqual({
      httpCalls: 1,
      questionCount: 2,
      inputAccounting: 'shared-input-once',
      upperBound: { measurement: 'estimated', decisions: 2, inputTokens: 262144 },
    });
    expect(liquid.billing).toEqual({
      httpCalls: 1,
      questionCount: 2,
      inputAccounting: 'full-input-per-question',
      upperBound: { measurement: 'estimated', decisions: 2 },
    });
    expect(google.billing.upperBound).not.toHaveProperty('requests');
    expect(liquid.billing.upperBound).not.toHaveProperty('inputTokens');
    expect(http('typesafe-systemone').billing.inputAccounting).toBe('unknown');
  });
  it('snapshots each request without sharing mutable requests or results', () => {
    const original = request();
    const prepared = prepareDecisionRequest(original, key());
    original.questions[0].id = 'changed';
    expect(prepared.request.questions[0].id).toBe('q');
    expect(prepareDecisionRequest(request(), key())).not.toBe(prepared);
  });
});

describe('decision media qualification and transport boundaries', () => {
  it('maps Google inline image blocks and preserves the order of inputs', () => {
    const req = request();
    req.input.push(png, { type: 'text', text: 'After image.' });
    expect(prepareDecisionRequest(req, key())).toMatchObject({
      body: {
        input: [
          { type: 'text', text: 'The supplied evidence.' },
          { type: 'image', data: png.image.b64Json, mime_type: 'image/png' },
          { type: 'text', text: 'After image.' },
        ],
      },
    });
  });
  it('uses sniffed bytes instead of the claimed MIME type', () => {
    const req = request();
    req.input.push({ ...png, image: { ...png.image, mimeType: 'image/jpeg' } });
    expect(prepareDecisionRequest(req, key())).toMatchObject({
      body: { input: [expect.anything(), { type: 'image', mime_type: 'image/png' }] },
    });
  });
  it('maps Liquid images separately and charges all images per question', () => {
    const req = request('liquid-systemone', [noul, choice]);
    req.input.push(png);
    expect(prepareDecisionRequest(req, key('liquid-systemone'))).toMatchObject({
      body: {
        state: 'The supplied evidence.',
        images: [`data:image/png;base64,${png.image.b64Json}`],
      },
      billing: { inputAccounting: 'full-input-per-question', questionCount: 2 },
    });
  });
  it('requires TypeSafe model vision qualification and uses its own assets/header', () => {
    const req = request('typesafe-systemone');
    req.input.push(png);
    expect(() => prepareDecisionRequest(req, key('typesafe-systemone'))).toThrow(
      'typesafe-image-qualification-required',
    );
    const prepared = prepareDecisionRequest(req, key('typesafe-systemone'), {
      typesafeImageModelQualified: true,
    });
    if (prepared.transport !== 'http') throw Error('wrong fixture');
    const assets = prepared.body.assets as Record<string, unknown>;
    const marker = Object.keys(assets)[0];
    expect(prepared.headers['TypeSafe-Danger-Zone-Images']).toBe('true');
    expect(prepared.headers).not.toHaveProperty('TypeSafe-Danger-Zone-Long-Context');
    expect(prepared.body.state).toEqual(['The supplied evidence.', marker]);
    expect(assets[marker]).toEqual({
      type: 'image',
      format: 'png',
      data_base64: png.image.b64Json,
    });
    expect(prepared.body).not.toHaveProperty('images');
  });
  it('rejects malformed base64, unknown bytes and unsupported TypeSafe formats', () => {
    for (const data of ['%%%%', 'YQ=', Buffer.from('not an image').toString('base64')]) {
      const req = request();
      req.input.push({ ...png, image: { ...png.image, b64Json: data } });
      expect(() => prepareDecisionRequest(req, key())).toThrow('image-');
    }
    const req = request('typesafe-systemone');
    req.input.push({
      ...png,
      image: { mimeType: 'image/gif', b64Json: Buffer.from('GIF89a12345').toString('base64') },
    });
    expect(() =>
      prepareDecisionRequest(req, key('typesafe-systemone'), { typesafeImageModelQualified: true }),
    ).toThrow('image-format-unsupported');
  });
  it('enforces Liquid request and media limits', () => {
    const req = request('liquid-systemone');
    req.input.push(...Array(9).fill(png));
    expect(() => prepareDecisionRequest(req, key('liquid-systemone'))).toThrow('image-count-limit');
    expect(() =>
      prepareDecisionRequest(
        { ...request('liquid-systemone'), input: [{ type: 'text', text: 'x'.repeat(4_500_000) }] },
        key('liquid-systemone'),
      ),
    ).toThrow('liquid-body-size');
  });
  it.each([
    'http://example.test/v1/systemone',
    'http://127.0.0.1.example.test/v1/systemone',
    'http://user@localhost/v1/systemone',
  ])('rejects non-loopback/credentialed local endpoint %s', (endpoint) => {
    expect(() =>
      prepareDecisionRequest(
        request('llama-systemone'),
        { ...key('llama-systemone'), decision: { backend: 'llama-systemone', endpoint } },
        { llama },
      ),
    ).toThrow();
  });
  it('requires exact local runtime qualification and rejects unqualified media/types', () => {
    expect(() =>
      prepareDecisionRequest(request('llama-systemone'), key('llama-systemone')),
    ).toThrow('llama-qualification-required');
    expect(() =>
      http('llama-systemone', [choice], { llama: { ...llama, questionTypes: ['noul'] } }),
    ).toThrow('llama-question-type');
    const req = request('llama-systemone');
    req.input.push(png);
    expect(() => prepareDecisionRequest(req, key('llama-systemone'), { llama })).toThrow(
      'image-format-unsupported',
    );
    expect(
      prepareDecisionRequest(req, key('llama-systemone'), {
        llama: { ...llama, imageMimeTypes: ['image/png'] },
      }),
    ).toMatchObject({ body: { images: [expect.stringContaining('data:image/png;base64,')] } });
  });
  it('honors the local model option bound for both binary and score questions', () => {
    expect(() => http('llama-systemone', [noul], { llama: { ...llama, maxChoices: 1 } })).toThrow(
      'llama-qualification-required',
    );
    expect(() =>
      http('llama-systemone', [score], {
        llama: { ...llama, maxChoices: 2 },
        scoreCriteria: { severity: ['low', 'medium', 'high'] },
      }),
    ).toThrow('score-ordinal');
  });
  it('never executes a fetch or uses a global queue/cache', () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    try {
      parseDecisionResponse(http(), body(), policy);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });
});

describe('decision response parsing and audit', () => {
  it('requires host noul policy and preserves probability even when host returns false', () => {
    expect(() => parseDecisionResponse(http(), body())).toThrow('noul-policy-required');
    const parsed = parseDecisionResponse(http(), body(), policy);
    expect(parsed.result.answers).toEqual([
      { id: 'q', type: 'noul', value: false, probability: 0.99 },
    ]);
    expect(parsed.result).toMatchObject({
      backend: 'google-decisions',
      requestId: 'request-1',
      model: request().model,
      rubricVersion: 'rubric-1',
      adapterVersion: 'adapter-1',
    });
  });
  it('parses Google actual usage names without inventing request or decision counters', () => {
    const parsed = parseDecisionResponse(
      http(),
      {
        ...body(),
        usage: {
          total_input_tokens: 100,
          input_tokens_by_modality: [{ modality: 'text', tokens: 100 }],
          total_output_tokens: 0,
          total_tokens: 100,
        },
      },
      policy,
    );
    expect(parsed.result.usage).toEqual({
      measurement: 'actual',
      inputTokens: 100,
      outputTokens: 0,
    });
    expect(parsed.audit.usageStatus).toBe('reported');
  });
  it('preserves TypeSafe nonzero output counts and actual resolved model alias', () => {
    const parsed = parseDecisionResponse(
      http('typesafe-systemone'),
      { model: 'jev-resolved', ...body(), usage: { input_tokens: 120, output_tokens: 12 } },
      policy,
    );
    expect(parsed.result.usage).toEqual({
      measurement: 'actual',
      inputTokens: 120,
      outputTokens: 12,
    });
    expect(parsed.result.model.modelId).toBe('jev-latest');
    expect(parsed.audit.providerModel).toBe('jev-resolved');
  });
  it.each([undefined, {}])('keeps unreported usage unknown: %j', (usage) => {
    const parsed = parseDecisionResponse(
      http('liquid-systemone'),
      { ...body(), ...(usage ? { usage } : {}) },
      policy,
    );
    expect(parsed.result).not.toHaveProperty('usage');
    expect(parsed.audit.usageStatus).toBe('unknown');
  });
  it('does not mistake Liquid usage for shared input or multiply an already aggregated total', () => {
    const prepared = http('liquid-systemone', [noul, choice]);
    const parsed = parseDecisionResponse(
      prepared,
      {
        answers: {
          q: body().answers.q,
          topic: {
            type: 'choice',
            choice: 'billing',
            probabilities: { billing: 0.75, shipping: 0.25 },
          },
        },
        usage: { input_tokens: 700, output_tokens: 0 },
      },
      policy,
    );
    expect(parsed.result.usage?.inputTokens).toBe(700);
    expect(parsed.result.answers[1]).toEqual({
      id: 'topic',
      type: 'choice',
      value: 'billing',
      distribution: [
        { choice: 'billing', probability: 0.75 },
        { choice: 'shipping', probability: 0.25 },
      ],
    });
  });
  it('exposes actual usage independently of invalid answers for native settlement', () => {
    const response = { answers: {}, usage: { input_tokens: 78, output_tokens: 0, requests: 99 } };
    expect(() => parseDecisionResponse(http('liquid-systemone'), response, policy)).toThrow(
      'question-set',
    );
    expect(parseDecisionUsage('liquid-systemone', response)).toEqual({
      measurement: 'actual',
      inputTokens: 78,
      outputTokens: 0,
    });
  });
  it.each([-0.1, 1.1, NaN, Infinity, true, '0.9', null])(
    'rejects invalid external probability %s',
    (p) => {
      expect(() =>
        parseDecisionResponse(http(), { answers: { q: { type: 'noul', noul: p } } }, policy),
      ).toThrow('probability');
    },
  );
  it.each([
    {},
    { other: { type: 'noul', noul: 0.5 } },
    { q: { type: 'noul', noul: 0.5 }, extra: { type: 'noul', noul: 0.9 } },
  ])('rejects missing/extra answer IDs %j', (answers) => {
    expect(() => parseDecisionResponse(http(), { answers }, policy)).toThrow('question-set');
  });
  it('rejects partial responses, wrong type and provider safety error without a fabricated answer', () => {
    expect(() =>
      parseDecisionResponse(http('google-decisions', [noul, choice]), body(), policy),
    ).toThrow('question-set');
    expect(() =>
      parseDecisionResponse(http(), { answers: { q: { type: 'score', score: 0 } } }, policy),
    ).toThrow('question-type');
    expect(() =>
      parseDecisionResponse(
        http(),
        { error: { code: 'safety', message: 'private provider diagnostic' } },
        policy,
      ),
    ).toThrow('provider-error');
  });
  it.each([
    { billing: 0.9 },
    { billing: 0.9, shipping: 0.3 },
    { billing: 0.9, shipping: NaN },
    { billing: 0.5, other: 0.5 },
  ])('rejects invalid/incomplete choice distribution %j', (probabilities) => {
    expect(() =>
      parseDecisionResponse(http('google-decisions', [choice]), {
        answers: { topic: { type: 'choice', choice: 'billing', probabilities } },
      }),
    ).toThrow();
  });
  it('parses scores as supplied without rounding or imposing an expectation on llama median', () => {
    const options = { scoreCriteria: { severity: ['low', 'medium', 'high'] } };
    const answer = {
      type: 'score',
      score: 1.25,
      probabilities: { 0: 0, 1: 0.75, 2: 0.25 },
      legend: { 0: 'low', 1: 'medium', 2: 'high' },
    };
    expect(
      parseDecisionResponse(http('google-decisions', [score], options), {
        answers: { severity: answer },
      }).result.answers[0],
    ).toEqual({ id: 'severity', type: 'score', value: 1.25 });
    expect(
      parseDecisionResponse(http('llama-systemone', [score], options), {
        answers: { severity: { ...answer, score: 1 } },
      }).result.answers[0],
    ).toMatchObject({ value: 1 });
    expect(() =>
      parseDecisionResponse(http('google-decisions', [score], options), {
        answers: { severity: { ...answer, score: 3 } },
      }),
    ).toThrow('score-range');
  });
  it.each([-1, 1.2, true, NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects malformed usage %s instead of zeroing it',
    (input_tokens) => {
      expect(() =>
        parseDecisionResponse(
          http('liquid-systemone'),
          { ...body(), usage: { input_tokens } },
          policy,
        ),
      ).toThrow('usage-counter');
    },
  );
});

function semif(questions: DecisionQuestion[] = [noul]) {
  const req = { ...request('semif', questions), modelRevision: 'local-manifest-1' };
  const result = prepareDecisionRequest(req, key('semif'), {
    semif: {
      inputPath: SEMIF_INPUT_PATH,
      outputPath: SEMIF_OUTPUT_PATH,
      device: 'cpu',
      dtype: 'float32',
    },
  });
  if (result.transport !== 'semif-cli') throw Error('wrong fixture');
  return result;
}
function semifRow(prepared: PreparedSemifJob, id = 'q', options = ['true', 'false']) {
  return {
    id,
    option_ids: options,
    probabilities: [0.75, 0.25],
    option_logits: [Math.log(3), 0],
    input_tokens: 120,
    prompt_sha256: 'a'.repeat(64),
    prompt_version: 'direct-options-v1',
    model: {
      source: prepared.modelPath,
      revision: prepared.request.modelRevision,
      dtype: 'float32',
      device: 'cpu',
    },
    readout: 'native full-vocabulary last-position logits restricted to declared answer slots',
    probability_status: 'conditional option score; uncalibrated as decision confidence',
  };
}
function output(rows: unknown[]) {
  return { exitCode: 0, outputJsonl: rows.map((row) => JSON.stringify(row)).join('\n') + '\n' };
}
describe('SemIf pinned native CLI preparation and file parser', () => {
  it('prepares real create-only JSONL CLI args, not an invented HTTP endpoint', () => {
    const prepared = semif();
    expect(prepared).toMatchObject({
      transport: 'semif-cli',
      sourceRevision: SEMIF_SOURCE_REVISION,
      executable: SEMIF_EXECUTABLE,
      env: { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
      billing: {
        httpCalls: 0,
        upperBound: { measurement: 'estimated', decisions: 1, inputTokens: 4096 },
      },
    });
    expect(prepared.args).toEqual([
      '--mode',
      'direct',
      '--backend',
      'torch',
      '--model',
      SEMIF_MODEL_PATH,
      '--revision',
      'local-manifest-1',
      '--input',
      SEMIF_INPUT_PATH,
      '--output',
      SEMIF_OUTPUT_PATH,
      '--max-tokens',
      '4096',
      '--device',
      'cpu',
      '--dtype',
      'float32',
    ]);
    expect(JSON.parse(prepared.inputJsonl)).toEqual({
      id: 'q',
      state: 'The supplied evidence.',
      question: noul.claim,
      options: [
        { id: 'true', description: 'true' },
        { id: 'false', description: 'false' },
      ],
    });
    expect(prepared).not.toHaveProperty('url');
  });
  it('requires private absolute model/input/output paths and a model revision', () => {
    expect(() => prepareDecisionRequest(request('semif'), key('semif'))).toThrow(
      'semif-local-model',
    );
    expect(() =>
      prepareDecisionRequest(
        { ...request('semif'), modelRevision: 'rev' },
        { ...key('semif'), decision: { backend: 'semif', executable: 'semif-score' } },
        { semif: { inputPath: 'input', outputPath: 'output', device: 'cpu', dtype: 'float32' } },
      ),
    ).toThrow();
  });
  it('rejects unsupported score, media, and >16 options', () => {
    expect(() => semif([score])).toThrow('semif-score-unsupported');
    expect(() =>
      semif([{ ...choice, choices: Array.from({ length: 17 }, (_, i) => String(i)) }]),
    ).toThrow('semif-option-limit');
    const req = { ...request('semif'), modelRevision: 'rev', input: [png] };
    expect(() =>
      prepareDecisionRequest(req, key('semif'), {
        semif: {
          inputPath: SEMIF_IN_PATH,
          outputPath: SEMIF_OUT_PATH,
          device: 'cpu',
          dtype: 'float32',
        },
      }),
    ).toThrow('semif-text-only');
  });
  it('parses native option scores, validates logits/provenance, retains unknown output/request usage', () => {
    const prepared = semif();
    const parsed = parseDecisionResponse(prepared, output([semifRow(prepared)]), policy);
    expect(parsed.result.answers[0]).toEqual({
      id: 'q',
      type: 'noul',
      value: false,
      probability: 0.75,
    });
    expect(parsed.result.usage).toEqual({ measurement: 'actual', inputTokens: 120 });
    expect(parsed.audit.semifRows).toHaveLength(1);
  });
  it('aligns reordered option IDs and requires explicit host selection for choices', () => {
    const prepared = semif([choice]);
    const row = semifRow(prepared, 'topic', ['shipping', 'billing']);
    expect(() => parseDecisionResponse(prepared, output([row]))).toThrow(
      'semif-choice-policy-required',
    );
    const parsed = parseDecisionResponse(prepared, output([row]), {
      selectSemifChoice: (vector) => {
        expect(vector).toEqual([
          { choice: 'billing', probability: 0.25 },
          { choice: 'shipping', probability: 0.75 },
        ]);
        return 'billing';
      },
    });
    expect(parsed.result.answers[0]).toMatchObject({ type: 'choice', value: 'billing' });
  });
  it.each([{ exitCode: 1 }, { exitCode: null }, { cancelled: true }, { timedOut: true }])(
    'rejects process incompleteness even with valid rows %j',
    (status) => {
      const prepared = semif();
      expect(() =>
        parseDecisionResponse(prepared, { ...output([semifRow(prepared)]), ...status }, policy),
      ).toThrow('semif-process-incomplete');
    },
  );
  it('rejects partial, duplicate, extra and empty result rows', () => {
    const prepared = semif([noul, choice]);
    const row = semifRow(prepared);
    for (const rows of [[row], [row, row], [row, { ...row, id: 'extra' }]])
      expect(() => parseDecisionResponse(prepared, output(rows), policy)).toThrow(
        'semif-question-set',
      );
    expect(() => parseDecisionResponse(prepared, output([]), policy)).toThrow('semif-output-empty');
  });
  it('rejects truncated JSONL without echoing private output into an exception', () => {
    expect(() =>
      parseDecisionResponse(
        semif(),
        { exitCode: 0, outputJsonl: '{"private":"unfinished' },
        policy,
      ),
    ).toThrow('decision-protocol:semif-jsonl');
  });
  it('rejects incomplete logits, wrong semantic IDs and mismatched native scores', () => {
    const prepared = semif();
    const row = semifRow(prepared);
    for (const patch of [
      { option_logits: [] },
      { option_ids: ['true', 'true'] },
      { option_ids: ['other', 'false'] },
      { probabilities: [0.5, 0.5] },
      { option_logits: [null, 0] },
      { probabilities: [true, 0.25] },
    ]) {
      expect(() =>
        parseDecisionResponse(prepared, output([{ ...row, ...patch }]), policy),
      ).toThrow();
    }
  });
  it('rejects wrong model/revision/prompt provenance and over-context records', () => {
    const prepared = semif();
    const row = semifRow(prepared);
    for (const patch of [
      { model: { ...row.model, source: 'other-model' } },
      { model: { ...row.model, revision: 'other' } },
      { model: { ...row.model, dtype: 'bfloat16' } },
      { prompt_version: 'other' },
      { prompt_sha256: 'bad' },
      { input_tokens: 4097 },
    ]) {
      expect(() =>
        parseDecisionResponse(prepared, output([{ ...row, ...patch }]), policy),
      ).toThrow();
    }
  });
});
