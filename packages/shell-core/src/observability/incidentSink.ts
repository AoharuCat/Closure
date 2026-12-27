import {
  isLocationUnsupportedModelError,
  type ObservationFailureKind,
  type RuntimeIncidentActionKind,
  type RuntimeIncidentCategory,
  type RuntimeIncidentInput,
  type RuntimeIncidentSubsystem,
  type RuntimeIncidentTier,
} from '@closure/shared-contracts';

export type RuntimeIncidentListener = (input: RuntimeIncidentInput) => void;

const listeners = new Set<RuntimeIncidentListener>();

const INTERNAL_HANDOFF_RE =
  /(?:cli-acp-input-transfer-unqualified|cli-acp-native-compaction-required|cli-acp-context-reset|native\s+compaction\s+required)/i;
const LOCAL_WRITE_GUARD_RE =
  /(?:run-budget-)?(?:native-operation-tool-effect-unknown|native-chapter-source-occurrence-unsettled)\b/i;
const LOCAL_NON_CANCEL_RUNTIME_FAILURE_RE =
  /(?:\bmodel-admission-denied\b|model\s+request\s+admission\s+denied|\btool-refresh-offered-definition-mismatch\b|\badmission-latch(?:ed)?\b|\bcritical-save-failed\b|better\s*sqlite\s*adapter\s+is\s+closed|stale\s+compaction\s+placement|\bworkbench-checkpoint-|\b(?:native-project-host-closed|pi-dialogue-host-(?:shutdown|closing)|native-project-restore-sealed)\b)/i;
const LOCAL_CANCEL_GUARD_RE =
  /\b(?:turn-(?:parent|original)-cancel-generation-mismatch|native-session-parent-cancel-generation-mismatch|turn-(?:parent|conversation)-cancelled|(?:run-budget|turn-parent|authority|external-continuation|research-summary|native-compaction-preparation-authority|native-preparation)-conversation-cancelled)\b/i;

export function isLocalWriteGuardError(errorMessage?: string): boolean {
  return Boolean(errorMessage && LOCAL_WRITE_GUARD_RE.test(errorMessage));
}

export function isLocalRuntimeFailureError(errorMessage?: string): boolean {
  if (!errorMessage || LOCAL_CANCEL_GUARD_RE.test(errorMessage)) return false;
  return (
    LOCAL_WRITE_GUARD_RE.test(errorMessage) ||
    LOCAL_NON_CANCEL_RUNTIME_FAILURE_RE.test(errorMessage)
  );
}
const NON_SUPPRESSIBLE = new Set(
  'auth,quota,credits-exhausted,account-disabled,verification-required,network,storage,sandbox'.split(
    ',',
  ),
);
const SUPPRESSED_CODES = new Set(
  'abort,aborted,author-cancelled,author-paused,author-stopped'.split(','),
);
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[REDACTED]:[REDACTED]@'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, 'Bearer [REDACTED]'],
  [/\bcsv1:[A-Za-z0-9+/=]{12,}/g, '[REDACTED_CIPHERTEXT]'],
  [/\bpst-[A-Za-z0-9_-]{12,}/g, '[REDACTED_TOKEN]'],
  [/\bsk-or-[A-Za-z0-9._-]+/gi, '[REDACTED_KEY]'],
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9._-]{12,}/g, '[REDACTED_KEY]'],
  [
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|proxy[_-]?pass(?:word)?|secret|password|passwd|authorization|x-api-key)\s*[:=]\s*["']?)([^\s"'&,;}{]+)(["']?)/gi,
    '$1[REDACTED]$3',
  ],
];

/** Subscribe a coordinator or test observer to runtime incident emissions. */
export function registerRuntimeIncidentListener(listener: RuntimeIncidentListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Emit a runtime incident to all listeners; listener errors never break callers. */
export function emitRuntimeIncident(input: RuntimeIncidentInput): boolean {
  if (listeners.size === 0) return false;
  let notified = false;
  for (const listener of [...listeners]) {
    try {
      listener(input);
      notified = true;
    } catch {
      // Isolate observer errors from caller cleanup.
    }
  }
  return notified;
}

export function getRuntimeIncidentListenerCount(): number {
  return listeners.size;
}

export function clearRuntimeIncidentListenersForTests(): void {
  listeners.clear();
}

export function isSuppressedRuntimeIncident(input: RuntimeIncidentInput): boolean {
  if (input.internalCompactionHandoff === true || input.userCancelled === true) return true;
  const code = input.errorCode?.trim().toLowerCase();
  if (code && SUPPRESSED_CODES.has(code)) return true;
  if (!NON_SUPPRESSIBLE.has(input.category)) {
    const probe = `${input.errorMessage ?? ''} ${input.summary ?? ''} ${input.errorCode ?? ''}`;
    if (INTERNAL_HANDOFF_RE.test(probe)) return true;
  }
  return false;
}

const QUOTA_RE =
  /cli-acp-quota-reached|\b429\b|quota[\s_-]*exceeded|rate[\s_-]*limit|too\s+many\s+requests|insufficient[\s_-]*quota|billing[\s_-]*hard[\s_-]*limit/i;
const LOCATION_UNSUPPORTED_RE =
  /cli-acp-location-unsupported|\blocation[-_\s]*unsupported\b|user\s+location\s+is\s+not\s+supported/i;
const AUTH_RE =
  /\b(?:401|403)\b|unauthorized|invalid[\s_-]*api[\s_-]*key|authentication[\s_-]*failed/i;
const NETWORK_RE =
  /econnrefused|econnreset|enotfound|enetunreach|ehostunreach|fetch\s+failed|network\s+error|socket\s+hang\s+up|err_network|offline/i;
const TIMEOUT_RE = /etimedout|timed?\s*out|timeout/i;
const STORAGE_RE =
  /\bsqlite(?:_[a-z0-9_]+)?\b|\b(?:enoent|eacces|eperm|ebusy|enospc|erofs|emfile|enfile|eio)\b|database\s+is\s+locked|disk\s+i\/o|database\s+disk\s+image\s+is\s+malformed|storage[-_\s]*failed|safestorage/i;
const TIMEOUT_EXTRA_RE =
  /\b(?:esockettimedout|und_err_(?:connect|headers|body)_timeout|connecttimeouterror)\b|cli-acp-[a-z0-9-]*timeout|\bhttp\s*408\b|\b408\s+request\s+timeout\b/i;
const NETWORK_EXTRA_RE =
  /\b(?:eai_again|epipe|eproto|econnaborted|und_err_socket|err_connection_[a-z_]+|err_proxy_[a-z_]+|err_internet_disconnected|err_name_not_resolved|err_ssl_[a-z_]+|unable_to_verify_leaf_signature|depth_zero_self_signed_cert)\b|cli-acp-network-issue/i;
const SERVER_RE =
  /cli-acp-(?:server-overloaded|agent-execution-terminated|empty-degenerated-turn)|\bhttp\s*5\d{2}\b|\b50[0234]\b|bad\s+gateway|service\s+unavailable|internal\s+server\s+error|\boverloaded\b/i;
const BUG_RE =
  /\b(?:piadmissionauthorityerror|admission-authority|admission[\s_-]*(?:refused|denied|rejected|failed|unavailable|required|violation|error)|native\s+admission|cli-acp-[a-z0-9-]+|acp-spike-[a-z0-9-]+|cannot\s+read\s+propert(?:y|ies)\s+of\s+(?:undefined|null)|is\s+not\s+a\s+function|is\s+not\s+iterable|not\s+implemented|invariant\s+(?:violation|failed)|untrusted-sender|unrouted)\b/i;
const TIMEOUT_ERROR_NAMES = new Set(['TimeoutError', 'ProtocolTimeoutError']);
const BUG_ERROR_NAMES = new Set([
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AssertionError',
  'ProtocolSchemaError',
  'ProtocolCapabilityError',
  'ProtocolNotImplementedError',
  'PiAdmissionAuthorityError',
]);
const HARD_D_PROVIDER_CATEGORIES = new Set<RuntimeIncidentCategory>([
  'auth',
  'quota',
  'credits-exhausted',
  'account-disabled',
  'verification-required',
  'network',
]);

export function classifyProviderFailureCategory(
  errorKind?: string,
  errorMessage?: string,
  internalCompactionHandoff?: boolean,
): RuntimeIncidentCategory | null {
  if (internalCompactionHandoff === true) return null;
  const kind = errorKind?.trim().toLowerCase() ?? '';
  const msg = errorMessage ?? '';
  if (kind === 'abort' || kind === 'aborted') return null;
  if ((!kind || kind === 'other' || kind === 'overflow') && INTERNAL_HANDOFF_RE.test(msg)) {
    return null;
  }
  if (
    LOCAL_WRITE_GUARD_RE.test(msg) ||
    LOCAL_NON_CANCEL_RUNTIME_FAILURE_RE.test(msg) ||
    LOCAL_CANCEL_GUARD_RE.test(msg)
  ) {
    return null;
  }
  const combined = `${kind} ${msg}`;
  if (/cli-acp-credits-exhausted|credits?\s*exhausted|insufficient\s*credits/i.test(combined)) {
    return 'credits-exhausted';
  }
  if (/cli-acp-account-disabled|account[\s_-]*disabled/i.test(combined)) return 'account-disabled';
  if (/cli-acp-verification-required|verification[\s_-]*required/i.test(combined)) {
    return 'verification-required';
  }
  if (kind === 'quota' || kind === 'budget' || QUOTA_RE.test(combined)) return 'quota';
  if (isLocationUnsupportedModelError(combined) || LOCATION_UNSUPPORTED_RE.test(combined)) {
    return 'network';
  }
  if (kind === 'auth' || AUTH_RE.test(combined)) return 'auth';
  if (kind === 'network' || NETWORK_RE.test(combined)) return 'network';
  if (kind === 'timeout' || TIMEOUT_RE.test(combined)) return 'timeout';
  return 'provider';
}

/** Single-source classifier mapping failure signals onto the wire-safe ObservationFailureKind enum. */
export function classifyObservationFailureKind(input: {
  errorKind?: string;
  errorMessage?: string;
  errorCode?: string;
  errorName?: string;
  httpStatus?: number;
}): ObservationFailureKind {
  const kind = input.errorKind?.trim().toLowerCase() ?? '';
  if (kind === 'auth' || kind === 'account-disabled' || kind === 'verification-required') {
    return 'auth';
  }
  if (kind === 'quota' || kind === 'budget' || kind === 'credits-exhausted') return 'quota';
  if (kind === 'timeout') return 'timeout';
  if (kind === 'network') return 'network';
  if (kind === 'server' || kind === 'circuit-open') return 'server';
  if (kind === 'storage') return 'storage';
  if (kind === 'program' || kind === 'schema' || kind === 'bug') return 'bug';

  const probe = [input.errorName, input.errorCode, input.errorMessage]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ');

  if (input.httpStatus !== undefined) {
    if (input.httpStatus === 401 || input.httpStatus === 403) return 'auth';
    if (input.httpStatus === 429 || input.httpStatus === 402) return 'quota';
    if (input.httpStatus === 408) return 'timeout';
    if (input.httpStatus >= 500) return 'server';
  }

  if (probe) {
    if (STORAGE_RE.test(probe)) return 'storage';
    const providerCategory = classifyProviderFailureCategory(kind || undefined, probe, false);
    if (providerCategory === 'quota' || providerCategory === 'credits-exhausted') return 'quota';
    if (
      providerCategory === 'auth' ||
      providerCategory === 'account-disabled' ||
      providerCategory === 'verification-required'
    ) {
      return 'auth';
    }
    if (providerCategory === 'timeout' || TIMEOUT_EXTRA_RE.test(probe)) return 'timeout';
    if (providerCategory === 'network' || NETWORK_EXTRA_RE.test(probe)) return 'network';
    if (SERVER_RE.test(probe)) return 'server';
  }

  if (input.errorName && TIMEOUT_ERROR_NAMES.has(input.errorName)) return 'timeout';
  if (probe && BUG_RE.test(probe)) return 'bug';
  if (input.errorName && BUG_ERROR_NAMES.has(input.errorName)) return 'bug';
  return 'unknown';
}

function readOwnValue(target: object, key: string): unknown {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  return desc && 'value' in desc ? desc.value : undefined;
}

/** Classify an arbitrary thrown/rejected value without invoking custom getters. */
export function classifyUnknownErrorFailureKind(reason: unknown): ObservationFailureKind {
  const names: string[] = [];
  const codes: string[] = [];
  const messages: string[] = [];
  let httpStatus: number | undefined;
  let current: unknown = reason;
  const seen = new Set<object>();

  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === 'string') {
      messages.push(current);
      break;
    }
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);

    const ownName = readOwnValue(current, 'name');
    const proto = Object.getPrototypeOf(current) as object | null;
    const protoName = proto ? readOwnValue(proto, 'name') : undefined;
    const resolvedName =
      typeof ownName === 'string' && ownName
        ? ownName
        : typeof protoName === 'string' && protoName
          ? protoName
          : undefined;
    if (resolvedName) names.push(resolvedName);

    const code = readOwnValue(current, 'code');
    if (typeof code === 'string' && code) codes.push(code);

    const message = readOwnValue(current, 'message');
    if (typeof message === 'string' && message) messages.push(message);

    const status = readOwnValue(current, 'status');
    if (httpStatus === undefined && typeof status === 'number' && Number.isInteger(status)) {
      httpStatus = status;
    }

    current = readOwnValue(current, 'cause');
  }

  const primaryName =
    names.find((name) => TIMEOUT_ERROR_NAMES.has(name) || BUG_ERROR_NAMES.has(name)) ?? names[0];
  return classifyObservationFailureKind({
    errorName: primaryName,
    errorCode: codes.join(' '),
    errorMessage: messages.join(' '),
    httpStatus,
  });
}

export interface ClassifiedTaskFailureIncidentParams {
  readonly projectPath?: string;
  readonly sessionId?: string;
  readonly subsystem: RuntimeIncidentSubsystem;
  readonly primaryAction: RuntimeIncidentActionKind;
  readonly fallbackTier?: RuntimeIncidentTier;
  readonly runId?: string;
  readonly taskId?: string;
  readonly recoverable?: boolean;
  readonly persistedOutput?: boolean;
  readonly artifactProgress?: string;
  readonly title: string;
  readonly summary: string;
  readonly errorMessage?: string;
}

/** Classify task failure text via provider rules and emit a RuntimeIncident with recovery actions intact. */
export function emitClassifiedTaskFailureIncident(
  params: ClassifiedTaskFailureIncidentParams,
): boolean {
  const errText = params.errorMessage ?? params.summary;
  const classified = isLocalRuntimeFailureError(errText)
    ? 'task_failed'
    : classifyProviderFailureCategory(undefined, errText);
  if (classified === null) return false;
  const category: RuntimeIncidentCategory = classified === 'provider' ? 'task_failed' : classified;
  const isNetwork = category === 'network';
  const isHardProvider = HARD_D_PROVIDER_CATEGORIES.has(category);
  const actions: RuntimeIncidentActionKind[] = isNetwork
    ? [params.primaryAction, 'open_network_settings', 'dismiss']
    : isHardProvider
      ? [params.primaryAction, 'open_model_settings', 'dismiss']
      : [params.primaryAction, 'dismiss'];
  return emitRuntimeIncident({
    ...(params.projectPath ? { projectPath: params.projectPath } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    subsystem: params.subsystem,
    category,
    ...(isHardProvider
      ? { tier: 'D' as const }
      : params.fallbackTier
        ? { tier: params.fallbackTier }
        : {}),
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.taskId ? { taskId: params.taskId } : {}),
    ...(params.recoverable !== undefined ? { recoverable: params.recoverable } : {}),
    ...(params.persistedOutput !== undefined ? { persistedOutput: params.persistedOutput } : {}),
    ...(params.artifactProgress ? { artifactProgress: params.artifactProgress } : {}),
    title: params.title,
    summary: params.summary,
    errorMessage: errText,
    actions,
  });
}

/** Shared chapter-chain / chapter-chain-resume failure emitter with location/network classification. */
export function emitChapterChainFailureIncident(
  projectPath: string,
  sessionId: string,
  reason: string,
  runId?: string,
  opts?: { resume?: boolean; persisted?: boolean },
): boolean {
  const isResume = opts?.resume === true;
  const persisted = opts?.persisted === true;
  return emitClassifiedTaskFailureIncident({
    projectPath,
    sessionId,
    subsystem: isResume ? 'chapter-chain-resume' : 'chapter-chain',
    primaryAction: 'resume_chapter_chain',
    fallbackTier: isResume ? 'B' : undefined,
    runId,
    recoverable: false,
    persistedOutput: persisted,
    artifactProgress: persisted ? '正文已落盘（仅派生状态脏）' : undefined,
    title: isResume ? '写章链续跑失败' : '写章链执行失败',
    summary: reason,
    errorMessage: reason,
  });
}

export function redactIncidentSecrets(raw: string): string {
  let out = raw;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
