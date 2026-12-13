import { z } from 'zod';
import { imageInputSchema, modelRefSchema } from './model-ref';
import { billableUsageSchema } from './usage';

/** Dedicated decision transports; these are not chat extraBody switches. */
export const decisionBackendSchema = z.enum([
  'google-decisions',
  'liquid-systemone',
  'typesafe-systemone',
  'openrouter-decisions',
  'semif',
  'llama-systemone',
]);
export type DecisionBackend = z.infer<typeof decisionBackendSchema>;

const endpointSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search
    );
  }, 'Decision endpoints must be HTTP(S), without credentials, query or fragment');
const connection = <T extends DecisionBackend>(backend: T) =>
  z.strictObject({ backend: z.literal(backend), endpoint: endpointSchema });
export const decisionConnectionSchema = z
  .discriminatedUnion('backend', [
    connection('google-decisions'),
    connection('liquid-systemone'),
    connection('typesafe-systemone'),
    connection('openrouter-decisions'),
    z.strictObject({
      backend: z.literal('semif'),
      executable: z.string().trim().min(1),
      modelPath: z.string().trim().min(1).optional(),
    }),
    connection('llama-systemone'),
  ])
  .superRefine((value, ctx) => {
    if (value.backend === 'semif') return;
    const url = new URL(value.endpoint);
    const local = value.backend === 'llama-systemone';
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
    if (local && !loopback)
      ctx.addIssue({
        code: 'custom',
        path: ['endpoint'],
        message: 'Local decision backends require an explicit loopback endpoint',
      });
    if (!local && url.protocol !== 'https:')
      ctx.addIssue({
        code: 'custom',
        path: ['endpoint'],
        message: 'Hosted decision backends require HTTPS',
      });
  });
export type DecisionConnection = z.infer<typeof decisionConnectionSchema>;

const id = z.string().trim().min(1);
const probability = z.number().finite().min(0).max(1);
export const decisionQuestionSchema = z
  .discriminatedUnion('type', [
    z.strictObject({ id, type: z.literal('noul'), claim: id }),
    z.strictObject({
      id,
      type: z.literal('choice'),
      instructions: id,
      choices: z.array(id).min(2),
    }),
    z.strictObject({
      id,
      type: z.literal('score'),
      instructions: id,
      min: z.number().finite(),
      max: z.number().finite(),
      /** Ordered descriptions for APIs whose score is an expectation over a fixed rubric. */
      criteria: z.array(id).min(2).max(255).optional(),
    }),
  ])
  .superRefine((question, ctx) => {
    if (question.type === 'choice' && new Set(question.choices).size !== question.choices.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['choices'],
        message: 'Decision choices must be unique',
      });
    }
    if (question.type === 'score' && question.min >= question.max) {
      ctx.addIssue({ code: 'custom', path: ['max'], message: 'Score maximum must exceed minimum' });
    }
    if (
      question.type === 'score' &&
      question.criteria &&
      (question.min !== 0 || question.max !== question.criteria.length - 1)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['criteria'],
        message: 'Ordered score criteria require the exact 0..N-1 range',
      });
    }
  });
export type DecisionQuestion = z.infer<typeof decisionQuestionSchema>;

export const decisionInputSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string().min(1) }),
  z.strictObject({ type: z.literal('image'), image: imageInputSchema }),
]);
export type DecisionInput = z.infer<typeof decisionInputSchema>;

export const decisionPurposeSchema = z.enum([
  'content-rating',
  'goal-validation',
  'assertion-check',
  'lint-classify',
  'retrieval-triage',
  'world-grounding',
  'vision-triage',
  'preset-routing',
  'scene-gate',
]);
export type DecisionPurpose = z.infer<typeof decisionPurposeSchema>;
const identity = {
  requestId: id,
  backend: decisionBackendSchema,
  model: modelRefSchema,
  /** Absent means the remote service did not expose a revision, never a frozen-weight claim. */
  modelRevision: id.optional(),
  rubricVersion: id,
  adapterVersion: id,
};
export const decisionRequestSchema = z
  .strictObject({
    ...identity,
    purpose: decisionPurposeSchema,
    input: z.array(decisionInputSchema).min(1),
    questions: z.array(decisionQuestionSchema).min(1),
  })
  .superRefine((request, ctx) => {
    if (new Set(request.questions.map((q) => q.id)).size !== request.questions.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['questions'],
        message: 'Decision question IDs must be unique',
      });
    }
  });
export type DecisionRequest = z.infer<typeof decisionRequestSchema>;

export const decisionAnswerSchema = z.discriminatedUnion('type', [
  z.strictObject({
    id,
    type: z.literal('noul'),
    value: z.boolean(),
    probability: probability.optional(),
  }),
  z.strictObject({
    id,
    type: z.literal('choice'),
    value: id,
    distribution: z
      .array(z.strictObject({ choice: id, probability }))
      .min(2)
      .optional(),
  }),
  z.strictObject({ id, type: z.literal('score'), value: z.number().finite() }),
]);
export type DecisionAnswer = z.infer<typeof decisionAnswerSchema>;

export const decisionResultSchema = z.strictObject({
  ...identity,
  answers: z.array(decisionAnswerSchema).min(1),
  usage: billableUsageSchema.optional(),
});
export type DecisionResult = z.infer<typeof decisionResultSchema>;

/** Validate external answers against the exact request; malformed/refused/missing answers never become false/low ratings. */
export function parseDecisionResult(value: unknown, input: DecisionRequest): DecisionResult {
  const request = decisionRequestSchema.parse(input);
  const result = decisionResultSchema.parse(value);
  for (const field of [
    'requestId',
    'backend',
    'modelRevision',
    'rubricVersion',
    'adapterVersion',
  ] as const) {
    if (request[field] !== result[field]) throw new Error(`decision-result-binding:${field}`);
  }
  if (request.model.keyId !== result.model.keyId || request.model.modelId !== result.model.modelId)
    throw new Error('decision-result-binding:model');
  const answers = new Map(result.answers.map((answer) => [answer.id, answer]));
  if (answers.size !== result.answers.length || answers.size !== request.questions.length)
    throw new Error('decision-result-question-set');
  for (const question of request.questions) {
    const answer = answers.get(question.id);
    if (!answer || answer.type !== question.type) throw new Error('decision-result-question-type');
    if (
      question.type === 'score' &&
      answer.type === 'score' &&
      (answer.value < question.min || answer.value > question.max)
    )
      throw new Error('decision-result-score-range');
    if (question.type === 'choice' && answer.type === 'choice') {
      if (!question.choices.includes(answer.value)) throw new Error('decision-result-choice');
      if (answer.distribution) {
        const choices = new Set(answer.distribution.map((item) => item.choice));
        if (
          choices.size !== answer.distribution.length ||
          choices.size !== question.choices.length ||
          question.choices.some((choice) => !choices.has(choice))
        )
          throw new Error('decision-result-distribution-choices');
        if (
          Math.abs(answer.distribution.reduce((sum, item) => sum + item.probability, 0) - 1) > 1e-6
        )
          throw new Error('decision-result-distribution-sum');
      }
    }
  }
  return result;
}
