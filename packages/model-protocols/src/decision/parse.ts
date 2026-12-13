import {
  billableUsageSchema,
  parseDecisionResult,
  type BillableUsage,
  type DecisionAnswer,
  type DecisionBackend,
  type DecisionQuestion,
  type DecisionRequest,
} from '@closure/shared-contracts';
import {
  DecisionProtocolError,
  type DecisionDistribution,
  type DecisionParseOptions,
  type ParsedDecisionResponse,
  type PreparedDecisionHttpRequest,
  type PreparedDecisionRequest,
  type PreparedSemifJob,
} from './types';

function fail(code: string): never {
  throw new DecisionProtocolError(code);
}
function record(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code);
  return value as Record<string, unknown>;
}
function number(value: unknown, code: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(code);
  return value as number;
}
function count(value: unknown, code: string): number {
  const result = number(value, code);
  if (!Number.isSafeInteger(result) || result < 0) fail(code);
  return result;
}
function probability(value: unknown): number {
  const result = number(value, 'probability');
  if (result < 0 || result > 1) fail('probability');
  return result;
}
function exactKeys(actual: string[], expected: string[], code: string) {
  const keys = new Set(actual);
  if (
    keys.size !== actual.length ||
    keys.size !== expected.length ||
    expected.some((key) => !keys.has(key))
  )
    fail(code);
}
function distribution(value: unknown, choices: string[]): DecisionDistribution {
  const vector = record(value, 'distribution');
  exactKeys(Object.keys(vector), choices, 'distribution-choices');
  const result = choices.map((choice) => ({ choice, probability: probability(vector[choice]) }));
  if (Math.abs(result.reduce((sum, entry) => sum + entry.probability, 0) - 1) > 1e-6)
    fail('distribution-sum');
  return result;
}
function normalizedDistribution(value: unknown, choices: string[]): DecisionDistribution {
  let rawMap: Record<string, unknown>;
  if (Array.isArray(value)) {
    const entries = value.map((entry) => {
      const item = record(entry, 'distribution');
      const label =
        typeof item.choice === 'string'
          ? item.choice
          : typeof item.id === 'string'
            ? item.id
            : undefined;
      if (!label) fail('distribution-choices');
      const rawWeight = Object.hasOwn(item, 'probability') ? item.probability : item.score;
      return [label, rawWeight] as const;
    });
    exactKeys(
      entries.map(([label]) => label),
      choices,
      'distribution-choices',
    );
    rawMap = Object.fromEntries(entries);
  } else {
    rawMap = record(value, 'distribution');
    exactKeys(Object.keys(rawMap), choices, 'distribution-choices');
  }
  const weights = choices.map((choice) => {
    const weight = number(rawMap[choice], 'probability');
    if (weight < 0) fail('probability');
    return weight;
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!(total > 0) || !Number.isFinite(total)) fail('distribution-sum');
  const result = choices.map((choice, idx) => ({
    choice,
    probability: weights[idx]! / total,
  }));
  if (result.length > 0) {
    const sumBeforeLast = result.slice(0, -1).reduce((sum, entry) => sum + entry.probability, 0);
    const adjustedLast = 1 - sumBeforeLast;
    if (adjustedLast >= -1e-9 && adjustedLast <= 1 + 1e-9) {
      result[result.length - 1]!.probability = Math.min(1, Math.max(0, adjustedLast));
    }
  }
  return result;
}
function noulAnswer(
  p: number,
  question: Extract<DecisionQuestion, { type: 'noul' }>,
  request: DecisionRequest,
  options: DecisionParseOptions,
): DecisionAnswer {
  if (!options.resolveNoul) fail('noul-policy-required');
  const value = options.resolveNoul(p, question, request);
  if (typeof value !== 'boolean') fail('noul-policy-value');
  return { id: question.id, type: 'noul', value, probability: p };
}

function parseUsage(value: unknown, backend: DecisionBackend): BillableUsage | undefined {
  if (value === undefined || (backend === 'openrouter-decisions' && value === null))
    return undefined;
  const usage = record(value, 'usage');
  const google = backend === 'google-decisions';
  const openrouter = backend === 'openrouter-decisions';
  const result: BillableUsage = { measurement: 'actual' };
  if (google) {
    if (Object.hasOwn(usage, 'total_input_tokens'))
      result.inputTokens = count(usage.total_input_tokens, 'usage-counter');
    if (Object.hasOwn(usage, 'total_output_tokens'))
      result.outputTokens = count(usage.total_output_tokens, 'usage-counter');
  } else {
    const hasInput = Object.hasOwn(usage, 'input_tokens');
    const hasPrompt = openrouter && Object.hasOwn(usage, 'prompt_tokens');
    if (hasInput) result.inputTokens = count(usage.input_tokens, 'usage-counter');
    if (hasPrompt) {
      const promptTokens = count(usage.prompt_tokens, 'usage-counter');
      if (hasInput && promptTokens !== result.inputTokens) fail('usage-counter');
      if (!hasInput) result.inputTokens = promptTokens;
    }
    const hasOutput = Object.hasOwn(usage, 'output_tokens');
    const hasCompletion = openrouter && Object.hasOwn(usage, 'completion_tokens');
    if (hasOutput) result.outputTokens = count(usage.output_tokens, 'usage-counter');
    if (hasCompletion) {
      const completionTokens = count(usage.completion_tokens, 'usage-counter');
      if (hasOutput && completionTokens !== result.outputTokens) fail('usage-counter');
      if (!hasOutput) result.outputTokens = completionTokens;
    }
  }
  // Check even supplemental reported counts; never convert modality fragments into a total.
  if (Object.hasOwn(usage, 'total_tokens')) count(usage.total_tokens, 'usage-counter');
  if (google && Object.hasOwn(usage, 'input_tokens_by_modality')) {
    if (!Array.isArray(usage.input_tokens_by_modality)) fail('usage-modality');
    for (const entry of usage.input_tokens_by_modality) {
      const item = record(entry, 'usage-modality');
      if (typeof item.modality !== 'string') fail('usage-modality');
      count(item.tokens, 'usage-modality');
    }
  }
  return Object.keys(result).length === 1 ? undefined : billableUsageSchema.parse(result);
}

/** Settlement must still read reported usage when answers are malformed/refused. */
export function parseDecisionUsage(
  backend: Exclude<DecisionBackend, 'semif'>,
  value: unknown,
): BillableUsage | undefined {
  return parseUsage(record(value, 'response').usage, backend);
}

function normalizeHttpAnswersMap(
  rawAnswers: unknown,
  expectedIds: string[],
  openrouter: boolean,
): Record<string, Record<string, unknown>> {
  if (openrouter && Array.isArray(rawAnswers)) {
    const items = rawAnswers.map((entry) => {
      const item = record(entry, 'answer');
      if (typeof item.id !== 'string' || !item.id.trim()) fail('answer-id');
      return item;
    });
    exactKeys(
      items.map((item) => item.id as string),
      expectedIds,
      'question-set',
    );
    return Object.fromEntries(items.map((item) => [item.id as string, item]));
  }
  const map = record(rawAnswers, 'answers');
  exactKeys(Object.keys(map), expectedIds, 'question-set');
  const out: Record<string, Record<string, unknown>> = {};
  for (const id of expectedIds) {
    const item = record(map[id], 'answer');
    if (openrouter && item.id !== undefined && item.id !== id) fail('question-set');
    out[id] = item;
  }
  return out;
}

function httpAnswers(
  prepared: PreparedDecisionHttpRequest,
  body: Record<string, unknown>,
  options: DecisionParseOptions,
): { answers: DecisionAnswer[]; providerAnswers: Record<string, unknown> } {
  const openrouter = prepared.request.backend === 'openrouter-decisions';
  if (Object.hasOwn(body, 'error') && (!openrouter || body.error != null)) fail('provider-error');
  const answersMap = normalizeHttpAnswersMap(
    body.answers,
    prepared.request.questions.map((q) => q.id),
    openrouter,
  );
  const answers = prepared.request.questions.map((question) => {
    const answer = answersMap[question.id]!;
    if (Object.hasOwn(answer, 'error') && answer.error != null) fail('provider-error');
    if (
      openrouter
        ? answer.type !== undefined && answer.type !== question.type
        : answer.type !== question.type
    ) {
      fail('question-type');
    }
    if (Object.hasOwn(answer, 'confidence')) probability(answer.confidence);
    if (question.type === 'noul') {
      const rawProb = Object.hasOwn(answer, 'noul')
        ? answer.noul
        : openrouter && Object.hasOwn(answer, 'probability')
          ? answer.probability
          : undefined;
      if (openrouter && !options.resolveNoul && typeof answer.value === 'boolean') {
        const p = rawProb !== undefined ? probability(rawProb) : undefined;
        return {
          id: question.id,
          type: 'noul' as const,
          value: answer.value,
          ...(p !== undefined ? { probability: p } : {}),
        };
      }
      return noulAnswer(probability(rawProb), question, prepared.request, options);
    }
    if (question.type === 'choice') {
      const selected =
        typeof answer.choice === 'string'
          ? answer.choice
          : openrouter && typeof answer.value === 'string'
            ? answer.value
            : undefined;
      if (!selected || !question.choices.includes(selected)) fail('choice');
      if (openrouter) {
        const rawDist = answer.probabilities ?? answer.distribution;
        const dist =
          rawDist !== undefined ? normalizedDistribution(rawDist, question.choices) : undefined;
        return {
          id: question.id,
          type: 'choice' as const,
          value: selected,
          ...(dist ? { distribution: dist } : {}),
        };
      }
      const probabilities = distribution(answer.probabilities, question.choices);
      // Preserve the supplier's selected value. This is not a semantic pass verdict.
      return {
        id: question.id,
        type: 'choice' as const,
        value: selected,
        distribution: probabilities,
      };
    }
    const criteria = prepared.scoreCriteria[question.id];
    const indexKeys = criteria.map((_, index) => String(index));
    if (openrouter) {
      const rawScoreDist = answer.probabilities ?? answer.distribution;
      if (rawScoreDist !== undefined) {
        const useCriteriaKeys =
          !Array.isArray(rawScoreDist) &&
          rawScoreDist !== null &&
          typeof rawScoreDist === 'object' &&
          new Set(criteria).size === criteria.length &&
          Object.keys(rawScoreDist as Record<string, unknown>).every((key) =>
            criteria.includes(key),
          );
        normalizedDistribution(rawScoreDist, useCriteriaKeys ? criteria : indexKeys);
      }
    } else {
      distribution(answer.probabilities, indexKeys);
    }
    if (answer.legend !== undefined) {
      const legend = record(answer.legend, 'score-legend');
      exactKeys(Object.keys(legend), indexKeys, 'score-legend');
      if (criteria.some((level, index) => legend[index] !== level)) fail('score-legend');
    }
    const rawScore = Object.hasOwn(answer, 'score')
      ? answer.score
      : openrouter
        ? answer.value
        : undefined;
    const value = number(rawScore, 'score');
    if (value < question.min || value > question.max) fail('score-range');
    // LFM3 d1 returns a median; Google returns an expectation. Never recompute/round.
    return { id: question.id, type: 'score' as const, value };
  });
  return { answers, providerAnswers: answersMap };
}

function semifResponse(
  prepared: PreparedSemifJob,
  value: unknown,
  options: DecisionParseOptions,
): ParsedDecisionResponse {
  const output = record(value, 'semif-output');
  if (output.exitCode !== 0 || output.cancelled === true || output.timedOut === true)
    fail('semif-process-incomplete');
  if (typeof output.outputJsonl !== 'string' || !output.outputJsonl.trim())
    fail('semif-output-empty');
  // Native must bind this fresh output file and successful process to this job.
  const rows = output.outputJsonl
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      let decoded: unknown;
      try {
        decoded = JSON.parse(line);
      } catch (error) {
        if (error instanceof SyntaxError) fail('semif-jsonl');
        throw error;
      }
      return record(decoded, 'semif-row');
    });
  if (rows.some((row) => typeof row.id !== 'string')) fail('semif-row-id');
  exactKeys(
    rows.map((row) => row.id as string),
    prepared.request.questions.map((q) => q.id),
    'semif-question-set',
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  let inputTokens = 0;
  const answers = prepared.request.questions.map((question) => {
    const row = byId.get(question.id)!;
    const model = record(row.model, 'semif-model');
    if (model.source !== prepared.modelPath || model.revision !== prepared.request.modelRevision)
      fail('semif-model-binding');
    if (
      model.dtype !== prepared.dtype ||
      typeof model.device !== 'string' ||
      !(
        model.device === prepared.device ||
        (prepared.device === 'cuda' && /^cuda:\d+$/.test(model.device))
      )
    )
      fail('semif-runtime-binding');
    if (
      row.prompt_version !== 'direct-options-v1' ||
      typeof row.prompt_sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(row.prompt_sha256)
    )
      fail('semif-prompt-provenance');
    const tokens = count(row.input_tokens, 'semif-input-tokens');
    if (tokens < 1 || tokens > prepared.maxTokens) fail('semif-input-tokens');
    inputTokens += tokens;
    if (!Number.isSafeInteger(inputTokens)) fail('semif-token-overflow');
    if (question.type === 'score') return fail('semif-score-unsupported');
    const choices = question.type === 'noul' ? ['true', 'false'] : question.choices;
    if (!Array.isArray(row.option_ids) || row.option_ids.some((id) => typeof id !== 'string'))
      fail('semif-option-ids');
    exactKeys(row.option_ids as string[], choices, 'semif-option-ids');
    if (
      !Array.isArray(row.probabilities) ||
      !Array.isArray(row.option_logits) ||
      row.probabilities.length !== choices.length ||
      row.option_logits.length !== choices.length
    )
      fail('semif-vector');
    const probabilities = row.probabilities.map((p) => probability(p));
    const logits = row.option_logits.map((logit) => number(logit, 'semif-logit'));
    const peak = Math.max(...logits);
    const weights = logits.map((logit) => Math.exp(logit - peak));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    if (probabilities.some((p, index) => Math.abs(p - weights[index] / total) > 1e-6))
      fail('semif-logit-probability-mismatch');
    const vector = distribution(
      Object.fromEntries(row.option_ids.map((id, index) => [id, probabilities[index]])),
      choices,
    );
    if (question.type === 'noul')
      return noulAnswer(
        vector.find((entry) => entry.choice === 'true')!.probability,
        question,
        prepared.request,
        options,
      );
    if (!options.selectSemifChoice) fail('semif-choice-policy-required');
    const selected = options.selectSemifChoice(vector, question, prepared.request);
    if (!question.choices.includes(selected)) fail('semif-choice-policy-value');
    return { id: question.id, type: 'choice' as const, value: selected, distribution: vector };
  });
  const result = makeResult(prepared.request, answers, { measurement: 'actual', inputTokens });
  return { result, audit: { backend: 'semif', usageStatus: 'reported', semifRows: rows } };
}

function makeResult(request: DecisionRequest, answers: DecisionAnswer[], usage?: BillableUsage) {
  return parseDecisionResult(
    {
      requestId: request.requestId,
      backend: request.backend,
      model: request.model,
      ...(request.modelRevision ? { modelRevision: request.modelRevision } : {}),
      rubricVersion: request.rubricVersion,
      adapterVersion: request.adapterVersion,
      answers,
      ...(usage ? { usage } : {}),
    },
    request,
  );
}

/** Consume only the existing transport's decoded body or a completed private CLI job. */
export function parseDecisionResponse(
  prepared: PreparedDecisionRequest,
  value: unknown,
  options: DecisionParseOptions = {},
): ParsedDecisionResponse {
  if (prepared.transport === 'semif-cli') return semifResponse(prepared, value, options);
  const body = record(value, 'response');
  const { answers, providerAnswers } = httpAnswers(prepared, body, options);
  const usage = parseUsage(body.usage, prepared.request.backend);
  if (body.model !== undefined && (typeof body.model !== 'string' || !body.model.trim()))
    fail('provider-model');
  return {
    result: makeResult(prepared.request, answers, usage),
    audit: {
      backend: prepared.request.backend,
      usageStatus: usage ? 'reported' : 'unknown',
      ...(typeof body.model === 'string' ? { providerModel: body.model } : {}),
      providerAnswers,
      ...(body.usage !== undefined && body.usage !== null
        ? { providerUsage: record(body.usage, 'usage') }
        : {}),
    },
  };
}
