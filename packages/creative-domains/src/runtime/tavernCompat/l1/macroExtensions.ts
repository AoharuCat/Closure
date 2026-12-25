import { isForbiddenProtoKey, isPlainRecord } from '@closure/shared-contracts';

export const VARIABLE_MUTATING_MACRO_RE =
  /\{\{\s*(?:setvar|addvar|incvar|decvar|setglobalvar|addglobalvar|incglobalvar|decglobalvar|flushvar|flushglobalvar|xbsetvar)\s*:/i;

const LEGACY_ANGLE_MACRO_RE = /<(USER|BOT|CHAR)>/g;
const MACRO_TRIM_TAG_REGEX = /\{\{trim\}\}/gi;

const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export interface DateTimeMacroValues {
  readonly date: string;
  readonly time: string;
  readonly isodate: string;
  readonly isotime: string;
  readonly weekday: string;
}

export function formatDateTimeMacros(nowInput?: Date | number): DateTimeMacroValues {
  const d =
    nowInput instanceof Date
      ? nowInput
      : typeof nowInput === 'number' && Number.isFinite(nowInput)
        ? new Date(nowInput)
        : new Date();
  const year = d.getFullYear();
  const monthIdx = d.getMonth();
  const day = d.getDate();
  const hours24 = d.getHours();
  const minutes = d.getMinutes();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const ampm = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;

  return {
    date: `${MONTHS[monthIdx] ?? 'January'} ${day}, ${year}`,
    time: `${hours12}:${pad2(minutes)} ${ampm}`,
    isodate: `${year}-${pad2(monthIdx + 1)}-${pad2(day)}`,
    isotime: `${pad2(hours24)}:${pad2(minutes)}`,
    weekday: WEEKDAYS[d.getDay()] ?? 'Sunday',
  };
}

/**
 * Expand strictly uppercase legacy ST angle-bracket aliases (`<USER>`, `<BOT>`, `<CHAR>`).
 * Intentionally case-sensitive to match ST `macros.js` and never corrupt lowercase `<user>` XML shells.
 */
export function expandLegacyAngleMacros(
  input: string,
  user: string | undefined,
  char: string | undefined,
): string {
  if (
    !input ||
    (!input.includes('<USER>') && !input.includes('<BOT>') && !input.includes('<CHAR>'))
  ) {
    return input;
  }
  return input.replace(LEGACY_ANGLE_MACRO_RE, (_m, tag: string) =>
    tag === 'USER' ? (user ?? '') : (char ?? ''),
  );
}

function isNewlineCode(code: number): boolean {
  return code === 10 || code === 13;
}

/**
 * O(n) linear `{{trim}}` strictly aligned with SillyTavern `macros.js`:
 * trims ONLY adjacent newline characters (`\r` / `\n`) around `{{trim}}`,
 * preserving horizontal spaces/tabs on the same line.
 */
export function applyTrimMacroLinear(input: string): string {
  MACRO_TRIM_TAG_REGEX.lastIndex = 0;
  let match = MACRO_TRIM_TAG_REGEX.exec(input);
  if (!match) return input;

  const chunks: string[] = [];
  let cursor = 0;

  while (match !== null) {
    let segEnd = match.index;
    while (segEnd > cursor && isNewlineCode(input.charCodeAt(segEnd - 1))) segEnd--;
    if (segEnd > cursor) {
      chunks.push(input.slice(cursor, segEnd));
    } else if (cursor === match.index && chunks.length > 0) {
      const prev = chunks[chunks.length - 1]!;
      let pEnd = prev.length;
      while (pEnd > 0 && isNewlineCode(prev.charCodeAt(pEnd - 1))) pEnd--;
      chunks[chunks.length - 1] = prev.slice(0, pEnd);
    }

    let nextCursor = match.index + match[0].length;
    while (nextCursor < input.length && isNewlineCode(input.charCodeAt(nextCursor))) nextCursor++;
    cursor = nextCursor;
    MACRO_TRIM_TAG_REGEX.lastIndex = cursor;
    match = MACRO_TRIM_TAG_REGEX.exec(input);
  }

  if (cursor < input.length) chunks.push(input.slice(cursor));
  return chunks.join('');
}

export type NestedPathSegment = string | number;

/**
 * Parse a nested dot/bracket path such as `a.b[0].c` or `storyState.summary`
 * into path segments. Rejects any forbidden prototype key (`__proto__`, `constructor`, `prototype`).
 */
export function parseNestedVarPath(
  rawPath: string,
): { ok: true; segments: NestedPathSegment[] } | { ok: false; forbiddenKey?: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false };

  const segments: NestedPathSegment[] = [];
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === '.') {
      i++;
      continue;
    }
    if (trimmed[i] === '[') {
      const close = trimmed.indexOf(']', i + 1);
      if (close === -1) return { ok: false };
      let inner = trimmed.slice(i + 1, close).trim();
      if (
        (inner.startsWith('"') && inner.endsWith('"')) ||
        (inner.startsWith("'") && inner.endsWith("'"))
      ) {
        inner = inner.slice(1, -1);
      }
      if (!inner) return { ok: false };
      if (/^\d+$/.test(inner)) {
        const idx = Number(inner);
        if (!Number.isSafeInteger(idx) || idx < 0 || idx > 10_000) return { ok: false };
        segments.push(idx);
      } else {
        if (isForbiddenProtoKey(inner)) return { ok: false, forbiddenKey: inner };
        segments.push(inner);
      }
      i = close + 1;
      continue;
    }

    let end = i;
    while (end < trimmed.length && trimmed[end] !== '.' && trimmed[end] !== '[') end++;
    const key = trimmed.slice(i, end).trim();
    if (!key) return { ok: false };
    if (isForbiddenProtoKey(key)) return { ok: false, forbiddenKey: key };
    segments.push(key);
    i = end;
  }

  return segments.length > 0 ? { ok: true, segments } : { ok: false };
}

function stripProtoRecursive(val: unknown): unknown {
  if (Array.isArray(val)) return val.map((item) => stripProtoRecursive(item));
  if (isPlainRecord(val)) {
    const clean = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(val)) {
      if (isForbiddenProtoKey(k)) continue;
      clean[k] = stripProtoRecursive(v);
    }
    return clean;
  }
  return val;
}

export function tryParseJsonContainer(raw: string | undefined): unknown {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (
    (!trimmed.startsWith('{') || !trimmed.endsWith('}')) &&
    (!trimmed.startsWith('[') || !trimmed.endsWith(']'))
  ) {
    return undefined;
  }
  try {
    return stripProtoRecursive(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

export function readNestedPathFromJson(
  rawRoot: string | undefined,
  tailSegments: readonly NestedPathSegment[],
): { found: boolean; value: string } {
  const container = tryParseJsonContainer(rawRoot);
  if (container === undefined) return { found: false, value: '' };

  let cur: unknown = container;
  for (const seg of tailSegments) {
    if (typeof seg === 'number') {
      if (!Array.isArray(cur) || seg < 0 || seg >= cur.length) {
        return { found: false, value: '' };
      }
      cur = cur[seg];
    } else {
      if (
        cur === null ||
        typeof cur !== 'object' ||
        Array.isArray(cur) ||
        isForbiddenProtoKey(seg) ||
        !Object.prototype.hasOwnProperty.call(cur, seg)
      ) {
        return { found: false, value: '' };
      }
      cur = (cur as Record<string, unknown>)[seg];
    }
  }

  if (cur === undefined || cur === null) return { found: false, value: '' };
  if (typeof cur === 'string') return { found: true, value: cur };
  if (typeof cur === 'number' || typeof cur === 'boolean')
    return { found: true, value: String(cur) };
  try {
    return { found: true, value: JSON.stringify(cur) };
  } catch {
    return { found: false, value: '' };
  }
}

export function writeNestedPathToJson(
  existingRootRaw: string | undefined,
  tailSegments: readonly NestedPathSegment[],
  leafValue: string,
): string {
  const parsedExisting = tryParseJsonContainer(existingRootRaw);
  const firstTail = tailSegments[0];
  let root: unknown =
    parsedExisting !== undefined && typeof parsedExisting === 'object' && parsedExisting !== null
      ? parsedExisting
      : typeof firstTail === 'number'
        ? []
        : Object.create(null);

  if (typeof firstTail === 'number' && !Array.isArray(root)) root = [];
  if (typeof firstTail === 'string' && Array.isArray(root)) root = Object.create(null);

  let cur: unknown = root;
  for (let i = 0; i < tailSegments.length - 1; i++) {
    const seg = tailSegments[i]!;
    const nextSeg = tailSegments[i + 1]!;
    const wantArray = typeof nextSeg === 'number';
    if (typeof seg === 'number') {
      const arr = cur as unknown[];
      const existing = arr[seg];
      if (
        existing === null ||
        typeof existing !== 'object' ||
        (wantArray ? !Array.isArray(existing) : Array.isArray(existing))
      ) {
        arr[seg] = wantArray ? [] : Object.create(null);
      }
      cur = arr[seg];
    } else {
      const obj = cur as Record<string, unknown>;
      const existing = Object.prototype.hasOwnProperty.call(obj, seg) ? obj[seg] : undefined;
      if (
        existing === null ||
        typeof existing !== 'object' ||
        (wantArray ? !Array.isArray(existing) : Array.isArray(existing))
      ) {
        obj[seg] = wantArray ? [] : Object.create(null);
      }
      cur = obj[seg];
    }
  }

  const lastSeg = tailSegments[tailSegments.length - 1]!;
  const parsedLeaf = tryParseJsonContainer(leafValue);
  const finalLeaf = parsedLeaf !== undefined ? parsedLeaf : leafValue;
  if (typeof lastSeg === 'number') {
    (cur as unknown[])[lastSeg] = finalLeaf;
  } else {
    (cur as Record<string, unknown>)[lastSeg] = finalLeaf;
  }
  return JSON.stringify(root);
}

function unquoteCondAtom(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function isTruthyAtom(raw: string): boolean {
  const s = unquoteCondAtom(raw).trim();
  if (!s) return false;
  const lower = s.toLowerCase();
  return lower !== 'false' && lower !== '0' && lower !== 'null' && lower !== 'undefined';
}

function evalSimpleComparison(expr: string): boolean {
  const trimmed = expr.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('!') && !trimmed.startsWith('!=')) {
    return !evalSimpleComparison(trimmed.slice(1));
  }
  const cmpMatch = /^([\s\S]+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*([\s\S]+)$/.exec(trimmed);
  if (!cmpMatch) return isTruthyAtom(trimmed);
  const left = unquoteCondAtom(cmpMatch[1]!);
  const op = cmpMatch[2]!;
  const right = unquoteCondAtom(cmpMatch[3]!);
  const lNum = left !== '' ? Number(left) : Number.NaN;
  const rNum = right !== '' ? Number(right) : Number.NaN;
  const bothNum = Number.isFinite(lNum) && Number.isFinite(rNum);
  switch (op) {
    case '===':
    case '==':
      return bothNum ? lNum === rNum : left === right;
    case '!==':
    case '!=':
      return bothNum ? lNum !== rNum : left !== right;
    case '>':
      return bothNum ? lNum > rNum : left > right;
    case '>=':
      return bothNum ? lNum >= rNum : left >= right;
    case '<':
      return bothNum ? lNum < rNum : left < right;
    case '<=':
      return bothNum ? lNum <= rNum : left <= right;
    default:
      return false;
  }
}

/** Evaluate a safe boolean condition expression for `{{if ...}}` (supports `||`, `&&`, `!`, comparisons). */
export function evaluateIfCondition(condExpr: string): boolean {
  const orParts = condExpr.split('||');
  for (const orPart of orParts) {
    const andParts = orPart.split('&&');
    if (andParts.every((part) => evalSimpleComparison(part))) {
      return true;
    }
  }
  return false;
}

export interface ParsedIfBlock {
  readonly branches: Array<{ condition: string | null; body: string }>;
  readonly endIndex: number;
}

/**
 * Parse a balanced `{{if cond}}...{{elif cond2}}...{{else}}...{{/if}}` block starting at `openPos`.
 * Returns `null` when no matching `{{/if}}` exists.
 */
export function parseIfMacroBlock(
  input: string,
  openPos: number,
  firstClosePos: number,
  initialCondition: string,
  findClose: (text: string, pos: number) => number,
): ParsedIfBlock | null {
  const branches: Array<{ condition: string | null; body: string }> = [];
  let currentCond: string | null = initialCondition;
  let bodyStart = firstClosePos + 2;
  let cursor = bodyStart;
  let nest = 0;

  while (cursor < input.length) {
    const nextOpen = input.indexOf('{{', cursor);
    if (nextOpen === -1) return null;
    const nextClose = findClose(input, nextOpen);
    if (nextClose === -1) return null;

    const inner = input.slice(nextOpen + 2, nextClose).trim();
    const lower = inner.toLowerCase();

    if (/^if(?:\s+|::)/.test(lower) && !lower.startsWith('if::')) {
      nest++;
    } else if (lower === '/if') {
      if (nest === 0) {
        branches.push({ condition: currentCond, body: input.slice(bodyStart, nextOpen) });
        return { branches, endIndex: nextClose + 2 };
      }
      nest--;
    } else if (nest === 0 && lower === 'else') {
      branches.push({ condition: currentCond, body: input.slice(bodyStart, nextOpen) });
      currentCond = null;
      bodyStart = nextClose + 2;
    } else if (nest === 0 && /^(?:elif|elseif)\s+/.test(lower)) {
      branches.push({ condition: currentCond, body: input.slice(bodyStart, nextOpen) });
      currentCond = inner.replace(/^(?:elif|elseif)\s+/i, '');
      bodyStart = nextClose + 2;
    }

    cursor = nextClose + 2;
    if (cursor - openPos > 65_536) return null;
  }

  return null;
}
