/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge v4.0.9 MIT (`whole-json-container`, `creative-json-normalizer`,
 * `structured-output-pipeline`). Lossless deterministic JSON envelope extraction and safe repair:
 * never fabricates fields, never repairs truncated payloads, never alters semantic content.
 */
import {
  escapeObviouslyInternalJsonQuotes,
  findBalancedJsonEnd,
  insertMissingArrayStringCommas,
  isPlainRecord,
  maskReasoningBlocks,
} from '@closure/shared-contracts';

export { escapeObviouslyInternalJsonQuotes };

export const SAFE_JSON_NORMALIZATION_STEPS = [
  'remove-bom',
  'trim-outer-whitespace',
  'strip-reasoning-blocks',
  'remove-single-json-fence',
  'extract-first-balanced-json',
  'escape-unescaped-json-quotes',
  'insert-missing-array-commas',
  'merge-single-allowed-object-tail',
  'unescape-allowed-root-field',
] as const;

export type SafeJsonNormalizationStep = (typeof SAFE_JSON_NORMALIZATION_STEPS)[number];

export type SafeJsonStatus = 'ready' | 'usable-with-warnings' | 'manual-repair' | 'blocked';

export interface SafeJsonIssue {
  code:
    | 'structured-output-empty'
    | 'structured-output-too-large'
    | 'structured-output-ambiguous-root'
    | 'structured-output-invalid-json'
    | 'structured-output-root-mismatch'
    | 'structured-output-unknown-field'
    | 'structured-output-missing-field';
  path: string;
  message: string;
  repairable: boolean;
}

export interface SafeJsonContract {
  root: 'object' | 'array';
  maxChars?: number;
  allowedRootFields?: readonly string[];
  requiredRootFields?: readonly string[];
}

export interface SafeJsonEnvelopeResult<T = Record<string, unknown>> {
  ok: boolean;
  status: SafeJsonStatus;
  originalText: string;
  normalizedText: string;
  value: T | null;
  steps: SafeJsonNormalizationStep[];
  issues: SafeJsonIssue[];
}

/** Accept only the entire JSON text or one whole JSON code block. */
export function wholeJsonContainerText(output: string, label = '候选'): string {
  if (typeof output !== 'string') {
    throw new Error(`${label}必须是文本。`);
  }
  const input = output.trim();
  if (!input.startsWith('```') && !input.endsWith('```')) return input;
  const block = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(input);
  if (!block) {
    throw new Error(`${label}需要完整的 JSON 内容；代码块外不能附带说明。`);
  }
  return block[1]!.trim();
}

function rootMatches(value: unknown, root: 'object' | 'array'): boolean {
  return root === 'array' ? Array.isArray(value) : isPlainRecord(value);
}

/** Returns only the first syntactically balanced JSON root. */
export function firstBalancedJson(text: string, root: 'object' | 'array'): string | null {
  const start = text.indexOf(root === 'array' ? '[' : '{');
  if (start < 0) return null;
  const end = findBalancedJsonEnd(text, start);
  return end > start ? text.slice(start, end) : null;
}

/** Prove insertion point is between two adjacent JSON string values inside an array. */
export function isAdjacentArrayStringBoundary(original: string, index: number): boolean {
  if (index < 1 || original[index - 1] !== '"') return false;
  let lookahead = index;
  while (lookahead < original.length && /[ \t\r\n]/.test(original[lookahead]!)) {
    lookahead += 1;
  }
  if (original[lookahead] !== '"') return false;
  const stack: Array<'object' | 'array'> = [];
  let inString = false;
  let escaped = false;
  for (let cursor = 0; cursor < index; cursor += 1) {
    const char = original[cursor];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') stack.push('object');
    else if (char === '[') stack.push('array');
    else if (char === '}' || char === ']') stack.pop();
  }
  return !inString && stack[stack.length - 1] === 'array';
}

/** Verify `repaired` only inserts quote escapes or adjacent array string commas. */
export function safeJsonRepairSteps(
  original: string,
  repaired: string,
): SafeJsonNormalizationStep[] | null {
  let originalIndex = 0;
  let repairedIndex = 0;
  let insertedEscapes = 0;
  let insertedArrayCommas = 0;
  while (originalIndex < original.length && repairedIndex < repaired.length) {
    if (original[originalIndex] === repaired[repairedIndex]) {
      originalIndex += 1;
      repairedIndex += 1;
      continue;
    }
    if (
      repaired[repairedIndex] === '\\' &&
      repaired[repairedIndex + 1] === '"' &&
      original[originalIndex] === '"'
    ) {
      insertedEscapes += 1;
      repairedIndex += 1;
      continue;
    }
    if (repaired[repairedIndex] === ',' && isAdjacentArrayStringBoundary(original, originalIndex)) {
      insertedArrayCommas += 1;
      repairedIndex += 1;
      continue;
    }
    return null;
  }
  if (originalIndex !== original.length || repairedIndex !== repaired.length) return null;
  const steps: SafeJsonNormalizationStep[] = [];
  if (insertedEscapes > 0) steps.push('escape-unescaped-json-quotes');
  if (insertedArrayCommas > 0) steps.push('insert-missing-array-commas');
  return steps.length > 0 ? steps : null;
}

/** Deterministic lossless syntax repair verified by `safeJsonRepairSteps` + `JSON.parse`. */
export function repairSafeJsonSyntax(
  text: string,
): { text: string; steps: SafeJsonNormalizationStep[] } | null {
  const candidates: string[] = [];
  const withArrayCommas = insertMissingArrayStringCommas(text);
  if (withArrayCommas && withArrayCommas !== text) candidates.push(withArrayCommas);
  const withEscapedQuotes = escapeObviouslyInternalJsonQuotes(text);
  if (withEscapedQuotes && withEscapedQuotes !== text) candidates.push(withEscapedQuotes);
  if (withArrayCommas && withArrayCommas !== text) {
    const combined = escapeObviouslyInternalJsonQuotes(withArrayCommas);
    if (combined && combined !== withArrayCommas) candidates.push(combined);
  }
  for (const candidate of candidates) {
    const steps = safeJsonRepairSteps(text, candidate);
    if (!steps) continue;
    try {
      JSON.parse(candidate);
      return { text: candidate, steps };
    } catch {
      // Try next candidate
    }
  }
  return null;
}

/** Repair one premature root-object closure when tail is a single allowed field. */
export function mergeSingleAllowedObjectTail(
  text: string,
  allowedRootFields?: readonly string[],
): string | null {
  if (!allowedRootFields || allowedRootFields.length === 0) return null;
  const balanced = firstBalancedJson(text, 'object');
  if (!balanced || !text.startsWith(balanced)) return null;
  const remainder = text.slice(balanced.length);
  const tail = /^\s*,\s*"([^"\\]+)"\s*:([\s\S]+)\}\s*$/.exec(remainder);
  if (!tail) return null;
  const tailField = tail[1]!;
  if (!allowedRootFields.includes(tailField)) return null;
  try {
    const head = JSON.parse(balanced) as Record<string, unknown>;
    if (!isPlainRecord(head) || Object.prototype.hasOwnProperty.call(head, tailField)) return null;
    const merged = `${balanced.slice(0, -1)}${remainder}`;
    const parsed = JSON.parse(merged);
    if (!isPlainRecord(parsed)) return null;
    const added = Object.keys(parsed).filter(
      (key) => !Object.prototype.hasOwnProperty.call(head, key),
    );
    if (added.length !== 1 || added[0] !== tailField) return null;
    if (Object.keys(parsed).some((key) => !allowedRootFields.includes(key))) return null;
    return merged;
  } catch {
    return null;
  }
}

/** Unescape over-escaped allowed root field names (`\"allowedField\":`). */
export function unescapeAllowedRootFields(
  text: string,
  allowedRootFields?: readonly string[],
): string | null {
  if (!allowedRootFields || allowedRootFields.length === 0) return null;
  const stack: Array<'object' | 'array'> = [];
  let inString = false;
  let escaped = false;
  let changed = false;
  let output = '';

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '\\' && text[index + 1] === '"' && stack.length === 1 && stack[0] === 'object') {
      const match = /^\\"([^"\\]+)\\"\s*:/.exec(text.slice(index));
      const field = match?.[1];
      const previous = output.trimEnd().slice(-1);
      if (
        match &&
        field &&
        (previous === '{' || previous === ',') &&
        allowedRootFields.includes(field) &&
        !text.slice(0, index).includes(`"${field}"`)
      ) {
        try {
          const tail = JSON.parse(`"${text.slice(index)}"`) as unknown;
          if (typeof tail === 'string') {
            const candidate = output + tail;
            const parsed: unknown = JSON.parse(candidate);
            if (
              isPlainRecord(parsed) &&
              Object.keys(parsed).every((key) => allowedRootFields.includes(key))
            ) {
              return candidate;
            }
          }
        } catch {
          // Fall through to narrower escaped-key normalization
        }
        output += `"${field}":`;
        index += match[0].length - 1;
        changed = true;
        continue;
      }
    }
    output += char;
    if (char === '"') inString = true;
    else if (char === '{') stack.push('object');
    else if (char === '[') stack.push('array');
    else if (char === '}' || char === ']') stack.pop();
  }
  return changed ? output : null;
}

/**
 * Evaluate and normalize a raw LLM response into a validated JSON root using
 * StoryForge MIT's lossless normalization pipeline.
 */
export function normalizeCreativeJsonEnvelope<T = Record<string, unknown>>(
  raw: string,
  contract: SafeJsonContract = { root: 'object', maxChars: 240_000 },
): SafeJsonEnvelopeResult<T> {
  const originalText = typeof raw === 'string' ? raw : '';
  let normalizedText = originalText;
  const steps: SafeJsonNormalizationStep[] = [];

  if (normalizedText.startsWith('\uFEFF')) {
    normalizedText = normalizedText.slice(1);
    steps.push('remove-bom');
  }
  const trimmed = normalizedText.trim();
  if (trimmed !== normalizedText) {
    normalizedText = trimmed;
    steps.push('trim-outer-whitespace');
  }
  const maskedReasoning = maskReasoningBlocks(normalizedText);
  if (maskedReasoning.hadReasoning) {
    normalizedText = maskedReasoning.strippedText.trim();
    steps.push('strip-reasoning-blocks');
  }
  const fail = (status: SafeJsonStatus, issue: SafeJsonIssue): SafeJsonEnvelopeResult<T> => ({
    ok: false,
    status,
    originalText,
    normalizedText,
    value: null,
    steps,
    issues: [issue],
  });

  if (!normalizedText) {
    return fail('manual-repair', {
      code: 'structured-output-empty',
      path: '$',
      message: '模型没有返回结构化内容。',
      repairable: true,
    });
  }

  if (contract.maxChars !== undefined && originalText.length > contract.maxChars) {
    return fail('blocked', {
      code: 'structured-output-too-large',
      path: '$',
      message: `结构化输出超过 ${contract.maxChars} 字符，已阻止自动处理。`,
      repairable: false,
    });
  }

  const fence = normalizedText.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fence) {
    normalizedText = fence[1]!.trim();
    steps.push('remove-single-json-fence');
  }

  if (contract.root === 'object') {
    const unescaped = unescapeAllowedRootFields(normalizedText, contract.allowedRootFields);
    if (unescaped) {
      normalizedText = unescaped;
      steps.push('unescape-allowed-root-field');
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(normalizedText);
  } catch {
    if (contract.root === 'object') {
      const mergedTail = mergeSingleAllowedObjectTail(normalizedText, contract.allowedRootFields);
      if (mergedTail) {
        parsed = JSON.parse(mergedTail);
        normalizedText = mergedTail;
        steps.push('merge-single-allowed-object-tail');
      }
    }

    const balanced = parsed === undefined ? firstBalancedJson(normalizedText, contract.root) : null;
    if (balanced && balanced !== normalizedText) {
      const balancedStart = normalizedText.indexOf(balanced);
      const remainder =
        normalizedText.slice(0, balancedStart) +
        normalizedText.slice(balancedStart + balanced.length);
      const hasCompetingRoot = (() => {
        if (/^\s*,\s*"[^"\\]+"\s*:/.test(remainder)) return true;
        for (const rootKind of ['object', 'array'] as const) {
          const extra = firstBalancedJson(remainder, rootKind);
          if (!extra) continue;
          try {
            JSON.parse(extra);
            return true;
          } catch {
            // Non-JSON prose markers like `[P1]` or `[回忆]` are NOT competing JSON roots
          }
        }
        return false;
      })();
      if (hasCompetingRoot) {
        return fail('manual-repair', {
          code: 'structured-output-ambiguous-root',
          path: '$',
          message: '模型响应包含多个可能的 JSON 根，无法安全选择。',
          repairable: true,
        });
      }
      try {
        parsed = JSON.parse(balanced);
        normalizedText = balanced;
        steps.push('extract-first-balanced-json');
      } catch {
        parsed = undefined;
      }
    }

    if (parsed === undefined) {
      const safeRepair = repairSafeJsonSyntax(normalizedText);
      if (safeRepair) {
        try {
          parsed = JSON.parse(safeRepair.text);
          normalizedText = safeRepair.text;
          steps.push(...safeRepair.steps);
        } catch {
          parsed = undefined;
        }
      }
    }

    if (parsed === undefined) {
      return fail('manual-repair', {
        code: 'structured-output-invalid-json',
        path: '$',
        message: '模型响应不是有效且完整的 JSON。',
        repairable: true,
      });
    }
  }

  if (!rootMatches(parsed, contract.root)) {
    return fail('manual-repair', {
      code: 'structured-output-root-mismatch',
      path: '$',
      message: `结构化输出根必须是 JSON ${contract.root === 'array' ? '数组' : '对象'}。`,
      repairable: true,
    });
  }

  if (contract.root === 'object' && isPlainRecord(parsed)) {
    if (contract.allowedRootFields) {
      const unknownField = Object.keys(parsed).find(
        (key) => !contract.allowedRootFields!.includes(key),
      );
      if (unknownField) {
        return fail('manual-repair', {
          code: 'structured-output-unknown-field',
          path: `$.${unknownField}`,
          message: `结构化输出包含未声明字段 ${unknownField}。`,
          repairable: true,
        });
      }
    }
    if (contract.requiredRootFields) {
      const missingField = contract.requiredRootFields.find(
        (key) => !Object.prototype.hasOwnProperty.call(parsed, key),
      );
      if (missingField) {
        return fail('manual-repair', {
          code: 'structured-output-missing-field',
          path: `$.${missingField}`,
          message: `结构化输出缺少字段 ${missingField}。`,
          repairable: true,
        });
      }
    }
  }

  const status: SafeJsonStatus = steps.some((step) => step !== 'trim-outer-whitespace')
    ? 'usable-with-warnings'
    : 'ready';

  return {
    ok: true,
    status,
    originalText,
    normalizedText,
    value: parsed as T,
    steps,
    issues: [],
  };
}

/** Read-only single-pass detector for unclosed JSON strings or `{`/`[` delimiters. */
export function detectTruncatedJsonEnvelope(text: string): {
  truncated: boolean;
  unclosedDelimiters: string[];
  inUnclosedString: boolean;
} {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (
      (ch === '}' && stack[stack.length - 1] === '{') ||
      (ch === ']' && stack[stack.length - 1] === '[')
    ) {
      stack.pop();
    }
  }
  return {
    truncated: inString || stack.length > 0,
    unclosedDelimiters: stack,
    inUnclosedString: inString,
  };
}
