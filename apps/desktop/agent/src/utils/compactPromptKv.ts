// Wave 11: Deterministic, injection-safe compact key-value prompt serializer.
// Strictly for LLM prompt context variables — NEVER use for tool arguments,
// disk persistence, canonical SHA-256 hashes, or wire protocols.

export interface CompactPromptKvOptions {
  /** 键字典序排序（L0/稳定前缀传 true 保护 KV Cache；普通 DTO 默认 false 保留自然声明序）。 */
  sortKeys?: boolean;
  /** 省略值为 null 的对象键（默认 false，保留显式 null 语义如 phaseId: null）。 */
  omitNull?: boolean;
  /** 省略空字符串对象键（默认 false）。 */
  omitEmptyString?: boolean;
  /** 省略空数组/空对象键（默认 false；设为 true 可进一步压缩稀疏 DTO）。 */
  omitEmptyContainer?: boolean;
  /** 同行空格分隔短枚举上限（元素均为无空白/无换行标量且总数 <= 此值，默认 8）。 */
  inlineArrayMaxItems?: number;
  /** 同行短枚举或扁平单行对象的最大字符宽（默认 100）。 */
  inlineMaxChars?: number;
  /** 最大递归深度（默认 12）。 */
  maxDepth?: number;
  /** 可选最大输出字符数（超限时截断并追加 truncationSuffix，供大项目预算保护）。 */
  maxChars?: number;
  /** 超限截断后缀（默认 '\n...[truncated]'）。 */
  truncationSuffix?: string;
}

interface ResolvedOptions {
  sortKeys: boolean;
  omitNull: boolean;
  omitEmptyString: boolean;
  omitEmptyContainer: boolean;
  inlineArrayMaxItems: number;
  inlineMaxChars: number;
  maxDepth: number;
  maxChars: number | undefined;
  truncationSuffix: string;
}

const DEFAULT_INLINE_ARRAY_MAX_ITEMS = 8;
const DEFAULT_INLINE_MAX_CHARS = 100;
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_TRUNCATION_SUFFIX = '\n...[truncated]';
const INLINE_OBJECT_MAX_KEYS = 8;

const WHITESPACE_RE = /\s/;
const LEADING_OR_TRAILING_WS_RE = /^\s|\s$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const BLOCK_LINE_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

const LITERAL_COLLISIONS = new Set([
  'null',
  'true',
  'false',
  '[]',
  '{}',
  '[Circular]',
  '[MaxDepth]',
  '|',
]);

function resolveOptions(options?: CompactPromptKvOptions): ResolvedOptions {
  const inlineArrayMaxItems =
    typeof options?.inlineArrayMaxItems === 'number' && Number.isFinite(options.inlineArrayMaxItems)
      ? Math.max(0, Math.floor(options.inlineArrayMaxItems))
      : DEFAULT_INLINE_ARRAY_MAX_ITEMS;
  const inlineMaxChars =
    typeof options?.inlineMaxChars === 'number' && Number.isFinite(options.inlineMaxChars)
      ? Math.max(0, Math.floor(options.inlineMaxChars))
      : DEFAULT_INLINE_MAX_CHARS;
  const maxDepth =
    typeof options?.maxDepth === 'number' && Number.isFinite(options.maxDepth)
      ? Math.max(0, Math.floor(options.maxDepth))
      : DEFAULT_MAX_DEPTH;
  const maxChars =
    typeof options?.maxChars === 'number' && Number.isFinite(options.maxChars)
      ? Math.max(0, Math.floor(options.maxChars))
      : undefined;

  return {
    sortKeys: Boolean(options?.sortKeys),
    omitNull: Boolean(options?.omitNull),
    omitEmptyString: Boolean(options?.omitEmptyString),
    omitEmptyContainer: Boolean(options?.omitEmptyContainer),
    inlineArrayMaxItems,
    inlineMaxChars,
    maxDepth,
    maxChars,
    truncationSuffix: options?.truncationSuffix ?? DEFAULT_TRUNCATION_SUFFIX,
  };
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function safeSliceUtf16(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function applyMaxChars(text: string, maxChars: number | undefined, suffix: string): string {
  if (maxChars === undefined || text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  if (suffix.length >= maxChars) {
    return safeSliceUtf16(suffix, maxChars);
  }
  return safeSliceUtf16(text, maxChars - suffix.length) + suffix;
}

function escapeBlockLineControls(line: string): string {
  return line.replace(BLOCK_LINE_CONTROL_RE, (ch) => {
    const code = ch.charCodeAt(0);
    if (code === 0x0d) return '\\r';
    return `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

function formatSingleLineString(str: string): string {
  if (
    str.length === 0 ||
    LEADING_OR_TRAILING_WS_RE.test(str) ||
    CONTROL_CHAR_RE.test(str) ||
    LITERAL_COLLISIONS.has(str)
  ) {
    return JSON.stringify(str);
  }
  return str;
}

function formatKey(key: string): string {
  if (
    key.length === 0 ||
    LEADING_OR_TRAILING_WS_RE.test(key) ||
    CONTROL_CHAR_RE.test(key) ||
    key.includes(':')
  ) {
    return JSON.stringify(key);
  }
  return key;
}

function isSafeInlineKey(key: string): boolean {
  return (
    key.length > 0 &&
    !WHITESPACE_RE.test(key) &&
    !CONTROL_CHAR_RE.test(key) &&
    !key.includes(':') &&
    !key.includes('"')
  );
}

function formatInlineScalarToken(value: unknown): string | null {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'null' : value.toISOString();
  if (typeof value === 'string') {
    if (value.length === 0) return null;
    if (WHITESPACE_RE.test(value) || CONTROL_CHAR_RE.test(value)) return null;
    return formatSingleLineString(value);
  }
  return null;
}

function isContainerObject(value: unknown): value is object {
  return (
    value !== null &&
    typeof value === 'object' &&
    !(value instanceof Date) &&
    !(value instanceof RegExp)
  );
}

function rawObjectEntries(obj: object): Array<[string, unknown]> {
  if (obj instanceof Map) {
    const entries: Array<[string, unknown]> = [];
    for (const [k, v] of obj.entries()) {
      entries.push([String(k), v]);
    }
    return entries;
  }
  return Object.entries(obj as Record<string, unknown>);
}

function isEffectivelyEmptyContainer(
  value: unknown,
  opts: ResolvedOptions,
  ancestors: WeakSet<object>,
  depth: number,
): boolean {
  if (!isContainerObject(value)) return false;
  if (ancestors.has(value) || depth >= opts.maxDepth) return false;
  if (Array.isArray(value)) return value.length === 0;
  if (value instanceof Set) return value.size === 0;
  const entries = rawObjectEntries(value);
  if (entries.length === 0) return true;
  ancestors.add(value);
  try {
    for (const [, v] of entries) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (opts.omitNull && v === null) continue;
      if (opts.omitEmptyString && v === '') continue;
      if (opts.omitEmptyContainer && isEffectivelyEmptyContainer(v, opts, ancestors, depth + 1))
        continue;
      return false;
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

function collectObjectEntries(
  obj: object,
  opts: ResolvedOptions,
  ancestors: WeakSet<object>,
  depth: number,
): Array<[string, unknown]> {
  const entries = rawObjectEntries(obj);
  if (opts.sortKeys && entries.length > 1) {
    entries.sort((a, b) => compareCodeUnits(a[0], b[0]));
  }
  const filtered: Array<[string, unknown]> = [];
  for (const [k, v] of entries) {
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    if (opts.omitNull && v === null) continue;
    if (opts.omitEmptyString && v === '') continue;
    if (opts.omitEmptyContainer && isEffectivelyEmptyContainer(v, opts, ancestors, depth + 1))
      continue;
    filtered.push([k, v]);
  }
  return filtered;
}

function tryFormatInlineArray(items: readonly unknown[], opts: ResolvedOptions): string | null {
  if (items.length === 0 || items.length > opts.inlineArrayMaxItems) return null;
  const tokens: string[] = [];
  let totalLen = 0;
  for (let i = 0; i < items.length; i += 1) {
    const token = formatInlineScalarToken(items[i]);
    if (token === null) return null;
    totalLen += token.length + (i > 0 ? 1 : 0);
    if (totalLen > opts.inlineMaxChars) return null;
    tokens.push(token);
  }
  return tokens.join(' ');
}

function tryFormatInlineObject(
  entries: ReadonlyArray<[string, unknown]>,
  opts: ResolvedOptions,
): string | null {
  if (entries.length === 0 || entries.length > INLINE_OBJECT_MAX_KEYS) return null;
  const parts: string[] = [];
  let totalLen = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const [k, v] = entries[i]!;
    if (!isSafeInlineKey(k)) return null;
    const token = formatInlineScalarToken(v);
    if (token === null) return null;
    const part = `${k}:${token}`;
    totalLen += part.length + (i > 0 ? 1 : 0);
    if (totalLen > opts.inlineMaxChars) return null;
    parts.push(part);
  }
  return parts.join(' ');
}

function formatMultilineBlock(normalized: string, contentIndent: string): string {
  const lines = normalized.split('\n');
  const rendered = lines.map((line) =>
    line.length === 0 ? '' : `${contentIndent}${escapeBlockLineControls(line)}`,
  );
  return `|\n${rendered.join('\n')}`;
}

type RenderedNode =
  | { kind: 'inline'; text: string }
  | { kind: 'multiline-scalar'; text: string }
  | { kind: 'block-object'; text: string }
  | { kind: 'block-array'; text: string };

function renderValue(
  value: unknown,
  opts: ResolvedOptions,
  ancestors: WeakSet<object>,
  depth: number,
  indent: string,
): RenderedNode {
  if (value === null) return { kind: 'inline', text: 'null' };
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return { kind: 'inline', text: depth === 0 ? '' : 'null' };
  }
  if (typeof value === 'boolean') return { kind: 'inline', text: value ? 'true' : 'false' };
  if (typeof value === 'number')
    return { kind: 'inline', text: Number.isFinite(value) ? String(value) : 'null' };
  if (typeof value === 'bigint') return { kind: 'inline', text: String(value) };
  if (value instanceof Date) {
    return { kind: 'inline', text: Number.isNaN(value.getTime()) ? 'null' : value.toISOString() };
  }
  if (value instanceof RegExp) {
    return { kind: 'inline', text: formatSingleLineString(value.toString()) };
  }
  if (typeof value === 'string') {
    const normalized = value.replace(/\r\n/g, '\n');
    if (normalized.includes('\n')) {
      return { kind: 'multiline-scalar', text: formatMultilineBlock(normalized, `${indent}  `) };
    }
    return { kind: 'inline', text: formatSingleLineString(value) };
  }

  // Container: Array / Set / Map / Object
  const obj = value as object;
  if (ancestors.has(obj)) return { kind: 'inline', text: '[Circular]' };
  if (depth >= opts.maxDepth) return { kind: 'inline', text: '[MaxDepth]' };

  ancestors.add(obj);
  try {
    if (Array.isArray(obj) || obj instanceof Set) {
      const items = Array.isArray(obj) ? obj : Array.from(obj);
      if (items.length === 0) return { kind: 'inline', text: '[]' };

      const inline = tryFormatInlineArray(items, opts);
      if (inline !== null) return { kind: 'inline', text: inline };

      const itemLines: string[] = [];
      const itemContentIndent = `${indent}  `;
      for (const item of items) {
        if (typeof item === 'string') {
          const normalized = item.replace(/\r\n/g, '\n');
          if (normalized.includes('\n')) {
            itemLines.push(`${indent}- ${formatMultilineBlock(normalized, itemContentIndent)}`);
            continue;
          }
          itemLines.push(`${indent}- ${formatSingleLineString(item)}`);
          continue;
        }
        const rendered = renderValue(item, opts, ancestors, depth + 1, itemContentIndent);
        if (rendered.kind === 'inline' || rendered.kind === 'multiline-scalar') {
          itemLines.push(`${indent}- ${rendered.text}`);
        } else if (rendered.kind === 'block-object') {
          // Place first key immediately after '- ', remaining keys stay aligned at itemContentIndent.
          const stripped = rendered.text.startsWith(itemContentIndent)
            ? rendered.text.slice(itemContentIndent.length)
            : rendered.text;
          itemLines.push(`${indent}- ${stripped}`);
        } else {
          // Nested multi-line array inside array
          itemLines.push(`${indent}-\n${rendered.text}`);
        }
      }
      return { kind: 'block-array', text: itemLines.join('\n') };
    }

    const entries = collectObjectEntries(obj, opts, ancestors, depth);
    if (entries.length === 0) return { kind: 'inline', text: '{}' };

    const inlineObj = tryFormatInlineObject(entries, opts);
    if (inlineObj !== null) return { kind: 'inline', text: inlineObj };

    const propLines: string[] = [];
    const childIndent = `${indent}  `;
    for (const [k, v] of entries) {
      const keyStr = formatKey(k);
      if (typeof v === 'string') {
        const normalized = v.replace(/\r\n/g, '\n');
        if (normalized.includes('\n')) {
          propLines.push(`${indent}${keyStr}: ${formatMultilineBlock(normalized, childIndent)}`);
          continue;
        }
        propLines.push(`${indent}${keyStr}: ${formatSingleLineString(v)}`);
        continue;
      }

      const rendered = renderValue(v, opts, ancestors, depth + 1, childIndent);
      if (rendered.kind === 'inline') {
        propLines.push(`${indent}${keyStr}: ${rendered.text}`);
      } else if (rendered.kind === 'multiline-scalar') {
        propLines.push(`${indent}${keyStr}: ${rendered.text}`);
      } else {
        propLines.push(`${indent}${keyStr}:\n${rendered.text}`);
      }
    }
    return { kind: 'block-object', text: propLines.join('\n') };
  } finally {
    ancestors.delete(obj);
  }
}

/** 将任意 JS 值确定性转为扁平 键:值 + 换行/缩进紧凑提示词文本。 */
export function formatCompactPromptKv(value: unknown, options?: CompactPromptKvOptions): string {
  const opts = resolveOptions(options);
  const ancestors = new WeakSet<object>();
  const rendered = renderValue(value, opts, ancestors, 0, '');
  return applyMaxChars(rendered.text, opts.maxChars, opts.truncationSuffix);
}

/**
 * Prompt {{var}} 便捷序列化：
 * - undefined / null / '' -> ''（令 renderTemplate 干净塌为空串，与既有可选 var 语义 100% 对齐）
 * - 非空 string -> 原样返回（避免给已格式化的 Markdown/正文套多余外壳）
 * - 对象/数组/数字/布尔 -> formatCompactPromptKv(value, options)
 */
export function serializePromptVar(value: unknown, options?: CompactPromptKvOptions): string {
  if (value === undefined || value === null || value === '') {
    return '';
  }
  if (typeof value === 'string') {
    const resolvedMaxChars =
      typeof options?.maxChars === 'number' && Number.isFinite(options.maxChars)
        ? Math.max(0, Math.floor(options.maxChars))
        : undefined;
    return applyMaxChars(
      value,
      resolvedMaxChars,
      options?.truncationSuffix ?? DEFAULT_TRUNCATION_SUFFIX,
    );
  }
  return formatCompactPromptKv(value, options);
}
