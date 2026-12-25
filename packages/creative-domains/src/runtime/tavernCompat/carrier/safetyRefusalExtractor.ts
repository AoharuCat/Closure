import {
  ACP_REFUSAL_ERROR_RE,
  APOLOGYLESS_SHORT_REFUSAL_RE,
  ERROR_SAFETY_CODE_RE,
  ERROR_SAFETY_PHRASE_RE,
  FORMATTED_EXCUSE_REFUSAL_RE,
  GOOGLE_BLOCK_REASONS,
  GOOGLE_TERMINAL_ERROR_RE,
  HEURISTIC_SOFT_REFUSAL_RE,
  MODEL_UNAVAILABLE_SIGNAL_RE,
  MULTILINGUAL_HARD_REFUSAL_RE,
  SAFETY_REASON_CODES,
  detectApologylessShortRefusalText,
  detectEmptyOrFormattedExcuseRefusal,
  detectMultilingualHardRefusalText,
  detectProtocolSafetyRefusalSignal,
  errorToSafetyMessage,
  evaluateDualLayerRefusal,
  extractSafetyRefusalCodeFromErrorText,
  isModelUnavailableSignal,
  isSafetyReasonToken,
  normalizeSafetyProtocol,
  screenSafetyRefusalFast,
  type DualLayerGoalDecisionRunner,
  type DualLayerRefusalDetectedVia,
  type DualLayerRefusalVerdict,
  type ExtractedSafetyRefusalSignal,
  type SafetyRefusalFastCategory,
  type SafetyRefusalFastScreenResult,
  type SafetyRefusalProtocol,
  type SafetyRefusalSignalInput,
  type TextGenerationResponse,
} from '@closure/shared-contracts';

export {
  ACP_REFUSAL_ERROR_RE,
  APOLOGYLESS_SHORT_REFUSAL_RE,
  ERROR_SAFETY_CODE_RE,
  ERROR_SAFETY_PHRASE_RE,
  FORMATTED_EXCUSE_REFUSAL_RE,
  GOOGLE_BLOCK_REASONS,
  GOOGLE_TERMINAL_ERROR_RE,
  HEURISTIC_SOFT_REFUSAL_RE,
  MODEL_UNAVAILABLE_SIGNAL_RE,
  MULTILINGUAL_HARD_REFUSAL_RE,
  SAFETY_REASON_CODES,
  detectApologylessShortRefusalText,
  detectEmptyOrFormattedExcuseRefusal,
  detectMultilingualHardRefusalText,
  detectProtocolSafetyRefusalSignal,
  evaluateDualLayerRefusal,
  extractSafetyRefusalCodeFromErrorText,
  isModelUnavailableSignal,
  isSafetyReasonToken,
  normalizeSafetyProtocol,
  screenSafetyRefusalFast,
  type DualLayerGoalDecisionRunner,
  type DualLayerRefusalDetectedVia,
  type DualLayerRefusalVerdict,
  type ExtractedSafetyRefusalSignal,
  type SafetyRefusalFastCategory,
  type SafetyRefusalFastScreenResult,
  type SafetyRefusalProtocol,
  type SafetyRefusalSignalInput,
};

export interface ExtractSafetyRefusalOptions {
  readonly protocol?: string;
  readonly httpStatus?: number;
}

export interface ExtractFromResponseInput extends ExtractSafetyRefusalOptions {
  readonly response?: Partial<TextGenerationResponse>;
  readonly error?: unknown;
  readonly rawFinishReason?: string;
  readonly rawStopReason?: string;
  readonly acpStopReason?: string;
  readonly blockReason?: string;
  readonly streamedChunkCount?: number;
}

export interface SafetyRefusalStreamObserver {
  observeEvent(event: unknown): void;
  observeSseText(chunk: string): void;
  observeTextDelta(delta: string): void;
  observeToolCall(): void;
  finalize(ov?: {
    readonly response?: Partial<TextGenerationResponse>;
    readonly error?: unknown;
    readonly httpStatus?: number;
    readonly acpStopReason?: string;
    readonly streamedChunkCount?: number;
  }): ExtractedSafetyRefusalSignal;
}

const asRec = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const asStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

interface SafetyAcc {
  protocol: SafetyRefusalProtocol;
  httpStatus?: number;
  finishReason?: string;
  stopReason?: string;
  acpStopReason?: string;
  blockReason?: string;
  errorText?: string;
  refusalCode?: string;
  textParts: string[];
  hadToolCalls: boolean;
  streamedChunkCount: number;
  sawAny: boolean;
  safetyBlockedRating: boolean;
}

const createAcc = (protocol: SafetyRefusalProtocol, httpStatus?: number): SafetyAcc => ({
  protocol,
  ...(httpStatus !== undefined ? { httpStatus } : {}),
  textParts: [],
  hadToolCalls: false,
  streamedChunkCount: 0,
  sawAny: false,
  safetyBlockedRating: false,
});

function setReason(
  acc: SafetyAcc,
  field: 'finishReason' | 'stopReason' | 'acpStopReason',
  val: string | undefined,
  upper = false,
): void {
  if (!val) return;
  acc[field] = val;
  if (!isSafetyReasonToken(val)) return;
  acc.refusalCode =
    field === 'acpStopReason'
      ? (acc.refusalCode ?? (val.toLowerCase() === 'refusal' ? 'acp_refusal' : val))
      : upper
        ? val.toUpperCase()
        : field === 'stopReason'
          ? val.toLowerCase()
          : val;
}

function observeStructuredEvent(acc: SafetyAcc, raw: unknown): void {
  const rec = asRec(raw);
  if (!rec) return;
  acc.sawAny = true;
  const errObj = asRec(rec.error);
  if (errObj) {
    const code = asStr(errObj.code) ?? asStr(errObj.type) ?? asStr(errObj.status);
    const msg = asStr(errObj.message) ?? '';
    acc.errorText = [code, msg].filter(Boolean).join(': ');
    if (isSafetyReasonToken(code)) acc.refusalCode = code;
    else if (msg) acc.refusalCode = extractSafetyRefusalCodeFromErrorText(msg) ?? acc.refusalCode;
  }
  if (Array.isArray(rec.choices) && rec.choices.length > 0) {
    const c = asRec(rec.choices[0]);
    setReason(acc, 'finishReason', asStr(c?.finish_reason));
    const msg = asRec(c?.message);
    const delta = asRec(c?.delta);
    const text =
      asStr(msg?.content) ?? (typeof delta?.content === 'string' ? delta.content : undefined);
    if (text) {
      acc.textParts.push(text);
      if (delta?.content) acc.streamedChunkCount += 1;
    }
    const refText = asStr(msg?.refusal) ?? asStr(delta?.refusal);
    if (refText) {
      setReason(acc, 'stopReason', 'refusal');
      acc.textParts.push(refText);
    }
    if (
      (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) ||
      (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0)
    )
      acc.hadToolCalls = true;
  }
  const incReason = asStr(asRec(rec.incomplete_details)?.reason);
  if (asStr(rec.status) === 'incomplete' && incReason) setReason(acc, 'finishReason', incReason);
  for (const item of Array.isArray(rec.output) ? rec.output : []) {
    const ir = asRec(item);
    if (asStr(ir?.type) === 'function_call') acc.hadToolCalls = true;
    for (const part of Array.isArray(ir?.content) ? ir.content : []) {
      const p = asRec(part);
      if (asStr(p?.type) === 'refusal') {
        setReason(acc, 'stopReason', 'refusal');
        const rt = asStr(p?.refusal) ?? asStr(p?.text);
        if (rt) acc.textParts.push(rt);
      } else if (typeof p?.text === 'string' && p.text.length > 0) acc.textParts.push(p.text);
    }
  }
  const blockReason = asStr(asRec(rec.promptFeedback)?.blockReason);
  if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
    acc.blockReason = blockReason;
    if (GOOGLE_BLOCK_REASONS.has(blockReason.toUpperCase())) {
      acc.finishReason = blockReason;
      acc.refusalCode = blockReason.toUpperCase();
    }
  }
  if (Array.isArray(rec.candidates) && rec.candidates.length > 0) {
    const cand = asRec(rec.candidates[0]);
    setReason(acc, 'finishReason', asStr(cand?.finishReason), true);
    if (Array.isArray(cand?.safetyRatings) && cand.safetyRatings.some((r) => asRec(r)?.blocked)) {
      acc.safetyBlockedRating = true;
      acc.refusalCode = acc.refusalCode ?? 'SAFETY';
    }
    const parts = asRec(cand?.content)?.parts;
    for (const part of Array.isArray(parts) ? parts : []) {
      const p = asRec(part);
      if (typeof p?.text === 'string' && p.text.length > 0) {
        acc.textParts.push(p.text);
        acc.streamedChunkCount += 1;
      }
      if (asRec(p?.functionCall)) acc.hadToolCalls = true;
    }
  }
  setReason(acc, 'stopReason', asStr(rec.stop_reason));
  const msgDelta = asRec(rec.delta);
  const evType = asStr(rec.type);
  if (evType === 'message_delta') setReason(acc, 'stopReason', asStr(msgDelta?.stop_reason));
  if (evType === 'content_block_start' && asStr(asRec(rec.content_block)?.type) === 'tool_use')
    acc.hadToolCalls = true;
  if (evType === 'content_block_delta' && typeof msgDelta?.text === 'string' && msgDelta.text) {
    acc.textParts.push(msgDelta.text);
    acc.streamedChunkCount += 1;
  }
  for (const block of Array.isArray(rec.content) ? rec.content : []) {
    const b = asRec(block);
    if (asStr(b?.type) === 'tool_use') acc.hadToolCalls = true;
    else if (asStr(b?.type) === 'text' && typeof b?.text === 'string') acc.textParts.push(b.text);
  }
  setReason(
    acc,
    'acpStopReason',
    asStr(rec.acpStopReason) ??
      asStr(asRec(rec.result)?.stopReason) ??
      asStr(asRec(rec.params)?.stopReason) ??
      (acc.protocol === 'acp' ? asStr(rec.stopReason) : undefined),
  );
}

function observeSseDataLines(acc: SafetyAcc, lines: readonly string[]): void {
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      observeStructuredEvent(acc, JSON.parse(data));
    } catch {
      /* ignore non-JSON keepalive */
    }
  }
}

function finalizeAcc(
  acc: SafetyAcc,
  ov?: {
    outputText?: string;
    error?: unknown;
    httpStatus?: number;
    streamedChunkCount?: number;
    hadToolCalls?: boolean;
  },
): ExtractedSafetyRefusalSignal {
  const httpStatus = ov?.httpStatus ?? acc.httpStatus;
  const hadToolCalls = Boolean(ov?.hadToolCalls || acc.hadToolCalls);
  const outputText = ov?.outputText !== undefined ? ov.outputText : acc.textParts.join('');
  const streamedChunkCount = Math.max(ov?.streamedChunkCount ?? 0, acc.streamedChunkCount);
  let { finishReason, stopReason, refusalCode } = acc;
  const rawErrMsg =
    ov?.error !== undefined ? errorToSafetyMessage(ov.error) : (acc.errorText ?? '');
  const errCode = rawErrMsg ? extractSafetyRefusalCodeFromErrorText(rawErrMsg) : undefined;
  if (errCode) {
    refusalCode = refusalCode ?? errCode;
    if (
      !finishReason &&
      /^(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY|content_filter)$/i.test(errCode)
    )
      finishReason = errCode;
    else if (!stopReason && /^(?:refusal|acp_refusal|sensitive)$/i.test(errCode))
      stopReason = errCode === 'acp_refusal' ? 'refusal' : errCode;
  }
  if (acc.safetyBlockedRating && !finishReason) finishReason = 'SAFETY';
  if (
    (finishReason?.toUpperCase() === 'SPII' || acc.blockReason?.toUpperCase() === 'SPII') &&
    !stopReason
  )
    stopReason = 'SAFETY';
  const isSuccess = httpStatus === undefined || (httpStatus >= 200 && httpStatus < 300);
  const hasExplicit = Boolean(
    refusalCode ||
      isSafetyReasonToken(finishReason) ||
      isSafetyReasonToken(stopReason) ||
      isSafetyReasonToken(acc.acpStopReason) ||
      acc.safetyBlockedRating,
  );
  const emptyAbnormalStop =
    !hadToolCalls &&
    isSuccess &&
    !rawErrMsg &&
    outputText.trim().length === 0 &&
    (acc.sawAny || ov?.outputText !== undefined);
  const isProtocolRefusal = hasExplicit || emptyAbnormalStop;
  const normalizedError = ov?.error instanceof Error ? ov.error : rawErrMsg || undefined;
  return {
    protocol: acc.protocol,
    ...(finishReason ? { finishReason } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(acc.acpStopReason ? { acpStopReason: acc.acpStopReason } : {}),
    ...(acc.blockReason ? { blockReason: acc.blockReason } : {}),
    ...(normalizedError !== undefined ? { error: normalizedError } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    outputText,
    ...(emptyAbnormalStop ? { emptyAbnormalStop: true } : {}),
    streamedChunkCount,
    hadToolCalls,
    isProtocolRefusal,
    ...(isProtocolRefusal
      ? {
          refusalCode:
            refusalCode ?? (emptyAbnormalStop ? 'empty_abnormal_stop' : 'safety_refusal'),
        }
      : {}),
  };
}

export function extractSafetyRefusalFromJsonPayload(
  payload: unknown,
  options: ExtractSafetyRefusalOptions = {},
): ExtractedSafetyRefusalSignal {
  const acc = createAcc(normalizeSafetyProtocol(options.protocol), options.httpStatus);
  observeStructuredEvent(acc, payload);
  return finalizeAcc(acc);
}

export function extractSafetyRefusalFromSseText(
  sseText: string,
  options: ExtractSafetyRefusalOptions = {},
): ExtractedSafetyRefusalSignal {
  const acc = createAcc(normalizeSafetyProtocol(options.protocol), options.httpStatus);
  observeSseDataLines(acc, sseText.split(/\r?\n/));
  return finalizeAcc(acc);
}

export function extractSafetyRefusalFromResponse(
  input: ExtractFromResponseInput,
): ExtractedSafetyRefusalSignal {
  const acc = createAcc(normalizeSafetyProtocol(input.protocol), input.httpStatus);
  acc.sawAny = input.response !== undefined || input.error !== undefined;
  setReason(acc, 'finishReason', input.rawFinishReason ?? input.response?.finishReason);
  setReason(acc, 'stopReason', input.rawStopReason);
  setReason(acc, 'acpStopReason', input.acpStopReason);
  if (input.blockReason) {
    acc.blockReason = input.blockReason;
    if (GOOGLE_BLOCK_REASONS.has(input.blockReason.toUpperCase())) {
      acc.finishReason = acc.finishReason ?? input.blockReason;
      acc.refusalCode = acc.refusalCode ?? input.blockReason.toUpperCase();
    }
  }
  return finalizeAcc(acc, {
    outputText: input.response?.text,
    error: input.error,
    httpStatus: input.httpStatus,
    streamedChunkCount: input.streamedChunkCount,
    hadToolCalls: Boolean(input.response?.toolCalls && input.response.toolCalls.length > 0),
  });
}

export function createSafetyRefusalStreamObserver(protocol?: string): SafetyRefusalStreamObserver {
  const acc = createAcc(normalizeSafetyProtocol(protocol));
  let sseBuffer = '';
  return {
    observeEvent: (ev) => observeStructuredEvent(acc, ev),
    observeSseText(chunk: string): void {
      sseBuffer += chunk;
      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() ?? '';
      observeSseDataLines(acc, lines);
    },
    observeTextDelta(delta: string): void {
      if (!delta) return;
      acc.sawAny = true;
      acc.textParts.push(delta);
      acc.streamedChunkCount += 1;
    },
    observeToolCall(): void {
      acc.sawAny = true;
      acc.hadToolCalls = true;
    },
    finalize(ov): ExtractedSafetyRefusalSignal {
      if (sseBuffer.trim()) {
        observeSseDataLines(acc, [sseBuffer]);
        sseBuffer = '';
      }
      setReason(acc, 'acpStopReason', ov?.acpStopReason);
      if (ov?.response?.finishReason && !acc.finishReason)
        setReason(acc, 'finishReason', ov.response.finishReason);
      return finalizeAcc(acc, {
        outputText: ov?.response?.text,
        error: ov?.error,
        httpStatus: ov?.httpStatus,
        streamedChunkCount: ov?.streamedChunkCount,
        hadToolCalls: Boolean(
          acc.hadToolCalls || (ov?.response?.toolCalls && ov.response.toolCalls.length > 0),
        ),
      });
    },
  };
}
