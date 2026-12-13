/** Minimum UTF-8 byte size for a recent historical tool output to be eligible for budget folding. */
export const AGY_FOLD_TOOL_MIN_BYTES = 1_024;
export const AGY_FOLD_TOOL_HEAD_BYTES = 400;
export const AGY_FOLD_TOOL_TAIL_BYTES = 200;

/** Compact folding thresholds for older (>2 turns ago) or second-pass historical tool outputs (~280 B/stub). */
export const AGY_FOLD_OLD_TOOL_MIN_BYTES = 512;
export const AGY_FOLD_OLD_TOOL_HEAD_BYTES = 120;
export const AGY_FOLD_OLD_TOOL_TAIL_BYTES = 60;
export const AGY_FOLD_OLD_TOOL_RECENT_TURNS = 2;

/** Minimum UTF-8 byte size for an older assistant `toolCalls[].arguments` payload to be folded. */
export const AGY_FOLD_TOOL_ARGS_MIN_BYTES = 2_048;
export const AGY_FOLD_TOOL_ARGS_PREVIEW_BYTES = 400;

/** Tier 5 emergency folding thresholds for earliest-turn assistant prose (>4 turns ago). */
export const AGY_FOLD_OLD_ASSISTANT_MIN_BYTES = 2_048;
export const AGY_FOLD_OLD_ASSISTANT_HEAD_BYTES = 300;
export const AGY_FOLD_OLD_ASSISTANT_TAIL_BYTES = 150;
export const AGY_TIER5_PROTECT_RECENT_TURNS = 4;

/** Compact placeholder replacing stale `<session_state>` blocks in older historical user messages. */
export const AGY_STALE_SESSION_STATE_PLACEHOLDER =
  '[earlier session_state omitted; see latest session_state]';

const AGY_SESSION_STATE_BLOCK_TEST_RE =
  /(?:\[session state note — [^\r\n]*\]\r?\n)?<session_state\s+readonly="true">[\s\S]*?<\/session_state>/;

const AGY_SESSION_STATE_BLOCK_GLOBAL_RE =
  /(?:\[session state note — [^\r\n]*\]\r?\n)?<session_state\s+readonly="true">[\s\S]*?<\/session_state>/g;

const AGY_COLD_START_REF_SKILL_RE = /skill:\s*(cold-start-[a-z0-9-]+)/;

const FOLDED_ARG_REF_KEYS = [
  'id',
  'draftId',
  'title',
  'path',
  'mode',
  'version',
  'expectedVersion',
  'chapterId',
  'episodeId',
] as const;

function utf8CodePointAt(
  text: string,
  index: number,
): { readonly units: number; readonly bytes: number } {
  const code = text.charCodeAt(index);
  if (
    (code & 0xfc00) === 0xd800 &&
    index + 1 < text.length &&
    (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00
  ) {
    return { units: 2, bytes: 4 };
  }
  if (code <= 0x7f) return { units: 1, bytes: 1 };
  if (code <= 0x7ff) return { units: 1, bytes: 2 };
  return { units: 1, bytes: 3 };
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const { units, bytes: charBytes } = utf8CodePointAt(text, i);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += units;
  }
  return text.slice(0, i);
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let start = i - 1;
    const code = text.charCodeAt(start);
    let charBytes: number;
    if (
      (code & 0xfc00) === 0xdc00 &&
      start > 0 &&
      (text.charCodeAt(start - 1) & 0xfc00) === 0xd800
    ) {
      start -= 1;
      charBytes = 4;
    } else if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i = start;
  }
  return text.slice(i);
}

/**
 * Deterministically folds a large historical `tool` output down to UTF-8-safe
 * head + tail slices with an explicit byte/char omission marker. Strictly
 * monotonic: returns the original string untouched if folding would not shrink it.
 */
export function foldAgyToolOutputText(
  content: string,
  headBytes: number = AGY_FOLD_TOOL_HEAD_BYTES,
  tailBytes: number = AGY_FOLD_TOOL_TAIL_BYTES,
  options?: { readonly compact?: boolean; readonly minBytes?: number },
): string {
  const origBytes = Buffer.byteLength(content, 'utf8');
  const minBytes =
    options?.minBytes ?? (options?.compact ? AGY_FOLD_OLD_TOOL_MIN_BYTES : AGY_FOLD_TOOL_MIN_BYTES);
  if (origBytes <= minBytes) return content;
  const head = sliceUtf8Prefix(content, headBytes);
  const tail = sliceUtf8Suffix(content, tailBytes);
  if (head.length + tail.length >= content.length) return content;
  const omittedBytes = Math.max(
    0,
    origBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'),
  );
  const omittedChars = Math.max(0, content.length - head.length - tail.length);
  const folded = options?.compact
    ? `${head}\n...[ACP historical tool output folded: omitted ${omittedBytes} bytes (${omittedChars} chars) of ${origBytes} bytes (${content.length} chars)]...\n${tail}`
    : `${head}\n...[ACP historical tool output folded: omitted ${omittedBytes} bytes (${omittedChars} chars) of ${origBytes} bytes (${content.length} chars) to stay within AGY 180KB prompt budget; re-invoke read tool if full detail is needed]...\n${tail}`;
  return Buffer.byteLength(folded, 'utf8') < origBytes ? folded : content;
}

/**
 * Deterministically folds oversized earliest-turn `assistant` prose in Tier 5
 * down to UTF-8-safe head + tail slices. Strictly monotonic.
 */
export function foldAgyAssistantProseText(
  content: string,
  headBytes: number = AGY_FOLD_OLD_ASSISTANT_HEAD_BYTES,
  tailBytes: number = AGY_FOLD_OLD_ASSISTANT_TAIL_BYTES,
  minBytes: number = AGY_FOLD_OLD_ASSISTANT_MIN_BYTES,
): string {
  const origBytes = Buffer.byteLength(content, 'utf8');
  if (origBytes <= minBytes) return content;
  const head = sliceUtf8Prefix(content, headBytes);
  const tail = sliceUtf8Suffix(content, tailBytes);
  if (head.length + tail.length >= content.length) return content;
  const omittedBytes = Math.max(
    0,
    origBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'),
  );
  const omittedChars = Math.max(0, content.length - head.length - tail.length);
  const folded = `${head}\n...[ACP historical assistant prose folded: omitted ${omittedBytes} bytes (${omittedChars} chars) of ${origBytes} bytes (${content.length} chars)]...\n${tail}`;
  return Buffer.byteLength(folded, 'utf8') < origBytes ? folded : content;
}

/**
 * Deterministically folds oversized historical assistant `toolCalls[].arguments`
 * into a compact valid JSON summary preserving key identifiers (e.g. draft id/title/path)
 * and a UTF-8-safe prefix preview. Strictly monotonic.
 */
export function foldAgyToolArgumentsText(
  rawArgs: string,
  toolName?: string,
  minBytes: number = AGY_FOLD_TOOL_ARGS_MIN_BYTES,
  previewBytes: number = AGY_FOLD_TOOL_ARGS_PREVIEW_BYTES,
): string {
  const origBytes = Buffer.byteLength(rawArgs, 'utf8');
  if (origBytes <= minBytes) return rawArgs;
  const summary: Record<string, unknown> = {
    _acpFoldedArguments: true,
    ...(toolName ? { tool: toolName } : {}),
    originalBytes: origBytes,
    originalChars: rawArgs.length,
    preview: sliceUtf8Prefix(rawArgs, previewBytes),
    note: 'Historical tool call arguments folded to stay within AGY 180KB prompt budget; re-read target resource/draft if full payload is needed.',
  };
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      summary.keys = Object.keys(rec).slice(0, 16);
      const ref: Record<string, unknown> = {};
      for (const key of FOLDED_ARG_REF_KEYS) {
        const value = rec[key];
        if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= 160) ref[key] = value;
        else if (typeof value === 'number' || typeof value === 'boolean') ref[key] = value;
      }
      const nestedDraft = rec.draft;
      if (nestedDraft && typeof nestedDraft === 'object' && !Array.isArray(nestedDraft)) {
        const draftRec = nestedDraft as Record<string, unknown>;
        if (typeof draftRec.id === 'string' && Buffer.byteLength(draftRec.id, 'utf8') <= 160)
          ref.draftId = draftRec.id;
        if (typeof draftRec.title === 'string' && Buffer.byteLength(draftRec.title, 'utf8') <= 160)
          ref.draftTitle = draftRec.title;
        if (
          typeof draftRec.draftType === 'string' &&
          Buffer.byteLength(draftRec.draftType, 'utf8') <= 64
        )
          ref.draftType = draftRec.draftType;
      }
      if (Object.keys(ref).length > 0) summary.ref = ref;
    }
  } catch {
    // Non-JSON argument payload; preview and byte counters suffice.
  }
  const folded = JSON.stringify(summary);
  return Buffer.byteLength(folded, 'utf8') < origBytes ? folded : rawArgs;
}

export function foldOversizedAssistantToolCalls(
  rec: Record<string, unknown>,
  protectedToolCallId?: string,
): Record<string, unknown> | undefined {
  if (rec.role !== 'assistant' || !Array.isArray(rec.toolCalls) || rec.toolCalls.length === 0) {
    return undefined;
  }
  let changed = false;
  const nextCalls = rec.toolCalls.map((rawCall) => {
    if (!rawCall || typeof rawCall !== 'object' || Array.isArray(rawCall)) return rawCall;
    const call = rawCall as Record<string, unknown>;
    if (protectedToolCallId && call.id === protectedToolCallId) return rawCall;
    if (typeof call.arguments !== 'string') return rawCall;
    if (Buffer.byteLength(call.arguments, 'utf8') <= AGY_FOLD_TOOL_ARGS_MIN_BYTES) return rawCall;
    const folded = foldAgyToolArgumentsText(
      call.arguments,
      typeof call.name === 'string' ? call.name : undefined,
    );
    if (folded === call.arguments) return rawCall;
    changed = true;
    return { ...call, arguments: folded };
  });
  if (!changed) return undefined;
  return { ...rec, toolCalls: nextCalls };
}

function collectTextParts(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  let joined = '';
  for (const part of value) {
    if (
      part &&
      typeof part === 'object' &&
      !Array.isArray(part) &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string'
    ) {
      joined += (part as { text: string }).text;
    }
  }
  return joined;
}

function extractUserMessageText(message: unknown): string {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return '';
  const rec = message as Record<string, unknown>;
  if (rec.role !== 'user') return '';
  const fromContent = collectTextParts(rec.content);
  return fromContent.length > 0 ? fromContent : collectTextParts(rec.parts);
}

export function hasAgySessionStateBlock(message: unknown): boolean {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  const rec = message as Record<string, unknown>;
  if (rec.role !== 'user') return false;
  return (
    AGY_SESSION_STATE_BLOCK_TEST_RE.test(collectTextParts(rec.content)) ||
    AGY_SESSION_STATE_BLOCK_TEST_RE.test(collectTextParts(rec.parts))
  );
}

function extractColdStartGuideBlock(text: string, skillName: string): string | null {
  const escaped = skillName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `<cold_start_guide\\s+skill="${escaped}"\\s+readonly="true">[\\s\\S]*?<\\/cold_start_guide>`,
  );
  const match = re.exec(text);
  return match ? match[0] : null;
}

function stripSessionStateFromText(text: string, preserveColdStartSkill?: string): string {
  if (!AGY_SESSION_STATE_BLOCK_TEST_RE.test(text)) return text;
  let preservedOnce = false;
  return text.replace(AGY_SESSION_STATE_BLOCK_GLOBAL_RE, (matchedBlock) => {
    if (preserveColdStartSkill && !preservedOnce) {
      const guide = extractColdStartGuideBlock(matchedBlock, preserveColdStartSkill);
      if (guide) {
        preservedOnce = true;
        return `${AGY_STALE_SESSION_STATE_PLACEHOLDER}\n${guide}`;
      }
    }
    return AGY_STALE_SESSION_STATE_PLACEHOLDER;
  });
}

function stripSessionStateFromParts(
  parts: readonly unknown[],
  preserveColdStartSkill?: string,
): { readonly parts: unknown[]; readonly changed: boolean } {
  let changed = false;
  const next = parts.map((part) => {
    if (
      part &&
      typeof part === 'object' &&
      !Array.isArray(part) &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string'
    ) {
      const orig = (part as { text: string }).text;
      const stripped = stripSessionStateFromText(orig, preserveColdStartSkill);
      if (stripped !== orig) {
        changed = true;
        return { ...(part as Record<string, unknown>), text: stripped };
      }
    }
    return part;
  });
  return { parts: changed ? next : (parts as unknown[]), changed };
}

export function stripSessionStateFromUserMessage(
  rec: Record<string, unknown>,
  preserveColdStartSkill?: string,
): Record<string, unknown> {
  let changed = false;
  let nextContent = rec.content;
  if (typeof rec.content === 'string') {
    const stripped = stripSessionStateFromText(rec.content, preserveColdStartSkill);
    if (stripped !== rec.content) {
      nextContent = stripped;
      changed = true;
    }
  } else if (Array.isArray(rec.content)) {
    const res = stripSessionStateFromParts(rec.content, preserveColdStartSkill);
    if (res.changed) {
      nextContent = res.parts;
      changed = true;
    }
  }

  let nextParts = rec.parts;
  if (Array.isArray(rec.parts)) {
    const res = stripSessionStateFromParts(rec.parts, preserveColdStartSkill);
    if (res.changed) {
      nextParts = res.parts;
      changed = true;
    }
  }

  if (!changed) return rec;
  const out: Record<string, unknown> = { ...rec };
  if ('content' in rec) out.content = nextContent;
  if ('parts' in rec) out.parts = nextParts;
  return out;
}

/**
 * Strips obsolete `[session state note — ...]\n<session_state readonly="true">...</session_state>`
 * blocks from older historical `user` messages while strictly preserving the latest
 * `user` message carrying `<session_state>` (whether in `currentMessage` or in `projectedHistory`),
 * all user prose, and all non-`<session_state>` tags verbatim.
 */
export function stripStaleAgySessionStates(
  projectedHistory: readonly unknown[],
  options?: { readonly currentMessage?: unknown },
): { readonly history: unknown[]; readonly strippedCount: number } {
  const currentHasState = hasAgySessionStateBlock(options?.currentMessage);
  let keepIndex = -1;
  let latestStateText = currentHasState ? extractUserMessageText(options?.currentMessage) : '';

  if (!currentHasState) {
    for (let i = projectedHistory.length - 1; i >= 0; i--) {
      if (hasAgySessionStateBlock(projectedHistory[i])) {
        keepIndex = i;
        latestStateText = extractUserMessageText(projectedHistory[i]);
        break;
      }
    }
  }

  let preserveGuideIndex = -1;
  let preserveGuideSkill: string | undefined;
  if (latestStateText && !latestStateText.includes('<cold_start_guide ')) {
    const refMatch = AGY_COLD_START_REF_SKILL_RE.exec(latestStateText);
    if (refMatch?.[1]) {
      const targetSkill = refMatch[1];
      for (let i = projectedHistory.length - 1; i >= 0; i--) {
        if (i === keepIndex) continue;
        const msgText = extractUserMessageText(projectedHistory[i]);
        if (msgText && extractColdStartGuideBlock(msgText, targetSkill)) {
          preserveGuideIndex = i;
          preserveGuideSkill = targetSkill;
          break;
        }
      }
    }
  }

  let strippedCount = 0;
  let mutated = false;
  const nextHistory = projectedHistory.map((item, idx) => {
    if (idx === keepIndex || !hasAgySessionStateBlock(item)) return item;
    const stripped = stripSessionStateFromUserMessage(
      item as Record<string, unknown>,
      idx === preserveGuideIndex ? preserveGuideSkill : undefined,
    );
    if (stripped !== item) {
      strippedCount++;
      mutated = true;
    }
    return stripped;
  });

  return {
    history: mutated ? nextHistory : (projectedHistory as unknown[]),
    strippedCount,
  };
}
