import { isForbiddenProtoKey } from '@closure/shared-contracts';

export interface MacroContext {
  user?: string;
  char?: string;
  lastMessage?: string;
  lastUserMessage?: string;
  lastCharMessage?: string;
  scenario?: string;
  personality?: string;
  description?: string;
  persona?: string;
  original?: string;
  /** Optional deterministic RNG for `{{random::...}}` / `{{roll:...}}` (defaults to `Math.random`). */
  rng?: () => number;
}

export interface MacroDiagnostic {
  kind: 'forbidden_proto_key' | 'ejs_fragment_detected' | 'output_limit_exceeded';
  detail: string;
  sample?: string;
}

export interface MacroEvaluationResult {
  text: string;
  diagnostics: MacroDiagnostic[];
}

/** Isolated single-turn variable scope for SillyTavern macros (prototype-safe via `isForbiddenProtoKey`). */
export class MacroScope {
  private readonly vars = new Map<string, string>();
  private readonly globalVars = new Map<string, string>();
  private readonly overrides = new Map<string, string>();
  private readonly diagnostics: MacroDiagnostic[] = [];

  constructor(
    initialVars?: Record<string, string>,
    options?: { globalVars?: Record<string, string>; overrides?: Record<string, string> },
  ) {
    if (initialVars) {
      for (const [key, value] of Object.entries(initialVars)) {
        this.set(key, String(value));
      }
    }
    if (options?.globalVars) {
      for (const [key, value] of Object.entries(options.globalVars)) {
        this.setGlobal(key, String(value));
      }
    }
    if (options?.overrides) {
      for (const [key, value] of Object.entries(options.overrides)) {
        const trimmed = key.trim();
        if (trimmed && !isForbiddenProtoKey(trimmed)) {
          this.overrides.set(trimmed, String(value));
        }
      }
    }
  }

  private guardKey(rawKey: string, op: string): string | null {
    const key = rawKey.trim();
    if (!key) return null;
    if (isForbiddenProtoKey(key)) {
      this.diagnostics.push({
        kind: 'forbidden_proto_key',
        detail: `Blocked ${op} on forbidden prototype key: ${key}`,
        sample: key,
      });
      return null;
    }
    return key;
  }

  set(rawKey: string, value: string): boolean {
    const key = this.guardKey(rawKey, 'setvar');
    if (!key) return false;
    this.vars.set(key, value);
    return true;
  }

  get(rawKey: string): string {
    const key = this.guardKey(rawKey, 'getvar');
    if (!key) return '';
    return this.overrides.get(key) ?? this.vars.get(key) ?? '';
  }

  setGlobal(rawKey: string, value: string): boolean {
    const key = this.guardKey(rawKey, 'setglobalvar');
    if (!key) return false;
    this.globalVars.set(key, value);
    return true;
  }

  getGlobal(rawKey: string): string {
    const key = this.guardKey(rawKey, 'getglobalvar');
    if (!key) return '';
    return this.overrides.get(key) ?? this.globalVars.get(key) ?? '';
  }

  getXbVar(rawKey: string): string {
    const key = rawKey.trim();
    if (!key || isForbiddenProtoKey(key)) return '';
    return this.overrides.get(key) ?? this.vars.get(key) ?? this.globalVars.get(key) ?? '';
  }

  increment(rawKey: string, delta: number): string {
    const key = this.guardKey(rawKey, delta >= 0 ? 'incvar' : 'decvar');
    if (!key) return '';
    const curRaw = this.overrides.get(key) ?? this.vars.get(key);
    const curNum = curRaw !== undefined && curRaw.trim() !== '' ? Number(curRaw.trim()) : 0;
    const nextStr = String((Number.isFinite(curNum) ? curNum : 0) + delta);
    this.overrides.delete(key);
    this.vars.set(key, nextStr);
    return nextStr;
  }

  add(rawKey: string, rawIncrement: string): boolean {
    const key = this.guardKey(rawKey, 'addvar');
    if (!key) return false;
    const current = this.overrides.get(key) ?? this.vars.get(key);
    const incTrimmed = rawIncrement.trim();
    const incNum = incTrimmed === '' ? Number.NaN : Number(incTrimmed);
    this.overrides.delete(key);
    if (current === undefined || current.trim() === '') {
      this.vars.set(key, Number.isFinite(incNum) ? String(incNum) : rawIncrement);
      return true;
    }
    const curNum = Number(current.trim());
    this.vars.set(
      key,
      Number.isFinite(curNum) && Number.isFinite(incNum)
        ? String(curNum + incNum)
        : current + rawIncrement,
    );
    return true;
  }

  has(rawKey: string): boolean {
    const key = rawKey.trim();
    if (!key || isForbiddenProtoKey(key)) return false;
    return this.vars.has(key);
  }

  /** Returns a null-prototype snapshot of current variables. */
  snapshot(): Record<string, string> {
    const out = Object.create(null) as Record<string, string>;
    for (const [k, v] of this.vars.entries()) {
      if (!isForbiddenProtoKey(k)) {
        out[k] = v;
      }
    }
    return out;
  }

  consumeDiagnostics(): MacroDiagnostic[] {
    if (this.diagnostics.length === 0) return [];
    return this.diagnostics.splice(0, this.diagnostics.length);
  }
}

export function createMacroScope(
  initialVars?: Record<string, string>,
  options?: { globalVars?: Record<string, string>; overrides?: Record<string, string> },
): MacroScope {
  return new MacroScope(initialVars, options);
}

const EJS_TAG_REGEX = /<%[\s\S]*?%>/g;
const MACRO_TRIM_TAG_REGEX = /\{\{trim\}\}/gi;

const MAX_MACRO_NESTING_DEPTH = 6;
const MAX_MACRO_SPAN_CHARS = 8_192;
const MAX_MACRO_OUTPUT_CHARS = 512_000;

function isTrimWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/** O(n) linear `{{trim}}` implementation — avoids quadratic whitespace backtracking. */
function applyTrimMacroLinear(input: string): string {
  MACRO_TRIM_TAG_REGEX.lastIndex = 0;
  let match = MACRO_TRIM_TAG_REGEX.exec(input);
  if (!match) return input;

  const chunks: string[] = [];
  let cursor = 0;

  while (match !== null) {
    let segEnd = match.index;
    while (segEnd > cursor && isTrimWs(input.charCodeAt(segEnd - 1))) segEnd--;
    if (segEnd > cursor) {
      chunks.push(input.slice(cursor, segEnd));
    } else if (cursor === match.index && chunks.length > 0) {
      const prev = chunks[chunks.length - 1]!;
      let pEnd = prev.length;
      while (pEnd > 0 && isTrimWs(prev.charCodeAt(pEnd - 1))) pEnd--;
      chunks[chunks.length - 1] = prev.slice(0, pEnd);
    }

    let nextCursor = match.index + match[0].length;
    while (nextCursor < input.length && isTrimWs(input.charCodeAt(nextCursor))) nextCursor++;
    cursor = nextCursor;
    MACRO_TRIM_TAG_REGEX.lastIndex = cursor;
    match = MACRO_TRIM_TAG_REGEX.exec(input);
  }

  if (cursor < input.length) chunks.push(input.slice(cursor));
  return chunks.join('');
}

function maskEjsFragments(
  input: string,
  diagnostics: MacroDiagnostic[],
): { masked: string; restore: (text: string) => string } {
  const fragments: string[] = [];
  const masked = input.replace(EJS_TAG_REGEX, (match) => {
    const idx = fragments.length;
    fragments.push(match);
    return `\uE000CLOSURE_EJS_${idx}\uE001`;
  });

  if (fragments.length > 0) {
    diagnostics.push({
      kind: 'ejs_fragment_detected',
      detail: `Detected ${fragments.length} EJS fragment(s); preserved verbatim without execution.`,
      sample: fragments[0]!.slice(0, 120),
    });
  }

  return {
    masked,
    restore(text: string): string {
      if (fragments.length === 0) return text;
      return text.replace(
        /\uE000CLOSURE_EJS_(\d+)\uE001/g,
        (_m, idxStr: string) => fragments[Number(idxStr)] ?? '',
      );
    },
  };
}

function pickRandomOption(options: string[], rng: () => number): string {
  if (options.length === 0) return '';
  if (options.length === 1) return options[0]!;
  const raw = rng();
  const clamped = Number.isFinite(raw) ? Math.min(0.9999999999, Math.max(0, raw)) : 0;
  return options[Math.floor(clamped * options.length)] ?? options[0]!;
}

function pickStableOption(options: string[], rng?: () => number): string {
  if (options.length === 0) return '';
  if (options.length === 1) return options[0]!;
  if (rng) return pickRandomOption(options, rng);
  let hash = 2166136261;
  const seed = options.join('\u0000');
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return options[(hash >>> 0) % options.length] ?? options[0]!;
}

function evaluateDiceRoll(expr: string, rng: () => number): string | null {
  const m = /^\s*(\d*)[dD](\d+)(?:\s*([+-])\s*(\d+))?\s*$/.exec(expr);
  if (!m) return null;
  const count = m[1] ? Number(m[1]) : 1;
  const sides = Number(m[2]);
  const sign = m[3] === '-' ? -1 : 1;
  const mod = m[4] ? Number(m[4]) : 0;
  if (count < 1 || count > 100 || sides < 1 || sides > 10_000) return null;
  let total = 0;
  for (let i = 0; i < count; i++) {
    const raw = rng();
    const clamped = Number.isFinite(raw) ? Math.min(0.9999999999, Math.max(0, raw)) : 0;
    total += Math.floor(clamped * sides) + 1;
  }
  return String(total + sign * mod);
}

/** Find matching `}}` for a `{{` starting at `openPos`, respecting nested `{{...}}` within bounded span. */
function findBalancedMacroClose(input: string, openPos: number): number {
  const limit = Math.min(input.length, openPos + MAX_MACRO_SPAN_CHARS);
  let depth = 0;
  let i = openPos;
  while (i + 1 < limit) {
    if (input.charCodeAt(i) === 123 && input.charCodeAt(i + 1) === 123) {
      depth++;
      i += 2;
      continue;
    }
    if (input.charCodeAt(i) === 125 && input.charCodeAt(i + 1) === 125) {
      depth--;
      if (depth === 0) return i;
      i += 2;
      continue;
    }
    i++;
  }
  return -1;
}

const MACRO_HEAD_RX = /^([a-zA-Z_][a-zA-Z0-9_]*)(?:::([\s\S]*)|:([\s\S]*))?$/;

interface EvalBudget {
  remaining: number;
  limitExceeded: boolean;
}

function evaluateBalancedMacros(
  input: string,
  ctx: MacroContext,
  scope: MacroScope,
  budget: EvalBudget,
  depth: number,
): string {
  if (!input || !input.includes('{{') || depth > MAX_MACRO_NESTING_DEPTH) {
    return input;
  }

  const rng = ctx.rng ?? Math.random;
  const parts: string[] = [];
  let cursor = 0;

  const pushChunk = (chunk: string): boolean => {
    if (!chunk) return true;
    if (chunk.length > budget.remaining) {
      parts.push(chunk.slice(0, Math.max(0, budget.remaining)));
      budget.remaining = 0;
      budget.limitExceeded = true;
      return false;
    }
    parts.push(chunk);
    budget.remaining -= chunk.length;
    return true;
  };

  while (cursor < input.length) {
    const openIdx = input.indexOf('{{', cursor);
    if (openIdx === -1) {
      pushChunk(input.slice(cursor));
      break;
    }

    if (openIdx > cursor && !pushChunk(input.slice(cursor, openIdx))) break;

    // Balanced-brace inline comment `{{// ...}}` (prevents nested `{{...}}` inside comments from leaking).
    if (input.startsWith('{{//', openIdx)) {
      const closeComment = findBalancedMacroClose(input, openIdx);
      if (closeComment !== -1) {
        cursor = closeComment + 2;
        continue;
      }
      if (!pushChunk('{{')) break;
      cursor = openIdx + 2;
      continue;
    }

    const closeIdx = findBalancedMacroClose(input, openIdx);
    if (closeIdx === -1) {
      if (!pushChunk('{{')) break;
      cursor = openIdx + 2;
      continue;
    }

    const fullMatch = input.slice(openIdx, closeIdx + 2);
    const inner = input.slice(openIdx + 2, closeIdx);
    const head = MACRO_HEAD_RX.exec(inner);
    if (!head) {
      if (!pushChunk(fullMatch)) break;
      cursor = closeIdx + 2;
      continue;
    }

    const name = head[1]!.toLowerCase();
    const hasDouble = head[2] !== undefined;
    const hasSingle = head[3] !== undefined;
    let replacement = fullMatch;

    if (!hasDouble && !hasSingle) {
      const simpleMap: Record<string, string | undefined> = {
        user: ctx.user ?? '',
        char: ctx.char ?? '',
        lastmessage: ctx.lastMessage ?? ctx.lastCharMessage ?? ctx.lastUserMessage ?? '',
        lastusermessage: ctx.lastUserMessage ?? '',
        lastcharmessage: ctx.lastCharMessage ?? '',
        scenario: ctx.scenario ?? '',
        personality: ctx.personality ?? '',
        description: ctx.description ?? '',
        persona: ctx.persona ?? '',
        newline: '\n',
        original: ctx.original ?? '',
        trim: fullMatch,
      };
      replacement = Object.prototype.hasOwnProperty.call(simpleMap, name)
        ? (simpleMap[name] ?? fullMatch)
        : fullMatch;
    } else if ((name === 'setvar' || name === 'setglobalvar') && hasDouble) {
      const evaluatedArgs = evaluateBalancedMacros(head[2]!, ctx, scope, budget, depth + 1);
      const sepIdx = evaluatedArgs.indexOf('::');
      const k = sepIdx === -1 ? evaluatedArgs : evaluatedArgs.slice(0, sepIdx);
      const v = sepIdx === -1 ? '' : evaluatedArgs.slice(sepIdx + 2);
      if (name === 'setvar') scope.set(k, v);
      else scope.setGlobal(k, v);
      replacement = '';
    } else if (
      (name === 'getvar' ||
        name === 'xbgetvar' ||
        name === 'getglobalvar' ||
        name === 'incvar' ||
        name === 'decvar') &&
      (hasDouble || hasSingle)
    ) {
      const key = evaluateBalancedMacros(
        hasDouble ? head[2]! : head[3]!,
        ctx,
        scope,
        budget,
        depth + 1,
      );
      if (name === 'getvar') replacement = scope.get(key);
      else if (name === 'xbgetvar') replacement = scope.getXbVar(key);
      else if (name === 'getglobalvar') replacement = scope.getGlobal(key);
      else replacement = scope.increment(key, name === 'incvar' ? 1 : -1);
    } else if (name === 'addvar' && hasDouble) {
      const evaluatedArgs = evaluateBalancedMacros(head[2]!, ctx, scope, budget, depth + 1);
      const sepIdx = evaluatedArgs.indexOf('::');
      if (sepIdx !== -1) scope.add(evaluatedArgs.slice(0, sepIdx), evaluatedArgs.slice(sepIdx + 2));
      replacement = '';
    } else if (name === 'random' || name === 'pick') {
      const evaluatedArgs = evaluateBalancedMacros(
        hasDouble ? head[2]! : head[3]!,
        ctx,
        scope,
        budget,
        depth + 1,
      );
      const options = hasDouble ? evaluatedArgs.split('::') : evaluatedArgs.split(',');
      replacement =
        name === 'random' ? pickRandomOption(options, rng) : pickStableOption(options, ctx.rng);
    } else if (name === 'roll') {
      const evaluatedArgs = evaluateBalancedMacros(
        hasDouble ? head[2]! : head[3]!,
        ctx,
        scope,
        budget,
        depth + 1,
      );
      replacement = evaluateDiceRoll(evaluatedArgs, rng) ?? fullMatch;
    }

    if (!pushChunk(replacement)) break;
    cursor = closeIdx + 2;
  }

  return parts.join('');
}

/** Evaluate SillyTavern macros in `input` with an isolated single-turn `MacroScope`. */
export function evaluateMacros(
  input: string,
  ctx: MacroContext = {},
  scope: MacroScope = createMacroScope(),
): MacroEvaluationResult {
  if (!input || (!input.includes('{{') && !input.includes('<%'))) {
    return { text: input, diagnostics: [] };
  }

  const diagnostics: MacroDiagnostic[] = [];
  const { masked, restore } = maskEjsFragments(input, diagnostics);

  const budget: EvalBudget = { remaining: MAX_MACRO_OUTPUT_CHARS, limitExceeded: false };
  let current = evaluateBalancedMacros(masked, ctx, scope, budget, 0);
  if (current.includes('{{')) {
    current = applyTrimMacroLinear(current);
  }
  if (budget.limitExceeded) {
    diagnostics.push({
      kind: 'output_limit_exceeded',
      detail: `Macro expansion exceeded ${MAX_MACRO_OUTPUT_CHARS} chars; halted safely.`,
    });
  }

  diagnostics.push(...scope.consumeDiagnostics());
  return {
    text: restore(current),
    diagnostics,
  };
}
