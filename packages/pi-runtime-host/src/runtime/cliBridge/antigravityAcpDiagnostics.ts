import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getLogger } from '@closure/shell-core/logger';
import {
  formatModelAdmissionErrorCode,
  isAllowedModelAdmissionReason,
  isSafeModelAdmissionErrorCode,
} from '@closure/shell-core/core/modelAdmissionCodes';

export interface SafeCliErrorLogFields {
  readonly errorCode: string;
  readonly failureKind: string;
  readonly providerKind: string;
  readonly stage: string;
  readonly cleanupErrorCode?: string;
}

const MAX_ACP_LOG_READ_BYTES = 32 * 1024;
const MAX_ACP_LOG_TAIL_LINES = 20;
const MAX_ACP_LOG_LINE_CHARS = 180;

const KNOWN_SUBSEGMENT_CODE_BODY =
  '(?:cli-acp-agent-executor-error:(?:building-toolbox|mcp-toolbox|auth|model|timeout|unknown)' +
  '|acp-spike-stopped:(?:max_tokens|max_turn_requests|refusal|cancelled)' +
  '|cli-native-auth-cleanup-failed:(?:profile-stat|profile-boundary|profile-realpath|profile-owner|runtime-creation-ownership|profile-contents|profile-marker-remove|profile-remove|snapshot-path|snapshot-owner|snapshot-external-owner|snapshot-contents|snapshot-remove|auth-cleanup)' +
  '|claude-cli:(?:discovery-failed))';
const KNOWN_PREFIX_CODE_BODY =
  '(?:cli-(?:native|acp|tool-isolation|auth|login|catalog|provider|observed)|acp-spike|agy-live-tool|claude-cli|codex-cli|native-operation|showcase-sandbox-readonly|VAULT_[A-Z0-9_]+|chatgpt-[a-z-]+)(?:[a-z0-9_-]*[a-z0-9])?';

const KNOWN_SUBSEGMENT_ERROR_CODE_RE = new RegExp(`\\b(${KNOWN_SUBSEGMENT_CODE_BODY})\\b`, 'i');
const KNOWN_ERROR_CODE_RE = new RegExp(`\\b(${KNOWN_PREFIX_CODE_BODY})\\b`, 'i');
const KNOWN_SUBSEGMENT_CODE_EXACT_RE = new RegExp(`^${KNOWN_SUBSEGMENT_CODE_BODY}$`, 'i');
const KNOWN_PREFIX_CODE_EXACT_RE = new RegExp(`^${KNOWN_PREFIX_CODE_BODY}$`, 'i');
const SAFE_HTTP_CODE_RE = /^http_[45]\d\d$/i;
const SAFE_ERRNO_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const AWS_ACCESS_KEY_ID_RE = /^(?:AKIA|ASIA)[A-Z0-9]{16}$/;

function isSafeErrorCode(code: string): boolean {
  if (code.length === 0 || code.length > 96) return false;
  if (AWS_ACCESS_KEY_ID_RE.test(code)) return false;
  return (
    isSafeModelAdmissionErrorCode(code) ||
    KNOWN_SUBSEGMENT_CODE_EXACT_RE.test(code) ||
    KNOWN_PREFIX_CODE_EXACT_RE.test(code) ||
    SAFE_HTTP_CODE_RE.test(code) ||
    SAFE_ERRNO_CODE_RE.test(code)
  );
}

function isAbortLikeError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError';
}

function collectErrorStrings(error: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  let cursor: unknown = error;
  for (
    let depth = 0;
    depth < 4 && cursor !== undefined && cursor !== null && !seen.has(cursor);
    depth++
  ) {
    seen.add(cursor);
    if (typeof cursor === 'string') {
      out.push(cursor);
      break;
    }
    if (typeof cursor === 'object') {
      const rec = cursor as {
        code?: unknown;
        message?: unknown;
        errorMessage?: unknown;
        cause?: unknown;
      };
      if (typeof rec.code === 'string') out.push(rec.code);
      if (typeof rec.message === 'string') out.push(rec.message);
      if (typeof rec.errorMessage === 'string') out.push(rec.errorMessage);
      cursor = rec.cause;
    } else {
      break;
    }
  }
  return out;
}

function extractRawCode(error: unknown): string | undefined {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && isSafeErrorCode(code)) {
      return code.toLowerCase().startsWith('model-admission-denied') ? code.toLowerCase() : code;
    }
    const name = (error as { name?: unknown }).name;
    const denialReason = (error as { denialReason?: unknown }).denialReason;
    if (name === 'ModelAdmissionDeniedError' && typeof denialReason === 'string') {
      return formatModelAdmissionErrorCode(denialReason);
    }
  }
  for (const text of collectErrorStrings(error)) {
    const subsegmentMatch = KNOWN_SUBSEGMENT_ERROR_CODE_RE.exec(text);
    if (subsegmentMatch?.[1]) return subsegmentMatch[1].slice(0, 96);
    const explicitAdmissionCode = /\bmodel-admission-denied(?::([^\s,;)\]"']+))?/i.exec(text);
    if (explicitAdmissionCode) {
      const rawSuffix = explicitAdmissionCode[1]?.toLowerCase();
      if (rawSuffix !== undefined && isAllowedModelAdmissionReason(rawSuffix)) {
        return `model-admission-denied:${rawSuffix}`;
      }
      return 'model-admission-denied';
    }
    const admissionTextMatch = /\bmodel request admission denied:\s*(.+)$/i.exec(text);
    if (admissionTextMatch?.[1]) {
      return formatModelAdmissionErrorCode(admissionTextMatch[1]);
    }
    const match = KNOWN_ERROR_CODE_RE.exec(text);
    if (match?.[1]) return match[1].slice(0, 96);
    const httpMatch = /\b(?:http[\s_-]*status|status(?:\s+code)?)[\s:=]+([45]\d\d)\b/i.exec(text);
    if (httpMatch?.[1]) return `http_${httpMatch[1]}`;
  }
  return undefined;
}

function inferProviderKind(error: unknown, errorCode: string): string {
  const lower = errorCode.toLowerCase();
  if (
    lower.startsWith('cli-acp-') ||
    lower.startsWith('acp-spike-') ||
    lower.startsWith('agy-') ||
    lower.startsWith('cli-native-auth-') ||
    lower.startsWith('cli-native-mcp-') ||
    lower.startsWith('cli-native-restricted-') ||
    lower.startsWith('cli-tool-isolation-') ||
    lower.startsWith('cli-auth-') ||
    lower.startsWith('cli-login-')
  ) {
    return 'antigravity-cli';
  }
  if (lower.startsWith('claude-cli')) return 'claude-code-cli';
  if (lower.startsWith('codex-cli') || lower.startsWith('chatgpt-')) return 'codex-cli';
  if (error instanceof Error) {
    if (error.name.startsWith('Antigravity') || error.name === 'AgyBridgeHomeError') {
      return 'antigravity-cli';
    }
    if (error.name.startsWith('Claude')) return 'claude-code-cli';
    if (error.name.startsWith('Codex') || error.name.startsWith('ChatGPT')) return 'codex-cli';
  }
  if (lower.startsWith('http_')) return 'http';
  return 'unknown';
}

function inferFailureKindAndStage(
  error: unknown,
  errorCode: string,
): { readonly failureKind: string; readonly stage: string } {
  const lower = errorCode.toLowerCase();
  const explicitStage =
    error &&
    typeof error === 'object' &&
    typeof (error as { stage?: unknown }).stage === 'string' &&
    /^[a-z0-9_-]{1,48}$/i.test((error as { stage: string }).stage)
      ? (error as { stage: string }).stage
      : undefined;

  if (lower.startsWith('cli-acp-agent-executor-error')) {
    const suffix = lower.includes(':') ? lower.slice(lower.indexOf(':') + 1) : undefined;
    return {
      failureKind: 'acp-executor',
      stage: explicitStage ?? (suffix && /^[a-z0-9_-]{1,48}$/.test(suffix) ? suffix : 'executor'),
    };
  }
  if (lower === 'cli-acp-agent-execution-terminated') {
    return { failureKind: 'acp-executor', stage: explicitStage ?? 'executor' };
  }
  if (lower === 'cli-acp-empty-degenerated-turn') {
    return { failureKind: 'acp-executor', stage: explicitStage ?? 'empty-degenerated-turn' };
  }
  if (lower === 'cli-acp-network-issue') {
    return { failureKind: 'acp-transport', stage: explicitStage ?? 'network' };
  }
  if (lower === 'cli-acp-server-overloaded') {
    return { failureKind: 'acp-transport', stage: explicitStage ?? 'overloaded' };
  }
  if (lower === 'cli-acp-credits-exhausted') {
    return { failureKind: 'rate-limit', stage: explicitStage ?? 'credits' };
  }
  if (lower === 'cli-acp-resource-exhausted') {
    return { failureKind: 'rate-limit', stage: explicitStage ?? 'rate-limit' };
  }
  if (lower === 'cli-acp-quota-reached') {
    return { failureKind: 'rate-limit', stage: explicitStage ?? 'quota' };
  }
  if (lower === 'cli-acp-verification-required') {
    return { failureKind: 'auth-or-isolation', stage: explicitStage ?? 'verification' };
  }
  if (lower === 'cli-acp-account-disabled') {
    return { failureKind: 'auth-or-isolation', stage: explicitStage ?? 'account-disabled' };
  }
  if (lower === 'cli-acp-location-unsupported') {
    return { failureKind: 'acp-transport', stage: explicitStage ?? 'location-unsupported' };
  }
  if (lower === 'cli-acp-not-found') {
    return { failureKind: 'acp-transport', stage: explicitStage ?? 'not-found' };
  }
  if (lower === 'cli-acp-stream-idle-timeout') {
    return { failureKind: 'acp-transport', stage: explicitStage ?? 'stream-idle-timeout' };
  }
  if (lower === 'cli-acp-failed-precondition') {
    return { failureKind: 'acp-executor', stage: explicitStage ?? 'failed-precondition' };
  }
  if (lower === 'cli-native-auth-owned-changed') {
    return { failureKind: 'auth-or-isolation', stage: 'auth-owned' };
  }
  if (lower === 'cli-native-auth-source-changed') {
    return { failureKind: 'auth-or-isolation', stage: 'auth-source' };
  }
  if (lower.startsWith('cli-native-auth-cleanup-failed')) {
    const suffix = lower.includes(':') ? lower.slice(lower.indexOf(':') + 1) : 'auth-cleanup';
    return {
      failureKind: 'auth-or-isolation',
      stage: /^[a-z0-9_-]{1,48}$/.test(suffix) ? suffix : 'auth-cleanup',
    };
  }
  if (
    lower.startsWith('cli-native-auth-') ||
    lower.startsWith('cli-auth-') ||
    lower === 'cli-login-required'
  ) {
    return { failureKind: 'auth-or-isolation', stage: explicitStage ?? 'auth' };
  }
  if (lower === 'cli-tool-isolation-qualification-required') {
    return { failureKind: 'auth-or-isolation', stage: 'qualification' };
  }
  if (
    lower === 'cli-acp-selected-model-unavailable' ||
    lower === 'cli-acp-model-selection-mismatch' ||
    lower === 'cli-acp-selected-model-changed' ||
    lower === 'cli-acp-model-selection-unavailable'
  ) {
    return { failureKind: 'acp-model', stage: 'model-selection' };
  }
  if (
    lower === 'cli-acp-input-transfer-unqualified' ||
    lower === 'cli-acp-native-compaction-required'
  ) {
    return { failureKind: 'acp-context', stage: 'context-boundary' };
  }
  if (lower === 'cli-acp-image-capability-unsupported') {
    return { failureKind: 'acp-capability', stage: explicitStage ?? 'image-capability' };
  }
  if (lower === 'cli-acp-session-idle-no-active-turn') {
    return { failureKind: 'acp-session-pool', stage: explicitStage ?? 'session-idle' };
  }
  if (lower.startsWith('cli-native-restricted-')) {
    return { failureKind: 'restricted-launch', stage: explicitStage ?? 'restricted-launch' };
  }
  if (
    lower === 'cli-native-deadline-exceeded' ||
    lower === 'cli-native-visible-round-limit-exceeded'
  ) {
    return { failureKind: 'budget-or-timeout', stage: 'turn-budget' };
  }
  if (lower.startsWith('cli-acp-') || lower.startsWith('acp-spike-')) {
    return { failureKind: 'acp-transport', stage: explicitStage ?? 'acp-transport' };
  }
  if (lower.startsWith('cli-native-')) {
    return { failureKind: 'cli-native', stage: explicitStage ?? 'cli-native' };
  }
  if (lower.startsWith('model-admission-denied')) {
    return { failureKind: 'model-admission', stage: explicitStage ?? 'admission' };
  }
  if (lower === 'showcase-sandbox-readonly') {
    return { failureKind: 'sandbox-readonly', stage: 'sandbox' };
  }
  if (lower.startsWith('vault_')) {
    return { failureKind: 'secret-vault', stage: 'vault' };
  }
  if (lower === 'http_429') return { failureKind: 'rate-limit', stage: 'http' };
  if (lower === 'http_401' || lower === 'http_403') return { failureKind: 'auth', stage: 'http' };
  if (lower.startsWith('http_5')) return { failureKind: 'upstream-5xx', stage: 'http' };
  if (lower.startsWith('http_4')) return { failureKind: 'upstream-4xx', stage: 'http' };

  const joined = collectErrorStrings(error).join(' ').toLowerCase();
  if (/\b429\b|rate[_\s-]?limit|resource_exhausted|too many requests/.test(joined)) {
    return { failureKind: 'rate-limit', stage: explicitStage ?? 'stream' };
  }
  if (/timeout|timed out|deadline|etimedout/.test(joined)) {
    return { failureKind: 'timeout', stage: explicitStage ?? 'stream' };
  }
  if (/econnrefused|econnreset|enotfound|fetch failed|network/.test(joined)) {
    return { failureKind: 'network', stage: explicitStage ?? 'stream' };
  }
  if (/unauthoriz|forbidden|invalid.?api.?key|reauth/.test(joined)) {
    return { failureKind: 'auth', stage: explicitStage ?? 'stream' };
  }
  return { failureKind: 'unclassified', stage: explicitStage ?? 'stream' };
}

/**
 * Extracts strictly non-sensitive structured diagnostic fields for main-process error logs.
 * Never includes raw error prose, prompts, completions, file paths, URLs, or credentials.
 */
export function extractSafeCliErrorInfo(error: unknown): SafeCliErrorLogFields {
  const errorCode = extractRawCode(error) ?? 'unclassified';
  const providerKind = inferProviderKind(error, errorCode);
  const { failureKind, stage } = inferFailureKindAndStage(error, errorCode);
  const cleanupFailure =
    error && typeof error === 'object' && 'cleanupFailure' in error
      ? (error as { cleanupFailure?: unknown }).cleanupFailure
      : undefined;
  const cleanupErrorCode =
    cleanupFailure !== undefined ? extractRawCode(cleanupFailure) : undefined;
  return {
    errorCode,
    failureKind,
    providerKind,
    stage,
    ...(cleanupErrorCode ? { cleanupErrorCode } : {}),
  };
}

/**
 * Scrubs any potentially sensitive tokens, credentials, paths, URLs, emails, or prompt payloads
 * from a single `acp.log` diagnostic line before writing to the local desktop log.
 */
export function sanitizeAcpLogLine(rawLine: string): string {
  let text = rawLine
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  text = text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      '[redacted]',
    )
    .replace(
      /\b(?:ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]+|sk-[\w-]{12,}|AIza[\w-]{20,}|gsk_[\w-]{16,}|gh[pousr]_[\w]{16,}|github_pat_[\w]{16,})/g,
      '[redacted]',
    )
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, '[redacted]')
    .replace(
      /(?:"|')?[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|token|password|passwd|authorization|credential|cookie)(?:"|')?\s*[=:]\s*(?:"(?:\\.|[^"\n])*(?:"|$)|'(?:\\.|[^'\n])*(?:'|$)|[^\s,;}\]]+)/gi,
      '[redacted]',
    )
    .replace(
      /(?:"|')?(?:prompt|content|text|messages?|system|instructions?|arguments|input|output)(?:"|')?\s*[=:]\s*(?:"(?:\\.|[^"\n])*(?:"|$)|'(?:\\.|[^'\n])*(?:'|$))/gi,
      '"[field]":"[omitted]"',
    )
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, '[url]')
    .replace(/(?:[a-z]:[\\/]|\\\\)[^\r\n<>"']*/gi, '[path]')
    .replace(/(^|[\s"'=(])\/[^\s<>"'][^\r\n<>"']*/g, '$1[path]');
  if (text.length > MAX_ACP_LOG_LINE_CHARS) {
    return `${text.slice(0, MAX_ACP_LOG_LINE_CHARS - 1)}…`;
  }
  return text;
}

export async function readSanitizedAcpLogTail(
  homeDir: string,
  maxLines = MAX_ACP_LOG_TAIL_LINES,
): Promise<{ readonly present: boolean; readonly lines: readonly string[] }> {
  const logFile = path.join(homeDir, 'acp.log');
  let stat: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    stat = await fsp.lstat(logFile);
  } catch {
    return { present: false, lines: [] };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
    return { present: stat.isFile() && !stat.isSymbolicLink(), lines: [] };
  }
  const readBytes = Math.min(stat.size, MAX_ACP_LOG_READ_BYTES);
  const startOffset = Math.max(0, stat.size - readBytes);
  let handle: fsp.FileHandle | undefined;
  let buf: Buffer | undefined;
  try {
    handle = await fsp.open(logFile, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    buf = Buffer.alloc(readBytes);
    const { bytesRead } = await handle.read(buf, 0, readBytes, startOffset);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const rawLines = text.split(/\r?\n/);
    // Drop possibly truncated first line unconditionally when reading from the middle of a large log.
    if (startOffset > 0) rawLines.shift();
    const sanitized = rawLines
      .map(sanitizeAcpLogLine)
      .filter((entry): entry is string => entry.length > 0);
    return { present: true, lines: sanitized.slice(-Math.max(1, maxLines)) };
  } catch {
    return { present: true, lines: [] };
  } finally {
    buf?.fill(0);
    await handle?.close().catch(() => {});
  }
}

export interface DisqualifiedAcpToolCallEvent {
  readonly sessionId: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly title?: string;
  readonly kind?: string;
  readonly expectedMcpServerName: string | null;
}

const MAX_TOOL_DIAG_LABEL_CHARS = 96;

function sanitizeToolDiagLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeAcpLogLine(raw);
  if (!cleaned) return undefined;
  return cleaned.length > MAX_TOOL_DIAG_LABEL_CHARS
    ? `${cleaned.slice(0, MAX_TOOL_DIAG_LABEL_CHARS - 1)}…`
    : cleaned;
}

/**
 * Emits a structured non-sensitive warning whenever an ACP session observes a
 * disqualified (non-Closure-MCP) `tool_call` update — e.g. a host built-in tool
 * such as `search_web` invoked without permission round-trip.
 */
export function logDisqualifiedAcpToolCall(event: DisqualifiedAcpToolCallEvent): void {
  const safeToolName = sanitizeToolDiagLabel(event.toolName);
  const safeTitle = sanitizeToolDiagLabel(event.title);
  const safeKind = sanitizeToolDiagLabel(event.kind);
  const safeCallId = sanitizeToolDiagLabel(event.toolCallId);
  getLogger().warn(
    {
      component: 'agy-acp',
      phase: 'disqualified-non-mcp-tool-call',
      sessionId: event.sessionId,
      expectedMcpServerName: event.expectedMcpServerName ?? 'none',
      ...(safeCallId ? { toolCallId: safeCallId } : {}),
      ...(safeToolName ? { toolName: safeToolName } : {}),
      ...(safeTitle ? { title: safeTitle } : {}),
      ...(safeKind ? { kind: safeKind } : {}),
    },
    'Antigravity native transport',
  );
}

export async function logAcpFailureDiagnostic(input: {
  readonly homeDir?: string;
  readonly error: unknown;
  readonly stage: string;
  readonly mode: 'warm-host' | 'single-session';
  readonly sessionId?: string;
  readonly epoch?: number;
}): Promise<void> {
  if (isAbortLikeError(input.error)) return;
  const safe = extractSafeCliErrorInfo(input.error);
  const tail = input.homeDir
    ? await readSanitizedAcpLogTail(input.homeDir, MAX_ACP_LOG_TAIL_LINES).catch(() => ({
        present: false,
        lines: [] as readonly string[],
      }))
    : { present: false, lines: [] as readonly string[] };
  getLogger().error(
    {
      component: 'agy-acp',
      phase: 'acp-failure-diagnostic',
      mode: input.mode,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
      errorCode: safe.errorCode,
      failureKind: safe.failureKind,
      providerKind: safe.providerKind,
      stage: safe.stage === 'stream' ? input.stage : safe.stage,
      ...(safe.cleanupErrorCode ? { cleanupErrorCode: safe.cleanupErrorCode } : {}),
      acpLogPresent: tail.present,
      ...(tail.lines.length > 0 ? { acpLogTail: [...tail.lines] } : {}),
      ...(input.error instanceof Error ? { err: input.error } : {}),
    },
    'Antigravity native transport',
  );
}
