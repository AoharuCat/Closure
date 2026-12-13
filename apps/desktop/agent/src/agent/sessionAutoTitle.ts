import { isCliProtocol } from '@closure/shared-contracts';
import type {
  ModelProtocol,
  ModelRef,
  SlotAssignment,
  TaskModelSlot,
} from '@closure/shared-contracts';
import type { GenerateOptions, GenerateResult } from '../provider/ipc-provider';
import type { SessionMessage, SessionState, SessionTitleSource } from '../types';
import { resolveTaskModel } from '../runtime/taskModelRouting';

export const SESSION_TITLE_SLOT_ORDER = ['extraction', 'dispatch', 'dialogue'] as const;
export type SessionTitleSlot = (typeof SESSION_TITLE_SLOT_ORDER)[number];

export const SESSION_TITLE_MAX_FALLBACK_CHARS = 24;
export const SESSION_TITLE_AI_TIMEOUT_MS = 8_000;
export const SESSION_TITLE_AI_MAX_TOKENS = 64;
export const SESSION_TITLE_PROMPT_INPUT_LIMIT = 600;
export const SESSION_TITLE_TASK_TYPE = 'session-title';

const STUB_CHAIN_AGENT_NAMES = new Set(['chapter-chain-dogfood', 'chapter-reextract']);

const PLACEHOLDER_TITLES = new Set([
  'new conversation',
  'new chat',
  'untitled',
  'untitled session',
  '新对话',
  '新会话',
  '未命名',
  '未命名会话',
  '无标题',
]);

export interface SessionTitleModelCandidate {
  readonly slot: SessionTitleSlot | 'default-http';
  readonly ref: ModelRef;
}

export interface SessionTitleModelMeta {
  readonly keyId: string;
  readonly modelId: string;
  readonly protocol: ModelProtocol;
  readonly capability?: string;
  readonly enabled?: boolean;
}

export type SessionTitleModelResolver = () => SessionTitleModelCandidate | undefined;

let _sessionTitleModelResolver: SessionTitleModelResolver | undefined;

/**
 * Injection seam (ADR-2): shell registers a fresh disk-config-backed selector so
 * the agent runtime never reads model/key files directly while strictly checking
 * real `key.protocol` via `isCliProtocol`.
 */
export function setSessionTitleModelResolver(fn: SessionTitleModelResolver | undefined): void {
  _sessionTitleModelResolver = fn;
}

export function resolveConfiguredSessionTitleModel(): SessionTitleModelCandidate | undefined {
  return _sessionTitleModelResolver?.();
}

export function normalizeSessionTitleSource(value: unknown): SessionTitleSource | undefined {
  return value === 'fallback' || value === 'auto' || value === 'manual' ? value : undefined;
}

/**
 * Only genuine user-authored messages (`role === 'user' && kind === undefined`)
 * may seed session titles; system-injected `session_state_note`, nudges, and
 * completion events are strictly excluded.
 */
export function isRealUserMessage(
  message: Pick<SessionMessage, 'role' | 'kind'> | undefined,
): boolean {
  return Boolean(message && message.role === 'user' && message.kind === undefined);
}

export function isEligibleForAutoTitle(
  session: Pick<
    SessionState,
    'sessionRole' | 'agentName' | 'titleSource' | 'messages' | 'branchFromMessageId'
  >,
): boolean {
  if (session.sessionRole === 'child') return false;
  if (STUB_CHAIN_AGENT_NAMES.has(session.agentName)) return false;
  if (
    session.titleSource === 'manual' ||
    session.titleSource === 'auto' ||
    session.titleSource === 'fallback'
  ) {
    return false;
  }
  if (session.sessionRole === 'fork' && session.branchFromMessageId) {
    const branchIdx = session.messages.findIndex((m) => m.id === session.branchFromMessageId);
    if (branchIdx >= 0) {
      return !session.messages.slice(branchIdx + 1).some((m) => isRealUserMessage(m));
    }
  }
  return !session.messages.some((m) => isRealUserMessage(m));
}

/**
 * Pure model selection policy (方案 1 — zero new settings):
 * `extraction` -> `dispatch` -> `dialogue` -> optional non-CLI HTTP fallback.
 * Strictly skips any key whose real protocol satisfies `isCliProtocol(protocol)`.
 */
export function selectSessionTitleModel(input: {
  resolveSlot?: (slot: TaskModelSlot) => SlotAssignment | undefined;
  resolveModelMeta: (ref: ModelRef) => SessionTitleModelMeta | undefined;
  fallbackRefs?: readonly ModelRef[];
}): SessionTitleModelCandidate | undefined {
  const slotLookup = input.resolveSlot ?? resolveTaskModel;

  const isUsableHttpTextModel = (ref: ModelRef): SessionTitleModelMeta | undefined => {
    const meta = input.resolveModelMeta(ref);
    if (!meta) return undefined;
    if (meta.enabled === false) return undefined;
    if (meta.capability !== undefined && meta.capability !== 'text') return undefined;
    if (isCliProtocol(meta.protocol)) return undefined;
    return meta;
  };

  for (const slot of SESSION_TITLE_SLOT_ORDER) {
    const assignment = slotLookup(slot);
    if (!assignment) continue;
    const usable = isUsableHttpTextModel({ keyId: assignment.keyId, modelId: assignment.modelId });
    if (usable) {
      return { slot, ref: { keyId: usable.keyId, modelId: usable.modelId } };
    }
  }

  for (const ref of input.fallbackRefs ?? []) {
    const usable = isUsableHttpTextModel(ref);
    if (usable) {
      return { slot: 'default-http', ref: { keyId: usable.keyId, modelId: usable.modelId } };
    }
  }

  return undefined;
}

function stripAttachmentAndSystemTags(text: string): string {
  // Strip rendered attachment header blocks (`[引用历史会话 ...]\n...\n---\n<user msg>`)
  let working = text;
  const sepIdx = working.indexOf('\n---\n');
  if (
    sepIdx >= 0 &&
    /^\s*\[(选段引用|引用章节|结构 pattern|引用参考材料|引用手艺指南|引用手艺卡|引用文件|图片引用|引用历史会话)/.test(
      working,
    )
  ) {
    const tail = working.slice(sepIdx + 5).trim();
    if (tail.length > 0) working = tail;
  }
  return working
    .replace(
      /<(attachment|attachments|selection|file|files|image|images|referenced_files|referenced_file|context|system-reminder|system_reminder)\b[^>]*>[\s\S]*?<\/\1>/gi,
      ' ',
    )
    .replace(/<(attachment|selection|file|image)\b[^>]*\/\s*>/gi, ' ')
    .replace(
      /^\s*\[(attachment|附件|file|文件|image|图片|selection|选区|引用历史会话)\s*[:：·][^\]]*\]\s*/gim,
      ' ',
    );
}

function stripMarkdownSyntax(text: string): string {
  // Remove fenced code blocks first; if the message is ONLY code, unwrap fences instead.
  const withoutFences = text.replace(/```[^\n]*\n?[\s\S]*?```/g, ' ');
  const base =
    withoutFences.trim().length > 0
      ? withoutFences
      : text.replace(/```[^\n]*\n?/g, ' ').replace(/```/g, ' ');

  return base
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>+\s?/g, '$1')
    .replace(/(^|\n)\s*(?:[-*+]|\d+[.)])\s+/g, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(
      /(^|[\s(（])([*_])([^\s*_](?:[^*_]*[^\s*_])?)\2(?=[\s)）.,!?;:，。！？；：]|$)/g,
      '$1$3',
    );
}

function stripAtFileMentions(text: string): string {
  const stripped = text.replace(/(^|[\s(（\[【])@[^\s,，。！？；;:)）\]】]+/g, '$1');
  if (stripped.trim().length > 0) return stripped;
  return text.replace(/(^|[\s(（\[【])@/g, '$1');
}

function smartTruncateTitle(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const hardLimit = Math.max(4, maxChars);
  const sliced = chars.slice(0, hardLimit).join('');

  // Prefer word boundary for space-separated Latin text when near the end.
  const cjkCount = (sliced.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  let candidate = sliced;
  if (cjkCount < sliced.length * 0.25) {
    const lastSpace = sliced.lastIndexOf(' ');
    if (lastSpace >= Math.floor(hardLimit * 0.6)) {
      candidate = sliced.slice(0, lastSpace);
    }
  }
  const cleanedTail = candidate.replace(/[\s,，、.;；:：!！?？\-—_/\\(\[（【]+$/g, '').trim();
  const body = cleanedTail.length > 0 ? cleanedTail : candidate.trim();
  return `${body}…`;
}

/**
 * Stage 1 (synchronous, zero-blocking): clean raw first user message into a crisp
 * ~20–24 char fallback title by stripping attachment tags, `@file` mentions,
 * Markdown syntax, and excess whitespace/newlines.
 */
export function sanitizeFallbackSessionTitle(
  rawContent: string,
  maxChars: number = SESSION_TITLE_MAX_FALLBACK_CHARS,
): string {
  if (typeof rawContent !== 'string' || rawContent.trim().length === 0) return '';
  let text = stripAttachmentAndSystemTags(rawContent);
  text = stripMarkdownSyntax(text);
  text = stripAtFileMentions(text);
  text = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!text) return '';
  return smartTruncateTitle(text, maxChars);
}

function stripOuterPairs(input: string): string {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['‘', '’'],
    ['`', '`'],
    ['《', '》'],
    ['【', '】'],
    ['「', '」'],
    ['『', '』'],
    ['(', ')'],
    ['（', '）'],
  ];
  let current = input.trim();
  let changed = true;
  while (changed && current.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (
        current.startsWith(open) &&
        current.endsWith(close) &&
        current.length > open.length + close.length
      ) {
        current = current.slice(open.length, -close.length).trim();
        changed = true;
      }
    }
  }
  return current;
}

/**
 * Stage 2 output normalizer: extracts a clean single-line short title (6–16 CJK chars
 * or ~3–7 English words) with no quotes, no `会话标题：` prefix, no `<think>` leakage,
 * and no newlines. Returns `null` if unusable.
 */
export function normalizeGeneratedSessionTitle(rawOutput: string): string | null {
  if (typeof rawOutput !== 'string' || rawOutput.trim().length === 0) return null;
  const withoutThinking = rawOutput
    .replace(/<(think|thinking|thought)>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1');

  const firstLine = withoutThinking
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  let cleaned = firstLine
    .replace(
      /^(?:会话标题|对话标题|主题标题|短标题|标题|主题|summary|session\s*title|chat\s*title|title|topic)\s*[:：\-—]\s*/i,
      '',
    )
    .replace(/^[-*•#\d.)\s]+/, '')
    .trim();

  // Iteratively strip trailing punctuation and wrapping quotes/brackets (e.g. `《标题》。` -> `标题`)
  for (let pass = 0; pass < 3; pass += 1) {
    const before = cleaned;
    cleaned = cleaned.replace(/[。！!？?；;：:.,]+$/g, '').trim();
    cleaned = stripOuterPairs(cleaned);
    cleaned = cleaned
      .replace(/^["'“”‘’`《》【】「」『』]+/, '')
      .replace(/["'“”‘’`《》【】「」『』]+$/, '')
      .replace(/[。！!？?；;：:.,]+$/g, '')
      .trim();
    if (cleaned === before) break;
  }
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim();

  if (cleaned.length < 2) return null;
  if (PLACEHOLDER_TITLES.has(cleaned.toLowerCase())) return null;

  const cjkCount = (cleaned.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  if (cjkCount >= cleaned.length * 0.3) {
    const chars = Array.from(cleaned);
    if (chars.length > 20) {
      cleaned = chars
        .slice(0, 18)
        .join('')
        .replace(/[\s,，、.;；:：\-—]+$/g, '')
        .trim();
    }
  } else {
    const words = cleaned.split(/\s+/).filter(Boolean);
    if (words.length > 8) {
      cleaned = words.slice(0, 7).join(' ');
    }
    if (cleaned.length > 48) {
      cleaned = smartTruncateTitle(cleaned, 48).replace(/…$/, '').trim();
    }
  }

  return cleaned.length >= 2 ? cleaned : null;
}

export const SESSION_TITLE_SYSTEM_PROMPT = [
  'You generate ultra-concise topic titles for a writing assistant conversation.',
  'Rules:',
  '- Match the language of the user message.',
  '- Chinese/Japanese/Korean: 6 to 16 characters. English/other Latin languages: 3 to 7 words.',
  '- Output ONLY the plain title on a single line.',
  '- No quotation marks, no 《》/【】 brackets, no prefix like "标题：" or "Title:", no trailing punctuation, no explanation.',
].join('\n');

export function buildSessionTitlePromptInput(rawUserContent: string): string {
  let cleaned = stripAttachmentAndSystemTags(rawUserContent);
  cleaned = stripAtFileMentions(cleaned);
  cleaned = cleaned
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > SESSION_TITLE_PROMPT_INPUT_LIMIT
    ? chars.slice(0, SESSION_TITLE_PROMPT_INPUT_LIMIT).join('')
    : cleaned;
}

export type SessionTitleGenerateFn = (
  messages: SessionMessage[],
  systemPrompt: string,
  tools: never[],
  abort: AbortSignal,
  options?: GenerateOptions,
) => Promise<GenerateResult>;

export async function generateAiSessionTitle(input: {
  sessionId: string;
  rawUserContent: string;
  modelRef: ModelRef;
  generateImpl: SessionTitleGenerateFn;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<string | null> {
  const promptInput = buildSessionTitlePromptInput(input.rawUserContent);
  if (!promptInput) return null;

  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? SESSION_TITLE_AI_TIMEOUT_MS;
  const onExternalAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) return null;
    input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as { unref?: () => void }).unref?.();

  try {
    const result = await input.generateImpl(
      [
        {
          id: `session-title-${input.sessionId}`,
          role: 'user',
          content: promptInput,
          createdAt: Date.now(),
        },
      ],
      SESSION_TITLE_SYSTEM_PROMPT,
      [],
      controller.signal,
      {
        modelRef: input.modelRef,
        thinking: { level: 'off' },
        maxTokens: SESSION_TITLE_AI_MAX_TOKENS,
        temperature: 0.2,
        taskType: SESSION_TITLE_TASK_TYPE,
        sessionId: input.sessionId,
      },
    );
    if (controller.signal.aborted) return null;
    return normalizeGeneratedSessionTitle(result.content);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onExternalAbort);
  }
}
