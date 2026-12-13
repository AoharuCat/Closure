import { isPlainRecord, type GenerationUsage } from '@closure/shared-contracts';

/** Historical fixture baseline only; runtime admission uses public contracts. */
export const CODEX_PROTOCOL_VERSION = '0.162.0-alpha.17.2';
export type RpcId = string | number;
export type RpcMessage =
  | { id: RpcId; method: string; params?: unknown }
  | { method: string; params?: unknown }
  | { id: RpcId; result: unknown }
  | { id: RpcId; error: { code: number; message: string } };

export class CodexCliError extends Error {
  readonly name: string = 'CodexCliError';
  constructor(
    readonly code: string,
    readonly usage?: GenerationUsage,
  ) {
    super(code);
  }
}
export class CodexCancellationError extends CodexCliError {
  readonly name = 'AbortError';
}
const diagnosticMethods = new Set([
  'initialize',
  'account/read',
  'model/list',
  'skills/list',
  'config/read',
  'experimentalFeature/list',
  'thread/start',
  'thread/inject_items',
  'turn/start',
  'turn/interrupt',
]);
export function codexDiagnosticMethod(method: string): string {
  return diagnosticMethods.has(method) ? method : 'unknown';
}
export function codexRpcPhase(method: string): string {
  if (method === 'initialize') return 'handshake';
  if (['skills/list', 'config/read', 'experimentalFeature/list'].includes(method)) return 'profile';
  if (method === 'account/read') return 'authentication';
  if (method === 'model/list') return 'catalog';
  if (method === 'thread/start') return 'thread-setup';
  if (method === 'thread/inject_items') return 'history';
  if (method === 'turn/start') return 'turn-start';
  if (method === 'turn/interrupt') return 'interrupt';
  return 'unknown';
}
export class CodexRpcTimeoutError extends CodexCliError {
  readonly diagnostic: {
    method: string;
    phase: string;
    timeoutMs: number;
    lastCompletedMethod: string;
  };
  constructor(method: string, timeoutMs: number, lastCompletedMethod?: string) {
    super('codex-rpc-timeout');
    const safeMethod = codexDiagnosticMethod(method);
    this.diagnostic = {
      method: safeMethod,
      phase: codexRpcPhase(safeMethod),
      timeoutMs,
      lastCompletedMethod:
        lastCompletedMethod === undefined ? 'none' : codexDiagnosticMethod(lastCompletedMethod),
    };
    this.message = `${this.code}|method=${safeMethod}|phase=${this.diagnostic.phase}|timeoutMs=${timeoutMs}|lastCompleted=${this.diagnostic.lastCompletedMethod}`;
  }
}
/** Locally issued method and request ID only; no raw provider error text/data. */
export class CodexRpcRejectedError extends CodexCliError {
  readonly method: string;
  readonly diagnostic?: {
    method: string;
    phase: string;
    elapsedMs: number;
    lastCompletedMethod: string;
  };
  constructor(
    method: string,
    readonly requestId: RpcId,
    readonly rpcCode: number,
    timing?: { elapsedMs: number; lastCompletedMethod?: string },
  ) {
    super(`codex-rpc-rejected:${rpcCode}`);
    this.method = codexDiagnosticMethod(method);
    this.message = `${this.code}|method=${this.method}`;
    if (timing) {
      this.diagnostic = {
        method: this.method,
        phase: codexRpcPhase(this.method),
        elapsedMs: Math.max(0, Math.trunc(timing.elapsedMs)),
        lastCompletedMethod:
          timing.lastCompletedMethod === undefined
            ? 'none'
            : codexDiagnosticMethod(timing.lastCompletedMethod),
      };
      this.message += `|phase=${this.diagnostic.phase}|elapsedMs=${this.diagnostic.elapsedMs}|lastCompleted=${this.diagnostic.lastCompletedMethod}`;
    }
  }
}
const errorInfoStrings = [
  'contextWindowExceeded',
  'sessionBudgetExceeded',
  'usageLimitExceeded',
  'rateLimitExceeded',
  'flexUnavailable',
  'serverOverloaded',
  'cyberPolicy',
  'misalignmentPolicyViolation',
  'tooManyDenials',
  'internalServerError',
  'unauthorized',
  'badRequest',
  'threadRollbackFailed',
  'sandboxError',
  'other',
] as const;
const httpErrorInfos = [
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
] as const;
export interface CodexErrorInfoDiagnostic {
  readonly errorInfo: string;
  readonly httpStatus?: number;
}
export function codexErrorInfo(value: unknown): CodexErrorInfoDiagnostic {
  if (typeof value === 'string')
    return {
      errorInfo: (errorInfoStrings as readonly string[]).includes(value) ? value : 'unknown',
    };
  if (!isPlainRecord(value)) return { errorInfo: 'unknown' };
  const keys = Object.keys(value);
  if (keys.length !== 1) return { errorInfo: 'unknown' };
  const kind = keys[0],
    detail = value[kind];
  if (!(httpErrorInfos as readonly string[]).includes(kind))
    return { errorInfo: kind === 'activeTurnNotSteerable' ? kind : 'unknown' };
  if (!isPlainRecord(detail)) return { errorInfo: 'unknown' };
  const status = detail.httpStatusCode;
  return {
    errorInfo: kind,
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
      ? { httpStatus: status }
      : {}),
  };
}
const validationCodes = [
  'string_above_max_length',
  'string_below_min_length',
  'invalid_value',
  'missing_required_parameter',
] as const;
type ValidationField =
  | 'input.call_id'
  | 'input.id'
  | 'input.name'
  | 'input.arguments'
  | 'input.type'
  | 'input.role'
  | 'input.content'
  | 'tools'
  | 'model';
export interface CodexValidationDiagnostic {
  readonly validationCode?: (typeof validationCodes)[number];
  readonly validationField?: ValidationField;
  readonly validationLimit?: number;
  readonly validationActual?: number;
}
/** Extract only fixed validation facts from a bounded JSON error envelope. The
 * provider message/body/URL is never retained, returned or used as permission. */
export function codexValidationInfo(value: unknown): CodexValidationDiagnostic {
  if (!isPlainRecord(value)) return {};
  const message = value.message;
  if (typeof message !== 'string' || message.length > 64 * 1024) return {};
  let envelope: unknown;
  try {
    envelope = JSON.parse(message.slice(message.indexOf('{'), message.lastIndexOf('}') + 1));
  } catch {
    return {};
  }
  if (!isPlainRecord(envelope)) return {};
  const error = envelope.error;
  if (!isPlainRecord(error)) return {};
  if (
    !(validationCodes as readonly unknown[]).includes(error.code) ||
    typeof error.param !== 'string'
  )
    return {};
  const inputField = /^input\[\d{1,6}\]\.(call_id|id|name|arguments|type|role|content)$/.exec(
    error.param,
  );
  const field = inputField
    ? (`input.${inputField[1]}` as ValidationField)
    : ['tools', 'model'].includes(error.param)
      ? (error.param as ValidationField)
      : undefined;
  if (!field) return {};
  const diagnostic: CodexValidationDiagnostic = {
    validationCode: error.code as (typeof validationCodes)[number],
    validationField: field,
  };
  if (
    error.code !== 'string_above_max_length' ||
    field !== 'input.call_id' ||
    typeof error.message !== 'string'
  )
    return diagnostic;
  const lengths =
    /^Invalid 'input\[\d{1,6}\]\.call_id': string too long\. Expected a string with maximum length (\d{1,6}), but got a string with length (\d{1,6}) instead\.?$/.exec(
      error.message,
    );
  if (!lengths || !error.message.startsWith(`Invalid '${error.param}':`)) return diagnostic;
  return {
    ...diagnostic,
    validationLimit: Number(lengths[1]),
    validationActual: Number(lengths[2]),
  };
}
export function record(
  value: unknown,
  code = 'codex-protocol-object-invalid',
): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new CodexCliError(code);
  return value;
}
export function string(value: unknown, code = 'codex-protocol-string-invalid'): string {
  if (typeof value !== 'string' || !value.length) throw new CodexCliError(code);
  return value;
}
export function parseRpcMessage(line: string): RpcMessage {
  let frame: Record<string, unknown>;
  try {
    frame = record(JSON.parse(line));
  } catch {
    throw new CodexCliError('codex-protocol-frame-invalid');
  }
  const hasId = Object.hasOwn(frame, 'id');
  const id = frame.id;
  if (hasId && !(typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id))))
    throw new CodexCliError('codex-protocol-id-invalid');
  if (
    typeof frame.method === 'string' &&
    frame.method.length &&
    !('result' in frame) &&
    !('error' in frame)
  ) {
    return {
      ...(hasId ? { id: id as RpcId } : {}),
      method: frame.method,
      ...('params' in frame ? { params: frame.params } : {}),
    };
  }
  if (!hasId || 'result' in frame === 'error' in frame)
    throw new CodexCliError('codex-protocol-frame-invalid');
  if ('error' in frame) {
    const error = record(frame.error);
    if (!Number.isInteger(error.code) || typeof error.message !== 'string')
      throw new CodexCliError('codex-protocol-error-invalid');
    // The provider's error text can contain request inputs or secrets. Keep the numeric RPC fact.
    return { id: id as RpcId, error: { code: error.code as number, message: 'codex-rpc-error' } };
  }
  return { id: id as RpcId, result: frame.result };
}

export interface CodexRpcConnection {
  request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  reply(
    id: RpcId,
    response: { result: unknown } | { error: { code: number; message: string } },
  ): Promise<void>;
  subscribe(listener: (message: RpcMessage) => void): () => void;
  onClose(listener: (error: Error) => void): () => void;
}
export function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Codex invocation aborted', 'AbortError');
}

const usageFields = {
  inputTokens: 'promptTokens',
  outputTokens: 'completionTokens',
  totalTokens: 'totalTokens',
  cachedInputTokens: 'cacheReadTokens',
  cacheWriteInputTokens: 'cacheWriteTokens',
  reasoningOutputTokens: 'thinkingTokens',
} as const;
export function normalizeCodexUsage(value: unknown): GenerationUsage | undefined {
  const source = record(value, 'codex-usage-invalid');
  const result: GenerationUsage = {};
  for (const [key, target] of Object.entries(usageFields)) {
    if (source[key] === undefined || source[key] === null) continue;
    const count = source[key];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
      throw new CodexCliError('codex-usage-counter-invalid');
    result[target as keyof GenerationUsage] = count;
  }
  return Object.keys(result).length ? result : undefined;
}

/** Every thread here is fresh; its total never includes restored private-session usage. */
export class CodexInvocationUsage {
  private readonly threads = new Map<string, GenerationUsage>();
  observe(
    threadId: string,
    tokenUsage: unknown,
  ): { usage: GenerationUsage; eventId: string } | undefined {
    const value = record(tokenUsage, 'codex-usage-invalid');
    // last is the latest response, while total is cumulative. A last-only frame cannot
    // establish the invocation total and is not guessed into one.
    if (value.total == null) return undefined;
    const next = normalizeCodexUsage(value.total);
    if (!next) return undefined;
    const before = this.threads.get(threadId) ?? {};
    const merged = { ...before };
    for (const key of Object.keys(next) as (keyof GenerationUsage)[]) {
      if (before[key] !== undefined && next[key]! < before[key]!)
        throw new CodexCliError('codex-usage-regressed', this.snapshot());
      merged[key] = next[key];
    }
    if (JSON.stringify(merged) === JSON.stringify(before)) return undefined;
    this.threads.set(threadId, merged);
    return { usage: this.snapshot()!, eventId: `codex:${threadId}:${JSON.stringify(merged)}` };
  }
  snapshot(): GenerationUsage | undefined {
    const result: GenerationUsage = {};
    for (const usage of this.threads.values()) {
      for (const key of Object.keys(usage) as (keyof GenerationUsage)[])
        result[key] = (result[key] ?? 0) + usage[key]!;
    }
    return Object.keys(result).length ? result : undefined;
  }
}
