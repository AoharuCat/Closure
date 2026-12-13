import type {
  BillableUsage,
  DecisionConnection,
  DecisionQuestion,
  DecisionRequest,
  DecisionResult,
} from '@closure/shared-contracts';

/** A narrow view of the existing key. Authentication stays in the native gateway. */
export type DecisionKey = {
  id: string;
  protocol: string;
  apiKey?: string;
  decision?: DecisionConnection;
};

export type DecisionPrepareOptions = {
  /** Required for score: ordinal descriptions, with min=0 and max=length-1. */
  scoreCriteria?: Record<string, string[]>;
  /** TypeSafe vision requires qualification of the exact configured model. */
  typesafeImageModelQualified?: boolean;
  /** llama.cpp capabilities come from the loaded model/runtime, not its URL. */
  llama?: {
    modelId: string;
    serverRevision: string;
    questionTypes: DecisionQuestion['type'][];
    maxChoices: number;
    imageMimeTypes?: string[];
  };
  semif?: {
    inputPath: string;
    outputPath: string;
    device: 'cpu' | 'cuda';
    dtype: 'bfloat16' | 'float16' | 'float32';
    maxTokens?: number;
  };
};

export type DecisionBillingPlan = {
  /** Transport attempts are not a provider's billable `requests` counter. */
  httpCalls: number;
  questionCount: number;
  inputAccounting: 'shared-input-once' | 'full-input-per-question' | 'unknown';
  /** Missing counters are unknown. No currency conversion or price snapshot. */
  upperBound: BillableUsage;
};

type PreparedBase = { request: DecisionRequest; billing: DecisionBillingPlan };
export type PreparedDecisionHttpRequest = PreparedBase & {
  transport: 'http';
  method: 'POST';
  url: string;
  /** Private credentials and evaluator material: do not send to generator logs. */
  headers: Record<string, string>;
  body: Record<string, unknown>;
  scoreCriteria: Record<string, string[]>;
};
export type PreparedSemifJob = PreparedBase & {
  transport: 'semif-cli';
  sourceRevision: string;
  executable: string;
  args: string[];
  /** Native applies these process-local flags; missing local weights must not download. */
  env: Record<string, string>;
  inputPath: string;
  outputPath: string;
  /** Native writes this to a private, per-operation file; CLI output is create-only. */
  inputJsonl: string;
  modelPath: string;
  maxTokens: number;
  device: 'cpu' | 'cuda';
  dtype: 'bfloat16' | 'float16' | 'float32';
};
export type PreparedDecisionRequest = PreparedDecisionHttpRequest | PreparedSemifJob;

export type DecisionDistribution = { choice: string; probability: number }[];
export type DecisionParseOptions = {
  /** Host owns calibrated policy. The adapter never invents a passing threshold. */
  resolveNoul?: (
    probability: number,
    question: Extract<DecisionQuestion, { type: 'noul' }>,
    request: DecisionRequest,
  ) => boolean;
  /** SemIf returns a vector, not a selected label; host must explicitly select. */
  selectSemifChoice?: (
    distribution: DecisionDistribution,
    question: Extract<DecisionQuestion, { type: 'choice' }>,
    request: DecisionRequest,
  ) => string;
};
export type SemifJobOutput = {
  exitCode: number | null;
  cancelled?: boolean;
  timedOut?: boolean;
  /** Contents of the CLI's output file, NOT stdout. */
  outputJsonl: string;
};
export type ParsedDecisionResponse = {
  result: DecisionResult;
  audit: {
    backend: DecisionRequest['backend'];
    usageStatus: 'reported' | 'unknown';
    providerModel?: string;
    providerUsage?: Record<string, unknown>;
    /** Raw score distributions/confidence for private audit and host calibration. */
    providerAnswers?: Record<string, unknown>;
    /** Complete SemIf score/logit/provenance rows, private to the evaluator. */
    semifRows?: Record<string, unknown>[];
  };
};

export class DecisionProtocolError extends Error {
  constructor(public readonly code: string) {
    // Codes never echo input, private criteria, credentials, or provider messages.
    super(`decision-protocol:${code}`);
    this.name = 'DecisionProtocolError';
  }
}
