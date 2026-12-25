import {
  applyTrimMacroLinear,
  evaluateIfCondition,
  expandLegacyAngleMacros,
  formatDateTimeMacros,
  parseIfMacroBlock,
} from './macroExtensions';
import { createMacroScope, type MacroDiagnostic, type MacroScope } from './macroScope';

export { createMacroScope, MacroScope, type MacroDiagnostic } from './macroScope';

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
  /** Optional deterministic timestamp for `{{date}}`/`{{time}}`/`{{isodate}}`/`{{isotime}}`/`{{weekday}}`. */
  now?: Date | number;
  /** Context token window size for `{{maxContext}}`. */
  maxContext?: number;
  /** 0-based index of the last chat message for `{{lastMessageId}}`. */
  lastMessageId?: number;
  /** Current/last generation type (`normal`/`continue`/`regenerate`/`impersonate`/`quiet`). */
  lastGenerationType?: string;
  /** Optional deterministic RNG for `{{random::...}}` / `{{roll:...}}` (defaults to `Math.random`). */
  rng?: () => number;
}

export interface MacroEvaluationResult {
  text: string;
  diagnostics: MacroDiagnostic[];
}

const EJS_TAG_REGEX = /<%[\s\S]*?%>/g;
const MAX_MACRO_NESTING_DEPTH = 6;
const MAX_MACRO_SPAN_CHARS = 8_192;
const MAX_MACRO_OUTPUT_CHARS = 512_000;
const MACRO_HEAD_RX = /^([a-zA-Z_][a-zA-Z0-9_]*)(?:::([\s\S]*)|:([\s\S]*))?$/;
const IF_BLOCK_HEAD_RX = /^if\s+([\s\S]+)$/i;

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
  if (!input || !input.includes('{{') || depth > MAX_MACRO_NESTING_DEPTH) return input;

  const rng = ctx.rng ?? Math.random;
  const dt = formatDateTimeMacros(ctx.now);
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

    const ifBlockMatch = IF_BLOCK_HEAD_RX.exec(inner.trim());
    if (ifBlockMatch) {
      const parsedIf = parseIfMacroBlock(
        input,
        openIdx,
        closeIdx,
        ifBlockMatch[1]!,
        findBalancedMacroClose,
      );
      if (parsedIf) {
        let takenBody = '';
        for (const branch of parsedIf.branches) {
          if (branch.condition === null) {
            takenBody = branch.body;
            break;
          }
          const evalCond = evaluateBalancedMacros(branch.condition, ctx, scope, budget, depth + 1);
          if (evaluateIfCondition(evalCond)) {
            takenBody = branch.body;
            break;
          }
        }
        const rendered = takenBody
          ? evaluateBalancedMacros(takenBody, ctx, scope, budget, depth + 1)
          : '';
        if (!pushChunk(rendered)) break;
        cursor = parsedIf.endIndex;
        continue;
      }
    }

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
        date: dt.date,
        time: dt.time,
        isodate: dt.isodate,
        isotime: dt.isotime,
        weekday: dt.weekday,
        maxcontext: ctx.maxContext !== undefined ? String(ctx.maxContext) : '',
        lastmessageid: ctx.lastMessageId !== undefined ? String(ctx.lastMessageId) : '',
        lastgenerationtype: ctx.lastGenerationType ?? '',
        trim: fullMatch,
      };
      replacement = Object.prototype.hasOwnProperty.call(simpleMap, name)
        ? (simpleMap[name] ?? fullMatch)
        : fullMatch;
    } else if ((name === 'setvar' || name === 'setglobalvar' || name === 'xbsetvar') && hasDouble) {
      const evaluatedArgs = evaluateBalancedMacros(head[2]!, ctx, scope, budget, depth + 1);
      const sepIdx = evaluatedArgs.indexOf('::');
      const k = sepIdx === -1 ? evaluatedArgs : evaluatedArgs.slice(0, sepIdx);
      const v = sepIdx === -1 ? '' : evaluatedArgs.slice(sepIdx + 2);
      if (name === 'setvar') scope.set(k, v);
      else if (name === 'setglobalvar') scope.setGlobal(k, v);
      else scope.setXbVar(k, v);
      replacement = '';
    } else if (
      (name === 'getvar' ||
        name === 'xbgetvar' ||
        name === 'getglobalvar' ||
        name === 'incvar' ||
        name === 'decvar' ||
        name === 'incglobalvar' ||
        name === 'decglobalvar' ||
        name === 'flushvar' ||
        name === 'flushglobalvar') &&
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
      else if (name === 'incvar') replacement = scope.increment(key, 1);
      else if (name === 'decvar') replacement = scope.increment(key, -1);
      else if (name === 'incglobalvar') replacement = scope.incrementGlobal(key, 1);
      else if (name === 'decglobalvar') replacement = scope.incrementGlobal(key, -1);
      else if (name === 'flushvar') {
        scope.flush(key);
        replacement = '';
      } else {
        scope.flushGlobal(key);
        replacement = '';
      }
    } else if ((name === 'addvar' || name === 'addglobalvar') && hasDouble) {
      const evaluatedArgs = evaluateBalancedMacros(head[2]!, ctx, scope, budget, depth + 1);
      const sepIdx = evaluatedArgs.indexOf('::');
      if (sepIdx !== -1) {
        const k = evaluatedArgs.slice(0, sepIdx);
        const inc = evaluatedArgs.slice(sepIdx + 2);
        if (name === 'addvar') scope.add(k, inc);
        else scope.addGlobal(k, inc);
      }
      replacement = '';
    } else if (name === 'if' && hasDouble) {
      const partsIf = head[2]!.split('::');
      const condVal = evaluateBalancedMacros(partsIf[0] ?? '', ctx, scope, budget, depth + 1);
      const chosenRaw = evaluateIfCondition(condVal) ? (partsIf[1] ?? '') : (partsIf[2] ?? '');
      replacement = chosenRaw
        ? evaluateBalancedMacros(chosenRaw, ctx, scope, budget, depth + 1)
        : '';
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
  if (
    !input ||
    (!input.includes('{{') &&
      !input.includes('<%') &&
      !input.includes('<USER>') &&
      !input.includes('<BOT>') &&
      !input.includes('<CHAR>'))
  ) {
    return { text: input, diagnostics: [] };
  }

  const diagnostics: MacroDiagnostic[] = [];
  const { masked, restore } = maskEjsFragments(input, diagnostics);

  const budget: EvalBudget = { remaining: MAX_MACRO_OUTPUT_CHARS, limitExceeded: false };
  const angleExpanded = expandLegacyAngleMacros(masked, ctx.user, ctx.char);
  let current = evaluateBalancedMacros(angleExpanded, ctx, scope, budget, 0);
  if (current.includes('{{')) current = applyTrimMacroLinear(current);
  if (budget.limitExceeded) {
    diagnostics.push({
      kind: 'output_limit_exceeded',
      detail: `Macro expansion exceeded ${MAX_MACRO_OUTPUT_CHARS} chars; halted safely.`,
    });
  }

  diagnostics.push(...scope.consumeDiagnostics());
  return { text: restore(current), diagnostics };
}
