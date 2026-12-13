import {
  AntigravityAcpSilentError,
  isTransportDisconnectApiErrorDetail,
  type AcpSilentErrorCode,
  type AcpSilentErrorFailureKind,
} from './antigravityAcpHangGuards';
import {
  ACP_AGENT_EXECUTOR_ERROR_PREFIX,
  API_ERROR_ATTEMPT_RE,
  classifyImmediateFatalWarning,
  couldBeRetriesRemainingPrefix,
  couldBeWarningBannerPrefix,
  couldStartWarningBanner,
  createModelUnavailableError,
  createQuotaReachedError,
  extractSafeResetDuration,
  isAttemptDiscardedLine,
  isImmediateRateLimitApiErrorDetail,
  isModelUnavailableApiErrorDetail,
  isModelUnavailableLine,
  isPreviousResponseDiscardLine,
  isQuotaReachedLine,
  matchFailedPreconditionLine,
  mayContainMidChunkBannerStart,
  MODEL_INVALID_OUTPUT_LINE,
  PREVIOUS_RESPONSE_PREFIX,
  RETRIES_REMAINING_RE,
} from './antigravityAcpSilentPatterns';

export {
  ACP_AGENT_EXECUTOR_ERROR_PREFIX,
  AntigravityAcpSilentError,
  extractSafeResetDuration,
  isTransportDisconnectApiErrorDetail,
  type AcpSilentErrorCode,
  type AcpSilentErrorFailureKind,
};

export type AcpExecutorErrorStage =
  | 'building-toolbox'
  | 'mcp-toolbox'
  | 'auth'
  | 'model'
  | 'timeout'
  | 'unknown';

export function classifyAcpExecutorErrorStage(frameText: string): AcpExecutorErrorStage {
  const detail = frameText.trimStart().slice(ACP_AGENT_EXECUTOR_ERROR_PREFIX.length).toLowerCase();
  if (detail.includes('building toolbox')) return 'building-toolbox';
  if (
    detail.includes('mcp') ||
    detail.includes('parameter schema') ||
    detail.includes('json-pointer')
  )
    return 'mcp-toolbox';
  if (detail.includes('oauth') || detail.includes('auth') || detail.includes('unauthenticated'))
    return 'auth';
  if (detail.includes('model')) return 'model';
  if (detail.includes('timeout') || detail.includes('deadline')) return 'timeout';
  return 'unknown';
}

export function isAcpAgentExecutorErrorFrame(text: string, reasoning = ''): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith(ACP_AGENT_EXECUTOR_ERROR_PREFIX)) return false;
  // A genuine executor crash frame has no model reasoning and no separate prose paragraph after a blank line.
  if (reasoning.trim().length > 0 && /\r?\n\s*\r?\n\S/.test(trimmed)) return false;
  return true;
}

export class AntigravityAcpExecutorError extends Error {
  readonly code = 'cli-acp-agent-executor-error';
  constructor(readonly stage: AcpExecutorErrorStage) {
    super(
      stage === 'unknown'
        ? 'cli-acp-agent-executor-error'
        : `cli-acp-agent-executor-error:${stage}`,
    );
    this.name = 'AntigravityAcpExecutorError';
  }
}

// ── Slash Command Defusal / Restoration (Item 2) ─────────────────────────────

export const SLASH_DEFUSE_MARKER = '\u2060';

export const DEFAULT_SLASH_COMMANDS = [
  'goal',
  'compact',
  'schedule',
  'browser',
  'plan',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
  'agy-customizations',
  'antigravity-guide',
  'run-workflow',
  'swarm',
] as const;

export const DEFAULT_SLASH_COMMAND_SET: ReadonlySet<string> = new Set(DEFAULT_SLASH_COMMANDS);

// Exact Go unicode.IsSpace character class.
const GO_UNICODE_SPACE_CLASS =
  '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildCommandAlternation(commands: Iterable<string>): string | undefined {
  const unique = new Set<string>();
  for (const raw of commands) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) unique.add(trimmed);
  }
  if (unique.size === 0) return undefined;
  return [...unique]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
}

/**
 * Inserts U+2060 (Word Joiner) after `/` for standalone `/<cmd>` tokens bounded by
 * string start/end or Go `unicode.IsSpace`, preventing AGY CLI slash-command hijacking
 * without touching URLs, paths, backticked tokens, punctuation-attached tokens, or mismatched case.
 */
export function defuseSlashCommands(
  text: string,
  commands: Iterable<string> = DEFAULT_SLASH_COMMANDS,
): string {
  if (!text.includes('/')) return text;
  const alternation = buildCommandAlternation(commands);
  if (!alternation) return text;
  const pattern = new RegExp(
    `(^|${GO_UNICODE_SPACE_CLASS})/(${alternation})(?=$|${GO_UNICODE_SPACE_CLASS})`,
    'g',
  );
  return text.replace(pattern, `$1/${SLASH_DEFUSE_MARKER}$2`);
}

function restoreSlashCommandsInString(text: string, pattern: RegExp): string {
  if (!text.includes(SLASH_DEFUSE_MARKER)) return text;
  return text.replace(pattern, '/$1');
}

function restoreSlashCommandsRecursive(
  value: unknown,
  pattern: RegExp,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof value === 'string') {
    return restoreSlashCommandsInString(value, pattern);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    let changed = false;
    const result = new Array<unknown>(value.length);
    seen.set(value, result);
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const next = restoreSlashCommandsRecursive(item, pattern, seen);
      if (next !== item) changed = true;
      result[i] = next;
    }
    if (!changed) {
      seen.set(value, value);
      return value;
    }
    return result;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  let changed = false;
  const result: Record<string, unknown> = proto === null ? Object.create(null) : {};
  seen.set(value, result);
  for (const key of keys) {
    const entry = record[key];
    const next = restoreSlashCommandsRecursive(entry, pattern, seen);
    if (next !== entry) changed = true;
    Object.defineProperty(result, key, {
      value: next,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (!changed) {
    seen.set(value, value);
    return value;
  }
  return result;
}

/**
 * Recursively strips the U+2060 defusal marker from `/\u2060<cmd>` occurrences inside
 * tool-call arguments so echoed slash commands never pollute MCP tool inputs.
 */
export function restoreSlashCommands<T>(
  value: T,
  commands: Iterable<string> = DEFAULT_SLASH_COMMANDS,
): T {
  const alternation = buildCommandAlternation(commands);
  if (!alternation) return value;
  const pattern = new RegExp(`/${SLASH_DEFUSE_MARKER}(${alternation})(?![A-Za-z0-9_-])`, 'g');
  return restoreSlashCommandsRecursive(value, pattern, new WeakMap()) as T;
}

// ── Streaming Output Filter (Item 1) ─────────────────────────────────────────

function splitFirstLineBreak(input: string): { head: string; eol: string; rest: string } {
  const nlIdx = input.indexOf('\n');
  if (nlIdx === -1) {
    return { head: input, eol: '', rest: '' };
  }
  if (nlIdx > 0 && input[nlIdx - 1] === '\r') {
    return {
      head: input.slice(0, nlIdx - 1),
      eol: '\r\n',
      rest: input.slice(nlIdx + 1),
    };
  }
  return {
    head: input.slice(0, nlIdx),
    eol: '\n',
    rest: input.slice(nlIdx + 1),
  };
}

type FilterState =
  | 'normal'
  | 'hold-warning'
  | 'hold-executor-with-reasoning'
  | 'notice-line2'
  | 'notice-line3';

export interface AntigravityAcpOutputFilterOptions {
  readonly onEmit: (chunk: string) => void;
  readonly hasReasoning?: () => boolean;
  readonly onAttemptDiscarded?: () => void;
  readonly onApiErrorAttempt?: (attempt: number, detail: string) => void;
  readonly warmupProbeActive?: boolean;
}

const MAX_WARMUP_BUFFERED_CHARS = 8192;

/**
 * Stateful streaming filter for AGY ACP `agent_message_chunk` text streams.
 * - Holds back only minimal line-start prefixes so cross-chunk banners cannot slip through.
 * - Preserves exact chunk boundaries when held-back text turns out to be normal prose.
 * - Strips transient retry notices (`API error`, `Model produced invalid output`, 3-line retry notice).
 * - Aborts immediately on fatal silent errors or consecutive `Model unavailable` failures.
 * - Supports `warmupProbeActive` silent buffering without emitting chunks to UI.
 */
export class AntigravityAcpOutputFilter {
  private state: FilterState = 'normal';
  private atLineStart = true;
  private pendingLineBreak = '';

  // Holdback buffers for warning/notice inspection
  private leadingBreak = '';
  private heldChunks: string[] = [];
  private heldLine = '';
  private executorAccumulated = '';
  private executorTail = '';

  private _invalidOutputSeen = false;
  private _modelUnavailableSeen = false;
  private consecutiveModelUnavailableCount = 0;
  private warmupProbeActive: boolean;
  private warmupBufferedText = '';
  private emittedVisibleText = false;

  constructor(private readonly options: AntigravityAcpOutputFilterOptions) {
    this.warmupProbeActive = options.warmupProbeActive === true;
  }

  get invalidOutputSeen(): boolean {
    return this._invalidOutputSeen;
  }

  get modelUnavailableSeen(): boolean {
    return this._modelUnavailableSeen;
  }

  get isWarmupProbeActive(): boolean {
    return this.warmupProbeActive;
  }

  setWarmupProbeActive(active: boolean): void {
    this.warmupProbeActive = active;
    this.warmupBufferedText = '';
    this.resetSegment();
    if (!active) {
      this._invalidOutputSeen = false;
      this._modelUnavailableSeen = false;
    }
  }

  consumeWarmupBufferedText(): string {
    const out = this.warmupBufferedText;
    this.warmupBufferedText = '';
    return out;
  }

  /** Resets per-segment streaming buffers (e.g. after a tool-call boundary) while preserving turn-level flags. */
  resetSegment(): void {
    this.state = 'normal';
    this.atLineStart = true;
    this.pendingLineBreak = '';
    this.leadingBreak = '';
    this.heldChunks = [];
    this.heldLine = '';
    this.executorAccumulated = '';
    this.executorTail = '';
    this.consecutiveModelUnavailableCount = 0;
    this.emittedVisibleText = false;
  }

  private emitChunk(chunk: string): void {
    if (chunk.trim().length > 0) {
      this.emittedVisibleText = true;
      this.consecutiveModelUnavailableCount = 0;
    }
    if (this.warmupProbeActive) {
      if (this.warmupBufferedText.length < MAX_WARMUP_BUFFERED_CHARS) {
        this.warmupBufferedText += chunk.slice(
          0,
          MAX_WARMUP_BUFFERED_CHARS - this.warmupBufferedText.length,
        );
      }
      return;
    }
    this.options.onEmit(chunk);
  }

  private handleModelUnavailableHit(attempt: number, detail: string): void {
    this._modelUnavailableSeen = true;
    this.consecutiveModelUnavailableCount += 1;
    this.clearHeld();
    this.state = 'normal';
    this.atLineStart = true;
    if (this.consecutiveModelUnavailableCount >= 2) {
      throw createModelUnavailableError(detail || 'Model unavailable');
    }
    this.options.onApiErrorAttempt?.(attempt, detail || 'Model unavailable');
  }

  private allowBareLocationBanner(): boolean {
    return !this.emittedVisibleText && !this.options.hasReasoning?.();
  }

  private triggerAttemptDiscarded(): void {
    this.emittedVisibleText = false;
    this.options.onAttemptDiscarded?.();
  }

  private handleApiErrorAttempt(
    attemptRaw: string | undefined,
    detailRaw: string | undefined,
    completedLine: boolean,
  ): boolean {
    const attempt = Math.max(1, Number.parseInt(attemptRaw ?? '1', 10) || 1);
    const detail = (detailRaw ?? '').trim();
    if (isImmediateRateLimitApiErrorDetail(detail)) {
      this.clearHeld();
      this.state = 'normal';
      throw new AntigravityAcpSilentError({
        code: 'cli-acp-resource-exhausted',
        failureKind: 'rate-limit',
        stage: 'rate-limit',
        retryable: true,
      });
    }
    if (isTransportDisconnectApiErrorDetail(detail) && (this.emittedVisibleText || attempt >= 2)) {
      const hadPartialText = this.emittedVisibleText;
      this.clearHeld();
      this.state = 'normal';
      if (hadPartialText) {
        this.triggerAttemptDiscarded();
      }
      throw new AntigravityAcpSilentError({
        code: 'cli-acp-network-issue',
        failureKind: 'acp-transport',
        stage: 'stream-eof',
        retryable: true,
        ...(detail ? { detail } : {}),
      });
    }
    if (isModelUnavailableApiErrorDetail(detail)) {
      if (completedLine) {
        this.handleModelUnavailableHit(attempt, detail);
        return true;
      }
      return false;
    }
    if (completedLine) {
      this.consecutiveModelUnavailableCount = 0;
      this.clearHeld();
      this.state = 'normal';
      this.atLineStart = true;
      this.options.onApiErrorAttempt?.(attempt, detail);
      return true;
    }
    return false;
  }

  push(chunk: string): void {
    if (chunk.length === 0) return;
    this.process(chunk);
  }

  flush(): void {
    if (this.state === 'hold-executor-with-reasoning') {
      const fullText = this.executorAccumulated;
      const chunks = this.heldChunks;
      const lead = this.leadingBreak;
      const tail = this.executorTail;
      this.clearHeld();
      this.state = 'normal';
      if (
        isAcpAgentExecutorErrorFrame(fullText, this.options.hasReasoning?.() ? 'reasoning' : '')
      ) {
        throw new AntigravityAcpExecutorError(classifyAcpExecutorErrorStage(fullText));
      }
      if (lead) this.emitChunk(lead);
      for (const c of chunks) this.emitChunk(c);
      this.atLineStart = true;
      if (tail.length > 0) {
        this.process(tail);
        this.flush();
      }
      return;
    }

    if (this.state === 'hold-warning') {
      const line = this.heldLine.endsWith('\r') ? this.heldLine.slice(0, -1) : this.heldLine;
      if (this.tryHandleCompletedWarningLine(line, '', true)) return;
      const chunks = this.heldChunks;
      const lead = this.leadingBreak;
      this.clearHeld();
      this.state = 'normal';
      if (lead) this.emitChunk(lead);
      for (const c of chunks) this.emitChunk(c);
      this.atLineStart = false;
      return;
    }

    if (this.state === 'notice-line2') {
      const line = this.heldLine.endsWith('\r') ? this.heldLine.slice(0, -1) : this.heldLine;
      const chunks = this.heldChunks;
      this.clearHeld();
      this.state = 'normal';
      if (line.startsWith('Please ') || RETRIES_REMAINING_RE.test(line)) {
        return; // Stripped trailing notice line at EOF.
      }
      for (const c of chunks) this.emitChunk(c);
      if (chunks.length > 0) this.atLineStart = false;
      return;
    }

    if (this.state === 'notice-line3') {
      const line = this.heldLine.endsWith('\r') ? this.heldLine.slice(0, -1) : this.heldLine;
      const chunks = this.heldChunks;
      this.clearHeld();
      this.state = 'normal';
      if (RETRIES_REMAINING_RE.test(line)) {
        return; // Stripped trailing notice line 3 at EOF.
      }
      for (const c of chunks) this.emitChunk(c);
      if (chunks.length > 0) this.atLineStart = false;
      return;
    }

    if (this.pendingLineBreak) {
      const br = this.pendingLineBreak;
      this.pendingLineBreak = '';
      this.emitChunk(br);
    }
  }

  private clearHeld(): void {
    this.leadingBreak = '';
    this.heldChunks = [];
    this.heldLine = '';
    this.executorAccumulated = '';
    this.executorTail = '';
  }

  private stripTrailingCrFromHeldChunks(): void {
    while (this.heldChunks.length > 0) {
      const lastIdx = this.heldChunks.length - 1;
      const last = this.heldChunks[lastIdx]!;
      if (last.length === 0) {
        this.heldChunks.pop();
        continue;
      }
      if (last.endsWith('\r')) {
        const trimmed = last.slice(0, -1);
        if (trimmed.length === 0) this.heldChunks.pop();
        else this.heldChunks[lastIdx] = trimmed;
      }
      break;
    }
  }

  private flushPendingLineBreak(): void {
    if (this.pendingLineBreak) {
      const br = this.pendingLineBreak;
      this.pendingLineBreak = '';
      this.emitChunk(br);
    }
  }

  private process(input: string): void {
    let remaining = input;
    while (remaining.length > 0) {
      if (this.state === 'normal') {
        remaining = this.processNormal(remaining);
      } else if (this.state === 'hold-warning') {
        remaining = this.processHoldWarning(remaining);
      } else if (this.state === 'hold-executor-with-reasoning') {
        remaining = this.processHoldExecutorWithReasoning(remaining);
      } else if (this.state === 'notice-line2') {
        remaining = this.processNoticeLine2(remaining);
      } else {
        remaining = this.processNoticeLine3(remaining);
      }
    }
  }

  private processNormal(chunk: string): string {
    if (this.atLineStart) {
      // Combine split CRLF across chunks.
      if (this.pendingLineBreak === '\r' && chunk.startsWith('\n')) {
        this.pendingLineBreak = '\r\n';
        return chunk.slice(1);
      }
      // Leading line break at line start: hold at most one pending break right before a possible `⚠`.
      if (chunk.startsWith('\r\n')) {
        this.flushPendingLineBreak();
        this.pendingLineBreak = '\r\n';
        return chunk.slice(2);
      }
      if (chunk.startsWith('\n') || chunk.startsWith('\r')) {
        this.flushPendingLineBreak();
        this.pendingLineBreak = chunk[0]!;
        return chunk.slice(1);
      }
      if (couldStartWarningBanner(chunk, this.allowBareLocationBanner())) {
        this.leadingBreak = this.pendingLineBreak;
        this.pendingLineBreak = '';
        this.heldChunks = [];
        this.heldLine = '';
        this.state = 'hold-warning';
        return chunk;
      }
      // Definitely not a banner at this line start.
      this.flushPendingLineBreak();
    }

    // Fast path: no potential banner start after a line break and does not end with a line break -> emit whole chunk verbatim!
    if (!mayContainMidChunkBannerStart(chunk, this.allowBareLocationBanner())) {
      this.emitChunk(chunk);
      this.atLineStart = false;
      return '';
    }

    // Find earliest line break (`\r\n`, `\n`, or trailing `\r`).
    const nlIdx = chunk.indexOf('\n');
    const crIdx = chunk.indexOf('\r');

    if (nlIdx === -1) {
      if (crIdx === chunk.length - 1) {
        if (crIdx > 0) this.emitChunk(chunk.slice(0, crIdx));
        this.pendingLineBreak = '\r';
        this.atLineStart = true;
        return '';
      }
      this.emitChunk(chunk);
      this.atLineStart = false;
      return '';
    }

    if (nlIdx > 0 && chunk[nlIdx - 1] === '\r') {
      const before = chunk.slice(0, nlIdx - 1);
      if (before.length > 0) this.emitChunk(before);
      this.pendingLineBreak = '\r\n';
      this.atLineStart = true;
      return chunk.slice(nlIdx + 1);
    }

    const before = chunk.slice(0, nlIdx);
    if (before.length > 0) this.emitChunk(before);
    this.pendingLineBreak = '\n';
    this.atLineStart = true;
    return chunk.slice(nlIdx + 1);
  }

  private processHoldWarning(chunk: string): string {
    // Handle split CRLF where previous chunk ended in '\r' and this starts with '\n'.
    if (this.heldLine.endsWith('\r') && chunk.startsWith('\n')) {
      this.heldLine = this.heldLine.slice(0, -1);
      this.stripTrailingCrFromHeldChunks();
      return this.resolveCompletedWarningLine('\r\n', chunk.slice(1));
    }

    const { head, eol, rest } = splitFirstLineBreak(chunk);
    if (head.length > 0) {
      this.heldChunks.push(head);
      this.heldLine += head;
    }

    const cleanLine =
      eol === '' && this.heldLine.endsWith('\r') ? this.heldLine.slice(0, -1) : this.heldLine;
    if (eol !== '') {
      this.heldLine = cleanLine;
      return this.resolveCompletedWarningLine(eol, rest);
    }

    // Streaming pre-EOL fast checks (immediate fatal banners & incomplete warning prefix holdback).
    const apiMatch = API_ERROR_ATTEMPT_RE.exec(cleanLine);
    if (apiMatch) {
      this.handleApiErrorAttempt(apiMatch[1], apiMatch[2], false);
      return '';
    }
    const immediateFatal = classifyImmediateFatalWarning(cleanLine, this.allowBareLocationBanner());
    if (immediateFatal) {
      this.clearHeld();
      this.state = 'normal';
      throw immediateFatal;
    }
    const failedPrecondition = matchFailedPreconditionLine(cleanLine, false);
    if (failedPrecondition.matched) {
      if (failedPrecondition.error) {
        this.clearHeld();
        this.state = 'normal';
        throw failedPrecondition.error;
      }
      return '';
    }
    if (
      isQuotaReachedLine(cleanLine) ||
      cleanLine.startsWith(ACP_AGENT_EXECUTOR_ERROR_PREFIX) ||
      isModelUnavailableLine(cleanLine, this.allowBareLocationBanner()) ||
      cleanLine.trimEnd() === MODEL_INVALID_OUTPUT_LINE ||
      isAttemptDiscardedLine(cleanLine) ||
      cleanLine.startsWith(PREVIOUS_RESPONSE_PREFIX) ||
      couldBeWarningBannerPrefix(cleanLine, this.allowBareLocationBanner())
    ) {
      return '';
    }

    const lead = this.leadingBreak;
    const chunks = this.heldChunks;
    this.clearHeld();
    this.state = 'normal';
    if (lead) this.emitChunk(lead);
    for (const c of chunks) this.emitChunk(c);
    this.atLineStart = false;
    return '';
  }

  private tryHandleCompletedWarningLine(cleanLine: string, eol: string, atEof: boolean): boolean {
    const apiMatch = API_ERROR_ATTEMPT_RE.exec(cleanLine);
    if (apiMatch) {
      this.handleApiErrorAttempt(apiMatch[1], apiMatch[2], true);
      return true;
    }
    const immediateFatal = classifyImmediateFatalWarning(cleanLine, this.allowBareLocationBanner());
    if (immediateFatal) {
      this.clearHeld();
      this.state = 'normal';
      throw immediateFatal;
    }
    const failedPrecondition = matchFailedPreconditionLine(cleanLine, true);
    if (failedPrecondition.error) {
      this.clearHeld();
      this.state = 'normal';
      throw failedPrecondition.error;
    }
    if (isQuotaReachedLine(cleanLine)) {
      this.clearHeld();
      this.state = 'normal';
      throw createQuotaReachedError(cleanLine);
    }
    if (cleanLine.startsWith(ACP_AGENT_EXECUTOR_ERROR_PREFIX)) {
      if (!atEof && this.options.hasReasoning?.()) {
        this.heldChunks.push(eol);
        this.executorAccumulated = `${cleanLine}${eol}`;
        this.executorTail = '';
        this.state = 'hold-executor-with-reasoning';
        return true;
      }
      if (
        isAcpAgentExecutorErrorFrame(cleanLine, this.options.hasReasoning?.() ? 'reasoning' : '')
      ) {
        this.clearHeld();
        this.state = 'normal';
        throw new AntigravityAcpExecutorError(classifyAcpExecutorErrorStage(cleanLine));
      }
      return false;
    }
    if (isModelUnavailableLine(cleanLine, this.allowBareLocationBanner())) {
      this.handleModelUnavailableHit(1, cleanLine);
      return true;
    }
    if (cleanLine.trimEnd() === MODEL_INVALID_OUTPUT_LINE) {
      this._invalidOutputSeen = true;
      this.clearHeld();
      this.state = 'normal';
      this.atLineStart = true;
      return true;
    }
    if (isAttemptDiscardedLine(cleanLine)) {
      this.clearHeld();
      this.triggerAttemptDiscarded();
      this.state = atEof ? 'normal' : 'notice-line2';
      this.atLineStart = true;
      return true;
    }
    if (cleanLine.startsWith(PREVIOUS_RESPONSE_PREFIX)) {
      this.clearHeld();
      if (isPreviousResponseDiscardLine(cleanLine)) this.triggerAttemptDiscarded();
      this.state = atEof ? 'normal' : 'notice-line2';
      this.atLineStart = true;
      return true;
    }
    return false;
  }

  private resolveCompletedWarningLine(eol: string, rest: string): string {
    if (this.tryHandleCompletedWarningLine(this.heldLine, eol, false)) return rest;
    const lead = this.leadingBreak;
    const chunks = this.heldChunks;
    this.clearHeld();
    this.state = 'normal';
    if (lead) this.emitChunk(lead);
    for (const c of chunks) this.emitChunk(c);
    this.pendingLineBreak = eol;
    this.atLineStart = true;
    return rest;
  }

  private processHoldExecutorWithReasoning(chunk: string): string {
    this.executorTail += chunk;
    this.executorAccumulated += chunk;
    // As soon as a separate prose paragraph follows a blank line after reasoning, it is not a crash frame.
    // Emit only the first line + its initial line break, then re-filter the entire tail in normal mode.
    if (/\r?\n\s*\r?\n\S/.test(this.executorAccumulated.trim())) {
      const lead = this.leadingBreak;
      const firstLineChunks = this.heldChunks;
      const tail = this.executorTail;
      this.clearHeld();
      this.state = 'normal';
      this.atLineStart = true;
      if (lead) this.emitChunk(lead);
      for (const c of firstLineChunks) this.emitChunk(c);
      return tail;
    }
    return '';
  }

  private processNoticeLine2(chunk: string): string {
    if (this.heldLine.endsWith('\r') && chunk.startsWith('\n')) {
      const clean = this.heldLine.slice(0, -1);
      this.stripTrailingCrFromHeldChunks();
      return this.finishNoticeLine2(clean, '\r\n', chunk.slice(1));
    }

    const { head, eol, rest } = splitFirstLineBreak(chunk);
    if (head.length > 0) {
      this.heldChunks.push(head);
      this.heldLine += head;
    }
    const clean =
      eol === '' && this.heldLine.endsWith('\r') ? this.heldLine.slice(0, -1) : this.heldLine;

    if (eol !== '') {
      return this.finishNoticeLine2(clean, eol, rest);
    }

    if (
      clean.startsWith('Please ') ||
      'Please '.startsWith(clean) ||
      couldBeRetriesRemainingPrefix(clean)
    ) {
      return '';
    }

    // capNoticeEnd: diverged mid-line -> re-process buffered text in normal mode from line start.
    const replay = this.heldLine;
    this.clearHeld();
    this.state = 'normal';
    this.atLineStart = true;
    return replay;
  }

  private finishNoticeLine2(clean: string, eol: string, rest: string): string {
    if (clean.startsWith('Please ')) {
      this.clearHeld();
      this.state = 'notice-line3';
      this.atLineStart = true;
      return rest;
    }
    if (RETRIES_REMAINING_RE.test(clean)) {
      this.clearHeld();
      this.state = 'normal';
      this.atLineStart = true;
      return rest;
    }
    // capNoticeEnd: not part of notice -> replay full line + eol + rest in normal mode.
    const replay = `${clean}${eol}${rest}`;
    this.clearHeld();
    this.state = 'normal';
    this.atLineStart = true;
    return replay;
  }

  private processNoticeLine3(chunk: string): string {
    if (this.heldLine.endsWith('\r') && chunk.startsWith('\n')) {
      const clean = this.heldLine.slice(0, -1);
      this.stripTrailingCrFromHeldChunks();
      return this.finishNoticeLine3(clean, '\r\n', chunk.slice(1));
    }

    const { head, eol, rest } = splitFirstLineBreak(chunk);
    if (head.length > 0) {
      this.heldChunks.push(head);
      this.heldLine += head;
    }
    const clean =
      eol === '' && this.heldLine.endsWith('\r') ? this.heldLine.slice(0, -1) : this.heldLine;

    if (eol !== '') {
      return this.finishNoticeLine3(clean, eol, rest);
    }

    if (couldBeRetriesRemainingPrefix(clean)) {
      return '';
    }

    // capNoticeEnd: diverged mid-line -> replay in normal mode.
    const replay = this.heldLine;
    this.clearHeld();
    this.state = 'normal';
    this.atLineStart = true;
    return replay;
  }

  private finishNoticeLine3(clean: string, eol: string, rest: string): string {
    if (RETRIES_REMAINING_RE.test(clean)) {
      this.clearHeld();
      this.state = 'normal';
      this.atLineStart = true;
      return rest;
    }
    // capNoticeEnd: replay full line + eol + rest in normal mode.
    const replay = `${clean}${eol}${rest}`;
    this.clearHeld();
    this.state = 'normal';
    this.atLineStart = true;
    return replay;
  }
}
