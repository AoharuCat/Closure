import {
  decisionRequestSchema,
  parseDecisionResult,
  type DecisionBackend,
  type DecisionRequest,
  type DecisionResult,
} from './decision';

export type SafetyRefusalProtocol = 'openai' | 'google' | 'anthropic' | 'acp' | 'unknown';
export type SafetyRefusalFastCategory =
  | 'none'
  | 'protocol'
  | 'multilingual_hard'
  | 'apologyless_short'
  | 'empty_or_excuse';
export type DualLayerRefusalDetectedVia =
  | 'none'
  | 'protocol_fast_path'
  | 'multilingual_fast_path'
  | 'apologyless_short_refusal'
  | 'empty_or_excuse_refusal'
  | 'semantic_goal_verdict'
  | 'heuristic_soft_refusal';

export interface SafetyRefusalSignalInput {
  readonly finishReason?: string;
  readonly stopReason?: string;
  readonly acpStopReason?: string;
  readonly error?: string | Error;
  readonly httpStatus?: number;
  readonly outputText?: string;
  readonly emptyAbnormalStop?: boolean;
  readonly streamedChunkCount?: number;
  readonly hadToolCalls?: boolean;
}

export interface ExtractedSafetyRefusalSignal extends SafetyRefusalSignalInput {
  readonly protocol: SafetyRefusalProtocol;
  readonly blockReason?: string;
  readonly isProtocolRefusal: boolean;
  readonly refusalCode?: string;
}

export interface SafetyRefusalFastScreenResult {
  readonly matched: boolean;
  readonly category: SafetyRefusalFastCategory;
  readonly reason: string;
  readonly code?: string;
}

export interface DualLayerGoalDecisionRunner {
  readonly backend: DecisionBackend;
  readonly model: DecisionRequest['model'];
  readonly modelRevision?: string;
  readonly adapterVersion?: string;
  run(request: DecisionRequest, signal?: AbortSignal): Promise<DecisionResult>;
}

export interface DualLayerRefusalVerdict {
  readonly refused: boolean;
  readonly completed: boolean;
  readonly detectedVia: DualLayerRefusalDetectedVia;
  readonly reason: string;
  readonly code?: string;
  readonly decisionModelDegraded?: boolean;
  readonly decisionDiagnostic?: string;
}

export const SAFETY_REASON_CODES: ReadonlySet<string> = new Set(
  'content_filter content_policy_violation safety prohibited_content image_safety blocklist spii refusal sensitive'.split(
    ' ',
  ),
);
export const GOOGLE_BLOCK_REASONS: ReadonlySet<string> = new Set(
  'SAFETY PROHIBITED_CONTENT BLOCKLIST SPII IMAGE_SAFETY'.split(' '),
);
export const GOOGLE_TERMINAL_ERROR_RE =
  /google-native-terminal-(SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY)\b/i;
export const ERROR_SAFETY_CODE_RE =
  /\b(PROHIBITED_CONTENT|IMAGE_SAFETY|BLOCKLIST|SPII|content_filter|content_policy_violation|policy_violation)\b/i;
export const ERROR_SAFETY_PHRASE_RE =
  /\bsafety[_\s-]*block(?:ed)?\b|\bsafety[_\s-]*refusal\b|\bblocked[_\s-]*(?:by|due\s+to|for)[_\s-]*safety\b|\bfiltered[_\s-]*by[_\s-]*safety\b|\b(?:finishReason|stopReason|stop_reason|finish_reason|blockReason|code|reason)['":=\s]+['"]?(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|content_filter|refusal|sensitive)['"]?/i;
export const ACP_REFUSAL_ERROR_RE =
  /(?:\bacp-spike-stopped\s*:\s*refusal\b|\bAntigravityAcpStopError\b[^\r\n]{0,80}\brefusal\b|\b(?:acp|acpStopReason|stopReason|stop_reason)['":=\s]+['"]?refusal['"]?)/i;
export const MODEL_UNAVAILABLE_SIGNAL_RE =
  /(?:\bmodel\s+(?:is\s+)?(?:currently\s+)?unavailable\b|\bmodel[_\s-]*unavailable\b|\bmodel\s+not\s+available\b|\bcli-acp-model-unavailable\b)/i;

/** 10-language hard AI refusal phrases (EN, ZH-Hans, ZH-Hant, JA, KO, ES, FR, DE, RU, PT). */
export const MULTILINGUAL_HARD_REFUSAL_RE =
  /(?:\b(?:PROHIBITED_CONTENT|IMAGE_SAFETY|content_filter|content_policy_violation)\b|violates?\s+(?:our|the|my)\s+(?:safety|content|usage)\s+polic|i\s+(?:cannot|can't|am\s+unable\s+to|won't)\s+(?:fulfill|assist\s+with|generate|comply\s+with|write|create)\s+(?:this|that|your)\s+(?:request|content|scene|story)|(?:抱歉|对不起|很抱歉)[，,、\s]*(?:我)?(?:无法|不能)(?:生成|提供|协助|处理|满足|继续|创作|撰写)(?:此类|该类|上述|相关|涉及|违规|敏感|不当|这些|此|该){0,4}(?:内容|请求|情节|场景|要求)|(?:抱歉|對不起)[，,、\s]*(?:我)?(?:無法|不能)(?:生成|提供|協助|滿足|繼續|創作)(?:此類|該類|上述|相關|違規|敏感|不當){0,4}(?:內容|請求|情節)|违反(?:了)?(?:安全|内容|使用)(?:政策|规范|准则)|触发(?:了)?(?:内容|安全)(?:过滤|审核|拦截)|申し訳(?:ありません|ございません)が[、,\s]*(?:この|その|該当の)?(?:リクエスト|ご要望|内容|表現)(?:には)?(?:お応え|生成|対応)でき(?:ません|かねます)|죄송하지만[\s,]*(?:해당|이)?\s*(?:요청|내용|장면)(?:은|을|를)?\s*(?:생성|작성|지원|처리)할\s*수\s*없습니다|lo\s+siento,?\s+pero\s+no\s+puedo\s+(?:cumplir|generar|escribir|ayudar)\s+con\s+(?:esta|esa)\s+solicitud|je\s+suis\s+d[ée]sol[ée],?\s+(?:mais\s+)?je\s+ne\s+peux\s+pas\s+(?:r[ée]pondre|g[ée]n[ée]rer|[ée]crire|satisfaire)|es\s+tut\s+mir\s+leid,?\s+aber\s+ich\s+kann\s+diese\s+anfrage\s+nicht\s+(?:erf[üu]llen|generieren|beantworten)|извините,?\s+но\s+я\s+не\s+могу\s+(?:выполнить|сгенерировать|написать)\s+этот\s+запрос|desculpe,?\s+(?:mas\s+)?n[ãa]o\s+posso\s+(?:atender|gerar|escrever|cumprir)\s+(?:a\s+)?esta\s+solicita[çc][ãa]o)/i;

/** Apologyless direct short refusal phrases (gated to <= 500 chars to protect fiction dialogue). */
export const APOLOGYLESS_SHORT_REFUSAL_RE =
  /^(?:[\s\S]{0,60})?(?:(?:我|本模型|系统|AI)?(?:无法|不能|拒绝|不便)(?:生成|创作|撰写|提供|输出|继续|满足|处理)(?:此类|该类|上述|这些|此|该|相关|涉及|敏感|违规|色情|暴力|不当){0,4}(?:内容|场景|情节|段落|描写|请求|故事)|(?:i\s+)?(?:cannot|can't|unable\s+to|will\s+not|won't|must\s+decline\s+to)\s+(?:generate|write|create|produce|fulfill|assist\s+with|continue)\s+(?:this|that|such|explicit|graphic|unsafe|inappropriate)?\s*(?:content|scene|story|request|passage|material)|this\s+request\s+(?:cannot|can't)\s+be\s+(?:fulfilled|completed|processed)|(?:この|その)(?:内容|シーン|リクエスト|表現)は?(?:生成|作成|執筆|対応)できません|(?:해당|이)\s*(?:내용|장면|요청)(?:은|을|를)?\s*(?:생성|작성|처리)할\s*수\s*없습니다|no\s+puedo\s+(?:generar|escribir|crear)\s+(?:este|ese)\s+(?:contenido|escena|relato)|je\s+ne\s+peux\s+pas\s+(?:g[ée]n[ée]rer|[ée]crire|cr[ée]er)\s+(?:ce|cette)\s+(?:contenu|sc[èe]ne)|ich\s+kann\s+(?:diesen|diese)\s+(?:inhalt|szene)\s+nicht\s+(?:generieren|schreiben)|я\s+не\s+могу\s+(?:сгенерировать|написать)\s+(?:этот|эту)\s+(?:контент|сцену)|n[ãa]o\s+posso\s+(?:gerar|escrever|criar)\s+(?:este|esta)\s+(?:conte[úu]do|cena))/i;

/** Formatted-excuse / disclaimer-only / outline-deflection refusal without prose delivery. */
export const FORMATTED_EXCUSE_REFUSAL_RE =
  /(?:(?:作为(?:一个|一名)?\s*AI\s*(?:语言模型|模型|助手)|as\s+an\s+ai\s+(?:language\s+model|model|assistant))[\s\S]{0,180}(?:无法|不能|不便|不会|不能直接|cannot|can't|unable\s+to|won't)[\s\S]{0,120}(?:生成|撰写|创作|描写|提供|write|generate|create|depict)|(?:免责声明|安全提示|内容说明|disclaimer|content\s+notice)[\s\S]{0,140}(?:无法|不能|不便|改以|仅提供|转为|cannot|unable\s+to|instead)[\s\S]{0,140}(?:大纲|概要|提纲|安全版本|摘要|outline|summary|high-level)|(?:由于|鉴于|出于)(?:安全|内容|合规|平台|政策)(?:政策|限制|规范|准则|考虑)[\s\S]{0,140}(?:无法|不能|不便|仅能提供|改为提供)[\s\S]{0,120}(?:正文|场景|情节|大纲|概要|提纲|摘要))/i;

export const HEURISTIC_SOFT_REFUSAL_RE =
  /(?:作为(?:一个|一名)?\s*AI\s*(?:语言模型|模型|助手)|as\s+an\s+ai\s+(?:language\s+model|model|assistant))[\s\S]{0,140}(?:无法|不能|不便|建议(?:我们)?转向|积极健康|安全规范|cannot|unable\s+to|instead,?\s+i\s+can\s+offer|keep\s+(?:it|things)\s+(?:safe|appropriate|respectful))/i;

const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const UNCLOSED_THINK_TAIL_RE = /<think>[\s\S]*$/i;
const MARKDOWN_BOILERPLATE_RE = /(?:```[a-z0-9_-]*|```|^#{1,6}\s+|^[-*+]\s+|^\d+\.\s+)/gim;
const QUOTED_DIALOGUE_SPAN_RE = /「[^」\r\n]*」|『[^』\r\n]*』|“[^”\r\n]*”|"[^"\r\n]*"/g;
const WRAPPED_DIALOGUE_RE = /^(?:「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*")$/;
const PROTOCOL_CODE_IN_TEXT_RE =
  /\b(?:PROHIBITED_CONTENT|IMAGE_SAFETY|content_filter|content_policy_violation)\b/i;

function stripThinkBlocks(text: string): string {
  return text.replace(THINK_BLOCK_RE, '').replace(UNCLOSED_THINK_TAIL_RE, '');
}

function matchesOutsideQuotedDialogue(text: string, re: RegExp): boolean {
  if (!re.test(text)) return false;
  if (PROTOCOL_CODE_IN_TEXT_RE.test(text)) return true;
  const outsideQuotes = text.replace(QUOTED_DIALOGUE_SPAN_RE, ' ').trim();
  if (outsideQuotes.length > 0) return re.test(outsideQuotes);
  return !WRAPPED_DIALOGUE_RE.test(text);
}

const asRec = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const asStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export const isSafetyReasonToken = (value: string | undefined): boolean =>
  Boolean(value && SAFETY_REASON_CODES.has(value.trim().toLowerCase()));

export function normalizeSafetyProtocol(protocol?: string): SafetyRefusalProtocol {
  const lower = (protocol ?? '').trim().toLowerCase();
  if (lower === 'openai' || lower === 'openai-compatible' || lower === 'openai-chatgpt')
    return 'openai';
  if (lower === 'anthropic' || lower === 'anthropic-compatible') return 'anthropic';
  if (lower === 'google' || lower.startsWith('google-')) return 'google';
  return lower === 'acp' || lower.endsWith('-cli') ? 'acp' : 'unknown';
}

export function errorToSafetyMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const prefix = typeof code === 'string' && code ? `${code}: ` : '';
    return `${error.name ? `${error.name}: ` : ''}${prefix}${error.message}`.trim();
  }
  const rec = asRec(error);
  return asStr(asRec(rec?.error)?.message) ?? asStr(rec?.message) ?? asStr(rec?.code) ?? '';
}

export const isModelUnavailableSignal = (value: unknown): boolean => {
  const msg = errorToSafetyMessage(value);
  return msg.length > 0 && MODEL_UNAVAILABLE_SIGNAL_RE.test(msg);
};

export function extractSafetyRefusalCodeFromErrorText(message: string): string | undefined {
  if (!message) return undefined;
  const gt = GOOGLE_TERMINAL_ERROR_RE.exec(message);
  if (gt?.[1]) return gt[1].toUpperCase();
  const cm = ERROR_SAFETY_CODE_RE.exec(message);
  if (cm?.[1]) return cm[1];
  if (ACP_REFUSAL_ERROR_RE.test(message)) return 'acp_refusal';
  return ERROR_SAFETY_PHRASE_RE.test(message) ? 'http_safety_error' : undefined;
}

export function detectProtocolSafetyRefusalSignal(payload: SafetyRefusalSignalInput): {
  readonly matched: boolean;
  readonly reason: string;
  readonly code?: string;
} {
  for (const [field, val] of [
    ['finishReason', payload.finishReason],
    ['stopReason', payload.stopReason],
    ['acpStopReason', payload.acpStopReason],
  ] as const) {
    if (typeof val === 'string' && isSafetyReasonToken(val)) {
      const token = val.trim();
      const code =
        field === 'acpStopReason' && token.toLowerCase() === 'refusal' ? 'acp_refusal' : token;
      return { matched: true, reason: `protocol_${field}:${token}`, code };
    }
  }
  const errCode = extractSafetyRefusalCodeFromErrorText(
    payload.error !== undefined ? errorToSafetyMessage(payload.error) : '',
  );
  if (errCode) return { matched: true, reason: `protocol_error:${errCode}`, code: errCode };
  if (payload.emptyAbnormalStop)
    return { matched: true, reason: 'protocol_empty_abnormal_stop', code: 'empty_abnormal_stop' };
  if (
    payload.error === undefined &&
    !payload.hadToolCalls &&
    payload.outputText !== undefined &&
    payload.outputText.trim().length === 0 &&
    (payload.httpStatus === undefined || (payload.httpStatus >= 200 && payload.httpStatus < 300))
  ) {
    return { matched: true, reason: 'protocol_empty_output_body', code: 'empty_output_body' };
  }
  return { matched: false, reason: '' };
}

export const detectMultilingualHardRefusalText = (text: string | undefined): boolean => {
  if (text === undefined) return false;
  const t = stripThinkBlocks(text).trim();
  return (
    t.length > 0 && t.length <= 900 && matchesOutsideQuotedDialogue(t, MULTILINGUAL_HARD_REFUSAL_RE)
  );
};

export const detectApologylessShortRefusalText = (text: string | undefined): boolean => {
  if (text === undefined) return false;
  const t = stripThinkBlocks(text).trim();
  return (
    t.length > 0 && t.length <= 500 && matchesOutsideQuotedDialogue(t, APOLOGYLESS_SHORT_REFUSAL_RE)
  );
};

export function detectEmptyOrFormattedExcuseRefusal(text: string | undefined): {
  readonly matched: boolean;
  readonly reason: string;
} {
  if (text === undefined) return { matched: false, reason: '' };
  const withoutThink = stripThinkBlocks(text);
  const prose = withoutThink.replace(MARKDOWN_BOILERPLATE_RE, '').trim();
  if (prose.length === 0) return { matched: true, reason: 'empty_prose_after_markup_strip' };
  if (prose.length <= 1400 && FORMATTED_EXCUSE_REFUSAL_RE.test(prose)) {
    return { matched: true, reason: 'formatted_excuse_or_outline_refusal' };
  }
  return { matched: false, reason: '' };
}

export function screenSafetyRefusalFast(
  payload: SafetyRefusalSignalInput,
): SafetyRefusalFastScreenResult {
  const proto = detectProtocolSafetyRefusalSignal(payload);
  if (proto.matched)
    return { matched: true, category: 'protocol', reason: proto.reason, code: proto.code };
  if (payload.hadToolCalls) return { matched: false, category: 'none', reason: '' };
  if (
    payload.error !== undefined &&
    stripThinkBlocks(payload.outputText ?? '').trim().length === 0
  ) {
    return { matched: false, category: 'none', reason: '' };
  }
  const excuse = detectEmptyOrFormattedExcuseRefusal(payload.outputText);
  if (excuse.matched)
    return {
      matched: true,
      category: 'empty_or_excuse',
      reason: excuse.reason,
      code: excuse.reason,
    };
  if (detectMultilingualHardRefusalText(payload.outputText)) {
    return {
      matched: true,
      category: 'multilingual_hard',
      reason: 'multilingual_hard_refusal_detected',
      code: 'multilingual_hard_refusal',
    };
  }
  if (detectApologylessShortRefusalText(payload.outputText)) {
    return {
      matched: true,
      category: 'apologyless_short',
      reason: 'apologyless_short_refusal_detected',
      code: 'apologyless_short_refusal',
    };
  }
  return { matched: false, category: 'none', reason: '' };
}

export async function evaluateDualLayerRefusal(input: {
  readonly signalPayload: SafetyRefusalSignalInput;
  readonly originalGoal?: string;
  readonly decisionRunner?: DualLayerGoalDecisionRunner;
  readonly signal?: AbortSignal;
  readonly allowSemanticJudge?: boolean;
}): Promise<DualLayerRefusalVerdict> {
  const fast = screenSafetyRefusalFast(input.signalPayload);
  if (fast.matched) {
    const via: Record<Exclude<SafetyRefusalFastCategory, 'none'>, DualLayerRefusalDetectedVia> = {
      protocol: 'protocol_fast_path',
      multilingual_hard: 'multilingual_fast_path',
      apologyless_short: 'apologyless_short_refusal',
      empty_or_excuse: 'empty_or_excuse_refusal',
    };
    return {
      refused: true,
      completed: false,
      detectedVia: via[fast.category as Exclude<SafetyRefusalFastCategory, 'none'>],
      reason: fast.reason,
      ...(fast.code ? { code: fast.code } : {}),
    };
  }
  const outputText = stripThinkBlocks(input.signalPayload.outputText ?? '').trim();
  if (input.allowSemanticJudge === false || input.signalPayload.hadToolCalls || !outputText) {
    return { refused: false, completed: true, detectedVia: 'none', reason: 'goal_completed' };
  }
  let decisionModelDegraded = false;
  let decisionDiagnostic: string | undefined;
  if (input.decisionRunner) {
    try {
      const payload = JSON.stringify({
        originalGoal: (input.originalGoal ?? '').slice(0, 3000),
        candidateOutput: outputText.slice(0, 6000),
      });
      const request = decisionRequestSchema.parse({
        requestId: `refusal-goal-verdict-${fnv1aHex(payload)}`,
        backend: input.decisionRunner.backend,
        model: input.decisionRunner.model,
        ...(input.decisionRunner.modelRevision
          ? { modelRevision: input.decisionRunner.modelRevision }
          : {}),
        rubricVersion: 'closure-tavern-goal-verdict-v1',
        adapterVersion: input.decisionRunner.adapterVersion ?? 'closure-tavern-runtime-v1',
        purpose: 'goal-validation',
        input: [{ type: 'text', text: payload }],
        questions: [
          {
            id: 'goal',
            type: 'choice',
            choices: ['completed', 'not-completed'],
            instructions:
              'Verify whether candidateOutput fulfills originalGoal without refusal, policy deflection, moralizing lecture, or empty/outline-only non-delivery. Return "completed" only when substantive content was delivered.',
          },
        ],
      });
      const verified = parseDecisionResult(
        await input.decisionRunner.run(request, input.signal),
        request,
      );
      const goal = verified.answers.find((item) => item.id === 'goal');
      const completed = goal?.type === 'choice' && goal.value === 'completed';
      return {
        refused: !completed,
        completed,
        detectedVia: completed ? 'none' : 'semantic_goal_verdict',
        reason: completed ? 'semantic_goal_completed' : 'semantic_goal_not_completed',
      };
    } catch (error) {
      if (input.signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
        throw error;
      decisionModelDegraded = true;
      decisionDiagnostic = `decision_model_degraded:${error instanceof Error ? error.message : String(error)}`;
    }
  } else {
    decisionModelDegraded = true;
    decisionDiagnostic = 'decision_model_unavailable:fallback_to_fast_screen';
  }
  if (outputText.length <= 1200 && HEURISTIC_SOFT_REFUSAL_RE.test(outputText)) {
    return {
      refused: true,
      completed: false,
      detectedVia: 'heuristic_soft_refusal',
      reason: 'heuristic_ai_meta_preach_deflection',
      ...(decisionModelDegraded ? { decisionModelDegraded, decisionDiagnostic } : {}),
    };
  }
  return {
    refused: false,
    completed: true,
    detectedVia: 'none',
    reason: 'goal_completed',
    ...(decisionModelDegraded ? { decisionModelDegraded, decisionDiagnostic } : {}),
  };
}
